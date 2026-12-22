/**
 * TinSnips shared review packet and mobile review state types.
 * Mirrors the v0 shared fields contract without coupling to any backend transport.
 */

import type { PacketPresentationOverlay } from './presentation'

export type ImportKind = 'live' | 'inferred'

export type FindingState =
  | 'pass'
  | 'fail'
  | 'missing'
  | 'inaccessible'
  | 'stale'
  | 'blocked'
  | 'substitute'
  | 'waived'
  | 'unknown'

export type FindingBasis = 'reported' | 'independent'

export type RecommendationAction = 'accept' | 'return' | 'needs_owner' | 'gathering'

export type ReviewDestination = 'Done' | 'Waiting for Prod Release' | 'In Progress' | 'Needs Review'

export interface RelatedCardRef {
  key: string
  reason: string
}

export interface BuildRef {
  kind: string
  revision: string
  url: string | null
  replaced_revision?: string | null
}

export interface CriterionOutcome {
  given: string
  when: string
  expect: string
  fails_if: string
}

export interface CriterionSetup {
  environment: string
  role: string
  data: string
  equipment: string
  steps: string[]
}

export interface PlanCriterion {
  criterion_id: string
  outcome: CriterionOutcome
  method: string
  setup: CriterionSetup
  proof_required: string
  reviewer: string
  owner_reserved: string | null
  release_checks: string[]
}

export interface EvidenceSource {
  kind: string
  id: string
  url: string | null
}

export interface EvidenceMedia {
  kind: 'video' | 'image' | 'log'
  url: string
  caption: string
}

export interface EvidenceItem {
  evidence_id: string
  criterion_ids: string[]
  source: EvidenceSource
  captured_at: string
  environment: string
  role: string
  build_revision: string
  reported_by: string
  access: 'available' | 'inaccessible'
  access_reason?: string
  media: EvidenceMedia[]
}

export interface FindingWaiver {
  source: string
  scope: string
}

export interface CriterionFinding {
  criterion_id: string
  state: FindingState
  basis: FindingBasis
  verifier: string
  checked_at: string
  evidence_ids: string[]
  note: string
  waiver?: FindingWaiver
}

export interface Recommendation {
  action: RecommendationAction
  destination: ReviewDestination
  eligible: boolean
  blockers: string[]
  remaining_question: string | null
  intent: string
  unmet_criterion_ids: string[]
}

export interface TinSnipCaption {
  start_s: number
  end_s: number
  text: string
}

export interface TinSnipChapter {
  chapter_id: string
  card_key: string
  title: string
  start_s: number
  end_s: number
  criterion_ids: string[]
  open_question: string | null
}

export interface TinSnip {
  snip_id: string
  source_packet_version: string
  media_url: string
  poster_url: string
  duration_s: number
  captions: TinSnipCaption[]
  chapters: TinSnipChapter[]
}

export type OwnerChoice =
  | {
      kind: 'ship'
      destination: ReviewDestination
    }
  | {
      kind: 'later'
      position_s: number
    }
  | {
      kind: 'more_evidence'
      request_text: string
      prefilled_from: string | null
      confirmed_at: string
    }
  | {
      kind: 'request_changes'
      reason: string
      confirmed_at: string
    }

export interface EvidenceRequest {
  request_id: string
  card_key: string
  review_cycle_id: string
  text: string
  requested_at: string
  state: 'open' | 'answered' | 'blocked'
  result: {
    evidence_ids: string[]
    blocker: string | null
  }
}

export interface CardGroup {
  group_id: string
  title: string
  summary: string
}

export interface ReviewPacket {
  card_key: string
  card_title: string
  owner_name: string
  group_id: string | null
  group_title: string | null
  review_cycle_id: string
  contract_version: string | null
  build: BuildRef
  packet_version: string
  assembled_at: string
  import_kind: ImportKind
  related_cards: RelatedCardRef[]
  plan: PlanCriterion[]
  evidence: EvidenceItem[]
  findings: CriterionFinding[]
  recommendation: Recommendation
  snip: TinSnip | null
  /** Optional simulated updated clip used only by the sample "return with new proof" action. */
  sample_resolved_snip?: TinSnip
  /** Marks cards backed by real private footage in simulated demo mode. */
  is_real_footage?: boolean
}

export interface QueueReport {
  snapshot_id: string
  taken_at: string
  coverage: {
    complete: boolean
    expected: number
    read: number
    reason: string | null
  }
  counts: {
    found: number
    inaccessible: number
    incomplete: number
    stale: number
  }
}

export interface BatchSelectionItem {
  card_key: string
  review_cycle_id: string
  contract_version: string | null
  packet_version: string
  build_revision: string
  verb: 'accept'
  destination: ReviewDestination
}

export interface BatchSelection {
  selection_id: string
  snapshot_id: string
  filter: QueueFilterKey
  simulate_mixed_outcomes?: boolean
  items: BatchSelectionItem[]
}

export interface ApprovalRecordItem {
  card_key: string
  destination: ReviewDestination
  result: 'accepted' | 'skipped' | 'failed' | 'uncertain'
  reason: string
  receipt: string
  read_back_at: string
}

export interface ApprovalRecord {
  operation_id: string
  selection_id: string
  approved_by: string
  approved_at: string
  simulated: boolean
  items: ApprovalRecordItem[]
}

export interface ReturnRecord {
  operation_id: string
  submitted_at: string
  simulated: boolean
  items: Array<{
    card_key: string
    reason: string
    receipt: string
  }>
}

export type QueueFilterKey =
  | 'all'
  | 'eligible'
  | 'done'
  | 'waiting_prod'
  | 'exceptions'
  | 'gathering'
  | 'group_checkout'
  | 'group_telemetry'

export interface CardReviewState {
  choice: OwnerChoice | null
  playback_position_s: number
  evidence_request: EvidenceRequest | null
  revision_review_required?: {
    previous_version: string
    current_version: string
  } | null
}

export interface TinSnipsWorkspaceState {
  snapshot_id: string
  packets: ReviewPacket[]
  groups: CardGroup[]
  queue_report: QueueReport
  selected_keys: string[]
  card_states: Record<string, CardReviewState>
  presentation_overlays?: Record<string, PacketPresentationOverlay>
  active_filter: QueueFilterKey
  search_query: string
  current_page: number
  active_exception_key: string | null
  last_approval: ApprovalRecord | null
  last_return: ReturnRecord | null
  later_arrival_injected: boolean
  notice: string | null
}

export interface TinSnipsAdapter {
  readonly isSample: boolean
  loadInitialState(): TinSnipsWorkspaceState
  persistState(state: TinSnipsWorkspaceState): void
  resetSample(): TinSnipsWorkspaceState
  simulateBatchApprove(
    state: TinSnipsWorkspaceState,
    selection: BatchSelection,
  ): { nextState: TinSnipsWorkspaceState; record: ApprovalRecord }
  simulateReturnChanges(
    state: TinSnipsWorkspaceState,
    cardKeys: string[],
  ): { nextState: TinSnipsWorkspaceState; record: ReturnRecord }
  simulateEvidenceOutcome(
    state: TinSnipsWorkspaceState,
    cardKey: string,
    outcome: 'answered' | 'blocked',
  ): TinSnipsWorkspaceState
  simulateLaterArrival(state: TinSnipsWorkspaceState): TinSnipsWorkspaceState
  simulateRevisionChange?(state: TinSnipsWorkspaceState, cardKey: string): TinSnipsWorkspaceState
}
