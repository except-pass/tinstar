import { z } from 'zod'
import {
  evidenceItemSchema,
  evidenceRequestSchema,
  findingBasisSchema,
  findingStates,
  findingWaiverSchema,
  planCriterionSchema,
  reviewFindingSchema,
  reviewPacketSchema,
  reviewRecommendationSchema,
  type EvidenceItem,
  type EvidenceRequest,
  type PlanCriterion,
  type ReviewFinding,
  type ReviewPacket,
  type ReviewRecommendation,
} from '../../../shared/reviewPacket'

export const INSPECTOR_VERDICT_SCHEMA = 'tinstar.inspector-verdict.v1' as const
export const INSPECTOR_PLAYBOOK_SCHEMA = 'tinstar.inspector-playbook.v1' as const

export interface RawWorkComment {
  criterion_ids?: string[]
  id: string
  body?: string
  created_at: string
  updated_at?: string
  author_id?: string
}

export interface RawStatusChange {
  id?: string
  created_at: string
  author_id?: string
  field: string
  from: string | null
  to: string | null
}

export interface RawCardLink {
  criterion_ids?: string[]
  id?: string
  type_id?: string
  type?: string
  label?: string
  direction?: string
  target_key?: string
}

export interface RawWorkCardRecord {
  outcome?: string
  card: {
    id: string
    issue_id?: string
    key?: string
    name?: string
    status?: string
    owner?: string | null
    area?: string | null
    labels?: string[]
    url?: string
    description?: string | null
    last_edited_time?: string
    flagged?: boolean
    waiting_for?: string | null
    links?: RawCardLink[]
    source?: {
      provider?: string
      displayKey?: string
      synthetic?: boolean
    }
    properties?: Record<string, { value?: unknown } | undefined>
    [key: string]: unknown
  }
  comments?: RawWorkComment[]
  more_comments?: boolean
  changelog?: RawStatusChange[]
  implementation_contract?: {
    next_offset?: number | null
    outcome?: string
    chunks?: Array<{ index?: number; text: string }>
    verification_plan?: unknown
    created_at?: string
    approved_at?: string
    updated_at?: string
    criterion_changed_at?: Record<string, string | null>
    manifest?: {
      version?: string
      hash?: string
      revision_id?: string
      previous_hash?: string | null
      created_at?: string
      approved_at?: string
      updated_at?: string
    }
  }
  pull_requests?: Array<{ url: string; status?: string; head?: string }>
  warnings?: string[]
  message?: string
}

export type EpisodeOwnerAction =
  | 'Accept Review'
  | 'Accept Final'
  | 'Reject Review'
  | 'Routing Move'
  | 'Unknown'

export type OwnerProvenanceSource =
  | 'owner-chatgpt'
  | 'owner-decision'
  | 'owner-comment'
  | 'firstmate-relay'
  | 'unknown'

export type EpisodeInterpretation =
  | 'pass'
  | 'bounded_pass'
  | 'split_scope'
  | 'waiver'
  | 'exception'
  | 'substitute'
  | 'administrative'
  | 'scope_failure'
  | 'missing_proof'
  | 'failed_step'
  | 'routing_exclusion'
  | 'unknown'

export interface EpisodeAsOfInput {
  cardOwner?: string | null
  cardKey: string
  cardTitle: string
  productScope: string
  labels: string[]
  description: string
  contractIncomplete?: boolean
  contractText: string | null
  verificationPlan: PlanCriterion[]
  priorComments: RawWorkComment[]
  commentsComplete: boolean
  linkedUrls: string[]
  buildRevision: string | null
  submittedAt: string | null
  submittedBy: string | null
  submissionReason: string | null
  submissionEvidence: string | null
  asOfTime: string
}

export interface EpisodeGroundTruth {
  action: EpisodeOwnerAction
  ownerSource: OwnerProvenanceSource
  commentId: string | null
  decidedAt: string | null
  reason: string | null
  interpretation: EpisodeInterpretation
}

export interface EpisodeScopeMarkers {
  splitScope: boolean
  waived: boolean
  superseded: boolean
  hasException: boolean
  hasTimeoutOrFailedStep: boolean
  hasProductionHold: boolean
}

export interface ReviewEpisode {
  episodeId: string
  cardId: string
  cardKey: string
  cardTitle: string
  sourceUrl: string | null
  productScope: string
  relatedKeys: string[]
  episodeDate: string
  reconstructable: boolean
  unreconstructableReason: string | null
  excluded: boolean
  exclusionReason: string | null
  isTeachingCase: boolean
  asOfInput: EpisodeAsOfInput
  groundTruth: EpisodeGroundTruth | null
  postDecisionComments: RawWorkComment[]
  markers: EpisodeScopeMarkers
}

export const playbookRuleTypeSchema = z.enum([
  'rule',
  'exception_candidate',
  'waiver_notice',
])
export type PlaybookRuleType = z.infer<typeof playbookRuleTypeSchema>

export const playbookStatusSchema = z.enum(['active', 'candidate', 'retired'])
export type PlaybookStatus = z.infer<typeof playbookStatusSchema>

export const playbookEntrySchema = z.object({
  id: z.string().trim().min(1).max(128),
  version: z.number().int().min(1),
  ruleType: playbookRuleTypeSchema,
  status: playbookStatusSchema,
  productScope: z.string().trim().min(1).max(128),
  effectiveFrom: z.string().datetime({ offset: true }),
  retiredAt: z.string().datetime({ offset: true }).nullable(),
  retirementReason: z.string().trim().min(1).max(500).nullable(),
  summary: z.string().trim().min(1).max(500),
  guidance: z.string().trim().min(1).max(4000),
  sourceLinks: z.array(z.string().trim().min(1).max(2048)).min(1),
  precedence: z.number().int().min(0).max(1000),
  conflictsWith: z.array(z.string().trim().min(1).max(128)).default([]),
  ownerConfirmed: z.boolean(),
  ownerConfirmationRef: z.string().trim().min(1).max(500).nullable(),
  grantFutureAuthority: z.boolean(),
  keywords: z.array(z.string().trim().min(1).max(64)).default([]),
})
export type PlaybookEntry = z.infer<typeof playbookEntrySchema>

export const playbookStoreSchema = z.object({
  schema: z.literal(INSPECTOR_PLAYBOOK_SCHEMA),
  version: z.number().int().min(1),
  updatedAt: z.string().datetime({ offset: true }),
  entries: z.array(playbookEntrySchema),
})
export type PlaybookStore = z.infer<typeof playbookStoreSchema>

export const falsifyingCheckResultSchema = z.enum([
  'confirmed_true',
  'falsified',
  'missing_proof',
  'inaccessible',
  'browser_unavailable',
  'blocked',
  'stale',
  'waived',
  'owner_reserved',
  'background_context',
])
export type FalsifyingCheckResult = z.infer<typeof falsifyingCheckResultSchema>

export const inspectorFindingStateSchema = z.enum([...findingStates, 'context'])
export type InspectorFindingState = z.infer<typeof inspectorFindingStateSchema>

export const inspectorFindingSchema = z.object({
  criterion_id: z.string().trim().min(1).max(256),
  state: inspectorFindingStateSchema,
  basis: findingBasisSchema,
  verifier: z.string().trim().min(1).max(256).nullable(),
  checked_at: z.string().datetime({ offset: true }).nullable(),
  evidence_ids: z.array(z.string().trim().min(1).max(256)),
  note: z.string().max(12000),
  remaining_gap: z.string().trim().min(1).max(1000).nullable().optional(),
  owner_decision_ref: z.string().trim().min(1).max(128).nullable().optional(),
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
export type InspectorFinding = z.infer<typeof inspectorFindingSchema>

export const falsifyingCheckSchema = z.object({
  criterion_id: z.string().trim().min(1).max(128),
  hypothesis: z.string().trim().min(1).max(2000),
  check_attempted: z.string().trim().min(1).max(2000),
  result: falsifyingCheckResultSchema,
  evidence_ids: z.array(z.string().trim().min(1).max(128)).default([]),
  note: z.string().max(2000).default(''),
})
export type FalsifyingCheck = z.infer<typeof falsifyingCheckSchema>

export const conflictingCommentSchema = z.object({
  comment_id: z.string().trim().min(1).max(128),
  created_at: z.string().trim().min(1).max(64),
  summary: z.string().trim().min(1).max(1000),
  cancels_recommendation: z.boolean(),
})
export type ConflictingCommentFinding = z.infer<typeof conflictingCommentSchema>

export const unavailableSourceSchema = z.object({
  source: z.string().trim().min(1).max(256),
  reason: z.string().trim().min(1).max(1000),
  blocked_action: z.string().trim().min(1).max(500),
})
export type UnavailableSourceNotice = z.infer<typeof unavailableSourceSchema>

export const proofLinkSchema = z.object({
  label: z.string().trim().min(1).max(256),
  url: z.string().trim().min(1).max(2048),
  kind: z.string().trim().min(1).max(64),
})
export type ProofLink = z.infer<typeof proofLinkSchema>

export const proposedVerbSchema = z.enum([
  'Accept Review',
  'Accept Final',
  'Reject Review',
  'Hold / Needs Owner',
  'Gather Evidence',
  'Exclude (Routing)',
  'Not Reviewed',
])
export type ProposedVerb = z.infer<typeof proposedVerbSchema>

export const exceptionRecordSchema = z.object({
  needed: z.boolean(),
  key_question: z.string().trim().min(1).max(1000).nullable(),
  comparison: z.object({
    owner: z.object({
      text: z.string().min(1),
      day: z.string().min(1),
      recorder: z.string().min(1),
    }),
    what_was_done: z.string().min(1),
  }).optional(),
  relevant_evidence: z.array(z.string().trim().min(1).max(500)).default([]),
  proposed_next_action: z.string().trim().min(1).max(1000).nullable(),
})
export type ExceptionRecord = z.infer<typeof exceptionRecordSchema>

export const unansweredOwnerQuestionSchema = z.object({
  exact_words: z.string().trim().min(1).max(2000),
  stands_in: z.string().trim().min(1).max(256),
})
export type UnansweredOwnerQuestion = z.infer<typeof unansweredOwnerQuestionSchema>

export const oddNumbersSchema = z.object({
  numbers_quoted: z.string().trim().min(1).max(500),
  why_they_do_not_fit: z.string().trim().min(1).max(1000),
  question_to_the_team: z.string().trim().min(1).max(500),
})
export type OddNumbers = z.infer<typeof oddNumbersSchema>

export const ownerDecisionSchema = z.object({
  question: z.string().trim().min(1).max(500),
  on_yes: z.string().trim().min(1).max(300),
  on_no: z.string().trim().min(1).max(300),
  recommendation: z.string().trim().min(1).max(300),
})
export type OwnerDecision = z.infer<typeof ownerDecisionSchema>

export const ownerNoteSchema = z.object({
  asked_for: z.string().trim().min(1).max(500),
  got: z.string().trim().min(1).max(500),
  not_perfect: z.string().trim().min(1).max(500).nullable().default(null),
  question: z.string().trim().min(1).max(500).nullable(),
  more: z.string().trim().min(1).max(2000).nullable().default(null),
  blocker: z.string().trim().min(1).max(600).nullable().default(null),
  owner_decision: ownerDecisionSchema.nullable().default(null),
  agent_notes: z.string().max(4000).default(''),
  unanswered_owner_question: unansweredOwnerQuestionSchema.nullable().default(null),
  odd_numbers: oddNumbersSchema.nullable().default(null),
  team_question: z.string().trim().min(1).max(500).nullable().default(null),
  ask_in_one_sentence: z.string().trim().min(1).max(500),
  reader_failed: z.boolean().default(false),
  reader_answer: z.object({
    asked_for: z.string(),
    asked_of_owner: z.string(),
    on_yes: z.string(),
    owner_is_asked: z.boolean(),
  }).nullable().default(null),
  comments_cut: z.number().int().nonnegative().default(0),
})
export type OwnerNote = z.infer<typeof ownerNoteSchema>

export const inspectorVerdictSchema = z.object({
  schema: z.literal(INSPECTOR_VERDICT_SCHEMA),
  // Earlier saved verdicts predate the judged plan and per-card accounting.
  plan: z.array(planCriterionSchema).optional(),
  owner_note: ownerNoteSchema.optional(),
  owner_note_reader_failed: z.boolean().optional(),
  problem: z.string().trim().min(1).max(200).optional(),
  problem_quote: z.string().trim().min(1).max(12000).optional(),
  asked_for: z.string().trim().min(1).max(200).optional(),
  asked_for_quote: z.string().trim().min(1).max(12000).optional(),
  judging_passes: z.union([z.literal(1), z.literal(2)]).optional(),
  model_calls: z.number().int().positive().optional(),
  elapsed_seconds: z.number().nonnegative().optional(),
  card_key: z.string().trim().min(1).max(128),
  review_cycle_id: z.string().trim().min(1).max(128),
  recommendation: reviewRecommendationSchema,
  proposed_verb: proposedVerbSchema,
  proposed_next_status: z.string().trim().min(1).max(128),
  short_reason: z.string().trim().min(1).max(1000),
  exact_consequence: z.string().trim().min(1).max(1000),
  proof_links: z.array(proofLinkSchema),
  falsifying_tests: z.array(falsifyingCheckSchema),
  findings: z.array(inspectorFindingSchema),
  omitted_criteria_caught: z.array(z.string().trim().min(1).max(500)).default([]),
  limits_named_by_reviewer: z.array(z.object({
    criterion_id: z.string().trim().min(1).max(256),
    sentences: z.array(z.string().trim().min(1).max(2000)).min(1),
  })).default([]).optional(),
  relied_owner_decisions: z.array(z.object({
    criterion_id: z.string().trim().min(1).max(256),
    number: z.string().trim().min(1).max(64),
    date: z.string().trim().min(1).max(128),
    recorded_by: z.string().trim().min(1).max(256).optional(),
    quote: z.string().trim().min(1).max(2000).optional(),
  })).default([]).optional(),
  conflicting_comments: z.array(conflictingCommentSchema).default([]),
  unavailable_sources: z.array(unavailableSourceSchema).default([]),
  effort_saved_estimate: z.string().trim().min(1).max(256),
  doubt: z.boolean().default(false),
  open_question: z.string().trim().min(1).max(1000).nullable().default(null),
  exception_record: exceptionRecordSchema,
  evidence_request_resolution: z.object({
    request_id: z.string().trim().min(1).max(128),
    state: z.enum(['answered', 'blocked']),
    evidence_ids: z.array(z.string().trim().min(1).max(128)),
    blocker: z.string().trim().min(1).max(1000).nullable(),
  }).nullable().default(null),
  model_draft: z.record(z.unknown()).optional(),
  playbook_refs_used: z.array(z.string().trim().min(1).max(128)).default([]),
  prompt_injection_detected: z.boolean().default(false),
  logged_at: z.string().datetime({ offset: true }),
  model: z.string().trim().min(1).max(128),
  sandbox: z.literal('read-only'),
})
export type InspectorVerdict = z.infer<typeof inspectorVerdictSchema>

export interface OpenedImageAttachment {
  attachmentId: string
  number: number
  filename: string
  createdAt: string | null
  mimeType: string
  bytes: number
  path: string
  evidenceId: string
}

export interface OpenedTextAttachment {
  attachmentId: string
  number: number
  filename: string
  createdAt: string | null
  author: string | null
  bytes: number
  totalChars: number
  shownChars: number
  truncatedNotice: string | null
  content: string
  evidenceId: string
}

export interface RecordedOwnerDecision {
  number: string
  date: string
  chosen_option: string | null
  owner_words: string
  comment_id: string
  comment_link?: string
}

export interface RelayedOwnerAnswer {
  quote_index?: number
  comment_id: string
  date: string
  recorder: string
  raw_quote: string
  decision_id?: string | null
  decision_card?: string | null
  chosen_option?: string | null
  source_kind?: 'answer_decision' | 'comment'
  withdrawn?: boolean
  overtaken?: boolean
  comment_date?: string
  raw_note?: string
}

export type RelayedAnswerEvaluation =
  | { status: 'counts'; laterNotes?: Array<{ date: string | null; recorder: string; text: string }> }
  | { status: 'replaced'; replacedByDate: string; replacedByNumber?: string | null }
  | { status: 'contradicted'; otherText: string; otherDate?: string | null; otherRecorder?: string | null; otherCommentId?: string | null }
  | { status: 'no_quote' }
  | { status: 'no_date' }

export interface ReviewerPacketContext {
  packet: ReviewPacket
  cardId?: string | null
  cardOwner?: string | null
  cardUrl?: string | null
  cardLinks?: RawCardLink[]
  cardDescription?: string | null
  contractIncomplete?: boolean
  contractText?: string | null
  attachedImages?: OpenedImageAttachment[]
  attachedTextFiles?: OpenedTextAttachment[]
  videoRecordingCount?: number
  pictureSelectionSummary?: string | null
  recordingNotes?: string | null
  unopenedLinkedCards?: string[]
  submitterAuthorId?: string | null
  flagged?: boolean
  submittedAt?: string | null
  recentComments?: RawWorkComment[]
  commentsComplete?: boolean
  playbookLessons?: PlaybookEntry[]
  relatedExamples?: Array<{
    card_key: string
    product_scope: string
    action: EpisodeOwnerAction
    interpretation: EpisodeInterpretation
    summary: string
  }>
  sourceAvailability?: {
    browserAllowedToday: boolean
    externalCheckerAvailable: boolean
    labQueueAvailable: boolean
    attachmentsServerAvailable?: boolean
  }
}

export interface BlindReplayCaseResult {
  episodeId: string
  cardKey: string
  productScope: string
  episodeDate: string
  splitBucket: 'teaching' | 'related_to_teaching' | 'held_out'
  isTeachingCase?: boolean
  reconstructable: boolean
  unreconstructableReason: string | null
  groundTruthAction: EpisodeOwnerAction | null
  groundTruthInterpretation: EpisodeInterpretation | null
  predictedAction: ReviewRecommendation['action'] | null
  predictedVerb: ProposedVerb | null
  outcomeCategory:
    | 'correct_accept'
    | 'correct_return'
    | 'wrong_accept'
    | 'unnecessary_return'
    | 'abstention'
    | 'not_reviewed'
    | 'missed_critical_defect'
    | 'unreconstructable'
    | 'excluded_teaching'
  defectCategory: string | null
  notes: string
}

export interface RelatedToTeachingMetrics {
  totalCount: number
  evaluatedCount: number
  notReviewedCount: number
  unreconstructableCount: number
  correctAccepts: number
  correctReturns: number
  wrongAccepts: number
  unnecessaryReturns: number
  abstentions: number
  missedCriticalDefects: number
  missedCriticalByCategory: Record<string, number>
}

export interface BlindReplayMetrics {
  totalEpisodes: number
  teachingExcludedCount: number
  heldOutEvaluatedCount: number
  unreconstructableCount: number
  correctAccepts: number
  correctReturns: number
  wrongAccepts: number
  unnecessaryReturns: number
  abstentions: number
  notReviewedCount: number
  missedCriticalDefects: number
  missedCriticalByCategory: Record<string, number>
  accuracySupported: boolean
  accuracyStatement: string
  relatedToTeachingMetrics?: RelatedToTeachingMetrics
}

export interface BlindReplayReport {
  generatedAt: string
  splitPolicy: {
    byRelatedWork: true
    byDateCutoff: string | null
    teachingKeysExcludedFromHeldOut: string[]
  }
  metrics: BlindReplayMetrics
  unreconstructableCases: Array<{ cardKey: string; episodeId: string; reason: string }>
  cases: BlindReplayCaseResult[]
}

export interface QueueAuditCardLine extends Pick<InspectorVerdict,
  'plan' | 'model_calls' | 'elapsed_seconds' | 'judging_passes' | 'problem' | 'problem_quote' | 'asked_for' | 'asked_for_quote'
> {
  card_key: string
  card_title: string
  source_url: string
  read_status: 'found' | 'inaccessible' | 'incomplete' | 'stale' | 'failed'
  proposed_verb: ProposedVerb | 'Unavailable'
  proposed_next_status: string | null
  batch_eligible: boolean
  short_reason: string
  owner_note?: OwnerNote
  owner_note_reader_failed?: boolean
  exact_consequence: string
  proof_links: ProofLink[]
  effort_saved_estimate: string
  awaiting_short: boolean
  exception_question: string | null
  proposed_next_action: string | null
  conflicting_comments: ConflictingCommentFinding[]
  unavailable_sources: UnavailableSourceNotice[]
  background_context?: Array<{ criterion_id: string; reason: string }>
  limits_named_by_reviewer?: Array<{ criterion_id: string; sentences: string[] }>
  relied_owner_decisions?: Array<{
    criterion_id: string
    number: string
    date: string
    recorded_by?: string
    quote?: string
  }>
}

export interface QueueAuditReport {
  snapshot_id: string
  taken_at: string
  total_cards_accounted: number
  counts: {
    accept_final: number
    accept_review: number
    batch_eligible: number
    exceptions_awaiting_short: number
    return_to_worker: number
    gathering: number
    needs_owner: number
    routing_excluded: number
    read_failed_or_unavailable: number
    not_reviewed: number
    cancelled_by_conflicting_comment: number
    quota_not_reviewed: number
  }
  unavailable_sources: UnavailableSourceNotice[]
  cards: QueueAuditCardLine[]
}

export {
  evidenceItemSchema,
  evidenceRequestSchema,
  planCriterionSchema,
  reviewFindingSchema,
  reviewPacketSchema,
  reviewRecommendationSchema,
  type EvidenceItem,
  type EvidenceRequest,
  type PlanCriterion,
  type ReviewFinding,
  type ReviewPacket,
  type ReviewRecommendation,
}
