import { existsSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { connect, nkeyAuthenticator, type NatsConnection } from '@nats-io/transport-node'
import { jetstream, jetstreamManager, JetStreamApiCodes, type Consumer } from '@nats-io/jetstream'
import { Journal } from '../../../event-publisher/journal.js'
import { workflowSubjectPrefix } from '../../../event-publisher/ownerRouting.js'
import type { EventerRecipientTarget, EventerSourceHealth } from '../../shared/eventer'
import { log } from '../logger'
import type { EventerConfig } from '../reconciliation/config'
import type { EventerDeliveryDispatcher, InboxBrokerHandle } from './delivery'
import { normalizeIncomingEvent } from './normalize'
import type { BrokerInboxReceipt, EventerStore } from './store'
import type { StreamCategory, StreamConsumerCatchup, TickCatchupContext } from './types'

export interface EventerBrokerOptions {
  seed?: string
  now?: () => number
  tickIntervalMs?: number
  observe?: (signal: AbortSignal) => void
  targetResolver?: (targetId: string) => { recipient: EventerRecipientTarget; webhookTokenFile?: string } | undefined
  onInboxBroker?: (handle: InboxBrokerHandle | undefined) => void
}

export function createInboxBrokerHandle(nc: NatsConnection, inboxStream: string): InboxBrokerHandle {
  const js = jetstream(nc, { timeout: 5_000, checkAPI: false })
  let admin: ReturnType<typeof jetstreamManager> | undefined
  const info = async (mate: string) => {
    const manager = await (admin ??= jetstreamManager(nc, { timeout: 5_000, checkAPI: false }))
    return Promise.all([manager.streams.info(inboxStream), manager.consumers.info(inboxStream, mate)])
  }
  return {
    async publish(mate, event, msgID): Promise<BrokerInboxReceipt> {
      const [stream, consumer] = await info(mate)
      if (consumer.config.filter_subject !== event.topic || consumer.config.ack_policy !== 'explicit' ||
          consumer.config.deliver_subject || (consumer.config.max_deliver ?? -1) > 0 ||
          stream.config.retention !== 'workqueue' || stream.config.storage !== 'file' ||
          stream.config.discard !== 'new' || stream.config.max_age > 0) {
        throw new Error('The destination inbox durable does not match the approved route')
      }
      const ack = await js.publish(event.topic, Buffer.from(JSON.stringify(event)), { msgID, expect: { streamName: inboxStream } })
      return { sequence: ack.seq, streamCreated: stream.created, consumerCreated: consumer.created }
    },
    async receipt(mate, receipt): Promise<'pending' | 'acknowledged' | 'replaced'> {
      const [stream, consumer] = await info(mate)
      if (consumer.created !== receipt.consumerCreated || stream.created !== receipt.streamCreated) return 'replaced'
      return consumer.ack_floor.stream_seq >= receipt.sequence ? 'acknowledged' : 'pending'
    },
  }
}

function connectEventerBroker(server: string, seed?: string) {
  const tls = new URL(server).protocol === 'tls:' ? { rejectUnauthorized: true } : undefined
  return connect({
    servers: server,
    name: 'tinstar-eventer',
    inboxPrefix: '_INBOX.tinstar_eventer',
    ...(seed ? { authenticator: nkeyAuthenticator(Buffer.from(seed)) } : {}),
    reconnect: false,
    timeout: 5_000,
    tls,
  })
}

export interface StreamFeedCandidate {
  category: StreamCategory
  stream: string
  durable: string
  filter: string
}

function isStreamNotFoundError(error: unknown): boolean {
  const err = error as { name?: string; err_code?: number; api_error?: { err_code?: number }; message?: string }
  return err?.name === 'StreamNotFoundError' ||
    err?.err_code === JetStreamApiCodes.StreamNotFound ||
    err?.api_error?.err_code === JetStreamApiCodes.StreamNotFound ||
    /\bstream not found\b/i.test(String(err?.message ?? ''))
}

/**
 * Probes configured upstream JetStream streams. Only explicit `stream not found`
 * removes an optional stream from catch-up requirements; timeouts or permission
 * errors keep the stream as disconnected with the reason and throw to retry.
 */
export async function probeBrokerStreams(
  streamsApi: { info(stream: string): Promise<unknown> },
  candidates: readonly StreamFeedCandidate[],
  streamCatchup: Map<StreamCategory, StreamConsumerCatchup>,
  nowMs: number,
): Promise<StreamFeedCandidate[]> {
  const active: StreamFeedCandidate[] = []
  for (const candidate of candidates) {
    try {
      await streamsApi.info(candidate.stream)
      active.push(candidate)
    } catch (error) {
      if (isStreamNotFoundError(error)) {
        streamCatchup.delete(candidate.category)
        continue
      }
      const errMsg = error instanceof Error ? error.message : String(error)
      const prev = streamCatchup.get(candidate.category)
      streamCatchup.set(candidate.category, {
        stream: candidate.stream,
        connected: false,
        caughtUp: false,
        caughtUpAtMs: prev?.caughtUpAtMs ?? null,
        disconnectedSinceMs: prev?.disconnectedSinceMs ?? nowMs,
        reason: errMsg,
      })
      throw error
    }
  }
  return active
}

export async function ensurePullConsumer(
  nc: NatsConnection,
  stream: string,
  durable: string,
  filterSubject: string,
): Promise<Consumer> {
  const js = jetstream(nc, { timeout: 5_000, checkAPI: false })
  try {
    const consumer = await js.consumers.get(stream, durable)
    const { config } = await consumer.info()
    if (config.ack_policy !== 'explicit' || config.deliver_subject) {
      throw new Error(`Incompatible durable consumer ${durable} on ${stream}`)
    }
    return consumer
  } catch (error) {
    const err = error as { message?: string; code?: string | number }
    if (err.message?.includes('Incompatible durable consumer')) throw error
    const manager = await jetstreamManager(nc, { timeout: 5_000, checkAPI: false })
    await manager.consumers.add(stream, {
      durable_name: durable,
      filter_subject: filterSubject,
      ack_policy: 'explicit',
      ack_wait: 45 * 1e9,
      max_ack_pending: 64,
    })
    return js.consumers.get(stream, durable)
  }
}

export function syncFromLocalJournal(
  store: EventerStore,
  journalPath: string,
  relayName: string | undefined,
  nowMs: number,
): void {
  if (!existsSync(journalPath)) return
  let journal: Journal | undefined
  try {
    journal = new Journal(journalPath, { readOnly: true })
    const sources = journal.sources() as Array<{
      source_id: string
      provider: string
      type: string
      health: string
      reason: string | null
      maxAgeMs?: number
      last_attempt_at: string | null
      last_success_at: string | null
    }>
    const accountingRows = relayName ? journal.relaySourceAccounting(relayName) as Array<{
      source_id: string
      from_position: number
      journal_position: number
      forwarded: number
      not_selected: number
      restricted: number
    }> : []
    const accBySource = new Map(accountingRows.map(r => [r.source_id, r]))
    const relayRow = relayName
      ? (journal.relayStatus() as Array<{
          name: string
          sequence: number
          accounting_from_seq?: number
          accounting_started_at?: string | null
        }>).find(r => r.name === relayName)
      : undefined
    const fromSeq = Number(relayRow?.accounting_from_seq ?? 0)
    const retired = sources.filter(s => s.health === 'deconfigured')
    const counts = new Map<string, number>()
    if (retired.length) {
      for (const row of journal.eventCountsBySource(relayRow?.sequence, fromSeq)) {
        counts.set(String(row.source_id), Number(row.n))
      }
    }
    const deconfigured = retired.map(({ source_id }) => {
      const acc = accBySource.get(source_id)
      const expected = counts.get(source_id) ?? 0
      counts.delete(source_id)
      return { source_id, expected, accounted: acc ? acc.forwarded + acc.not_selected + acc.restricted : 0 }
    })
    const expectedTotal = retired.length
      ? [...counts.values()].reduce((sum, count) => sum + count, 0)
      : Number(journal.totalEventCount(relayRow?.sequence, fromSeq))

    const mapped: EventerSourceHealth[] = sources
      .filter(s => s.health !== 'deconfigured')
      .map(s => {
        const acc = accBySource.get(s.source_id)
        const health: EventerSourceHealth['health'] =
          s.health === 'ok' ? 'ok'
            : s.health === 'partial' ? 'partial'
              : s.health === 'stale' ? 'stale'
                : s.health === 'unavailable' ? 'unavailable'
                  : s.health === 'unconnected' ? 'unconnected'
                    : 'unknown'
        return {
          source_id: s.source_id,
          provider: s.provider,
          family: normalizeIncomingEvent('', {
            schema: 'event-publisher.event.v1',
            event_id: 'probe',
            event_type: `${s.type}.observed`,
            source: { provider: s.provider, environment: 'staging' },
            subject: { type: s.type, id: 'probe' },
            observed_at: new Date(nowMs).toISOString(),
          })?.family ?? 'resource',
          health,
          reason: s.reason,
          last_observed_at: s.last_attempt_at,
          last_success_at: s.last_success_at,
          fresh_until: s.type === 'workflow-scan' && s.last_attempt_at && s.maxAgeMs
            ? new Date(Date.parse(s.last_attempt_at) + s.maxAgeMs).toISOString() : null,
          ...(s.type === 'workflow-scan' && s.last_attempt_at ? { workflow_scan: true as const } : {}),
          journal_accounting: acc
            ? {
                from_position: acc.from_position,
                journal_position: acc.journal_position,
                forwarded: acc.forwarded,
                not_selected: acc.not_selected,
                restricted: acc.restricted,
              }
            : relayRow && health === 'ok'
              ? {
                  from_position: fromSeq,
                  journal_position: relayRow.sequence,
                  forwarded: 0,
                  not_selected: 0,
                  restricted: 0,
                }
              : null,
        }
      })

    if (relayName && relayRow && fromSeq > 0) {
      store.recordPreAccountingNoticeOnce(
        fromSeq,
        relayRow.accounting_started_at ?? new Date(nowMs).toISOString(),
        nowMs,
      )
    }

    if (relayName) {
      store.syncJournalAccounting(mapped, expectedTotal, nowMs, deconfigured)
    }
  } catch (error) {
    log.warn('eventer', `Journal accounting sync failed: ${error instanceof Error ? error.message : String(error)}`)
  } finally {
    journal?.close()
  }
}

export interface StreamMessageHandle {
  subject: string
  seq: number
  info: { deliveryCount: number }
  json(): unknown
  ackAck(opts?: { timeout?: number }): Promise<boolean>
  nak(millis?: number): void
}

/**
 * Normalizes and ingests a single JetStream message into the Eventer store.
 * Unusable payloads record a coverage gap and ack; transient store errors nak
 * up to 3 delivery attempts before recording a gap and acking so the stream never wedges.
 */
export async function processStreamMessage(
  stream: string,
  msg: StreamMessageHandle,
  store: EventerStore,
  nowMs: number,
  targetResolver?: EventerBrokerOptions['targetResolver'],
): Promise<'ingested' | 'gap' | 'retry'> {
  const nowIso = new Date(nowMs).toISOString()
  let raw: unknown
  try {
    raw = msg.json()
  } catch {
    const detail = `Unusable JSON on stream ${stream} sequence ${msg.seq}`
    store.recordCoverageGap({
      gap_id: `gap:stream:${stream}:${msg.seq}`,
      source_id: null,
      reason: 'dropped_events',
      expected_count: 1,
      accounted_count: 0,
      missing_count: 1,
      from_cursor: String(msg.seq),
      to_cursor: String(msg.seq),
      detected_at: nowIso,
      detail,
    }, nowMs)
    log.warn('eventer', `${detail}; acknowledging`)
    await msg.ackAck({ timeout: 5_000 }).catch(() => {})
    return 'gap'
  }
  const normalized = normalizeIncomingEvent(msg.subject, raw, nowIso)
  if (!normalized) {
    const detail = `Rejected unnormalizable event on stream ${stream} sequence ${msg.seq}`
    store.recordCoverageGap({
      gap_id: `gap:stream:${stream}:${msg.seq}`,
      source_id: null,
      reason: 'dropped_events',
      expected_count: 1,
      accounted_count: 0,
      missing_count: 1,
      from_cursor: String(msg.seq),
      to_cursor: String(msg.seq),
      detected_at: nowIso,
      detail,
    }, nowMs)
    log.warn('eventer', `${detail}; acknowledging`)
    await msg.ackAck({ timeout: 5_000 }).catch(() => {})
    return 'gap'
  }
  let ingested = true
  try {
    if (normalized.kind === 'fact') {
      store.ingestFact(normalized, nowMs, targetResolver)
    } else {
      store.ingestState(normalized, nowMs, targetResolver)
    }
  } catch (err) {
    ingested = false
    const attempts = msg.info.deliveryCount
    const errSummary = (err instanceof Error ? err.message : String(err)).slice(0, 200)
    if (attempts < 3) {
      log.warn('eventer', `Store ingest failed on ${stream} seq ${msg.seq} attempt ${attempts}: ${errSummary}; scheduling redelivery`)
      msg.nak(500)
      return 'retry'
    }
    const detail = `Store ingest failed after ${attempts} attempts on stream ${stream} sequence ${msg.seq}: ${errSummary}`
    store.recordCoverageGap({
      gap_id: `gap:stream:${stream}:${msg.seq}`,
      source_id: normalized.source_id,
      reason: 'dropped_events',
      expected_count: 1,
      accounted_count: 0,
      missing_count: 1,
      from_cursor: String(msg.seq),
      to_cursor: String(msg.seq),
      detected_at: nowIso,
      detail,
    }, nowMs)
  }
  if (!(await msg.ackAck({ timeout: 5_000 }))) {
    throw new Error('Upstream JetStream acknowledgment not confirmed')
  }
  return ingested ? 'ingested' : 'gap'
}

/**
 * Starts the Eventer timer/delivery loop and, when broker settings are
 * configured, the single-durable-per-stream JetStream consumer loop.
 */
export function startEventerRuntime(
  config: Omit<EventerConfig, 'requireWaitRegistration'> & { requireWaitRegistration?: boolean },
  store: EventerStore,
  dispatcher: EventerDeliveryDispatcher,
  options: EventerBrokerOptions = {},
): () => void {
  const controller = new AbortController()
  const { signal } = controller
  const now = options.now ?? Date.now
  const tickMs = options.tickIntervalMs ?? 1_000

  const streamCatchup = new Map<StreamCategory, StreamConsumerCatchup>()
  let refreshCatchup: ((checkMs: number) => Promise<void>) | undefined
  if (config.broker) {
    streamCatchup.set('facts', {
      stream: config.broker.factsStream,
      connected: false,
      caughtUp: false,
      caughtUpAtMs: null,
      disconnectedSinceMs: now(),
      reason: 'Connecting to broker',
    })
    streamCatchup.set('states', {
      stream: config.broker.statesStream,
      connected: false,
      caughtUp: false,
      caughtUpAtMs: null,
      disconnectedSinceMs: now(),
      reason: 'Connecting to broker',
    })
    streamCatchup.set('workflows', {
      stream: config.broker.workflowsStream,
      connected: false,
      caughtUp: false,
      caughtUpAtMs: null,
      disconnectedSinceMs: now(),
      reason: 'Connecting to broker',
    })
  }

  let lastJournalSyncMs = -Infinity
  let tickInFlight = false
  const runTick = async () => {
    if (tickInFlight || signal.aborted) return
    tickInFlight = true
    try {
      const nowMs = now()
      if (config.journalPath && nowMs - lastJournalSyncMs >= 30_000) {
        lastJournalSyncMs = nowMs
        syncFromLocalJournal(store, config.journalPath, config.relayName, nowMs)
      }
      if (refreshCatchup) {
        await refreshCatchup(nowMs).catch(() => {})
      }
      const catchupContext: TickCatchupContext | undefined = config.broker
        ? { streams: new Map(streamCatchup), graceMs: config.broker.catchupGraceMs }
        : undefined
      store.processTicks(nowMs, options.targetResolver, catchupContext)
      options.observe?.(signal)
      await dispatcher.drainDue(nowMs)
    } catch (error) {
      if (!signal.aborted) {
        log.warn('eventer', `Tick/delivery pass error: ${error instanceof Error ? error.message : String(error)}`)
      }
    } finally {
      tickInFlight = false
    }
  }

  const timer = setInterval(() => { void runTick() }, tickMs)
  timer.unref()
  void runTick()

  if (config.broker) {
    const broker = config.broker
    const brokerLoop = async () => {
      let backoff = 1_000
      while (!signal.aborted) {
        let nc: NatsConnection | undefined
        try {
          nc = await connectEventerBroker(broker.server, options.seed)
          if (broker.inboxStream) {
            options.onInboxBroker?.(createInboxBrokerHandle(nc, broker.inboxStream))
          }
          const manager = await jetstreamManager(nc, { timeout: 5_000, checkAPI: false })
          const candidates: StreamFeedCandidate[] = [
            { category: 'facts', stream: broker.factsStream, durable: broker.factsDurable, filter: 'tinstar.fact.>' },
            { category: 'states', stream: broker.statesStream, durable: broker.statesDurable, filter: 'tinstar.state.>' },
            { category: 'workflows', stream: broker.workflowsStream, durable: broker.workflowsDurable, filter: `${workflowSubjectPrefix}.>` },
          ]
          const streamFeeds = await probeBrokerStreams(manager.streams, candidates, streamCatchup, now())
          if (!streamFeeds.length) {
            throw new Error('No configured Eventer upstream JetStream streams exist on broker')
          }
          const consumers = await Promise.all(
            streamFeeds.map(f => ensurePullConsumer(nc!, f.stream, f.durable, f.filter)),
          )
          const pollConsumers = async (checkMs: number) => {
            await Promise.all(streamFeeds.map(async (feed, index) => {
              const prev = streamCatchup.get(feed.category)
              try {
                const info = await consumers[index]!.info()
                const caughtUp = info.num_pending === 0 && info.num_ack_pending === 0
                streamCatchup.set(feed.category, {
                  stream: feed.stream,
                  connected: true,
                  caughtUp,
                  caughtUpAtMs: caughtUp ? checkMs : (prev?.caughtUpAtMs ?? null),
                  disconnectedSinceMs: null,
                  reason: caughtUp ? null : `${info.num_pending} pending, ${info.num_ack_pending} unacked`,
                })
              } catch (err) {
                streamCatchup.set(feed.category, {
                  stream: feed.stream,
                  connected: false,
                  caughtUp: false,
                  caughtUpAtMs: prev?.caughtUpAtMs ?? null,
                  disconnectedSinceMs: prev?.disconnectedSinceMs ?? checkMs,
                  reason: err instanceof Error ? err.message : String(err),
                })
              }
            }))
          }
          refreshCatchup = pollConsumers
          await pollConsumers(now())
          store.clearSourceHealth('eventer:broker')
          backoff = 1_000
          const iterators = await Promise.all(consumers.map(c => c.consume({ max_messages: 32 })))
          const stop = () => iterators.forEach(it => it.stop())
          signal.addEventListener('abort', stop, { once: true })
          const receive = iterators.map(async (messages, index) => {
            const feed = streamFeeds[index]!
            for await (const msg of messages) {
              if (signal.aborted) break
              const nowMs = now()
              const result = await processStreamMessage(feed.stream, msg, store, nowMs, options.targetResolver)
              if (result === 'retry') continue
              void dispatcher.drainDue(nowMs).catch(err => {
                if (!signal.aborted) {
                  log.warn('eventer', `Background delivery drain error: ${err instanceof Error ? err.message : String(err)}`)
                }
              })
            }
          })
          try {
            if (signal.aborted) stop()
            await Promise.race(receive)
          } finally {
            refreshCatchup = undefined
            for (const feed of streamFeeds) {
              const prev = streamCatchup.get(feed.category)
              streamCatchup.set(feed.category, {
                stream: feed.stream,
                connected: false,
                caughtUp: false,
                caughtUpAtMs: prev?.caughtUpAtMs ?? null,
                disconnectedSinceMs: prev?.disconnectedSinceMs ?? now(),
                reason: 'Disconnected from broker',
              })
            }
            signal.removeEventListener('abort', stop)
            stop()
            await Promise.allSettled(receive)
          }
        } catch (error) {
          if (!signal.aborted) {
            const errMsg = error instanceof Error ? error.message : String(error)
            const nowMs = now()
            const nowIso = new Date(nowMs).toISOString()
            const permissionDenied = /permission|authorization|violation|denied|unauthorized/i.test(errMsg)
            const detail = permissionDenied
              ? `NATS broker permission error: ${errMsg}`
              : `NATS broker unavailable: ${errMsg}`
            store.upsertSourceHealth({
              source_id: 'eventer:broker',
              provider: 'nats',
              family: 'resource',
              health: 'unavailable',
              reason: detail.slice(0, 500),
              last_observed_at: nowIso,
              last_success_at: null,
              fresh_until: null,
              journal_accounting: null,
            }, nowMs)
            log.warn('eventer', `Eventer broker unavailable (${errMsg}); retry in ${backoff / 1_000}s`)
          }
        } finally {
          options.onInboxBroker?.(undefined)
          await nc?.close()
        }
        if (!signal.aborted) await sleep(backoff, undefined, { signal }).catch(() => {})
        backoff = Math.min(30_000, backoff * 2)
      }
    }
    void brokerLoop().catch(() => log.warn('eventer', 'Eventer broker loop exited'))
  }

  return () => {
    clearInterval(timer)
    controller.abort()
  }
}
