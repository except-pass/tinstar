import type { PresentationBlock } from '../../../tinsnips/presentation'
import type { Comparison } from './comparisons'
import type { WrittenProof } from './written'
import type { ReviewPacket } from '../../../shared/reviewPacket'
import type { TinsnipsChapter, TinsnipsMediaDescriptor } from '../../../shared/tinsnipsApi'
import type { InspectorVerdict } from '../../inspector/reviewer/types'

export type ChapterFallback = NonNullable<TinsnipsChapter['fallback_reason']>

/** The parts of an Inspector verdict a chapter needs, plus the revision it was given for. */
export interface ChapterVerdict {
  verdict: Pick<InspectorVerdict, 'review_cycle_id' | 'recommendation'>
    & Partial<Pick<InspectorVerdict, 'open_question' | 'short_reason' | 'findings' | 'falsifying_tests' | 'exception_record'>>
  build_revision?: string | null
  packet_version?: string | null
}

/** A moment named by a person or a contract, kept in a private file: card key -> attachment id -> moments. */
export interface Moment {
  at_s: number
  /** One or two words for the jump button. */
  label: string
  /** Where the moment is named. */
  source: string
}
export type CardMoments = Record<string, Moment[]>

/** What the narrator says. Null means the narrator says nothing about it. */
export interface SpokenLines {
  request: string | null
  moment: string | null
  /** What the question is about: what was done and what the owner had approved. */
  subject: string[]
  question: string | null
  /** How many other points are open. */
  more: string | null
  action: string | null
}

export interface CardContext {
  packet: ReviewPacket
  verdict?: ChapterVerdict | null
  /** Every attachment of the card, with its access as read just now. */
  media: TinsnipsMediaDescriptor[]
  /** Attachments of related cards. Used only when this card names one of them. */
  related_media?: TinsnipsMediaDescriptor[]
  moments?: CardMoments
}

export interface PlayWindow {
  start_s: number
  end_s: number
}

export interface PlannedChapter {
  chapter_id: string
  card_key: string
  kind: 'recording' | 'pictures' | 'explanation'
  /** Short enough for a jump button. */
  title: string
  criterion_ids: string[]
  request: string
  decisive_moment: string
  /** Who named the decisive moment. `none` is used only where there is no moment to name. */
  decisive_origin: 'moments_file' | 'inspector' | 'independent' | 'worker' | 'none'
  decisive_source: string | null
  spoken: SpokenLines
  open_question: string | null
  proposed_action: string | null
  recording: TinsnipsMediaDescriptor | null
  pictures: TinsnipsMediaDescriptor[]
  /** Burned-in name of each picture, such as Before and After. */
  picture_labels: string[]
  /** Every pair found. The clip may show only the first ones. */
  comparisons?: Comparison[]
  /** For a card without media: what can be read instead. */
  written?: WrittenProof | null
  cited_times_s: number[]
  play: PlayWindow | null
  build_revision: string
  /** Null when neither the recording nor the text naming it states a build. */
  source_build_revision: string | null
  review_cycle_id: string
  packet_version: string
  related_card_keys: string[]
  fallback: { kind: ChapterFallback; reason: string } | null
}

export interface ChapterPlan {
  card_key: string
  /** Empty when the card is best shown as it is. The notes say why. */
  chapters: PlannedChapter[]
  /** Plain sentences about anything left out: recordings without a time, duplicates, unusable citations. */
  notes: string[]
}

/**
 * A chapter as stored and served. The extra fields are additive to the shared
 * answer. Clip time and original time differ by the opening hold:
 * original = clip - original_offset_s + original_start_s.
 */
export type CardChapter = TinsnipsChapter & {
  media_id: string | null
  poster_url: string | null
  source_media_id: string | null
  source_evidence_id: string | null
  source_card_key: string | null
  source_label: string | null
  source_build_revision: string | null
  build_revision: string
  review_cycle_id: string
  packet_version: string
  original_offset_s: number
  original_end_s: number | null
  decisive_s: number | null
  decisive_origin: PlannedChapter['decisive_origin']
  decisive_source: string | null
  /** Every original the clip shows. Losing one of them closes the clip. */
  source_media_ids: string[]
  blocks?: PresentationBlock[]
  fallback_text: string | null
  /** Equal for chapters of different cards that play the same seconds of the same recording. */
  moment_id: string | null
  related_card_keys: string[]
  made_at: string
}

export interface CardChapters {
  unavailable_reason?: string
  card_key: string
  /** `not_made` means no clip was attempted for this card yet. */
  state: 'made' | 'not_made'
  chapters: CardChapter[]
  notes: string[]
  voice_available: boolean
  voice_notice: string | null
}

export type FetchedMedia =
  | { ok: true; path: string; cleanup?: () => void | Promise<void> }
  | { ok: false; kind: 'missing_media' | 'access_denied'; reason: string }

/** Brings one attachment to a local path. Called only when a clip must really be made. */
export type FetchMedia = (media: TinsnipsMediaDescriptor) => Promise<FetchedMedia>
