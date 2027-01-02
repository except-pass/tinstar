import { z } from 'zod'
import { packetPresentationOverlaySchema } from '../tinsnips/presentation'
import { ownerDecisionSchema } from './ownerDecision'
import {
  commentMarkSchema,
  approvalItemResultSchema,
  approvalRecordSchema,
  batchSelectionItemSchema,
  batchSelectionSchema,
  evidenceRequestSchema,
  findingStateSchema,
  queueCoverageSchema,
  reviewPacketSchema,
  reviewFindingSchema,
  reviewQueueBucketSchema,
  reviewRecordKindSchema,
  reviewerVerdictCurrencySchema,
  reviewerVerdictRefSchema,
  reviewVerbSchema,
  skipPathSchema,
  tinSnipCaptionSchema,
  type ApprovalRecord,
  type BatchSelection,
  type ReviewPacket,
} from './reviewPacket'

export const TINSNIPS_API_SCHEMA = 'tinstar.tinsnips-api.v1' as const
export const TINSNIPS_API_BASE = '/api/tinsnips' as const
export const LIVE_ACTIONS_OFF_MESSAGE = 'Live actions are switched off.'
export const REVIEWER_QUOTA_MESSAGE = 'The model allowance is used up. Try again later.'
export const VOICE_UNAVAILABLE_MESSAGE = 'Spoken narration is unavailable. Captions remain.'

const shortLabel = z.string().trim().min(1).max(256)
const reviewText = z.string().trim().min(1)
const nonEmptyText = z.string().trim().min(1).max(12000)
const nullableText = z.string().trim().min(1).max(12000).nullable()
const isoDateTime = z.string().datetime({ offset: true })
const nonNegSeconds = z.number().finite().min(0)
const nonNegInt = z.number().int().min(0)
const operationIdSchema = z.string().trim().min(1).max(128)

export const tinsnipsErrorSchema = z.object({
  ok: z.literal(false),
  error: z.object({
    code: z.string().trim().min(1).max(64),
    message: nonEmptyText,
    details: z.unknown().optional(),
  }).passthrough(),
}).passthrough()
export type TinsnipsError = z.infer<typeof tinsnipsErrorSchema>

export function tinsnipsOkSchema<T extends z.ZodTypeAny>(data: T) {
  return z.object({
    ok: z.literal(true),
    data,
    warnings: z.record(z.unknown()).optional(),
  }).passthrough()
}

export const tinsnipsScopeSchema = reviewRecordKindSchema
export type TinsnipsScope = z.infer<typeof tinsnipsScopeSchema>

export const tinsnipsHoldKindSchema = z.enum(['decision', 'blocker', 'waiting', 'unreadable', 'other'])
export type TinsnipsHoldKind = z.infer<typeof tinsnipsHoldKindSchema>

export const tinsnipsHoldSchema = z.object({
  kind: tinsnipsHoldKindSchema,
  text: nonEmptyText,
}).passthrough()
export type TinsnipsHold = z.infer<typeof tinsnipsHoldSchema>

export const tinsnipsQueueQuerySchema = z.object({
  scope: tinsnipsScopeSchema.default('live'),
  search: z.string().trim().max(256).optional(),
  filter: z.enum(['all', 'needs_input', 'recommended']).default('all'),
}).passthrough()
export type TinsnipsQueueQuery = z.infer<typeof tinsnipsQueueQuerySchema>

export const tinsnipsMediaStatusSchema = z.enum([
  'available',
  'failed',
  'inaccessible',
  'stale',
  'missing',
])
export type TinsnipsMediaStatus = z.infer<typeof tinsnipsMediaStatusSchema>

export const tinsnipsQueueCardSchema = z.object({
  card_key: shortLabel,
  card_title: nonEmptyText,
  area: z.string().trim().max(256),
  poster_url: nullableText.optional(),
  prepared_title: nullableText.optional(),
  owner_note: z.unknown().optional(),
  fallback_line: nullableText.optional(),
  card_url: nullableText,
  review_cycle_id: shortLabel.nullable(),
  packet_version: shortLabel.nullable(),
  build_revision: shortLabel.nullable(),
  bucket: reviewQueueBucketSchema.or(z.literal('skipped')),
  eligible: z.boolean(),
  destination: nullableText,
  remaining_question: reviewText.nullable(),
  /** True when the question does not show what it is about. Such a card cannot be approved. */
  question_incomplete: z.boolean().optional(),
  verdict_at: nullableText.optional(),
  text_version: nonEmptyText.optional(),
  snip_version: z.string().optional(),
  result_version: shortLabel.optional(),
  owner_question: nullableText.optional(),
  owner_reserved: z.boolean().optional(),
  has_remarks: z.boolean().optional(),
  approval_text: nullableText.optional(),
  /** What stays open when the owner accepts this card. */
  open_text: reviewText.nullable().optional(),
  hold: tinsnipsHoldSchema.nullable(),
  skip_path: skipPathSchema.nullable(),
  skip_id: shortLabel.optional(),
  comment_marks: z.array(commentMarkSchema).optional(),
  media_status: tinsnipsMediaStatusSchema,
  record_kind: reviewRecordKindSchema,
  record_label: nullableText,
  verdict_currency: reviewerVerdictCurrencySchema,
  /** Why the result is outdated, when the card version itself did not change. */
  verdict_stale_reason: nullableText.optional(),
  read_status: z.enum(['found', 'inaccessible', 'incomplete', 'stale', 'failed']),
  live_action_allowed: z.boolean().optional(),
  /** The approved list this card is shown in, when it needs no look. */
  topic: shortLabel.nullable().optional(),
  snip_ready_at: isoDateTime.optional(),
  snip_step: z.string().optional(),
  snip_state: z.enum(['preparing', 'ready', 'fallback']).nullable().optional(),
  has_clip: z.boolean().optional(),
  short_reading: z.boolean().optional(),
}).passthrough().superRefine((card, ctx) => {
  if (card.eligible && card.bucket !== 'recommended') {
    ctx.addIssue({ code: 'custom', path: ['eligible'], message: 'Only recommended cards can be eligible' })
  }
  if (card.eligible && !card.destination) {
    ctx.addIssue({ code: 'custom', path: ['destination'], message: 'Eligible cards need a destination' })
  }
  if (card.record_kind === 'isolated' && !card.record_label) {
    ctx.addIssue({ code: 'custom', path: ['record_label'], message: 'Isolated records need a visible label' })
  }
  if (card.bucket === 'recommended' && card.verdict_currency !== 'current') {
    ctx.addIssue({
      code: 'custom',
      path: ['verdict_currency'],
      message: 'Recommended cards need a current independent verdict',
    })
  }
})
export type TinsnipsQueueCard = z.infer<typeof tinsnipsQueueCardSchema>

export const tinsnipsQueueCountsSchema = z.object({
  waiting: nonNegInt.optional(),
  needs_input: nonNegInt,
  recommended: nonNegInt,
  gathering: nonNegInt,
}).passthrough()
export type TinsnipsQueueCounts = z.infer<typeof tinsnipsQueueCountsSchema>

export const tinsnipsFollowUpKindSchema = z.enum([
  'missing_proof',
  'fault',
  'concern',
  'disagreement',
  'hold',
  'unreadable',
  'comments_cut',
  'run_failed',
  'too_long',
  'no_criteria',
])
export type TinsnipsFollowUpKind = z.infer<typeof tinsnipsFollowUpKindSchema>

export const tinsnipsFollowUpItemSchema = z.object({
  card_key: shortLabel,
  version_key: shortLabel,
  review_cycle_id: shortLabel,
  packet_version: shortLabel,
  kind: tinsnipsFollowUpKindSchema,
  reason: nonEmptyText,
  recorded_at: isoDateTime,
}).passthrough()
export type TinsnipsFollowUpItem = z.infer<typeof tinsnipsFollowUpItemSchema>

export const tinsnipsFollowUpListSchema = z.object({
  items: z.array(tinsnipsFollowUpItemSchema),
}).passthrough()
export type TinsnipsFollowUpList = z.infer<typeof tinsnipsFollowUpListSchema>

export const tinsnipsTopicCardSchema = z.object({
  card_key: shortLabel,
  title: nonEmptyText,
  line: reviewText,
  destination: z.enum(['Done', 'Waiting for Prod Release']),
  live_action_allowed: z.boolean().optional(),
  card_url: nullableText,
  packet_version: shortLabel.nullable(),
  text_version: nonEmptyText.optional(),
  snip_version: z.string().optional(),
  result_version: shortLabel.optional(),
  comment_marks: z.array(commentMarkSchema).optional(),
  verdict_at: nullableText.optional(),
  owner_question: nullableText.optional(),
  review_cycle_id: shortLabel.nullable().optional(),
  contract_version: nullableText.optional(),
  build_revision: shortLabel.nullable().optional(),
  target_id: shortLabel.optional(),
}).passthrough()
export type TinsnipsTopicCard = z.infer<typeof tinsnipsTopicCardSchema>

export const tinsnipsTopicSchema = z.object({
  name: shortLabel,
  cards: z.array(tinsnipsTopicCardSchema),
  /** Set while cards of this topic are still to be read. A card that could not be read is not counted. */
  reading: z.object({ left: nonNegInt, total: nonNegInt }).optional(),
}).passthrough()
export type TinsnipsTopic = z.infer<typeof tinsnipsTopicSchema>

export const tinsnipsQueueAnswerSchema = z.object({
  schema: z.literal(TINSNIPS_API_SCHEMA),
  snapshot_id: shortLabel,
  taken_at: isoDateTime,
  scope: tinsnipsScopeSchema,
  coverage: queueCoverageSchema,
  counts: tinsnipsQueueCountsSchema,
  manual_snips: z.boolean().optional(),
  pending_remakes: z.array(z.object({
    request_id: shortLabel, card_key: shortLabel, snip_ready_at: isoDateTime.optional(), snip_step: z.string().optional(),
  })).optional(),
  live_actions_enabled: z.boolean(),
  live_actions_notice: nullableText,
  cards: z.array(tinsnipsQueueCardSchema),
  topics: z.array(tinsnipsTopicSchema).optional(),
  topics_reading: z.object({ done: nonNegInt, total: nonNegInt }).optional(),
  topic_unread: z.array(z.object({ card_key: shortLabel, title: z.string() })).optional(),
  age_ms: nonNegInt.optional(),
  refreshing: z.boolean().optional(),
}).passthrough().superRefine((queue, ctx) => {
  const listed = queue.cards.filter(card => !card.topic)
  const needs = listed.filter(card => card.bucket === 'needs_input').length
  const recommended = listed.filter(card => card.bucket === 'recommended').length
  const gathering = listed.filter(card => card.bucket === 'gathering').length
  const unfiltered = queue.counts.needs_input + queue.counts.recommended + queue.counts.gathering === needs + recommended + gathering
  if (unfiltered && (queue.counts.needs_input !== needs || queue.counts.recommended !== recommended || queue.counts.gathering !== gathering)) {
    ctx.addIssue({ code: 'custom', path: ['counts'], message: 'Queue counts must match the same card list' })
  }
  if (queue.cards.some(card => card.record_kind !== queue.scope)) {
    ctx.addIssue({ code: 'custom', path: ['cards'], message: 'Simulated and real records cannot share a list' })
  }
  if (!queue.live_actions_enabled && queue.scope === 'live' && !queue.live_actions_notice) {
    ctx.addIssue({
      code: 'custom',
      path: ['live_actions_notice'],
      message: 'Queue must say when live actions are switched off',
    })
  }
})
export type TinsnipsQueueAnswer = z.infer<typeof tinsnipsQueueAnswerSchema>

export const tinsnipsNarrationCueSchema = z.object({
  cue_id: shortLabel,
  start_s: nonNegSeconds,
  end_s: nonNegSeconds,
  text: nonEmptyText,
}).passthrough().superRefine((cue, ctx) => {
  if (cue.end_s < cue.start_s) {
    ctx.addIssue({ code: 'custom', path: ['end_s'], message: 'Cue end_s must be >= start_s' })
  }
})
export type TinsnipsNarrationCue = z.infer<typeof tinsnipsNarrationCueSchema>

export const tinsnipsSilentStretchSchema = z.object({
  start_s: nonNegSeconds,
  end_s: nonNegSeconds,
  reason: nonEmptyText,
}).passthrough()
export type TinsnipsSilentStretch = z.infer<typeof tinsnipsSilentStretchSchema>

export const tinsnipsChapterSchema = z.object({
  chapter_id: shortLabel,
  card_key: shortLabel,
  title: nonEmptyText,
  start_s: nonNegSeconds,
  end_s: nonNegSeconds,
  duration_s: nonNegSeconds,
  criterion_ids: z.array(shortLabel),
  open_question: nullableText,
  proposed_action: nullableText,
  request: nonEmptyText,
  decisive_moment: nonEmptyText,
  media_url: nullableText,
  original_url: nullableText,
  original_start_s: nonNegSeconds.nullable(),
  original_end_s: nonNegSeconds.nullable().optional(),
  /** Seconds into the clip where the original starts: original time = clip time - offset + original_start_s. */
  original_offset_s: nonNegSeconds.optional(),
  decisive_s: nonNegSeconds.nullable().optional(),
  decisive_origin: z.enum(['moments_file', 'inspector', 'independent', 'worker', 'none']).optional(),
  decisive_source: nullableText.optional(),
  media_id: nullableText.optional(),
  poster_url: nullableText.optional(),
  source_media_id: nullableText.optional(),
  source_media_ids: z.array(shortLabel).optional(),
  before_media_ids: z.array(shortLabel).optional(),
  source_card_key: nullableText.optional(),
  source_label: nullableText.optional(),
  source_build_revision: nullableText.optional(),
  build_revision: nullableText.optional(),
  review_cycle_id: nullableText.optional(),
  packet_version: nullableText.optional(),
  moment_id: nullableText.optional(),
  /** Why there is no clip, in plain words. */
  fallback_text: nullableText.optional(),
  captions: z.array(tinSnipCaptionSchema),
  narration_cues: z.array(tinsnipsNarrationCueSchema),
  silent_stretches: z.array(tinsnipsSilentStretchSchema),
  voice_available: z.boolean(),
  current: z.boolean(),
  fallback_reason: z.enum(['missing_media', 'render_failed', 'access_denied', 'stale_build']).nullable(),
}).passthrough().superRefine((chapter, ctx) => {
  if (chapter.end_s < chapter.start_s) {
    ctx.addIssue({ code: 'custom', path: ['end_s'], message: 'Chapter end_s must be >= start_s' })
  }
  if (!chapter.current && !chapter.fallback_reason) {
    ctx.addIssue({
      code: 'custom',
      path: ['fallback_reason'],
      message: 'A chapter that is not current must name why',
    })
  }
})
export type TinsnipsChapter = z.infer<typeof tinsnipsChapterSchema>

export const tinsnipsMediaDescriptorSchema = z.object({
  media_id: shortLabel,
  card_key: shortLabel,
  filename: shortLabel,
  mime_type: shortLabel,
  size_bytes: nonNegInt.nullable(),
  duration_s: nonNegSeconds.nullable(),
  access: z.enum(['available', 'inaccessible']),
  access_reason: nullableText,
  current: z.boolean(),
  media_url: shortLabel,
}).passthrough().superRefine((media, ctx) => {
  if (media.access === 'inaccessible' && !media.access_reason) {
    ctx.addIssue({ code: 'custom', path: ['access_reason'], message: 'Inaccessible media must record a reason' })
  }
})
export type TinsnipsMediaDescriptor = z.infer<typeof tinsnipsMediaDescriptorSchema>

export const tinsnipsHistoryEntrySchema = z.object({
  entry_id: shortLabel,
  at: isoDateTime,
  kind: z.enum(['assembled', 'reviewed', 'skipped', 'approved', 'evidence', 'media']),
  summary: nonEmptyText,
}).passthrough()
export type TinsnipsHistoryEntry = z.infer<typeof tinsnipsHistoryEntrySchema>

export const tinsnipsReviewRunStateSchema = z.enum([
  'idle',
  'running',
  'succeeded',
  'failed',
  'quota_exhausted',
])
export type TinsnipsReviewRunState = z.infer<typeof tinsnipsReviewRunStateSchema>

export const tinsnipsReviewRunSchema = z.object({
  card_key: shortLabel,
  state: tinsnipsReviewRunStateSchema,
  kind: z.enum(['start', 'refresh']).nullable(),
  message: nullableText,
  started_at: isoDateTime.nullable(),
  finished_at: isoDateTime.nullable(),
  packet_version: shortLabel.nullable(),
}).passthrough().superRefine((run, ctx) => {
  if (run.state === 'quota_exhausted' && !run.message) {
    ctx.addIssue({ code: 'custom', path: ['message'], message: 'Quota exhaustion must include a plain message' })
  }
})
export type TinsnipsReviewRun = z.infer<typeof tinsnipsReviewRunSchema>

/** One finding of the current Inspector result, with the proof it names. */
export const tinsnipsCheckSchema = z.object({
  criterion_id: shortLabel,
  /** False for a requirement that Inspector found in the text of the card. */
  on_card: z.boolean(),
  expected: nullableText,
  state: findingStateSchema,
  /** False when only Inspector's draft holds the finding. A pass there is not confirmed by the fixed rules. */
  confirmed: z.boolean(),
  note: nullableText,
  gap: nullableText,
  links: z.array(z.object({ label: nonEmptyText, url: nullableText })),
})
export type TinsnipsCheck = z.infer<typeof tinsnipsCheckSchema>

export const tinsnipsCardAnswerSchema = z.object({
  clip_sha256: z.string().nullish(),
  text_version: nonEmptyText.optional(),
  comment_marks: z.array(commentMarkSchema).optional(),
  snip_version: z.string().optional(),
  result_version: shortLabel.optional(),
  area: z.string().trim().max(256).optional(),
  schema: z.literal(TINSNIPS_API_SCHEMA),
  snapshot_id: shortLabel,
  record_kind: reviewRecordKindSchema,
  record_label: nullableText,
  packet: reviewPacketSchema,
  presentation: packetPresentationOverlaySchema.nullable(),
  verdict: reviewerVerdictRefSchema.nullable(),
  verdict_currency: reviewerVerdictCurrencySchema,
  verdict_stale_reason: nullableText.optional(),
  bucket: reviewQueueBucketSchema.or(z.literal('skipped')),
  eligible: z.boolean(),
  destination: nullableText,
  hold: tinsnipsHoldSchema.nullable(),
  /** What the current result asks, and what it is about. */
  decision: ownerDecisionSchema.nullable(),
  approval_blocker: nullableText.optional(),
  approval_text: nullableText.optional(),
  open_text: reviewText.nullable().optional(),
  second_look_remark: z.string().trim().min(1).nullish(),
  short_reading: z.boolean().optional(),
  worker_findings: z.array(reviewFindingSchema).optional(),
  /** The findings of the current result. */
  checks: z.array(tinsnipsCheckSchema).optional(),
  coverage: queueCoverageSchema,
  chapters: z.array(tinsnipsChapterSchema),
  /** Why a recording has no clip, and other remarks about the clips. */
  chapter_notes: z.array(nonEmptyText).optional(),
  media: z.array(tinsnipsMediaDescriptorSchema),
  history: z.array(tinsnipsHistoryEntrySchema),
  review_run: tinsnipsReviewRunSchema,
  evidence_requests: z.array(evidenceRequestSchema),
  skip_path: skipPathSchema.nullable(),
  live_actions_enabled: z.boolean(),
  live_actions_notice: nullableText.optional(),
  voice_available: z.boolean(),
  voice_notice: nullableText,
  owner_note: z.unknown().optional(),
  prepared_title: nullableText.optional(),
  fallback_line: nullableText.optional(),
  snip_state: z.enum(['preparing', 'ready', 'fallback']).nullable().optional(),
  read_at: nullableText.optional(),
}).passthrough().superRefine((card, ctx) => {
  if (card.record_kind === 'isolated' && !card.record_label) {
    ctx.addIssue({ code: 'custom', path: ['record_label'], message: 'Isolated records need a visible label' })
  }
  if (!card.voice_available && !card.voice_notice) {
    ctx.addIssue({ code: 'custom', path: ['voice_notice'], message: 'Missing voice must be named on the card' })
  }
  if (card.eligible && card.bucket !== 'recommended') {
    ctx.addIssue({ code: 'custom', path: ['eligible'], message: 'Only recommended cards can be eligible' })
  }
  if (card.hold && card.eligible) {
    ctx.addIssue({ code: 'custom', path: ['hold'], message: 'A held card cannot be eligible' })
  }
})
export type TinsnipsCardAnswer = z.infer<typeof tinsnipsCardAnswerSchema>

export const tinsnipsMediaRequestSchema = z.object({
  card_key: shortLabel,
  media_id: shortLabel,
  range: z.string().trim().min(1).max(128).optional(),
}).passthrough()
export type TinsnipsMediaRequest = z.infer<typeof tinsnipsMediaRequestSchema>

export const tinsnipsReviewRequestSchema = z.object({
  operation_id: operationIdSchema,
  scope: tinsnipsScopeSchema,
  kind: z.enum(['start', 'refresh']),
}).passthrough()
export type TinsnipsReviewRequest = z.infer<typeof tinsnipsReviewRequestSchema>

export const tinsnipsReviewAnswerSchema = z.object({
  operation_id: operationIdSchema,
  review_run: tinsnipsReviewRunSchema,
  packet_version: shortLabel.nullable(),
}).passthrough()
export type TinsnipsReviewAnswer = z.infer<typeof tinsnipsReviewAnswerSchema>

export const tinsnipsSelectionPurposeSchema = z.enum(['single', 'batch', 'topic'])
export type TinsnipsSelectionPurpose = z.infer<typeof tinsnipsSelectionPurposeSchema>

export const tinsnipsSelectionItemRefSchema = z.object({
  snip_version: z.string().optional(),
  result_version: shortLabel.optional(),
  text_version: nonEmptyText.optional(),
  comment_marks: z.array(commentMarkSchema).optional(),
  verdict_at: shortLabel.nullable(),
  question: nullableText,
  card_key: shortLabel,
  packet_version: shortLabel,
}).passthrough()
export type TinsnipsSelectionItemRef = z.infer<typeof tinsnipsSelectionItemRefSchema>

export const tinsnipsSelectionRequestSchema = z.object({
  operation_id: operationIdSchema,
  scope: tinsnipsScopeSchema,
  snapshot_id: shortLabel,
  purpose: tinsnipsSelectionPurposeSchema,
  items: z.array(tinsnipsSelectionItemRefSchema).min(1),
  filter: z.record(z.unknown()).nullable().default(null),
}).passthrough().superRefine((selection, ctx) => {
  const keys = new Set<string>()
  for (const [index, item] of selection.items.entries()) {
    if (keys.has(item.card_key)) {
      ctx.addIssue({ code: 'custom', path: ['items', index, 'card_key'], message: `Duplicate card_key: ${item.card_key}` })
    }
    keys.add(item.card_key)
  }
  if (selection.purpose === 'single' && selection.items.length !== 1) {
    ctx.addIssue({ code: 'custom', path: ['items'], message: 'A single selection names exactly one card and the version the owner saw' })
  }
})
export type TinsnipsSelectionRequest = z.infer<typeof tinsnipsSelectionRequestSchema>

export const tinsnipsSelectionAnswerSchema = batchSelectionSchema.extend({
  recorded_at: isoDateTime.optional(),
  scope: tinsnipsScopeSchema,
  destinations: z.array(z.object({
    card_key: shortLabel,
    verb: reviewVerbSchema,
    destination: shortLabel,
  }).passthrough()),
  /** Cards of a topic that were gone or changed. The others can still be accepted. */
  refused: z.array(z.object({ card_key: shortLabel, snip_version: z.string().optional(), card_title: nonEmptyText, reason: nonEmptyText })).optional(),
}).passthrough()
export type TinsnipsSelectionAnswer = z.infer<typeof tinsnipsSelectionAnswerSchema>

export const tinsnipsApproveRequestSchema = z.object({
  operation_id: operationIdSchema,
  selection_id: shortLabel,
  confirmed: z.literal(true),
}).passthrough()
export type TinsnipsApproveRequest = z.infer<typeof tinsnipsApproveRequestSchema>

export const tinsnipsSkipRequestSchema = z.object({
  operation_id: operationIdSchema,
  scope: tinsnipsScopeSchema,
  card_key: shortLabel,
  review_cycle_id: shortLabel,
  packet_version: shortLabel,
  path: z.enum(['later', 'request_changes']),
  text_version: nonEmptyText.optional(),
  /** Null for a finished card, which has no Inspector result. */
  verdict_at: shortLabel.nullable().optional(),
  snip_version: z.string().optional(),
  result_version: shortLabel.optional(),
  comment_marks: z.array(commentMarkSchema).optional(),
  reason: z.string().min(1).max(12000).nullable().optional().default(null),
}).passthrough().superRefine((skip, ctx) => {
  if (skip.path === 'request_changes' && !skip.reason?.trim()) {
    ctx.addIssue({ code: 'custom', path: ['reason'], message: 'Request changes needs a reason' })
  }
})
export type TinsnipsSkipRequest = z.infer<typeof tinsnipsSkipRequestSchema>

export const tinsnipsSkipReceiptSchema = z.object({
  changed: z.boolean().optional(),
  card_key: shortLabel,
  path: skipPathSchema,
  result: approvalItemResultSchema,
  reason: z.string().max(12000).nullable(),
  receipt: nullableText,
  evidence_request: evidenceRequestSchema.nullable(),
  read_back_at: isoDateTime.nullable(),
}).passthrough()
export type TinsnipsSkipReceipt = z.infer<typeof tinsnipsSkipReceiptSchema>

export const tinsnipsOperationKindSchema = z.enum(['review', 'selection', 'approve', 'skip'])
export type TinsnipsOperationKind = z.infer<typeof tinsnipsOperationKindSchema>

export const tinsnipsOperationAnswerSchema = z.object({
  operation_id: operationIdSchema,
  kind: tinsnipsOperationKindSchema,
  selection_id: shortLabel.nullable(),
  approved_by: shortLabel.nullable(),
  recommended_by: shortLabel.nullable(),
  recorded_at: isoDateTime,
  reconciled: z.boolean(),
  /** This server process still works on it. Without this the answer is final. */
  working: z.boolean().optional(),
  live_write: z.boolean(),
  approval: approvalRecordSchema.nullable(),
  skip: tinsnipsSkipReceiptSchema.nullable(),
  review: tinsnipsReviewAnswerSchema.nullable(),
  items: z.array(z.object({
    card_key: shortLabel,
    card_title: nonEmptyText,
    changed: z.boolean().optional(),
    result: approvalItemResultSchema,
    reason: z.string().max(12000).nullable(),
    receipt: nullableText,
    destination: nullableText,
    read_back_at: isoDateTime.nullable(),
  }).passthrough()),
}).passthrough().superRefine((operation, ctx) => {
  if (operation.kind === 'approve' && operation.approved_by && operation.recommended_by
    && operation.approved_by === operation.recommended_by) {
    ctx.addIssue({
      code: 'custom',
      path: ['approved_by'],
      message: 'Owner and reviewer must be recorded as different actors',
    })
  }
})
export type TinsnipsOperationAnswer = z.infer<typeof tinsnipsOperationAnswerSchema>

export const tinsnipsReelAnswerSchema = z.object({
  reel_id: shortLabel,
  title: nonEmptyText,
  generated_at: isoDateTime,
  private_only: z.literal(true),
  outbound_notifications_enabled: z.literal(false),
  mutates_cards: z.literal(false),
  total_duration_s: nonNegSeconds,
  card_keys: z.array(shortLabel),
  chapters: z.array(tinsnipsChapterSchema),
  voice_available: z.boolean(),
  voice_notice: nullableText,
}).passthrough()
export type TinsnipsReelAnswer = z.infer<typeof tinsnipsReelAnswerSchema>

export const tinsnipsSnipStateSchema = z.enum(['preparing', 'ready', 'fallback'])
export type TinsnipsSnipState = z.infer<typeof tinsnipsSnipStateSchema>

export const tinsnipsSnipRequestSchema = z.object({
  operation_id: operationIdSchema,
  scope: tinsnipsScopeSchema,
  card_key: shortLabel,
  review_cycle_id: shortLabel.nullable().optional(),
  snip_version: z.string().optional(),
  result_version: shortLabel.optional(),
  packet_version: shortLabel.nullable().optional(),
}).passthrough()
export type TinsnipsSnipRequest = z.infer<typeof tinsnipsSnipRequestSchema>

export const tinsnipsSnipAnswerSchema = z.object({
  card_key: shortLabel,
  review_cycle_id: shortLabel,
  result_version: shortLabel,
  operation_id: operationIdSchema,
  requested_at: isoDateTime,
  snip_ready_at: isoDateTime.optional(),
  snip_step: z.string().optional(),
  state: tinsnipsSnipStateSchema,
}).passthrough()
export type TinsnipsSnipAnswer = z.infer<typeof tinsnipsSnipAnswerSchema>

export const tinsnipsQueueOkSchema = tinsnipsOkSchema(tinsnipsQueueAnswerSchema)
export const tinsnipsCardOkSchema = tinsnipsOkSchema(tinsnipsCardAnswerSchema)
export const tinsnipsReviewOkSchema = tinsnipsOkSchema(tinsnipsReviewAnswerSchema)
export const tinsnipsSelectionOkSchema = tinsnipsOkSchema(tinsnipsSelectionAnswerSchema)
export const tinsnipsOperationOkSchema = tinsnipsOkSchema(tinsnipsOperationAnswerSchema)
export const tinsnipsReelOkSchema = tinsnipsOkSchema(tinsnipsReelAnswerSchema)
export const tinsnipsSnipOkSchema = tinsnipsOkSchema(tinsnipsSnipAnswerSchema)

export const tinsnipsPlaceSchema = z.enum(['individual', 'bulk', 'off'])
export type TinsnipsPlace = z.infer<typeof tinsnipsPlaceSchema>

export const tinsnipsDestinationSchema = z.enum(['Done', 'Waiting for Prod Release'])
export type TinsnipsDestination = z.infer<typeof tinsnipsDestinationSchema>

const blankToNull = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess(value => (typeof value === 'string' && !value.trim() ? null : value), schema.nullable().optional().default(null))

export const tinsnipsStepSchema = z.object({
  card_key: shortLabel,
  step: z.string().trim().min(1).max(60),
  remake_request_id: z.string().regex(/^[a-zA-Z0-9_-]+$/).optional(),
}).strict()

export const tinsnipsPlaceRequestSchema = z.object({
  remake_request_id: z.string().regex(/^[a-zA-Z0-9_-]+$/).optional(),
  remake_failure: z.string().trim().min(1).max(240).optional(),
  remake_clip: z.boolean().optional(),
  attempt_id: z.string().optional(),
  card_key: shortLabel,
  read_at: blankToNull(isoDateTime),
  place: tinsnipsPlaceSchema,
  topic: blankToNull(shortLabel),
  line: blankToNull(reviewText),
  asked_for: blankToNull(reviewText),
  got: blankToNull(reviewText),
  looking_at: blankToNull(reviewText),
  doubt: blankToNull(reviewText),
  more: blankToNull(reviewText),
  destination: blankToNull(tinsnipsDestinationSchema),
}).passthrough().superRefine((val, ctx) => {
  if (val.remake_request_id) {
    if (val.place === 'off' || !(val.remake_failure || val.line)) {
      ctx.addIssue({ code: 'custom', message: 'A remake needs a result or a failure reason.' })
    }
    return
  }
  if (val.remake_failure || val.remake_clip) ctx.addIssue({ code: 'custom', message: 'Missing remake request.' })
  if (val.place === 'off') return
  if (!val.read_at) ctx.addIssue({ code: 'custom', path: ['read_at'], message: 'read_at is required.' })
  if (!val.destination) ctx.addIssue({ code: 'custom', path: ['destination'], message: 'destination is required.' })
  if (val.place === 'bulk') {
    if (val.doubt) {
      ctx.addIssue({ code: 'custom', path: ['doubt'], message: 'A bulk card cannot have a doubt; place it in individual instead.' })
    }
    if (val.looking_at) {
      ctx.addIssue({ code: 'custom', path: ['looking_at'], message: 'looking_at must be null for bulk.' })
    }
    if (!val.topic) ctx.addIssue({ code: 'custom', path: ['topic'], message: 'topic is required for bulk.' })
    if (!val.line) ctx.addIssue({ code: 'custom', path: ['line'], message: 'line is required for bulk.' })
  } else {
    if (!val.asked_for) ctx.addIssue({ code: 'custom', path: ['asked_for'], message: 'asked_for is required for individual.' })
    if (!val.got) ctx.addIssue({ code: 'custom', path: ['got'], message: 'got is required for individual.' })
    if (!val.looking_at) ctx.addIssue({ code: 'custom', path: ['looking_at'], message: 'looking_at is required for individual.' })
    if (!val.more) ctx.addIssue({ code: 'custom', path: ['more'], message: 'more is required for individual.' })
  }
})
export type TinsnipsPlaceRequest = z.infer<typeof tinsnipsPlaceRequestSchema>

export const tinsnipsPlaceAnswerSchema = z.object({
  card_key: shortLabel,
  place: tinsnipsPlaceSchema,
  logged_at: isoDateTime,
}).passthrough()
export type TinsnipsPlaceAnswer = z.infer<typeof tinsnipsPlaceAnswerSchema>
export const tinsnipsPlaceOkSchema = tinsnipsOkSchema(tinsnipsPlaceAnswerSchema)

export const SNIP_WORD_LIMIT = 40
const countWords = (text: string) => text.split(/\s+/).filter(Boolean).length

/** The text file of one finished Snip. The clip and the captions travel beside it. */
export const tinsnipsUploadSchema = z.object({
  card: z.string().regex(/^[A-Z][A-Z0-9_]*-[1-9]\d*$/, 'Use a Jira key such as TSW-1.'),
  title: z.string().trim().min(1).max(80),
  question: z.literal('Accept this?'),
  asked: reviewText,
  got: reviewText,
  /** One honest line on what is imperfect or untested. Say null when there is nothing. */
  missing: reviewText.nullable(),
  more: reviewText,
  /** What the clip was recorded on. */
  where: reviewText,
  destination: tinsnipsDestinationSchema,
  /** When the writer read the card. A later change on the card refuses the Snip. */
  read_at: isoDateTime,
}).strict().superRefine((value, ctx) => {
  const words = countWords(value.asked) + countWords(value.got)
  if (words > SNIP_WORD_LIMIT) {
    ctx.addIssue({ code: 'custom', path: ['got'], message: `asked and got have ${words} words together. The limit is ${SNIP_WORD_LIMIT}.` })
  }
})
export type TinsnipsUpload = z.infer<typeof tinsnipsUploadSchema>

const textUploadFields = {
  card: z.string().regex(/^[A-Z][A-Z0-9_]*-[1-9]\d*$/, 'Use a Jira key such as TSW-1.'),
  destination: tinsnipsDestinationSchema,
  read_at: isoDateTime,
  /** Set to true to replace a review of this card that already waits for the owner. */
  replace: z.boolean().default(false),
}
/** One review without a clip: a single card, or a card in a bulk topic. */
export const tinsnipsTextUploadSchema = z.discriminatedUnion('place', [
  z.object({
    ...textUploadFields,
    place: z.literal('individual'),
    title: z.string().trim().min(1).max(80),
    question: z.literal('Accept this?'),
    asked: reviewText,
    got: reviewText,
    /** One honest line on what is imperfect or untested. Say null when there is nothing. */
    missing: reviewText.nullable(),
    more: reviewText,
    /** What the proof is and where to look. */
    where: reviewText,
  }).strict(),
  z.object({
    ...textUploadFields,
    place: z.literal('bulk'),
    topic: shortLabel,
    /** What changed for the user, in one or two sentences. */
    line: reviewText,
  }).strict(),
]).superRefine((value, ctx) => {
  if (value.place !== 'individual') return
  const words = countWords(value.asked) + countWords(value.got)
  if (words > SNIP_WORD_LIMIT) {
    ctx.addIssue({ code: 'custom', path: ['got'], message: `asked and got have ${words} words together. The limit is ${SNIP_WORD_LIMIT}.` })
  }
})
export type TinsnipsTextUpload = z.infer<typeof tinsnipsTextUploadSchema>

export const tinsnipsTokenCountsSchema = z.object({
  input: z.number().int().min(0),
  output: z.number().int().min(0),
  cached: z.number().int().min(0),
  total: z.number().int().min(0),
})

export const tinsnipsClipUsageAnswerSchema = z.object({
  corpus: z.object({ generationMissing: z.number(), attempts: z.number(), events: z.number(), outbox: z.number(), lastFailure: z.string() }).optional(),
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  used: z.number().int().min(0),
  tokens: tinsnipsTokenCountsSchema,
  measured_tokens: tinsnipsTokenCountsSchema.optional(),
  estimated_tokens: tinsnipsTokenCountsSchema.optional(),
  clips: z.array(z.object({
    card_key: shortLabel,
    kind: z.enum(['before_after', 'walkthrough']).nullable(),
    state: z.enum(['queued', 'running', 'completed', 'written_fallback']),
    tokens_total: z.number().int().min(0),
    duration_s: z.number().min(0).nullable(),
    fallback_line: nullableText,
  })),
}).passthrough()
export type TinsnipsClipUsageAnswer = z.infer<typeof tinsnipsClipUsageAnswerSchema>
export const tinsnipsClipUsageOkSchema = tinsnipsOkSchema(tinsnipsClipUsageAnswerSchema)

export const tinsnipsApiFixtureSchema = z.object({
  schema: z.literal(TINSNIPS_API_SCHEMA),
  queue: tinsnipsQueueAnswerSchema,
  cards: z.array(tinsnipsCardAnswerSchema).min(1),
  selection: tinsnipsSelectionAnswerSchema,
  operation: tinsnipsOperationAnswerSchema,
  requests: z.object({
    queue: tinsnipsQueueQuerySchema,
    review: tinsnipsReviewRequestSchema,
    selection: tinsnipsSelectionRequestSchema,
    approve: tinsnipsApproveRequestSchema,
    skip_later: tinsnipsSkipRequestSchema,
    skip_request_changes: tinsnipsSkipRequestSchema,
    media: tinsnipsMediaRequestSchema,
  }).passthrough(),
  reel: tinsnipsReelAnswerSchema,
}).passthrough()
export type TinsnipsApiFixture = z.infer<typeof tinsnipsApiFixtureSchema>

export type { ApprovalRecord, BatchSelection, ReviewPacket }
export { batchSelectionItemSchema, packetPresentationOverlaySchema }
