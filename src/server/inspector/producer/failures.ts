import type {
  ChapterFallbackNotice,
  PlayerChapterItem,
} from '../../../tinsnips/player/types'
import { produceClip } from './produceClip'
import type {
  ClipRegistry,
  FfmpegExecutor,
  LockMode,
  MemoryLimitWrapper,
  ProduceClipResult,
  ProducedClipRecord,
  ProducedChapterArtifact,
  ProducerAccessChecker,
  ProducerDirections,
  ProducerSourceMedia,
} from './types'
import type { ReviewPacket } from '../../../shared/reviewPacket'

export interface ExpectedCardRevision {
  card_key: string
  review_cycle_id: string
  build_revision: string
  evidence_version: string
}

export interface ClipCurrencyCheck {
  current: boolean
  reason: string | null
}

/**
 * Checks whether a produced clip record is still current for a card's active
 * review cycle, build revision, and evidence version. Outdated clips never
 * pass this check.
 */
export function isClipCurrentForCard(
  record: ProducedClipRecord,
  expected: ExpectedCardRevision,
): ClipCurrencyCheck {
  const chapters = record.chapters.filter((ch) => ch.chapter.card_key === expected.card_key)
  if (!chapters.length) {
    return { current: false, reason: `Clip does not contain ${expected.card_key}.` }
  }
  for (const ch of chapters) {
    const check = chapterCurrency(record, ch, expected)
    if (!check.current) return check
  }
  return { current: true, reason: null }
}

function chapterCurrency(
  record: ProducedClipRecord,
  ch: ProducedChapterArtifact,
  expected: Partial<ExpectedCardRevision>,
): ClipCurrencyCheck {
  if (record.status === 'superseded' || ch.superseded_by_key) {
    return {
      current: false,
      reason: `Clip ${record.clip_key} was superseded by ${ch.superseded_by_key ?? record.superseded_by_key ?? 'a newer clip'}.`,
    }
  }
  if (expected.card_key !== undefined && expected.card_key !== ch.chapter.card_key) {
    return { current: false, reason: `Expected ${expected.card_key}, received ${ch.chapter.card_key}.` }
  }
  if (expected.review_cycle_id !== undefined && ch.review_cycle_id !== expected.review_cycle_id) {
    return {
      current: false,
      reason: `Review cycle changed from ${ch.review_cycle_id} to ${expected.review_cycle_id}.`,
    }
  }
  if (expected.build_revision !== undefined && ch.build_revision !== expected.build_revision) {
    return {
      current: false,
      reason: `Build changed from ${ch.build_revision} to ${expected.build_revision}; outdated clip withheld.`,
    }
  }
  if (expected.evidence_version !== undefined && ch.evidence_version !== expected.evidence_version) {
    return {
      current: false,
      reason: `Evidence updated from ${ch.evidence_version} to ${expected.evidence_version}; clip must be regenerated.`,
    }
  }
  return { current: true, reason: null }
}

/**
 * Maps a produced clip record into PlayerChapterItem entries for TinSnipsPlayer,
 * enforcing staleness, access closure, and fallback notices honestly.
 */
export function toPlayerChapters(
  record: ProducedClipRecord,
  revision?: Partial<ExpectedCardRevision> | ((cardKey: string) => Partial<ExpectedCardRevision> | undefined),
): PlayerChapterItem[] {
  const target = typeof revision === 'function' ? undefined : revision?.card_key
  const unknownTarget = target !== undefined && !record.chapters.some((ch) => ch.chapter.card_key === target)
  return record.chapters.map((ch) => {
    const cardKey = ch.chapter.card_key
    const expected = typeof revision === 'function'
      ? revision(cardKey)
      : unknownTarget || (target ?? record.card_key) === cardKey ? revision : undefined
    const currency = chapterCurrency(record, ch, expected ?? {})
    let fallback: ChapterFallbackNotice | null = null
    if (!ch.access_rule.allowed) {
      fallback = {
        kind: 'access_denied',
        reason: ch.access_rule.reason ?? 'Source access closed.',
      }
    } else if (!currency.current) {
      fallback = {
        kind: 'stale_build',
        reason: currency.reason ?? 'Clip is outdated.',
        previous_build_revision: ch.build_revision,
        current_build_revision: expected?.build_revision ?? null,
      }
    } else if (ch.fallback_kind) {
      fallback = {
        kind: ch.fallback_kind,
        reason: ch.fallback_reason ?? 'Clip playback unavailable.',
      }
    }

    return {
      chapter: ch.chapter,
      title: ch.title,
      intent: ch.intent_line,
      open_question: ch.open_question,
      proposed_action: ch.proposed_action,
      build_revision: ch.build_revision,
      site_or_device: ch.site_or_device,
      card_outcome_label: ch.card_outcome_label,
      duration_s: ch.duration_s,
      primary_source_url: ch.access_rule.allowed && currency.current ? ch.source_url : null,
      fallback,
      expected_build_revision: expected?.build_revision ?? ch.build_revision,
      access_policy_note: ch.access_rule.policy_note ?? ch.access_rule.reason,
    }
  })
}

export interface ReconcileCardInput {
  directions: ProducerDirections
  sources: ProducerSourceMedia[]
  packet?: ReviewPacket
}

export interface ReconcileClipsOptions {
  registry: ClipRegistry
  outputDir: string
  publicBaseUrl?: string
  preferOriginalRange?: boolean
  checkAccess?: ProducerAccessChecker
  ffmpegExec?: FfmpegExecutor
  detectMemoryLimiter?: () => MemoryLimitWrapper | null
  detectFlock?: () => boolean
  lockFilePath?: string
  lockMode?: LockMode
  lockWaitTimeoutMs?: number
  jobTimeoutMs?: number
  now?: () => string
}

export interface ReconcileClipsResult {
  results: ProduceClipResult[]
  regenerated_cards: string[]
  reused_cards: string[]
}

/**
 * Reconciles a batch of cards against the clip registry. When new proof arrives
 * for one card, only that card's clip is produced again; unchanged cards reuse
 * their cached clips.
 */
export async function reconcileClipsForCards(
  items: readonly ReconcileCardInput[],
  options: ReconcileClipsOptions,
): Promise<ReconcileClipsResult> {
  const results: ProduceClipResult[] = []
  const regenerated_cards: string[] = []
  const reused_cards: string[] = []

  for (const item of items) {
    const res = await produceClip({
      directions: item.directions,
      sources: item.sources,
      packet: item.packet,
      registry: options.registry,
      outputDir: options.outputDir,
      publicBaseUrl: options.publicBaseUrl,
      preferOriginalRange: options.preferOriginalRange,
      checkAccess: options.checkAccess,
      ffmpegExec: options.ffmpegExec,
      detectMemoryLimiter: options.detectMemoryLimiter,
      detectFlock: options.detectFlock,
      lockFilePath: options.lockFilePath,
      lockMode: options.lockMode,
      lockWaitTimeoutMs: options.lockWaitTimeoutMs,
      jobTimeoutMs: options.jobTimeoutMs,
      now: options.now,
    })
    results.push(res)
    for (const cardKey of new Set(item.directions.chapters.map((ch) => ch.card_key))) {
      if (res.regenerated_cards.includes(cardKey)) regenerated_cards.push(cardKey)
      else reused_cards.push(cardKey)
    }
  }

  return {
    results,
    regenerated_cards,
    reused_cards,
  }
}
