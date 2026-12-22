import type {
  EventerCaller,
  EventerCondition,
  EventerCoverageGap,
  EventerEvaluationStatus,
  EventerFact,
  EventerFamily,
  EventerLifetime,
  EventerListener,
  EventerListenerAction,
  EventerListenerOutcome,
  EventerRecipientTarget,
  EventerSourceHealth,
  EventerStateObservation,
} from '../../shared/eventer'

export interface PartProgress {
  satisfied: boolean
  matched_at_ms: number | null
  expires_at_ms: number | null
  event_id: string | null
}

export interface CountEventRecord {
  event_id: string
  at_ms: number
  period_key: string | null
  distinct_key: string | null
  is_reset: boolean
}

export interface WatchProgress {
  seen_event_ids: string[]
  last_state_matched: boolean
  last_state_event_id: string | null
  last_state_revision: number | null
  last_state_observed_at_ms: number | null
  timer_fired: boolean
  parts: Record<string, PartProgress>
  part_last_state_matched: Record<string, boolean>
  part_last_state_event_id: Record<string, string | null>
  part_last_state_revision: Record<string, number | null>
  part_last_state_observed_at_ms: Record<string, number | null>
  count_records: CountEventRecord[]
  count_streak: number
  count_last_period_key: string | null
  count_distinct_keys: Array<{ key: string; at_ms: number; period_key: string | null }>
  missing_saw_expected: boolean
  missing_seen_event_id: string | null
  missing_had_gap: boolean
  missing_gap_reason: string | null
}

export function createInitialProgress(): WatchProgress {
  return {
    seen_event_ids: [],
    last_state_matched: false,
    last_state_event_id: null,
    last_state_revision: null,
    last_state_observed_at_ms: null,
    timer_fired: false,
    parts: {},
    part_last_state_matched: {},
    part_last_state_event_id: {},
    part_last_state_revision: {},
    part_last_state_observed_at_ms: {},
    count_records: [],
    count_streak: 0,
    count_last_period_key: null,
    count_distinct_keys: [],
    missing_saw_expected: false,
    missing_seen_event_id: null,
    missing_had_gap: false,
    missing_gap_reason: null,
  }
}

export interface StoredWatch {
  listener: EventerListener
  armed_at_ms: number
  armed_after_seq: number
  progress: WatchProgress
  due_at_ms: number | null
}

export type StreamCategory = 'facts' | 'states' | 'workflows'

export interface StreamConsumerCatchup {
  stream: string
  connected: boolean
  caughtUp: boolean
  caughtUpAtMs: number | null
  disconnectedSinceMs: number | null
  reason?: string | null
}

export interface TickCatchupContext {
  streams: ReadonlyMap<StreamCategory, StreamConsumerCatchup>
  graceMs: number
}

export type EvaluationInput =
  | {
      kind: 'registration_check'
      currentStates: ReadonlyMap<string, EventerStateObservation>
      sourceHealth: ReadonlyMap<string, EventerSourceHealth>
    }
  | {
      kind: 'fact'
      event: EventerFact
      sequence: number
      currentStates: ReadonlyMap<string, EventerStateObservation>
      sourceHealth?: EventerSourceHealth
    }
  | {
      kind: 'state'
      state: EventerStateObservation
      sequence: number
      currentStates: ReadonlyMap<string, EventerStateObservation>
      sourceHealth?: EventerSourceHealth
    }
  | {
      kind: 'tick'
      currentStates: ReadonlyMap<string, EventerStateObservation>
      sourceHealth: ReadonlyMap<string, EventerSourceHealth>
      coverageGaps: readonly EventerCoverageGap[]
      catchup?: TickCatchupContext
    }

export interface EvaluationDecision {
  progress: WatchProgress
  nextStatus: EventerListener['status']
  nextStatusReason: string | null
  nextPartialState: EventerListener['partial_state']
  nextDueAtMs: number | null
  evaluationStatus: EventerEvaluationStatus
  outcome: EventerListenerOutcome | null
  reservation: {
    cause: 'match' | 'timeout'
    reservationKey: string
    matchEventId: string | null
    reason: string
  } | null
}

export interface ResolvedTargetBinding {
  recipient: EventerRecipientTarget
  local?: boolean
  home?: string
  webhookUrl?: string
  webhookTokenFile?: string
}

export interface WatchRegistrationInput {
  operation_id: string
  label: string
  family?: EventerFamily
  condition: EventerCondition
  lifetime: EventerLifetime
  action: EventerListenerAction
  caller: EventerCaller
  target: ResolvedTargetBinding
}
