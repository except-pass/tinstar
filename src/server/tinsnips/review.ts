import { isDeepStrictEqual } from 'node:util'
import { textVersion } from './savedInput'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { acquireLock } from '../infra/lock'
import { getConfigRoot } from '../configRoot'
import { reviewSinglePacket, isQuotaRefusalText, QuotaRefusalError, type ReviewerRunnerOptions, type TokenUsage } from '../inspector/reviewer/runner'
import { createReadOnlyEvidenceOpener, type EvidenceOpenerDeps } from '../inspector/reviewer/opener'
import { cardProjects } from '../inspector/reviewer/history'
import { retrievePlaybookLessons, seedDefaultPlaybook } from '../inspector/reviewer/playbook'
import type { RawWorkCardRecord } from '../inspector/reviewer/types'
import type { InspectorCardTarget } from '../inspector/reader'
import type { EvidenceRequest, ReviewPacket, ReviewerVerdictRef } from '../../shared/reviewPacket'
import { REVIEWER_QUOTA_MESSAGE, type TinsnipsReviewAnswer } from '../../shared/tinsnipsApi'
import type { OpenedSecondLookProof } from './secondLook'
import type { CardSource } from './source'
import type { Scope } from './actions'

export interface ReviewerInput {
  record?: RawWorkCardRecord
  deps: EvidenceOpenerDeps
}

export interface InspectOptions {
  existingTopics?: string[]
  modelCommand?: string
  invokeModel?: ReviewerRunnerOptions['invokeModel']
  invokePlanner?: ReviewerRunnerOptions['invokePlanner']
  onModelUsage?: (usage: TokenUsage & { call: string }) => void
  prefetchedProof?: OpenedSecondLookProof
  prefetchedReviewerInput?: ReviewerInput
  now?: () => string
}

export type Reviewer = (source: CardSource, target: InspectorCardTarget, packet: ReviewPacket, options?: InspectOptions) => Promise<ReviewerVerdictRef>

export const inspect: Reviewer = async (source, target, packet, options = {}) => {
  if (source.kind === 'isolated') {
    const ids = packet.evidence.filter(item => item.access.status === 'available' && item.build_revision === packet.build.revision)
      .map(item => item.evidence_id)
    const request = packet.evidence_requests.find(item => item.state === 'open')
    return { packet_version: packet.packet_version, review_cycle_id: packet.review_cycle_id,
      logged_at: options.now?.() ?? new Date().toISOString(), recommendation: packet.recommendation,
      findings: packet.findings, short_reason: 'Isolated check. ' + packet.recommendation.intent,
      evidence_request_resolution: request && { request_id: request.request_id, state: ids.length ? 'answered' : 'blocked',
        evidence_ids: ids, blocker: ids.length ? null : 'No current sample proof is available.' } }
  }
  const { record, deps } = options.prefetchedReviewerInput ?? await source.reviewerInput!(target)
  const card = record?.card
  const contract = record?.implementation_contract
  const open = createReadOnlyEvidenceOpener({ ...deps, allowedProjects: cardProjects([target.key]) })
  const opened: ReviewPacket['evidence'] = []
  const proof = options.prefetchedProof
  const recordingFramesSupplied = Boolean(proof?.images.some(img => typeof img.timeS === 'number'))
  const verdict = await reviewSinglePacket({
    packet, cardId: target.id, cardOwner: card?.owner, cardUrl: card?.url, cardLinks: card?.links,
    cardDescription: card?.description, recentComments: record?.comments, flagged: card?.flagged,
    contractIncomplete: Boolean(contract?.next_offset || record?.more_comments),
    contractText: contract?.chunks?.map(chunk => chunk.text).join(''),
    attachedImages: proof?.images,
    attachedTextFiles: proof?.textFiles,
    unopenedProof: proof?.unopenedProof,
    recordingFramesSupplied,
    allowUnstatedBuildProof: Boolean(proof),
    existingTopics: options.existingTopics,
    playbookLessons: retrievePlaybookLessons(seedDefaultPlaybook(), {
      productScope: card?.area ?? target.key.split('-')[0]!, text: packet.card_title + ' ' + (card?.description ?? ''),
      asOf: options.now?.() ?? new Date().toISOString(),
    }),
    sourceAvailability: { browserAllowedToday: false, externalCheckerAvailable: false, labQueueAvailable: false,
      attachmentsServerAvailable: Boolean(deps.serverUrl || deps.attachmentReader) },
  }, {
    modelCommand: options.modelCommand,
    invokeModel: options.invokeModel,
    invokePlanner: options.invokePlanner,
    onModelUsage: options.onModelUsage,
    now: options.now,
    independentCheck: async input => {
      const result = await open(input)
      if (result) {
        if (result.newEvidence.length > 0) opened.push(...result.newEvidence)
        const proofItems = input.packet.evidence.filter(e => e.reported_by.startsWith('inspector:') && !result.newEvidence.some(n => n.evidence_id === e.evidence_id))
        if (proofItems.length > 0) opened.push(...proofItems)
      }
      return result
    },
  })
  return { ...verdict, packet_version: packet.packet_version, opened_evidence: opened }
}

export class Reviews {
  private active = 0
  private last: Promise<void> = Promise.resolve()
  constructor(private readonly review: Reviewer = inspect, private readonly root = getConfigRoot()) {}

  async run(scope: Scope, target: InspectorCardTarget, packet: ReviewPacket, answer: TinsnipsReviewAnswer,
    request: EvidenceRequest | null, save: () => void, authorize: () => Promise<void>, wait = false) {
    const run = answer.review_run
    const original = scope.store.latestVerdict(target.key, target.id)
    const unchanged = async () => {
      const current = await scope.source.readPacket(target)
      return !current.read_failed && current.card_key === packet.card_key && current.review_cycle_id === packet.review_cycle_id
        && current.packet_version === packet.packet_version && textVersion(current) === textVersion(packet)
        && isDeepStrictEqual(current.comment_marks, packet.comment_marks)
        && isDeepStrictEqual(scope.store.latestVerdict(target.key, target.id), original)
    }
    const persist = () => {
      if (request) scope.store.saveRequest(request)
      save()
    }
    const fail = (message: string, quota = false) => {
      run.state = quota ? 'quota_exhausted' : 'failed'
      run.message = message
      if (request) {
        request.state = 'blocked'
        request.result = { evidence_ids: [], blocker: message }
      }
    }
    const finish = () => {
      run.finished_at = new Date().toISOString()
      scope.store.saveReviewRun(run)
      persist()
    }
    if (this.active && !wait) {
      run.state = 'failed'
      run.message = 'Inspector is already checking another card. Try again when it finishes.'
      run.finished_at = new Date().toISOString()
      save()
      return
    }
    const waiting = this.active > 0
    const before = this.last
    let release!: () => void
    this.last = new Promise(resolve => { release = resolve })
    this.active++
    let unlock
    try {
      if (request) {
        request.state = 'open'
        request.result = null
      }
      if (waiting) {
        run.message = 'Waiting for another check to finish.'
        scope.store.saveReviewRun(run)
        persist()
        await before
        if (!await unchanged()) {
          fail('The card changed while waiting. Refresh its evidence again.')
          return
        }
        run.message = 'Inspector is checking this card.'
      }
      unlock = await acquireLock(join(this.root, 'tinsnips', 'review.lock'))
      await authorize()
      run.revision_id = randomUUID()
      scope.store.saveReviewRun(run)
      persist()
      const input = request ? { ...packet, evidence_requests: [request, ...packet.evidence_requests.filter(item => item.request_id !== request.request_id)] } : packet
      const verdict = await this.review(scope.source, target, input)
      if (!await unchanged() || verdict.review_cycle_id !== packet.review_cycle_id ||
        verdict.packet_version !== packet.packet_version) {
        fail('The card changed during inspection. Refresh its evidence again.')
        return
      }
      if (request) {
        const resolution = verdict.evidence_request_resolution as (EvidenceRequest['result'] & { request_id: string; state: string }) | null
        const answered = resolution?.request_id === request.request_id && resolution.state === 'answered' && resolution.evidence_ids.length > 0
        request.state = answered ? 'answered' : 'blocked'
        request.result = answered ? { evidence_ids: resolution.evidence_ids, blocker: null }
          : { evidence_ids: [], blocker: resolution?.blocker || 'Inspector could not verify the requested evidence.' }
      }
      await authorize()
      scope.store.saveVerdict(target.key, { ...verdict, text_version: textVersion(packet), revision_id: run.revision_id, comments_read: packet.comment_marks })
      scope.verdictSaved?.(target.key)
      run.state = 'succeeded'
      run.message = request?.result?.blocker ?? (request
        ? scope.source.kind === 'live' ? 'Evidence received. The result is waiting for release.'
          : typeof verdict.short_reason === 'string' ? verdict.short_reason : verdict.recommendation.intent
        : scope.source.kind === 'live' ? 'Inspector finished. The result is waiting for release.' : 'Inspector finished the read-only review.')
    } catch (error) {
      const quota = error instanceof QuotaRefusalError || isQuotaRefusalText(String(error))
      fail(quota ? REVIEWER_QUOTA_MESSAGE : 'Inspector could not complete this check. Reopen the sources and try again.', quota)
    } finally {
      try {
        await unlock?.()
        finish()
      } finally {
        this.active--
        release()
      }
    }
  }
}
