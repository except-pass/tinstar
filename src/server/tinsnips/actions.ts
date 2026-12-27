import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { IncomingMessage } from 'node:http'
import {
  tinsnipsReviewRequestSchema, tinsnipsReviewAnswerSchema, LIVE_ACTIONS_OFF_MESSAGE, tinsnipsApproveRequestSchema, tinsnipsOperationAnswerSchema,
  tinsnipsQueueAnswerSchema, tinsnipsSelectionAnswerSchema, tinsnipsSelectionRequestSchema,
  tinsnipsSkipRequestSchema, tinsnipsSnipAnswerSchema, tinsnipsSnipRequestSchema, type TinsnipsOperationAnswer, type TinsnipsScope,
  type TinsnipsSelectionAnswer, type TinsnipsSkipRequest, type TinsnipsSnipAnswer,
} from '../../shared/tinsnipsApi'
import { QUESTION_INCOMPLETE } from '../../shared/ownerDecision'
import type { ReviewPacket, ReviewerVerdictRef } from '../../shared/reviewPacket'
import type { JiraWork } from '../reconciliation/jiraWork'
import type { JiraTransition } from '../reconciliation/jiraWorkRules'
import { releasedResults, loadTinsnipsConfig, loadTinsnipsConfigSync, liveActionAllowed } from './config'
import type { TestIdentity } from './config'
import { testActor, writeAs } from './testIdentity'
import { authorizeTinsnipsOwner, hasUiHandshake, originAllowed } from './identity'
import { log } from '../logger'
import { approvalDestination } from './hold'
import { cardHold, clipResult, isCardReadComplete, rankCard, resultVersion, resolveCardTarget, reviewedPacket, staleReason } from './queue'
import { textVersion } from './savedInput'
import { cardReady } from './ready'
import { Reviews, type Reviewer } from './review'
import { readReleases } from './openPoints'
import { belongsToTopic, hasAllComments, sameComments, sameTopicEntry, topicsForScope, type TopicEntry } from './topics'
import { evaluateBulkRule } from './bulkRule'
import { IsolatedSource } from './isolated'
import type { InspectorCardTarget } from '../inspector/reader'
import type { CardSource } from './source'
import type { TinsnipsStore } from './store'
import { TinsnipsNotFoundError } from './errors'
import { getConfigRoot } from '../configRoot'

export class Conflict extends Error {}
export class Refused extends Error {}
export interface Scope {
  source: CardSource
  store: TinsnipsStore
  target?: JiraWork
  /** The sentence for a device that may not decide, or null. Asked again before every change. */
  refuseWrite(req: IncomingMessage): Promise<string | null>
  /** Set only in the test copy. Changes are then written as this identity. */
  test?: TestIdentity
  invalidate(keys: string[]): void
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
type RecordEntry = { request: unknown; login: string; answer: Operation; writes: Record<string, JiraTransition> }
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
  private readonly running = new Map<string, Promise<unknown>>()
  private readonly activeMeta = new Map<string, { login: string; kind: Operation['kind'] }>()
  private readonly reviews: Reviews
  constructor(readonly scopes: Record<TinsnipsScope, Scope>, private root?: string, reviewer?: Reviewer) {
    this.reviews = new Reviews(reviewer, root)
    for (const scope of Object.values(scopes)) scope.store.interruptChecks()
  }

  private lookup(id: string) {
    for (const scope of Object.values(this.scopes)) {
      const entry = scope.store.operation(id) as RecordEntry | null
      if (entry) return { entry, scope }
    }
    return null
  }

  private async authorizeOwner(req: IncomingMessage, login: string) {
    if (!originAllowed(req) || !hasUiHandshake(req) || (await authorizeTinsnipsOwner(req, this.root))?.login !== login)
      throw new Refused('Owner access changed.')
  }

  private async authorize(scope: Scope, req: IncomingMessage, login: string) {
    await this.authorizeOwner(req, login)
    if (scope.source.kind === 'live') {
      const config = await loadTinsnipsConfig(this.root)
      if (!config.liveActions || !config.liveActionCards.length || !scope.target)
        throw new Refused(LIVE_ACTIONS_OFF_MESSAGE)
    }
    const refused = await scope.refuseWrite(req)
    if (refused) throw new Refused(refused)
  }

  /** Rechecked immediately before a write so a card taken off the list cannot move. */
  private async assertLiveCard(scope: Scope, cardKey: string) {
    if (scope.source.kind !== 'live') return
    const config = await loadTinsnipsConfig(this.root)
    if (!liveActionAllowed(config, cardKey) || !scope.target) {
      this.logRefusal('live_card_not_allowed', cardKey)
      throw new Refused(LIVE_ACTIONS_OFF_MESSAGE)
    }
    if (scope.test && (config.testIdentity?.name !== scope.test.name || !config.testIdentity.cards.includes(cardKey))) {
      this.logRefusal('live_test_card_not_allowed', cardKey)
      throw new Refused(LIVE_ACTIONS_OFF_MESSAGE)
    }
  }

  /** Puts a card that the owner skipped back on the list. The same rules as for the skip itself. */
  async restoreSkip(scope: Scope, cardKey: string, skipId: string, login: string, req: IncomingMessage) {
    await this.authorize(scope, req, login)
    await this.assertLiveCard(scope, cardKey)
    if (!scope.store.clearSkip(cardKey, skipId)) throw new Conflict(changed)
  }

  private snipActive(scope: Scope, cardKey: string, cycle: string | null | undefined, rv: string | null | undefined): boolean {
    return Boolean(cycle && rv && scope.store.snipRequest(cardKey, cycle, rv))
  }

  /** Saves one Make Snip request per card result version; sending twice makes one request. */
  async requestSnip(body: unknown, login: string, req: IncomingMessage): Promise<TinsnipsSnipAnswer> {
    const request = tinsnipsSnipRequestSchema.parse(body)
    const scope = this.scopes[request.scope]
    await this.authorize(scope, req, login)
    await this.assertLiveCard(scope, request.card_key)
    const target = await resolveCardTarget(scope.source, request.card_key)
    if (!target) throw new Conflict(changed)
    const raw = await scope.source.readPacket(target).catch(() => { throw new Refused(notChecked) })
    if (raw.read_failed) throw new Conflict(unread)
    const live = scope.source.kind === 'live'
    const released = live ? releasedResults(this.root) : undefined
    const verdict = scope.store.latestVerdict(target.key, target.id, released)
    const open = live ? readReleases(this.root).open[target.key] : undefined
    const rv = resultVersion(verdict, open)
    if ((request.review_cycle_id && request.review_cycle_id !== raw.review_cycle_id)
      || (request.packet_version && request.packet_version !== raw.packet_version)
      || (request.result_version && request.result_version !== rv)
      || staleReason(raw, verdict)) {
      throw new Conflict(changed)
    }
    const byOp = scope.store.snipRequestByOperation(request.operation_id)
    if (byOp && (byOp.card_key !== target.key || byOp.review_cycle_id !== raw.review_cycle_id || byOp.result_version !== rv)) {
      throw new Conflict('This operation ID was already used for a different request.')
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
    })
    if (saved.state === 'preparing' && scope.source.kind === 'live') {
      if (scope.hasClipPlanner === false) {
        const line = 'A clip could not be made for this change.'
        scope.store.markSnipFallback(target.key, raw.review_cycle_id, rv, line)
        const updated = scope.store.snipRequest(target.key, raw.review_cycle_id, rv)!
        scope.invalidate([target.key])
        return tinsnipsSnipAnswerSchema.parse(updated)
      }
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
    return tinsnipsSnipAnswerSchema.parse(saved)
  }

  async read(id: string, login: string, req: IncomingMessage) {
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
    if (!found || found.entry.login !== login) throw new TinsnipsNotFoundError('Operation not found')
    const { scope, entry } = found
    if (!entry.answer.reconciled) {
      // Reading a receipt back moves nothing, so it also works after live actions were switched off.
      await this.authorizeOwner(req, login)
      for (const item of entry.answer.items) {
        if (item.result !== 'uncertain') continue
        const write = entry.writes[item.card_key]
        if (write) await this.move(scope, entry, item, write, async () => {
          // A lost response may be reconciled, but a GET must never dispatch a new transition.
          throw new Conflict('The change was not sent. Review the card again.')
        }, req)
      }
      this.save(scope, entry)
    }
    return tinsnipsOperationAnswerSchema.parse(entry.answer)
  }

  async submit(kind: Operation['kind'], body: unknown, login: string, req: IncomingMessage, cardKey?: string) {
    const input = kind === 'review' ? { ...tinsnipsReviewRequestSchema.parse(body), card_key: cardKey }
      : kind === 'selection' ? tinsnipsSelectionRequestSchema.parse(body)
      : kind === 'skip' ? tinsnipsSkipRequestSchema.parse(body) : tinsnipsApproveRequestSchema.parse(body)
    const id = input.operation_id
    const pending = this.running.get(id)
    if (pending) await pending.catch(() => {})
    const previous = this.lookup(id)
    if (previous) {
      if (previous.entry.login !== login || previous.entry.answer.kind !== kind || !isDeepStrictEqual(previous.entry.request, input))
        throw new Conflict('This operation ID was already used for a different request.')
      if (kind === 'review') return previous.entry.answer.review
      return kind === 'selection' ? previous.scope.store.selection(previous.entry.answer.selection_id!)
        : this.read(id, login, req)
    }
    const run = this.execute(kind, input, login, req)
    this.running.set(id, run)
    this.activeMeta.set(id, { login, kind })
    try { return await run } catch (error) {
      if (kind === 'skip' && error instanceof Conflict) {
        const request = tinsnipsSkipRequestSchema.parse(input)
        this.scopes[request.scope].invalidate([request.card_key])
      }
      if (kind === 'selection' && error instanceof Conflict) {
        const request = tinsnipsSelectionRequestSchema.parse(input)
        this.scopes[request.scope].invalidate(request.items.map(item => item.card_key))
      }
      throw error
    } finally {
      this.running.delete(id)
      this.activeMeta.delete(id)
    }
  }

  /** Stores the record and forgets the copies of the cards that changed. Without `changed` that is every card in it. */
  private save(scope: Scope, entry: RecordEntry, changed?: string[]) {
    const answer = entry.answer
    scope.store.saveOperation(answer.operation_id, entry)
    if (answer.kind !== 'selection') scope.invalidate(changed ?? (answer.review ? [answer.review.review_run.card_key] : answer.items.map(item => item.card_key)))
  }

  private readonly turns = new Map<Scope, Promise<unknown>>()

  /**
   * One move at a time. The board's write lock gives up after five seconds and a move takes longer,
   * so a second acceptance would lose cards to it. It waits here instead, card by card.
   */
  private inTurn<T>(scope: Scope, run: () => Promise<T>): Promise<T> {
    const next = (this.turns.get(scope) ?? Promise.resolve()).then(run)
    this.turns.set(scope, next.catch(() => {}))
    return next
  }

  private topicFile(scope: Scope) {
    return topicsForScope(scope.source.kind, this.root ?? getConfigRoot(),
      scope.source instanceof IsolatedSource ? scope.source.sampleTopics : undefined)
  }

  private async resolveLiveTopicEntry(scope: Scope, target: InspectorCardTarget, raw: ReviewPacket, hold: ReturnType<typeof cardHold>,
    verdict: ReviewerVerdictRef | null, skip: TinsnipsSkipRequest | null): Promise<{ entry: TopicEntry; fromIntake: boolean } | null> {
    const fileEntry = this.topicFile(scope)[target.key]
    if (fileEntry) return { entry: fileEntry, fromIntake: false }
    const intakeRecord = scope.store.intakeVerdictForPacket(raw)
    if (!intakeRecord) return null
    const live = scope.source.kind === 'live'
    const rv = resultVersion(verdict, live ? readReleases(this.root).open[target.key] : undefined)
    const snipState = this.snipActive(scope, target.key, raw.review_cycle_id, rv) ? 'preparing' : null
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
    })
    if (rule.bucket !== 'bulk') return null
    return {
      entry: {
        topic: rule.topic,
        line: rule.line,
        destination: rule.destination,
        text_version: textVersion(packet),
        comment_marks: packet.comment_marks ?? [],
      },
      fromIntake: true,
    }
  }

  private logRefusal(check: string, cardKey: string) {
    log.warn('tinsnips', `Refused ${cardKey}: ${check}`)
  }

  private packetReadDefect(
    raw: ReviewPacket,
    hold: ReturnType<typeof cardHold>,
    requireAttachmentsReady: boolean,
  ): string | null {
    if (raw.read_failed) return 'read_failed'
    if (hold?.kind === 'unreadable') return 'hold_unreadable'
    if (!hasAllComments(raw)) return 'comments_incomplete'
    const notes = raw.coverage_notes as { attachments_status?: string } | undefined
    if (notes?.attachments_status && notes.attachments_status !== 'available') return 'attachments_unavailable'
    if (requireAttachmentsReady && raw.evidence.some(item => item.source.kind === 'jira_attachment' && item.access.status === 'inaccessible')) {
      return 'attachment_inaccessible'
    }
    if (!raw.packet_version || !raw.review_cycle_id) return 'packet_incomplete'
    if (!raw.build?.revision) return 'build_revision_missing'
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
    requireAttachmentsReady: boolean,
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
      const defect = this.packetReadDefect(raw, hold, requireAttachmentsReady)
      if (!defect) return { ok: true, target, raw, hold }
      lastCheck = defect
      lastReason = unread
    }
    this.logRefusal(lastCheck, cardKey)
    return { ok: false, unread: true, check: lastCheck, reason: lastReason }
  }

  private topicMembershipDefect(input: {
    hold: ReturnType<typeof cardHold>
    skip: TinsnipsSkipRequest | null
    ownerQuestion: string | null
    ownerChoice: unknown
    released: boolean
    packet: ReviewPacket
    entry: TopicEntry
  }): string {
    if (input.hold) return 'hold_active'
    if (input.skip) return 'skipped'
    if (input.ownerQuestion) return 'owner_question'
    if (input.ownerChoice !== null) return 'owner_choice_set'
    if (input.released) return 'released_from_topic'
    if (textVersion(input.packet) !== input.entry.text_version) return 'topic_entry_text_changed'
    if (!sameComments(input.packet.comment_marks, input.entry.comment_marks)) return 'topic_entry_comments_changed'
    return 'not_in_topic'
  }

  private async verifyTopicCard(
    scope: Scope,
    frozen: {
      card_key: string
      target_id?: unknown
      packet_version?: string | null
      result_version?: string | null
      text_version?: string
      comment_marks?: unknown
      topic?: string
      line?: string
      destination?: string
    },
    requireTopicIdentity: boolean,
  ): Promise<{
    target: InspectorCardTarget
    raw: ReviewPacket
    hold: ReturnType<typeof cardHold>
    entry: TopicEntry
    verdict: ReviewerVerdictRef | null
    skip: TinsnipsSkipRequest | null
    release: ReturnType<typeof readReleases>['open'][string] | undefined
  }> {
    const file = this.topicFile(scope)
    const fileEntry = file[frozen.card_key]
    if (requireTopicIdentity && fileEntry && !sameTopicEntry(fileEntry, frozen as { topic?: string; line?: string; destination?: string; text_version?: string; comment_marks?: typeof fileEntry.comment_marks })) {
      this.logRefusal('topic_line_changed', frozen.card_key)
      throw new Conflict(topicLineChanged)
    }
    const expectedTargetId = frozen.target_id == null ? undefined : String(frozen.target_id)
    const read = await this.readTargetAndPacketOnce(scope, frozen.card_key, expectedTargetId, fileEntry ? topicChanged : topicMissing, true)
    if (!read.ok) {
      throw read.unread ? new Refused(read.reason) : new Conflict(read.reason)
    }
    const { target, raw, hold } = read
    const live = scope.source.kind === 'live'
    const released = live ? releasedResults(this.root) : undefined
    const skip = scope.store.skip(target.key, raw.review_cycle_id, raw.packet_version)
    const verdict = scope.store.latestVerdict(target.key, target.id, released)
    const release = live ? readReleases(this.root).open[target.key] : undefined
    if (this.snipActive(scope, frozen.card_key, raw.review_cycle_id, resultVersion(verdict, release))) {
      this.logRefusal('snip_requested', frozen.card_key)
      throw new Conflict(`${frozen.card_key}: A Snip was requested for this card.`)
    }
    const resolved = await this.resolveLiveTopicEntry(scope, target, raw, hold, verdict, skip)
    if (!resolved) {
      this.logRefusal('topic_entry_missing', frozen.card_key)
      throw new Conflict(topicMissing)
    }
    const { entry, fromIntake } = resolved
    if (requireTopicIdentity && !sameTopicEntry(entry, frozen as { topic?: string; line?: string; destination?: string; text_version?: string; comment_marks?: typeof entry.comment_marks })) {
      this.logRefusal('topic_line_changed', frozen.card_key)
      throw new Conflict(topicLineChanged)
    }
    const intakeRec = scope.store.intakeVerdictForPacket(raw)
    const packetForTopic = intakeRec ? reviewedPacket(raw, verdict, scope.store.requests(target.key, raw.review_cycle_id), intakeRec.second_look) : raw
    const rank = rankCard({
      packet: packetForTopic,
      verdict,
      readStatus: 'found',
      hold: hold?.text,
      release,
      secondLook: intakeRec?.second_look,
    })
    if (frozen.text_version !== undefined && textVersion(raw) !== frozen.text_version) {
      this.logRefusal('text_version_changed', frozen.card_key)
      throw new Conflict(topicChanged)
    }
    if (frozen.comment_marks !== undefined && !sameComments(raw.comment_marks, frozen.comment_marks)) {
      this.logRefusal('comment_marks_changed', frozen.card_key)
      throw new Conflict(topicChanged)
    }
    if (frozen.packet_version && raw.packet_version !== frozen.packet_version) {
      this.logRefusal('packet_version_changed', frozen.card_key)
      throw new Conflict(topicChanged)
    }
    if (frozen.result_version !== undefined && frozen.result_version !== null && resultVersion(verdict, release) !== frozen.result_version) {
      this.logRefusal('result_version_changed', frozen.card_key)
      throw new Conflict(topicChanged)
    }
    const releasedFromTopic = !fromIntake && Boolean(live && released?.[target.key])
    if (!belongsToTopic({
      packet: packetForTopic, readStatus: 'found', hold, skipped: Boolean(skip), ownerQuestion: rank.decision?.question ?? null,
      released: releasedFromTopic, entry,
    })) {
      this.logRefusal(this.topicMembershipDefect({
        hold,
        skip,
        ownerQuestion: rank.decision?.question ?? null,
        ownerChoice: packetForTopic.owner_choice,
        released: releasedFromTopic,
        packet: packetForTopic,
        entry,
      }), frozen.card_key)
      throw new Conflict(topicChanged)
    }
    return { target, raw, hold, entry, verdict, skip, release }
  }

  private async checkTopicApproval(scope: Scope, frozen: Selection['items'][number]) {
    const verified = await this.verifyTopicCard(scope, frozen, true)
    return verified.raw
  }

  private async checkApproval(scope: Scope, frozen: Selection['items'][number], purpose: Selection['purpose']) {
    if (purpose === 'topic') {
      await this.checkTopicApproval(scope, frozen)
      return
    }
    const expectedTargetId = frozen.target_id == null ? undefined : String(frozen.target_id)
    const read = await this.readTargetAndPacketOnce(scope, frozen.card_key, expectedTargetId, changed, purpose === 'batch')
    if (!read.ok) {
      throw read.unread ? new Refused(read.reason) : new Conflict(changed)
    }
    const { target, raw, hold } = read
    const live = scope.source.kind === 'live'
    const released = live ? releasedResults(this.root) : undefined
    const verdict = scope.store.latestVerdict(target.key, target.id, released)
    const intakeRecord = scope.store.intakeVerdictForPacket(raw)
    const isIntake = Boolean(intakeRecord && verdict && intakeRecord.logged_at === verdict.logged_at)
    const release = live ? readReleases(this.root).open[target.key] : undefined
    const rv = resultVersion(verdict, release)
    const snip = this.snipActive(scope, target.key, raw.review_cycle_id, rv)
    if (purpose === 'batch' && snip) {
      this.logRefusal('snip_requested', frozen.card_key)
      throw new Conflict(`${frozen.card_key}: A Snip was requested for this card.`)
    }
    const file = this.topicFile(scope)
    if (purpose === 'single' && !verdict && snip && file[frozen.card_key]) {
      await this.checkTopicApproval(scope, frozen)
      return
    }
    if (!cardReady(target.key, verdict, released, live, isIntake)) {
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
    const rank = rankCard({ packet, verdict, readStatus: 'found', hold: hold?.text, release, secondLook: intakeRecord?.second_look })
    if (rank.decision?.answerable === false) {
      this.logRefusal('question_incomplete', frozen.card_key)
      throw new Conflict(QUESTION_INCOMPLETE)
    }
    const skip = scope.store.skip(target.key, packet.review_cycle_id, packet.packet_version)
    if (isIntake && intakeRecord) {
      const rule = evaluateBulkRule({
        packet,
        readStatus: 'found',
        readComplete: isCardReadComplete(packet, hold),
        hold,
        verdict,
        secondLook: intakeRecord.second_look,
        skip: skip ?? null,
        snipState: snip ? 'preparing' : null,
        openPointDecision: release ? { text: rank.openText ?? '', destination: rank.destination ?? 'Done', approvalText: rank.approvalText ?? '' } : null,
      })
      if (purpose === 'batch' && rule.bucket !== 'bulk') {
        this.logRefusal(`bucket_${rule.bucket}`, frozen.card_key)
        throw new Conflict(changed)
      }
      if (purpose === 'single' && (rule.bucket === 'follow_up' || rule.bucket === 'in_work' || rule.bucket === 'preparing')) {
        this.logRefusal(`bucket_${rule.bucket}`, frozen.card_key)
        throw new Conflict(changed)
      }
      if (rule.bucket === 'bulk' || rule.bucket === 'individual') {
        const diff = rv !== frozen.result_version ? 'result_version_changed'
          : packet.card_key !== frozen.card_key ? 'card_key_changed'
          : packet.review_cycle_id !== frozen.review_cycle_id ? 'review_cycle_id_changed'
          : packet.contract_version !== frozen.contract_version ? 'contract_version_changed'
          : packet.packet_version !== frozen.packet_version ? 'packet_version_changed'
          : packet.build.revision !== frozen.build_revision ? 'build_revision_changed'
          : (verdict?.logged_at ?? null) !== frozen.verdict_at ? 'verdict_at_changed'
          : rule.destination !== frozen.destination ? 'destination_changed'
          : null
        if (diff) {
          this.logRefusal(diff, frozen.card_key)
          throw new Conflict(changed)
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

  private async execute(kind: Operation['kind'], input: { operation_id: string }, login: string, req: IncomingMessage) {
    const { test } = this.scopes.live
    const answer = operation(input.operation_id, kind, test ? testActor(test) : login)
    const entry: RecordEntry = { request: input, answer, login, writes: {} }
    if (kind === 'review') {
      const request = tinsnipsReviewRequestSchema.parse(input)
      const scope = this.scopes[request.scope]
      const authorize = async () => {
        await this.authorize(scope, req, login)
        await this.assertLiveCard(scope, String(request.card_key))
      }
      await authorize()
      const target = await resolveCardTarget(scope.source, String(request.card_key))
      if (!target) throw new TinsnipsNotFoundError('Card not in review.')
      const packet = await scope.source.readPacket(target)
      answer.approved_by = null
      answer.review = this.reviewAnswer(request.operation_id, target.key, request.kind, packet.packet_version)
      const waiting = scope.store.requests(target.key, packet.review_cycle_id).find(item => item.state !== 'answered') ?? null
      await this.reviews.run(scope, target, packet, answer.review, waiting, () => this.save(scope, entry), authorize)
      return tinsnipsReviewAnswerSchema.parse(answer.review)
    }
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
          if (row && (Boolean(row.snip_state) || this.snipActive(scope, ref.card_key, row.review_cycle_id, ref.result_version ?? row.result_version))) {
            this.logRefusal('snip_requested', ref.card_key)
            refused.push({ card_key: ref.card_key, card_title: row.card_title, reason: `${ref.card_key}: A Snip was requested for this card.` })
            continue
          }
          const rowIncomplete = !listed || !row || !row.topic || row.read_status !== 'found' || !row.packet_version
            || !row.review_cycle_id || !row.build_revision
          if (rowIncomplete) {
            try {
              const verified = await this.verifyTopicCard(scope, {
                card_key: ref.card_key,
                packet_version: ref.packet_version,
                result_version: ref.result_version,
                text_version: ref.text_version,
                comment_marks: ref.comment_marks,
              }, false)
              const destination = verified.entry.destination
              const rv = resultVersion(verified.verdict, verified.release)
              const currency = verified.verdict ? staleReason(verified.raw, verified.verdict) ? 'stale' : 'current' : null
              items.push({
                comment_marks: verified.entry.comment_marks ?? verified.raw.comment_marks,
                text_version: verified.entry.text_version ?? textVersion(verified.raw),
                result_version: rv,
                card_key: verified.raw.card_key,
                card_title: verified.raw.title,
                target_id: verified.target.id,
                verdict_at: verified.verdict?.logged_at ?? null,
                approval_text: null,
                open_text: null,
                question: row?.owner_question ?? null,
                review_cycle_id: verified.raw.review_cycle_id,
                packet_version: verified.raw.packet_version,
                contract_version: verified.raw.contract_version ?? null,
                build_revision: verified.raw.build.revision,
                verdict_currency: currency,
                destination,
                skip_path: verified.skip?.path ?? null,
                verb: destination === 'Done' ? 'Accept Final' : 'Accept Review',
                topic: verified.entry.topic,
                line: verified.entry.line,
              })
            } catch (err) {
              const reason = refusal(err)
              if (isUnreadReason(reason)) unreadKeys.add(ref.card_key)
              refused.push({ card_key: ref.card_key, card_title: row?.card_title ?? ref.card_key, reason })
            }
            continue
          }
          // One card that is gone or changed is named in the result. The others go on.
          const snapshotDiff = ref.packet_version !== row.packet_version ? 'snapshot_packet_version_changed'
            : (ref.text_version !== undefined && ref.text_version !== listed.text_version) ? 'snapshot_text_version_changed'
            : (ref.result_version !== undefined && ref.result_version !== row.result_version) ? 'snapshot_result_version_changed'
            : (ref.comment_marks && !sameComments(listed.comment_marks, ref.comment_marks)) ? 'snapshot_comment_marks_changed'
            : null
          if (snapshotDiff) {
            this.logRefusal(snapshotDiff, ref.card_key)
            refused.push({ card_key: ref.card_key, card_title: row.card_title, reason: topicChanged })
            continue
          }
          const destination = listed.destination
          items.push({ comment_marks: listed.comment_marks ?? row.comment_marks, text_version: listed.text_version ?? row.text_version, result_version: row.result_version, card_key: row.card_key, card_title: row.card_title, target_id: row.target_id, verdict_at: row.verdict_at ?? null,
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
            refused.push({ card_key: ref.card_key, card_title: row?.card_title ?? ref.card_key, reason })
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
            || this.snipActive(scope, ref.card_key, row.review_cycle_id, ref.result_version ?? row.result_version))) {
            this.logRefusal('snip_requested', ref.card_key)
            rejectBatchItem(`${ref.card_key}: A Snip was requested for this card.`)
            continue
          }
          if (!row || row.read_status !== 'found' || !row.packet_version || typeof row.review_cycle_id !== 'string'
            || typeof row.build_revision !== 'string' || !row.build_revision) {
            const fresh = await this.readTargetAndPacketOnce(scope, ref.card_key, undefined, changed, request.purpose === 'batch')
            if (!fresh.ok) {
              if (request.purpose === 'batch') {
                rejectBatchItem(`${ref.card_key}: ${fresh.unread ? fresh.reason : changed}`, fresh.unread)
                continue
              }
              throw fresh.unread ? new Refused(fresh.reason) : new Conflict(changed)
            }
            const { target, raw, hold } = fresh
            const live = scope.source.kind === 'live'
            const released = live ? releasedResults(this.root) : undefined
            const verdict = scope.store.latestVerdict(target.key, target.id, released)
            const intakeRecord = scope.store.intakeVerdictForPacket(raw)
            const release = live ? readReleases(this.root).open[target.key] : undefined
            const rv = resultVersion(verdict, release)
            const packet = reviewedPacket(raw, verdict, scope.store.requests(target.key, raw.review_cycle_id), intakeRecord?.second_look)
            const rank = rankCard({ packet, verdict, readStatus: 'found', hold: hold?.text, release, secondLook: intakeRecord?.second_look })
            const freshDest = approvalDestination(rank.destination)
            const skip = scope.store.skip(target.key, packet.review_cycle_id, packet.packet_version)
            const currency = verdict ? (staleReason(raw, verdict) ? 'stale' : 'current') : null
            const tv = textVersion(raw)
            const cm = raw.comment_marks ?? []
            const diff = !freshDest ? 'destination_missing'
              : (ref.result_version !== undefined && ref.result_version !== rv) ? 'result_version_changed'
              : (ref.text_version !== undefined && ref.text_version !== tv) ? 'text_version_changed'
              : (ref.comment_marks && !sameComments(cm, ref.comment_marks)) ? 'comment_marks_changed'
              : (verdict?.logged_at ?? null) !== ref.verdict_at ? 'verdict_at_changed'
              : (rank.decision?.question ?? null) !== ref.question ? 'question_changed'
              : raw.packet_version !== ref.packet_version ? 'packet_version_changed'
              : (hold && (request.purpose === 'batch' || hold.kind !== 'decision')) ? 'hold_active'
              : (!rank.eligible && (request.purpose === 'batch' || rank.bucket !== 'needs_input')) ? 'not_eligible'
              : null
            if (diff) {
              this.logRefusal(diff, ref.card_key)
              if (request.purpose === 'batch') {
                rejectBatchItem(`${ref.card_key}: ${changed}`)
                continue
              }
              throw new Conflict(changed)
            }
            const candidate = {
              comment_marks: cm,
              text_version: tv,
              result_version: rv,
              card_key: raw.card_key,
              card_title: raw.title,
              target_id: target.id,
              verdict_at: verdict?.logged_at ?? null,
              approval_text: rank.approvalText,
              open_text: rank.openText ?? null,
              question: rank.decision?.question ?? null,
              review_cycle_id: raw.review_cycle_id,
              packet_version: raw.packet_version,
              contract_version: raw.contract_version ?? null,
              build_revision: raw.build.revision,
              verdict_currency: currency,
              destination: freshDest!,
              skip_path: skip?.path ?? null,
              verb: (freshDest === 'Done' ? 'Accept Final' : 'Accept Review') as 'Accept Final' | 'Accept Review',
            }
            try {
              await this.assertLiveCard(scope, candidate.card_key)
              await this.checkApproval(scope, candidate, request.purpose)
            } catch (err) {
              if (err instanceof Conflict && err.message === QUESTION_INCOMPLETE) throw err
              const reason = refusal(err)
              if (request.purpose === 'batch') {
                rejectBatchItem(`${ref.card_key}: ${reason}`, isUnreadReason(reason))
                continue
              }
              throw err
            }
            items.push(candidate)
            continue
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
          const candidate = { comment_marks: row.comment_marks, text_version: row.text_version, result_version: row.result_version, card_key: row.card_key, card_title: row.card_title, target_id: row.target_id, verdict_at: row.verdict_at,
            approval_text: row.approval_text, open_text: row.open_text ?? null, question: row.owner_question ?? null, review_cycle_id: row.review_cycle_id, packet_version: row.packet_version,
            contract_version: row.contract_version === null || typeof row.contract_version === 'string' ? row.contract_version : null,
            build_revision: row.build_revision, verdict_currency: row.verdict_currency, destination: destination!, skip_path: row.skip_path,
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
        ...(refused.length ? { refused } : {}),
        purpose: request.purpose, filter: request.filter, items, destinations: items.map(({ card_key, verb, destination }) => ({ card_key, verb, destination })),
      })
      if (request.purpose === 'single') for (const frozen of selection.items) await this.checkApproval(scope, frozen, request.purpose)
      answer.selection_id = selection.selection_id
      scope.store.saveSelection(selection.selection_id, selection)
      this.save(scope, entry)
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
        item.result = 'skipped'
        item.reason = refusal(error)
      }
      this.save(scope, entry, [frozen.card_key])
    }
    return tinsnipsOperationAnswerSchema.parse(answer)
  }

  private reviewAnswer(operation_id: string, card_key: string, kind: 'start' | 'refresh', packet_version: string) {
    return tinsnipsReviewAnswerSchema.parse({ operation_id, packet_version, review_run: {
      card_key, kind, packet_version, state: 'running', started_at: now(), finished_at: null, message: 'Inspector is checking this card.',
    } })
  }

  private async skip(scope: Scope, request: TinsnipsSkipRequest, entry: RecordEntry, req: IncomingMessage) {
    const { answer } = entry
    const target = await resolveCardTarget(scope.source, request.card_key)
    if (!target) throw new Conflict(changed)
    const live = scope.source.kind === 'live'
    const entryNow = this.topicFile(scope)[request.card_key]
    const topicEntry = live && releasedResults(this.root)[request.card_key] ? undefined : entryNow
    if (request.path === 'more_evidence' && topicEntry) throw new Conflict('This card is on a finished list.')
    const check = async () => {
      // A finished card has no Inspector result. The rules of its acceptance also apply when it is sent back.
      const fromTopic = request.path === 'request_changes' && topicEntry
      const packet = fromTopic ? await this.checkTopicApproval(scope, { ...request, ...topicEntry, target_id: target.id,
        text_version: request.text_version, comment_marks: request.comment_marks } as unknown as Selection['items'][number])
        : await scope.source.readPacket(target).catch(() => { throw new Refused(notChecked) })
      if (packet.packet_version !== request.packet_version || packet.review_cycle_id !== request.review_cycle_id
        || packet.card_key !== request.card_key || (request.text_version !== undefined && textVersion(packet) !== request.text_version)) throw new Conflict(changed)
      if (request.path !== 'later' && !fromTopic) {
        if (packet.read_failed) throw new Conflict(unread)
        if (!sameComments(packet.comment_marks, request.comment_marks)) throw new Conflict(changed)
        const allowFallbackChange = request.path === 'request_changes'
          && Boolean(scope.store.latestFallbackClip(target.key, packet.review_cycle_id))
        if (!allowFallbackChange) {
          const release = live ? readReleases(this.root) : undefined
          const verdict = scope.store.latestVerdict(target.key, target.id, release?.results)
          const isIntake = Boolean(verdict && scope.store.isIntakeVerdict(target.key, verdict.logged_at))
          if (!verdict || !cardReady(target.key, verdict, release?.results, live, isIntake)
            || clipResult(packet, verdict) === 'stale' || verdict.logged_at !== request.verdict_at
            || resultVersion(verdict, release?.open[target.key]) !== request.result_version
            || request.text_version === undefined) throw new Conflict(changed)
        }
      }
      await this.authorize(scope, req, entry.login)
      await this.assertLiveCard(scope, request.card_key)
      return packet
    }
    const packet = await check()
    const laterReceipt = `${target.key} stays in Ready for Review. Show it again to put it back on your list.`
    const item: Item = { card_key: target.key, card_title: packet.card_title, result: request.path === 'more_evidence' ? 'uncertain' : 'skipped',
      reason: request.reason ?? request.path, receipt: request.path === 'later' ? laterReceipt : request.operation_id, destination: null, read_back_at: now() }
    answer.items = [item]
    answer.skip = { ...item, path: request.path, evidence_request: request.path !== 'more_evidence' ? null : {
      request_id: request.operation_id, card_key: target.key, review_cycle_id: packet.review_cycle_id,
      text: request.request_text!,
      requested_at: now(), state: 'open', result: null,
    } }
    if (request.path === 'request_changes') {
      item.destination = 'Queued'
      await this.move(scope, entry, item, { card_id: target.id, operation_id: randomUUID(),
        verb: 'Reject Review', to: 'Queued', reason: request.reason!,
        evidence: reviewPageNote(writeAs(scope.test, entry.login).actor, packet.packet_version, 'Reject Review', [request.reason!]) }, async () => { await check() }, req)
    }
    if (item.result !== 'failed') scope.store.saveSkip(target.key, request)
    if (answer.skip.evidence_request) {
      answer.review = this.reviewAnswer(request.operation_id, target.key, 'refresh', packet.packet_version)
      await this.reviews.run(scope, target, packet, answer.review, answer.skip.evidence_request, () => this.save(scope, entry), async () => { await check() }, true)
      item.result = 'skipped'
      item.reason = answer.skip.evidence_request.result?.blocker ?? answer.review.review_run.message
      item.receipt = answer.skip.evidence_request.state === 'blocked'
        ? 'Evidence check blocked. ' + item.reason : 'Evidence check finished. ' + item.reason
      answer.skip = { ...answer.skip, ...item, path: request.path, evidence_request: answer.skip.evidence_request }
    }
    if (request.path === 'request_changes' && item.result === 'skipped') {
      item.receipt = `${target.key} moved to Queued in Jira with your reason. If this was a mistake, move it back to Ready for Review in Jira.`
      answer.skip = { ...answer.skip!, ...item, path: request.path, evidence_request: null }
    }
    this.save(scope, entry)
    return tinsnipsOperationAnswerSchema.parse(answer)
  }

  private async move(scope: Scope, entry: RecordEntry, item: Item, write: JiraTransition, check: () => Promise<void>, req: IncomingMessage) {
    if (!scope.target) throw new Refused('No transition target is configured.')
    entry.writes[item.card_key] = write
    item.receipt = write.operation_id
    const returned = item.reason === reasonMissing
    item.result = 'uncertain'
    if (!returned) item.reason = 'Waiting for confirmation from the review workflow.'
    entry.answer.live_write = scope.source.kind === 'live'
    this.save(scope, entry, [])
    let stale: string | null = null
    const beforeAudit = async (current: { key: string; name: string; status: string }) => {
      if (current.key !== item.card_key || current.status !== item.destination || (scope.test && !current.name.startsWith('TEST CARD'))
        || entry.answer.approved_by !== (scope.test ? testActor(scope.test) : entry.login)) throw new Refused(changed)
      await this.authorize(scope, req, entry.login)
      await this.assertLiveCard(scope, item.card_key)
    }
    const test = scope.test && loadTinsnipsConfigSync(this.root).testIdentity
    const { actor, options } = writeAs(scope.test && { name: scope.test.name, cards: test?.cards ?? [] }, entry.login)
    try {
      const result = returned ? { outcome: 'saved', message: reasonMissing } : await this.inTurn(scope, async () => scope.target!.transition(write, actor, async current => {
        try {
          if (current.key !== item.card_key || current.status !== 'Ready for Review') {
            this.logRefusal('jira_status_changed', item.card_key)
            throw new Conflict(changed)
          }
          await check()
        } catch (error) { stale = refusal(error); throw error }
      }, false, undefined, undefined, { ...options, beforeAudit }))
      if (result.outcome === 'saved') {
        item.read_back_at = now()
        // The move can succeed while its comment is lost. The worker then has no reason to act on.
        if (write.verb === 'Reject Review' && 'message' in result && result.message) {
          item.reason = reasonMissing
          if ('code' in result && result.code === 'confirmed') return
          if ((await this.inTurn(scope, () => scope.target!.repairTransitionAudit(write, actor, beforeAudit))).outcome !== 'saved') return
        }
        item.result = write.verb === 'Reject Review' ? 'skipped' : 'accepted'
        item.reason = typeof item.approval_text === 'string' ? item.approval_text : write.reason ?? null
        item.receipt = write.verb === 'Reject Review'
          ? `${item.card_key} moved to Queued in Jira with your reason. If this was a mistake, move it back to Ready for Review in Jira.`
          : `${item.card_key} moved to ${item.destination ?? 'the next status'} in Jira. If this was a mistake, move it back to Ready for Review in Jira.`
      } else if (result.outcome === 'not-saved') {
        // A skipped approval leaves the card alone. A refused return is a failure: the owner asked for it.
        item.result = stale && write.verb !== 'Reject Review' ? 'skipped' : 'failed'
        item.reason = stale ?? (scope.test && 'message' in result && result.message || 'The review workflow refused this change.')
      }
    } catch { /* Keep the durable uncertain receipt for read-back. */ }
  }
}
