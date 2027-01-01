import { apiFetch } from '../../apiClient'
import { ApprovalCancelled, SelectionChanged, UnknownOutcome } from './client'
import {
  TINSNIPS_API_BASE,
  tinsnipsCardOkSchema,
  tinsnipsOperationOkSchema,
  tinsnipsQueueOkSchema,
  tinsnipsSelectionOkSchema,
  tinsnipsSnipOkSchema,
  type TinsnipsOperationAnswer,
} from '../../shared/tinsnipsApi'
import { mapCardAnswer, mapQueueAnswer } from './mapAnswer'
import type { ApproveIntent, ApproveItem, ApproveProgress, MakeSnipInput, SkipInput, TinSnipsClient } from './client'
import { MAY_HAVE_ARRIVED, NEVER_ARRIVED, NOT_READ, neverArrived, refusedAnswer } from './operationId'
import type { ActionResult, CardAnswer, CardReceipt, QueueAnswer } from './types'

const UI_HEADERS = { 'X-Tinstar-UI': '1' }

class LostAnswerError extends Error {
  constructor(message = 'The server answer was lost.') {
    super(message)
    this.name = 'LostAnswerError'
  }
}

function isLostAnswer(err: unknown): boolean {
  if (err instanceof LostAnswerError || err instanceof TypeError) return true
  const name = err && typeof err === 'object' && 'name' in err ? (err as { name?: unknown }).name : undefined
  if (name === 'AbortError' || name === 'TimeoutError') return true
  const status = err && typeof err === 'object' && 'status' in err ? (err as { status?: number }).status : undefined
  return status === 408 || (typeof status === 'number' && status >= 500)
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
  if (neverArrived(last)) throw new Error(NOT_READ)
  throw readFailure(last)
}

function offlineNow(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false
}

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
/** Operations that were sent at least once. Of these the page never says that nothing was changed. */
const sent = new Set<string>()
let activeWrites = 0
const writeQueue: Array<() => void> = []

/** Keep browser read sockets available for preloading cards while slow saves run in the background. */
async function withWriteSlot<T>(run: () => Promise<T>): Promise<T> {
  if (activeWrites >= 3) await new Promise<void>(resolve => writeQueue.push(resolve))
  else activeWrites++
  try {
    return await run()
  } finally {
    const next = writeQueue.shift()
    if (next) next()
    else activeWrites--
  }
}

async function writeWithReadBack<T>(id: string, post: () => Promise<T>, read: () => Promise<T | null>): Promise<T> {
  if (offlineNow()) throw sent.has(id) ? new UnknownOutcome(MAY_HAVE_ARRIVED) : new Error(NEVER_ARRIVED)
  sent.add(id)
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
      throw new UnknownOutcome(MAY_HAVE_ARRIVED)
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
  if (response.status === 409) {
    const body = await response.json().catch(() => null) as { error?: { message?: string; details?: { recorded_at?: string } } } | null
    throw new SelectionChanged(body?.error?.message, body?.error?.details?.recorded_at)
  }
  const body = await readJson(response)
  if (!response.ok) {
    const errObj = body && typeof body === 'object' && 'error' in body
      ? (body as { error?: { message?: string; code?: string } }).error
      : undefined
    const message = errObj?.message ? String(errObj.message) : response.statusText
    const code = typeof errObj?.code === 'string' ? errObj.code : undefined
    throw Object.assign(new Error(message || 'TinSnips request failed'), {
      status: response.status,
      ...(code ? { code } : {}),
    })
  }
  try {
    return parse(body)
  } catch {
    throw new LostAnswerError('The server answer could not be read.')
  }
}

function isAuthRejected(status: number, code?: string): boolean {
  return status === 401 || (status === 403 && code === 'OWNER_AUTH_REQUIRED')
}

function asResult(value: string): ActionResult {
  if (value === 'accepted' || value === 'skipped' || value === 'failed' || value === 'uncertain') return value
  return 'uncertain'
}

function receiptsFrom(operation: TinsnipsOperationAnswer): CardReceipt[] {
  if (operation.cancelled) throw new ApprovalCancelled()
  const recordedAt = operation.recorded_at
  if (operation.kind === 'skip' && operation.skip) {
    return [skipReceiptFrom(operation, operation.skip.card_key)]
  }
  return operation.items.map((item) => ({
    id: item.card_key,
    title: item.card_title,
    destination: item.destination,
    result: asResult(item.result),
    reason: item.reason,
    receipt: item.receipt,
    recordedAt,
  }))
}

const countDone = (operation: TinsnipsOperationAnswer) => operation.items.filter(item => item.result !== 'uncertain').length

const settled = (operation: TinsnipsOperationAnswer) => operation.reconciled
  && countDone(operation) === operation.items.length && operation.skip?.result !== 'uncertain'

function skipReceiptFrom(operation: TinsnipsOperationAnswer, cardId: string): CardReceipt {
  const skip = operation.skip
  if (skip) {
    if (skip.changed) throw new SelectionChanged(skip.reason ?? undefined, operation.recorded_at)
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
      let settledQueue = false
      if (onCount) {
        // Progress is optional. A slow or dropped HEAD request must never delay reading the queue.
        void apiFetch(`${TINSNIPS_API_BASE}/queue?scope=${this.scope}&progress=1`, { method: 'HEAD', headers: UI_HEADERS })
          .then(progress => {
            const count = progress.ok && progress.headers.get('X-TinSnips-Count')
            if (!settledQueue && count && /^\d+$/.test(count)) onCount(Number(count))
          })
          .catch(() => null)
      }
      const response = await apiFetch(url, { headers: UI_HEADERS })
      settledQueue = true
      const parsed = await readOk(response, (value) => tinsnipsQueueOkSchema.parse(value))
      // A mismatched response could show test records on the live page or vice versa.
      if (parsed.data.scope !== this.scope) throw new Error('The queue returned the wrong record set. Reload the page.')
      return mapQueueAnswer(parsed.data)
    })
  }

  async loadCard(cardId: string, fresh = false, prefetch = false): Promise<CardAnswer> {
    return readWithRetry(async () => {
      const response = await apiFetch(`${TINSNIPS_API_BASE}/card/${encodeURIComponent(cardId)}?scope=${this.scope}${prefetch ? '&prefetch=1' : fresh ? '&wait=1' : ''}`, { headers: UI_HEADERS })
      const parsed = await readOk(response, (value) => tinsnipsCardOkSchema.parse(value))
      if (parsed.data.record_kind !== this.scope) throw new Error('This card belongs to a different record set.')
      return mapCardAnswer(parsed.data)
    })
  }

  async skip(input: SkipInput, onProgress?: (progress: ApproveProgress) => void): Promise<CardReceipt> {
    return withWriteSlot(async () => {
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
            snip_version: input.snipVersion,
            text_version: input.textVersion,
            ...(input.path === 'later' ? {} : {
              result_version: input.resultVersion, verdict_at: input.verdictAt, comment_marks: input.commentMarks,
            }),
            reason: input.path === 'request_changes' ? input.note : null,
          }),
        })
        const operation = await readOk(response, (value) => tinsnipsOperationOkSchema.parse(value))
        const answer = operation.data.working
          ? await this.waitForOperation(input.operationId, onProgress) : operation.data
        if (!answer) throw new UnknownOutcome(MAY_HAVE_ARRIVED)
        return skipReceiptFrom(answer, input.cardId)
      }
      return writeWithReadBack(input.operationId, post, async () => {
        const found = await this.waitForOperation(input.operationId, onProgress)
        if (!found) throw new UnknownOutcome(MAY_HAVE_ARRIVED)
        return skipReceiptFrom(found, input.cardId)
      })
    })
  }

  async restoreSkip(cardId: string, skipId: string): Promise<void> {
    if (offlineNow()) throw sent.has('restore ' + skipId) ? new UnknownOutcome(MAY_HAVE_ARRIVED) : new Error(NEVER_ARRIVED)
    sent.add('restore ' + skipId)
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
        // Without the skip mark it was shown again, but only if the card behind this row was really read.
        const read = card?.packetVersion && !queue.topicUnread?.some(item => item.id === cardId)
          && !queue.topics.some(group => group.name === card.topic && group.reading)
        if (read && card.skipId !== skipId) return
      } catch (error) {
        const { status, code } = error as { status?: number; code?: string }
        if (status && isAuthRejected(status, code)) throw error
      }
      throw new UnknownOutcome(MAY_HAVE_ARRIVED)
    }
  }

  async makeSnip(input: MakeSnipInput): Promise<{ state: 'preparing' | 'ready' | 'fallback'; snipReadyAt?: string; snipStep?: string }> {
    return withWriteSlot(async () => {
      const post = async () => {
        const response = await apiFetch(`${TINSNIPS_API_BASE}/snip`, {
          method: 'POST',
          headers: { ...UI_HEADERS, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            scope: this.scope,
            operation_id: input.operationId,
            card_key: input.cardId,
            review_cycle_id: input.reviewCycleId || undefined,
            snip_version: input.snipVersion,
            result_version: input.resultVersion || undefined,
            packet_version: input.packetVersion ?? undefined,
          }),
        })
        const parsed = await readOk(response, (value) => tinsnipsSnipOkSchema.parse(value))
        return { state: parsed.data.state, snipReadyAt: parsed.data.snip_ready_at, snipStep: parsed.data.snip_step }
      }
      return writeWithReadBack(input.operationId, post, async () => {
        const queue = await this.loadQueue()
        const card = queue.cards.find(item => item.id === input.cardId)
        return card?.snipState ? { state: card.snipState, snipReadyAt: card.snipReadyAt, snipStep: card.snipStep } : null
      })
    })
  }

  async undoApproval(id: string) {
    const response = await apiFetch(`${TINSNIPS_API_BASE}/undo-approval`, {
      method: 'POST', keepalive: true, headers: { ...UI_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: this.scope, operation_id: id }),
    })
    await readOk(response, value => {
      if (!(value as { data?: { cancelled?: boolean } }).data?.cancelled) throw new UnknownOutcome()
    })
  }

  async approve(
    items: ApproveItem[],
    snapshotId: string,
    intent: ApproveIntent,
    purpose: 'single' | 'batch' | 'topic',
    onProgress?: (progress: ApproveProgress) => void,
  ): Promise<CardReceipt[]> {
    const selectionRequest = {
      scope: this.scope,
      operation_id: intent.selectionOperationId,
      snapshot_id: snapshotId,
      purpose,
      items: items.map((item) => ({ card_key: item.id, packet_version: item.packetVersion,
        snip_version: item.snipVersion, result_version: item.resultVersion, text_version: item.textVersion, comment_marks: item.commentMarks,
        verdict_at: item.verdictAt, question: item.ownerQuestion })),
      filter: purpose === 'batch' ? { filter: 'recommended' } : purpose === 'topic' ? { purpose: 'topic' } : null,
    }
    if (intent.undoUntil) {
      const id = intent.approveOperationId
      const post = async () => {
        const response = await apiFetch(`${TINSNIPS_API_BASE}/hold-approval`, {
          method: 'POST', keepalive: true, headers: { ...UI_HEADERS, 'Content-Type': 'application/json' },
          body: JSON.stringify({ operation_id: id, confirmed: true, selection: selectionRequest, destination: items[0]?.destination }),
        })
        return (await readOk(response, value => tinsnipsOperationOkSchema.parse(value))).data
      }
      const read = () => this.waitForOperation(id, onProgress, undefined, true)
      const answer = await writeWithReadBack(id, post, read)
      if (!answer.working) return receiptsFrom(answer)
      const finished = await read()
      if (!finished) throw new UnknownOutcome(MAY_HAVE_ARRIVED)
      return receiptsFrom(finished)
    }
    return withWriteSlot(async () => {
      const select = async () => {
        const selectionResponse = await apiFetch(`${TINSNIPS_API_BASE}/selection`, {
          method: 'POST',
          headers: { ...UI_HEADERS, 'Content-Type': 'application/json' },
          body: JSON.stringify(selectionRequest),
        })
        return readOk(selectionResponse, (value) => tinsnipsSelectionOkSchema.parse(value))
      }

      const selection = await writeWithReadBack(intent.selectionOperationId, select, async () => null)

      const frozen = selection.data
      // The server names changed or invalid cards in a topic or batch selection while keeping unchanged ones.
      const refused = new Set(purpose === 'topic' || purpose === 'batch' ? frozen.refused?.map(item => item.card_key) : [])
      const kept = items.filter(item => !refused.has(item.id))
      if (kept.length === 0) {
        const reasons = frozen.refused?.map(item => item.reason).filter(Boolean).join(' ')
        if (frozen.refused?.length && frozen.refused.every(item => /^The card could not be (?:read|checked)\b/.test(item.reason ?? ''))) {
          throw new Error(reasons || 'The card could not be read. It stays on the list.')
        }
        throw new SelectionChanged(reasons || undefined, frozen.recorded_at)
      }
      if (frozen.scope !== this.scope || frozen.snapshot_id !== snapshotId ||
          frozen.items.length !== kept.length || frozen.destinations.length !== kept.length ||
          !kept.every(({ id, packetVersion, destination, verdictAt, ownerQuestion, resultVersion, textVersion }) =>
            frozen.items.some(item => item.card_key === id && item.packet_version === packetVersion &&
              (resultVersion === undefined || item.result_version === resultVersion) &&
              (textVersion === undefined || item.text_version === textVersion) &&
              item.verdict_at === verdictAt && (item.question ?? null) === ownerQuestion && item.destination === destination) &&
            frozen.destinations.some(item => item.card_key === id && item.destination === destination))) {
        throw new SelectionChanged()
      }

      const id = intent.approveOperationId
      const send = async () => {
        const approveResponse = await apiFetch(`${TINSNIPS_API_BASE}/approve`, {
          method: 'POST',
          headers: { ...UI_HEADERS, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            scope: this.scope,
            operation_id: id,
            selection_id: selection.data.selection_id,
            confirmed: true,
          }),
        })
        return (await readOk(approveResponse, (value) => tinsnipsOperationOkSchema.parse(value))).data
      }
      // The answer comes only when the last card is done. Until then the page looks how far it is.
      const post = async () => {
        if (!onProgress) return send()
        const watch = { sending: true }
        try {
          return await Promise.race([send(), this.waitForOperation(id, onProgress, watch)
            .then(found => found ?? new Promise<never>(() => {}))])
        } finally { watch.sending = false }
      }
      const answer = await writeWithReadBack(id, post, () => this.waitForOperation(id, onProgress, undefined, true))
      return receiptsFrom(settled(answer) ? answer : await this.waitForOperation(id, onProgress, undefined, true) ?? answer)
    })
  }

  async followOperation(id: string, onProgress: (progress: ApproveProgress) => void, stopOffline = false, retryComment = false): Promise<CardReceipt[] | null> {
    let found = await this.waitForOperation(id, onProgress, undefined, stopOffline)
    if (retryComment && found?.items.some(item => item.note_pending)) {
      const response = await apiFetch(`${TINSNIPS_API_BASE}/retry-comment/${encodeURIComponent(id)}`, {
        method: 'POST', headers: UI_HEADERS,
      })
      found = (await readOk(response, value => tinsnipsOperationOkSchema.parse(value))).data
    }
    return found ? receiptsFrom(found) : null
  }

  /**
   * A failed lookup after the phone sleeps tells us nothing about the operation's outcome.
   * See TinSnipsClient.followOperation for the offline and unknown-operation cases.
   * With `watch` the request itself is still under way, so an unknown operation may only not be there yet.
   */
  private async waitForOperation(id: string, onProgress?: (progress: ApproveProgress) => void,
    watch?: { sending: boolean }, stopOffline = false): Promise<TinsnipsOperationAnswer | null> {
    let done = 0
    let total = 0
    if (watch) await pause(1000)
    while (!watch || watch.sending) {
      const read = await this.readOperationAnswer(id)
      if (watch && !watch.sending) return null
      if (read === null && !watch) return null
      if (stopOffline && read === 'lost' && offlineNow()) throw new UnknownOutcome(MAY_HAVE_ARRIVED)
      if (read && read !== 'lost') {
        if (!read.working) return read
        done = countDone(read)
        total = read.items.length
      }
      if (read) onProgress?.({ done, total, lost: read === 'lost',
        ...(read !== 'lost' && read.items.some(item => item.note_pending) ? { deliveringNote: true } : {}) })
      await pause(1000)
    }
    return null
  }

  private async readOperationAnswer(id: string): Promise<TinsnipsOperationAnswer | null | 'lost'> {
    let response: Response
    try {
      response = await apiFetch(`${TINSNIPS_API_BASE}/operation/${encodeURIComponent(id)}`, { headers: UI_HEADERS })
    } catch {
      return 'lost'
    }
    if (response.status === 404) return null
    if (response.status === 401 || response.status === 400 || response.status === 403) {
      const body = await response.json().catch(() => null) as { error?: { message?: string; code?: string } } | null
      const message = body?.error?.message ?? 'Owner access changed.'
      const code = typeof body?.error?.code === 'string' ? body.error.code : undefined
      if (isAuthRejected(response.status, code)) {
        throw Object.assign(new Error(message), { status: response.status, ...(code ? { code } : {}) })
      }
      // Other non-auth refusals end the wait as UnknownOutcome.
      throw new UnknownOutcome(refusedAnswer(body?.error?.message ?? 'The server refused to answer.'))
    }
    try {
      return (await readOk(response, (value) => tinsnipsOperationOkSchema.parse(value))).data
    } catch {
      return 'lost'
    }
  }
}
