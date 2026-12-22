import { z } from 'zod'

export const REVIEW_PACKET_SCHEMA = 'tinstar.review-packet.v1' as const

const nonEmptyText = z.string().trim().min(1).max(12000)
const shortLabel = z.string().trim().min(1).max(256)
const isoDateTime = z.string().datetime({ offset: true })
const nullableText = z.string().trim().min(1).max(12000).nullable()
const nonNegSeconds = z.number().finite().min(0)
const nonNegInt = z.number().int().min(0)

export const reviewBuildSchema = z.object({
  kind: shortLabel,
  revision: shortLabel,
  url: nullableText.optional().default(null),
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

export const planCriterionSchema = z.object({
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
  url: nullableText,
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
  url: nullableText,
  caption: z.string().max(4000),
}).passthrough()
export type EvidenceMedia = z.infer<typeof evidenceMediaSchema>

export const evidenceItemSchema = z.object({
  evidence_id: shortLabel,
  criterion_ids: z.array(shortLabel),
  source: evidenceSourceSchema,
  captured_at: isoDateTime,
  environment: nonEmptyText,
  role: shortLabel,
  build_revision: shortLabel,
  reported_by: shortLabel,
  access: evidenceAccessSchema,
  media: z.array(evidenceMediaSchema),
}).passthrough()
export type EvidenceItem = z.infer<typeof evidenceItemSchema>

export const findingStates = [
  'pass',
  'fail',
  'missing',
  'inaccessible',
  'stale',
  'blocked',
  'substitute',
  'waived',
  'unknown',
] as const
export const findingStateSchema = z.enum(findingStates)
export type FindingState = z.infer<typeof findingStateSchema>

export const findingBasisSchema = z.enum(['reported', 'independent'])
export type FindingBasis = z.infer<typeof findingBasisSchema>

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
  intent: nonEmptyText,
  unmet_criterion_ids: z.array(shortLabel),
}).passthrough().superRefine((value, ctx) => {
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
  media_url: nullableText,
  poster_url: nullableText,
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
    position_s: nonNegSeconds,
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

export const reviewPacketSchema = z.object({
  schema: z.literal(REVIEW_PACKET_SCHEMA),
  card_key: shortLabel,
  card_title: nonEmptyText,
  review_cycle_id: shortLabel,
  contract_version: nullableText,
  build: reviewBuildSchema,
  deliverable: nullableText.optional(),
  packet_version: shortLabel,
  assembled_at: isoDateTime,
  import_kind: importKindSchema,
  related_cards: z.array(relatedCardSchema).default([]),
  plan: z.array(planCriterionSchema).min(1),
  evidence: z.array(evidenceItemSchema),
  findings: z.array(reviewFindingSchema),
  recommendation: reviewRecommendationSchema,
  tin_snip: tinSnipSchema.nullable().optional(),
  owner_choice: ownerChoiceSchema.nullable().default(null),
  playback_position_s: nonNegSeconds.default(0),
  evidence_requests: z.array(evidenceRequestSchema).default([]),
}).passthrough().superRefine((packet, ctx) => {
  const planIds = new Set<string>()
  for (const [index, criterion] of packet.plan.entries()) {
    if (planIds.has(criterion.criterion_id)) {
      ctx.addIssue({
        code: 'custom',
        path: ['plan', index, 'criterion_id'],
        message: `Duplicate criterion_id in plan: ${criterion.criterion_id}`,
      })
    }
    planIds.add(criterion.criterion_id)
  }

  const evidenceIds = new Set<string>()
  for (const [index, item] of packet.evidence.entries()) {
    if (evidenceIds.has(item.evidence_id)) {
      ctx.addIssue({
        code: 'custom',
        path: ['evidence', index, 'evidence_id'],
        message: `Duplicate evidence_id in packet: ${item.evidence_id}`,
      })
    }
    evidenceIds.add(item.evidence_id)
  }

  const findingIds = new Set<string>()
  for (const [index, finding] of packet.findings.entries()) {
    if (!planIds.has(finding.criterion_id)) {
      ctx.addIssue({
        code: 'custom',
        path: ['findings', index, 'criterion_id'],
        message: `Finding references unknown criterion_id: ${finding.criterion_id}`,
      })
    }
    if (findingIds.has(finding.criterion_id)) {
      ctx.addIssue({
        code: 'custom',
        path: ['findings', index, 'criterion_id'],
        message: `Duplicate finding for criterion_id: ${finding.criterion_id}`,
      })
    }
    findingIds.add(finding.criterion_id)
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
  filter: z.union([z.string(), z.record(z.unknown())]).nullable(),
  items: z.array(batchSelectionItemSchema),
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
  items: z.array(approvalItemSchema),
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
  failed: nonNegInt.optional().default(0),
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
}).passthrough()
export type QueueReportCard = z.infer<typeof queueReportCardSchema>

export const queueReportSchema = z.object({
  snapshot_id: shortLabel,
  taken_at: isoDateTime,
  coverage: queueCoverageSchema,
  counts: queueReportCountsSchema,
  cards: z.array(queueReportCardSchema),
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

/** Returns true when evidence was captured against a different build revision. */
export function isEvidenceStaleForBuild(
  evidence: Pick<EvidenceItem, 'build_revision'>,
  buildRevision: string,
): boolean {
  const expected = buildRevision.trim()
  if (!expected) return true
  return evidence.build_revision !== expected
}

/**
 * A criterion counts as proven only when an independent pass exists and every
 * linked evidence item is available and matches the packet's current build.
 * Worker-reported passes, waivers, substitutes, stale, missing, blocked,
 * inaccessible, and unknown states never count as proven.
 */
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
    if (!item || item.access.status !== 'available') return false
    return !isEvidenceStaleForBuild(item, packet.build.revision)
  })
}

/** Returns planned criteria that are not yet independently proven for the current build. */
export function unmetCriteria(packet: ReviewPacket): PlanCriterion[] {
  return packet.plan.filter(criterion => !isCriterionProven(packet, criterion.criterion_id))
}

/**
 * A packet is eligible for batch selection only when the Inspector recommends
 * accept, marks it eligible with no blockers or unmet criteria, no criterion is
 * reserved solely for the owner, no evidence request is open or blocked, and
 * the owner has not staged a Skip disposition.
 */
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
  if (packet.owner_choice && packet.owner_choice.kind !== 'ship') {
    return false
  }
  return true
}
