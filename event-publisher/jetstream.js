import { readFile } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { jetstream } from '@nats-io/jetstream'
import { connect, nkeyAuthenticator } from '@nats-io/transport-node'
import { jiraOwnerInbox } from './jira.js'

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

export async function readRelayConfig(path) {
  if (!path) throw new RelayConfigurationError('set --config')
  let config
  try {
    config = JSON.parse(await readFile(path, 'utf8'))
  } catch {
    throw new RelayConfigurationError('cannot read the JetStream relay configuration as JSON')
  }
  const { name, server, stream, eventTypes, subjectPrefixes, kind = 'fact' } = config ?? {}
  if (typeof name !== 'string' || !natsName.test(name) || typeof stream !== 'string' || !natsName.test(stream)) {
    throw new RelayConfigurationError('name and stream must use letters, digits, hyphens or underscores')
  }
  if (!isBrokerServer(server)) {
    throw new RelayConfigurationError('server must be a NATS URL without credentials or a path')
  }
  if (!['fact', 'state', 'inbox', 'jira-owner'].includes(kind)) {
    throw new RelayConfigurationError('relay kind must be fact, state, inbox, or jira-owner')
  }
  if (kind === 'fact' && (!Array.isArray(eventTypes) || eventTypes.length === 0 ||
      eventTypes.some(type => typeof type !== 'string' || !eventTypePattern.test(type)))) {
    throw new RelayConfigurationError('eventTypes must list exact journal event types')
  }
  if (kind !== 'fact' && eventTypes !== undefined) {
    throw new RelayConfigurationError('eventTypes is only supported by fact relays')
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
  return { name, server, stream, ...(kind === 'fact' ? { eventTypes: new Set(eventTypes) } : { kind }) }
}

export function factTopic(event) {
  const subject = Buffer.from(event.subject.id).toString('base64url')
  return `tinstar.fact.${event.source.provider}.${event.subject.type}.${subject}`
}

function relayFrame(journal, config, event) {
  if (config.kind === 'inbox') return event.inboxDelivery
  if (config.kind === 'jira-owner') return jiraOwnerInbox(event)
  if (config.kind === 'state') {
    const state = event.stateObservation
    return state && config.subjectPrefixes.some(prefix => state.topic === prefix || state.topic.startsWith(prefix + '.')) &&
      journal.latestLiveStateSequence(state.topic) === event.sequence && state
  }
  if (!config.eventTypes.has(event.event_type) || event.stateObservation || event.inboxDelivery) return
  const { jiraOwnerRoute: _route, ...fact } = event
  return { ...fact, kind: 'fact', topic: factTopic(event) }
}

export async function publishPage(journal, config, js, sequence, signal) {
  for (const event of journal.events({ after: sequence, limit: pageSize })) {
    if (signal.aborted) break
    let ackAt = null
    if (event.source.mode !== 'fixture') {
      const frame = relayFrame(journal, config, event)
      try {
        if (frame) await js.publish(frame.topic, Buffer.from(JSON.stringify(frame)), {
          msgID: event.event_id,
          expect: { streamName: config.stream },
        })
      } catch (error) {
        // SDK errors can include connection details. Persist the failure class
        // and exact journal position without copying credentials or payloads.
        throw new RelayTransportError(`publish at journal #${event.sequence} failed (${error.name})`)
      }
      if (frame) ackAt = new Date().toISOString()
    }
    sequence = event.sequence
    journal.updateRelay(config.name, sequence, 'ok', null, ackAt)
  }
  return sequence
}

export async function runRelay(journal, config, seed, signal) {
  let sequence = journal.registerRelay(config)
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
          journal.updateRelay(config.name, sequence, 'connected')
        }
        const next = await publishPage(journal, config, js, sequence, signal)
        delay = 1000
        if (next === sequence) await sleep(delay, undefined, { signal })
        sequence = next
      } catch (error) {
        if (signal.aborted && error.name === 'AbortError') break
        if (!(error instanceof RelayTransportError)) throw error
        journal.updateRelay(config.name, sequence, 'retrying', error.message)
        console.error(`JetStream relay ${config.name}: ${error.message}; retry in ${delay / 1000}s`)
        await nc?.close()
        nc = undefined
        sequence = journal.registerRelay(config)
        await sleep(delay, undefined, { signal }).catch(error => {
          if (error.name !== 'AbortError') throw error
        })
        delay = Math.min(delay * 2, 30_000)
      }
    }
  } finally {
    await nc?.close()
  }
  journal.updateRelay(config.name, sequence, 'stopped')
}
