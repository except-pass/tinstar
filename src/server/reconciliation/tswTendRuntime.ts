import { setTimeout as sleep } from 'node:timers/promises'
import { connect, nkeyAuthenticator } from '@nats-io/transport-node'
import { jetstream } from '@nats-io/jetstream'
import type { ReconciliationSources } from './index'
import { InspectorReader } from '../inspector'
import { getConfigRoot } from '../configRoot'
import { TendReviewList } from './tendReviewList'
import { isInConfiguredProject, parseTendEvent, TswTendDebouncer, TswTendHandler } from './tswTend'
import { log } from '../logger'

function connectTendBroker(server: string, seed: string) {
  const tls = new URL(server).protocol === 'tls:' ? { rejectUnauthorized: true } : undefined
  return connect({
    servers: server,
    name: 'tsw-tend',
    inboxPrefix: '_INBOX.tinstar_tsw_tend',
    authenticator: nkeyAuthenticator(Buffer.from(seed)),
    reconnect: false,
    timeout: 5_000,
    tls,
  })
}

export function startTswTend(
  sources: Pick<ReconciliationSources, 'jiraWork' | 'tswTendSettings' | 'isCardWaitClaimedByEventer'> & { workflow?: Pick<ReconciliationSources['workflow'], 'readImplementationContract'> },
  seed?: string,
) {
  const settings = sources.tswTendSettings
  if (!settings) return () => {}
  const jira = sources.jiraWork
  if (!jira || !seed) {
    log.warn('tsw-tend', 'Configure Jira work mode and the scoped tend broker credential')
    return () => {}
  }

  const controller = new AbortController()
  const { signal } = controller
  const info = (message: string, detail?: Record<string, unknown>) => log.info('tsw-tend', message, detail)
  const warn = (message: string, detail?: Record<string, unknown>) => log.warn('tsw-tend', message, detail)

  let js: ReturnType<typeof jetstream> | undefined
  const publish = async (wake: { topic: string; event_id: string }) => {
    if (!js) throw new Error('Jira tend broker is not connected')
    await js.publish(wake.topic, Buffer.from(JSON.stringify(wake)), {
      msgID: wake.event_id,
      expect: { streamName: settings.stream },
    })
  }
  const reviewList = new TendReviewList({ jira, config: settings, configRoot: getConfigRoot(), publish, log: info, warn })
  const reviewListTimer = setInterval(() => {
    // Without the broker the list cannot go out, so Jira is not asked either.
    if (!js) return
    void reviewList.sendIfDue().catch(error => {
      warn(`Daily review list failed; will retry: ${error instanceof Error ? error.message : String(error)}`)
    })
  }, 60_000)
  reviewListTimer.unref()

  const loop = async () => {
    const inspector = settings.assembleReviewPacket ? new InspectorReader(jira, sources.workflow) : undefined
    const handler = new TswTendHandler({
      jira,
      config: settings,
      publishWake: publish,
      recordReviewArrival: occurredAt => reviewList.recordArrival(occurredAt),
      isCardWaitClaimedByEventer: sources.isCardWaitClaimedByEventer,
      ...(inspector ? {
        onReadyForReview: async issue => {
          const packet = await inspector.readCard(issue.cardId)
          info(`Assembled read-only review packet for ${packet.card_key}`, {
            review_cycle_id: packet.review_cycle_id,
            action: packet.recommendation.action,
            unmet: packet.recommendation.unmet_criterion_ids.length,
          })
        },
      } : {}),
      log: info,
    })
    let backoff = 1_000
    while (!signal.aborted) {
      let nc: Awaited<ReturnType<typeof connect>> | undefined
      let debouncer: TswTendDebouncer | undefined
      try {
        nc = await connectTendBroker(settings.server, seed)
        js = jetstream(nc, { timeout: 5_000, checkAPI: false })
        const consumer = await js.consumers.get(settings.stream, settings.durable)
        const { config } = await consumer.info()
        const filters = config.filter_subjects ?? (config.filter_subject ? [config.filter_subject] : [])
        if (config.ack_policy !== 'explicit' || config.deliver_subject || !filters.includes(settings.filterSubject)) {
          throw new Error('Incompatible Jira tend durable consumer')
        }
        debouncer = new TswTendDebouncer(
          settings.debounceMs,
          async burst => {
            const result = await handler.evaluateAndHandle(burst)
            if (result.dropped) {
              info(`Dropped ${result.key ?? burst.issueId} (${result.fromStatus ?? '?'} -> ${result.effectiveToStatus}): ${result.dropped}`)
            } else {
              info(`Processed ${result.key ?? burst.issueId} (${result.fromStatus ?? '?'} -> ${result.effectiveToStatus})`, {
                actions: result.actions.map(a => `${a.action}:${a.key}`).join(', '),
                wakes: result.wakes.length,
                ...(result.recheckInMs ? { recheckInMs: result.recheckInMs } : {}),
              })
            }
            return result.recheckInMs
          },
          (error, burst) => {
            warn(`Jira tend evaluation failed for ${burst.issueKey ?? burst.issueId}; will retry: ${error instanceof Error ? error.message : String(error)}`)
          },
        )
        backoff = 1_000
        info(`Jira tend consumer active (${settings.dryRun ? 'dry-run' : 'live'})`, {
          stream: settings.stream,
          durable: settings.durable,
          debounceMs: settings.debounceMs,
        })
        const messages = await consumer.consume({ max_messages: 32 })
        const stop = () => messages.stop()
        signal.addEventListener('abort', stop, { once: true })
        try {
          if (signal.aborted) stop()
          for await (const message of messages) {
            if (signal.aborted) break
            let parsed: unknown
            try {
              parsed = message.json()
            } catch {
              warn('Unusable JSON in Jira tend stream; acknowledging')
              await message.ackAck({ timeout: 5_000 }).catch(() => {})
              continue
            }
            const tendEvent = parseTendEvent(parsed)
            if (!tendEvent || !isInConfiguredProject(tendEvent, jira, settings.projectKeys)) {
              await message.ackAck({ timeout: 5_000 }).catch(() => {})
              continue
            }
            debouncer.enqueue(tendEvent, {
              ack: async () => {
                if (!(await message.ackAck({ timeout: 5_000 }))) {
                  throw new Error('Broker did not confirm tend message acknowledgment')
                }
              },
              nak: delay => message.nak(delay),
              working: () => message.working(),
            }, await handler.isRecheck(tendEvent))
          }
        } finally {
          signal.removeEventListener('abort', stop)
          stop()
        }
      } catch (error) {
        if (!signal.aborted) {
          warn(`Jira tend broker unavailable (${error instanceof Error ? error.message : String(error)}); retry in ${backoff / 1_000}s`)
        }
      } finally {
        await debouncer?.close({ nakPending: true })
        js = undefined
        await nc?.close()
      }
      if (!signal.aborted) await sleep(backoff, undefined, { signal }).catch(() => {})
      backoff = Math.min(30_000, backoff * 2)
    }
  }
  void loop().catch(() => warn('Jira tend service exited'))
  return () => {
    clearInterval(reviewListTimer)
    controller.abort()
  }
}
