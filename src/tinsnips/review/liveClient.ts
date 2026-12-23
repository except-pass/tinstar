import { apiFetch } from '../../apiClient'
import {
  LIVE_ACTIONS_OFF_MESSAGE,
  TINSNIPS_API_BASE,
  tinsnipsCardOkSchema,
  tinsnipsOperationOkSchema,
  tinsnipsQueueOkSchema,
  tinsnipsReviewOkSchema,
  tinsnipsSelectionOkSchema,
} from '../../shared/tinsnipsApi'
import { mapCardAnswer, mapQueueAnswer } from './mapAnswer'
import type { SkipInput, TinSnipsClient } from './client'
import type { CardAnswer, CardReceipt, QueueAnswer } from './types'

const UI_HEADERS = { 'X-Tinstar-UI': '1' }

async function readOk<T>(response: Response, parse: (value: unknown) => T): Promise<T> {
  const body: unknown = await response.json()
  if (!response.ok) {
    const message =
      body && typeof body === 'object' && 'error' in body
        ? String((body as { error?: { message?: string } }).error?.message ?? response.statusText)
        : response.statusText
    throw new Error(message || 'TinSnips request failed')
  }
  return parse(body)
}

function operationId(): string {
  return `op-${crypto.randomUUID()}`
}

export class LiveTinSnipsClient implements TinSnipsClient {
  readonly sample = false

  async loadQueue(): Promise<QueueAnswer> {
    const response = await apiFetch(`${TINSNIPS_API_BASE}/queue?scope=live`, { headers: UI_HEADERS })
    const parsed = await readOk(response, (value) => tinsnipsQueueOkSchema.parse(value))
    return mapQueueAnswer(parsed.data, false)
  }

  async loadCard(cardId: string): Promise<CardAnswer> {
    const response = await apiFetch(`${TINSNIPS_API_BASE}/card/${encodeURIComponent(cardId)}`, { headers: UI_HEADERS })
    const parsed = await readOk(response, (value) => tinsnipsCardOkSchema.parse(value))
    return mapCardAnswer(parsed.data, false)
  }

  async refreshEvidence(cardId: string): Promise<CardAnswer> {
    const response = await apiFetch(`${TINSNIPS_API_BASE}/review/${encodeURIComponent(cardId)}`, {
      method: 'POST',
      headers: { ...UI_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({ operation_id: operationId(), kind: 'refresh' }),
    })
    await readOk(response, (value) => tinsnipsReviewOkSchema.parse(value))
    return this.loadCard(cardId)
  }

  async skip(input: SkipInput): Promise<void> {
    const response = await apiFetch(`${TINSNIPS_API_BASE}/skip`, {
      method: 'POST',
      headers: { ...UI_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        operation_id: operationId(),
        card_key: input.cardId,
        review_cycle_id: input.reviewCycleId,
        packet_version: input.packetVersion,
        path: input.path,
        reason: input.path === 'request_changes' ? input.note : null,
        request_text: input.path === 'more_evidence' ? input.note : null,
      }),
    })
    await readOk(response, (value) => tinsnipsOperationOkSchema.parse(value))
  }

  async approve(cardIds: string[], snapshotId: string): Promise<CardReceipt[]> {
    const selectionResponse = await apiFetch(`${TINSNIPS_API_BASE}/selection`, {
      method: 'POST',
      headers: { ...UI_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        operation_id: operationId(),
        snapshot_id: snapshotId,
        card_keys: cardIds,
        filter: { filter: 'recommended' },
      }),
    })
    const selection = await readOk(selectionResponse, (value) => tinsnipsSelectionOkSchema.parse(value))
    const approveResponse = await apiFetch(`${TINSNIPS_API_BASE}/approve`, {
      method: 'POST',
      headers: { ...UI_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        operation_id: operationId(),
        selection_id: selection.data.selection_id,
        confirmed: true,
      }),
    })
    const operation = await readOk(approveResponse, (value) => tinsnipsOperationOkSchema.parse(value))
    return operation.data.items.map((item) => ({
      id: item.card_key,
      title: item.card_key,
      destination: item.destination ?? 'Done',
      result: item.receipt ?? item.result,
    }))
  }
}

export { LIVE_ACTIONS_OFF_MESSAGE }
