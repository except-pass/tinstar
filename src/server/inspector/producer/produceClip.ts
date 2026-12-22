import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import {
  chapterPresentationSchema,
  type BeforeAfterBlock,
  type DemonstrationBlock,
  type EvidenceSummaryBlock,
  type MeasurementBlock,
  type PresentationBlock,
  type ReferenceActualBlock,
  type SequenceBlock,
} from '../../../tinsnips/presentation'
import { tinSnipSchema, type TinSnip, type TinSnipChapter } from '../../../shared/reviewPacket'
import { computeClipCacheKey } from './cacheKey'
import {
  NARRATION_VOICE_OPEN_POINT,
  buildChapterCaptionsAndNarration,
  computeChapterDurationS,
  formatWebVtt,
} from './captionsAndNarration'
import {
  cutClipWithOriginalTiming,
  extractPosterFrame,
  isDirectlyRangePlayable,
  writeFileAtomic,
  writeSummaryPosterSvg,
} from './ffmpegRunner'
import type {
  PlaybackMode,
  ProduceClipOptions,
  ProduceClipResult,
  ProducedChapterArtifact,
  ProducedClipRecord,
  ProducerAccessRule,
  ProducerChapterDirection,
  ProducerSourceMedia,
} from './types'

function joinPublicUrl(base: string, filename: string): string {
  const trimmed = base.replace(/\/+$/, '')
  return trimmed ? `${trimmed}/${filename}` : filename
}

function buildFallbackBlock(params: {
  chapterDir: ProducerChapterDirection
  reason: string
  fallbackReason: EvidenceSummaryBlock['fallback_reason']
  sources: ProducerSourceMedia[]
  accessAllowed: boolean
  timedCaptions: DemonstrationBlock['timed_captions']
  narrationCues: DemonstrationBlock['narration_cues']
  silentStretches: DemonstrationBlock['silent_stretches']
}): EvidenceSummaryBlock {
  return {
    block_id: `${params.chapterDir.chapter_id}-summary`,
    format: 'evidence_summary',
    title: params.chapterDir.title,
    summary: params.reason,
    source_evidence_ids: params.chapterDir.source_evidence_ids,
    criterion_ids: params.chapterDir.criterion_ids,
    original_time_range: null,
    timed_captions: params.timedCaptions,
    narration_cues: params.narrationCues,
    silent_stretches: params.silentStretches,
    evidence_categories: params.chapterDir.evidence_categories ?? [],
    fallback_reason: params.fallbackReason,
    supported_claims: [],
    unresolved_checks: params.chapterDir.criterion_ids.map((cid) => ({
      criterion_id: cid,
      state: params.accessAllowed ? 'missing' : 'inaccessible',
      gap: params.reason,
    })),
    sources: params.sources.map((s) => ({
      evidence_id: s.evidence_id,
      label: s.evidence_id,
      url: params.accessAllowed && s.access.status === 'available' ? s.public_or_private_url : null,
      access_note:
        !params.accessAllowed || s.access.status !== 'available'
          ? (s.access.reason ?? params.reason)
          : 'Original source available',
    })),
    reconstruction_disclaimer:
      params.chapterDir.reconstruction_disclaimer ??
      'Honest fallback summary shown because playable media could not be used; no synthetic clip was generated.',
  }
}

async function resolveAccessRule(
  options: ProduceClipOptions,
  referencedSources: ProducerSourceMedia[],
): Promise<ProducerAccessRule> {
  const deniedSource = referencedSources.find((s) => s.access.status === 'inaccessible')
  if (deniedSource) {
    return {
      allowed: false,
      reason:
        deniedSource.access.reason ??
        `Source ${deniedSource.evidence_id} is inaccessible.`,
      inherited_from_evidence_ids: referencedSources.map((s) => s.evidence_id),
      policy_note: deniedSource.access.reason ?? 'Source access closed.',
    }
  }

  if (options.checkAccess) {
    const checked = await options.checkAccess({
      card_key: options.directions.card_key,
      evidence_ids: referencedSources.map((s) => s.evidence_id),
      source_paths: referencedSources
        .map((s) => s.local_path)
        .filter((p): p is string => Boolean(p)),
    })
    return {
      ...checked,
      inherited_from_evidence_ids:
        checked.inherited_from_evidence_ids.length > 0
          ? checked.inherited_from_evidence_ids
          : referencedSources.map((s) => s.evidence_id),
    }
  }

  return {
    allowed: true,
    reason: null,
    inherited_from_evidence_ids: referencedSources.map((s) => s.evidence_id),
    policy_note: 'Available at production time; re-check required at playback.',
  }
}

function hasUsableArtifacts(record: ProducedClipRecord): boolean {
  for (const ch of record.chapters) {
    if (ch.caption_vtt_path && !existsSync(ch.caption_vtt_path)) return false
    if (ch.narration_cues_path && !existsSync(ch.narration_cues_path)) return false
  }
  return true
}

/**
 * Turns Inspector's directions and authorized source media into a deduplicated
 * clip record, preferring original-file time-range playback over re-encoding.
 */
export async function produceClip(options: ProduceClipOptions): Promise<ProduceClipResult> {
  const { directions, registry, outputDir } = options
  const publicBaseUrl = options.publicBaseUrl ?? './clips'
  const preferOriginalRange = options.preferOriginalRange ?? true
  const now = options.now ?? (() => new Date().toISOString())

  const clipKey = computeClipCacheKey({
    card_key: directions.card_key,
    review_cycle_id: directions.review_cycle_id,
    build_revision: directions.build_revision,
    evidence_version: directions.evidence_version,
    directions,
  })

  const cached = registry.get(clipKey)
  if (cached && cached.status !== 'superseded' && hasUsableArtifacts(cached)) {
    return { record: cached, cache_hit: true }
  }

  mkdirSync(outputDir, { recursive: true })
  const sourceById = new Map(options.sources.map((s) => [s.evidence_id, s]))

  const allReferencedIds = new Set<string>()
  for (const ch of directions.chapters) {
    for (const id of ch.source_evidence_ids) allReferencedIds.add(id)
    if (ch.before_after) {
      allReferencedIds.add(ch.before_after.before_evidence_id)
      allReferencedIds.add(ch.before_after.after_evidence_id)
    }
    if (ch.reference_actual) {
      allReferencedIds.add(ch.reference_actual.actual_evidence_id)
    }
  }
  const referencedSources = [...allReferencedIds]
    .map((id) => sourceById.get(id))
    .filter((s): s is ProducerSourceMedia => Boolean(s))

  const accessRule = await resolveAccessRule(options, referencedSources)
  const producedChapters: ProducedChapterArtifact[] = []
  let timelineOffset = 0
  const tinSnipChapters: TinSnipChapter[] = []
  const allCaptions: TinSnip['captions'] = []
  let primaryMediaUrl: string | null = null
  let primaryPosterUrl: string | null = null

  for (const chapterDir of directions.chapters) {
    const durationS = computeChapterDurationS(chapterDir, directions.target_duration_s)
    const { timed_captions, narration_cues, silent_stretches } =
      buildChapterCaptionsAndNarration(directions, chapterDir, durationS)

    const vttFilename = `${clipKey}-${chapterDir.chapter_id}.vtt`
    const vttPath = join(outputDir, vttFilename)
    writeFileAtomic(vttPath, formatWebVtt(timed_captions))

    const cuesFilename = `${clipKey}-${chapterDir.chapter_id}.cues.json`
    const cuesPath = join(outputDir, cuesFilename)
    writeFileAtomic(
      cuesPath,
      JSON.stringify(
        {
          clip_key: clipKey,
          chapter_id: chapterDir.chapter_id,
          card_key: chapterDir.card_key,
          narration_cues,
          silent_stretches,
          voice_open_point: NARRATION_VOICE_OPEN_POINT,
        },
        null,
        2,
      ),
    )

    const chapterSources = chapterDir.source_evidence_ids
      .map((id) => sourceById.get(id))
      .filter((s): s is ProducerSourceMedia => Boolean(s))

    let blocks: PresentationBlock[] = []
    let playbackMode: PlaybackMode = 'summary_only'
    let chapterMediaUrl: string | null = null
    let chapterPosterUrl: string | null = null
    let fallbackKind: ProducedChapterArtifact['fallback_kind'] = null
    let fallbackReason: string | null = null

    if (!accessRule.allowed) {
      fallbackKind = 'access_denied'
      fallbackReason = accessRule.reason ?? 'Source access closed.'
      const posterName = `${clipKey}-${chapterDir.chapter_id}-poster.svg`
      writeSummaryPosterSvg({
        outputPath: join(outputDir, posterName),
        cardKey: chapterDir.card_key,
        title: chapterDir.title,
        buildRevision: directions.build_revision,
        note: fallbackReason,
      })
      chapterPosterUrl = joinPublicUrl(publicBaseUrl, posterName)
      blocks = [
        buildFallbackBlock({
          chapterDir,
          reason: fallbackReason,
          fallbackReason: 'blocked_capture',
          sources: chapterSources,
          accessAllowed: false,
          timedCaptions: timed_captions,
          narrationCues: narration_cues,
          silentStretches: silent_stretches,
        }),
      ]
    } else {
      for (const fmt of chapterDir.formats) {
        if (fmt === 'demonstration') {
          const videoSrc =
            chapterSources.find((s) => s.media_kind === 'video') ?? chapterSources[0]
          if (!videoSrc || (!videoSrc.local_path && !videoSrc.public_or_private_url)) {
            fallbackKind = 'missing_media'
            fallbackReason = `No source video found for ${chapterDir.card_key} (${chapterDir.chapter_id}).`
            blocks.push(
              buildFallbackBlock({
                chapterDir,
                reason: fallbackReason,
                fallbackReason: 'missing_media',
                sources: chapterSources,
                accessAllowed: true,
                timedCaptions: timed_captions,
                narrationCues: narration_cues,
                silentStretches: silent_stretches,
              }),
            )
            continue
          }

          try {
            const canUseRange =
              preferOriginalRange &&
              !chapterDir.cut_required &&
              isDirectlyRangePlayable(videoSrc.public_or_private_url ?? videoSrc.local_path)

            if (canUseRange) {
              playbackMode = 'original_range'
              chapterMediaUrl = videoSrc.public_or_private_url ?? videoSrc.local_path
            } else if (videoSrc.local_path && chapterDir.original_time_range) {
              playbackMode = 'cut_clip'
              const cutFilename = `${clipKey}-${chapterDir.chapter_id}.mp4`
              await cutClipWithOriginalTiming({
                sourcePath: videoSrc.local_path,
                startS: chapterDir.original_time_range.start_s,
                endS: chapterDir.original_time_range.end_s,
                outputPath: join(outputDir, cutFilename),
                keepAudio: chapterDir.keep_original_audio ?? videoSrc.has_original_audio ?? true,
                ffmpegExec: options.ffmpegExec,
                detectMemoryLimiter: options.detectMemoryLimiter,
                detectFlock: options.detectFlock,
                lockFilePath: options.lockFilePath,
                lockMode: options.lockMode,
                lockWaitTimeoutMs: options.lockWaitTimeoutMs,
                jobTimeoutMs: options.jobTimeoutMs,
              })
              chapterMediaUrl = joinPublicUrl(publicBaseUrl, cutFilename)
            } else {
              playbackMode = 'original_range'
              chapterMediaUrl = videoSrc.public_or_private_url ?? videoSrc.local_path
            }

            if (videoSrc.poster_url) {
              chapterPosterUrl = videoSrc.poster_url
            } else if (videoSrc.local_path) {
              const posterFilename = `${clipKey}-${chapterDir.chapter_id}-poster.png`
              const posterTime =
                chapterDir.decisive_moment_s ??
                chapterDir.original_time_range?.start_s ??
                0
              await extractPosterFrame({
                sourcePath: videoSrc.local_path,
                timeS: posterTime,
                outputPath: join(outputDir, posterFilename),
                ffmpegExec: options.ffmpegExec,
                detectMemoryLimiter: options.detectMemoryLimiter,
                detectFlock: options.detectFlock,
                lockFilePath: options.lockFilePath,
                lockMode: options.lockMode,
                lockWaitTimeoutMs: options.lockWaitTimeoutMs,
                jobTimeoutMs: options.jobTimeoutMs,
              })
              chapterPosterUrl = joinPublicUrl(publicBaseUrl, posterFilename)
            }

            const demoBlock: DemonstrationBlock = {
              block_id: `${chapterDir.chapter_id}-demo`,
              format: 'demonstration',
              title: chapterDir.title,
              summary: chapterDir.summary ?? directions.intent_line,
              source_evidence_ids: chapterDir.source_evidence_ids,
              criterion_ids: chapterDir.criterion_ids,
              original_time_range: chapterDir.original_time_range,
              timed_captions,
              narration_cues,
              silent_stretches,
              evidence_categories: chapterDir.evidence_categories ?? ['visual'],
              media_url: chapterMediaUrl ?? '',
              poster_url: chapterPosterUrl,
              has_original_audio:
                chapterDir.keep_original_audio ?? videoSrc.has_original_audio ?? false,
              focus_area: chapterDir.focus_area ?? null,
              jump_to_original_url: videoSrc.public_or_private_url ?? chapterMediaUrl,
              jump_to_original_s:
                chapterDir.decisive_moment_s ??
                chapterDir.original_time_range?.start_s ??
                0,
            }
            blocks.push(demoBlock)
          } catch (error) {
            fallbackKind = 'render_failed'
            fallbackReason =
              error instanceof Error ? error.message : 'Video clip production failed.'
            playbackMode = 'summary_only'
            chapterMediaUrl = null
            blocks.push(
              buildFallbackBlock({
                chapterDir,
                reason: fallbackReason,
                fallbackReason: 'render_failed',
                sources: chapterSources,
                accessAllowed: true,
                timedCaptions: timed_captions,
                narrationCues: narration_cues,
                silentStretches: silent_stretches,
              }),
            )
          }
        } else if (fmt === 'before_after') {
          const spec = chapterDir.before_after
          const beforeSrc = spec ? sourceById.get(spec.before_evidence_id) : undefined
          const afterSrc = spec ? sourceById.get(spec.after_evidence_id) : undefined
          const beforeUrl = beforeSrc?.public_or_private_url ?? beforeSrc?.local_path
          const afterUrl = afterSrc?.public_or_private_url ?? afterSrc?.local_path
          if (!spec || !beforeSrc || !afterSrc || !beforeUrl || !afterUrl) {
            fallbackKind = 'missing_media'
            fallbackReason = `Missing before/after media for ${chapterDir.card_key}.`
            blocks.push(
              buildFallbackBlock({
                chapterDir,
                reason: fallbackReason,
                fallbackReason: 'missing_media',
                sources: chapterSources,
                accessAllowed: true,
                timedCaptions: timed_captions,
                narrationCues: narration_cues,
                silentStretches: silent_stretches,
              }),
            )
            continue
          }
          if (playbackMode === 'summary_only') playbackMode = 'interactive_only'
          if (!chapterMediaUrl) chapterMediaUrl = afterUrl
          if (!chapterPosterUrl) chapterPosterUrl = afterSrc.poster_url ?? afterUrl
          const baBlock: BeforeAfterBlock = {
            block_id: `${chapterDir.chapter_id}-before-after`,
            format: 'before_after',
            title: chapterDir.title,
            summary: chapterDir.summary ?? `${spec.before_label} vs ${spec.after_label}`,
            source_evidence_ids: chapterDir.source_evidence_ids,
            criterion_ids: chapterDir.criterion_ids,
            original_time_range: chapterDir.original_time_range,
            timed_captions,
            narration_cues,
            silent_stretches,
            evidence_categories: chapterDir.evidence_categories ?? ['visual'],
            before: {
              label: spec.before_label,
              media_kind: beforeSrc.media_kind === 'video' ? 'video' : 'image',
              media_url: beforeUrl,
              poster_url: beforeSrc.poster_url ?? null,
              captured_at: beforeSrc.captured_at ?? null,
              build_revision: beforeSrc.build_revision ?? null,
            },
            after: {
              label: spec.after_label,
              media_kind: afterSrc.media_kind === 'video' ? 'video' : 'image',
              media_url: afterUrl,
              poster_url: afterSrc.poster_url ?? null,
              captured_at: afterSrc.captured_at ?? null,
              build_revision: afterSrc.build_revision ?? directions.build_revision,
            },
            sync_playback: spec.sync_playback ?? beforeSrc.media_kind === 'video',
            default_mode: spec.default_mode ?? 'slider',
          }
          blocks.push(baBlock)
        } else if (fmt === 'reference_actual') {
          const spec = chapterDir.reference_actual
          const actualSrc = spec ? sourceById.get(spec.actual_evidence_id) : undefined
          const actualUrl = actualSrc?.public_or_private_url ?? actualSrc?.local_path
          if (!spec || !actualSrc || !actualUrl) {
            fallbackKind = 'missing_media'
            fallbackReason = `Missing reference/actual capture for ${chapterDir.card_key}.`
            blocks.push(
              buildFallbackBlock({
                chapterDir,
                reason: fallbackReason,
                fallbackReason: 'missing_media',
                sources: chapterSources,
                accessAllowed: true,
                timedCaptions: timed_captions,
                narrationCues: narration_cues,
                silentStretches: silent_stretches,
              }),
            )
            continue
          }
          if (playbackMode === 'summary_only') playbackMode = 'interactive_only'
          if (!chapterMediaUrl) chapterMediaUrl = actualUrl
          if (!chapterPosterUrl) chapterPosterUrl = actualSrc.poster_url ?? actualUrl
          const refBlock: ReferenceActualBlock = {
            block_id: `${chapterDir.chapter_id}-ref-actual`,
            format: 'reference_actual',
            title: chapterDir.title,
            summary: chapterDir.summary ?? `${spec.reference_label} vs ${spec.actual_label}`,
            source_evidence_ids: chapterDir.source_evidence_ids,
            criterion_ids: chapterDir.criterion_ids,
            original_time_range: null,
            timed_captions,
            narration_cues,
            silent_stretches,
            evidence_categories: chapterDir.evidence_categories ?? ['visual'],
            reference: {
              label: spec.reference_label,
              revision: spec.reference_revision,
              media_kind: spec.reference_media_kind,
              media_url: spec.reference_url,
              poster_url: null,
              notes: spec.reference_notes ?? null,
            },
            actual: {
              label: spec.actual_label,
              revision: actualSrc.build_revision ?? directions.build_revision,
              media_kind: actualSrc.media_kind === 'video' ? 'video' : 'image',
              media_url: actualUrl,
              poster_url: actualSrc.poster_url ?? null,
              notes: spec.actual_notes ?? null,
            },
            differences: spec.differences,
          }
          blocks.push(refBlock)
        } else if (fmt === 'measurement') {
          if (!chapterDir.measurements || chapterDir.measurements.length === 0) {
            continue
          }
          if (playbackMode === 'summary_only') playbackMode = 'interactive_only'
          const measBlock: MeasurementBlock = {
            block_id: `${chapterDir.chapter_id}-meas`,
            format: 'measurement',
            title: chapterDir.title,
            summary: chapterDir.summary ?? 'Measured results',
            source_evidence_ids: chapterDir.source_evidence_ids,
            criterion_ids: chapterDir.criterion_ids,
            original_time_range: null,
            timed_captions,
            narration_cues,
            silent_stretches,
            evidence_categories: chapterDir.evidence_categories ?? ['quantitative'],
            rows: chapterDir.measurements,
          }
          blocks.push(measBlock)
        } else if (fmt === 'sequence') {
          if (!chapterDir.sequence_steps || chapterDir.sequence_steps.length === 0) {
            continue
          }
          if (playbackMode === 'summary_only') playbackMode = 'interactive_only'
          const seqBlock: SequenceBlock = {
            block_id: `${chapterDir.chapter_id}-seq`,
            format: 'sequence',
            title: chapterDir.title,
            summary: chapterDir.summary ?? 'Ordered event sequence',
            source_evidence_ids: chapterDir.source_evidence_ids,
            criterion_ids: chapterDir.criterion_ids,
            original_time_range: chapterDir.original_time_range,
            timed_captions,
            narration_cues,
            silent_stretches,
            evidence_categories: chapterDir.evidence_categories ?? ['functional'],
            steps: chapterDir.sequence_steps,
          }
          blocks.push(seqBlock)
        } else if (fmt === 'evidence_summary') {
          const unmetFromPacket =
            options.packet?.findings
              .filter(
                (f) =>
                  chapterDir.criterion_ids.includes(f.criterion_id) && f.state !== 'pass',
              )
              .map((f) => ({
                criterion_id: f.criterion_id,
                state: f.state,
                gap: f.note || `Criterion ${f.criterion_id} is ${f.state}.`,
              })) ?? []

          const claimsFromPacket =
            options.packet?.findings
              .filter(
                (f) =>
                  chapterDir.criterion_ids.includes(f.criterion_id) && f.state === 'pass',
              )
              .map((f) => ({
                claim_id: `claim-${f.criterion_id.toLowerCase()}`,
                text: f.note || `${f.criterion_id} passed.`,
                basis: f.basis,
                evidence_ids: f.evidence_ids,
              })) ?? []

          const hasMedia = chapterSources.some(
            (s) => s.media_kind !== 'log' && (s.local_path || s.public_or_private_url),
          )
          const sumBlock: EvidenceSummaryBlock = {
            block_id: `${chapterDir.chapter_id}-summary`,
            format: 'evidence_summary',
            title: chapterDir.title,
            summary: chapterDir.summary ?? directions.intent_line,
            source_evidence_ids: chapterDir.source_evidence_ids,
            criterion_ids: chapterDir.criterion_ids,
            original_time_range: null,
            timed_captions,
            narration_cues,
            silent_stretches,
            evidence_categories: chapterDir.evidence_categories ?? ['functional'],
            fallback_reason: hasMedia ? 'primary' : 'missing_media',
            supported_claims: claimsFromPacket,
            unresolved_checks: unmetFromPacket,
            sources: chapterSources.map((s) => ({
              evidence_id: s.evidence_id,
              label: s.evidence_id,
              url: s.access.status === 'available' ? s.public_or_private_url : null,
              access_note:
                s.access.status === 'available'
                  ? 'Source available'
                  : (s.access.reason ?? 'Source inaccessible'),
            })),
            reconstruction_disclaimer: chapterDir.reconstruction_disclaimer ?? null,
          }
          blocks.push(sumBlock)
        }
      }
    }

    if (blocks.length === 0) {
      fallbackKind = fallbackKind ?? 'missing_media'
      fallbackReason =
        fallbackReason ?? `No playable media or structured checks produced for ${chapterDir.card_key}.`
      blocks = [
        buildFallbackBlock({
          chapterDir,
          reason: fallbackReason,
          fallbackReason: 'missing_media',
          sources: chapterSources,
          accessAllowed: accessRule.allowed,
          timedCaptions: timed_captions,
          narrationCues: narration_cues,
          silentStretches: silent_stretches,
        }),
      ]
    }

    if (!chapterPosterUrl) {
      const posterName = `${clipKey}-${chapterDir.chapter_id}-poster.svg`
      writeSummaryPosterSvg({
        outputPath: join(outputDir, posterName),
        cardKey: chapterDir.card_key,
        title: chapterDir.title,
        buildRevision: directions.build_revision,
        note: fallbackReason ?? directions.open_question ?? directions.intent_line,
      })
      chapterPosterUrl = joinPublicUrl(publicBaseUrl, posterName)
    }

    const chapterPresentation = chapterPresentationSchema.parse({
      chapter_id: chapterDir.chapter_id,
      card_key: chapterDir.card_key,
      criterion_ids: chapterDir.criterion_ids,
      blocks,
    })

    if (!primaryMediaUrl && chapterMediaUrl) primaryMediaUrl = chapterMediaUrl
    if (!primaryPosterUrl && chapterPosterUrl) primaryPosterUrl = chapterPosterUrl

    tinSnipChapters.push({
      chapter_id: chapterDir.chapter_id,
      card_key: chapterDir.card_key,
      title: chapterDir.title,
      start_s: timelineOffset,
      end_s: Number((timelineOffset + durationS).toFixed(2)),
      criterion_ids: chapterDir.criterion_ids,
      open_question: directions.open_question,
    })

    for (const cap of timed_captions) {
      allCaptions.push({
        start_s: Number((timelineOffset + cap.start_s).toFixed(2)),
        end_s: Number((timelineOffset + cap.end_s).toFixed(2)),
        text: cap.text,
      })
    }
    timelineOffset = Number((timelineOffset + durationS).toFixed(2))

    producedChapters.push({
      chapter: chapterPresentation,
      title: chapterDir.title,
      duration_s: durationS,
      playback_mode: playbackMode,
      media_url: chapterMediaUrl,
      poster_url: chapterPosterUrl,
      caption_vtt_path: vttPath,
      narration_cues_path: cuesPath,
      card_outcome_label: chapterDir.card_outcome_label ?? null,
      fallback_kind: fallbackKind,
      fallback_reason: fallbackReason,
    })
  }

  const hasFallback = producedChapters.some((c) => c.fallback_kind !== null)
  const snip: TinSnip | null =
    tinSnipChapters.length > 0
      ? tinSnipSchema.parse({
          snip_id: clipKey,
          source_packet_version: options.packet?.packet_version ?? directions.evidence_version,
          media_url: accessRule.allowed ? primaryMediaUrl : null,
          poster_url: primaryPosterUrl,
          duration_s: timelineOffset,
          captions: allCaptions,
          chapters: tinSnipChapters,
        })
      : null

  const previous = registry.getLatestForCard(directions.card_key)
  if (previous && previous.clip_key !== clipKey) {
    registry.markSuperseded(previous.clip_key, clipKey)
  }

  const record: ProducedClipRecord = {
    clip_key: clipKey,
    card_key: directions.card_key,
    review_cycle_id: directions.review_cycle_id,
    build_revision: directions.build_revision,
    evidence_version: directions.evidence_version,
    site_or_device: directions.site_or_device,
    intent_line: directions.intent_line,
    open_question: directions.open_question,
    proposed_action: directions.proposed_action,
    status: hasFallback ? 'fallback' : 'ready',
    access_rule: accessRule,
    duration_s: timelineOffset,
    snip,
    chapters: producedChapters,
    narration_open_point: NARRATION_VOICE_OPEN_POINT,
    created_at: now(),
    superseded_by_key: null,
  }

  registry.set(record)
  return { record, cache_hit: false }
}
