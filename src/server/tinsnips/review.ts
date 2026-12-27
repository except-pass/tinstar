import { reviewSinglePacket, type ReviewerRunnerOptions, type TokenUsage } from '../inspector/reviewer/runner'
import { createReadOnlyEvidenceOpener, type EvidenceOpenerDeps } from '../inspector/reviewer/opener'
import { cardProjects } from '../inspector/reviewer/history'
import { retrievePlaybookLessons, seedDefaultPlaybook } from '../inspector/reviewer/playbook'
import type { RawWorkCardRecord } from '../inspector/reviewer/types'
import type { InspectorCardTarget } from '../inspector/reader'
import type { ReviewPacket, ReviewerVerdictRef } from '../../shared/reviewPacket'
import type { OpenedSecondLookProof } from './secondLook'
import type { CardSource } from './source'

export interface ReviewerInput {
  record?: RawWorkCardRecord
  deps: EvidenceOpenerDeps
}

export interface InspectOptions {
  existingTopics?: string[]
  modelCommand?: string
  invokeModel?: ReviewerRunnerOptions['invokeModel']
  invokePlanner?: ReviewerRunnerOptions['invokePlanner']
  checkMaterial?: EvidenceOpenerDeps['checkMaterial']
  onReviewStart?: () => void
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
  const open = createReadOnlyEvidenceOpener({
    ...deps, prefetchedTextFiles: options.prefetchedProof?.textFiles,
    allowedProjects: cardProjects([target.key]), checkMaterial: options.checkMaterial,
  })
  const opened: ReviewPacket['evidence'] = []
  const proof = options.prefetchedProof
  const recordingFramesSupplied = Boolean(proof?.images.some(img => typeof img.timeS === 'number'))
  const verdict = await reviewSinglePacket({
    packet, cardId: target.id, cardOwner: card?.owner, cardUrl: card?.url, cardLinks: card?.links,
    cardDescription: card?.description, recentComments: record?.comments, flagged: card?.flagged,
    contractIncomplete: Boolean(contract?.next_offset || record?.more_comments),
    contractText: contract?.chunks?.map(chunk => chunk.text).join(''),
    attachedImages: proof?.images,
    pictureSelectionSummary: proof ? 'Pictures omitted: ' + (proof.omittedPictures ?? 0) : null,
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
    beforeModel: current => {
      options.checkMaterial?.(current)
      options.onReviewStart?.()
    },
    onModelUsage: options.onModelUsage,
    now: options.now,
    independentCheck: async input => {
      for (const item of input.packet.evidence) {
        if (item.reported_by.startsWith('inspector:') && !opened.some(existing => existing.evidence_id === item.evidence_id)) {
          opened.push(item)
        }
      }
      const result = await open(input)
      if (options.checkMaterial && result) {
        if (result.unavailableSources?.length) throw new Error(result.unavailableSources[0]!.reason)
        if (result.newEvidence.some(item => item.opened_scope === 'pr_metadata_only'
          || (Array.isArray(item.cut_diff_files) && item.cut_diff_files.length)
          || (Array.isArray(item.omitted_diff_files) && item.omitted_diff_files.length))) {
          throw new Error('Pull request proof could not be read completely.')
        }
      }
      if (result?.newEvidence.length) {
        for (const item of result.newEvidence) {
          if (!opened.some(existing => existing.evidence_id === item.evidence_id)) opened.push(item)
        }
      }
      return result
    },
  })
  return { ...verdict, packet_version: packet.packet_version, opened_evidence: opened }
}
