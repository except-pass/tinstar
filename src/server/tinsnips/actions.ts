import { snipProgress } from './snipProgress'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import {
  APPROVAL_UNDO_MS, heldApprovalSchema, undoApprovalSchema, LIVE_ACTIONS_OFF_MESSAGE, tinsnipsApproveRequestSchema, tinsnipsOperationAnswerSchema,
  tinsnipsQueueAnswerSchema, tinsnipsSelectionAnswerSchema, tinsnipsSelectionRequestSchema,
  tinsnipsSkipRequestSchema, tinsnipsSnipAnswerSchema, tinsnipsSnipRequestSchema, type TinsnipsHold, type TinsnipsOperationAnswer, type TinsnipsScope,
  type TinsnipsSelectionAnswer, type TinsnipsSkipRequest, type TinsnipsSnipAnswer,
} from '../../shared/tinsnipsApi'
import { QUESTION_INCOMPLETE } from '../../shared/ownerDecision'
import type { ReviewPacket, ReviewerVerdictRef } from '../../shared/reviewPacket'
import type { JiraWork } from '../reconciliation/jiraWork'
import type { JiraTransition } from '../reconciliation/jiraWorkRules'
import { loadTinsnipsConfig, loadTinsnipsConfigSync } from './config'
import type { TestIdentity } from './config'
import { testActor, writeAs } from './testIdentity'
import { type ReviewOrigin, authorizeTinsnipsOwner, hasUiHandshake, originAllowed } from './identity'
import { log } from '../logger'
import { approvalDestination } from './hold'
import { cardHold, clipResult, isCardReadComplete, rankCard, resultVersion, resolveCardTarget, reviewedPacket, staleReason } from './queue'
import { textVersion } from './savedInput'
import { type Reviewer } from './review'
import { hasAllComments, sameComments, sameTopicEntry, type TopicEntry } from './topics'
import { evaluateBulkRule } from './bulkRule'
import { IsolatedSource } from './isolated'
import type { InspectorCardTarget } from '../inspector/reader'
import type { CardSource } from './source'
import { hasPlacement, type TinsnipsStore, UNSENT_APPROVAL } from './store'
import { TinsnipsNotFoundError } from './errors'

export class Conflict extends Error {
  constructor(message?: string, readonly recordedAt?: string) {
    super(message)
  }
}
export class Refused extends Error {}
export class AuthRefused extends Error {}
export interface Scope {
  source: CardSource
  store: TinsnipsStore
  target?: JiraWork
  /** The sentence for a device that may not decide, or null. Asked again before every change. */
  refuseWrite(req: ReviewOrigin): Promise<string | null>
  /** Set only in the test copy. Changes are then written as this identity. */
  test?: TestIdentity
  invalidate(keys: string[]): void
  /** Starts a fresh board reading after a card change/gone refusal. */
  onChangedRefusal?(keys: string[]): void
  /** Starts new clips in the background. Never awaited by a review. */
  verdictSaved?(cardKey: string): void
  /** Enqueues/wakes Pass 4 clip generation when a Make Snip request is saved. */
  onSnipQueued?(cardKey: string): void
  hasClipPlanner?: boolean
  hasClip?(target: InspectorCardTarget, packet: ReviewPacket, verdict: ReviewerVerdictRef | null): Promise<boolean>
}
type Operation = TinsnipsOperationAnswer
type Item = Operation['items'][number]
type Selection = TinsnipsSelectionAnswer & { owner: string; purpose: 'single' | 'batch' | 'topic' }
type HeldApproval = ReturnType<typeof heldApprovalSchema.parse>
type NoteDelivery = { attempts: number; origin: ReviewOrigin }
const noteDelays = [1500, 3500, 8000]
type RecordEntry = { delivery?: NoteDelivery; request: unknown; heldRequest?: HeldApproval; login: string; answer: Operation; writes: Record<string, JiraTransition> }
const now = () => new Date().toISOString()
const changed = 'The card changed or is no longer eligible. Review it again.'
const unread = 'The card could not be read. It stays on the list.'
const notChecked = 'The card could not be checked just now. Nothing was changed.'
const topicChanged = 'The card changed. It stays on the list.'
const topicLineChanged = 'The line changed. It stays on the list.'
const topicMissing = 'This card is not on the list.'
const reasonMissing = 'The card was returned, but your reason is not on it yet. Try again to add it.'
const isUnreadReason = (reason?: string | null) => reason === unread || reason === notChecked
/** These errors are written for the owner. Any other error comes from a read, and keeps its text out of the answer. */
const refusal = (error: unknown) => error instanceof Conflict || error instanceof Refused ? error.message : unread
/** The Jira note the owner reads after a decision on the review page. */
function reviewPageNote(actor: string, version: string, verb: string, lines: string[]) {
  return [...lines, verb, `(${version})`, `via Tin Star (${actor})`].join('\n')
}

export function operation(id: string, kind: Operation['kind'], login: string): Operation {
  return { operation_id: id, kind, selection_id: null, approved_by: login, recommended_by: 'Inspector',
    recorded_at: now(), reconciled: true, live_write: false, approval: null, skip: null, review: null, items: [] }
}

export class Actions {
  private readonly deliveries = new Map<string, NodeJS.Timeout>()
  private readonly checking = new Map<string, Promise<Operation>>()
  private readonly running = new Map<string, Promise<unknown>>()
  private readonly activeMeta = new Map<string, { login: string; kind: Operation['kind'] }>()
  private readonly snipRunning = new Map<string, { cardKey: string; promise: Promise<TinsnipsSnipAnswer> }>()
  private readonly decidingCounts: Record<TinsnipsScope, Map<string, number>> = {
    live: new Map(),
    isolated: new Map(),
  }
  constructor(readonly scopes: Record<TinsnipsScope, Scope>, private root?: string, _reviewer?: Reviewer) {
    for (const scope of Object.values(scopes)) {
      scope.store.interruptChecks()
      for (const row of scope.store.db.prepare("SELECT payload FROM operations WHERE json_extract(payload, '$.answer.working') = 1").all())
        this.scheduleDelivery(scope, JSON.parse(String(row.payload)))
      // A recorded operation has its own reconciliation path. Never dispatch it twice.
      scope.store.db.exec(`
        DELETE FROM approval_holds WHERE operation_id IN (SELECT operation_id FROM operations);
        UPDATE approval_holds SET state='waiting' WHERE state='sending';
      `)
      for (const row of scope.store.db.prepare("SELECT operation_id, due FROM approval_holds WHERE state='waiting'").all())
        this.schedule(scope, String(row.operation_id), Number(row.due))
    }
  }

  decidingKeys(scope: TinsnipsScope): ReadonlySet<string> {
    return new Set(this.decidingCounts[scope].keys())
  }

  private trackDeciding(scope: TinsnipsScope, keys: string[]) {
    const counts = this.decidingCounts[scope]
    for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1)
    return () => {
      for (const key of keys) {
        const next = (counts.get(key) ?? 0) - 1
        if (next <= 0) counts.delete(key)
        else counts.set(key, next)
      }
    }
  }

  private lookup(id: string) {
    for (const scope of Object.values(this.scopes)) {
      const entry = scope.store.operation(id) as RecordEntry | null
      if (entry) return { entry, scope }
    }
    return null
  }

  private async authorizeOwner(req: ReviewOrigin, login: string) {
    if ((await authorizeTinsnipsOwner(req, this.root))?.login !== login)
      throw new AuthRefused('Owner access changed.')
    if (!originAllowed(req) || !hasUiHandshake(req))
      throw new Refused('Owner access changed.')
  }

  private async authorize(scope: Scope, req: ReviewOrigin, login: string) {
    await this.authorizeOwner(req, login)
    if (scope.source.kind === 'live') {
      const config = await loadTinsnipsConfig(this.root)
      if (!config.liveActions || !scope.target) throw new Refused(LIVE_ACTIONS_OFF_MESSAGE)
    }
    const refused = await scope.refuseWrite(req)
    if (refused) throw new Refused(refused)
  }

  /** Rechecked immediately before a write so a card taken off the page cannot move. */
  private async assertLiveCard(scope: Scope, cardKey: string) {
    if (scope.source.kind !== 'live') return
    const config = await loadTinsnipsConfig(this.root)
    if (!config.liveActions || !scope.target) throw new Refused(LIVE_ACTIONS_OFF_MESSAGE)
    if (!scope.store.placedCardKeys().includes(cardKey)) {
      this.logRefusal('live_card_not_allowed', cardKey)
      throw new Refused(changed)
    }
    if (scope.test && (config.testIdentity?.name !== scope.test.name || !config.testIdentity.cards.includes(cardKey))) {
      this.logRefusal('live_test_card_not_allowed', cardKey)
      throw new Refused(changed)
    }
  }

  /** Puts a card that the owner skipped back on the list. The same rules as for the skip itself. */
  async restoreSkip(scope: Scope, cardKey: string, skipId: string, login: string, req: ReviewOrigin) {
    await this.authorize(scope, req, login)
    await this.assertLiveCard(scope, cardKey)
    if (!scope.store.clearSkip(cardKey, skipId)) throw new Conflict(changed)
  }

  private snipBatchBlocked(scope: Scope, cardKey: string, cycle: string | null | undefined): boolean {
    return Boolean(cycle && scope.store.hasSnipInCycle(cardKey, cycle))
  }

  /** Saves one Make Snip request per card result version; sending twice makes one request. */
  async requestSnip(body: unknown, login: string, req: ReviewOrigin): Promise<TinsnipsSnipAnswer> {
    const request = tinsnipsSnipRequestSchema.parse(body)
    const scope = this.scopes[request.scope]
    await this.authorize(scope, req, login)
    const inflight = this.snipRunning.get(request.operation_id)
    if (inflight) {
      if (inflight.cardKey !== request.card_key) {
        throw new Conflict('This operation ID was already used for a different request.')
      }
      return inflight.promise
    }
    const answer = (row: TinsnipsSnipAnswer) => tinsnipsSnipAnswerSchema.parse(
      row.state === 'preparing'
        ? { ...row, ...snipProgress(scope.store.db, row.operation_id) }
        : row,
    )
    const byOpEarly = scope.store.snipRequestByOperation(request.operation_id)
    if (byOpEarly) {
      if (byOpEarly.card_key !== request.card_key) {
        throw new Conflict('This operation ID was already used for a different request.')
      }
      return answer(byOpEarly)
    }

    const run = (async (): Promise<TinsnipsSnipAnswer> => {
      await this.assertLiveCard(scope, request.card_key)
      const target = await resolveCardTarget(scope.source, request.card_key)
      const readPacket = target ? await scope.source.readPacket(target).catch(() => null) : null
      const byOpAfter = scope.store.snipRequestByOperation(request.operation_id)
      if (byOpAfter) {
        if (byOpAfter.card_key !== request.card_key) {
          throw new Conflict('This operation ID was already used for a different request.')
        }
        return answer(byOpAfter)
      }
      if (!target) throw new Conflict(changed, now())
      if (!readPacket) throw new Refused(notChecked)
      const raw = readPacket
      if (raw.read_failed) throw new Refused(unread)
      const live = scope.source.kind === 'live'
      const verdict = scope.store.latestVerdict(target.key, target.id, live)
      const rv = resultVersion(verdict)
      if ((request.review_cycle_id && request.review_cycle_id !== raw.review_cycle_id)
        || (request.packet_version && request.packet_version !== raw.packet_version)
        || (request.result_version && request.result_version !== rv)
        || staleReason(raw, verdict)) {
        throw new Conflict(changed, now())
      }
      const hasClip = scope.hasClip ? await scope.hasClip(target, raw, verdict) : false
      const saved = scope.store.saveSnipRequest({
        card_key: target.key,
        review_cycle_id: raw.review_cycle_id,
        result_version: rv,
        packet_version: raw.packet_version,
        operation_id: request.operation_id,
        requested_at: now(),
        state: hasClip ? 'ready' : 'preparing',
      }, request)
      if (saved.state === 'preparing' && scope.hasClipPlanner === false) {
        // Asking for a Snip brings a previously deferred card back into review.
        const skip = scope.store.skip(target.key, raw.review_cycle_id, raw.packet_version)
        if (skip?.path === 'later') scope.store.clearSkip(target.key, skip.operation_id)
      } else if (saved.state === 'preparing' && scope.source.kind === 'live') {
        scope.store.enqueueClipJob({
          card_key: target.key,
          review_cycle_id: raw.review_cycle_id,
          packet_version: raw.packet_version,
          result_version: rv,
          priority: 1,
          nowIso: saved.requested_at,
        })
        scope.onSnipQueued?.(target.key)
      }
      scope.invalidate([target.key])
      return answer(saved)
    })()

    this.snipRunning.set(request.operation_id, { cardKey: request.card_key, promise: run })
    try {
      return await run
    } catch (error) {
      if (error instanceof Conflict && error.recordedAt) scope.onChangedRefusal?.([request.card_key])
      throw error
    } finally {
      if (this.snipRunning.get(request.operation_id)?.promise === run) {
        this.snipRunning.delete(request.operation_id)
      }
    }
  }

  /** One request enters the durable queue, even if the page closes during selection.
   * Keep only the facts needed to repeat the original owner and device checks. */
  async hold(body: unknown, login: string, req: ReviewOrigin) {
    const request = heldApprovalSchema.parse(body)
    const { operation_id: id, selection } = request
    const scope = this.scopes[selection.scope]
    await this.authorize(scope, req, login)
    const db = scope.store.db
    const previous = this.held(id)
    if (previous) {
      if (previous.scope !== scope || previous.login !== login || (previous.payload && !isDeepStrictEqual(JSON.parse(previous.payload).request, request)))
        throw new Conflict('This operation ID was already used for a different request.')
      return this.read(id, login, req)
    }
    // A retry can arrive after dispatch and before the client has seen the receipt.
    const saved = this.lookup(id)
    if (saved && saved.scope === scope && saved.entry.login === login && saved.entry.answer.kind === 'approve'
        && isDeepStrictEqual(saved.entry.heldRequest ?? saved.entry.request, request)) return this.read(id, login, req)
    if (saved || this.running.has(id)) throw new Conflict('This operation ID was already used.')
    const payload = JSON.stringify({ request, peer: req.socket.remoteAddress,
      address: req.headers['x-forwarded-for'], origin: req.headers.origin })
    const due = Date.now() + APPROVAL_UNDO_MS
    db.prepare("INSERT INTO approval_holds VALUES (?, ?, ?, 'waiting', ?)").run(id, login, due, payload)
    this.schedule(scope, id, due)
    return this.read(id, login, req)
  }

  async undo(body: unknown, login: string, req: ReviewOrigin) {
    const { operation_id: id, scope: name } = undoApprovalSchema.parse(body)
    const scope = this.scopes[name]
    await this.authorize(scope, req, login)
    const row = this.held(id)
    if (row && (row.login !== login || row.scope !== scope)) throw new Conflict('Approval unavailable.')
    if (this.lookup(id) || this.running.has(id)) throw new Conflict('Already sending. Check the result.')
    // Undo can reach the server before the original POST. Keep the cancellation
    // against that operation ID so late delivery and retries cannot resurrect it.
    const result = scope.store.db.prepare(`
      INSERT INTO approval_holds VALUES (?, ?, 0, 'cancelled', NULL)
      ON CONFLICT(operation_id) DO UPDATE SET state='cancelled', payload=NULL
      WHERE login=? AND state IN ('waiting','cancelled')
    `).run(id, login, login)
    if (!result.changes) throw new Conflict('Already sending. Check the result.')
    return { cancelled: true }
  }

  private held(id: string) {
    for (const scope of Object.values(this.scopes)) {
      const row = scope.store.db.prepare('SELECT * FROM approval_holds WHERE operation_id=?').get(id)
      if (row) return { scope, login: String(row.login), state: String(row.state), payload: row.payload as string | null }
    }
    return null
  }

  private schedule(scope: Scope, id: string, due: number) {
    setTimeout(() => {
      // A closed store leaves the hold for recovery when the service reopens.
      if (scope.store.db.isOpen === false) return
      void this.dispatch(scope, id).catch(error => log.error('tinsnips', 'Could not process pending approval', { error: String(error) }))
    }, Math.max(0, due - Date.now())).unref()
  }

  private async dispatch(scope: Scope, id: string) {
    const db = scope.store.db
    // The conditional update is the boundary between Undo and the first write.
    const row = db.prepare(`UPDATE approval_holds SET state='sending'
      WHERE operation_id=? AND state='waiting' RETURNING login, payload`).get(id)
    if (!row) return
    const login = String(row.login)
    const { request, peer, address, origin } = JSON.parse(String(row.payload))
    const { selection, destination } = heldApprovalSchema.parse(request)
    const expected = selection.items[0]!
    const req: ReviewOrigin = { socket: { remoteAddress: peer }, headers: { origin, 'x-forwarded-for': address,
      'tailscale-user-login': login, 'x-tinstar-ui': '1' } }
    try {
      const result = tinsnipsSelectionAnswerSchema.parse(await this.submit('selection', selection, login, req))
      const item = result.items[0]
      if (result.scope !== selection.scope || result.snapshot_id !== selection.snapshot_id ||
          result.items.length !== 1 || !item || item.card_key !== expected.card_key ||
          item.packet_version !== expected.packet_version || item.destination !== destination ||
          item.verdict_at !== expected.verdict_at || (item.question ?? null) !== expected.question ||
          (expected.result_version !== undefined && item.result_version !== expected.result_version) ||
          (expected.text_version !== undefined && item.text_version !== expected.text_version)) throw new Conflict(changed)
      await this.submit('approve', { operation_id: id, confirmed: true, selection_id: result.selection_id }, login, req, request)
    } catch (error) {
      // Never overwrite an existing Jira receipt, including an uncertain one.
      if (!this.lookup(id)) {
        const answer = operation(id, 'approve', login)
        answer.items.push({ card_key: expected.card_key, card_title: expected.card_key, destination,
          result: error instanceof Conflict ? 'skipped' : 'failed', reason: refusal(error), receipt: null, read_back_at: null })
        scope.store.saveOperation(id, { answer, request, login, writes: {} })
      }
    }
    db.prepare('DELETE FROM approval_holds WHERE operation_id=?').run(id)
  }

  private scheduleDelivery(scope: Scope, entry: RecordEntry) {
    const id = entry.answer.operation_id
    const delay = entry.delivery && noteDelays[entry.delivery.attempts]
    if (!entry.answer.working || delay === undefined || this.deliveries.has(id)) return
    const timer = setTimeout(async () => {
      this.deliveries.delete(id)
      if (scope.store.db.isOpen === false) return
      const latest = scope.store.operation(id) as RecordEntry | null
      if (!latest?.delivery || !latest.answer.working) return
      if (this.running.has(id)) return this.scheduleDelivery(scope, latest)
      try {
        await this.read(id, latest.login, latest.delivery.origin, true)
      } catch (error) {
        log.warn('tinsnips', 'Review comment delivery interrupted', { error: String(error) })
      }
    }, delay)
    this.deliveries.set(id, timer.unref())
  }

  async read(id: string, login: string, req: ReviewOrigin, retry = false): Promise<Operation> {
    const pending = this.running.get(id)
    if (pending) {
      const current = this.lookup(id)
      if (current && current.entry.login === login) {
        return tinsnipsOperationAnswerSchema.parse({ ...current.entry.answer, reconciled: false, working: true })
      }
      const meta = this.activeMeta.get(id)
      if (meta && meta.login === login) {
        return tinsnipsOperationAnswerSchema.parse({ ...operation(id, meta.kind, login), reconciled: false, working: true })
      }
      await pending.catch(() => {})
    }
    const found = this.lookup(id)
    if (!found) {
      const row = this.held(id)
      if (row?.login === login) {
        const cancelled = row.state === 'cancelled'
        return { ...operation(id, 'approve', login), cancelled, working: !cancelled, reconciled: cancelled }
      }
    }
    if (!found || found.entry.login !== login) throw new TinsnipsNotFoundError('Operation not found')
    const { scope, entry } = found
    const active = this.checking.get(id)
    if (active) return active
    // A status poll must not bypass the retry limit or hide an actionable failure.
    if (entry.answer.reconciled || (entry.delivery && !retry)) return tinsnipsOperationAnswerSchema.parse(entry.answer)
    const check = this.reconcile(scope, entry, req)
    this.checking.set(id, check)
    try { return await check } finally { this.checking.delete(id) }
  }

  private async reconcile(scope: Scope, entry: RecordEntry, req: ReviewOrigin) {
    const { login } = entry
    if (entry.delivery) entry.delivery.attempts++
    try {
      await this.authorizeOwner(req, login)
      for (const item of entry.answer.items) {
        if (item.result !== 'uncertain') continue
        const write = entry.writes[item.card_key]
        // A restart can leave the page receipt waiting before Jira dispatch was recorded.
        if (entry.answer.kind === 'approve' && scope.target && (!write ||
          !await scope.target.writeDispatched(writeAs(scope.test, login).actor, write.operation_id))) {
          item.result = 'failed'
          item.reason = UNSENT_APPROVAL
          continue
        }
        if (write) await this.move(scope, entry, item, write, async () => {
          // A lost response may be reconciled, but a GET must never dispatch a new transition.
          throw new Conflict('The change was not sent. Review the card again.')
        }, req, true)
      }
    } finally {
      this.save(scope, entry)
    }
    return tinsnipsOperationAnswerSchema.parse(entry.answer)
  }

  async submit(kind: Exclude<Operation['kind'], 'review'>, body: unknown, login: string, req: ReviewOrigin, heldRequest?: HeldApproval) {
    const input = kind === 'selection' ? tinsnipsSelectionRequestSchema.parse(body)
      : kind === 'skip' ? tinsnipsSkipRequestSchema.parse(body) : tinsnipsApproveRequestSchema.parse(body)
    const id = input.operation_id
    if (!heldRequest && this.held(id)) throw new Conflict('This operation ID belongs to a pending approval.')
    const pending = this.running.get(id)
    if (pending) await pending.catch(() => {})
    const previous = this.lookup(id)
    if (previous) {
      if (previous.entry.login !== login || previous.entry.answer.kind !== kind || !isDeepStrictEqual(previous.entry.request, input))
        throw new Conflict('This operation ID was already used for a different request.')
      return kind === 'selection' ? previous.scope.store.selection(previous.entry.answer.selection_id!)
        : this.read(id, login, req, true)
    }
    let releaseDeciding: (() => void) | null = null
    if (kind === 'skip') {
      const request = tinsnipsSkipRequestSchema.parse(input)
      releaseDeciding = this.trackDeciding(request.scope, [request.card_key])
    } else if (kind === 'approve') {
      const request = tinsnipsApproveRequestSchema.parse(input)
      for (const [scopeName, scopeObj] of Object.entries(this.scopes) as Array<[TinsnipsScope, Scope]>) {
        const selection = tinsnipsSelectionAnswerSchema.safeParse(scopeObj.store.selection(request.selection_id))
        if (selection.success) {
          releaseDeciding = this.trackDeciding(scopeName, selection.data.items.map(item => item.card_key))
          break
        }
      }
    }
    const run = this.execute(kind, input, login, req, heldRequest)
    this.running.set(id, run)
    this.activeMeta.set(id, { login, kind })
    try { return await run } catch (error) {
      if (kind === 'skip' && error instanceof Conflict) {
        const request = tinsnipsSkipRequestSchema.parse(input)
        const scope = this.scopes[request.scope]
        scope.invalidate([request.card_key])
        const refusedAt = now()
        scope.onChangedRefusal?.([request.card_key])
        throw new Conflict(error.message, refusedAt)
      }
      if (kind === 'selection' && error instanceof Conflict) {
        const request = tinsnipsSelectionRequestSchema.parse(input)
        const refusedAt = now()
        this.scopes[request.scope].onChangedRefusal?.(request.items.map(item => item.card_key))
        throw new Conflict(error.message, error.recordedAt ?? refusedAt)
      }
      throw error
    } finally {
      releaseDeciding?.()
      this.running.delete(id)
      this.activeMeta.delete(id)
    }
  }

  /** Stores the record and forgets the copies of the cards that changed. Without `changed` that is every card in it. */
  private save(scope: Scope, entry: RecordEntry, changed?: string[]) {
    const answer = entry.answer
    if (entry.delivery) {
      const pending = answer.items.filter(item => item.note_pending)
      answer.working = pending.length > 0 && entry.delivery.attempts < noteDelays.length
      if (!pending.length) {
        delete answer.working
        delete entry.delivery
        clearTimeout(this.deliveries.get(answer.operation_id))
        this.deliveries.delete(answer.operation_id)
      } else if (!answer.working) {
        for (const item of pending) item.reason = answer.kind === 'skip'
          ? reasonMissing : 'The card moved, but its acceptance comment is not confirmed. Try again to add it.'
      }
    }
    scope.store.saveOperation(answer.operation_id, entry)
    this.scheduleDelivery(scope, entry)
    if (answer.kind !== 'selection') scope.invalidate(changed ?? (answer.review ? [answer.review.review_run.card_key] : answer.items.map(item => item.card_key)))
  }

  private activeIntakeRecord(scope: Scope, packet: ReviewPacket) {
    const record = scope.store.intakeVerdictForPacket(packet)
    if (!record) return null
    if (scope.source.kind === 'live' && !loadTinsnipsConfigSync(this.root).intake && !hasPlacement(record.verdict)) {
      return null
    }
    return record
  }

  private async resolveLiveTopicEntry(scope: Scope, target: InspectorCardTarget, raw: ReviewPacket, hold: ReturnType<typeof cardHold>,
    verdict: ReviewerVerdictRef | null, skip: TinsnipsSkipRequest | null): Promise<TopicEntry | null> {
    const intakeRecord = this.activeIntakeRecord(scope, raw)
    if (!intakeRecord) return null
    const rv = resultVersion(verdict)
    const snipState = scope.store.activeSnipRequest(target.key, raw.review_cycle_id, rv) ? 'preparing' : null
    const priorSnip = scope.store.hasSnipInCycle(target.key, raw.review_cycle_id)
    const packet = reviewedPacket(raw, verdict, scope.store.requests(target.key, raw.review_cycle_id), intakeRecord.second_look)
    const rule = evaluateBulkRule({
      packet,
      readStatus: 'found',
      readComplete: isCardReadComplete(packet, hold),
      hold,
      verdict,
      secondLook: intakeRecord.second_look,
      skip,
      snipState,
      priorSnipRequested: priorSnip,
    })
    if (rule.bucket !== 'bulk') return null
    return {
      topic: rule.topic,
      line: rule.line,
      destination: rule.destination,
      text_version: textVersion(packet),
      comment_marks: packet.comment_marks ?? [],
    }
  }

  private logRefusal(check: string, cardKey: string) {
    log.warn('tinsnips', `Refused ${cardKey}: ${check}`)
  }

  private packetReadDefect(
    raw: ReviewPacket,
    hold: ReturnType<typeof cardHold>,
    mode: 'single' | 'topic' | 'full',
  ): string | null {
    if (raw.read_failed) return 'read_failed'
    if (hold?.kind === 'unreadable') return 'hold_unreadable'
    if (mode === 'single') return null
    if (!hasAllComments(raw)) return 'comments_incomplete'
    if (!raw.packet_version || !raw.review_cycle_id) return 'packet_incomplete'
    if (!raw.build?.revision) return 'build_revision_missing'
    if (mode === 'topic') return null
    const notes = raw.coverage_notes as { attachments_status?: string } | undefined
    if (notes?.attachments_status && notes.attachments_status !== 'available') return 'attachments_unavailable'
    if (raw.evidence.some(item => item.source.kind === 'jira_attachment' && item.access.status === 'inaccessible')) {
      return 'attachment_inaccessible'
    }
    return null
  }

  /**
   * Resolves a card target and reads its packet + hold, retrying once when the source returns
   * an incomplete or failing read. Refuses as unread rather than "changed" if retry still fails.
   */
  private async readTargetAndPacketOnce(
    scope: Scope,
    cardKey: string,
    expectedTargetId: string | undefined,
    missingMessage: string,
    mode: 'single' | 'topic' | 'full',
  ): Promise<
    | { ok: true; target: InspectorCardTarget; raw: ReviewPacket; hold: ReturnType<typeof cardHold> }
    | { ok: false; unread: boolean; check: string; reason: string }
  > {
    let target = await resolveCardTarget(scope.source, cardKey).catch(() => undefined)
    if (!target) {
      const listed = await scope.source.listReviewCards().catch(() => null)
      if (!listed) {
        this.logRefusal('list_read_failed', cardKey)
        return { ok: false, unread: true, check: 'list_read_failed', reason: unread }
      }
      target = listed.targets.find(item => item.key === cardKey) ?? null
      if (!target) {
        const check = listed.complete ? 'card_missing' : 'list_incomplete'
        this.logRefusal(check, cardKey)
        return { ok: false, unread: !listed.complete, check, reason: listed.complete ? missingMessage : unread }
      }
    }
    if (expectedTargetId !== undefined && target.id !== expectedTargetId) {
      const listed = await scope.source.listReviewCards().catch(() => null)
      const retried = listed?.targets.find(item => item.key === cardKey)
      if (retried && retried.id === expectedTargetId) {
        target = retried
      } else {
        this.logRefusal('target_id_changed', cardKey)
        return { ok: false, unread: false, check: 'target_id_changed', reason: missingMessage }
      }
    }
    let lastCheck = 'packet_read_failed'
    let lastReason = notChecked
    for (let attempt = 0; attempt < 2; attempt++) {
      let raw: ReviewPacket
      try {
        raw = await scope.source.readPacket(target)
      } catch {
        lastCheck = 'packet_read_failed'
        lastReason = notChecked
        continue
      }
      let ownHold: Awaited<ReturnType<NonNullable<CardSource['readHold']>>> | undefined
      try {
        ownHold = await scope.source.readHold?.(target)
      } catch {
        lastCheck = 'hold_read_failed'
        lastReason = unread
        continue
      }
      const hold = cardHold(raw, ownHold)
      const defect = this.packetReadDefect(raw, hold, mode)
      if (!defect) return { ok: true, target, raw, hold }
      lastCheck = defect
      lastReason = unread
    }
    this.logRefusal(lastCheck, cardKey)
    return { ok: false, unread: true, check: lastCheck, reason: lastReason }
  }

  private async checkTopicApproval(scope: Scope, frozen: Selection['items'][number], checkAttachments = false) {
    const expectedTargetId = frozen.target_id == null ? undefined : String(frozen.target_id)
    const read = await this.readTargetAndPacketOnce(scope, frozen.card_key, expectedTargetId, topicMissing, checkAttachments ? 'full' : 'topic')
    if (!read.ok) {
      throw read.unread ? new Refused(read.reason) : new Conflict(read.reason)
    }
    const { target, raw, hold } = read
    if (frozen.review_cycle_id && raw.review_cycle_id !== frozen.review_cycle_id) {
      this.logRefusal('review_cycle_id_changed', frozen.card_key)
      throw new Conflict(topicChanged)
    }
    if (frozen.contract_version !== undefined && raw.contract_version !== frozen.contract_version) {
      this.logRefusal('contract_version_changed', frozen.card_key)
      throw new Conflict(topicChanged)
    }
    if (frozen.build_revision !== undefined && raw.build.revision !== frozen.build_revision) {
      this.logRefusal('build_revision_changed', frozen.card_key)
      throw new Conflict(topicChanged)
    }
    if (textVersion(raw) !== frozen.text_version) {
      this.logRefusal('text_version_changed', frozen.card_key)
      throw new Conflict(topicChanged)
    }
    if (!sameComments(raw.comment_marks, frozen.comment_marks)) {
      this.logRefusal('comment_marks_changed', frozen.card_key)
      throw new Conflict(topicChanged)
    }
    if (raw.packet_version !== frozen.packet_version) {
      this.logRefusal('packet_version_changed', frozen.card_key)
      throw new Conflict(topicChanged)
    }
    const live = scope.source.kind === 'live'
    const skip = scope.store.skip(target.key, raw.review_cycle_id, raw.packet_version)
    const intakeRecord = this.activeIntakeRecord(scope, raw)
    const verdict = live ? (intakeRecord?.verdict ?? null) : (intakeRecord?.verdict ?? scope.store.latestVerdict(target.key, target.id, false))
    const rv = resultVersion(verdict)
    if (frozen.result_version !== undefined && rv !== frozen.result_version) {
      this.logRefusal('result_version_changed', frozen.card_key)
      throw new Conflict(topicLineChanged)
    }
    if (frozen.verdict_at !== undefined && (verdict?.logged_at ?? null) !== frozen.verdict_at) {
      this.logRefusal('verdict_at_changed', frozen.card_key)
      throw new Conflict(topicLineChanged)
    }
    const entry = await this.resolveLiveTopicEntry(scope, target, raw, hold, verdict, skip)
    if (!entry) {
      if (this.snipBatchBlocked(scope, frozen.card_key, raw.review_cycle_id)) {
        this.logRefusal('snip_requested', frozen.card_key)
        throw new Conflict(`${frozen.card_key}: A Snip was requested for this card.`)
      }
      this.logRefusal('topic_entry_missing', frozen.card_key)
      throw new Conflict(hold || skip ? topicChanged : topicMissing)
    }
    if (!sameTopicEntry(entry, frozen as { topic?: string; line?: string; destination?: string; text_version?: string; comment_marks?: typeof entry.comment_marks })) {
      this.logRefusal('topic_line_changed', frozen.card_key)
      throw new Conflict(topicLineChanged)
    }
    return raw
  }

  private async checkApproval(scope: Scope, frozen: Selection['items'][number], purpose: Selection['purpose']) {
    if (purpose === 'topic') {
      const raw = await this.checkTopicApproval(scope, frozen, true)
      if (this.snipBatchBlocked(scope, frozen.card_key, raw.review_cycle_id)) {
        this.logRefusal('snip_requested', frozen.card_key)
        throw new Conflict(`${frozen.card_key}: A Snip was requested for this card.`)
      }
      return
    }
    const expectedTargetId = frozen.target_id == null ? undefined : String(frozen.target_id)
    const read = await this.readTargetAndPacketOnce(scope, frozen.card_key, expectedTargetId, changed, purpose === 'batch' ? 'full' : 'single')
    if (!read.ok) {
      throw read.unread ? new Refused(read.reason) : new Conflict(changed)
    }
    const { target, raw, hold } = read
    const live = scope.source.kind === 'live'
    const intakeRecord = this.activeIntakeRecord(scope, raw)
    const latest = live ? (intakeRecord?.verdict ?? null) : (intakeRecord?.verdict ?? scope.store.latestVerdict(target.key, target.id, false))
    const verdict = latest
    const isIntake = Boolean(intakeRecord && verdict && intakeRecord.logged_at === verdict.logged_at)
    const rv = resultVersion(verdict)
    const snipRec = raw.review_cycle_id ? scope.store.activeSnipRequest(target.key, raw.review_cycle_id, rv) : null
    const batchSnip = this.snipBatchBlocked(scope, target.key, raw.review_cycle_id)
    if (purpose === 'batch' && batchSnip) {
      this.logRefusal('snip_requested', frozen.card_key)
      throw new Conflict(`${frozen.card_key}: A Snip was requested for this card.`)
    }
    if (!verdict || (live && !isIntake)) {
      this.logRefusal('not_ready', frozen.card_key)
      throw new Conflict(changed)
    }
    // A result that was current when the owner chose the card must still be current.
    const stale = staleReason(raw, verdict)
    if (textVersion(raw) !== frozen.text_version) {
      this.logRefusal('text_version_changed', frozen.card_key)
      throw new Conflict(changed)
    }
    if (stale && frozen.verdict_currency === 'current') {
      this.logRefusal('stale_verdict', frozen.card_key)
      throw new Conflict(stale)
    }
    if (!Array.isArray(frozen.comment_marks) || !sameComments(raw.comment_marks, frozen.comment_marks)) {
      this.logRefusal('comment_marks_changed', frozen.card_key)
      throw new Conflict(changed)
    }
    const packet = reviewedPacket(raw, verdict, scope.store.requests(target.key, raw.review_cycle_id), intakeRecord?.second_look)
    const rank = rankCard({ packet, verdict, readStatus: 'found', hold: hold?.text, secondLook: intakeRecord?.second_look })
    if (rank.decision?.answerable === false) {
      this.logRefusal('question_incomplete', frozen.card_key)
      throw new Conflict(QUESTION_INCOMPLETE)
    }
    const skip = scope.store.skip(target.key, packet.review_cycle_id, packet.packet_version)
    if (isIntake && intakeRecord) {
      const snipPacket = snipRec ? scope.store.snipPacketVersion(target.key, raw.review_cycle_id, rv) : null
      const snipOutdated = Boolean(snipRec && snipRec.state !== 'preparing' && snipPacket && snipPacket !== raw.packet_version)
      const effectiveSnip = snipRec && !snipOutdated
        ? (snipRec.state === 'preparing' && scope.hasClip && (await scope.hasClip(target, raw, verdict)) ? 'ready' : snipRec.state)
        : null
      const rule = evaluateBulkRule({
        packet,
        readStatus: 'found',
        readComplete: isCardReadComplete(packet, hold),
        hold,
        verdict,
        secondLook: intakeRecord.second_look,
        skip: skip ?? null,
        snipState: effectiveSnip,
        priorSnipRequested: scope.store.hasSnipInCycle(target.key, raw.review_cycle_id),
      })
      if (purpose === 'batch' && rule.bucket !== 'bulk') {
        this.logRefusal(`bucket_${rule.bucket}`, frozen.card_key)
        throw new Conflict(`${frozen.card_key}: ${changed}`)
      }
      if (purpose === 'single' && (rule.bucket === 'follow_up' || rule.bucket === 'in_work' || rule.bucket === 'preparing')) {
        this.logRefusal(`bucket_${rule.bucket}`, frozen.card_key)
        throw new Conflict(`${frozen.card_key}: ${changed}`)
      }
      if (rule.bucket === 'bulk' || rule.bucket === 'individual') {
        const clipJob = raw.review_cycle_id ? scope.store.clipJobForVersion(target.key, raw.review_cycle_id, rv) : null
        const snipFallback = snipRec?.state === 'fallback' ? (snipRec.fallback_line ?? null) : null
        const clipFallback = clipJob?.state === 'written_fallback' ? clipJob.fallback_line : null
        const fallbackLine = snipOutdated ? null : (snipFallback ?? clipFallback)
        const effectiveQuestion = rule.bucket === 'individual' ? (rule.ownerQuestion ?? null) : null
        const effectiveOpenText = fallbackLine ?? (rule.bucket === 'individual' ? rule.openText : rank.openText)
        const frozenHold = (frozen as { hold?: TinsnipsHold | null }).hold
        const holdMismatch = frozenHold !== undefined
          ? (hold?.kind ?? null) !== (frozenHold?.kind ?? null) || (hold?.text ?? null) !== (frozenHold?.text ?? null)
          : Boolean(hold && hold.kind !== 'decision')
        const diff = rv !== frozen.result_version ? 'result_version_changed'
          : packet.card_key !== frozen.card_key ? 'card_key_changed'
          : packet.review_cycle_id !== frozen.review_cycle_id ? 'review_cycle_id_changed'
          : packet.contract_version !== frozen.contract_version ? 'contract_version_changed'
          : packet.packet_version !== frozen.packet_version ? 'packet_version_changed'
          : packet.build.revision !== frozen.build_revision ? 'build_revision_changed'
          : (verdict?.logged_at ?? null) !== frozen.verdict_at ? 'verdict_at_changed'
          : effectiveQuestion !== (frozen.question ?? null) ? 'question_changed'
          : (rank.approvalText ?? null) !== (frozen.approval_text ?? null) ? 'approval_text_changed'
          : (effectiveOpenText ?? null) !== (frozen.open_text ?? null) ? 'open_text_changed'
          : holdMismatch ? 'hold_changed'
          : (skip?.path ?? null) !== frozen.skip_path ? 'skip_path_changed'
          : rule.destination !== frozen.destination ? 'destination_changed'
          : null
        if (diff) {
          this.logRefusal(diff, frozen.card_key)
          throw new Conflict(`${frozen.card_key}: ${changed}`)
        }
        return
      }
    }
    const diff = rv !== frozen.result_version ? 'result_version_changed'
      : packet.card_key !== frozen.card_key ? 'card_key_changed'
      : packet.review_cycle_id !== frozen.review_cycle_id ? 'review_cycle_id_changed'
      : packet.contract_version !== frozen.contract_version ? 'contract_version_changed'
      : packet.packet_version !== frozen.packet_version ? 'packet_version_changed'
      : packet.build.revision !== frozen.build_revision ? 'build_revision_changed'
      : (verdict?.logged_at ?? null) !== frozen.verdict_at ? 'verdict_at_changed'
      : (rank.decision?.question ?? null) !== (frozen.question ?? null) ? 'question_changed'
      : (rank.approvalText ?? null) !== (frozen.approval_text ?? null) ? 'approval_text_changed'
      : (rank.openText ?? null) !== (frozen.open_text ?? null) ? 'open_text_changed'
      : hold ? 'hold_active'
      : rank.destination !== frozen.destination ? 'destination_changed'
      : (skip?.path ?? null) !== frozen.skip_path ? 'skip_path_changed'
      : (purpose === 'batch' ? (!rank.eligible || skip ? 'not_eligible' : null) : (rank.bucket === 'gathering' ? 'gathering' : null))
    if (diff) {
      this.logRefusal(diff, frozen.card_key)
      throw new Conflict(changed)
    }
  }

  private async execute(kind: Operation['kind'], input: { operation_id: string }, login: string, req: ReviewOrigin, heldRequest?: HeldApproval) {
    const { test } = this.scopes.live
    const answer = operation(input.operation_id, kind, test ? testActor(test) : login)
    const entry: RecordEntry = { request: input, heldRequest, answer, login, writes: {} }
    if (kind === 'selection') {
      const request = tinsnipsSelectionRequestSchema.parse(input)
      const scope = this.scopes[request.scope]
      await this.authorize(scope, req, login)
      const snapshot = tinsnipsQueueAnswerSchema.safeParse(scope.store.snapshot(request.snapshot_id))
      if (!snapshot.success || snapshot.data.scope !== request.scope) throw new Conflict('Reload the queue before selecting cards.')
      const items = []
      const refused: NonNullable<TinsnipsSelectionAnswer['refused']> = []
      const unreadKeys = new Set<string>()
      if (request.purpose === 'topic') {
        for (const ref of request.items) {
          const listed = snapshot.data.topics?.flatMap(group => group.cards).find(card => card.card_key === ref.card_key)
          const row = snapshot.data.cards.find(card => card.card_key === ref.card_key)
          if (row && (Boolean(row.snip_state) || this.snipBatchBlocked(scope, ref.card_key, row.review_cycle_id))) {
            this.logRefusal('snip_requested', ref.card_key)
            refused.push({ card_key: ref.card_key, snip_version: ref.snip_version, card_title: row.card_title, reason: `${ref.card_key}: A Snip was requested for this card.` })
            continue
          }
          if (row && (row.read_status !== 'found' || !row.packet_version || typeof row.review_cycle_id !== 'string' || !row.build_revision)) {
            this.logRefusal('snapshot_row_unread', ref.card_key)
            unreadKeys.add(ref.card_key)
            refused.push({ card_key: ref.card_key, snip_version: ref.snip_version, card_title: row.card_title, reason: unread })
            continue
          }
          // One card that is gone or changed is named in the result. The others go on.
          if (!listed || !row || !row.topic) {
            this.logRefusal('topic_row_missing', ref.card_key)
            refused.push({ card_key: ref.card_key, snip_version: ref.snip_version, card_title: row?.card_title ?? ref.card_key, reason: topicMissing })
            continue
          }
          const snapshotDiff = ref.packet_version !== row.packet_version ? 'snapshot_packet_version_changed'
            : (ref.text_version !== undefined && ref.text_version !== listed.text_version) ? 'snapshot_text_version_changed'
            : (ref.result_version !== undefined && ref.result_version !== row.result_version) ? 'snapshot_result_version_changed'
            : (ref.verdict_at !== undefined && ref.verdict_at !== (row.verdict_at ?? null)) ? 'snapshot_verdict_at_changed'
            : (ref.comment_marks && !sameComments(listed.comment_marks, ref.comment_marks)) ? 'snapshot_comment_marks_changed'
            : null
          if (snapshotDiff) {
            this.logRefusal(snapshotDiff, ref.card_key)
            refused.push({ card_key: ref.card_key, snip_version: ref.snip_version, card_title: row.card_title, reason: topicChanged })
            continue
          }
          const destination = listed.destination
          items.push({ comment_marks: listed.comment_marks ?? row.comment_marks, text_version: listed.text_version ?? row.text_version, snip_version: ref.snip_version, result_version: row.result_version, card_key: row.card_key, card_title: row.card_title, target_id: row.target_id, verdict_at: row.verdict_at ?? null,
            approval_text: null, open_text: null, question: row.owner_question ?? null, review_cycle_id: row.review_cycle_id, packet_version: row.packet_version, contract_version: row.contract_version,
            build_revision: row.build_revision, verdict_currency: row.verdict_currency, destination, skip_path: row.skip_path,
            verb: destination === 'Done' ? 'Accept Final' : 'Accept Review', topic: row.topic, line: listed.line })
        }
        if (items.length === 0 && unreadKeys.size > 0 && refused.every(item => isUnreadReason(item.reason))) {
          throw new Refused(refused[0]!.reason)
        }
      } else {
        for (const ref of request.items) {
          const row = snapshot.data.cards.find(row => row.card_key === ref.card_key)
          const destination = approvalDestination(row?.destination)
          if (row?.question_incomplete) {
            this.logRefusal('question_incomplete', ref.card_key)
            throw new Conflict(QUESTION_INCOMPLETE)
          }
          const rejectBatchItem = (reason: string, isUnread = false) => {
            if (isUnread) unreadKeys.add(ref.card_key)
            refused.push({ card_key: ref.card_key, snip_version: ref.snip_version, card_title: row?.card_title ?? ref.card_key, reason })
          }
          try {
            if (row) await this.assertLiveCard(scope, row.card_key)
          } catch (err) {
            this.logRefusal('live_card_gate', ref.card_key)
            if (request.purpose === 'batch') {
              rejectBatchItem(`${ref.card_key}: ${err instanceof Error ? err.message : changed}`)
              continue
            }
            throw err
          }
          if (request.purpose === 'batch' && row && (Boolean(row.snip_state)
            || this.snipBatchBlocked(scope, ref.card_key, row.review_cycle_id))) {
            this.logRefusal('snip_requested', ref.card_key)
            rejectBatchItem(`${ref.card_key}: A Snip was requested for this card.`)
            continue
          }
          if (!row) {
            this.logRefusal('snapshot_row_missing', ref.card_key)
            if (request.purpose === 'batch') {
              rejectBatchItem(`${ref.card_key}: ${changed}`)
              continue
            }
            throw new Conflict(changed)
          }
          if (row.read_status !== 'found' || !row.packet_version || typeof row.review_cycle_id !== 'string' || typeof row.build_revision !== 'string') {
            this.logRefusal('snapshot_row_unread', ref.card_key)
            if (request.purpose === 'batch') {
              rejectBatchItem(`${ref.card_key}: ${unread}`, true)
              continue
            }
            throw new Refused(unread)
          }
          const snapshotMismatch = !row.comment_marks ? 'snapshot_comments_missing'
            : (ref.result_version !== undefined && ref.result_version !== row.result_version) ? 'snapshot_result_version_changed'
            : (ref.text_version !== undefined && ref.text_version !== row.text_version) ? 'snapshot_text_version_changed'
            : (ref.comment_marks && !sameComments(row.comment_marks, ref.comment_marks)) ? 'snapshot_comment_marks_changed'
            : row.verdict_at !== ref.verdict_at ? 'snapshot_verdict_at_changed'
            : (row.owner_question ?? null) !== ref.question ? 'snapshot_question_changed'
            : row.packet_version !== ref.packet_version ? 'snapshot_packet_version_changed'
            : !destination ? 'snapshot_destination_missing'
            : (row.hold && (request.purpose === 'batch' || row.hold.kind !== 'decision')) ? 'snapshot_hold_active'
            : (!row.eligible && (request.purpose === 'batch' || row.bucket !== 'needs_input')) ? 'snapshot_not_eligible'
            : null
          if (snapshotMismatch) {
            this.logRefusal(snapshotMismatch, ref.card_key)
            if (request.purpose === 'batch') {
              rejectBatchItem(`${ref.card_key}: ${changed}`)
              continue
            }
            throw new Conflict(changed)
          }
          const candidate = { comment_marks: row.comment_marks!, text_version: row.text_version, snip_version: ref.snip_version, result_version: row.result_version, card_key: row.card_key, card_title: row.card_title, target_id: row.target_id, verdict_at: row.verdict_at,
            approval_text: row.approval_text, open_text: row.open_text ?? null, question: row.owner_question ?? null, hold: row.hold ?? null, review_cycle_id: row.review_cycle_id!, packet_version: row.packet_version!,
            contract_version: row.contract_version === null || typeof row.contract_version === 'string' ? row.contract_version : null,
            build_revision: row.build_revision!, verdict_currency: row.verdict_currency, destination: destination!, skip_path: row.skip_path,
            verb: (destination === 'Done' ? 'Accept Final' : 'Accept Review') as 'Accept Final' | 'Accept Review' }
          if (request.purpose === 'batch') {
            try {
              await this.checkApproval(scope, candidate, request.purpose)
            } catch (err) {
              if (err instanceof Conflict && err.message === QUESTION_INCOMPLETE) throw err
              const reason = refusal(err)
              rejectBatchItem(`${ref.card_key}: ${reason}`, isUnreadReason(reason))
              continue
            }
          }
          items.push(candidate)
        }
        if (request.purpose === 'batch' && items.length === 0) {
          if (unreadKeys.size > 0 && refused.every(item => isUnreadReason(item.reason.replace(`${item.card_key}: `, '')))) {
            throw new Refused(unread)
          }
          throw new Conflict(refused.map(item => item.reason).filter(Boolean).join('; ') || changed)
        }
      }
      const selection = tinsnipsSelectionAnswerSchema.parse({
        selection_id: randomUUID(), snapshot_id: request.snapshot_id, scope: request.scope, owner: login,
        ...(refused.length ? { refused, recorded_at: now() } : {}),
        purpose: request.purpose, filter: request.filter, items, destinations: items.map(({ card_key, verb, destination }) => ({ card_key, verb, destination })),
      })
      if (request.purpose === 'single') for (const frozen of selection.items) await this.checkApproval(scope, frozen, request.purpose)
      answer.selection_id = selection.selection_id
      scope.store.saveSelection(selection.selection_id, selection)
      this.save(scope, entry)
      if (refused.length > 0 && refused.some(item => !isUnreadReason(item.reason))) {
        scope.onChangedRefusal?.(refused.map(item => item.card_key))
      }
      if (scope.source instanceof IsolatedSource) scope.source.afterSelection?.(items.map(item => item.card_key))
      return selection
    }
    if (kind === 'skip') {
      const request = tinsnipsSkipRequestSchema.parse(input)
      const scope = this.scopes[request.scope]
      await this.authorize(scope, req, login)
      await this.assertLiveCard(scope, request.card_key)
      return this.skip(scope, request, entry, req)
    }
    const request = tinsnipsApproveRequestSchema.parse(input)
    const selection = Object.values(this.scopes).map(scope => scope.store.selection(request.selection_id)).find(Boolean) as Selection | undefined
    if (!selection && !(await loadTinsnipsConfig(this.root)).liveActions) throw new Refused(LIVE_ACTIONS_OFF_MESSAGE)
    if (!selection || selection.owner !== login) throw new Conflict('Selection unavailable for this owner.')
    const scope = this.scopes[selection.scope]
    await this.authorize(scope, req, login)
    if (scope.store.claim(selection.selection_id, request.operation_id) === false) throw new Conflict('Selection already submitted.')
    answer.selection_id = selection.selection_id
    answer.items = selection.items.map(item => ({ card_key: item.card_key, card_title: String(item.card_title), question: item.question, approval_text: item.approval_text,
      result: 'uncertain', reason: 'Submission has not finished.', receipt: null, destination: item.destination, read_back_at: null }))
    const fromTopic = selection.purpose === 'topic'
    if (fromTopic) answer.recommended_by = null
    answer.approval = { operation_id: request.operation_id, selection_id: selection.selection_id, approved_by: answer.approved_by!,
      recommended_by: fromTopic ? 'review page' : 'Inspector', approved_at: now(), items: selection.items.map((item, index) => ({ ...answer.items[index]!, ...item })) }
    // Refused when the owner chose them. They come after the others, so that the places above still match.
    for (const card of selection.refused ?? []) answer.items.push({ ...card, question: null, approval_text: null,
      result: 'skipped', receipt: null, destination: null, read_back_at: null })
    this.save(scope, entry, selection.refused?.map(card => card.card_key) ?? [])
    const refusedAt = new Set<string>(selection.refused?.filter(card => !isUnreadReason(card.reason)).map(card => card.card_key) ?? [])
    for (const [index, frozen] of selection.items.entries()) {
      const item = answer.items[index]!
      const check = async () => {
        await this.checkApproval(scope, frozen, selection.purpose)
        await this.authorize(scope, req, login)
        await this.assertLiveCard(scope, frozen.card_key)
      }
      try {
        await check()
        const topic = (frozen as { topic?: string }).topic
        const line = (frozen as { line?: string }).line
        await this.move(scope, entry, item, { card_id: String(frozen.target_id), operation_id: randomUUID(),
          verb: frozen.verb, evidence: reviewPageNote(writeAs(scope.test, login).actor, frozen.packet_version, frozen.verb, fromTopic ? [
            `Accepted on the review page from the list '${topic}'.`,
            `“${line}”`,
          ] : [
            'Accepted on the review page.',
            ...(frozen.open_text ? [`Still open, and accepted with it: ${frozen.open_text}`] : []),
          ]) }, check, req)
      } catch (error) {
        if (error instanceof AuthRefused) throw error
        item.result = 'skipped'
        item.reason = refusal(error)
      }
      if (item.result === 'skipped' && !isUnreadReason(item.reason)) {
        refusedAt.add(frozen.card_key)
        answer.recorded_at = now()
      }
      this.save(scope, entry, [frozen.card_key])
    }
    if (refusedAt.size > 0) {
      answer.recorded_at = now()
      this.save(scope, entry)
      scope.onChangedRefusal?.([...refusedAt])
    }
    return tinsnipsOperationAnswerSchema.parse(answer)
  }

  private async skip(scope: Scope, request: TinsnipsSkipRequest, entry: RecordEntry, req: ReviewOrigin) {
    const { answer } = entry
    const target = await resolveCardTarget(scope.source, request.card_key)
    if (!target) throw new Conflict(changed)
    const live = scope.source.kind === 'live'
    const check = async () => {
      const packet = await scope.source.readPacket(target).catch(() => { throw new Refused(notChecked) })
      if (packet.packet_version !== request.packet_version || packet.review_cycle_id !== request.review_cycle_id
        || packet.card_key !== request.card_key || (request.text_version !== undefined && textVersion(packet) !== request.text_version)) throw new Conflict(changed)
      if (request.path !== 'later') {
        if (packet.read_failed) throw new Refused(unread)
        if (!sameComments(packet.comment_marks, request.comment_marks)) throw new Conflict(changed)
        const intakeVerdict = live ? this.activeIntakeRecord(scope, packet) : null
        const verdict = live ? (intakeVerdict?.verdict ?? null) : scope.store.latestVerdict(target.key, target.id, false)
        const isIntake = Boolean(intakeVerdict && verdict && intakeVerdict.logged_at === verdict.logged_at)
        if (!verdict || (live && !isIntake)
          || clipResult(packet, verdict) === 'stale' || verdict.logged_at !== request.verdict_at
          || resultVersion(verdict) !== request.result_version
          || request.text_version === undefined) throw new Conflict(changed)
      }
      await this.authorize(scope, req, entry.login)
      await this.assertLiveCard(scope, request.card_key)
      return packet
    }
    const packet = await check()
    const laterReceipt = `${target.key} stays in Ready for Review. Show it again to put it back on your list.`
    const item: Item = { card_key: target.key, card_title: packet.card_title, result: 'skipped',
      reason: request.reason ?? request.path, receipt: request.path === 'later' ? laterReceipt : request.operation_id, destination: null, read_back_at: now() }
    answer.items = [item]
    answer.skip = { ...item, path: request.path, evidence_request: null }
    if (request.path === 'request_changes') {
      item.destination = 'Queued'
      await this.move(scope, entry, item, { card_id: target.id, operation_id: randomUUID(),
        verb: 'Reject Review', to: 'Queued', reason: request.reason!,
        evidence: reviewPageNote(writeAs(scope.test, entry.login).actor, packet.packet_version, 'Reject Review', [request.reason!]) }, async () => { await check() }, req)
    }
    if (item.result !== 'failed') scope.store.saveSkip(target.key, request)
    if (request.path === 'request_changes' && item.result === 'skipped') {
      item.receipt = `${target.key} moved to Queued in Jira with your reason. If this was a mistake, move it back to Ready for Review in Jira.`
      answer.skip = { ...answer.skip!, ...item, path: request.path, evidence_request: null }
    }
    this.save(scope, entry)
    return tinsnipsOperationAnswerSchema.parse(answer)
  }

  private async move(scope: Scope, entry: RecordEntry, item: Item, write: JiraTransition, check: () => Promise<void>, req: ReviewOrigin, readBack = false) {
    if (!scope.target) throw new Refused('No transition target is configured.')
    entry.writes[item.card_key] = write
    item.receipt = write.operation_id
    const noteOnly = item.note_pending === true || (readBack && item.reason === reasonMissing)
    item.result = 'uncertain'
    if (!noteOnly) item.reason = 'Waiting for confirmation from the review workflow.'
    entry.answer.live_write = scope.source.kind === 'live'
    this.save(scope, entry, [])
    let stale: string | null = null
    const moved = () => {
      if (!item.note_pending) {
        if (!noteOnly) scope.store.removePlacement(item.card_key)
        item.read_back_at = now()
        item.note_pending = true
        item.reason = write.verb === 'Reject Review'
          ? 'The card was returned, but your reason is not on it yet. Adding it…'
          : 'The card moved. Adding the acceptance comment…'
      }
      // Save only the identity and device facts required to repeat authorization.
      entry.delivery ??= { attempts: 0, origin: {
        socket: { remoteAddress: req.socket.remoteAddress },
        headers: { origin: req.headers.origin, 'x-forwarded-for': req.headers['x-forwarded-for'],
          'tailscale-user-login': entry.login, 'x-tinstar-ui': '1' },
      } }
      this.save(scope, entry, [])
    }
    const beforeAudit = async (current: { key: string; name: string; status: string }) => {
      // Only a confirmed move permits this comment. Placement is consumed by that move
      // and the worker may have started already. Never transition the card again.
      if (current.key !== item.card_key || current.status === 'Canceled' ||
        entry.answer.approved_by !== (scope.test ? testActor(scope.test) : entry.login)) throw new Refused(changed)
      await this.authorize(scope, req, entry.login)
      if (scope.test) {
        const test = (await loadTinsnipsConfig(this.root)).testIdentity
        if (!current.name.startsWith('TEST CARD') || test?.name !== scope.test.name ||
          !test.cards.includes(item.card_key)) throw new Refused(changed)
      }
    }
    const test = scope.test && loadTinsnipsConfigSync(this.root).testIdentity
    const { actor, options } = writeAs(scope.test && { name: scope.test.name, cards: test?.cards ?? [] }, entry.login)
    try {
      const result = noteOnly ? { outcome: 'saved', message: reasonMissing } : await scope.target.transition(write, actor, async current => {
        try {
          if (current.key !== item.card_key || current.status !== 'Ready for Review') {
            this.logRefusal('jira_status_changed', item.card_key)
            throw new Conflict(changed)
          }
          await check()
        } catch (error) { stale = refusal(error); throw error }
      }, false, undefined, undefined, { ...options, beforeAudit, reviewMoved: moved })
      if (result.outcome === 'saved') {
        if (!item.note_pending) moved()
        if ('message' in result && result.message) {
          if (!noteOnly && !readBack) return
          if ((await scope.target.repairTransitionAudit(write, actor, beforeAudit)).outcome !== 'saved') return
        }
        // The store merges this item into both receipt copies. Deleting the key leaves a stale pending flag.
        item.note_pending = false
        item.read_back_at = now()
        item.result = write.verb === 'Reject Review' ? 'skipped' : 'accepted'
        item.reason = typeof item.approval_text === 'string' ? item.approval_text : write.reason ?? null
        item.receipt = write.verb === 'Reject Review'
          ? `${item.card_key} moved to Queued in Jira with your reason. If this was a mistake, move it back to Ready for Review in Jira.`
          : `${item.card_key} moved to ${item.destination ?? 'the next status'} in Jira. If this was a mistake, move it back to Ready for Review in Jira.`
      } else if (result.outcome === 'not-saved') {
        // A timeout during reconciliation says nothing about the original dispatch.
        if (readBack && 'busy' in result) return
        // A skipped approval leaves the card alone. A refused return is a failure: the owner asked for it.
        if (stale && !isUnreadReason(stale) && write.verb === 'Reject Review') {
          entry.answer.recorded_at = now()
          item.changed = true
          scope.onChangedRefusal?.([item.card_key])
        }
        item.result = stale && write.verb !== 'Reject Review' ? 'skipped' : 'failed'
        item.reason = stale ?? ('busy' in result
          ? `Not saved. Jira was busy. The card is still in your list, please ${write.verb === 'Reject Review' ? 'send' : 'accept'} it again.`
          : result.message)
      }
    } catch { /* Keep the durable uncertain receipt for read-back. */ }
  }
}
