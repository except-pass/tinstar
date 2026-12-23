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
  EventerWaitingOn,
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

export type CardWaitIntentPhase =
  | 'intent_written'
  | 'listener_pending'
  | 'card_written'
  | 'armed'
  | 'failed'
  | 'cancelled'

export interface CardWaitBlocker {
  type: 'Actor' | 'Event'
  target: string
  unblocks_when: string
}

export interface CardWaitIntent {
  operation_id: string
  jira_actor: string
  request_signature: string
  card_id: string
  issue_id: string
  card_key: string
  expected_from_status: string
  expected_owner: string | null
  pre_wait_generation: string | null
  wait_generation: string | null
  blocker: CardWaitBlocker
  next_check_in: string
  listener_id: string
  caller: EventerCaller
  family: EventerFamily
  label: string
  condition: EventerCondition
  lifetime: EventerLifetime
  action: EventerListenerAction
  target: ResolvedTargetBinding
  waiting_on: EventerWaitingOn
  phase: CardWaitIntentPhase
  status_reason: string | null
  armed_after_seq: number | null
  armed_at_ms: number | null
  created_at: string
  updated_at: string
}

export interface ManualWaitExceptionRecord {
  operation_id: string
  card_id: string
  card_key: string
  wait_generation: string
  blocker: CardWaitBlocker
  condition: string
  reason: string
  owner: string
  next_check_in: string
  recorded_by: string
  recorded_at: string
  active: boolean
}

export interface PreWaitCardSnapshot {
  card_id: string
  issue_id: string
  card_key: string
  status: string
  owner: string | null
  blocker: CardWaitBlocker | null
  native_blocker_count: number
  wait_generation: string | null
  block_offered: boolean
  matches_requested_wait: boolean
  card_view: unknown
}

export type CardWaitWriteResult =
  | {
      outcome: 'saved'
      code: 'confirmed' | 'already-saved'
      wait_generation: string
      card_key: string
      owner: string | null
      card: unknown
    }
  | {
      outcome: 'partially-saved' | 'not-saved'
      code: 'invalid-work' | 'unconfirmed' | 'jira-unavailable' | 'owner-only'
      message: string
    }

export type CardWaitRecheckResult =
  | {
      status: 'matched'
      card_key: string
      owner: string | null
      wait_generation: string
      inward_blocks_open: boolean
      has_second_wait: boolean
      snapshot: unknown
    }
  | {
      status: 'mismatch'
      reason: string
    }
  | {
      status: 'unavailable'
      reason: string
    }

export type CardWaitResolveResult =
  | {
      status: 'resolved'
      receipt_id: string
      summary: string
    }
  | {
      status: 'kept_waiting'
      receipt_id: string
      summary: string
    }
  | {
      status: 'held'
      reason: string
    }
  | {
      status: 'mismatch'
      reason: string
    }
  | {
      status: 'unavailable'
      reason: string
    }

export interface CardWaitAdapter {
  readPreWaitCard(cardId: string, expectedBlocker?: CardWaitBlocker, expectedNextCheckIn?: string): Promise<PreWaitCardSnapshot>
  isOwnerAnotherHome(cardOwner: string | null, caller: { id: string; kind: string; mate?: string; home?: string }): boolean
  writeConditionalBlockWait(params: {
    card_id: string
    operation_id: string
    actor: string
    blocker: CardWaitBlocker
    next_check_in: string
    reason?: string
    evidence?: string
    expected_from_status: string
    expected_owner: string | null
    expected_pre_wait_generation: string | null
  }): Promise<CardWaitWriteResult>
  readBackCardWait(cardId: string, expectedBlocker: CardWaitBlocker, expectedNextCheckIn: string, pending?: CardWaitIntent): Promise<
    | { status: 'confirmed'; wait_generation: string; card_key: string; owner: string | null; card: unknown }
    | { status: 'not_waiting'; reason: string }
    | { status: 'unavailable'; reason: string }
  >
  recheckCardWait(params: {
    card_id: string
    card_key: string
    wait_generation: string
    expected_owner: string | null
    expected_blocker?: CardWaitBlocker
    resolve_stage?: string | null
    resolve_operation_id?: string
  }): Promise<CardWaitRecheckResult>
  resolveCardWait(params: {
    card_id: string
    card_key: string
    delivery_id: string
    listener_id: string
    wait_generation: string
    match_event_id: string | null
    condition_summary: string
    has_other_active_eventer_waits: boolean
    snapshot: unknown
  }): Promise<CardWaitResolveResult>
}
