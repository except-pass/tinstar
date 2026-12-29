import { classifyNotice, factCardNotice } from './cardNotices.js'
import { readFile } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { jetstream, JetStreamApiCodes, JetStreamApiError } from '@nats-io/jetstream'
import { connect, nkeyAuthenticator } from '@nats-io/transport-node'
import { jiraOwnerInbox, restrictedComment } from './jira.js'
import { isJournalBusyError, retryJournalBusy } from './journal.js'
import { workflowBranchTopic, workflowCompletionTopic, workflowScanTopic, workflowStateStream, workflowToken } from './ownerRouting.js'

export const natsName = /^[a-zA-Z0-9_-]+$/
const eventTypePattern = /^[a-z0-9_]+(?:\.[a-z0-9_]+)+$/
const statePrefixPattern = /^tinstar\.state(?:\.[A-Za-z0-9_-]+)*$/
const pageSize = 100

export class RelayConfigurationError extends Error {}

class RelayTransportError extends Error {}

export function isBrokerServer(server) {
  const endpoint = typeof server === 'string' && URL.parse(server)
  return endpoint && ['nats:', 'tls:'].includes(endpoint.protocol) && endpoint.hostname &&
    !endpoint.username && !endpoint.password && !endpoint.search && !endpoint.hash &&
    (!endpoint.pathname || endpoint.pathname === '/')
}

export function connectBroker(server, name, inboxPrefix, seed) {
  const authenticator = nkeyAuthenticator(Buffer.from(seed))
  const tls = new URL(server).protocol === 'tls:' ? { rejectUnauthorized: true } : undefined
  return connect({ servers: server, name, inboxPrefix, authenticator, tls,
    reconnect: false, timeout: 5000, pingInterval: 10_000 })
}

/**
 * Fact relays omit the kind discriminator after validation.
 * @returns {Promise<{name: string, server: string, stream: string} & (
 *   {kind?: never, eventTypes: Set<string>} |
 *   {kind: 'state', subjectPrefixes: string[], eventTypes?: never} |
 *   {kind: 'jira-owner', mate: string, eventTypes?: never} |
 *   {kind: 'inbox' | 'workflow-state', eventTypes?: never}
 * )>}
 */
export async function readRelayConfig(path) {
  if (!path) throw new RelayConfigurationError('set --config')
  let config
  try {
    config = JSON.parse(await readFile(path, 'utf8'))
  } catch {
    throw new RelayConfigurationError('cannot read the JetStream relay configuration as JSON')
  }
  const { name, server, stream, eventTypes, subjectPrefixes, mate, kind = 'fact' } = config ?? {}
  if (typeof name !== 'string' || !natsName.test(name) || typeof stream !== 'string' || !natsName.test(stream)) {
    throw new RelayConfigurationError('name and stream must use letters, digits, hyphens or underscores')
  }
  if (!isBrokerServer(server)) {
    throw new RelayConfigurationError('server must be a NATS URL without credentials or a path')
  }
  if (!['fact', 'state', 'inbox', 'jira-owner', 'workflow-state'].includes(kind)) {
    throw new RelayConfigurationError('relay kind must be fact, state, inbox, jira-owner, or workflow-state')
  }
  if (kind === 'workflow-state' && stream !== workflowStateStream) {
    throw new RelayConfigurationError(`workflow-state relays require ${workflowStateStream}`)
  }
  if (kind === 'fact' && (!Array.isArray(eventTypes) || eventTypes.length === 0 ||
      eventTypes.some(type => typeof type !== 'string' || (type !== 'ticket.blockerCondition.changed' && !eventTypePattern.test(type))))) {
    throw new RelayConfigurationError('eventTypes must list exact journal event types')
  }
  if (kind !== 'fact' && eventTypes !== undefined) {
    throw new RelayConfigurationError('eventTypes is only supported by fact relays')
  }
  if (kind === 'jira-owner' ? typeof mate !== 'string' || !natsName.test(mate) : mate !== undefined) {
    throw new RelayConfigurationError('configure one exact mate for each jira-owner relay')
  }
  if (kind === 'state') {
    if (!Array.isArray(subjectPrefixes) || !subjectPrefixes.length ||
        subjectPrefixes.some(prefix => typeof prefix !== 'string' || !statePrefixPattern.test(prefix))) {
      throw new RelayConfigurationError('subjectPrefixes must list literal tinstar.state subject prefixes')
    }
    return { name, server, stream, kind, subjectPrefixes }
  }
  if (subjectPrefixes !== undefined) {
    throw new RelayConfigurationError('subjectPrefixes is only supported by state relays')
  }
  if (kind === 'jira-owner') return { name: `${name}.${mate}`, server, stream, kind, mate }
  return { name, server, stream, ...(kind === 'fact' ? { eventTypes: new Set(eventTypes) } : { kind }) }
}

export function factTopic(event) {
  const subject = Buffer.from(event.subject.id).toString('base64url')
  return `tinstar.fact.${event.source.provider}.${event.subject.type}.${subject}`
}

export function relayFrame(journal, config, event, now = Date.now()) {
  if (config.kind === 'inbox') return event.inboxDelivery
  if (config.kind === 'jira-owner') return event.jiraOwnerRoute === config.mate && jiraOwnerInbox(event)
  if (config.kind === 'state' || config.kind === 'workflow-state') {
    const state = event.stateObservation
    // Preserve failures even if a recovery is queued before the relay catches up.
    if (state?.topic === workflowScanTopic && event.event_type === 'workflow-scan.state.observed') {
      if (config.kind !== 'workflow-state') return
      const { schema, kind, event_id, topic, source_id, observed_at, fresh_until, state: result } = state
      return { schema, kind, event_id, topic, source_id, observed_at, fresh_until, state: result }
    }
    if (!state || journal.latestLiveStateSequence(state.topic) !== event.sequence) return
    if (config.kind === 'workflow-state') {
      const { schema, kind, event_id, topic, observed_at, fresh_until } = state
      const frame = { schema, kind, event_id, topic, observed_at, fresh_until }
      // Project only the two display labels, never the private provider reference.
      const ref = state.evidence?.source_reference
      if (typeof ref?.workflow === 'string' && typeof ref.repository === 'string') {
        frame.evidence = { source_reference: { workflow: ref.workflow, repository: ref.repository.split('/').at(-1) } }
      }
      if (workflowBranchTopic.test(topic)) {
        return { ...frame, source_id: 'github:workflow-deployment',
          state: state.state && { revision: workflowToken(state.state.revision.toLowerCase()) } }
      }
      if (!workflowCompletionTopic.test(topic)) return
      return { ...frame, source_id: 'github:workflow-completion',
        state: state.state && { conclusion: state.state.conclusion } }
    }
    if (event.event_type === 'workflow.state.observed') return
    return config.subjectPrefixes.some(prefix => state.topic === prefix || state.topic.startsWith(prefix + '.')) && state
  }
  if (!config.eventTypes.has(event.event_type) || event.stateObservation || event.inboxDelivery || restrictedComment(event)) return
  const { jiraOwnerRoute: _, jiraOwnerNotice: _notice, jiraCaller: _caller, card_notice: _prior, ...fact } = event
  const cardNotice = factCardNotice(config.cardNotices, event, now)
  if (fact.event_type === 'ticket.blockerCondition.changed') fact.change = { field: 'blockerCondition' }
  const payload = fact.event_type === 'ticket.comment.created' ? commentFactNotice(fact) : fact
  return { ...payload, kind: 'fact', topic: factTopic(event), ...(cardNotice ? { card_notice: cardNotice } : {}) }
}

const commentReferenceKeys = ['interface', 'issue_id', 'issue_key', 'webhook_event', 'comment_id', 'issue_status']
const commentFactKeys = ['schema', 'source', 'subject', 'observed_at', 'occurred_at', 'observation', 'event_type', 'event_id']

function pickKnown(source, keys) {
  const out = {}
  if (!source || typeof source !== 'object') return out
  for (const key of keys) {
    if (Object.hasOwn(source, key) && source[key] !== undefined) out[key] = source[key]
  }
  return out
}

function commentFactNotice(fact) {
  const change = fact.change && typeof fact.change === 'object' ? fact.change : {}
  const evidenceIn = fact.evidence && typeof fact.evidence === 'object' ? fact.evidence : null
  const evidence = {}
  if (evidenceIn && Object.hasOwn(evidenceIn, 'confidence_basis')) evidence.confidence_basis = evidenceIn.confidence_basis
  const source_reference = pickKnown(evidenceIn?.source_reference, commentReferenceKeys)
  if (Object.keys(source_reference).length) evidence.source_reference = source_reference
  return {
    ...pickKnown(fact, commentFactKeys),
    change: { field: typeof change.field === 'string' ? change.field : 'comment' },
    ...(Object.keys(evidence).length ? { evidence } : {}),
  }
}

export async function publishPage(journal, config, js, sequence, signal, now = Date.now) {
  const tracker = journal?.busyTracker
  if (config.kind === 'jira-owner') {
    const notes = await retryJournalBusy(() => journal.dueNotices(config.name, config.cardNotices, now()), { signal, tracker })
    for (const { id, route, body } of notes) {
      if (signal.aborted) return sequence
      const frame = { schema: 'tinstar.inbox.v1', event_id: id, topic: 'inbox.mate.' + route, body }
      try {
        await js.publish(frame.topic, Buffer.from(JSON.stringify(frame)), { msgID: id, expect: { streamName: config.stream } })
      } catch (error) {
        throw new RelayTransportError(`card notice publish failed (${error.name})`)
      }
      await retryJournalBusy(() => journal.acknowledgeNotice(id), { signal, tracker })
    }
  }
  const skipped = []
  const flushSkipped = async () => {
    if (!skipped.length || signal.aborted) return
    const last = skipped.at(-1).sequence
    await retryJournalBusy(
      () => journal.updateRelay(config.name, last, 'ok', null, null, skipped),
      { signal, tracker },
    )
    sequence = last
    skipped.length = 0
  }
  const rows = await retryJournalBusy(
    () => journal.events({ after: sequence, limit: pageSize }),
    { signal, tracker },
  )
  for (const event of rows) {
    if (signal.aborted) break
    let ackAt = null
    let outcome = 'not_selected'
    let frame = null
    if (event.source.mode !== 'fixture') {
      frame = await retryJournalBusy(() => relayFrame(journal, config, event, now()), { signal, tracker })
      if (frame && config.kind === 'jira-owner') {
        const at = now()
        const { rule, notice } = classifyNotice(config.cardNotices, config.mate, event, at)
        if (notice || rule === 'self') {
          skipped.push({ sequence: event.sequence, sourceId: event.source.source_id,
            outcome: notice ? 'forwarded' : 'not_selected', held: notice, id: event.event_id, route: config.mate, now: at })
          continue
        }
      }
      if (frame) {
        await flushSkipped()
        if (signal.aborted) break
        try {
          await js.publish(frame.topic, Buffer.from(JSON.stringify(frame)), {
            msgID: event.event_id,
            expect: { streamName: config.stream },
          })
        } catch (error) {
          // SDK errors can include connection details. Persist the failure class
          // and exact journal position without copying credentials or payloads.
          throw new RelayTransportError(`publish at journal #${event.sequence} failed (${error.name})`)
        }
        ackAt = new Date().toISOString()
        outcome = 'forwarded'
      } else if (restrictedComment(event)) {
        outcome = 'restricted'
      }
    }
    const entry = { sequence: event.sequence, sourceId: event.source?.source_id ?? 'unknown', outcome }
    if (frame) {
      await retryJournalBusy(
        () => journal.updateRelay(config.name, event.sequence, 'ok', null, ackAt, entry),
        { signal: signal.aborted ? undefined : signal, tracker, maxWaitMs: signal.aborted ? 1000 : Infinity },
      )
      sequence = event.sequence
    } else {
      skipped.push(entry)
    }
  }
  await flushSkipped()
  return sequence
}

export async function checkOwnerSubject(config, js) {
  try {
    await js.publish(`inbox.mate.${config.mate}`, new Uint8Array(), {
      expect: { streamName: config.stream, lastSubjectSequence: Number.MAX_SAFE_INTEGER },
    })
  } catch (error) {
    if (error instanceof JetStreamApiError && error.code === JetStreamApiCodes.StreamWrongLastSequence) return
  }
  throw new RelayTransportError('configured inbox subject failed the JetStream publish check')
}

export async function runRelay(journal, config, seed, signal) {
  const tracker = journal?.busyTracker
  let sequence = await retryJournalBusy(() => journal.registerRelay(config), { signal, tracker })
    .catch(error => {
      if (signal.aborted && (error.name === 'AbortError' || isJournalBusyError(error))) return null
      throw error
    })
  if (sequence === null) return
  let nc
  let js
  let delay = 1000
  try {
    while (!signal.aborted) {
      try {
        if (!nc || nc.isClosed()) {
          try {
            nc = await connectBroker(config.server, config.name, `_INBOX.tinstar_relay.${config.name}`, seed)
            js = jetstream(nc, { timeout: 5000, checkAPI: false })
          } catch (error) {
            throw new RelayTransportError(`broker connection failed (${error.name})`)
          }
          if (signal.aborted) break
          if (config.kind === 'jira-owner') await checkOwnerSubject(config, js)
          await retryJournalBusy(() => journal.updateRelay(config.name, sequence, 'connected'), { signal, tracker })
        }
        const next = await publishPage(journal, config, js, sequence, signal)
        delay = 1000
        if (next === sequence) await sleep(delay, undefined, { signal })
        sequence = next
      } catch (error) {
        if (signal.aborted && (error.name === 'AbortError' || isJournalBusyError(error))) break
        if (!(error instanceof RelayTransportError)) throw error
        await retryJournalBusy(
          () => journal.updateRelay(config.name, sequence, 'retrying', error.message),
          { signal, tracker },
        ).catch(err => {
          if (!(signal.aborted && (err.name === 'AbortError' || isJournalBusyError(err)))) throw err
        })
        console.error(`JetStream relay ${config.name}: ${error.message}; retry in ${delay / 1000}s`)
        await nc?.close()
        nc = undefined
        if (signal.aborted) break
        sequence = await retryJournalBusy(() => journal.registerRelay(config), { signal, tracker }).catch(err => {
          if (signal.aborted && (err.name === 'AbortError' || isJournalBusyError(err))) return sequence
          throw err
        })
        await sleep(delay, undefined, { signal }).catch(error => {
          if (error.name !== 'AbortError') throw error
        })
        delay = Math.min(delay * 2, 30_000)
      }
    }
  } finally {
    await nc?.close()
  }
  try {
    await retryJournalBusy(() => journal.updateRelay(config.name, sequence, 'stopped'), { tracker, maxWaitMs: 1000 })
  } catch (error) {
    if (!isJournalBusyError(error)) throw error
  }
}
