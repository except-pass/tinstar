import type { EventerListener, EventerDelivery, EventerDeliveryAttempt, EventerRecipientTarget } from '../../shared/eventer'
import { privateCredential } from '../reconciliation/credentials'
import { deliverMate, DeliveryError } from '../../../event-publisher/subscriber-destinations.js'
import type { BrokerInboxReceipt, EventerStore, StoredDeliveryRecord } from './store'
import type { CardWaitAdapter, ResolvedTargetBinding } from './types'

export interface InboxBrokerHandle {
  publish(
    mate: string,
    event: { schema: 'tinstar.inbox.v1'; event_id: string; topic: string; body: string },
    msgId: string,
  ): Promise<BrokerInboxReceipt>
  receipt(mate: string, receipt: BrokerInboxReceipt): Promise<'pending' | 'acknowledged' | 'replaced'>
}

export interface DeliveryTransportResult {
  outcome: EventerDeliveryAttempt['outcome']
  http_status: number | null
  receipt_id: string | null
  error: string | null
  via: string | null
}

export interface DeliveryTransport {
  sendMate(
    target: Extract<EventerRecipientTarget, { kind: 'mate' | 'worker' }>,
    record: StoredDeliveryRecord,
  ): Promise<DeliveryTransportResult>
  sendWebhook(
    url: string,
    token: string | null,
    record: StoredDeliveryRecord,
  ): Promise<DeliveryTransportResult>
}

export interface DeliveryDispatcherOptions {
  maxAttempts?: number
  initialBackoffMs?: number
  maxBackoffMs?: number
  timeoutMs?: number
  now?: () => number
  transport?: DeliveryTransport
  getInboxBroker?: () => InboxBrokerHandle | undefined
  targetResolver?: (targetId: string) => ResolvedTargetBinding | undefined
  getCardWaitAdapter?: () => CardWaitAdapter | undefined
}

const nonRetryableHttpStatuses = new Set([400, 401, 403, 404, 405, 410, 422])

function readWebhookToken(tokenFile: string | null): string | null {
  if (!tokenFile) return null
  try {
    return privateCredential(tokenFile, false)
  } catch {
    throw new Error('Webhook credential file unavailable or has unsafe permissions')
  }
}

export function createDefaultDeliveryTransport(timeoutMs = 15_000): DeliveryTransport {
  return {
    async sendMate(target, record) {
      const mateName = target.kind === 'mate' ? target.mate : target.home.split('/').filter(Boolean).pop() ?? 'mate'
      const topic = `inbox.mate.${mateName}`
      const inboxEvent = {
        schema: 'tinstar.inbox.v1' as const,
        event_id: record.delivery.delivery_id,
        topic,
        body: record.message,
      }
      try {
        const receiptId = await deliverMate({ home: target.home }, inboxEvent, record.idempotency_key)
        return {
          outcome: 'accepted',
          http_status: null,
          receipt_id: String(receiptId),
          error: null,
          via: 'fm-inbox',
        }
      } catch (error) {
        if (error instanceof DeliveryError) {
          const savedOnly = error.receiptId !== null
          return {
            outcome: savedOnly ? 'lost_ack' : 'failed_transient',
            http_status: null,
            receipt_id: error.receiptId ? String(error.receiptId) : null,
            error: error.message,
            via: 'fm-inbox',
          }
        }
        return {
          outcome: 'failed_transient',
          http_status: null,
          receipt_id: null,
          error: error instanceof Error ? error.message : 'Mate inbox delivery failed',
          via: 'fm-inbox',
        }
      }
    },

    async sendWebhook(url, token, record) {
      const idempotencyKey = record.idempotency_key
      const payload = {
        schema: 'tinstar.webhook.v1',
        event_id: record.delivery.delivery_id,
        action_id: record.delivery.action_id,
        listener_id: record.delivery.listener_id,
        listener_revision: record.delivery.listener_revision,
        cause: record.delivery.cause,
        match_event_id: record.delivery.match_event_id,
        message: record.message,
      }
      let response: Response
      try {
        response = await fetch(url, {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
          headers: {
            'content-type': 'application/json',
            'idempotency-key': idempotencyKey,
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify(payload),
        })
      } catch (error) {
        const isTimeout = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')
        return {
          outcome: isTimeout ? 'timeout' : 'failed_transient',
          http_status: null,
          receipt_id: null,
          error: isTimeout ? 'Webhook request timed out' : 'Webhook receiver unreachable',
          via: 'webhook',
        }
      }

      const rawReceipt = response.headers.get('x-receipt-id')?.trim()
      const receiptId = rawReceipt && rawReceipt.length > 0 ? rawReceipt : null
      await response.body?.cancel().catch(() => {})
      if (response.ok) {
        return {
          outcome: 'accepted',
          http_status: response.status,
          receipt_id: receiptId,
          error: null,
          via: 'webhook',
        }
      }
      if (nonRetryableHttpStatuses.has(response.status)) {
        return {
          outcome: response.status === 400 ? 'rejected' : 'failed_terminal',
          http_status: response.status,
          receipt_id: null,
          error: `Webhook rejected delivery with HTTP ${response.status}`,
          via: 'webhook',
        }
      }
      return {
        outcome: 'failed_transient',
        http_status: response.status,
        receipt_id: null,
        error: `Webhook returned transient HTTP ${response.status}`,
        via: 'webhook',
      }
    },
  }
}

export class EventerDeliveryDispatcher {
  private readonly maxAttempts: number
  private readonly initialBackoffMs: number
  private readonly maxBackoffMs: number
  private readonly now: () => number
  private readonly transport: DeliveryTransport
  private readonly getInboxBroker?: () => InboxBrokerHandle | undefined
  private readonly targetResolver?: (targetId: string) => ResolvedTargetBinding | undefined
  private readonly getCardWaitAdapter?: () => CardWaitAdapter | undefined
  private readonly inFlight = new Set<string>()

  constructor(private readonly store: EventerStore, options: DeliveryDispatcherOptions = {}) {
    this.maxAttempts = options.maxAttempts ?? 5
    this.initialBackoffMs = options.initialBackoffMs ?? 1000
    this.maxBackoffMs = options.maxBackoffMs ?? 60_000
    this.now = options.now ?? Date.now
    this.transport = options.transport ?? createDefaultDeliveryTransport(options.timeoutMs ?? 15_000)
    this.getInboxBroker = options.getInboxBroker
    this.targetResolver = options.targetResolver
    this.getCardWaitAdapter = options.getCardWaitAdapter
  }

  private async deliverViaInboxStream(
    mateName: string,
    record: StoredDeliveryRecord,
  ): Promise<{ result: DeliveryTransportResult; waitingForReceiver: boolean }> {
    const broker = this.getInboxBroker?.()
    if (!broker) {
      return {
        result: {
          outcome: 'failed_transient',
          http_status: null,
          receipt_id: null,
          error: 'waiting for the receiver (inbox broker unavailable)',
          via: 'tinstar-inbox',
        },
        waitingForReceiver: true,
      }
    }
    const topic = `inbox.mate.${mateName}`
    const inboxEvent = {
      schema: 'tinstar.inbox.v1' as const,
      event_id: record.delivery.delivery_id,
      topic,
      body: record.message,
    }
    let receipt = record.broker_receipt
    if (!receipt) {
      try {
        receipt = await broker.publish(mateName, inboxEvent, record.idempotency_key)
        this.store.setBrokerReceipt(record.delivery.delivery_id, receipt)
      } catch (error) {
        return {
          result: {
            outcome: 'failed_transient',
            http_status: null,
            receipt_id: null,
            error: error instanceof Error ? error.message : 'Inbox broker publish failed',
            via: 'tinstar-inbox',
          },
          waitingForReceiver: false,
        }
      }
    }
    try {
      const state = await broker.receipt(mateName, receipt)
      if (state === 'acknowledged') {
        return {
          result: {
            outcome: 'accepted',
            http_status: null,
            receipt_id: `inbox:${receipt.sequence}`,
            error: null,
            via: 'tinstar-inbox',
          },
          waitingForReceiver: false,
        }
      }
      if (state === 'replaced') {
        this.store.setBrokerReceipt(record.delivery.delivery_id, null)
        return {
          result: {
            outcome: 'lost_ack',
            http_status: null,
            receipt_id: null,
            error: 'Inbox stream or consumer replaced before receiver acknowledgment',
            via: 'tinstar-inbox',
          },
          waitingForReceiver: false,
        }
      }
      return {
        result: {
          outcome: 'failed_transient',
          http_status: null,
          receipt_id: null,
          error: 'waiting for the receiver',
          via: 'tinstar-inbox',
        },
        waitingForReceiver: true,
      }
    } catch (error) {
      return {
        result: {
          outcome: 'failed_transient',
          http_status: null,
          receipt_id: null,
          error: error instanceof Error ? error.message : 'waiting for the receiver',
          via: 'tinstar-inbox',
        },
        waitingForReceiver: true,
      }
    }
  }

  private recordTransientCardWaitRetry(
    deliveryId: string,
    record: StoredDeliveryRecord,
    reason: string,
    via: string,
  ): EventerDelivery {
    const retryNow = this.now()
    const priorAttempts = record.delivery.attempts.length - record.cycle_start
    const backoffMs = Math.min(this.maxBackoffMs, this.initialBackoffMs * (2 ** priorAttempts))
    return this.store.recordDeliveryAttempt(deliveryId, {
      outcome: 'failed_transient',
      http_status: null,
      receipt_id: null,
      error: reason,
      via,
      waitingForReceiver: true,
      nextStatus: 'retrying',
      parked_reason: null,
      next_attempt_at_ms: retryNow + backoffMs,
    }, retryNow)
  }

  async deliverOne(deliveryId: string, ready?: Set<string>): Promise<EventerDelivery | null> {
    if (this.inFlight.has(deliveryId)) return null
    const record = this.store.getDelivery(deliveryId)
    if (!record) return null
    if (record.delivery.status !== 'pending' && record.delivery.status !== 'retrying') {
      return record.delivery
    }
    const notice = this.store.noticeFor(deliveryId, this.now())
    if (notice && !notice.body && !(ready && notice.ready)) return null
    if (notice?.body) record.message = notice.body
    this.inFlight.add(deliveryId)
    try {
      const { recipient } = record.delivery
      const resolvedBinding = this.targetResolver ? this.targetResolver(recipient.target_id) : undefined
      let result: DeliveryTransportResult
      let waitingForReceiver = false
      let execution: EventerDelivery['execution'] | undefined

      const listener = this.store.getListener(record.delivery.listener_id)
      const cardBinding = listener?.card_binding ?? (record.delivery.card_id && record.delivery.card_key
        ? { card_id: record.delivery.card_id, card_key: record.delivery.card_key, wait_generation: '' }
        : null)

      if (cardBinding && !notice?.body) {
        const inactive = (bound: EventerListener) => bound.status === 'cancelled' || bound.status === 'failed_to_arm' ||
          (bound.status === 'paused' && this.store.getCardWaitIntent(bound.operation_id)?.phase !== 'armed')
        if (!listener || inactive(listener)) {
          return this.store.obsoleteCardWaitDeliveryAndCancelListener(
            deliveryId,
            listener ? `Bound card wait listener is ${listener.status}` : 'Bound card wait listener not found',
            this.now(),
          )
        }
        const adapter = this.getCardWaitAdapter?.()
        const resolveVia = record.action_kind === 'resolve_wait' ? 'jira-resolve-wait' : 'tinstar-inbox'
        if (!adapter) {
          return this.recordTransientCardWaitRetry(deliveryId, record, 'Card wait reader unavailable; waiting to recheck card', resolveVia)
        }

        const intent = this.store.getCardWaitIntent(listener.operation_id)
        const recheck = await adapter.recheckCardWait({
          card_id: cardBinding.card_id,
          card_key: cardBinding.card_key,
          wait_generation: cardBinding.wait_generation,
          expected_owner: record.delivery.owner ?? intent?.expected_owner ?? null,
          expected_blocker: intent?.blocker,
          resolve_stage: record.resolve_stage,
          resolve_operation_id: `ev-res:${deliveryId}`,
        })

        if (recheck.status === 'unavailable') {
          return this.recordTransientCardWaitRetry(deliveryId, record, recheck.reason, resolveVia)
        }

        if (recheck.status === 'mismatch') {
          return this.store.obsoleteCardWaitDeliveryAndCancelListener(deliveryId, recheck.reason, this.now())
        }

        const latestDelivery = this.store.getDelivery(deliveryId)
        const latestListener = this.store.getListener(listener.listener_id)
        if (!latestDelivery || (latestDelivery.delivery.status !== 'pending' && latestDelivery.delivery.status !== 'retrying')) {
          return latestDelivery?.delivery ?? null
        }
        if (!latestListener || inactive(latestListener)) {
          return this.store.obsoleteCardWaitDeliveryAndCancelListener(
            deliveryId,
            latestListener ? `Bound card wait listener became ${latestListener.status}` : 'Bound card wait listener removed',
            this.now(),
          )
        }

        if (record.action_kind === 'resolve_wait' && record.delivery.cause === 'match') {
          this.store.markDeliveryResolveStage(deliveryId, 'resolving', this.now())
          const hasOtherEventer = this.store.hasOtherActiveCardWaits(cardBinding.card_id, listener.listener_id)
          const resolved = await adapter.resolveCardWait({
            card_id: cardBinding.card_id,
            card_key: recheck.card_key,
            delivery_id: deliveryId,
            listener_id: listener.listener_id,
            wait_generation: recheck.wait_generation,
            match_event_id: record.delivery.match_event_id,
            condition_summary: listener.status_reason ?? listener.label,
            has_other_active_eventer_waits: hasOtherEventer,
            snapshot: recheck.snapshot,
          })
          if (resolved.status === 'mismatch') {
            return this.store.obsoleteCardWaitDeliveryAndCancelListener(deliveryId, resolved.reason, this.now())
          }
          if (resolved.status === 'unavailable') {
            return this.recordTransientCardWaitRetry(deliveryId, record, resolved.reason, 'jira-resolve-wait')
          }
          if (resolved.status === 'held') {
            const heldNow = this.now()
            return this.store.recordDeliveryAttempt(deliveryId, {
              outcome: 'rejected',
              http_status: null,
              receipt_id: null,
              error: resolved.reason,
              via: 'jira-resolve-wait',
              nextStatus: 'parked',
              parked_reason: resolved.reason,
              next_attempt_at_ms: null,
            }, heldNow)
          }
          const doneNow = this.now()
          const accepted = this.store.recordDeliveryAttempt(deliveryId, {
            outcome: 'accepted',
            http_status: null,
            receipt_id: resolved.receipt_id,
            error: null,
            via: 'jira-resolve-wait',
            nextStatus: 'accepted',
            parked_reason: null,
            next_attempt_at_ms: null,
            execution: {
              status: 'carried_out',
              observed_at: new Date(doneNow).toISOString(),
              evidence_pointer: recheck.card_key,
              summary: resolved.summary,
            },
          }, doneNow)
          const current = this.store.getListener(listener.listener_id)
          if (accepted.status === 'accepted' && (current?.status === 'armed' || current?.status === 'paused')) {
            this.store.cancelListener(current.listener_id, current.caller, resolved.summary, doneNow)
          }
          return accepted
        }
      }

      // Check each bound wait before freezing the batch. Retries use the same frozen payload.
      if (notice?.ready && ready && (!this.targetResolver || resolvedBinding)) {
        ready.add(deliveryId)
        return null
      }
      if (this.targetResolver && !resolvedBinding) {
        result = {
          outcome: 'failed_terminal',
          http_status: null,
          receipt_id: null,
          error: `Target ${recipient.target_id} is no longer in the configuration`,
          via: recipient.kind === 'endpoint' ? 'webhook' : 'tinstar-inbox',
        }
      } else {
        try {
          if (recipient.kind === 'mate' || recipient.kind === 'worker') {
            const mateName = recipient.kind === 'mate'
              ? recipient.mate
              : recipient.home.split('/').filter(Boolean).pop() ?? ''
            if (resolvedBinding?.local === true) {
              result = await this.transport.sendMate(recipient, record)
            } else {
              if (!mateName) {
                result = {
                  outcome: 'failed_terminal',
                  http_status: null,
                  receipt_id: null,
                  error: 'Target has no mate inbox route',
                  via: 'tinstar-inbox',
                }
              } else {
                const inboxRes = await this.deliverViaInboxStream(mateName, record)
                result = inboxRes.result
                waitingForReceiver = inboxRes.waitingForReceiver
              }
            }
          } else if (recipient.kind === 'endpoint') {
            const token = readWebhookToken(resolvedBinding?.webhookTokenFile ?? record.webhook_token_file)
            result = await this.transport.sendWebhook(recipient.url, token, record)
          } else {
            // bot target: use configured webhookUrl, local home, or inbox.mate.<mate>
            const webhookUrl = resolvedBinding?.webhookUrl
            const tokenFile = resolvedBinding?.webhookTokenFile ?? record.webhook_token_file
            if (webhookUrl) {
              const token = readWebhookToken(tokenFile)
              result = await this.transport.sendWebhook(webhookUrl, token, record)
            } else if (resolvedBinding?.local === true && resolvedBinding.home) {
              result = await this.transport.sendMate({
                target_id: recipient.target_id,
                kind: 'mate',
                mate: recipient.bot_id,
                home: resolvedBinding.home,
                display_name: recipient.display_name,
              }, record)
            } else if (recipient.route.startsWith('inbox.mate.')) {
              const mateName = recipient.route.slice('inbox.mate.'.length)
              if (!mateName) {
                result = {
                  outcome: 'failed_terminal',
                  http_status: null,
                  receipt_id: null,
                  error: 'Bot target has an empty inbox route',
                  via: 'tinstar-inbox',
                }
              } else {
                const inboxRes = await this.deliverViaInboxStream(mateName, record)
                result = inboxRes.result
                waitingForReceiver = inboxRes.waitingForReceiver
              }
            } else {
              result = {
                outcome: 'failed_terminal',
                http_status: null,
                receipt_id: null,
                error: 'Bot target has no configured delivery route',
                via: 'tinstar-inbox',
              }
            }
          }
        } catch (error) {
          result = {
            outcome: 'failed_terminal',
            http_status: null,
            receipt_id: null,
            error: error instanceof Error ? error.message : 'Delivery transport failed',
            via: recipient.kind === 'endpoint' ? 'webhook' : 'tinstar-inbox',
          }
        }
      }

      const nowMs = this.now()
      const attemptCount = record.cycle_attempts + 1
      if (result.outcome === 'accepted') {
        return this.store.recordDeliveryAttempt(deliveryId, {
          ...result,
          nextStatus: 'accepted',
          parked_reason: null,
          next_attempt_at_ms: null,
          execution,
        }, nowMs)
      }
      if (result.outcome === 'failed_terminal' || result.outcome === 'rejected' || (!waitingForReceiver && attemptCount >= this.maxAttempts)) {
        const parkedReason = result.error ?? `Delivery parked after ${attemptCount} attempt(s)`
        return this.store.recordDeliveryAttempt(deliveryId, {
          ...result,
          nextStatus: 'parked',
          parked_reason: parkedReason,
          next_attempt_at_ms: null,
        }, nowMs)
      }
      const priorAttempts = record.delivery.attempts.length - record.cycle_start
      const backoffMs = Math.min(this.maxBackoffMs, this.initialBackoffMs * (2 ** priorAttempts))
      return this.store.recordDeliveryAttempt(deliveryId, {
        ...result,
        waitingForReceiver,
        nextStatus: 'retrying',
        parked_reason: null,
        next_attempt_at_ms: nowMs + backoffMs,
      }, nowMs)
    } finally {
      this.inFlight.delete(deliveryId)
    }
  }

  /**
   * Dispatches all due deliveries independently so one failing receiver never
   * blocks unrelated deliveries.
   */
  async drainDue(nowMs = this.now()): Promise<EventerDelivery[]> {
    const due = this.store.getDueDeliveries(nowMs)
    if (!due.length) return []
    const ready = new Set<string>()
    const settled = await Promise.allSettled(due.map(d => this.deliverOne(d.delivery.delivery_id, ready)))
    const batches = this.store.prepareNoticeDeliveries(ready, nowMs)
    settled.push(...await Promise.allSettled(batches.map(id => this.deliverOne(id))))
    const results: EventerDelivery[] = []
    for (const item of settled) {
      if (item.status === 'fulfilled' && item.value) results.push(item.value)
    }
    return results
  }
}
