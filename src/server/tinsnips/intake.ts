import { Corpus } from './corpus'
import { captureJob, sources, step } from './capture'
import type { ReviewPacket, ReviewerVerdictRef } from '../../shared/reviewPacket'
import type { InspectorCardTarget } from '../inspector/reader'
import type { ClipJobRunOptions } from '../inspector/producer'
import type { PullReadbackResult } from '../inspector/reviewer/opener'
import { isQuotaRefusalText, MAX_CONTRACT_CHARS, QuotaRefusalError, type ReviewerRunnerOptions, type TokenUsage } from '../inspector/reviewer/runner'
import { extractRecordedOwnerDecisions, extractRelayedOwnerAnswers } from '../inspector/reviewer/history'
import { trimCommentsForPrompt, trimPacketForPrompt } from '../inspector/reviewer/promptTrim'
import type { OpenedImageAttachment, OpenedTextAttachment, RawWorkComment } from '../inspector/reviewer/types'
import { loadTinsnipsConfigSync } from './config'
import { runClipJobForCard, type ClipPlannerInvoker, type ClipVerifierInvoker } from './chapters/clipJob'
import { ChapterService } from './chapters/service'
import type { Speak } from './chapters/voice'
import { inspect, type InspectOptions } from './review'
import { openSecondLookProof, runSecondLook, type RunSecondLookOptions, type SecondLookInvoker, type SecondLookResult } from './secondLook'
import { evaluateBulkRule, NO_CRITERIA_FOLLOW_UP } from './bulkRule'
import { isOwnCriterion } from './inspectorPlan'
import { cardHold, hiddenTestCard, isCardReadComplete, resultVersion, reviewedPacket, withSourceRead } from './queue'
import type { CardListResult, CardSource } from './source'
import { commentsMarksHash, intakeVersionKey, isCurrentIntakeVersion, type ClipJobRecord, type IntakeJobRecord, type TinsnipsStore } from './store'
import { textVersion } from './savedInput'
import { getConfigRoot } from '../configRoot'
import { log } from '../logger'

export const DEFAULT_INTAKE_RETRY_DELAYS_MS = [10_000, 30_000, 90_000] as const
export const DEFAULT_INTAKE_QUOTA_DELAYS_MS = [300_000, 1_800_000, 7_200_000] as const
export const PICTURE_SIZE_EQUIV_CHARS = 2_000
export const TOO_LONG_FOLLOW_UP_REASON = 'too long for the automatic check'

/** Measures the first check's handed-over review material in characters (with each picture counting as 2,000). */
export function measureFirstCheckReviewMaterialChars(input: {
  packet: ReviewPacket
  cardDescription?: string | null
  contractText?: string | null
  recentComments?: RawWorkComment[]
  cardUrl?: string | null
  cardOwner?: string | null
  textFiles?: OpenedTextAttachment[]
  images?: OpenedImageAttachment[]
  shortReading?: boolean
}): number {
  const descriptionChars = input.cardDescription ? input.cardDescription.length : 0
  const contractTrimmed = input.contractText?.trim() || null
  const contractChars = contractTrimmed ? Math.min(contractTrimmed.length, MAX_CONTRACT_CHARS) : 0
  const packetChars = JSON.stringify(trimPacketForPrompt(input.packet)).length
  const comments = input.recentComments ?? []
  const recordedOwnerDecisions = extractRecordedOwnerDecisions(comments, input.cardUrl)
  const relayedOwnerAnswers = extractRelayedOwnerAnswers(comments, {
    ownerName: input.cardOwner,
    cardKey: input.packet.card_key,
  })
  const keepCommentIds = new Set<string>([
    ...recordedOwnerDecisions.map(d => d.comment_id),
    ...relayedOwnerAnswers.map(r => r.comment_id),
  ])
  const trimmedComments = trimCommentsForPrompt(comments, {
    packet: input.packet,
    keepCommentIds,
    shortReading: input.shortReading,
    cardOwner: input.cardOwner,
    cardUrl: input.cardUrl,
  })
  const commentChars = trimmedComments.length ? JSON.stringify(trimmedComments).length : 0
  const attachedTextChars = (input.textFiles ?? []).reduce((sum, tf) => sum + tf.content.length, 0)
  const pictureChars = (input.images ?? []).length * PICTURE_SIZE_EQUIV_CHARS
  return descriptionChars + contractChars + packetChars + commentChars + attachedTextChars + pictureChars
}

export interface IntakeWorkerOptions {
  corpus?: Corpus
  root?: string
  reviewsEnabled?: boolean
  modelCommand?: string
  invokeInspector?: ReviewerRunnerOptions['invokeModel']
  invokePlanner?: ReviewerRunnerOptions['invokePlanner']
  invokeClipPlanner?: ClipPlannerInvoker
  invokeClipVerifier?: ClipVerifierInvoker
  invokeSecondLook?: SecondLookInvoker
  runInspector?: (source: CardSource, target: InspectorCardTarget, packet: ReviewPacket, options?: InspectOptions) => Promise<ReviewerVerdictRef>
  chapters?: ChapterService
  speak?: Speak
  clipJobs?: ClipJobRunOptions
  reviewsPerHour?: number
  snipsPerDay?: number
  retryDelaysMs?: readonly number[]
  quotaDelaysMs?: readonly number[]
  now?: () => number
  onResult?: (cardKey: string) => void
}

type IntakeVerdictShape = ReviewerVerdictRef & {
  tokens?: TokenUsage
  topic?: string
  line?: string
  card_kind?: 'visual' | 'hard' | 'simple'
}

function hasRequiredModelFields(verdict: IntakeVerdictShape): boolean {
  const topicOk = typeof verdict.topic === 'string' && verdict.topic.trim().length > 0
  const lineText = typeof verdict.line === 'string' ? verdict.line.trim() : ''
  const lineWords = lineText ? lineText.split(/\s+/).filter(Boolean).length : 0
  const lineOk = lineWords > 0 && lineWords <= 20
  const kindOk = verdict.card_kind === 'visual' || verdict.card_kind === 'hard' || verdict.card_kind === 'simple'
  return topicOk && lineOk && kindOk
}

export class IntakeWorker {
  private latestTargets = new Map<string, CardListResult['targets'][number]>()
  private cachedPackets = new Map<string, ReviewPacket>()
  private initialReadFailures = new Map<string, { lastEdited: string | null; attempts: number; nextRetryAt: number }>()
  private running = false
  private stopped = false
  private loopPromise: Promise<void> | null = null
  private wakePending = false
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private idleWaiters: Array<() => void> = []
  private readonly retryDelaysMs: readonly number[]
  private readonly quotaDelaysMs: readonly number[]
  private readonly nowMs: () => number
  private lastJobKind: 'review' | 'clip' | null = null
  private hasObservedBoard = false
  private hasCompleteBoardObservation = false
  private readonly corpus: Corpus
  private readonly chapters: ChapterService

  constructor(
    private readonly source: CardSource,
    private readonly store: TinsnipsStore,
    private readonly options: IntakeWorkerOptions = {},
  ) {
    this.retryDelaysMs = options.retryDelaysMs ?? DEFAULT_INTAKE_RETRY_DELAYS_MS
    this.quotaDelaysMs = options.quotaDelaysMs ?? DEFAULT_INTAKE_QUOTA_DELAYS_MS
    this.nowMs = options.now ?? (() => Date.now())
    const nowIso = new Date(this.nowMs()).toISOString()
    this.store.resetRunningIntakeJobs(nowIso)
    this.store.resetRunningClipJobs(nowIso)
    const root = options.root ?? getConfigRoot()
    this.corpus = options.corpus ?? new Corpus(root)
    this.chapters = options.chapters ?? new ChapterService({ dir: `${root}/tinsnips/chapters`, speak: options.speak, clipJobs: options.clipJobs })
  }

  private scopeTargets(targets: CardListResult['targets']): CardListResult['targets'] {
    const cfg = loadTinsnipsConfigSync(this.options.root ?? getConfigRoot())
    if (cfg.testIdentity?.cards) {
      const allowed = new Set(cfg.testIdentity.cards)
      return targets.filter(target => allowed.has(target.key))
    }
    return targets.filter(target => !hiddenTestCard(target.title, target.key, cfg.liveActionCards))
  }

  /** Accepts targets already listed by the queue reader without polling the board again. */
  observeListed(targets: CardListResult['targets'], packets?: Map<string, ReviewPacket>, complete = true) {
    if (this.stopped) return
    this.hasObservedBoard = true
    const scoped = this.scopeTargets(targets)
    if (complete) {
      this.hasCompleteBoardObservation = true
      const next = new Map<string, CardListResult['targets'][number]>()
      for (const target of scoped) next.set(target.key, target)
      this.latestTargets = next
      for (const key of this.initialReadFailures.keys()) {
        if (!next.has(key)) this.initialReadFailures.delete(key)
      }
    } else {
      this.hasCompleteBoardObservation = false
      for (const target of scoped) this.latestTargets.set(target.key, target)
    }
    for (const target of scoped) {
      const fail = this.initialReadFailures.get(target.key)
      if (fail && fail.lastEdited !== (target.lastEdited ?? null)) {
        this.initialReadFailures.delete(target.key)
      }
      const pkt = packets?.get(target.key)
      if (pkt) this.cachedPackets.set(target.key, pkt)
    }
    this.wake()
  }

  stop() {
    this.stopped = true
    if (this.retryTimer) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
    this.notifyIdleIfDone()
  }

  wake() {
    if (this.stopped) return
    if (this.retryTimer) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
    this.wakePending = true
    if (!this.loopPromise) {
      this.loopPromise = this.drain().finally(() => {
        this.loopPromise = null
        this.notifyIdleIfDone()
        if (this.wakePending && !this.stopped) {
          this.wake()
        }
      })
    }
  }

  async waitForIdle(): Promise<void> {
    if (!this.loopPromise && !this.running && !this.wakePending) return
    await new Promise<void>(resolve => {
      this.idleWaiters.push(resolve)
    })
  }

  private notifyIdleIfDone() {
    if (this.loopPromise || this.running || this.wakePending) return
    for (const resolve of this.idleWaiters.splice(0)) resolve()
  }

  private scheduleRetryCheck() {
    if (this.stopped || this.retryTimer) return
    const nowMs = this.nowMs()
    const quotaUntil = this.store.getQuotaPausedUntil()
    const quotaMs = quotaUntil ? Date.parse(quotaUntil) : NaN
    const globalPauseMs = Number.isFinite(quotaMs) && quotaMs > nowMs ? quotaMs : null

    const candidates: number[] = []
    if (this.options.reviewsEnabled !== false) {
      let earliestReviewReady: number | null = null
      for (const job of this.store.allIntakeJobs()) {
        if (job.state === 'queued') {
          earliestReviewReady = earliestReviewReady === null ? nowMs : Math.min(earliestReviewReady, nowMs)
        } else if (job.state === 'retry_wait' && job.next_retry_at) {
          const ms = Date.parse(job.next_retry_at)
          if (Number.isFinite(ms)) {
            earliestReviewReady = earliestReviewReady === null ? ms : Math.min(earliestReviewReady, ms)
          }
        }
      }
      if (earliestReviewReady !== null) {
        const hourlyRetry = this.store.nextHourlySlotAt(this.reviewsPerHourLimit(), new Date(nowMs).toISOString())
        const hourlyMs = hourlyRetry ? Date.parse(hourlyRetry) : NaN
        const gateMs = Math.max(
          earliestReviewReady,
          Number.isFinite(hourlyMs) ? hourlyMs : nowMs,
          globalPauseMs ?? nowMs,
        )
        if (gateMs > nowMs || earliestReviewReady > nowMs) {
          candidates.push(Math.max(gateMs, nowMs + 10))
        }
      }
    }

    const clipRetry = this.store.pendingClipRetryAt()
    const clipRetryMs = clipRetry ? Date.parse(clipRetry) : NaN
    if (Number.isFinite(clipRetryMs)) {
      const clipGate = Math.max(clipRetryMs, globalPauseMs ?? nowMs)
      candidates.push(Math.max(clipGate, nowMs + 10))
    }
    const d = new Date(nowMs)
    const nextUtcDayMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)
    if (this.store.hasWaitingQuotaClips()) {
      candidates.push(Math.max(nextUtcDayMs, globalPauseMs ?? nowMs, nowMs + 10))
    }
    if (this.options.reviewsEnabled !== false && this.store.hasNextDayFollowUps()) {
      candidates.push(Math.max(nextUtcDayMs, globalPauseMs ?? nowMs, nowMs + 10))
    }
    for (const fail of this.initialReadFailures.values()) {
      candidates.push(Math.max(fail.nextRetryAt, nowMs + 10))
    }
    if (candidates.length === 0) return
    const earliest = Math.min(...candidates)
    const delayMs = Math.max(10, earliest - nowMs)
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      this.wake()
    }, delayMs)
    this.retryTimer.unref?.()
  }

  /** Synchronize observed targets into version-keyed SQLite jobs without re-reading unchanged cards. */
  async syncObservedTargets(): Promise<number> {
    let enqueued = 0
    const nowIso = new Date(this.nowMs()).toISOString()
    const pendingRemarks = this.store.pendingRemarkVersions()
    const hadBaseline = this.store.seenCardCount() > 0
    for (const [cardKey, target] of [...this.latestTargets.entries()]) {
      if (this.stopped) break
      const cached = this.cachedPackets.get(cardKey)
      this.cachedPackets.delete(cardKey)
      const seen = this.store.getIntakeSeen(cardKey)
      const seenJob = seen?.version_key ? this.store.intakeJob(seen.version_key) : null
      const seenTracked = Boolean(
        seen?.version_key && isCurrentIntakeVersion(seen.version_key)
        && ((seenJob && seenJob.state !== 'superseded') || this.store.intakeVerdict(seen.version_key)),
      )
      if (!cached && seen && seenTracked && target.lastEdited && seen.last_edited === target.lastEdited
        && !pendingRemarks.has(seen.version_key)) {
        continue
      }
      const pendingFail = this.initialReadFailures.get(cardKey)
      if (!cached && pendingFail && pendingFail.lastEdited === (target.lastEdited ?? null) && this.nowMs() < pendingFail.nextRetryAt) {
        continue
      }
      const freshPacket = cached
        ?? await withSourceRead(cardKey, () => this.source.readPacket(target), false).catch(() => null)
      if (!freshPacket) {
        const attempts = (pendingFail && pendingFail.lastEdited === (target.lastEdited ?? null) ? pendingFail.attempts : 0) + 1
        const delayIdx = Math.min(attempts - 1, Math.max(0, this.retryDelaysMs.length - 1))
        const delayMs = this.retryDelaysMs[delayIdx] ?? 10_000
        this.initialReadFailures.set(cardKey, {
          lastEdited: target.lastEdited ?? null,
          attempts,
          nextRetryAt: this.nowMs() + delayMs,
        })
        continue
      }
      this.initialReadFailures.delete(cardKey)
      const versionKey = intakeVersionKey(freshPacket)
      const sameVersionAsSeen = seen?.version_key === versionKey
      const versionJob = this.store.intakeJob(versionKey)
      const versionTracked = Boolean(
        (versionJob && versionJob.state !== 'superseded')
        || this.store.intakeVerdict(versionKey),
      )
      this.store.saveIntakeSeen({
        cardKey,
        lastEdited: target.lastEdited ?? null,
        versionKey,
        nowIso,
      })
      if ((sameVersionAsSeen || !seen) && versionTracked) {
        if (pendingRemarks.has(versionKey)) {
          const record = this.store.intakeVerdict(versionKey)
          if (record?.second_look) {
            const rule = await this.classifyReview(target, freshPacket, record.verdict, record.second_look,
              this.store.hasSnipInCycle(cardKey, freshPacket.review_cycle_id))
            this.store.reconcileRemark(record, rule)
          }
        }
        continue
      }
      if (this.store.hasOwnActionOnPacket(freshPacket.card_key, freshPacket.review_cycle_id, freshPacket.packet_version)) {
        continue
      }
      const prior = seen ? this.store.intakeVerdict(seen.version_key) : this.store.latestIntakeVerdictForCard(cardKey)
      const earlierResult = prior && !isCurrentIntakeVersion(prior.version_key)
      const priority = earlierResult || seen ? 2 : hadBaseline ? 1 : undefined
      const { inserted } = this.store.enqueueIntakeJob({
        version_key: versionKey,
        card_key: freshPacket.card_key,
        review_cycle_id: freshPacket.review_cycle_id,
        packet_version: freshPacket.packet_version,
        text_version: textVersion(freshPacket),
        comments_hash: commentsMarksHash(freshPacket),
        last_edited: target.lastEdited ?? null,
        priority,
        recheck: Boolean(earlierResult || (seen && !sameVersionAsSeen)),
        nowIso,
      })
      if (inserted) enqueued++
    }
    return enqueued
  }

  /** Reconciles still-preparing Make Snip requests that already have a completed showable intake verdict without a clip job. */
  recoverPreparingSnips(nowIso = new Date(this.nowMs()).toISOString()): number {
    if (this.options.reviewsEnabled === false || this.store.manualSnips) return 0
    let recovered = 0
    for (const prep of this.store.listPreparingSnips()) {
      if (this.store.hasActiveIntakeJob(prep.card_key)) continue
      const seen = this.store.getIntakeSeen(prep.card_key)
      if (!seen?.version_key || !this.latestTargets.has(prep.card_key)) continue
      const intakeV = this.store.intakeVerdict(seen.version_key)
      if (!intakeV) continue
      if (intakeV.review_cycle_id !== prep.review_cycle_id) {
        this.store.closeSnipRequest(prep.card_key, prep.review_cycle_id)
        continue
      }
      const latestJob = this.store.latestIntakeJob(prep.card_key)
      if (
        latestJob?.state === 'follow_up'
        || this.store.hasOpenFollowUpForVersion(prep.card_key, intakeV.version_key)
        || !intakeV.second_look
      ) {
        this.store.dropPendingClipJobsInCycle(prep.card_key, prep.review_cycle_id)
        continue
      }
      const targetRv = resultVersion(intakeV.verdict)
      const existingKey = this.store.clipJobKey(prep.card_key, prep.review_cycle_id, intakeV.packet_version, targetRv)
      const existingJob = this.store.clipJob(existingKey)
      const moved = this.store.carryForwardPreparingSnip({
        card_key: prep.card_key,
        review_cycle_id: prep.review_cycle_id,
        new_result_version: targetRv,
        packet_version: intakeV.packet_version,
      })
      if (!moved) continue
      if (existingJob?.state === 'completed') {
        this.store.markSnipReady(prep.card_key, prep.review_cycle_id, targetRv, 'ready')
        recovered++
        continue
      }
      if (existingJob?.state === 'written_fallback') {
        this.store.markSnipFallback(prep.card_key, prep.review_cycle_id, targetRv, existingJob.fallback_line ?? 'A clip could not be made for this change.')
        recovered++
        continue
      }
      if (prep.result_version !== targetRv || !existingJob) {
        this.store.enqueueClipJob({
          card_key: prep.card_key,
          review_cycle_id: prep.review_cycle_id,
          packet_version: intakeV.packet_version,
          result_version: targetRv,
          priority: 1,
          nowIso,
        })
        recovered++
      }
    }
    return recovered
  }

  private reviewsPerHourLimit(): number {
    if (typeof this.options.reviewsPerHour === 'number') return this.options.reviewsPerHour
    return loadTinsnipsConfigSync(this.options.root ?? getConfigRoot()).reviewsPerHour
  }

  private existingTopicNames(): string[] {
    return [...new Set(this.store.completedIntakeTopics())]
  }

  private snipsPerDayLimit(): number {
    if (typeof this.options.snipsPerDay === 'number') return this.options.snipsPerDay
    return loadTinsnipsConfigSync(this.options.root ?? getConfigRoot()).snipsPerDay
  }

  private async drain() {
    this.running = true
    const reviewsEnabled = this.options.reviewsEnabled !== false
    try {
      while (!this.stopped) {
        const recover = this.wakePending
        this.wakePending = false
        const nowIso = new Date(this.nowMs()).toISOString()
        const dayKey = nowIso.slice(0, 10)
        if (reviewsEnabled) {
          await this.syncObservedTargets()
          if (recover) this.recoverPreparingSnips(nowIso)
          this.store.requeueFollowUpsOnNewDay(dayKey, nowIso)
        }
        const nextClip = this.store.nextRunnableClipJob(dayKey, this.snipsPerDayLimit(), nowIso)
        let nextReview = null as IntakeJobRecord | null
        const hourlyLimit = this.reviewsPerHourLimit()
        if (reviewsEnabled && (!nextClip || this.lastJobKind !== 'review')) {
          nextReview = this.store.claimNextIntakeJob(nowIso, hourlyLimit)
        }
        if (nextReview && (!nextClip || this.lastJobKind !== 'review')) {
          this.lastJobKind = 'review'
          await captureJob(this.corpus, nextReview, () => this.processJob(nextReview))
          continue
        }
        if (nextClip) {
          this.lastJobKind = 'clip'
          this.store.markClipJobRunning(nextClip.job_key, nowIso)
          await captureJob(this.corpus, nextClip, () => this.processClipJob(nextClip))
          continue
        }
        const fallbackReview = reviewsEnabled ? (nextReview ?? this.store.claimNextIntakeJob(nowIso, hourlyLimit)) : null
        if (!fallbackReview) break
        this.lastJobKind = 'review'
        await captureJob(this.corpus, fallbackReview, () => this.processJob(fallbackReview))
      }
      this.scheduleRetryCheck()
    } finally {
      this.running = false
    }
  }

  private async processClipJob(job: ClipJobRecord): Promise<void> {
    const nowIso = () => new Date(this.nowMs()).toISOString()
    const retryAtIso = (attempt: number) => {
      const idx = Math.min(Math.max(0, attempt - 1), this.retryDelaysMs.length - 1)
      return new Date(this.nowMs() + this.retryDelaysMs[idx]!).toISOString()
    }
    let target = this.latestTargets.get(job.card_key) ?? null
    if (!target && this.source.resolveCard) {
      try {
        target = await this.source.resolveCard(job.card_key)
      } catch {
        const latest = this.store.clipJob(job.job_key)
        const attempt = latest?.attempts ?? job.attempts
        this.store.requeueClipJob(job.job_key, 'Card read failed before clip creation', nowIso(), retryAtIso(attempt))
        return
      }
    }
    if (!target) {
      if (this.hasObservedBoard && !this.hasCompleteBoardObservation && !this.source.resolveCard) {
        const latest = this.store.clipJob(job.job_key)
        const attempt = latest?.attempts ?? job.attempts
        this.store.requeueClipJob(job.job_key, 'Waiting for complete board listing', nowIso(), retryAtIso(attempt))
        return
      }
      if (this.source.resolveCard || (this.hasObservedBoard && this.hasCompleteBoardObservation)) {
        this.store.dropClipJob(job.job_key)
        this.store.closeSnipRequest(job.card_key, job.review_cycle_id)
        this.options.onResult?.(job.card_key)
      }
      return
    }
    const currentResult = (packet: ReviewPacket) => {
      const record = this.store.intakeVerdictForPacket(packet)
      return record?.second_look && !packet.read_failed && !this.store.hasOpenFollowUpForVersion(packet.card_key, record.version_key)
        ? record : null
    }
    const requeueForSameRoundChange = (freshPacket: ReviewPacket) => {
      if (this.options.reviewsEnabled !== false && this.latestTargets.has(freshPacket.card_key)) {
        this.cachedPackets.set(freshPacket.card_key, freshPacket)
      }
      const freshIntake = currentResult(freshPacket)
      if (!freshIntake) return
      const freshRv = resultVersion(freshIntake.verdict)
      const activeSnip = this.store.carryForwardPreparingSnip({
        card_key: freshPacket.card_key, review_cycle_id: freshPacket.review_cycle_id,
        new_result_version: freshRv, packet_version: freshPacket.packet_version,
      })
      if (!this.store.manualSnips && (activeSnip || freshIntake.card_kind === 'visual' || freshIntake.card_kind === 'hard')) {
        this.store.enqueueClipJob({
          card_key: freshPacket.card_key,
          review_cycle_id: freshPacket.review_cycle_id,
          packet_version: freshPacket.packet_version,
          result_version: freshRv,
          priority: activeSnip ? 1 : 0,
          nowIso: nowIso(),
        })
      }
    }

    let packet: ReviewPacket
    try {
      packet = await this.source.readPacket(target)
    } catch {
      const latest = this.store.clipJob(job.job_key)
      const attempt = latest?.attempts ?? job.attempts
      if (attempt < 2) {
        this.store.requeueClipJob(job.job_key, 'Packet unreadable', nowIso(), retryAtIso(attempt))
        return
      }
      const line = 'The card files could not be read to make a clip.'
      this.store.failClipJobFallback({ jobKey: job.job_key, fallbackLine: line, error: 'Packet unreadable', nowIso: nowIso() })
      this.store.markSnipFallback(job.card_key, job.review_cycle_id, job.result_version, line)
      this.options.onResult?.(job.card_key)
      return
    }

    const root = this.options.root ?? getConfigRoot()
    const intakeRec = currentResult(packet)
    const initialVersionKey = intakeVersionKey(packet)
    let lastCheckReadFailed = false
    let latestObservedPacket: ReviewPacket | null = null

    const isStillCurrent = async () => {
      try {
        const curPacket = await this.source.readPacket(target)
        lastCheckReadFailed = false
        latestObservedPacket = curPacket
        if (curPacket.review_cycle_id !== job.review_cycle_id || curPacket.packet_version !== job.packet_version) {
          return false
        }
        if (intakeVersionKey(curPacket) !== initialVersionKey) {
          return false
        }
        const curIntake = currentResult(curPacket)
        return Boolean(curIntake && resultVersion(curIntake.verdict) === job.result_version)
      } catch {
        lastCheckReadFailed = true
        return false
      }
    }

    if (packet.review_cycle_id !== job.review_cycle_id || packet.packet_version !== job.packet_version || !intakeRec || resultVersion(intakeRec.verdict) !== job.result_version) {
      this.store.dropClipJob(job.job_key)
      if (packet.review_cycle_id !== job.review_cycle_id) {
        this.store.closeSnipRequest(job.card_key, job.review_cycle_id)
      } else {
        requeueForSameRoundChange(packet)
      }
      this.options.onResult?.(job.card_key)
      return
    }

    const { verdict, card_kind: cardKind } = intakeRec
    const outcome = await runClipJobForCard({
      source: this.source,
      target,
      packet,
      verdict,
      secondLook: intakeRec.second_look,
      cardKind,
      chapters: this.chapters,
      dir: `${root}/tinsnips/chapters`,
      resultVersion: job.result_version,
      modelCommand: this.options.modelCommand,
      invokePlanner: this.options.invokeClipPlanner,
      invokeVerifier: this.options.invokeClipVerifier,
      speak: this.options.speak,
      clipJobs: this.options.clipJobs,
      isStillCurrent,
      onUsage: ({ kind, tokens }) => {
        const recAt = nowIso()
        this.store.recordAiUsage({ day: recAt.slice(0, 10), cardKey: job.card_key, kind, tokens, recordedAt: recAt })
      },
      now: nowIso,
    })

    if (!outcome.ok) step('clip_result', outcome, undefined, job.result_version, outcome.quotaRefused ? 'refusal' : 'failure')
    const stillCurrent = !outcome.superseded && await isStillCurrent()
    if (!stillCurrent) {
      if (lastCheckReadFailed) {
        const latest = this.store.clipJob(job.job_key)
        const attempt = latest?.attempts ?? job.attempts
        if (attempt < 2) {
          this.store.requeueClipJob(job.job_key, 'Card read failed during clip creation', nowIso(), retryAtIso(attempt))
          return
        }
        const line = 'The card files could not be read to make a clip.'
        this.store.failClipJobFallback({
          jobKey: job.job_key,
          kind: outcome.kind,
          fallbackLine: line,
          model: outcome.model,
          error: 'Card read failed during clip creation',
          nowIso: nowIso(),
        })
        this.store.markSnipFallback(job.card_key, job.review_cycle_id, job.result_version, line)
        this.options.onResult?.(job.card_key)
        return
      }
      this.store.dropClipJob(job.job_key)
      const cur = latestObservedPacket ?? await this.source.readPacket(target).catch(() => null)
      if (cur && cur.review_cycle_id !== job.review_cycle_id) {
        this.store.closeSnipRequest(job.card_key, job.review_cycle_id)
      } else if (cur) {
        requeueForSameRoundChange(cur)
      }
      this.options.onResult?.(job.card_key)
      return
    }

    if (outcome.ok) {
      this.store.completeClipJob({
        jobKey: job.job_key,
        kind: outcome.kind ?? 'before_after',
        model: outcome.model,
        durationS: outcome.durationS,
        nowIso: nowIso(),
      })
      this.store.markSnipReady(job.card_key, job.review_cycle_id, job.result_version, 'ready')
      this.options.onResult?.(job.card_key)
      return
    }

    if (outcome.quotaRefused) {
      const latestQuota = this.store.clipJob(job.job_key)
      const pauseIdx = Math.min(latestQuota?.quota_pauses ?? 0, this.quotaDelaysMs.length - 1)
      const delayMs = this.quotaDelaysMs[pauseIdx]!
      const untilIso = new Date(this.nowMs() + delayMs).toISOString()
      this.store.pauseClipJobForQuota(job.job_key, untilIso, outcome.error ?? 'quota', nowIso())
      return
    }

    // Retry render failures once (max 2 total attempts); no verified proof moves straight to written review fallback.
    const latest = this.store.clipJob(job.job_key)
    const noProof = outcome.noProof === true || outcome.error === 'no_verified_proof' || outcome.error === 'no_renderable_stills'
    if (!noProof && (latest?.attempts ?? job.attempts) < 2) {
      this.store.requeueClipJob(job.job_key, outcome.error ?? 'Render failed', nowIso())
      return
    }

    const fallbackLine = outcome.fallbackLine ?? 'A clip could not be made for this change.'
    log.warn('tinsnips', `Clip fallback for ${job.card_key}: ${outcome.error ?? 'no_verified_proof'}`)
    this.store.failClipJobFallback({
      jobKey: job.job_key,
      kind: outcome.kind,
      fallbackLine,
      model: outcome.model,
      error: outcome.error,
      nowIso: nowIso(),
    })
    this.store.markSnipFallback(job.card_key, job.review_cycle_id, job.result_version, fallbackLine)
    this.options.onResult?.(job.card_key)
  }

  private recordSupersedingPacket(
    packet: ReviewPacket,
    versionKey: string,
    listedTarget: CardListResult['targets'][number],
    nowIso: string,
  ) {
    this.store.saveIntakeSeen({
      cardKey: packet.card_key,
      lastEdited: listedTarget.lastEdited ?? null,
      versionKey,
      nowIso,
    })
    this.store.enqueueIntakeJob({
      version_key: versionKey,
      card_key: packet.card_key,
      review_cycle_id: packet.review_cycle_id,
      packet_version: packet.packet_version,
      text_version: textVersion(packet),
      comments_hash: commentsMarksHash(packet),
      last_edited: listedTarget.lastEdited ?? null,
      nowIso,
    })
  }

  private async classifyReview(
    target: InspectorCardTarget,
    packet: ReviewPacket,
    verdict: ReviewerVerdictRef,
    secondLook: SecondLookResult,
    priorSnipRequested = false,
  ) {
    const ownHold = await this.source.readHold?.(target).catch(() => ({ kind: 'unreadable' as const, text: 'Card hold could not be read' })) ?? null
    const hold = cardHold(packet, ownHold)
    const readComplete = isCardReadComplete(packet, hold)
    const skip = this.store.skip(packet.card_key, packet.review_cycle_id, packet.packet_version)
    const rulePacket = reviewedPacket(
      packet,
      verdict,
      this.store.requests(packet.card_key, packet.review_cycle_id),
      secondLook,
    )
    return evaluateBulkRule({
      packet: rulePacket,
      readStatus: 'found',
      readComplete,
      hold,
      verdict,
      secondLook,
      skip,
      snipState: null,
      priorSnipRequested,
    })
  }

  private async processJob(job: IntakeJobRecord): Promise<void> {
    const listedTarget = this.latestTargets.get(job.card_key)
    if (!listedTarget) {
      if (this.hasObservedBoard && !this.hasCompleteBoardObservation) {
        const retryAt = new Date(this.nowMs() + this.retryDelaysMs[0]!).toISOString()
        this.store.rescheduleIntakeJob(job.version_key, retryAt, 'Waiting for complete board listing', new Date(this.nowMs()).toISOString())
        return
      }
      this.store.cancelIntakeJob(job.version_key, new Date(this.nowMs()).toISOString())
      return
    }
    const target = listedTarget

    let inspectorTokens: TokenUsage = { input: 0, output: 0, total: 0 }
    try {
      const packet = await this.source.readPacket(target)
      const latestVersion = intakeVersionKey(packet)
      if (latestVersion !== job.version_key) {
        this.recordSupersedingPacket(packet, latestVersion, listedTarget, new Date(this.nowMs()).toISOString())
        return
      }

      if (packet.read_failed === true) {
        const synthesized: ReviewerVerdictRef = {
          review_cycle_id: packet.review_cycle_id,
          packet_version: packet.packet_version,
          logged_at: new Date(this.nowMs()).toISOString(),
          recommendation: {
            action: 'gathering',
            destination: null,
            eligible: false,
            blockers: ['The card could not be read completely.'],
            remaining_question: null,
            intent: 'The card could not be read completely.',
            unmet_criterion_ids: packet.plan.map(c => c.criterion_id),
          },
        }
        this.store.completeIntakeResult({
          versionKey: job.version_key,
          packet,
          verdict: synthesized,
          secondLook: null,
          inspectorTokens: null,
          followUp: { kind: 'unreadable', reason: 'The card could not be read completely.' },
          nowIso: new Date(this.nowMs()).toISOString(),
        })
        this.store.dropPendingClipJobsInCycle(packet.card_key, packet.review_cycle_id)
        this.options.onResult?.(job.card_key)
        return
      }

      if (!packet.plan.some(isOwnCriterion)) {
        this.store.failIntakeJobToFollowUp({
          versionKey: job.version_key, cardKey: packet.card_key, reviewCycleId: packet.review_cycle_id,
          packetVersion: packet.packet_version, ...NO_CRITERIA_FOLLOW_UP, nowIso: new Date(this.nowMs()).toISOString(),
        })
        this.store.dropPendingClipJobsInCycle(packet.card_key, packet.review_cycle_id)
        this.options.onResult?.(job.card_key)
        return
      }

      const inspectFn = this.options.runInspector ?? inspect
      const slProof = await openSecondLookProof(this.source, target, packet, this.options.clipJobs)
      let secondLook!: Awaited<ReturnType<typeof runSecondLook>>
      let verdictWithTokens!: IntakeVerdictShape
      let afterSecond!: ReviewPacket
      let rawVerdict!: IntakeVerdictShape
      let changedMidRun = false
      const tooLong = new Error(TOO_LONG_FOLLOW_UP_REASON)
      let shortReading = false
      const pullCache = new Map<string, Promise<PullReadbackResult>>()
      try {
        const firstStartedAt = new Date(this.nowMs()).toISOString()
        const reviewerInput = await this.source.reviewerInput?.(target)
        if (!reviewerInput?.record?.card && (this.source.reviewerInput || (this.source.kind === 'live' && !this.options.runInspector))) {
          throw new Error('Review unavailable')
        }
        const record = reviewerInput?.record
        if (record?.more_comments) throw new Error('Comment history incomplete')
        const cardDescription = record?.card.description ?? (await this.source.readFacts?.(target))?.description ?? null
        const ceiling = loadTinsnipsConfigSync(this.options.root ?? getConfigRoot()).reviewSizeCeiling
        const measureWithMode = (current: ReviewPacket, isShort: boolean) =>
          measureFirstCheckReviewMaterialChars({
            packet: current,
            cardDescription,
            contractText: record?.implementation_contract?.chunks?.map(c => c.text).join('') ?? null,
            recentComments: record?.comments,
            cardUrl: record?.card.url ?? null,
            cardOwner: record?.card.owner,
            textFiles: slProof.textFiles,
            images: slProof.images,
            shortReading: isShort,
          })
        const checkMaterial = (current: ReviewPacket) => {
          if (measureWithMode(current, shortReading) > ceiling) throw tooLong
        }
        if (measureWithMode(packet, false) > ceiling) {
          shortReading = true
          if (measureWithMode(packet, true) > ceiling) {
            throw tooLong
          }
        }
        let started = false
        const onReviewStart = () => {
          if (!started) this.store.recordIntakeReviewStart(job)
          started = true
        }
        sources({ packet, target: target.id })
        const inspectOpts: InspectOptions = {
          existingTopics: this.existingTopicNames(),
          modelCommand: this.options.modelCommand,
          invokeModel: this.options.invokeInspector,
          invokePlanner: this.options.invokePlanner,
          checkMaterial,
          onReviewStart,
          prefetchedProof: slProof,
          prefetchedReviewerInput: reviewerInput,
          pullCache,
          now: () => new Date(this.nowMs()).toISOString(),
          onModelUsage: usage => {
            inspectorTokens = {
              input: inspectorTokens.input + usage.input,
              output: inspectorTokens.output + usage.output,
              ...(usage.cached !== undefined ? { cached: (inspectorTokens.cached ?? 0) + usage.cached } : {}),
              total: inspectorTokens.total + usage.total,
            }
            const recAt = new Date(this.nowMs()).toISOString()
            this.store.recordAiUsage({ day: recAt.slice(0, 10), cardKey: job.card_key, kind: 'inspector', tokens: usage, recordedAt: recAt })
          },
        }
        const runFirstLook = async () => {
          let seenCallbacks = 0
          const raw = await inspectFn(this.source, target, packet, {
            ...inspectOpts,
            shortReading,
            onModelUsage: usage => {
              seenCallbacks++
              inspectOpts.onModelUsage?.(usage)
            },
          }) as IntakeVerdictShape
          if (this.options.runInspector || this.source.kind === 'isolated') onReviewStart()
          if (seenCallbacks === 0 && raw.tokens) {
            inspectOpts.onModelUsage?.({ ...raw.tokens, call: 'inspector' })
          }
          return raw
        }
        try {
          rawVerdict = await runFirstLook()
        } catch (err) {
          if (err !== tooLong || started || shortReading) throw err
          shortReading = true
          checkMaterial(packet)
          rawVerdict = await runFirstLook()
        }
        if (!hasRequiredModelFields(rawVerdict)) {
          rawVerdict = await runFirstLook()
          if (!hasRequiredModelFields(rawVerdict)) {
            throw new Error('Model response omitted required topic, card_kind, or 20-word line.')
          }
        }
        if (shortReading) {
          rawVerdict = { ...rawVerdict, short_reading: true }
        }
        verdictWithTokens = rawVerdict

        // Check whether the card changed while the first look ran.
        const afterFirst = await this.source.readPacket(target)
        const afterFirstKey = intakeVersionKey(afterFirst)
        if (afterFirstKey !== job.version_key) {
          this.recordSupersedingPacket(afterFirst, afterFirstKey, listedTarget, new Date(this.nowMs()).toISOString())
          changedMidRun = true
        } else {
          // Run independent second look in fresh context reusing the opened proof files and comments.
          let slUsageRecorded = false
          const secondOptions: RunSecondLookOptions = {
            modelCommand: this.options.modelCommand,
            invokeModel: this.options.invokeSecondLook,
            now: () => new Date(this.nowMs()).toISOString(),
            topic: verdictWithTokens.topic ?? null,
            line: verdictWithTokens.line ?? null,
            onUsage: usage => {
              slUsageRecorded = true
              const recAt = new Date(this.nowMs()).toISOString()
              this.store.recordAiUsage({
                day: recAt.slice(0, 10),
                cardKey: job.card_key,
                kind: 'second_look',
                tokens: usage,
                recordedAt: recAt,
              })
            },
          }
          secondLook = await runSecondLook({
            packet,
            verdict: rawVerdict,
            cardDescription,
            firstStartedAt,
            omittedPictures: slProof.omittedPictures,
            recentComments: record?.comments,
            topic: verdictWithTokens.topic ?? null,
            line: verdictWithTokens.line ?? null,
            textFiles: slProof.textFiles,
            images: slProof.images,
            unopenedProof: slProof.unopenedProof,
            shortReading,
            cardOwner: record?.card.owner ?? null,
            cardUrl: record?.card.url ?? null,
          }, secondOptions)
          if (!slUsageRecorded) {
            this.store.recordAiUsage({
              day: secondLook.checked_at.slice(0, 10),
              cardKey: job.card_key,
              kind: 'second_look',
              tokens: secondLook.tokens,
              recordedAt: secondLook.checked_at,
            })
          }

          // Check again whether the card changed while the second look ran.
          afterSecond = await this.source.readPacket(target)
          const afterSecondKey = intakeVersionKey(afterSecond)
          if (afterSecondKey !== job.version_key) {
            this.recordSupersedingPacket(afterSecond, afterSecondKey, listedTarget, new Date(this.nowMs()).toISOString())
            changedMidRun = true
          }
        }
      } catch (error) {
        if (error !== tooLong) throw error
        this.store.failIntakeJobToFollowUp({
          versionKey: job.version_key,
          cardKey: packet.card_key,
          reviewCycleId: packet.review_cycle_id,
          packetVersion: packet.packet_version,
          kind: 'too_long',
          reason: TOO_LONG_FOLLOW_UP_REASON,
          nowIso: new Date(this.nowMs()).toISOString(),
        })
        this.store.dropPendingClipJobsInCycle(packet.card_key, packet.review_cycle_id)
        this.options.onResult?.(job.card_key)
        return
      } finally {
        slProof.cleanup()
      }
      if (changedMidRun) return

      const classification = await this.classifyReview(target, afterSecond, rawVerdict, secondLook)
      const saved = this.store.completeIntakeResult({
        versionKey: job.version_key,
        packet: afterSecond,
        verdict: rawVerdict,
        secondLook,
        inspectorTokens: inspectorTokens.total > 0 ? inspectorTokens : null,
        followUp: classification.bucket === 'follow_up' ? classification.followUp : null,
        nowIso: new Date(this.nowMs()).toISOString(),
      })
      if (saved) {
        const nowIso = new Date(this.nowMs()).toISOString()
        const rv = resultVersion(rawVerdict)
        step('review_text', rawVerdict, undefined, rv)
        const showable = classification.bucket !== 'follow_up' && classification.bucket !== 'in_work'
        const carriedSnip = showable
          ? this.store.carryForwardPreparingSnip({
            card_key: afterSecond.card_key,
            review_cycle_id: afterSecond.review_cycle_id,
            new_result_version: rv,
            packet_version: afterSecond.packet_version,
          })
          : null
        if (!showable && this.store.preparingSnipInCycle(afterSecond.card_key, afterSecond.review_cycle_id)) {
          this.store.dropPendingClipJobsInCycle(afterSecond.card_key, afterSecond.review_cycle_id)
        }
        const verdictKind = (rawVerdict as ReviewerVerdictRef & { card_kind?: 'visual' | 'hard' | 'simple' }).card_kind
        if (!this.store.manualSnips && showable && (carriedSnip || verdictKind === 'visual' || verdictKind === 'hard')) {
          this.store.enqueueClipJob({
            card_key: afterSecond.card_key,
            review_cycle_id: afterSecond.review_cycle_id,
            packet_version: afterSecond.packet_version,
            result_version: rv,
            priority: carriedSnip ? 1 : 0,
            nowIso,
          })
        }
        this.options.onResult?.(job.card_key)
      }
    } catch (error) {
      const latest = this.store.intakeJob(job.version_key)
      if (!latest || latest.state === 'superseded') return
      const message = error instanceof Error ? error.message : String(error)
      const quota = error instanceof QuotaRefusalError || isQuotaRefusalText(message)
      if (quota) {
        const pauseIdx = Math.min(latest.quota_pauses ?? 0, this.quotaDelaysMs.length - 1)
        const delayMs = this.quotaDelaysMs[pauseIdx]!
        const nowIso = new Date(this.nowMs()).toISOString()
        const untilIso = new Date(this.nowMs() + delayMs).toISOString()
        this.store.pauseIntakeForQuota(
          job.version_key,
          untilIso,
          message,
          nowIso,
        )
        return
      }
      const retryIndex = latest.attempts - 1
      if (retryIndex < this.retryDelaysMs.length) {
        const delayMs = this.retryDelaysMs[retryIndex]!
        const nextRetryAt = new Date(this.nowMs() + delayMs).toISOString()
        this.store.rescheduleIntakeJob(
          job.version_key,
          nextRetryAt,
          message,
          new Date(this.nowMs()).toISOString(),
        )
        return
      }
      this.store.failIntakeJobToFollowUp({
        versionKey: job.version_key,
        cardKey: job.card_key,
        reviewCycleId: job.review_cycle_id,
        packetVersion: job.packet_version,
        kind: 'run_failed',
        reason: 'Automatic review could not finish after three retries.',
        nowIso: new Date(this.nowMs()).toISOString(),
      })
      this.options.onResult?.(job.card_key)
    }
  }
}
