import type { PlayerChapterItem } from '../../../tinsnips/player/types'
import { NARRATION_VOICE_OPEN_POINT } from './captionsAndNarration'
import { toPlayerChapters, type ExpectedCardRevision } from './failures'
import type { ProducedClipRecord } from './types'

export interface DailyReelSourceLink {
  card_key: string
  chapter_id: string
  build_revision: string
  site_or_device: string | null
  source_url: string | null
  access_allowed: boolean
  reason: string | null
}

export interface DailyReelGap {
  card_key: string
  chapter_id: string
  kind: 'missing_media' | 'render_failed' | 'access_denied' | 'stale_build'
  reason: string
}

export interface DailyReel {
  reel_id: string
  title: string
  generated_at: string
  private_only: true
  outbound_notifications_enabled: false
  mutates_cards: false
  total_duration_s: number
  card_keys: string[]
  chapters: PlayerChapterItem[]
  source_links: DailyReelSourceLink[]
  coverage: {
    total_chapters: number
    playable_chapters: number
    fallback_chapters: number
    stale_chapters: number
    inaccessible_chapters: number
  }
  gaps: DailyReelGap[]
  narration_open_point: string
}

export interface AssembleDailyReelOptions {
  reelId: string
  title: string
  expectedRevisions?: Record<string, Partial<ExpectedCardRevision>>
  now?: () => string
}

/**
 * Assembles a private daily highlights reel directly from existing produced
 * chapters. Produces no new clips, sends no outbound messages, and mutates no card.
 */
export function assembleDailyReel(
  records: readonly ProducedClipRecord[],
  options: AssembleDailyReelOptions,
): DailyReel {
  const now = options.now ?? (() => new Date().toISOString())
  const chapters: PlayerChapterItem[] = []
  const source_links: DailyReelSourceLink[] = []
  const gaps: DailyReelGap[] = []
  const cardKeySet = new Set<string>()

  let totalDurationS = 0
  let playableChapters = 0
  let fallbackChapters = 0
  let staleChapters = 0
  let inaccessibleChapters = 0

  for (const record of records) {
    const expected = options.expectedRevisions?.[record.card_key]
    const mapped = toPlayerChapters(record, expected)
    for (const item of mapped) {
      chapters.push(item)
      cardKeySet.add(item.chapter.card_key)
      totalDurationS += item.duration_s

      if (item.fallback) {
        fallbackChapters += 1
        if (item.fallback.kind === 'stale_build') staleChapters += 1
        if (item.fallback.kind === 'access_denied') inaccessibleChapters += 1
        gaps.push({
          card_key: item.chapter.card_key,
          chapter_id: item.chapter.chapter_id,
          kind: item.fallback.kind,
          reason: item.fallback.reason,
        })
      } else {
        playableChapters += 1
      }

      source_links.push({
        card_key: item.chapter.card_key,
        chapter_id: item.chapter.chapter_id,
        build_revision: record.build_revision,
        site_or_device: record.site_or_device,
        source_url: item.primary_source_url ?? null,
        access_allowed: record.access_rule.allowed && item.fallback?.kind !== 'stale_build',
        reason: item.fallback?.reason ?? null,
      })
    }
  }

  return {
    reel_id: options.reelId,
    title: options.title,
    generated_at: now(),
    private_only: true,
    outbound_notifications_enabled: false,
    mutates_cards: false,
    total_duration_s: Number(totalDurationS.toFixed(2)),
    card_keys: [...cardKeySet],
    chapters,
    source_links,
    coverage: {
      total_chapters: chapters.length,
      playable_chapters: playableChapters,
      fallback_chapters: fallbackChapters,
      stale_chapters: staleChapters,
      inaccessible_chapters: inaccessibleChapters,
    },
    gaps,
    narration_open_point: NARRATION_VOICE_OPEN_POINT,
  }
}
