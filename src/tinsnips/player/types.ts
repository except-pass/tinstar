import type {
  ChapterPresentation,
  PresentationBlock,
  TimeRange,
} from '../presentation'

export interface SourceJumpEvent {
  card_key: string
  chapter_id: string
  block_id: string | null
  criterion_ids: string[]
  source_evidence_ids: string[]
  source_url: string | null
  source_time_s: number
  build_revision: string | null
  site_or_device: string | null
  access_allowed: boolean
  blocked_reason: string | null
}

export interface PlaybackAccessInput {
  cardKey: string
  chapterId: string
  buildRevision: string | null
  sourceEvidenceIds: string[]
  mediaUrl: string | null
  accessPolicyNote?: string | null
}

export interface PlaybackAccessResult {
  allowed: boolean
  reason: string | null
}

/**
 * Access is re-checked at playback via this injected function.
 * The default implementation is closed (returns allowed: false).
 */
export type PlaybackAccessChecker = (
  input: PlaybackAccessInput,
) => PlaybackAccessResult | Promise<PlaybackAccessResult>

export type ChapterFallbackKind =
  | 'missing_media'
  | 'render_failed'
  | 'access_denied'
  | 'stale_build'

export interface ChapterFallbackNotice {
  kind: ChapterFallbackKind
  reason: string
  previous_build_revision?: string | null
  current_build_revision?: string | null
}

export interface PlayerChapterItem {
  chapter: ChapterPresentation
  title: string
  /** Opening statement: what was asked for. */
  intent: string
  /** Closing statement: remaining open question. */
  open_question: string | null
  /** Closing statement: Inspector proposed action (informational only, no action buttons). */
  proposed_action: string | null
  /** Card build revision shown on the chapter and carried on source jumps. */
  build_revision: string | null
  /** Device, lab, or site label shown on the chapter. */
  site_or_device: string | null
  /** Card outcome summary kept separate per card when multiple cards share one clip. */
  card_outcome_label?: string | null
  /** Chapter duration in seconds (aims at 15-45s or shorter). */
  duration_s: number
  /** Optional explicit primary original source URL for the chapter. */
  primary_source_url?: string | null
  /** Optional fallback/staleness notice injected by the producer or state checker. */
  fallback?: ChapterFallbackNotice | null
  /** Optional expected current build revision to detect outdated clips at playback. */
  expected_build_revision?: string | null
  /** Optional access policy note inherited from original evidence. */
  access_policy_note?: string | null
}

export interface TinSnipsPlayerHandle {
  play: () => void
  pause: () => void
  seek: (timeS: number) => void
  restorePosition: (index: number, timeS: number, paused: boolean) => void
  getCurrentChapter: () => PlayerChapterItem | null
  getCurrentTime: () => number
  setCaptionsOn: (on: boolean) => void
  openOriginal: (block?: PresentationBlock) => void
}

export interface TinSnipsPlayerProps {
  chapters: PlayerChapterItem[]
  initialChapterIndex?: number
  initialTimeS?: number
  initialPaused?: boolean
  initialCaptionsOn?: boolean
  /**
   * Injected playback access check. Defaults to closed (`DEFAULT_CLOSED_ACCESS_CHECKER`).
   */
  accessChecker?: PlaybackAccessChecker
  /**
   * Called whenever the reviewer opens the original source from the player or a block.
   */
  onSourceJump?: (event: SourceJumpEvent) => void
  onChapterChange?: (chapter: PlayerChapterItem, index: number) => void
  onTimeChange?: (timeS: number, chapter: PlayerChapterItem) => void
  onPausedChange?: (paused: boolean) => void
  onCaptionsChange?: (captionsOn: boolean) => void
}

export interface RangePlaybackWindow {
  range: TimeRange
  durationS: number
}
