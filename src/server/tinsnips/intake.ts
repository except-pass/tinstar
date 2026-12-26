import type { ReviewPacket, ReviewerVerdictRef } from '../../shared/reviewPacket'
import type { InspectorCardTarget } from '../inspector/reader'
import { isQuotaRefusalText, QuotaRefusalError, type ReviewerRunnerOptions, type TokenUsage } from '../inspector/reviewer/runner'
import { inspect, type InspectOptions } from './review'
import { runSecondLook, type RunSecondLookOptions, type SecondLookInvoker } from './secondLook'
import { evaluateBulkRule } from './bulkRule'
import { cardHold, cardReadComplete, withSourceRead } from './queue'
import { readTopics } from './topics'
import type { CardFacts, CardListResult, CardSource } from './source'
import { commentsMarksHash, intakeVersionKey, type IntakeJobRecord, type TinsnipsStore } from './store'
import { textVersion } from './savedInput'
import { getConfigRoot } from '../configRoot'

export const DEFAULT_INTAKE_RETRY_DELAYS_MS = [10_000, 30_000, 90_000] as const

export interface IntakeWorkerOptions {
  root?: string
  modelCommand?: string
  invokeInspector?: ReviewerRunnerOptions['invokeModel']
  invokePlanner?: ReviewerRunnerOptions['invokePlanner']
  invokeSecondLook?: SecondLookInvoker
  runInspector?: (source: CardSource, target: InspectorCardTarget, packet: ReviewPacket, options?: InspectOptions) => Promise<ReviewerVerdictRef>
  retryDelaysMs?: readonly number[]
  now?: () => number
  onResult?: (cardKey: string) => void
}

function readFactsSafe(source: CardSource, target: InspectorCardTarget): Promise<CardFacts | null> {
  return source.readFacts ? source.readFacts(target).catch(() => null) : Promise.resolve(null)
}

export class IntakeWorker {
  private latestTargets = new Map<string, CardListResult['targets'][number]>()
  private cachedPackets = new Map<string, ReviewPacket>()
  private running = false
  private stopped = false
  private loopPromise: Promise<void> | null = null
  private wakePending = false
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private idleWaiters: Array<() => void> = []
  private readonly retryDelaysMs: readonly number[]
  private readonly nowMs: () => number

  constructor(
    private readonly source: CardSource,
    private readonly store: TinsnipsStore,
    private readonly options: IntakeWorkerOptions = {},
  ) {
    this.retryDelaysMs = options.retryDelaysMs ?? DEFAULT_INTAKE_RETRY_DELAYS_MS
    this.nowMs = options.now ?? (() => Date.now())
    this.store.resetRunningIntakeJobs(new Date(this.nowMs()).toISOString())
  }

  /** Accepts targets already listed by the queue reader without polling the board again. */
  observeListed(targets: CardListResult['targets'], packets?: Map<string, ReviewPacket>) {
    if (this.stopped) return
    const next = new Map<string, CardListResult['targets'][number]>()
    for (const target of targets) {
      next.set(target.key, target)
      const pkt = packets?.get(target.key)
      if (pkt) this.cachedPackets.set(target.key, pkt)
    }
    this.latestTargets = next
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
    const jobs = this.store.allIntakeJobs().filter(job => job.state === 'retry_wait' && job.next_retry_at)
    if (jobs.length === 0) return
    const earliest = Math.min(...jobs.map(job => Date.parse(job.next_retry_at!)).filter(Number.isFinite))
    if (!Number.isFinite(earliest)) return
    const delayMs = Math.max(10, earliest - this.nowMs())
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      this.wake()
    }, delayMs)
    this.retryTimer.unref?.()
  }

  /** Synchronize observed targets into version-keyed SQLite jobs without reading the board list. */
  async syncObservedTargets(): Promise<number> {
    let enqueued = 0
    for (const [cardKey, target] of [...this.latestTargets.entries()]) {
      if (this.stopped) break
      const freshPacket = this.cachedPackets.get(cardKey)
        ?? await withSourceRead(cardKey, () => this.source.readPacket(target), false).catch(() => null)
      this.cachedPackets.delete(cardKey)
      if (!freshPacket) continue
      const versionKey = intakeVersionKey(freshPacket)
      const { inserted } = this.store.enqueueIntakeJob({
        version_key: versionKey,
        card_key: freshPacket.card_key,
        review_cycle_id: freshPacket.review_cycle_id,
        packet_version: freshPacket.packet_version,
        text_version: textVersion(freshPacket),
        comments_hash: commentsMarksHash(freshPacket),
        last_edited: target.lastEdited ?? null,
        nowIso: new Date(this.nowMs()).toISOString(),
      })
      if (inserted) enqueued++
    }
    return enqueued
  }

  private existingTopicNames(): string[] {
    const root = this.options.root ?? getConfigRoot()
    const legacyTopics = this.source.kind === 'live'
      ? Object.values(readTopics(root)).map(entry => entry.topic)
      : []
    return [...new Set([...legacyTopics, ...this.store.completedIntakeTopics()])]
  }

  private async drain() {
    this.running = true
    try {
      while (!this.stopped) {
        this.wakePending = false
        await this.syncObservedTargets()
        const nextJob = this.store.claimNextIntakeJob(new Date(this.nowMs()).toISOString())
        if (!nextJob) break
        await this.processJob(nextJob)
      }
      this.scheduleRetryCheck()
    } finally {
      this.running = false
    }
  }

  private async processJob(job: IntakeJobRecord): Promise<void> {
    const listedTarget = this.latestTargets.get(job.card_key)
    const target = listedTarget ?? await this.source.resolveCard?.(job.card_key) ?? null
    if (!target) {
      this.store.failIntakeJobToFollowUp({
        versionKey: job.version_key,
        cardKey: job.card_key,
        reviewCycleId: job.review_cycle_id,
        packetVersion: job.packet_version,
        kind: 'unreadable',
        reason: 'The card is no longer listed in the review queue.',
        nowIso: new Date(this.nowMs()).toISOString(),
      })
      return
    }

    let inspectorTokens: TokenUsage = { input: 0, output: 0, total: 0 }
    let secondLookTokens = 0
    try {
      const packet = await this.source.readPacket(target)
      const latestVersion = intakeVersionKey(packet)
      if (latestVersion !== job.version_key) {
        this.store.enqueueIntakeJob({
          version_key: latestVersion,
          card_key: packet.card_key,
          review_cycle_id: packet.review_cycle_id,
          packet_version: packet.packet_version,
          text_version: textVersion(packet),
          comments_hash: commentsMarksHash(packet),
          last_edited: listedTarget?.lastEdited ?? null,
          nowIso: new Date(this.nowMs()).toISOString(),
        })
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
        this.options.onResult?.(job.card_key)
        return
      }

      const inspectFn = this.options.runInspector ?? inspect
      const inspectOpts: InspectOptions = {
        existingTopics: this.existingTopicNames(),
        modelCommand: this.options.modelCommand,
        invokeModel: this.options.invokeInspector,
        invokePlanner: this.options.invokePlanner,
        now: () => new Date(this.nowMs()).toISOString(),
        onModelUsage: usage => {
          inspectorTokens = {
            input: inspectorTokens.input + usage.input,
            output: inspectorTokens.output + usage.output,
            ...(usage.cached !== undefined ? { cached: (inspectorTokens.cached ?? 0) + usage.cached } : {}),
            total: inspectorTokens.total + usage.total,
          }
        },
      }
      const rawVerdict = await inspectFn(this.source, target, packet, inspectOpts)
      const verdictWithTokens = rawVerdict as ReviewerVerdictRef & { tokens?: TokenUsage; topic?: string; line?: string }
      if (verdictWithTokens.tokens && inspectorTokens.total === 0) {
        inspectorTokens = verdictWithTokens.tokens
      }

      // Check whether the card changed while the first look ran.
      const afterFirst = await this.source.readPacket(target)
      const afterFirstKey = intakeVersionKey(afterFirst)
      if (afterFirstKey !== job.version_key) {
        this.store.enqueueIntakeJob({
          version_key: afterFirstKey,
          card_key: afterFirst.card_key,
          review_cycle_id: afterFirst.review_cycle_id,
          packet_version: afterFirst.packet_version,
          text_version: textVersion(afterFirst),
          comments_hash: commentsMarksHash(afterFirst),
          last_edited: listedTarget?.lastEdited ?? null,
          nowIso: new Date(this.nowMs()).toISOString(),
        })
        return
      }

      // Run independent second look in fresh context to try to refute the first result.
      const secondOptions: RunSecondLookOptions = {
        modelCommand: this.options.modelCommand,
        invokeModel: this.options.invokeSecondLook,
        now: () => new Date(this.nowMs()).toISOString(),
        topic: verdictWithTokens.topic ?? null,
        line: verdictWithTokens.line ?? null,
      }
      const facts = await readFactsSafe(this.source, target)
      const secondLook = await runSecondLook({
        packet,
        verdict: rawVerdict,
        cardDescription: facts?.description ?? null,
        topic: verdictWithTokens.topic ?? null,
        line: verdictWithTokens.line ?? null,
      }, secondOptions)
      secondLookTokens = secondLook.tokens.total

      // Check again whether the card changed while the second look ran.
      const afterSecond = await this.source.readPacket(target)
      const afterSecondKey = intakeVersionKey(afterSecond)
      if (afterSecondKey !== job.version_key) {
        this.store.enqueueIntakeJob({
          version_key: afterSecondKey,
          card_key: afterSecond.card_key,
          review_cycle_id: afterSecond.review_cycle_id,
          packet_version: afterSecond.packet_version,
          text_version: textVersion(afterSecond),
          comments_hash: commentsMarksHash(afterSecond),
          last_edited: listedTarget?.lastEdited ?? null,
          nowIso: new Date(this.nowMs()).toISOString(),
        })
        return
      }

      const ownHold = await this.source.readHold?.(target).catch(() => ({ kind: 'unreadable' as const, text: 'Card hold could not be read' })) ?? null
      const hold = cardHold(afterSecond, ownHold)
      const readComplete = cardReadComplete(afterSecond) && hold?.kind !== 'unreadable'
      const skip = this.store.skip(job.card_key, afterSecond.review_cycle_id, afterSecond.packet_version)
      const classification = evaluateBulkRule({
        packet: afterSecond,
        readStatus: 'found',
        readComplete,
        hold,
        verdict: rawVerdict,
        secondLook,
        skip,
        snipState: null,
      })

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
        this.options.onResult?.(job.card_key)
      }
    } catch (error) {
      const latest = this.store.intakeJob(job.version_key)
      if (!latest || latest.state === 'superseded') return
      const message = error instanceof Error ? error.message : String(error)
      const quota = error instanceof QuotaRefusalError || isQuotaRefusalText(message)
      const retryIndex = latest.attempts - 1
      if (retryIndex < this.retryDelaysMs.length) {
        const delayMs = this.retryDelaysMs[retryIndex]!
        const nextRetryAt = new Date(this.nowMs() + delayMs).toISOString()
        this.store.rescheduleIntakeJob(
          job.version_key,
          nextRetryAt,
          message,
          new Date(this.nowMs()).toISOString(),
          { inspector: inspectorTokens.total, secondLook: secondLookTokens },
        )
        return
      }
      this.store.failIntakeJobToFollowUp({
        versionKey: job.version_key,
        cardKey: job.card_key,
        reviewCycleId: job.review_cycle_id,
        packetVersion: job.packet_version,
        kind: 'run_failed',
        reason: quota
          ? 'Automatic review stopped on a model limit after three retries.'
          : 'Automatic review could not finish after three retries.',
        nowIso: new Date(this.nowMs()).toISOString(),
        inspectorTokens: inspectorTokens.total,
        secondLookTokens,
      })
      this.options.onResult?.(job.card_key)
    }
  }
}
