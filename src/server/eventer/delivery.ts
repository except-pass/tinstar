import { readFileSync } from 'node:fs'
import type { EventerDelivery, EventerDeliveryAttempt, EventerRecipientTarget } from '../../shared/eventer'
import { privateCredential } from '../reconciliation/credentials'
import { deliverMate, DeliveryError } from '../../../event-publisher/subscriber-destinations.js'
import type { EventerStore, StoredDeliveryRecord } from './store'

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
  inboxPublish?: (mate: string, event: {
    schema: 'tinstar.inbox.v1'
    event_id: string
    topic: string
    body: string
  }, msgId: string) => Promise<{ receiptId: string | null; status: 'accepted' | 'retrying' | 'lost_ack' }>
}

const nonRetryableHttpStatuses = new Set([400, 401, 403, 404, 405, 410, 422])

function readWebhookToken(tokenFile: string | null): string | null {
  if (!tokenFile) return null
  try {
    return privateCredential(tokenFile, false)
  } catch {
    try {
      return readFileSync(tokenFile, 'utf8').trim()
    } catch {
      throw new Error('Webhook token file could not be read')
    }
  }
}

export function createDefaultDeliveryTransport(
  timeoutMs = 15_000,
  inboxPublish?: DeliveryDispatcherOptions['inboxPublish'],
): DeliveryTransport {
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
      if (inboxPublish) {
        try {
          const res = await inboxPublish(mateName, inboxEvent, record.idempotency_key)
          if (res.status === 'accepted') {
            return {
              outcome: 'accepted',
              http_status: null,
              receipt_id: res.receiptId ?? record.delivery.delivery_id,
              error: null,
              via: 'tinstar-inbox',
            }
          }
          if (res.status === 'lost_ack') {
            return {
              outcome: 'lost_ack',
              http_status: null,
              receipt_id: res.receiptId,
              error: 'Inbox broker acknowledgment lost; retrying with same delivery identity',
              via: 'tinstar-inbox',
            }
          }
          return {
            outcome: 'failed_transient',
            http_status: null,
            receipt_id: res.receiptId,
            error: 'Inbox subscriber has not confirmed receipt yet',
            via: 'tinstar-inbox',
          }
        } catch (error) {
          return {
            outcome: 'failed_transient',
            http_status: null,
            receipt_id: null,
            error: error instanceof Error ? error.message : 'Inbox broker publish failed',
            via: 'tinstar-inbox',
          }
        }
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

      const receiptHeader = response.headers.get('x-receipt-id')
      await response.body?.cancel().catch(() => {})
      if (response.ok) {
        return {
          outcome: 'accepted',
          http_status: response.status,
          receipt_id: receiptHeader || idempotencyKey,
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
  private readonly inFlight = new Set<string>()

  constructor(private readonly store: EventerStore, options: DeliveryDispatcherOptions = {}) {
    this.maxAttempts = options.maxAttempts ?? 5
    this.initialBackoffMs = options.initialBackoffMs ?? 1000
    this.maxBackoffMs = options.maxBackoffMs ?? 60_000
    this.now = options.now ?? Date.now
    this.transport = options.transport ?? createDefaultDeliveryTransport(options.timeoutMs ?? 15_000, options.inboxPublish)
  }

  async deliverOne(deliveryId: string): Promise<EventerDelivery | null> {
    if (this.inFlight.has(deliveryId)) return null
    const record = this.store.getDelivery(deliveryId)
    if (!record) return null
    if (record.delivery.status !== 'pending' && record.delivery.status !== 'retrying') {
      return record.delivery
    }
    this.inFlight.add(deliveryId)
    try {
      const { recipient } = record.delivery
      let result: DeliveryTransportResult
      try {
        if (recipient.kind === 'mate' || recipient.kind === 'worker') {
          result = await this.transport.sendMate(recipient, record)
        } else if (recipient.kind === 'endpoint') {
          const token = readWebhookToken(record.webhook_token_file)
          result = await this.transport.sendWebhook(recipient.url, token, record)
        } else {
          // bot target: route via webhook if configured or mate inbox
          if (record.webhook_token_file || recipient.route.startsWith('https://') || recipient.route.startsWith('http://')) {
            const token = readWebhookToken(record.webhook_token_file)
            result = await this.transport.sendWebhook(recipient.route, token, record)
          } else {
            const mate = recipient.route.startsWith('inbox.mate.')
              ? recipient.route.slice('inbox.mate.'.length)
              : recipient.bot_id
            result = await this.transport.sendMate({
              target_id: recipient.target_id,
              kind: 'mate',
              mate,
              home: `/tmp/${mate}`,
              display_name: recipient.display_name,
            }, record)
          }
        }
      } catch (error) {
        result = {
          outcome: 'failed_terminal',
          http_status: null,
          receipt_id: null,
          error: error instanceof Error ? error.message : 'Delivery transport failed',
          via: recipient.kind === 'endpoint' ? 'webhook' : 'fm-inbox',
        }
      }

      const nowMs = this.now()
      const attemptCount = record.delivery.attempts.length + 1
      if (result.outcome === 'accepted') {
        return this.store.recordDeliveryAttempt(deliveryId, {
          ...result,
          nextStatus: 'accepted',
          parked_reason: null,
          next_attempt_at_ms: null,
        }, nowMs)
      }
      if (result.outcome === 'failed_terminal' || result.outcome === 'rejected' || attemptCount >= this.maxAttempts) {
        const parkedReason = result.error ?? `Delivery parked after ${attemptCount} attempt(s)`
        return this.store.recordDeliveryAttempt(deliveryId, {
          ...result,
          nextStatus: 'parked',
          parked_reason: parkedReason,
          next_attempt_at_ms: null,
        }, nowMs)
      }
      const backoffMs = Math.min(this.maxBackoffMs, this.initialBackoffMs * (2 ** Math.max(0, attemptCount - 1)))
      return this.store.recordDeliveryAttempt(deliveryId, {
        ...result,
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
    const settled = await Promise.allSettled(due.map(d => this.deliverOne(d.delivery.delivery_id)))
    const results: EventerDelivery[] = []
    for (const item of settled) {
      if (item.status === 'fulfilled' && item.value) results.push(item.value)
    }
    return results
  }
}
