import type {
  EvidenceCategory,
  NarrationCue,
  PresentationFormat,
  SilentStretch,
  TimeRange,
  ChapterPresentation,
  DemonstrationFocusArea,
  MeasurementRow,
  SequenceStep,
} from '../../../tinsnips/presentation'
import type { EvidenceItem, ReviewPacket, TinSnip, TinSnipCaption } from '../../../shared/reviewPacket'

export interface ProducerAccessRule {
  allowed: boolean
  reason: string | null
  inherited_from_evidence_ids: string[]
  policy_note?: string | null
}

export type ProducerAccessChecker = (input: {
  card_key: string
  evidence_ids: string[]
  source_paths: string[]
}) => ProducerAccessRule | Promise<ProducerAccessRule>

export interface ProducerSourceMedia {
  card_key?: string
  evidence_id: string
  media_kind: 'video' | 'image' | 'log'
  /** Local filesystem path to authorized source material (optional if media is missing/inaccessible). */
  local_path: string | null
  /** URL/relative path exposed to the player when authorized. */
  public_or_private_url: string | null
  poster_url?: string | null
  captured_at?: string | null
  build_revision?: string | null
  has_original_audio?: boolean
  access: EvidenceItem['access']
}

export interface ProducerBeforeAfterSpec {
  before_evidence_id: string
  after_evidence_id: string
  before_label: string
  after_label: string
  sync_playback?: boolean
  default_mode?: 'slider' | 'auto_wipe' | 'side_by_side'
}

export interface ProducerReferenceActualSpec {
  reference_label: string
  reference_revision: string
  reference_media_kind: 'image' | 'video'
  reference_url: string
  reference_notes?: string | null
  actual_label: string
  actual_evidence_id: string
  actual_notes?: string | null
  differences: string[]
}

interface CardContext {
  review_cycle_id: string
  build_revision: string
  evidence_version: string
  site_or_device: string | null
  intent_line: string
  open_question: string | null
  proposed_action: string | null
}

/**
 * Turns a cut into a spoken clip. The picture is held before and after the
 * original, so narration never lies over original sound. Times are clip times.
 */
export interface NarratedClipSpec {
  hold_before_s: number
  hold_after_s: number
  frame: { width: number; height: number }
  /** False for a sound-only recording. */
  has_video?: boolean
  has_audio: boolean
  mono_audio?: boolean
  voice: Array<{ path: string; start_s: number }>
  labels: Array<{ start_s: number; end_s: number; text: string }>
  /** Pictures shown in order when the chapter has no recording. */
  stills?: Array<{ evidence_id: string; duration_s: number }>
}

export interface ProducerChapterDirection extends Partial<CardContext> {
  chapter_id: string
  card_key: string
  title: string
  criterion_ids: string[]
  formats: PresentationFormat[]
  source_evidence_ids: string[]
  evidence_categories?: EvidenceCategory[]
  original_time_range: TimeRange | null
  decisive_moment_s?: number | null
  /** When true, the producer cuts a separate MP4 instead of playing the original file with a range. */
  cut_required?: boolean
  keep_original_audio?: boolean
  narrated?: NarratedClipSpec
  silent_stretches?: SilentStretch[]
  focus_area?: DemonstrationFocusArea | null
  before_after?: ProducerBeforeAfterSpec
  reference_actual?: ProducerReferenceActualSpec
  measurements?: MeasurementRow[]
  sequence_steps?: SequenceStep[]
  captions?: TinSnipCaption[]
  narration_cues?: NarrationCue[]
  summary?: string
  /** Plain sentence describing what to listen for during original-sound stretches (never states a pass). */
  listen_for?: string
  /** Plain sentence describing what the reviewer should check at the end of the clip. */
  what_to_check?: string
  card_outcome_label?: string | null
  reconstruction_disclaimer?: string | null
}

export interface ProducerDirections extends CardContext {
  card_key: string
  /** Aim for 15–45s or shorter. A positive source range overrides this target. Each chapter is capped at 60s. */
  target_duration_s?: number
  chapters: ProducerChapterDirection[]
}

export type ProducedClipStatus = 'ready' | 'fallback' | 'superseded'

export type PlaybackMode = 'original_range' | 'cut_clip' | 'interactive_only' | 'summary_only'

export interface ProducedChapterArtifact extends CardContext {
  access_rule: ProducerAccessRule
  source_url: string | null
  artifact_key: string
  generated_paths: string[]
  superseded_by_key?: string
  chapter: ChapterPresentation
  title: string
  duration_s: number
  playback_mode: PlaybackMode
  media_url: string | null
  poster_url: string | null
  caption_vtt_path: string | null
  narration_cues_path: string | null
  card_outcome_label: string | null
  fallback_kind: 'missing_media' | 'render_failed' | 'access_denied' | 'stale_build' | null
  fallback_reason: string | null
}

export interface ProducedClipRecord extends CardContext {
  clip_key: string
  card_key: string
  status: ProducedClipStatus
  access_rule: ProducerAccessRule
  duration_s: number
  snip: TinSnip | null
  chapters: ProducedChapterArtifact[]
  narration_open_point: string
  created_at: string
  superseded_by_key?: string | null
}

export interface ProduceClipResult {
  record: ProducedClipRecord
  cache_hit: boolean
  regenerated_cards: string[]
}

export interface FfmpegExecResult {
  exitCode: number
  stderr: string
  timedOut?: boolean
  busy?: boolean
}

export type FfmpegExecutor = (
  args: string[],
  options?: { timeoutMs?: number },
) => Promise<FfmpegExecResult>

export type MemoryLimitWrapper = (
  binary: string,
  args: string[],
) => { command: string; args: string[]; kind: 'prlimit' | 'systemd-run' }

export type LockMode = 'wait' | 'fail_fast'

export interface ProduceClipOptions {
  directions: ProducerDirections
  sources: ProducerSourceMedia[]
  packet?: ReviewPacket
  registry: ClipRegistry
  outputDir: string
  /** Relative URL prefix for generated artifacts (e.g. "./clips" or "./media"). */
  publicBaseUrl?: string
  /** Prefer playing original media with a time range instead of cutting a new file. Defaults to true. */
  preferOriginalRange?: boolean
  /** Access check run before reading/cutting any source media. */
  checkAccess?: ProducerAccessChecker
  /** Optional custom ffmpeg executor (defaults to flock + memory-limited node_modules/ffmpeg-static/ffmpeg). */
  ffmpegExec?: FfmpegExecutor
  /** Optional memory-limit wrapper detector (returns null when no 2GB limiter is available). */
  detectMemoryLimiter?: () => MemoryLimitWrapper | null
  /** Optional flock detector (returns false when flock is unavailable). */
  detectFlock?: () => boolean
  /** Lock path shared across processes on the machine (never deleted). */
  lockFilePath?: string
  /** Whether a second parallel clip job waits (`-w`) or fails fast (`-n`). Defaults to 'wait'. */
  lockMode?: LockMode
  /** Max time to wait for an active flock in 'wait' mode. */
  lockWaitTimeoutMs?: number
  /** Timeout for an individual ffmpeg job before killing the process group. */
  jobTimeoutMs?: number
  now?: () => string
}

export interface ClipRegistry {
  withProductionLock?<T>(work: () => Promise<T>): Promise<T>
  get(clipKey: string): ProducedClipRecord | undefined
  set(record: ProducedClipRecord): void
  getLatestForCard(cardKey: string): ProducedClipRecord | undefined
  markSuperseded(oldKey: string, newKey: string, cardKey?: string): void
  listAll(): ProducedClipRecord[]
}
