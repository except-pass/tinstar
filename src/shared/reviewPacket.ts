import { z } from 'zod'
import { cardAmendmentSchema, DESIGN_CONTEXT_SCHEMA, storedDesignContextSchema, hierarchyRefSchema, reviewUrlSchema } from './designContext'
import { verificationPlanSchema } from './workflow'

export const REVIEW_PACKET_SCHEMA = 'tinstar.review-packet.v1' as const

const nonEmptyText = z.string().trim().min(1).max(12000)
const shortLabel = z.string().trim().min(1).max(256)
const isoDateTime = z.string().datetime({ offset: true })
const nullableText = z.string().trim().min(1).max(12000).nullable()
const nullableUrl = reviewUrlSchema.nullable()
const nonNegSeconds = z.number().finite().min(0)
const nonNegInt = z.number().int().min(0)

export const reviewBuildSchema = z.object({
  kind: shortLabel,
  revision: shortLabel,
  url: nullableUrl.optional().default(null),
}).passthrough()
export type ReviewBuild = z.infer<typeof reviewBuildSchema>

export const relatedCardSchema = z.object({
  key: shortLabel,
  reason: shortLabel,
}).passthrough()
export type RelatedCard = z.infer<typeof relatedCardSchema>

export const criterionOutcomeSchema = z.object({
  given: nonEmptyText,
  when: nonEmptyText,
  expect: nonEmptyText,
  fails_if: nonEmptyText,
}).passthrough()
export type CriterionOutcome = z.infer<typeof criterionOutcomeSchema>

export const criterionSetupSchema = z.object({
  environment: nonEmptyText,
  role: shortLabel,
  data: nonEmptyText,
  equipment: nonEmptyText,
  steps: z.array(nonEmptyText),
}).passthrough()
export type CriterionSetup = z.infer<typeof criterionSetupSchema>

export function criterionMatcher(validIds: ReadonlySet<string>) {
  const alternatives = [...validIds].sort((a, b) => b.length - a.length)
    .map(id => id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  const pattern = new RegExp(`(?<![\\w-])(?:${alternatives.join('|')})(?![\\w-])`, 'g')
  return (text: string) => validIds.size ? [...new Set(text.match(pattern) ?? [])] : []
}

export const NO_CRITERIA_ID = 'no-criteria'

export const planCriterionSchema = z.object({
  source_kind: z.enum(['contract', 'listed', 'title', 'free_text', 'placeholder', 'inspector_found']).optional(),
  inspector_source: z.discriminatedUnion('location', [
    z.object({ location: z.literal('description'), quote: nonEmptyText }),
    z.object({
      location: z.literal('owner_decision'), quote: nonEmptyText,
      decision_number: shortLabel, comment_id: shortLabel,
    }),
  ]).optional(),
  criterion_id: shortLabel,
  outcome: criterionOutcomeSchema,
  method: shortLabel,
  setup: criterionSetupSchema,
  proof_required: nonEmptyText,
  reviewer: shortLabel,
  owner_reserved: nullableText,
  release_checks: z.array(nonEmptyText),
}).passthrough()
export type PlanCriterion = z.infer<typeof planCriterionSchema>

export const evidenceSourceSchema = z.object({
  kind: shortLabel,
  id: shortLabel,
  url: nullableUrl,
}).passthrough()
export type EvidenceSource = z.infer<typeof evidenceSourceSchema>

export const evidenceAccessSchema = z.object({
  status: z.enum(['available', 'inaccessible']),
  reason: nullableText,
}).passthrough().superRefine((value, ctx) => {
  if (value.status === 'inaccessible' && !value.reason) {
    ctx.addIssue({
      code: 'custom',
      path: ['reason'],
      message: 'Inaccessible evidence must record a reason',
    })
  }
})
export type EvidenceAccess = z.infer<typeof evidenceAccessSchema>

export const evidenceMediaSchema = z.object({
  kind: shortLabel,
  url: nullableUrl,
  caption: z.string().max(4000),
}).passthrough()
export type EvidenceMedia = z.infer<typeof evidenceMediaSchema>

export const findingBasisSchema = z.enum(['reported', 'independent'])
export type FindingBasis = z.infer<typeof findingBasisSchema>

export const evidenceItemSchema = z.object({
  evidence_id: shortLabel,
  criterion_ids: z.array(shortLabel),
  source: evidenceSourceSchema,
  captured_at: isoDateTime,
  environment: nonEmptyText,
  role: shortLabel,
  build_revision: shortLabel,
  reported_by: shortLabel,
  basis: findingBasisSchema.optional(),
  observation: z.string().max(12000).optional(),
  access: evidenceAccessSchema,
  media: z.array(evidenceMediaSchema),
}).passthrough()
export type EvidenceItem = z.infer<typeof evidenceItemSchema>

export const findingStates = [
  'pass',
  'fail',
  'missing',
  'not_generated',
  'inaccessible',
  'stale',
  'blocked',
  'substitute',
  'waived',
  'unknown',
] as const
export const findingStateSchema = z.enum(findingStates)
export type FindingState = z.infer<typeof findingStateSchema>

export const findingWaiverSchema = z.object({
  source: nonEmptyText,
  scope: nonEmptyText,
}).passthrough()
export type FindingWaiver = z.infer<typeof findingWaiverSchema>

export const reviewFindingSchema = z.object({
  criterion_id: shortLabel,
  state: findingStateSchema,
  basis: findingBasisSchema,
  verifier: shortLabel.nullable(),
  checked_at: isoDateTime.nullable(),
  evidence_ids: z.array(shortLabel),
  note: z.string().max(12000),
  waiver: findingWaiverSchema.nullable().optional(),
}).passthrough().superRefine((value, ctx) => {
  if (value.state === 'waived' && !value.waiver) {
    ctx.addIssue({
      code: 'custom',
      path: ['waiver'],
      message: 'Waived findings must include waiver source and scope',
    })
  }
  if (value.state !== 'waived' && value.waiver) {
    ctx.addIssue({
      code: 'custom',
      path: ['waiver'],
      message: 'Waiver details are allowed only when finding state is waived',
    })
  }
})
export type ReviewFinding = z.infer<typeof reviewFindingSchema>

export const recommendationActionSchema = z.enum([
  'accept',
  'return',
  'needs_owner',
  'gathering',
])
export type RecommendationAction = z.infer<typeof recommendationActionSchema>

export const reviewRecommendationSchema = z.object({
  action: recommendationActionSchema,
  destination: nullableText,
  eligible: z.boolean(),
  blockers: z.array(nonEmptyText),
  remaining_question: nullableText,
  intent: z.string().trim().min(1),
  unmet_criterion_ids: z.array(shortLabel),
}).passthrough().superRefine((value, ctx) => {
  if (value.eligible && value.destination === null) {
    ctx.addIssue({ code: 'custom', path: ['destination'], message: 'Eligible recommendations need a destination' })
  }
  if (value.eligible && value.blockers.length > 0) {
    ctx.addIssue({ code: 'custom', path: ['blockers'], message: 'Eligible recommendations cannot have blockers' })
  }
  if (value.eligible && value.action !== 'accept') {
    ctx.addIssue({
      code: 'custom',
      path: ['eligible'],
      message: 'Only accept recommendations can be marked batch-eligible',
    })
  }
  if (value.eligible && value.unmet_criterion_ids.length > 0) {
    ctx.addIssue({
      code: 'custom',
      path: ['unmet_criterion_ids'],
      message: 'Batch-eligible recommendations cannot list unmet criteria',
    })
  }
})
export type ReviewRecommendation = z.infer<typeof reviewRecommendationSchema>

export const tinSnipCaptionSchema = z.object({
  start_s: nonNegSeconds,
  end_s: nonNegSeconds,
  text: nonEmptyText,
}).passthrough().superRefine((value, ctx) => {
  if (value.end_s < value.start_s) {
    ctx.addIssue({
      code: 'custom',
      path: ['end_s'],
      message: 'Caption end_s must be greater than or equal to start_s',
    })
  }
})
export type TinSnipCaption = z.infer<typeof tinSnipCaptionSchema>

export const tinSnipChapterSchema = z.object({
  chapter_id: shortLabel,
  card_key: shortLabel,
  title: nonEmptyText,
  start_s: nonNegSeconds,
  end_s: nonNegSeconds,
  criterion_ids: z.array(shortLabel),
  open_question: nullableText,
}).passthrough().superRefine((value, ctx) => {
  if (value.end_s < value.start_s) {
    ctx.addIssue({
      code: 'custom',
      path: ['end_s'],
      message: 'Chapter end_s must be greater than or equal to start_s',
    })
  }
})
export type TinSnipChapter = z.infer<typeof tinSnipChapterSchema>

export const tinSnipSchema = z.object({
  snip_id: shortLabel,
  source_packet_version: shortLabel,
  media_url: nullableUrl,
  poster_url: nullableUrl,
  duration_s: nonNegSeconds,
  captions: z.array(tinSnipCaptionSchema),
  chapters: z.array(tinSnipChapterSchema).min(1),
}).passthrough()
export type TinSnip = z.infer<typeof tinSnipSchema>

export const ownerChoiceSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('ship'),
    destination: shortLabel,
  }).passthrough(),
  z.object({
    kind: z.literal('later'),
  }).passthrough(),
  z.object({
    kind: z.literal('more_evidence'),
    request_text: nonEmptyText,
    prefilled_from: nullableText,
    confirmed_at: isoDateTime,
  }).passthrough(),
  z.object({
    kind: z.literal('request_changes'),
    reason: nonEmptyText,
    confirmed_at: isoDateTime,
  }).passthrough(),
])
export type OwnerChoice = z.infer<typeof ownerChoiceSchema>

export const evidenceRequestResultSchema = z.object({
  evidence_ids: z.array(shortLabel),
  blocker: nullableText,
}).passthrough()
export type EvidenceRequestResult = z.infer<typeof evidenceRequestResultSchema>

export const evidenceRequestSchema = z.object({
  request_id: shortLabel,
  card_key: shortLabel,
  review_cycle_id: shortLabel,
  text: nonEmptyText,
  requested_at: isoDateTime,
  state: z.enum(['open', 'answered', 'blocked']),
  result: evidenceRequestResultSchema.nullable(),
}).passthrough().superRefine((value, ctx) => {
  if (value.state === 'open' && value.result !== null) {
    ctx.addIssue({ code: 'custom', path: ['result'], message: 'Open requests cannot have a result' })
  }
  if (value.state === 'answered' && value.result?.blocker) {
    ctx.addIssue({ code: 'custom', path: ['result', 'blocker'], message: 'Answered requests cannot have a blocker' })
  }
  if (value.state === 'answered' && (!value.result || value.result.evidence_ids.length === 0)) {
    ctx.addIssue({
      code: 'custom',
      path: ['result'],
      message: 'Answered evidence requests must reference at least one evidence item',
    })
  }
  if (value.state === 'blocked' && !value.result?.blocker) {
    ctx.addIssue({
      code: 'custom',
      path: ['result'],
      message: 'Blocked evidence requests must record a blocker',
    })
  }
})
export type EvidenceRequest = z.infer<typeof evidenceRequestSchema>

export const importKindSchema = z.enum(['live', 'inferred'])
export type ImportKind = z.infer<typeof importKindSchema>

function uniqueBy<K extends string>(key: K) {
  return (items: Record<K, string>[], ctx: z.RefinementCtx) => {
    const seen = new Set<string>()
    for (const [index, item] of items.entries()) {
      if (seen.has(item[key])) {
        ctx.addIssue({ code: 'custom', path: [index, key], message: `Duplicate ${key}: ${item[key]}` })
      }
      seen.add(item[key])
    }
  }
}

// Null denotes unknown text in a reconstructed revision. Parent assignment
// has its own state so a missing parent never becomes an inferred relationship.
export const designRevisionSchema = storedDesignContextSchema.omit({ amendment: true }).extend({
  initiative: hierarchyRefSchema,
  epic: hierarchyRefSchema,
  background: z.string().nullable(),
  broader_objective: z.string().nullable(),
  problem: z.string().nullable(),
  original_design_intent: z.string().nullable(),
  rationale: z.string().nullable(),
  acceptance_criteria: z.array(z.string()),
  verification_plan: verificationPlanSchema.nullable(),
  contract_version: nullableText,
  revision_id: nullableText,
  inferred: z.boolean(),
  source: nonEmptyText,
})
export type DesignRevision = z.infer<typeof designRevisionSchema>

export const designHistorySchema = z.object({
  schema: z.literal(DESIGN_CONTEXT_SCHEMA),
  original: designRevisionSchema,
  history_incomplete: z.boolean().optional(),
  amendments: z.array(cardAmendmentSchema.extend({ revision: designRevisionSchema, inferred: z.boolean() })),
  effective_revision: nullableText,
  effective_design_intent: z.string().nullable(),
}).passthrough()
export type DesignHistory = z.infer<typeof designHistorySchema>

/** A comment as it was read. The text itself is not kept, only whether it changed. */
export const commentMarkSchema = z.object({ id: z.string(), at: z.string(), hash: z.string() })
export type CommentMark = z.infer<typeof commentMarkSchema>

export function attachmentSentences(text: string, filename: string): string[] {
  const name = filename.trim().toLowerCase()
  if (!name) return []
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pattern = new RegExp('(?<![\\w.-])' + escaped + '(?![\\w-]|\\.\\w)', 'i')
  return text.split(/\r?\n|(?<=[.!?])\s+/).filter(part => pattern.test(part))
}

export const reviewPacketSchema = z.object({
  schema: z.literal(REVIEW_PACKET_SCHEMA),
  card_key: shortLabel,
  card_title: nonEmptyText,
  review_cycle_id: shortLabel,
  submission_evidence_id: shortLabel.optional(),
  submitted_at: isoDateTime.optional(),
  contract_version: nullableText,
  build: reviewBuildSchema,
  packet_version: shortLabel,
  assembled_at: isoDateTime,
  import_kind: importKindSchema,
  design_context: designHistorySchema.optional(),
  related_cards: z.array(relatedCardSchema).default([]),
  plan: z.array(planCriterionSchema).min(1).superRefine(uniqueBy('criterion_id')),
  evidence: z.array(evidenceItemSchema).superRefine(uniqueBy('evidence_id')),
  findings: z.array(reviewFindingSchema).superRefine(uniqueBy('criterion_id')),
  recommendation: reviewRecommendationSchema,
  tin_snip: tinSnipSchema.nullable().optional(),
  owner_choice: ownerChoiceSchema.nullable().default(null),
  playback_position_s: nonNegSeconds.default(0),
  evidence_requests: z.array(evidenceRequestSchema).superRefine(uniqueBy('request_id')).default([]),
  hold_comments: z.array(z.object({ captured_at: isoDateTime, observation: z.string() })).optional(),
  comment_marks: z.array(commentMarkSchema).optional(),
}).passthrough().superRefine((packet, ctx) => {
  for (const [index, request] of packet.evidence_requests.entries()) {
    for (const key of ['card_key', 'review_cycle_id'] as const) {
      if (request[key] !== packet[key]) {
        ctx.addIssue({
          code: 'custom',
          path: ['evidence_requests', index, key],
          message: `Request ${key} must match the packet`,
        })
      }
    }
  }
})
export type ReviewPacket = z.infer<typeof reviewPacketSchema>

export const reviewVerbSchema = z.enum(['Accept Review', 'Accept Final'])
export type ReviewVerb = z.infer<typeof reviewVerbSchema>

export const batchSelectionItemSchema = z.object({
  card_key: shortLabel,
  review_cycle_id: shortLabel,
  contract_version: nullableText,
  packet_version: shortLabel,
  build_revision: shortLabel,
  verb: reviewVerbSchema,
  destination: shortLabel,
}).passthrough()
export type BatchSelectionItem = z.infer<typeof batchSelectionItemSchema>

export const batchSelectionSchema = z.object({
  selection_id: shortLabel,
  snapshot_id: shortLabel,
  filter: z.record(z.unknown()).nullable(),
  items: z.array(batchSelectionItemSchema).superRefine(uniqueBy('card_key')),
}).passthrough()
export type BatchSelection = z.infer<typeof batchSelectionSchema>

export const approvalItemResultSchema = z.enum([
  'accepted',
  'skipped',
  'failed',
  'uncertain',
])
export type ApprovalItemResult = z.infer<typeof approvalItemResultSchema>

export const approvalItemSchema = z.object({
  card_key: shortLabel,
  review_cycle_id: shortLabel,
  verb: reviewVerbSchema,
  destination: shortLabel,
  result: approvalItemResultSchema,
  reason: nullableText,
  receipt: nullableText,
  read_back_at: isoDateTime.nullable(),
}).passthrough().superRefine((value, ctx) => {
  if (value.result !== 'accepted' && !value.reason) {
    ctx.addIssue({
      code: 'custom',
      path: ['reason'],
      message: `Approval result "${value.result}" must include a reason`,
    })
  }
})
export type ApprovalItem = z.infer<typeof approvalItemSchema>

export const approvalRecordSchema = z.object({
  operation_id: shortLabel,
  selection_id: shortLabel,
  approved_by: shortLabel,
  recommended_by: shortLabel,
  approved_at: isoDateTime,
  items: z.array(approvalItemSchema).superRefine(uniqueBy('card_key')),
}).passthrough().superRefine((value, ctx) => {
  if (value.approved_by === value.recommended_by) {
    ctx.addIssue({
      code: 'custom',
      path: ['approved_by'],
      message: 'Owner (approved_by) and Inspector (recommended_by) must be recorded as different actors',
    })
  }
})
export type ApprovalRecord = z.infer<typeof approvalRecordSchema>

export const queueCoverageSchema = z.object({
  complete: z.boolean(),
  expected: nonNegInt.nullable(),
  read: nonNegInt,
  reason: nullableText,
}).passthrough().superRefine((value, ctx) => {
  if (value.complete && value.expected !== null && value.read < value.expected) {
    ctx.addIssue({ code: 'custom', path: ['complete'], message: 'Queue coverage falls short of expected cards' })
  }
  if (!value.complete && !value.reason) {
    ctx.addIssue({
      code: 'custom',
      path: ['reason'],
      message: 'Incomplete queue coverage must record a reason',
    })
  }
})
export type QueueCoverage = z.infer<typeof queueCoverageSchema>

export const queueReportCountsSchema = z.object({
  found: nonNegInt,
  inaccessible: nonNegInt,
  incomplete: nonNegInt,
  stale: nonNegInt,
  failed: nonNegInt,
}).passthrough()
export type QueueReportCounts = z.infer<typeof queueReportCountsSchema>

export const queueReportCardSchema = z.object({
  card_key: shortLabel,
  card_title: nonEmptyText,
  review_cycle_id: nullableText,
  packet_version: nullableText,
  build_revision: nullableText,
  read_status: z.enum(['found', 'inaccessible', 'incomplete', 'stale', 'failed']),
  recommended_action: recommendationActionSchema.nullable(),
  destination: nullableText,
  eligible: z.boolean(),
  unmet_count: nonNegInt,
  error: nullableText,
}).passthrough().superRefine((card, ctx) => {
  if (card.read_status === 'failed' && card.error === null) {
    ctx.addIssue({ code: 'custom', path: ['error'], message: 'Failed reads must include an error' })
  }
  if (card.eligible && card.read_status !== 'found') {
    ctx.addIssue({ code: 'custom', path: ['eligible'], message: 'Only found cards can be eligible' })
  }
})
export type QueueReportCard = z.infer<typeof queueReportCardSchema>

export const queueReportSchema = z.object({
  snapshot_id: shortLabel,
  taken_at: isoDateTime,
  coverage: queueCoverageSchema,
  counts: queueReportCountsSchema,
  cards: z.array(queueReportCardSchema).superRefine(uniqueBy('card_key')),
}).passthrough()
export type QueueReport = z.infer<typeof queueReportSchema>

export const reviewPacketFixtureBundleSchema = z.object({
  schema: z.literal(REVIEW_PACKET_SCHEMA),
  packets: z.array(reviewPacketSchema).min(1),
  clips: z.array(tinSnipSchema),
  evidence_requests: z.array(evidenceRequestSchema),
  batch_selections: z.array(batchSelectionSchema),
  approval_records: z.array(approvalRecordSchema),
  queue_reports: z.array(queueReportSchema),
}).passthrough()
export type ReviewPacketFixtureBundle = z.infer<typeof reviewPacketFixtureBundleSchema>

export function isEvidenceStaleForBuild(
  evidence: Pick<EvidenceItem, 'build_revision'>,
  buildRevision: string,
): boolean {
  const expected = buildRevision.trim()
  if (!expected) return true
  return evidence.build_revision.trim() !== expected
}

export function isCriterionProven(packet: ReviewPacket, criterionId: string): boolean {
  const criterion = packet.plan.find(item => item.criterion_id === criterionId)
  if (!criterion) return false

  const finding = packet.findings.find(item => item.criterion_id === criterionId)
  if (!finding || finding.state !== 'pass' || finding.basis !== 'independent') {
    return false
  }

  if (finding.evidence_ids.length === 0) {
    return false
  }

  const evidenceById = new Map(packet.evidence.map(item => [item.evidence_id, item]))
  return finding.evidence_ids.every(id => {
    const item = evidenceById.get(id)
    if (!item || !item.criterion_ids.includes(criterionId) || item.access.status !== 'available') return false
    return !isEvidenceStaleForBuild(item, packet.build.revision)
  })
}

export function unmetCriteria(packet: ReviewPacket): PlanCriterion[] {
  return packet.plan.filter(criterion => !isCriterionProven(packet, criterion.criterion_id))
}

export function isPacketEligibleForBatch(packet: ReviewPacket): boolean {
  const { recommendation } = packet
  if (recommendation.action !== 'accept' || !recommendation.eligible) return false
  if (!recommendation.destination || recommendation.blockers.length > 0) return false
  if (recommendation.unmet_criterion_ids.length > 0) return false
  if (packet.plan.length === 0 || unmetCriteria(packet).length > 0) return false
  if (packet.plan.some(criterion => criterion.owner_reserved !== null)) return false
  if (packet.evidence_requests.some(req => req.state === 'open' || req.state === 'blocked')) {
    return false
  }
  return packet.owner_choice === null ||
    (packet.owner_choice.kind === 'ship' && packet.owner_choice.destination === recommendation.destination)
}

export const reviewQueueBuckets = ['needs_input', 'recommended', 'gathering'] as const
export const reviewQueueBucketSchema = z.enum(reviewQueueBuckets)
export type ReviewQueueBucket = z.infer<typeof reviewQueueBucketSchema>

export const skipPaths = ['later', 'more_evidence', 'request_changes'] as const
export const skipPathSchema = z.enum(skipPaths)
export type SkipPath = z.infer<typeof skipPathSchema>

export const reviewRecordKinds = ['live', 'isolated'] as const
export const reviewRecordKindSchema = z.enum(reviewRecordKinds)
export type ReviewRecordKind = z.infer<typeof reviewRecordKindSchema>

export const reviewerVerdictCurrencies = ['current', 'stale', 'missing'] as const
export const reviewerVerdictCurrencySchema = z.enum(reviewerVerdictCurrencies)
export type ReviewerVerdictCurrency = z.infer<typeof reviewerVerdictCurrencySchema>

export const COMMENT_ADDED_MESSAGE = 'A comment was added after this check.'

export const reviewerVerdictRefSchema = z.object({
  /** The comments on the card when Inspector read it. */
  comments_read: z.array(commentMarkSchema).optional(),
  problem: z.string().trim().min(1).optional(),
  asked_for: z.string().trim().min(1).optional(),
  owner_note: z.unknown().optional(),
  topic: z.string().trim().min(1).optional(),
  line: z.string().trim().min(1).optional(),
  card_kind: z.enum(['visual', 'hard', 'simple']).optional(),
  short_reading: z.boolean().optional(),
  review_cycle_id: shortLabel,
  packet_version: shortLabel,
  recommendation: reviewRecommendationSchema,
  logged_at: isoDateTime,
}).passthrough()
export type ReviewerVerdictRef = z.infer<typeof reviewerVerdictRefSchema>

type CommentedPacket = Pick<ReviewPacket, 'review_cycle_id' | 'packet_version' | 'comment_marks'>
type CommentedVerdict = Pick<ReviewerVerdictRef, 'review_cycle_id' | 'packet_version' | 'comments_read'> & { logged_at?: string }

/** Whether a comment was added or edited after Inspector read the card for this result. */
export function commentAddedSince(packet: CommentedPacket, verdict: CommentedVerdict): boolean {
  const comments = packet.comment_marks ?? []
  const read = verdict.comments_read
  // Results saved before comments were recorded only have their own time.
  if (!read) return comments.some(comment => Date.parse(comment.at) > Date.parse(verdict.logged_at ?? ''))
  const newest = Math.max(-Infinity, ...read.map(comment => Date.parse(comment.at)))
  return comments.some(comment => {
    const seen = read.find(item => item.id === comment.id)
    // An unknown older comment was outside the part of the history that was read.
    return seen ? seen.hash !== comment.hash : Date.parse(comment.at) > newest
  })
}

export function reviewerVerdictCurrency(
  packet: CommentedPacket,
  verdict: CommentedVerdict | null,
): ReviewerVerdictCurrency {
  if (!verdict) return 'missing'
  if (verdict.review_cycle_id !== packet.review_cycle_id) return 'stale'
  if (verdict.packet_version !== packet.packet_version || commentAddedSince(packet, verdict)) return 'stale'
  return 'current'
}

const gatheringFindingStates = new Set<FindingState>([
  'missing',
  'not_generated',
  'inaccessible',
  'stale',
  'blocked',
  'unknown',
])

function packetNeedsOwnerInput(packet: ReviewPacket): boolean {
  if (packet.recommendation.action === 'needs_owner' || packet.recommendation.action === 'return') {
    return true
  }
  if (packet.plan.some(criterion => criterion.owner_reserved !== null)) return true
  if (packet.findings.some(finding => finding.state === 'waived' || finding.state === 'substitute' || finding.state === 'fail')) {
    return true
  }
  if (packet.evidence_requests.some(request => request.state === 'blocked')) return true
  if (packet.owner_choice && packet.owner_choice.kind !== 'ship') return true
  return false
}

function packetIsGathering(packet: ReviewPacket): boolean {
  if (packet.recommendation.action === 'gathering') return true
  if (packet.evidence_requests.some(request => request.state === 'open')) return true
  if (packet.findings.some(finding => gatheringFindingStates.has(finding.state))) return true
  if (packet.findings.some(finding => finding.state === 'pass' && finding.basis === 'reported')) return true
  return unmetCriteria(packet).length > 0 && !packetNeedsOwnerInput(packet)
}

/**
 * One ranking rule for list, counts and eligibility. A worker pass never
 * qualifies. A verdict for another review cycle or packet version is stale
 * and cannot land in recommended.
 */
export function rankReviewQueueCard(input: {
  packet: ReviewPacket | null
  readStatus: QueueReportCard['read_status']
  verdict: ReviewerVerdictRef | null
  hold?: string | null
}): {
  bucket: ReviewQueueBucket
  eligible: boolean
  destination: string | null
  verdict_currency: ReviewerVerdictCurrency
} {
  const hold = input.hold?.trim() || null
  if (!input.packet || input.readStatus !== 'found') {
    return {
      bucket: input.readStatus === 'incomplete' || input.readStatus === 'stale' ? 'gathering' : 'needs_input',
      eligible: false,
      destination: null,
      verdict_currency: 'missing',
    }
  }

  const packet = input.packet
  const currency = reviewerVerdictCurrency(packet, input.verdict)
  const currentPositive = currency === 'current'
    && input.verdict?.recommendation.action === 'accept'
    && input.verdict.recommendation.eligible === true
    && Boolean(input.verdict.recommendation.destination)

  if (hold || packetNeedsOwnerInput(packet)) {
    return {
      bucket: 'needs_input',
      eligible: false,
      destination: packet.recommendation.destination,
      verdict_currency: currency,
    }
  }

  if (currency !== 'current' || packetIsGathering(packet) || !currentPositive) {
    const gathering = currency !== 'current' || packetIsGathering(packet) || packet.recommendation.action === 'gathering'
    return {
      bucket: gathering ? 'gathering' : 'needs_input',
      eligible: false,
      destination: packet.recommendation.destination,
      verdict_currency: currency,
    }
  }

  const eligible = isPacketEligibleForBatch(packet) && currentPositive
  if (!eligible) {
    return {
      bucket: packetIsGathering(packet) ? 'gathering' : 'needs_input',
      eligible: false,
      destination: packet.recommendation.destination,
      verdict_currency: currency,
    }
  }

  return {
    bucket: 'recommended',
    eligible: true,
    destination: packet.recommendation.destination,
    verdict_currency: currency,
  }
}
