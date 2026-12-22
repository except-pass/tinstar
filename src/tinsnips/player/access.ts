import type { PresentationBlock } from '../presentation'
import type {
  ChapterFallbackNotice,
  PlaybackAccessChecker,
  PlaybackAccessInput,
  PlaybackAccessResult,
  PlayerChapterItem,
  SourceJumpEvent,
} from './types'

/**
 * Default playback access checker is closed so protected sources never open
 * unless an authorized checker explicitly permits the chapter/source.
 */
export const DEFAULT_CLOSED_ACCESS_CHECKER: PlaybackAccessChecker = (input) => ({
  allowed: false,
  reason:
    input.accessPolicyNote ??
    'Playback access check required (closed by default).',
})

export function isPromiseLike<T>(value: T | Promise<T>): value is Promise<T> {
  return (
    typeof value === 'object' &&
    value !== null &&
    'then' in value &&
    typeof (value as { then?: unknown }).then === 'function'
  )
}

export function extractPrimaryMediaUrl(chapter: PlayerChapterItem): string | null {
  if (sourceRestriction(chapter)) return null
  if (chapter.primary_source_url) return chapter.primary_source_url
  for (const block of chapter.chapter.blocks) {
    if (block.format === 'demonstration') return block.media_url
    if (block.format === 'before_after') return block.after.media_url
    if (block.format === 'reference_actual') return block.actual.media_url
    if (block.format === 'evidence_summary') {
      const firstUrl = block.sources.find((s) => s.url)?.url
      if (firstUrl) return firstUrl
    }
  }
  return null
}

export function extractAllSourceEvidenceIds(chapter: PlayerChapterItem): string[] {
  const seen = new Set<string>()
  for (const block of chapter.chapter.blocks) {
    for (const id of block.source_evidence_ids) {
      seen.add(id)
    }
  }
  return [...seen]
}

export function buildAccessInputForChapter(chapter: PlayerChapterItem): PlaybackAccessInput {
  return {
    cardKey: chapter.chapter.card_key,
    chapterId: chapter.chapter.chapter_id,
    buildRevision: chapter.build_revision,
    sourceEvidenceIds: extractAllSourceEvidenceIds(chapter),
    mediaUrl: extractPrimaryMediaUrl(chapter),
    accessPolicyNote: chapter.access_policy_note ?? null,
  }
}

export function isChapterBuildOutdated(chapter: PlayerChapterItem): boolean {
  if (chapter.fallback?.kind === 'stale_build') return true
  if (!chapter.expected_build_revision || !chapter.build_revision) return false
  return chapter.expected_build_revision.trim() !== chapter.build_revision.trim()
}

export function sourceRestriction(chapter: PlayerChapterItem): ChapterFallbackNotice | null {
  if (chapter.fallback?.kind === 'access_denied' || chapter.fallback?.kind === 'stale_build') {
    return chapter.fallback
  }
  if (!isChapterBuildOutdated(chapter)) return null
  return {
    kind: 'stale_build',
    reason: `Build changed from ${chapter.build_revision} to ${chapter.expected_build_revision}; outdated clip withheld.`,
    previous_build_revision: chapter.build_revision,
    current_build_revision: chapter.expected_build_revision,
  }
}

export function checkChapterAccessSyncOrPending(
  chapter: PlayerChapterItem,
  checker: PlaybackAccessChecker,
): { syncResult: PlaybackAccessResult | null; promise: Promise<PlaybackAccessResult> | null } {
  const restriction = sourceRestriction(chapter)
  if (restriction) return { syncResult: { allowed: false, reason: restriction.reason }, promise: null }
  const result = checker(buildAccessInputForChapter(chapter))
  if (isPromiseLike(result)) {
    return { syncResult: null, promise: result }
  }
  return { syncResult: result, promise: null }
}

/**
 * Maps a chapter-relative playback time back to the exact original source timestamp.
 */
export function resolveSourceTimeS(
  chapter: PlayerChapterItem,
  localTimeS: number,
  block?: PresentationBlock,
): number {
  const targetBlock = block ?? chapter.chapter.blocks[0]
  const clampedLocal = Math.max(0, localTimeS)
  if (!targetBlock) return clampedLocal

  if (targetBlock.original_time_range) {
    const { start_s, end_s } = targetBlock.original_time_range
    const mapped = start_s + clampedLocal
    return end_s > start_s ? Math.min(end_s, mapped) : start_s
  }

  if (targetBlock.format === 'demonstration' && targetBlock.jump_to_original_s !== null) {
    return targetBlock.jump_to_original_s
  }

  if (targetBlock.format === 'sequence') {
    const active =
      targetBlock.steps.find(
        (s) => s.timestamp_s !== null && s.timestamp_s >= clampedLocal,
      ) ?? targetBlock.steps.find((s) => s.decisive && s.timestamp_s !== null)
    if (active && active.timestamp_s !== null) {
      return active.timestamp_s
    }
  }

  return clampedLocal
}

export function resolveBlockSourceUrl(
  chapter: PlayerChapterItem,
  block?: PresentationBlock,
): string | null {
  if (sourceRestriction(chapter)) return null
  const targetBlock = block ?? chapter.chapter.blocks[0]
  if (targetBlock) {
    if (targetBlock.format === 'demonstration') {
      return targetBlock.jump_to_original_url ?? targetBlock.media_url
    }
    if (targetBlock.format === 'before_after') {
      return targetBlock.after.media_url
    }
    if (targetBlock.format === 'reference_actual') {
      return targetBlock.actual.media_url
    }
    if (targetBlock.format === 'measurement') {
      return targetBlock.rows.find((r) => r.source_url)?.source_url ?? chapter.primary_source_url ?? null
    }
    if (targetBlock.format === 'evidence_summary') {
      return targetBlock.sources.find((s) => s.url)?.url ?? chapter.primary_source_url ?? null
    }
  }
  return extractPrimaryMediaUrl(chapter)
}

export function buildSourceJumpEvent(
  chapter: PlayerChapterItem,
  localTimeS: number,
  access: PlaybackAccessResult,
  block?: PresentationBlock,
): SourceJumpEvent {
  const restriction = sourceRestriction(chapter)
  const allowed = access.allowed && !restriction
  const targetBlock = block ?? chapter.chapter.blocks[0] ?? null
  return {
    card_key: chapter.chapter.card_key,
    chapter_id: chapter.chapter.chapter_id,
    block_id: targetBlock?.block_id ?? null,
    criterion_ids: targetBlock?.criterion_ids ?? chapter.chapter.criterion_ids,
    source_evidence_ids: targetBlock?.source_evidence_ids ?? extractAllSourceEvidenceIds(chapter),
    source_url: allowed ? resolveBlockSourceUrl(chapter, targetBlock ?? undefined) : null,
    source_time_s: resolveSourceTimeS(chapter, localTimeS, targetBlock ?? undefined),
    build_revision: chapter.build_revision,
    site_or_device: chapter.site_or_device,
    access_allowed: allowed,
    blocked_reason: allowed ? null : restriction?.reason ?? access.reason,
  }
}
