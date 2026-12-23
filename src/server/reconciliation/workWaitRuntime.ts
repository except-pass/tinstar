import { workflowStateStream, workflowSubjectPrefix } from '../../../event-publisher/ownerRouting.js'
import { setTimeout as sleep } from 'node:timers/promises'
import { connect, nkeyAuthenticator, type Msg } from '@nats-io/transport-node'
import { jetstream, jetstreamManager } from '@nats-io/jetstream'
import type { ReconciliationSources } from './index'
import { WorkWaits } from './workWaits'
import type { WorkWakeAttempt } from './waitProtocol'
import { log } from '../logger'

const stateStream = 'TINSTAR_STATES'
const stateDurable = 'work-waits'
const workflowDurable = 'workflow-waits'
const inboxStream = 'TINSTAR_INBOX'
const verification = 'tinstar.wait.verify'
const wakeId = /^event:wait-[0-9a-f]{64}$/
const routeKey = /^[0-9a-f]{64}$/
const attemptEpoch = /^[0-9a-f-]{36}$/

type InboxEvent = { schema: string; event_id: string; topic: string; body: string; route_key?: string }
type InboxReceipt = { sequence: number; streamCreated: string; consumerCreated: string }

function connectWaitBroker(server: string, seed: string) {
  const tls = new URL(server).protocol === 'tls:' ? { rejectUnauthorized: true } : undefined
  return connect({ servers: server, name: 'work-waits', inboxPrefix: '_INBOX.tinstar_work_waits',
    authenticator: nkeyAuthenticator(Buffer.from(seed)), reconnect: false, timeout: 5_000, tls })
}

function inboxBroker(nc: Awaited<ReturnType<typeof connect>>) {
  const js = jetstream(nc, { timeout: 5_000, checkAPI: false })
  let admin: ReturnType<typeof jetstreamManager> | undefined
  const info = async (mate: string) => {
    const manager = await (admin ??= jetstreamManager(nc, { timeout: 5_000, checkAPI: false }))
    return Promise.all([manager.streams.info(inboxStream), manager.consumers.info(inboxStream, mate)])
  }
  return {
    js,
    publish: async (mate: string, event: InboxEvent, msgID: string): Promise<InboxReceipt> => {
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
    receipt: async (mate: string, receipt: InboxReceipt): Promise<'pending' | 'acknowledged' | 'replaced'> => {
      const [stream, consumer] = await info(mate)
      if (consumer.created !== receipt.consumerCreated || stream.created !== receipt.streamCreated) return 'replaced'
      return consumer.ack_floor.stream_seq >= receipt.sequence ? 'acknowledged' : 'pending'
    },
  } as const
}

/** Creates a WorkWaits controller wired to the reconciliation sources and inbox broker. */
export function createWorkWaits(sources: Pick<ReconciliationSources, 'leases' | 'jiraWork' | 'workWaitSettings' | 'workWakeRoute' | 'isCardWaitClaimedByEventer'>,
  broker: {
    publish: (mate: string, event: InboxEvent, msgID: string) => Promise<InboxReceipt>
    receipt: (mate: string, receipt: InboxReceipt) => Promise<'pending' | 'acknowledged' | 'replaced'>
  }, warn: (message: string) => void) {
  const jira = sources.jiraWork!
  const settings = sources.workWaitSettings!
  return new WorkWaits(sources.leases, {
    list: () => jira.eventWaitCards(),
    read: card => jira.eventWait(card),
    route: (wait, purpose) => sources.workWakeRoute(wait, purpose),
    publish: (route, event) => broker.publish(route.mate, event, event.route_key ? `${event.event_id}:${event.route_key}` : event.event_id),
    receipt: (route, receipt) => broker.receipt(route.mate, receipt),
    warn,
    claimedByEventer: (cardId, generation) => sources.isCardWaitClaimedByEventer?.(cardId, generation) ?? false,
  }, Date.now, { respentNudgeHours: settings.respentNudgeHours })
}

export function startWorkWaits(sources: ReconciliationSources, seed?: string) {
  const settings = sources.workWaitSettings
  if (!settings) return () => {}
  const jira = sources.jiraWork
  if (!jira || !seed) {
    log.warn('work-waits', 'Configure a Jira work reader and the scoped work wait broker credential')
    return () => {}
  }

  const controller = new AbortController()
  const { signal } = controller
  const warn = (message: string) => log.warn('work-waits', message)
  const loop = async () => {
    let backoff = 1_000
    while (!signal.aborted) {
      let nc: Awaited<ReturnType<typeof connect>> | undefined
      let timer: ReturnType<typeof setInterval> | undefined
      let pass: Promise<void> | undefined
      try {
        nc = await connectWaitBroker(settings.server, seed)
        const broker = inboxBroker(nc)
        const { js } = broker
        const stateFeeds = [{ stream: stateStream, durable: stateDurable, filter: 'tinstar.state.>' }]
        if (settings.ownerRouting) {
          stateFeeds.push({ stream: workflowStateStream, durable: workflowDurable, filter: `${workflowSubjectPrefix}.>` })
        }
        const consumers = await Promise.all(stateFeeds.map(async ({ stream, durable, filter }) => {
          const consumer = await js.consumers.get(stream, durable)
          const { config } = await consumer.info()
          if (config.filter_subject !== filter || config.deliver_subject ||
              config.ack_policy !== 'explicit' || (config.max_deliver ?? -1) > 0) {
            throw new Error('Incompatible work wait state durable')
          }
          return consumer
        }))
        const ready = async () => {
          const states = await Promise.all(consumers.map(consumer => consumer.info()))
          return states.every(info => info.num_pending === 0 && info.num_ack_pending === 0)
        }
        const waits = createWorkWaits(sources, broker, warn)
        await waits.initialize()
        const sweep = () => {
          if (pass || signal.aborted) return
          pass = ready().then(async caughtUp => { if (caughtUp) await waits.reconcile() })
            .catch(() => warn('Jira wait reconciliation unavailable; retained handoffs will retry'))
            .finally(() => { pass = undefined })
        }
        const verify = async (message: Msg) => {
          let result: Awaited<ReturnType<WorkWaits['verify']>> = { status: 'retry' }
          try {
            const mate = message.subject.slice(verification.length + 1)
            const request = message.json<{ id?: string; route?: string; reserve?: boolean; attempt?: WorkWakeAttempt }>()
            const attempt = request?.attempt
            if (!request?.id || !wakeId.test(request.id) || !request.route || !routeKey.test(request.route)) {
              result = { status: 'obsolete' }
            } else if (typeof request.reserve === 'boolean' && attempt && typeof attempt.epoch === 'string' &&
                attemptEpoch.test(attempt.epoch) && Number.isSafeInteger(attempt.sequence) && attempt.sequence > 0 &&
                (attempt.started === 0 || attempt.started === 1) && await ready()) {
              result = await waits.verify(request.id, mate, request.route, request.reserve, attempt)
            }
          } catch { warn('Jira wait verification unavailable; mate delivery will retry') }
          message.respond(Buffer.from(JSON.stringify(result)))
        }
        nc.subscribe(`${verification}.*`, { callback: (error, message) => { if (!error) void verify(message) } })
        timer = setInterval(sweep, 60_000)
        timer.unref()
        backoff = 1_000
        const feeds = await Promise.all(consumers.map(consumer => consumer.consume({ max_messages: 1 })))
        const stop = () => feeds.forEach(messages => messages.stop())
        signal.addEventListener('abort', stop, { once: true })
        const receive = feeds.map(async messages => {
          for await (const message of messages) {
            if (signal.aborted) break
            let event: unknown
            try { event = message.json() } catch { warn('Unusable JSON in the wait state stream') }
            await waits.observe(message.subject, event)
            if (!(await message.ackAck({ timeout: 5_000 }))) throw new Error('State acknowledgment was not confirmed')
            sweep()
          }
        })
        try {
          if (signal.aborted) stop()
          sweep()
          await Promise.race(receive)
        } finally {
          signal.removeEventListener('abort', stop)
          stop()
          await Promise.allSettled(receive)
        }
      } catch {
        if (!signal.aborted) warn(`Work wait broker unavailable; retry in ${backoff / 1_000}s`)
      } finally {
        if (timer) clearInterval(timer)
        await nc?.close()
        await pass
      }
      if (!signal.aborted) await sleep(backoff, undefined, { signal }).catch(() => {})
      backoff = Math.min(30_000, backoff * 2)
    }
  }
  void loop().catch(() => warn('Work wait service exited'))
  return () => controller.abort()
}
