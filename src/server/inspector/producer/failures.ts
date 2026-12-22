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
  if (record.status === 'superseded') {
    return {
      current: false,
      reason: `Clip ${record.clip_key} was superseded by ${record.superseded_by_key ?? 'a newer clip'}.`,
    }
  }
  if (record.card_key !== expected.card_key) {
    return {
      current: false,
      reason: `Clip belongs to ${record.card_key}, not ${expected.card_key}.`,
    }
  }
  if (record.review_cycle_id !== expected.review_cycle_id) {
    return {
      current: false,
      reason: `Review cycle changed from ${record.review_cycle_id} to ${expected.review_cycle_id}.`,
    }
  }
  if (record.build_revision !== expected.build_revision) {
    return {
      current: false,
      reason: `Build changed from ${record.build_revision} to ${expected.build_revision}; outdated clip withheld.`,
    }
  }
  if (record.evidence_version !== expected.evidence_version) {
    return {
      current: false,
      reason: `Evidence updated from ${record.evidence_version} to ${expected.evidence_version}; clip must be regenerated.`,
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
  expected?: Partial<ExpectedCardRevision>,
): PlayerChapterItem[] {
  const currency =
    expected &&
    expected.review_cycle_id &&
    expected.build_revision &&
    expected.evidence_version
      ? isClipCurrentForCard(record, {
          card_key: expected.card_key ?? record.card_key,
          review_cycle_id: expected.review_cycle_id,
          build_revision: expected.build_revision,
          evidence_version: expected.evidence_version,
        })
      : record.status === 'superseded'
        ? {
            current: false,
            reason: `Clip ${record.clip_key} was superseded by ${record.superseded_by_key ?? 'a newer clip'}.`,
          }
        : expected?.build_revision && expected.build_revision !== record.build_revision
          ? {
              current: false,
              reason: `Build changed from ${record.build_revision} to ${expected.build_revision}; outdated clip withheld.`,
            }
          : { current: true, reason: null }

  return record.chapters.map((ch) => {
    let fallback: ChapterFallbackNotice | null = null
    if (!record.access_rule.allowed) {
      fallback = {
        kind: 'access_denied',
        reason: record.access_rule.reason ?? 'Source access closed.',
      }
    } else if (!currency.current) {
      fallback = {
        kind: 'stale_build',
        reason: currency.reason ?? 'Clip is outdated.',
        previous_build_revision: record.build_revision,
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
      intent: record.intent_line,
      open_question: record.open_question,
      proposed_action: record.proposed_action,
      build_revision: record.build_revision,
      site_or_device: record.site_or_device,
      card_outcome_label: ch.card_outcome_label,
      duration_s: ch.duration_s,
      primary_source_url: record.access_rule.allowed && currency.current ? ch.media_url : null,
      fallback,
      expected_build_revision: expected?.build_revision ?? record.build_revision,
      access_policy_note: record.access_rule.policy_note ?? record.access_rule.reason,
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
    if (res.cache_hit) {
      reused_cards.push(item.directions.card_key)
    } else {
      regenerated_cards.push(item.directions.card_key)
    }
  }

  return {
    results,
    regenerated_cards,
    reused_cards,
  }
}
