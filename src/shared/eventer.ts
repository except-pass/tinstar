import { z } from 'zod'
import type { ExecutionLiveness } from '../domain/execution-liveness'
import { waitingForTypes } from './waitingForPolicy'

export const EVENTER_CONTRACT_SCHEMA = 'tinstar.eventer.v1' as const

const shortLabel = z.string().trim().min(1).max(256)
const identifier = z.string().trim().min(1).max(256)
const bodyText = z.string().trim().min(1).max(4000)
const isoDateTime = z.string().datetime({ offset: true })
const nonNegInt = z.number().int().min(0)
const posInt = z.number().int().min(1)
const scalarSchema = z.union([z.boolean(), z.number().finite(), z.string()])

const credentialFreeUrl = z.string().trim().min(1).max(2048).refine(value => {
  if (value.charCodeAt(0) < 32 || value.startsWith('//') || value.includes('\\') || /[\t\r\n]/.test(value)) return false
  try {
    const url = new URL(value)
    return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password
  } catch {
    return false
  }
}, 'Expected a credential-free HTTP(S) URL')

// --- Shared vocabularies ---

export const eventerEnvironments = ['prod', 'staging', 'dev', 'lab', 'test', 'fixture'] as const
export const eventerEnvironmentSchema = z.enum(eventerEnvironments)
export type EventerEnvironment = z.infer<typeof eventerEnvironmentSchema>

export const eventerFamilies = [
  'jira',
  'firstmate',
  'github',
  'ci',
  'release',
  'deployment',
  'guardian',
  'resource',
  'timer',
  'team',
  'partner',
  'routing',
] as const
export const eventerFamilySchema = z.enum(eventerFamilies)
export type EventerFamily = z.infer<typeof eventerFamilySchema>

export const eventerSourceHealthValues = ['ok', 'partial', 'stale', 'unavailable', 'unconnected', 'unknown'] as const
export const eventerSourceHealthValueSchema = z.enum(eventerSourceHealthValues)
export type EventerSourceHealthValue = z.infer<typeof eventerSourceHealthValueSchema>

export const eventerFreshnessValues = ['fresh', 'stale', 'expired', 'missing', 'unknown'] as const
export const eventerFreshnessSchema = z.enum(eventerFreshnessValues)
export type EventerFreshness = z.infer<typeof eventerFreshnessSchema>

export const eventerEvaluationStatusValues = [
  'complete',
  'not_evaluated',
  'source_stale',
  'source_missing',
  'partial_coverage',
  'unknown',
] as const
export const eventerEvaluationStatusSchema = z.enum(eventerEvaluationStatusValues)
export type EventerEvaluationStatus = z.infer<typeof eventerEvaluationStatusSchema>

export const eventerSubjectSchema = z.object({
  type: shortLabel,
  id: identifier,
}).strict()
export type EventerSubject = z.infer<typeof eventerSubjectSchema>

// --- Incoming facts & current state (explicitly separate) ---

export const eventerFactSchema = z.object({
  kind: z.literal('fact'),
  event_id: identifier,
  source_id: identifier,
  environment: eventerEnvironmentSchema,
  family: eventerFamilySchema,
  event_type: shortLabel,
  subject: eventerSubjectSchema,
  observed_at: isoDateTime,
  occurred_at: isoDateTime.nullable(),
  timing_honesty: z.enum(['source_occurred', 'observed_only', 'clock_unsynchronized']),
  summary: bodyText,
  evidence_pointer: shortLabel.nullable(),
  fields: z.record(shortLabel, scalarSchema).optional(),
}).strict()
export type EventerFact = z.infer<typeof eventerFactSchema>

export const eventerStateObservationSchema = z.object({
  kind: z.literal('state'),
  event_id: identifier,
  source_id: identifier,
  environment: eventerEnvironmentSchema,
  family: eventerFamilySchema,
  topic: shortLabel,
  subject: eventerSubjectSchema,
  observed_at: isoDateTime,
  fresh_until: isoDateTime,
  revision: nonNegInt.nullable(),
  freshness: eventerFreshnessSchema,
  // Unknown or ambiguous current truth stays null; never substitute false or zero.
  state: z.record(shortLabel, scalarSchema).nullable(),
  summary: bodyText,
  evidence_pointer: shortLabel.nullable(),
}).strict().superRefine(({ freshness, state }, ctx) => {
  if (state !== null && ['missing', 'unknown', 'expired'].includes(freshness)) {
    ctx.addIssue({ code: 'custom', path: ['state'], message: 'Unavailable current state must be null' })
  }
})
export type EventerStateObservation = z.infer<typeof eventerStateObservationSchema>

// --- Caller identity (separates caller identity from verification proof) ---

export const eventerCallerSchema = z.object({
  id: shortLabel,
  kind: z.enum(['mate', 'worker', 'operator', 'owner_session', 'bot', 'cli', 'system']),
  verification: z.enum(['proven', 'declared']),
}).strict()
export type EventerCaller = z.infer<typeof eventerCallerSchema>

// --- Conditions (7 types) & lifetimes (4 kinds) ---

export const eventerFilterOpSchema = z.enum([
  'eq',
  'neq',
  'in',
  'gt',
  'gte',
  'lt',
  'lte',
  'exists',
  'contains',
])
export const eventerPredicateFilterSchema = z.object({
  field: shortLabel,
  op: eventerFilterOpSchema,
  value: z.union([scalarSchema, z.array(scalarSchema).min(1)]).optional(),
}).strict().superRefine((filter, ctx) => {
  if (filter.op === 'exists' && filter.value !== undefined) {
    ctx.addIssue({ code: 'custom', path: ['value'], message: 'exists filter does not take a value' })
  }
  if (filter.op !== 'exists' && filter.value === undefined) {
    ctx.addIssue({ code: 'custom', path: ['value'], message: 'filter requires a comparison value' })
  }
  if (filter.op === 'in' && !Array.isArray(filter.value)) {
    ctx.addIssue({ code: 'custom', path: ['value'], message: 'in filter requires an array of scalar values' })
  }
  if (filter.op !== 'in' && Array.isArray(filter.value)) {
    ctx.addIssue({ code: 'custom', path: ['value'], message: 'Only in accepts an array' })
  }
  if (['gt', 'gte', 'lt', 'lte'].includes(filter.op) && typeof filter.value === 'boolean') {
    ctx.addIssue({ code: 'custom', path: ['value'], message: 'Ordered comparisons require a number or string' })
  }
  if (filter.op === 'contains' && typeof filter.value !== 'string') {
    ctx.addIssue({ code: 'custom', path: ['value'], message: 'contains requires a string' })
  }
})
export type EventerPredicateFilter = z.infer<typeof eventerPredicateFilterSchema>

const nextOccurrenceConditionSchema = z.object({
  type: z.literal('next_occurrence'),
  family: eventerFamilySchema.optional(),
  event_type: shortLabel.optional(),
  filters: z.array(eventerPredicateFilterSchema),
}).strict()

const currentStateConditionSchema = z.object({
  type: z.literal('current_state'),
  topic: shortLabel,
  filters: z.array(eventerPredicateFilterSchema).min(1),
}).strict()

export const eventerCompositePartSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('event_in_window'),
    part_id: shortLabel,
    label: shortLabel.optional(),
    window_ms: posInt,
    family: eventerFamilySchema.optional(),
    event_type: shortLabel.optional(),
    filters: z.array(eventerPredicateFilterSchema),
  }).strict(),
  z.object({
    kind: z.literal('current_truth'),
    part_id: shortLabel,
    label: shortLabel.optional(),
    topic: shortLabel,
    filters: z.array(eventerPredicateFilterSchema).min(1),
  }).strict(),
])
export type EventerCompositePart = z.infer<typeof eventerCompositePartSchema>

const compositePartsSchema = z.array(eventerCompositePartSchema).min(2).refine(
  parts => new Set(parts.map(part => part.part_id)).size === parts.length,
  'Composite part IDs must be unique',
)

const allOfConditionSchema = z.object({
  type: z.literal('all_of'),
  parts: compositePartsSchema,
}).strict()

const anyOfConditionSchema = z.object({
  type: z.literal('any_of'),
  parts: compositePartsSchema,
}).strict()

const dateTimeConditionSchema = z.object({
  type: z.literal('date_time'),
  at: isoDateTime,
  timezone: shortLabel,
  mode: z.enum(['at', 'not_before']),
}).strict()

const missingExpectedEventConditionSchema = z.object({
  type: z.literal('missing_expected_event'),
  family: eventerFamilySchema.optional(),
  event_type: shortLabel.optional(),
  filters: z.array(eventerPredicateFilterSchema),
  window_ms: posInt,
  deadline_at: isoDateTime,
  require_complete_coverage: z.literal(true),
}).strict()

const countConditionSchema = z.object({
  type: z.literal('count'),
  mode: z.enum(['distinct', 'consecutive']),
  target_count: posInt,
  distinct_by: shortLabel.optional(),
  window_ms: posInt.optional(),
  timezone: shortLabel.optional(),
  calendar_period: z.enum(['hour', 'day']).optional(),
  family: eventerFamilySchema.optional(),
  event_type: shortLabel.optional(),
  filters: z.array(eventerPredicateFilterSchema),
  reset_on: z.array(eventerPredicateFilterSchema).optional(),
}).strict()

export const eventerConditionSchema = z.discriminatedUnion('type', [
  nextOccurrenceConditionSchema,
  currentStateConditionSchema,
  allOfConditionSchema,
  anyOfConditionSchema,
  dateTimeConditionSchema,
  missingExpectedEventConditionSchema,
  countConditionSchema,
]).superRefine((condition, ctx) => {
  if (condition.type === 'count' && condition.mode === 'distinct' && !condition.distinct_by) {
    ctx.addIssue({
      code: 'custom',
      path: ['distinct_by'],
      message: 'count with mode distinct requires distinct_by',
    })
  }
})
export type EventerCondition = z.infer<typeof eventerConditionSchema>

export const eventerLifetimeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('once') }).strict(),
  z.object({
    kind: z.literal('once_with_deadline'),
    deadline_at: isoDateTime,
    notify_on_timeout: z.boolean(),
  }).strict(),
  z.object({
    kind: z.literal('until_date'),
    expires_at: isoDateTime,
  }).strict(),
  z.object({ kind: z.literal('until_cancelled') }).strict(),
])
export type EventerLifetime = z.infer<typeof eventerLifetimeSchema>

// --- Listeners, cards/waits, recipient targets, and delivery receipts ---

export const eventerListenerActionSchema = z.object({
  kind: z.enum(['wake_me', 'notify', 'webhook', 'resolve_wait']),
  target_id: identifier,
  message: bodyText.optional(),
}).strict().superRefine((action, ctx) => {
  if (action.kind !== 'resolve_wait' && !action.message) {
    ctx.addIssue({
      code: 'custom',
      path: ['message'],
      message: `${action.kind} action requires a message`,
    })
  }
})
export type EventerListenerAction = z.infer<typeof eventerListenerActionSchema>

export const eventerListenerSchema = z.object({
  listener_id: identifier,
  revision: posInt,
  operation_id: identifier,
  caller: eventerCallerSchema,
  family: eventerFamilySchema,
  label: shortLabel,
  condition: eventerConditionSchema,
  lifetime: eventerLifetimeSchema,
  armed_at: isoDateTime,
  status: z.enum(['armed', 'paused', 'matched', 'timed_out', 'expired', 'cancelled', 'failed_to_arm']),
  status_reason: bodyText.nullable(),
  action: eventerListenerActionSchema,
  card_binding: z.object({
    card_id: identifier,
    card_key: shortLabel,
    wait_generation: shortLabel,
  }).strict().nullable(),
  partial_state: z.object({
    satisfied_parts: z.array(shortLabel),
    pending_parts: z.array(shortLabel),
    count: nonNegInt.optional(),
    target_count: posInt.optional(),
    window_expires_at: isoDateTime.nullable().optional(),
  }).strict().nullable(),
}).strict().superRefine((listener, ctx) => {
  if (listener.status === 'failed_to_arm' && !listener.status_reason) {
    ctx.addIssue({
      code: 'custom',
      path: ['status_reason'],
      message: 'failed_to_arm listener requires status_reason',
    })
  }
  if ((listener.action.kind === 'wake_me' || listener.action.kind === 'resolve_wait') &&
      listener.caller.verification !== 'proven') {
    ctx.addIssue({
      code: 'custom',
      path: ['caller', 'verification'],
      message: `${listener.action.kind} requires a proven caller identity`,
    })
  }
})
export type EventerListener = z.infer<typeof eventerListenerSchema>

export const eventerWaitingOnSchema = z.object({
  kind: z.enum(['person', 'team', 'vendor', 'system', 'card', 'event', 'resource']),
  label: shortLabel,
  id: identifier.nullable(),
}).strict()
export type EventerWaitingOn = z.infer<typeof eventerWaitingOnSchema>

export const eventerCardWaitSchema = z.object({
  card_id: identifier,
  card_key: shortLabel,
  title: shortLabel,
  url: credentialFreeUrl,
  project: shortLabel,
  status: shortLabel,
  wait_type: z.enum(waitingForTypes),
  wait_generation: shortLabel.nullable(),
  wait_text: bodyText,
  owner: shortLabel.nullable(),
  waiting_on: eventerWaitingOnSchema,
  wiring_status: z.enum(['wired', 'manual', 'unwired', 'exception', 'unknown']),
  listener_ids: z.array(identifier),
  next_check_in: isoDateTime.nullable(),
  freshness: eventerFreshnessSchema.optional(),
}).strict()
export type EventerCardWait = z.infer<typeof eventerCardWaitSchema>

const workerLivenessValues: readonly [ExecutionLiveness, ...ExecutionLiveness[]] = [
  'running',
  'waiting',
  'finished',
  'absent',
  'liveness-not-observed',
]

export const eventerRecipientTargetSchema = z.discriminatedUnion('kind', [
  z.object({
    target_id: identifier,
    kind: z.literal('mate'),
    mate: shortLabel,
    home: shortLabel,
    display_name: shortLabel,
  }).strict(),
  z.object({
    target_id: identifier,
    kind: z.literal('worker'),
    home: shortLabel,
    task_id: shortLabel,
    spawn_gen: shortLabel,
    liveness: z.enum(workerLivenessValues),
    link_status: z.enum(['linked', 'stale', 'finished', 'unknown']),
    display_name: shortLabel,
  }).strict(),
  z.object({
    target_id: identifier,
    kind: z.literal('bot'),
    bot_id: shortLabel,
    route: shortLabel,
    display_name: shortLabel,
  }).strict(),
  z.object({
    target_id: identifier,
    kind: z.literal('endpoint'),
    endpoint_id: shortLabel,
    url: credentialFreeUrl,
    display_name: shortLabel,
  }).strict(),
])
export type EventerRecipientTarget = z.infer<typeof eventerRecipientTargetSchema>

export const eventerDeliveryAttemptSchema = z.object({
  attempt: posInt,
  action_id: identifier,
  idempotency_key: identifier,
  attempted_at: isoDateTime,
  outcome: z.enum(['accepted', 'failed_transient', 'failed_terminal', 'rejected', 'timeout', 'lost_ack']),
  http_status: z.number().int().min(100).max(599).nullable(),
  receipt_id: identifier.nullable(),
  error: bodyText.nullable(),
}).strict()
export type EventerDeliveryAttempt = z.infer<typeof eventerDeliveryAttemptSchema>

export const eventerDeliverySchema = z.object({
  delivery_id: identifier,
  action_id: identifier,
  listener_id: identifier,
  listener_revision: posInt,
  cause: z.enum(['match', 'timeout']),
  match_event_id: identifier.nullable(),
  card_id: identifier.nullable(),
  card_key: shortLabel.nullable(),
  owner: shortLabel.nullable(),
  waiting_on: eventerWaitingOnSchema.nullable(),
  recipient: eventerRecipientTargetSchema,
  status: z.enum(['pending', 'retrying', 'accepted', 'parked', 'obsolete']),
  parked_reason: bodyText.nullable(),
  attempts: z.array(eventerDeliveryAttemptSchema),
  // Receiver acceptance and carried-out execution are distinct facts.
  acceptance: z.object({
    accepted: z.boolean(),
    accepted_at: isoDateTime.nullable(),
    receipt_id: identifier.nullable(),
    via: shortLabel.nullable(),
  }).strict(),
  execution: z.object({
    status: z.enum(['unknown', 'not_started', 'in_progress', 'carried_out', 'failed']),
    observed_at: isoDateTime.nullable(),
    evidence_pointer: shortLabel.nullable(),
    summary: bodyText.nullable(),
  }).strict(),
}).strict().superRefine((delivery, ctx) => {
  if (delivery.match_event_id === null && delivery.cause !== 'timeout') {
    ctx.addIssue({
      code: 'custom',
      path: ['match_event_id'],
      message: 'match_event_id may be null only when cause is timeout',
    })
  }
  if (delivery.status !== 'pending' && delivery.status !== 'obsolete' && delivery.attempts.length === 0) {
    ctx.addIssue({
      code: 'custom',
      path: ['attempts'],
      message: `Delivery with status ${delivery.status} requires at least one attempt`,
    })
  }
  delivery.attempts.forEach((attempt, index, attempts) => {
    if (attempt.action_id !== delivery.action_id || attempt.idempotency_key !== attempts[0]!.idempotency_key) {
      ctx.addIssue({ code: 'custom', path: ['attempts', index], message: 'Retries must preserve action_id and idempotency_key' })
    }
    if (index > 0 && attempt.attempt <= attempts[index - 1]!.attempt) {
      ctx.addIssue({ code: 'custom', path: ['attempts', index, 'attempt'], message: 'Attempt numbers must increase' })
    }
  })
  if ((delivery.status === 'accepted') !== delivery.acceptance.accepted) {
    ctx.addIssue({ code: 'custom', path: ['status'], message: 'Delivery status must agree with receiver acceptance' })
  }
  if (delivery.status === 'parked' && !delivery.parked_reason) {
    ctx.addIssue({ code: 'custom', path: ['parked_reason'], message: 'Parked deliveries require a reason' })
  }
  if (!delivery.acceptance.accepted && delivery.execution.status === 'carried_out') {
    ctx.addIssue({
      code: 'custom',
      path: ['execution', 'status'],
      message: 'Carried-out execution requires an accepted receipt or separate verification',
    })
  }
})
export type EventerDelivery = z.infer<typeof eventerDeliverySchema>

// --- Coverage, journal accounting, history, snapshot, delta, and resume ---

export const eventerSourceAccountingSchema = z.object({
  from_position: nonNegInt,
  journal_position: nonNegInt,
  forwarded: nonNegInt,
  not_selected: nonNegInt,
  restricted: nonNegInt,
}).strict().superRefine((acc, ctx) => {
  if (acc.journal_position < acc.from_position) {
    ctx.addIssue({
      code: 'custom',
      path: ['journal_position'],
      message: 'journal_position must be >= from_position',
    })
  }
})
export type EventerSourceAccounting = z.infer<typeof eventerSourceAccountingSchema>

export const eventerSourceHealthSchema = z.object({
  workflow_scan: z.literal(true).optional(),
  source_id: identifier,
  provider: shortLabel,
  family: eventerFamilySchema,
  health: eventerSourceHealthValueSchema,
  reason: bodyText.nullable(),
  last_observed_at: isoDateTime.nullable(),
  last_success_at: isoDateTime.nullable(),
  fresh_until: isoDateTime.nullable(),
  journal_accounting: eventerSourceAccountingSchema.nullable(),
}).strict()
export type EventerSourceHealth = z.infer<typeof eventerSourceHealthSchema>

export const isBoardSource = (source: { source_id: string | null }) => source.source_id?.startsWith('board:') === true
export const sourceHealthGapId = (sourceId: string) => `gap:source:${sourceId}`
export const hasIncompleteCoverage = (source: EventerSourceHealth) =>
  source.health !== 'ok' || (!isBoardSource(source) && !source.journal_accounting)

export const eventerCoverageGapSchema = z.object({
  gap_id: identifier,
  source_id: identifier.nullable(),
  reason: z.enum(['dropped_events', 'over_accounted', 'history_evicted', 'source_unavailable', 'source_stale', 'unobserved_window']),
  expected_count: nonNegInt.nullable(),
  accounted_count: nonNegInt.nullable(),
  missing_count: nonNegInt.nullable(),
  from_cursor: shortLabel.nullable(),
  to_cursor: shortLabel.nullable(),
  detected_at: isoDateTime,
  detail: bodyText,
}).strict()
export type EventerCoverageGap = z.infer<typeof eventerCoverageGapSchema>

export const eventerListenerOutcomeSchema = z.object({
  listener_id: identifier,
  listener_revision: posInt,
  result: z.enum(['matched', 'partial', 'no_match', 'reset', 'not_evaluated', 'unknown']),
  reason: bodyText.nullable(),
  satisfied_parts: z.array(shortLabel),
  pending_parts: z.array(shortLabel),
  card_key: shortLabel.nullable(),
  delivery_id: identifier.nullable(),
}).strict()
export type EventerListenerOutcome = z.infer<typeof eventerListenerOutcomeSchema>

export const eventerHistoryEntrySchema = z.object({
  cursor: shortLabel,
  sequence: nonNegInt,
  recorded_at: isoDateTime,
  kind: z.enum(['fact', 'state', 'coverage_gap']),
  event: z.union([eventerFactSchema, eventerStateObservationSchema]).nullable(),
  evaluation_status: eventerEvaluationStatusSchema,
  outcome_summary: z.enum(['matched', 'partial', 'no_match', 'not_evaluated', 'unknown', 'coverage_gap']),
  outcomes: z.array(eventerListenerOutcomeSchema),
  affected_card_keys: z.array(shortLabel),
  delivery_ids: z.array(identifier),
  gap: eventerCoverageGapSchema.nullable(),
}).strict().superRefine((entry, ctx) => {
  if (entry.kind === 'coverage_gap') {
    if (!entry.gap || entry.event || entry.outcome_summary !== 'coverage_gap' ||
        entry.evaluation_status === 'complete' || entry.outcomes.length > 0) {
      ctx.addIssue({ code: 'custom', path: ['gap'], message: 'Coverage gaps require gap details and cannot report event results' })
    }
    return
  }
  if (entry.event?.kind !== entry.kind || entry.gap || entry.outcome_summary === 'coverage_gap') {
    ctx.addIssue({ code: 'custom', path: ['event'], message: 'Event payload and summary must agree with the entry kind' })
  }
  const incomplete = (result: string) => result === 'unknown' || result === 'not_evaluated'
  if (entry.evaluation_status === 'complete' &&
      (incomplete(entry.outcome_summary) || entry.outcomes.some(o => incomplete(o.result)))) {
    ctx.addIssue({ code: 'custom', path: ['outcomes'], message: 'Complete evaluation requires known results' })
  }
  if (entry.outcome_summary === 'no_match' && (entry.evaluation_status !== 'complete' ||
      entry.outcomes.some(o => o.result !== 'no_match' && o.result !== 'reset'))) {
    ctx.addIssue({ code: 'custom', path: ['outcome_summary'], message: 'no_match requires complete evaluation without matches or partial progress' })
  }
  if (entry.evaluation_status === 'not_evaluated' &&
      (!incomplete(entry.outcome_summary) || entry.outcomes.some(o => !incomplete(o.result)))) {
    ctx.addIssue({ code: 'custom', path: ['outcomes'], message: 'Unevaluated events cannot claim listener results' })
  }
})
export type EventerHistoryEntry = z.infer<typeof eventerHistoryEntrySchema>

export const eventerRetentionSchema = z.object({
  oldest_cursor: shortLabel.nullable(),
  oldest_sequence: nonNegInt.nullable(),
  newest_cursor: shortLabel.nullable(),
  newest_sequence: nonNegInt.nullable(),
  max_events: posInt,
  max_age_ms: posInt.nullable(),
}).strict().superRefine(({ oldest_cursor, oldest_sequence, newest_cursor, newest_sequence }, ctx) => {
  if ((oldest_cursor === null) !== (oldest_sequence === null) ||
      (newest_cursor === null) !== (newest_sequence === null) ||
      (oldest_sequence === null) !== (newest_sequence === null)) {
    ctx.addIssue({ code: 'custom', message: 'Retention requires both cursor and sequence bounds or none' })
  } else if (oldest_sequence !== null && newest_sequence !== null && oldest_sequence > newest_sequence) {
    ctx.addIssue({ code: 'custom', path: ['oldest_sequence'], message: 'Retention bounds are reversed' })
  }
})
export type EventerRetention = z.infer<typeof eventerRetentionSchema>

export const eventerCoverageSummarySchema = z.object({
  status: z.enum(['complete', 'partial', 'unknown', 'coverage_gap']),
  lag_ms: nonNegInt.nullable(),
  gaps: z.array(eventerCoverageGapSchema),
  sources: z.array(eventerSourceHealthSchema),
}).strict().superRefine(({ status, gaps, sources }, ctx) => {
  if ((status === 'coverage_gap') !== (gaps.length > 0)) {
    ctx.addIssue({ code: 'custom', path: ['gaps'], message: 'Coverage status must agree with reported gaps' })
  }
  if (status === 'complete' && sources.some(hasIncompleteCoverage)) {
    ctx.addIssue({ code: 'custom', path: ['sources'], message: 'Complete coverage requires healthy sources with accounting' })
  }
})
export type EventerCoverageSummary = z.infer<typeof eventerCoverageSummarySchema>

export const eventerSnapshotSchema = z.object({
  schema: z.literal(EVENTER_CONTRACT_SCHEMA),
  server_time: isoDateTime,
  snapshot_watermark: z.object({
    cursor: shortLabel,
    sequence: nonNegInt,
    captured_at: isoDateTime,
  }).strict(),
  retention: eventerRetentionSchema,
  coverage: eventerCoverageSummarySchema,
  listeners: z.array(eventerListenerSchema),
  cards: z.array(eventerCardWaitSchema),
  targets: z.array(eventerRecipientTargetSchema),
  current_states: z.array(eventerStateObservationSchema),
  recent_history: z.array(eventerHistoryEntrySchema),
  deliveries: z.array(eventerDeliverySchema),
}).strict()
export type EventerSnapshot = z.infer<typeof eventerSnapshotSchema>

export const eventerChangeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('event_evaluated'), entry: eventerHistoryEntrySchema }).strict(),
  z.object({ kind: z.literal('state_updated'), state: eventerStateObservationSchema }).strict(),
  z.object({ kind: z.literal('listener_changed'), listener: eventerListenerSchema }).strict(),
  z.object({ kind: z.literal('card_removed'), card_id: identifier }).strict(),
  z.object({ kind: z.literal('card_wait_changed'), card: eventerCardWaitSchema }).strict(),
  z.object({ kind: z.literal('delivery_updated'), delivery: eventerDeliverySchema }).strict(),
  z.object({ kind: z.literal('source_removed'), source_id: identifier, coverage: eventerCoverageSummarySchema }).strict(),
  z.object({ kind: z.literal('source_health_changed'), source: eventerSourceHealthSchema }).strict(),
  z.object({ kind: z.literal('coverage_gap_recorded'), gap: eventerCoverageGapSchema }).strict(),
])
export type EventerChange = z.infer<typeof eventerChangeSchema>

export const eventerDeltaSchema = z.object({
  schema: z.literal(EVENTER_CONTRACT_SCHEMA),
  server_time: isoDateTime,
  previous_cursor: shortLabel,
  cursor: shortLabel,
  sequence: nonNegInt,
  replay_side_effects: z.literal(false),
  changes: z.array(eventerChangeSchema),
}).strict()
export type EventerDelta = z.infer<typeof eventerDeltaSchema>

export const eventerHistoryResumeSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('ok'),
    schema: z.literal(EVENTER_CONTRACT_SCHEMA),
    server_time: isoDateTime,
    cursor: shortLabel,
    next_cursor: shortLabel.nullable(),
    has_more: z.boolean(),
    retention: eventerRetentionSchema,
    coverage: eventerCoverageSummarySchema,
    entries: z.array(eventerHistoryEntrySchema),
  }).strict(),
  z.object({
    status: z.literal('expired_cursor'),
    schema: z.literal(EVENTER_CONTRACT_SCHEMA),
    server_time: isoDateTime,
    requested_cursor: shortLabel,
    retention: eventerRetentionSchema,
    rebuild_required: z.literal(true),
    reason: bodyText,
  }).strict(),
  z.object({
    status: z.literal('history_gap'),
    schema: z.literal(EVENTER_CONTRACT_SCHEMA),
    server_time: isoDateTime,
    requested_cursor: shortLabel,
    gap: eventerCoverageGapSchema,
    retention: eventerRetentionSchema,
    rebuild_required: z.boolean(),
    entries: z.array(eventerHistoryEntrySchema),
  }).strict(),
  z.object({
    status: z.literal('unknown'),
    schema: z.literal(EVENTER_CONTRACT_SCHEMA),
    server_time: isoDateTime,
    reason: bodyText,
  }).strict(),
]).superRefine((resume, ctx) => {
  if (resume.status !== 'ok') return
  const { entries, cursor, next_cursor, has_more } = resume
  const last = entries[entries.length - 1]
  if (has_more && (!next_cursor || next_cursor === cursor)) {
    ctx.addIssue({ code: 'custom', path: ['next_cursor'], message: 'More pages require an advancing cursor' })
  }
  if (next_cursor !== null && next_cursor !== (last?.cursor ?? cursor)) {
    ctx.addIssue({ code: 'custom', path: ['next_cursor'], message: 'Cursor must reflect the last returned entry' })
  }
  if (entries.some((entry, i) => entry.cursor === cursor || (i > 0 && entry.sequence <= entries[i - 1]!.sequence))) {
    ctx.addIssue({ code: 'custom', path: ['entries'], message: 'Resume entries must advance in sequence after the requested cursor' })
  }
})
export type EventerHistoryResume = z.infer<typeof eventerHistoryResumeSchema>

export const eventerReplayFixtureBundleSchema = z.object({
  schema: z.literal(EVENTER_CONTRACT_SCHEMA),
  description: bodyText,
  snapshot: eventerSnapshotSchema,
  deltas: z.array(eventerDeltaSchema),
  resume_examples: z.array(eventerHistoryResumeSchema),
}).strict()
export type EventerReplayFixtureBundle = z.infer<typeof eventerReplayFixtureBundleSchema>

/**
 * Reconciles event stream totals (`forwarded + not_selected + restricted`)
 * against the expected journal event total without reading restricted payloads.
 * A retained checkpoint still contributes counts even when source health prevents
 * complete coverage. Missing checkpoints and totals above or below the expected
 * count also produce gaps.
 */
export function reconcileJournalAccounting(
  sources: readonly EventerSourceHealth[],
  expectedJournalTotal: number,
  nowIso: string,
): {
  status: 'complete' | 'coverage_gap'
  accountedTotal: number
  forwardedTotal: number
  notSelectedTotal: number
  restrictedTotal: number
  gaps: EventerCoverageGap[]
} {
  let forwardedTotal = 0
  let notSelectedTotal = 0
  let restrictedTotal = 0
  const gaps: EventerCoverageGap[] = []

  for (const source of sources) {
    if (isBoardSource(source)) continue
    const acc = source.journal_accounting
    if (!acc || source.health !== 'ok') {
      gaps.push({
        gap_id: sourceHealthGapId(source.source_id),
        source_id: source.source_id,
        reason: source.health === 'stale' ? 'source_stale'
          : source.health === 'partial' || source.health === 'unknown' ? 'unobserved_window' : 'source_unavailable',
        expected_count: null,
        accounted_count: null,
        missing_count: null,
        from_cursor: null,
        to_cursor: null,
        detected_at: nowIso,
        detail: acc ? `Source ${source.source_id} is ${source.health}`
          : `Source ${source.source_id} has no journal accounting checkpoint`,
      })
    }
    if (!acc) continue
    forwardedTotal += acc.forwarded
    notSelectedTotal += acc.not_selected
    restrictedTotal += acc.restricted
  }

  const accountedTotal = forwardedTotal + notSelectedTotal + restrictedTotal
  if (accountedTotal !== expectedJournalTotal) {
    const delta = expectedJournalTotal - accountedTotal
    gaps.push({
      gap_id: `gap:journal-mismatch:${accountedTotal}:${expectedJournalTotal}`,
      source_id: null,
      reason: delta > 0 ? 'dropped_events' : 'over_accounted',
      expected_count: expectedJournalTotal,
      accounted_count: accountedTotal,
      missing_count: delta > 0 ? delta : null,
      from_cursor: null,
      to_cursor: null,
      detected_at: nowIso,
      detail: delta > 0
        ? `Accounted ${accountedTotal} of ${expectedJournalTotal} journal events (${delta} missing)`
        : `Accounted ${accountedTotal} events against ${expectedJournalTotal} journal rows`,
    })
  }

  return {
    status: gaps.length === 0 ? 'complete' : 'coverage_gap',
    accountedTotal,
    forwardedTotal,
    notSelectedTotal,
    restrictedTotal,
    gaps,
  }
}

// --- Read-only waiting-card comparison report ---

export const eventerWaitComparisonConditionSchema = z.object({
  raw_text: bodyText,
  target_id: shortLabel.nullable(),
  typed: z.object({
    topic: shortLabel,
    field: shortLabel,
    equals: scalarSchema,
    reason: z.string().max(4000),
  }).strict().nullable(),
  parse_error: bodyText.nullable(),
}).strict()
export type EventerWaitComparisonCondition = z.infer<typeof eventerWaitComparisonConditionSchema>

export const eventerWaitComparisonSourceSchema = z.object({
  source_id: identifier,
  provider: shortLabel,
  health: eventerSourceHealthValueSchema,
  freshness: eventerFreshnessSchema,
  reason: bodyText.nullable(),
  last_observed_at: isoDateTime.nullable(),
  last_success_at: isoDateTime.nullable(),
  fresh_until: isoDateTime.nullable(),
}).strict()
export type EventerWaitComparisonSource = z.infer<typeof eventerWaitComparisonSourceSchema>

export const eventerWaitComparisonProposalSchema = z.object({
  status: z.literal('proposal'),
  basis: z.literal('deterministic_wait_marker'),
  family: eventerFamilySchema,
  label: shortLabel,
  condition: eventerConditionSchema,
  lifetime: eventerLifetimeSchema,
  action: z.object({
    kind: z.literal('wake_me'),
  }).strict(),
  note: bodyText,
}).strict()
export type EventerWaitComparisonProposal = z.infer<typeof eventerWaitComparisonProposalSchema>

export const eventerWaitComparisonProofSchema = z.object({
  listener_id: identifier,
  revision: posInt,
  operation_id: identifier,
  status: z.literal('armed'),
  armed_at: isoDateTime,
  family: eventerFamilySchema,
  label: shortLabel,
  condition: eventerConditionSchema,
  lifetime: eventerLifetimeSchema,
  action: eventerListenerActionSchema,
  target_id: identifier,
  card_binding: z.object({
    card_id: identifier,
    card_key: shortLabel,
    wait_generation: shortLabel,
  }).strict(),
}).strict()
export type EventerWaitComparisonProof = z.infer<typeof eventerWaitComparisonProofSchema>

export const eventerWaitComparisonExceptionSchema = z.object({
  operation_id: identifier,
  wait_generation: shortLabel,
  condition: bodyText,
  reason: bodyText,
  owner: shortLabel,
  next_check_in: z.union([z.string().date(), isoDateTime]),
  recorded_by: shortLabel,
  recorded_at: isoDateTime,
}).strict()
export type EventerWaitComparisonException = z.infer<typeof eventerWaitComparisonExceptionSchema>

export const eventerWaitRegistrationStateValues = [
  'registered',
  'manual_exception',
  'paused_registration',
  'pending_registration',
  'failed_registration',
  'unregistered',
] as const
export const eventerWaitRegistrationStateSchema = z.enum(eventerWaitRegistrationStateValues)
export type EventerWaitRegistrationState = z.infer<typeof eventerWaitRegistrationStateSchema>

export const eventerWaitComparisonEntrySchema = z.object({
  wait: z.object({
    card_id: identifier,
    card_key: shortLabel,
    title: shortLabel,
    url: credentialFreeUrl,
    project: shortLabel,
    status: shortLabel,
    wait_generation: shortLabel.nullable(),
    next_check_in: isoDateTime.nullable(),
    waiting_on: eventerWaitingOnSchema,
  }).strict(),
  type: z.enum(waitingForTypes),
  condition: eventerWaitComparisonConditionSchema,
  source: eventerWaitComparisonSourceSchema,
  event_sources: z.array(eventerWaitComparisonSourceSchema),
  owner: shortLabel.nullable(),
  proposed_listener: eventerWaitComparisonProposalSchema.nullable(),
  registration_state: eventerWaitRegistrationStateSchema,
  proof_of_registration: eventerWaitComparisonProofSchema.nullable(),
  manual_exception: eventerWaitComparisonExceptionSchema.nullable(),
  needs_person_reason: bodyText.nullable(),
}).strict().superRefine((entry, ctx) => {
  if (entry.proof_of_registration && entry.needs_person_reason !== null) {
    ctx.addIssue({
      code: 'custom',
      path: ['needs_person_reason'],
      message: 'Verified registrations must not also require a person',
    })
  }
  if (!entry.proof_of_registration && !entry.needs_person_reason) {
    ctx.addIssue({
      code: 'custom',
      path: ['needs_person_reason'],
      message: 'Waiting cards without active proof of registration must explain why a person is needed',
    })
  }
})
export type EventerWaitComparisonEntry = z.infer<typeof eventerWaitComparisonEntrySchema>

export const eventerWaitComparisonReportSchema = z.object({
  schema: z.literal(EVENTER_CONTRACT_SCHEMA),
  read_only: z.literal(true),
  generated_at: isoDateTime,
  board_coverage: z.object({
    status: z.enum(['complete', 'partial', 'unknown', 'coverage_gap']),
    sources: z.array(eventerWaitComparisonSourceSchema),
  }).strict(),
  summary: z.object({
    total_waiting_cards: nonNegInt,
    registered_count: nonNegInt,
    manual_exception_count: nonNegInt,
    paused_count: nonNegInt,
    pending_count: nonNegInt,
    failed_count: nonNegInt,
    unregistered_count: nonNegInt,
    needs_person_count: nonNegInt,
    with_proposal_count: nonNegInt,
  }).strict(),
  cards: z.array(eventerWaitComparisonEntrySchema).superRefine((cards, ctx) => {
    const seen = new Set<string>()
    cards.forEach((entry, index) => {
      if (seen.has(entry.wait.card_id)) {
        ctx.addIssue({
          code: 'custom',
          path: [index, 'wait', 'card_id'],
          message: `Duplicate waiting card ${entry.wait.card_id} in report`,
        })
      }
      seen.add(entry.wait.card_id)
    })
  }),
}).strict()
export type EventerWaitComparisonReport = z.infer<typeof eventerWaitComparisonReportSchema>

const publishedEventTypePattern = /^mate\.(.+)\.([a-z][a-z0-9_-]*)\.v[1-9]\d*$/

export function publishedEventDisplayName(eventType: string, displayText?: string | null): string {
  if (typeof displayText === 'string' && displayText.trim() && displayText !== eventType) return displayText.trim()
  const match = publishedEventTypePattern.exec(eventType)
  if (!match) return eventType
  let sender = match[1]!
  try {
    sender = decodeURIComponent(sender)
  } catch {
    // Keep the encoded sender when the type is not valid URI text.
  }
  return `${sender}: ${match[2]!.replace(/[-_]+/g, ' ')}`
}

export function eventDisplaySummary(event: { kind: string; summary: string; event_type?: string } | null | undefined): string {
  if (!event) return 'Event recorded'
  const raw = event.kind === 'fact' ? event.event_type : event.kind === 'state' ? event.summary : undefined
  if (!raw || !publishedEventTypePattern.test(raw)) return event.summary
  return publishedEventDisplayName(raw, event.summary)
}
