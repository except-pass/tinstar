import { existsSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { connect, nkeyAuthenticator, type NatsConnection } from '@nats-io/transport-node'
import { jetstream, jetstreamManager, type Consumer } from '@nats-io/jetstream'
import { Journal } from '../../../event-publisher/journal.js'
import { workflowSubjectPrefix } from '../../../event-publisher/ownerRouting.js'
import type { EventerRecipientTarget, EventerSourceHealth } from '../../shared/eventer'
import { log } from '../logger'
import type { EventerConfig } from '../reconciliation/config'
import type { EventerDeliveryDispatcher, InboxBrokerHandle } from './delivery'
import { normalizeIncomingEvent } from './normalize'
import type { BrokerInboxReceipt, EventerStore } from './store'

export interface EventerBrokerOptions {
  seed?: string
  now?: () => number
  tickIntervalMs?: number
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
      ? (journal.relayStatus() as Array<{ name: string; sequence: number }>).find(r => r.name === relayName)
      : undefined
    const expectedTotal = Number(relayRow ? journal.totalEventCount(relayRow.sequence) : journal.totalEventCount())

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
            source: { provider: s.provider },
            subject: { type: s.type, id: 'probe' },
            observed_at: new Date(nowMs).toISOString(),
          })?.family ?? 'resource',
          health,
          reason: s.reason,
          last_observed_at: s.last_attempt_at,
          last_success_at: s.last_success_at,
          fresh_until: null,
          journal_accounting: acc
            ? {
                from_position: acc.from_position,
                journal_position: acc.journal_position,
                forwarded: acc.forwarded,
                not_selected: acc.not_selected,
                restricted: acc.restricted,
              }
            : null,
        }
      })

    if (mapped.length > 0 && relayName) {
      store.syncJournalAccounting(mapped, expectedTotal, nowMs)
    }
  } catch (error) {
    log.warn('eventer', `Journal accounting sync failed: ${error instanceof Error ? error.message : String(error)}`)
  } finally {
    journal?.close()
  }
}

/**
 * Starts the Eventer timer/delivery loop and, when broker settings are
 * configured, the single-durable-per-stream JetStream consumer loop.
 */
export function startEventerRuntime(
  config: EventerConfig,
  store: EventerStore,
  dispatcher: EventerDeliveryDispatcher,
  options: EventerBrokerOptions = {},
): () => void {
  const controller = new AbortController()
  const { signal } = controller
  const now = options.now ?? Date.now
  const tickMs = options.tickIntervalMs ?? 1_000

  let tickInFlight = false
  const runTick = async () => {
    if (tickInFlight || signal.aborted) return
    tickInFlight = true
    try {
      const nowMs = now()
      if (config.journalPath) {
        syncFromLocalJournal(store, config.journalPath, config.relayName, nowMs)
      }
      store.processTicks(nowMs, options.targetResolver)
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
          const streamFeeds: Array<{ stream: string; durable: string; filter: string }> = []
          const candidates = [
            { stream: broker.factsStream, durable: broker.factsDurable, filter: 'tinstar.fact.>' },
            { stream: broker.statesStream, durable: broker.statesDurable, filter: 'tinstar.state.>' },
            { stream: broker.workflowsStream, durable: broker.workflowsDurable, filter: `${workflowSubjectPrefix}.>` },
          ]
          for (const candidate of candidates) {
            try {
              await manager.streams.info(candidate.stream)
              streamFeeds.push(candidate)
            } catch {
              // Skip optional streams not provisioned on this broker.
            }
          }
          if (!streamFeeds.length) {
            throw new Error('No configured Eventer upstream JetStream streams exist on broker')
          }
          const consumers = await Promise.all(
            streamFeeds.map(f => ensurePullConsumer(nc!, f.stream, f.durable, f.filter)),
          )
          backoff = 1_000
          const iterators = await Promise.all(consumers.map(c => c.consume({ max_messages: 32 })))
          const stop = () => iterators.forEach(it => it.stop())
          signal.addEventListener('abort', stop, { once: true })
          const receive = iterators.map(async messages => {
            for await (const msg of messages) {
              if (signal.aborted) break
              const nowMs = now()
              const nowIso = new Date(nowMs).toISOString()
              let raw: unknown
              try {
                raw = msg.json()
              } catch {
                log.warn('eventer', `Unusable JSON on ${msg.subject}; acknowledging`)
                await msg.ackAck({ timeout: 5_000 }).catch(() => {})
                continue
              }
              const normalized = normalizeIncomingEvent(msg.subject, raw, nowIso)
              if (normalized) {
                if (normalized.kind === 'fact') {
                  store.ingestFact(normalized, nowMs, options.targetResolver)
                } else {
                  store.ingestState(normalized, nowMs, options.targetResolver)
                }
              }
              if (!(await msg.ackAck({ timeout: 5_000 }))) {
                throw new Error('Upstream JetStream acknowledgment not confirmed')
              }
              await dispatcher.drainDue(nowMs)
            }
          })
          try {
            if (signal.aborted) stop()
            await Promise.race(receive)
          } finally {
            signal.removeEventListener('abort', stop)
            stop()
            await Promise.allSettled(receive)
          }
        } catch (error) {
          if (!signal.aborted) {
            log.warn('eventer', `Eventer broker unavailable (${error instanceof Error ? error.message : String(error)}); retry in ${backoff / 1_000}s`)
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
