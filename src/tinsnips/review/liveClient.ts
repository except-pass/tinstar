import { apiFetch } from '../../apiClient'
import { SelectionChanged } from './client'
import {
  TINSNIPS_API_BASE,
  tinsnipsCardOkSchema,
  tinsnipsOperationOkSchema,
  tinsnipsQueueOkSchema,
  tinsnipsReviewOkSchema,
  tinsnipsSelectionOkSchema,
  type TinsnipsOperationAnswer,
} from '../../shared/tinsnipsApi'
import { mapCardAnswer, mapQueueAnswer } from './mapAnswer'
import type { ApproveIntent, ApproveItem, SkipInput, TinSnipsClient } from './client'
import { MAY_HAVE_ARRIVED, NEVER_ARRIVED, neverArrived } from './operationId'
import type { ActionResult, CardAnswer, CardReceipt, QueueAnswer } from './types'

const UI_HEADERS = { 'X-Tinstar-UI': '1' }

class LostAnswerError extends Error {
  constructor(message = 'The server answer was lost.') {
    super(message)
    this.name = 'LostAnswerError'
  }
}

function isLostAnswer(err: unknown): boolean {
  return err instanceof LostAnswerError || err instanceof TypeError
}

function isRetryableRead(err: unknown): boolean {
  return isLostAnswer(err) || (err instanceof Error && /could not be read|BACKEND_UNAVAILABLE|Failed to fetch|NetworkError/i.test(err.message))
}

function readFailure(err: unknown): Error {
  if (err instanceof Error && err.message && err.message !== 'The server answer was lost.'
    && err.message !== 'The server answer could not be read.') return err
  return new Error('The review page could not read the server. Try again.')
}

async function readWithRetry<T>(read: () => Promise<T>): Promise<T> {
  const started = Date.now()
  let last: unknown
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      return await read()
    } catch (err) {
      last = err
      if (!isRetryableRead(err) || attempt === 3 || Date.now() - started >= 10_000) break
      const pause = Math.min(2500, 800 * (attempt + 1), Math.max(0, 10_000 - (Date.now() - started)))
      if (pause) await new Promise(resolve => setTimeout(resolve, pause))
    }
  }
  if (neverArrived(last)) throw new Error(NEVER_ARRIVED)
  throw readFailure(last)
}

function offlineNow(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false
}

async function writeWithReadBack<T>(post: () => Promise<T>, read: () => Promise<T | null>): Promise<T> {
  if (offlineNow()) throw new Error(NEVER_ARRIVED)
  try {
    return await post()
  } catch (err) {
    if (!isLostAnswer(err)) throw err
    const found = await read()
    if (found) return found
    try {
      return await post()
    } catch (again) {
      if (!isLostAnswer(again)) throw again
      const againFound = await read()
      if (againFound) return againFound
      throw new Error(MAY_HAVE_ARRIVED)
    }
  }
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json()
  } catch {
    throw new LostAnswerError()
  }
}

async function readOk<T>(response: Response, parse: (value: unknown) => T): Promise<T> {
  const body = await readJson(response)
  if (!response.ok) {
    const message =
      body && typeof body === 'object' && 'error' in body
        ? String((body as { error?: { message?: string } }).error?.message ?? response.statusText)
        : response.statusText
    throw new Error(message || 'TinSnips request failed')
  }
  try {
    return parse(body)
  } catch {
    throw new LostAnswerError('The server answer could not be read.')
  }
}

function asResult(value: string): ActionResult {
  if (value === 'accepted' || value === 'skipped' || value === 'failed' || value === 'uncertain') return value
  return 'uncertain'
}

function receiptsFrom(operation: TinsnipsOperationAnswer): CardReceipt[] {
  return operation.items.map((item) => ({
    id: item.card_key,
    title: item.card_title,
    destination: item.destination,
    result: asResult(item.result),
    reason: item.reason,
    receipt: item.receipt,
  }))
}

function skipReceiptFrom(operation: TinsnipsOperationAnswer, cardId: string): CardReceipt {
  const skip = operation.skip
  if (skip) {
    return {
      id: skip.card_key,
      title: operation.items.find(entry => entry.card_key === skip.card_key)?.card_title ?? skip.card_key,
      destination: null,
      result: asResult(skip.result),
      reason: skip.reason,
      receipt: skip.receipt,
    }
  }
  const item = operation.items.find((entry) => entry.card_key === cardId) ?? operation.items[0]
  if (!item) throw new Error('The skip answer did not include a receipt.')
  return {
    id: item.card_key,
    title: item.card_title,
    destination: item.destination,
    result: asResult(item.result),
    reason: item.reason,
    receipt: item.receipt,
  }
}

export class LiveTinSnipsClient implements TinSnipsClient {
  constructor(private readonly scope: 'live' | 'isolated' = 'live') {}

  get sample() {
    return this.scope === 'isolated'
  }

  async loadQueue(onCount?: (count: number) => void, wait = false): Promise<QueueAnswer> {
    return readWithRetry(async () => {
      const url = `${TINSNIPS_API_BASE}/queue?scope=${this.scope}${wait ? '&wait=1' : ''}`
      if (onCount) {
        // Progress is optional. A proxy that drops HEAD must not prevent reading the queue.
        const progress = await apiFetch(`${TINSNIPS_API_BASE}/queue?scope=${this.scope}&progress=1`, { method: 'HEAD', headers: UI_HEADERS }).catch(() => null)
        const count = progress?.ok && progress.headers.get('X-TinSnips-Count')
        if (count && /^\d+$/.test(count)) onCount(Number(count))
      }
      const response = await apiFetch(url, { headers: UI_HEADERS })
      const parsed = await readOk(response, (value) => tinsnipsQueueOkSchema.parse(value))
      // A mismatched response could show test records on the live page or vice versa.
      if (parsed.data.scope !== this.scope) throw new Error('The queue returned the wrong record set. Reload the page.')
      return mapQueueAnswer(parsed.data)
    })
  }

  async loadCard(cardId: string): Promise<CardAnswer> {
    return readWithRetry(async () => {
      const response = await apiFetch(`${TINSNIPS_API_BASE}/card/${encodeURIComponent(cardId)}?scope=${this.scope}`, { headers: UI_HEADERS })
      const parsed = await readOk(response, (value) => tinsnipsCardOkSchema.parse(value))
      if (parsed.data.record_kind !== this.scope) throw new Error('This card belongs to a different record set.')
      return mapCardAnswer(parsed.data)
    })
  }

  async refreshEvidence(cardId: string, operationId: string): Promise<CardAnswer> {
    const post = async () => {
      const response = await apiFetch(`${TINSNIPS_API_BASE}/review/${encodeURIComponent(cardId)}`, {
        method: 'POST',
        headers: { ...UI_HEADERS, 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: this.scope, operation_id: operationId, kind: 'refresh' }),
      })
      await readOk(response, (value) => tinsnipsReviewOkSchema.parse(value))
      return this.loadCard(cardId)
    }
    return writeWithReadBack(post, async () => null)
  }

  async skip(input: SkipInput): Promise<CardReceipt> {
    const post = async () => {
      const response = await apiFetch(`${TINSNIPS_API_BASE}/skip`, {
        method: 'POST',
        headers: { ...UI_HEADERS, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scope: this.scope,
          operation_id: input.operationId,
          card_key: input.cardId,
          review_cycle_id: input.reviewCycleId,
          packet_version: input.packetVersion,
          path: input.path,
          text_version: input.textVersion,
          ...(input.path === 'later' ? {} : {
            result_version: input.resultVersion, verdict_at: input.verdictAt, comment_marks: input.commentMarks,
          }),
          reason: input.path === 'request_changes' ? input.note : null,
          request_text: input.path === 'more_evidence' ? input.note : null,
        }),
      })
      const operation = await readOk(response, (value) => tinsnipsOperationOkSchema.parse(value))
      return skipReceiptFrom(operation.data, input.cardId)
    }
    return writeWithReadBack(post, async () => {
      const found = await this.readSettledOperation(input.operationId)
      return found ? skipReceiptFrom(found, input.cardId) : null
    })
  }

  async restoreSkip(cardId: string, skipId: string): Promise<void> {
    if (offlineNow()) throw new Error(NEVER_ARRIVED)
    const post = async () => {
      const response = await apiFetch(`${TINSNIPS_API_BASE}/restore-skip`, {
        method: 'POST',
        headers: { ...UI_HEADERS, 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: this.scope, card_key: cardId, skip_id: skipId }),
      })
      await readOk(response, (value) => value)
    }
    try {
      await post()
    } catch (err) {
      if (!isLostAnswer(err)) throw err
      try {
        const queue = await this.loadQueue()
        const card = queue.cards.find(item => item.id === cardId)
        if (!card || card.skipId !== skipId) return
      } catch {}
      throw new Error(MAY_HAVE_ARRIVED)
    }
  }

  async approve(
    items: ApproveItem[],
    snapshotId: string,
    intent: ApproveIntent,
    purpose: 'single' | 'batch' | 'topic',
  ): Promise<CardReceipt[]> {
    const select = async () => {
      const selectionResponse = await apiFetch(`${TINSNIPS_API_BASE}/selection`, {
        method: 'POST',
        headers: { ...UI_HEADERS, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scope: this.scope,
          operation_id: intent.selectionOperationId,
          snapshot_id: snapshotId,
          purpose,
          items: items.map((item) => ({ card_key: item.id, packet_version: item.packetVersion,
            result_version: item.resultVersion, text_version: item.textVersion, comment_marks: item.commentMarks,
            verdict_at: item.verdictAt, question: item.ownerQuestion })),
          filter: purpose === 'batch' ? { filter: 'recommended' } : purpose === 'topic' ? { purpose: 'topic' } : null,
        }),
      })
      if (selectionResponse.status === 409) throw new SelectionChanged()
      return readOk(selectionResponse, (value) => tinsnipsSelectionOkSchema.parse(value))
    }

    const selection = await writeWithReadBack(select, async () => null)

    const frozen = selection.data
    if (frozen.scope !== this.scope || frozen.snapshot_id !== snapshotId ||
        frozen.items.length !== items.length || frozen.destinations.length !== items.length ||
        !items.every(({ id, packetVersion, destination, verdictAt, ownerQuestion, resultVersion, textVersion }) =>
          frozen.items.some(item => item.card_key === id && item.packet_version === packetVersion &&
            (resultVersion === undefined || item.result_version === resultVersion) &&
            (textVersion === undefined || item.text_version === textVersion) &&
            item.verdict_at === verdictAt && (item.question ?? null) === ownerQuestion && item.destination === destination) &&
          frozen.destinations.some(item => item.card_key === id && item.destination === destination))) {
      throw new SelectionChanged()
    }

    const postApprove = async () => {
      const approveResponse = await apiFetch(`${TINSNIPS_API_BASE}/approve`, {
        method: 'POST',
        headers: { ...UI_HEADERS, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scope: this.scope,
          operation_id: intent.approveOperationId,
          selection_id: selection.data.selection_id,
          confirmed: true,
        }),
      })
      const operation = await readOk(approveResponse, (value) => tinsnipsOperationOkSchema.parse(value))
      return receiptsFrom(operation.data)
    }

    const receipts = await writeWithReadBack(postApprove, async () => {
      const found = await this.readSettledOperation(intent.approveOperationId)
      return found ? receiptsFrom(found) : null
    })
    if (receipts.some(item => item.result === 'uncertain')) {
      const settled = await this.readSettledOperation(intent.approveOperationId)
      if (settled) return receiptsFrom(settled)
    }
    return receipts
  }

  async readOperation(id: string): Promise<CardReceipt[] | null> {
    const found = await this.readOperationAnswer(id)
    return found ? receiptsFrom(found) : null
  }

  private async readSettledOperation(id: string): Promise<TinsnipsOperationAnswer | null> {
    for (let attempt = 0; attempt < 40; attempt++) {
      const found = await this.readOperationAnswer(id)
      if (!found) return null
      if (found.reconciled && found.items.every(item => item.result !== 'uncertain')
        && (!found.skip || found.skip.result !== 'uncertain')) return found
      await new Promise(resolve => setTimeout(resolve, 250))
    }
    return this.readOperationAnswer(id)
  }

  private async readOperationAnswer(id: string): Promise<TinsnipsOperationAnswer | null> {
    try {
      const response = await apiFetch(`${TINSNIPS_API_BASE}/operation/${encodeURIComponent(id)}`, { headers: UI_HEADERS })
      if (response.status === 404) return null
      return (await readOk(response, (value) => tinsnipsOperationOkSchema.parse(value))).data
    } catch {
      return null
    }
  }
}
