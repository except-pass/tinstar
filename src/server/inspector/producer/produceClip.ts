import { mkdirSync, statSync } from 'node:fs'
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
  ClipJobBusyError,
  ClipResourceLimitError,
  ClipTimeoutError,
  cutClipWithOriginalTiming,
  extractPosterFrame,
  isDirectlyRangePlayable,
  writeFileAtomic,
  writeSummaryPosterSvg,
} from './ffmpegRunner'
import { makeNarratedClip } from './narratedClip'
import type {
  ClipRegistry,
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
    sources: !params.accessAllowed ? [] : params.sources.map((s) => ({
      evidence_id: s.evidence_id,
      label: s.evidence_id,
      url: s.access.status === 'available' ? s.public_or_private_url : null,
      access_note:
        s.access.status !== 'available'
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
  cardKey: string,
  evidenceIds: string[],
  referencedSources: ProducerSourceMedia[],
): Promise<ProducerAccessRule> {
  const deniedSource = referencedSources.find((s) => s.access.status === 'inaccessible') ??
    (options.packet?.card_key === cardKey && options.packet.evidence.find((item) =>
      evidenceIds.includes(item.evidence_id) && item.access.status === 'inaccessible'))
  if (deniedSource) {
    return {
      allowed: false,
      reason:
        deniedSource.access.reason ??
        `Source ${deniedSource.evidence_id} is inaccessible.`,
      inherited_from_evidence_ids: evidenceIds,
      policy_note: deniedSource.access.reason ?? 'Source access closed.',
    }
  }

  if (options.checkAccess) {
    const checked = await options.checkAccess({
      card_key: cardKey,
      evidence_ids: [...evidenceIds],
      source_paths: referencedSources
        .map((s) => s.local_path)
        .filter((p): p is string => Boolean(p)),
    })
    return {
      ...checked,
      inherited_from_evidence_ids: [...new Set([...evidenceIds, ...checked.inherited_from_evidence_ids])],
    }
  }

  return {
    allowed: true,
    reason: null,
    inherited_from_evidence_ids: evidenceIds,
    policy_note: 'Available at production time; re-check required at playback.',
  }
}

function hasUsableArtifacts(ch: ProducedChapterArtifact): boolean {
  if (ch.superseded_by_key || ch.fallback_kind === 'render_failed' || !ch.generated_paths) return false
  return [ch.caption_vtt_path, ch.narration_cues_path, ...ch.generated_paths].every((path) => {
    if (!path) return false
    const file = statSync(path, { throwIfNoEntry: false })
    return file?.isFile() && file.size > 0
  })
}

function clipJobOptions(options: ProduceClipOptions) {
  const { ffmpegExec, detectMemoryLimiter, detectFlock, lockFilePath, lockMode, lockWaitTimeoutMs, jobTimeoutMs } = options
  return { ffmpegExec, detectMemoryLimiter, detectFlock, lockFilePath, lockMode, lockWaitTimeoutMs, jobTimeoutMs }
}

function failureText(error: unknown, fallback: string): string {
  return error instanceof ClipJobBusyError || error instanceof ClipTimeoutError ||
    error instanceof ClipResourceLimitError ? error.message : fallback
}

const pending = new WeakMap<ClipRegistry, Promise<void>>()

/**
 * Turns Inspector's directions and authorized source media into a deduplicated
 * clip record, preferring original-file time-range playback over re-encoding.
 */
export async function produceClip(options: ProduceClipOptions): Promise<ProduceClipResult> {
  const { registry } = options
  const work = () => produceLocked(options)
  if (registry.withProductionLock) return registry.withProductionLock(work)
  const result = (pending.get(registry) ?? Promise.resolve()).then(work)
  pending.set(registry, result.then(() => {}, () => {}))
  return result
}

async function produceLocked(options: ProduceClipOptions): Promise<ProduceClipResult> {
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

  const stored = registry.get(clipKey)
  const cached = stored?.status === 'superseded' ? undefined : stored
  mkdirSync(outputDir, { recursive: true })
  const regenerated = new Set<string>()
  const producedChapters: ProducedChapterArtifact[] = []
  let timelineOffset = 0
  const tinSnipChapters: TinSnipChapter[] = []
  const allCaptions: TinSnip['captions'] = []
  let primaryMediaUrl: string | null = null
  let primaryPosterUrl: string | null = null

  for (const input of directions.chapters) {
    const {
      card_key,
      review_cycle_id = directions.review_cycle_id,
      build_revision = directions.build_revision,
      evidence_version = directions.evidence_version,
      site_or_device = directions.site_or_device,
      intent_line = directions.intent_line,
      open_question = directions.open_question,
      proposed_action = directions.proposed_action,
    } = input
    const context = { card_key, review_cycle_id, build_revision, evidence_version, site_or_device,
      intent_line, open_question, proposed_action }
    const ids = new Set(input.source_evidence_ids)
    if (input.before_after) {
      ids.add(input.before_after.before_evidence_id)
      ids.add(input.before_after.after_evidence_id)
    }
    if (input.reference_actual) ids.add(input.reference_actual.actual_evidence_id)
    for (const step of input.sequence_steps ?? []) {
      if (step.source_evidence_id) ids.add(step.source_evidence_id)
    }

    const findings = input.formats.includes('evidence_summary') && options.packet?.card_key === card_key
      ? options.packet.findings.filter((finding) => input.criterion_ids.includes(finding.criterion_id))
      : []
    for (const finding of findings) {
      for (const id of finding.evidence_ids) ids.add(id)
    }
    const evidenceIds = [...ids]
    const sourceById = new Map<string, ProducerSourceMedia>()
    for (const source of options.sources) {
      if (source.card_key === card_key ||
          (source.card_key === undefined && !sourceById.has(source.evidence_id))) {
        sourceById.set(source.evidence_id, source)
      }
    }
    const chapterSources = evidenceIds
      .map((id) => sourceById.get(id))
      .filter((s): s is ProducerSourceMedia => Boolean(s))
    const accessRule = await resolveAccessRule(options, card_key, evidenceIds, chapterSources)
    const videoSrc = chapterSources.find((s) => s.media_kind === 'video')
    const chapterDir = {
      ...input,
      source_evidence_ids: evidenceIds,
      keep_original_audio: input.keep_original_audio ??
        (input.formats.includes('demonstration') && videoSrc?.has_original_audio === true),
    }
    const chapterDirections = { ...context, target_duration_s: directions.target_duration_s, chapters: [chapterDir] }
    const artifactKey = computeClipCacheKey({
      ...context,
      directions: chapterDirections,
      media: { chapterSources, findings, accessRule, publicBaseUrl, preferOriginalRange, outputDir },
    })
    const matches = (ch: ProducedChapterArtifact) =>
      ch.artifact_key === artifactKey && hasUsableArtifacts(ch)
    const previous = cached?.chapters.find(matches) ??
      registry.getLatestForCard(card_key)?.chapters.find(matches)
    if (previous) {
      producedChapters.push(previous)
      continue
    }
    const generatedPaths: string[] = []
    regenerated.add(card_key)
    const durationS = computeChapterDurationS(chapterDir, directions.target_duration_s)
    const { timed_captions, narration_cues, silent_stretches } = accessRule.allowed
      ? buildChapterCaptionsAndNarration(chapterDirections, chapterDir, durationS)
      : { timed_captions: [], narration_cues: [], silent_stretches: [] }

    const vttFilename = `${artifactKey}-${chapterDir.chapter_id}.vtt`
    const vttPath = join(outputDir, vttFilename)
    writeFileAtomic(vttPath, formatWebVtt(timed_captions))

    const cuesFilename = `${artifactKey}-${chapterDir.chapter_id}.cues.json`
    const cuesPath = join(outputDir, cuesFilename)
    writeFileAtomic(
      cuesPath,
      JSON.stringify(
        {
          clip_key: artifactKey,
          chapter_id: chapterDir.chapter_id,
          card_key: chapterDir.card_key,
          title: chapterDir.title,
          media_revision: artifactKey,
          narration_text: narration_cues.map(cue => cue.text).join(' '),
          narration_cues,
          silent_stretches,
          voice_open_point: chapterDir.narrated?.voice.length ? null : NARRATION_VOICE_OPEN_POINT,
        },
        null,
        2,
      ),
    )

    let blocks: PresentationBlock[] = []
    let playbackMode: PlaybackMode = 'summary_only'
    let chapterMediaUrl: string | null = null
    let chapterPosterUrl: string | null = null
    let fallbackKind: ProducedChapterArtifact['fallback_kind'] = null
    let fallbackReason: string | null = null

    if (!accessRule.allowed) {
      fallbackKind = 'access_denied'
      fallbackReason = accessRule.reason ?? 'Source access closed.'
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
          const canUseRange = videoSrc?.public_or_private_url && preferOriginalRange &&
            !chapterDir.cut_required && !chapterDir.narrated && isDirectlyRangePlayable(videoSrc.public_or_private_url)
          if (!videoSrc || (!canUseRange && !videoSrc.local_path)) {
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

          let failure = 'Clip cut failed.'
          try {
            if (canUseRange) {
              playbackMode = 'original_range'
              chapterMediaUrl = videoSrc.public_or_private_url
            } else if (videoSrc.local_path) {
              playbackMode = 'cut_clip'
              const cutFilename = `${artifactKey}-${chapterDir.chapter_id}.mp4`
              const startS = chapterDir.original_time_range?.start_s ?? 0
              const endS = chapterDir.original_time_range?.end_s ?? durationS
              if (chapterDir.narrated) {
                await makeNarratedClip({
                  spec: chapterDir.narrated,
                  source: { path: videoSrc.local_path, startS, endS },
                  stills: [],
                  outputPath: join(outputDir, cutFilename),
                  ...clipJobOptions(options),
                })
              } else {
                await cutClipWithOriginalTiming({
                  sourcePath: videoSrc.local_path,
                  startS,
                  endS,
                  outputPath: join(outputDir, cutFilename),
                  keepAudio: chapterDir.keep_original_audio,
                  ...clipJobOptions(options),
                })
              }
              generatedPaths.push(join(outputDir, cutFilename))
              chapterMediaUrl = joinPublicUrl(publicBaseUrl, cutFilename)
            }

            if (videoSrc.poster_url) {
              chapterPosterUrl = videoSrc.poster_url
            } else if (videoSrc.local_path && chapterDir.narrated?.has_video !== false) {
              failure = 'Poster extraction failed.'
              const posterFilename = `${artifactKey}-${chapterDir.chapter_id}-poster.png`
              const posterTime =
                chapterDir.decisive_moment_s ??
                chapterDir.original_time_range?.start_s ??
                0
              await extractPosterFrame({
                sourcePath: videoSrc.local_path,
                timeS: posterTime,
                outputPath: join(outputDir, posterFilename),
                ...clipJobOptions(options),
              })
              generatedPaths.push(join(outputDir, posterFilename))
              chapterPosterUrl = joinPublicUrl(publicBaseUrl, posterFilename)
            }

            const demoBlock: DemonstrationBlock = {
              block_id: `${chapterDir.chapter_id}-demo`,
              format: 'demonstration',
              title: chapterDir.title,
              summary: chapterDir.summary ?? context.intent_line,
              source_evidence_ids: chapterDir.source_evidence_ids,
              criterion_ids: chapterDir.criterion_ids,
              original_time_range: chapterDir.original_time_range,
              timed_captions,
              narration_cues,
              silent_stretches,
              evidence_categories: chapterDir.evidence_categories ?? ['visual'],
              media_url: chapterMediaUrl!,
              media_start_s: playbackMode === 'cut_clip' ? 0 : chapterDir.original_time_range?.start_s ?? 0,
              poster_url: chapterPosterUrl,
              has_original_audio: chapterDir.keep_original_audio,
              focus_area: chapterDir.focus_area ?? null,
              jump_to_original_url: videoSrc.public_or_private_url ?? chapterMediaUrl,
              jump_to_original_s:
                chapterDir.decisive_moment_s ?? chapterDir.original_time_range?.start_s ?? null,
            }
            blocks.push(demoBlock)
          } catch (error) {
            fallbackKind = 'render_failed'
            fallbackReason = failureText(error, failure)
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
          const beforeUrl = beforeSrc?.public_or_private_url
          const afterUrl = afterSrc?.public_or_private_url
          if (!spec || !beforeSrc || !afterSrc || !beforeUrl || !afterUrl ||
              beforeSrc.media_kind === 'log' || afterSrc.media_kind === 'log') {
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
              build_revision: afterSrc.build_revision ?? context.build_revision,
            },
            sync_playback: spec.sync_playback ?? beforeSrc.media_kind === 'video',
            default_mode: spec.default_mode ?? 'slider',
          }
          blocks.push(baBlock)
        } else if (fmt === 'reference_actual') {
          const spec = chapterDir.reference_actual
          const actualSrc = spec ? sourceById.get(spec.actual_evidence_id) : undefined
          const actualUrl = actualSrc?.public_or_private_url
          if (!spec || !actualSrc || !actualUrl || actualSrc.media_kind === 'log') {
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
              revision: actualSrc.build_revision ?? context.build_revision,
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
          if (chapterDir.narrated?.stills?.length) {
            const name = `${artifactKey}-${chapterDir.chapter_id}`
            try {
              const stills = chapterDir.narrated.stills.map((still) => {
                const path = sourceById.get(still.evidence_id)?.local_path
                if (!path) throw new Error(`Picture ${still.evidence_id} is not available.`)
                return { path, durationS: still.duration_s }
              })
              const clipPath = join(outputDir, `${name}.mp4`)
              await makeNarratedClip({
                spec: chapterDir.narrated, source: null, stills, outputPath: clipPath, ...clipJobOptions(options),
              })
              generatedPaths.push(clipPath)
              const posterPath = join(outputDir, `${name}-poster.png`)
              await extractPosterFrame({
                sourcePath: clipPath, timeS: 0.5, outputPath: posterPath, ...clipJobOptions(options),
              })
              generatedPaths.push(posterPath)
              playbackMode = 'cut_clip'
              chapterMediaUrl = joinPublicUrl(publicBaseUrl, `${name}.mp4`)
              chapterPosterUrl = joinPublicUrl(publicBaseUrl, `${name}-poster.png`)
            } catch (error) {
              fallbackKind = 'render_failed'
              fallbackReason = failureText(error, 'Picture sequence failed.')
            }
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
          const unmetFromPacket = findings
            .filter((f) => f.state !== 'pass')
            .map((f) => ({
              criterion_id: f.criterion_id,
              state: f.state,
              gap: f.note || `Criterion ${f.criterion_id} is ${f.state}.`,
            }))
          const claimsFromPacket = findings
            .filter((f) => f.state === 'pass')
            .map((f) => ({
              claim_id: `claim-${f.criterion_id.toLowerCase()}`,
              text: f.note || `${f.criterion_id} passed.`,
              basis: f.basis,
              evidence_ids: f.evidence_ids,
            }))

          const hasMedia = chapterSources.some(
            (s) => s.media_kind !== 'log' && (s.local_path || s.public_or_private_url),
          )
          const sumBlock: EvidenceSummaryBlock = {
            block_id: `${chapterDir.chapter_id}-summary`,
            format: 'evidence_summary',
            title: chapterDir.title,
            summary: chapterDir.summary ?? context.intent_line,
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
      const posterName = `${artifactKey}-${chapterDir.chapter_id}-poster.svg`
      writeSummaryPosterSvg({
        outputPath: join(outputDir, posterName),
        cardKey: chapterDir.card_key,
        title: chapterDir.title,
        buildRevision: context.build_revision,
        note: fallbackReason ?? context.open_question ?? context.intent_line,
      })
      generatedPaths.push(join(outputDir, posterName))
      chapterPosterUrl = joinPublicUrl(publicBaseUrl, posterName)
    }

    const chapterPresentation = chapterPresentationSchema.parse({
      chapter_id: chapterDir.chapter_id,
      card_key: chapterDir.card_key,
      criterion_ids: chapterDir.criterion_ids,
      blocks,
    })

    producedChapters.push({
      ...context,
      artifact_key: artifactKey,
      generated_paths: generatedPaths,
      access_rule: accessRule,
      source_url: accessRule.allowed
        ? (blocks.find((block) => block.format === 'demonstration')?.jump_to_original_url ??
          chapterMediaUrl ?? chapterDir.measurements?.find((row) => row.source_url)?.source_url ??
          chapterSources.find((source) => source.access.status === 'available')?.public_or_private_url ?? null)
        : null,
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

  if (cached &&
      cached.chapters.length === producedChapters.length &&
      producedChapters.every((ch, i) => cached.chapters[i] === ch)) {
    return { record: cached, cache_hit: true, regenerated_cards: [] }
  }

  for (const ch of producedChapters) {
    if (ch.chapter.card_key === directions.card_key) {
      primaryMediaUrl ??= ch.media_url
      primaryPosterUrl ??= ch.poster_url
    }

    tinSnipChapters.push({
      chapter_id: ch.chapter.chapter_id,
      card_key: ch.chapter.card_key,
      title: ch.title,
      start_s: timelineOffset,
      end_s: Number((timelineOffset + ch.duration_s).toFixed(2)),
      criterion_ids: ch.chapter.criterion_ids,
      open_question: ch.open_question,
      proposed_action: ch.proposed_action,
      intent_line: ch.intent_line,
      build_revision: ch.build_revision,
      site_or_device: ch.site_or_device,
      review_cycle_id: ch.review_cycle_id,
      evidence_version: ch.evidence_version,
      card_outcome_label: ch.card_outcome_label,
      access_rule: ch.access_rule,
      source_url: ch.source_url,
    })

    for (const cap of ch.chapter.blocks[0]!.timed_captions) {
      allCaptions.push({
        start_s: Number((timelineOffset + cap.start_s).toFixed(2)),
        end_s: Number((timelineOffset + cap.end_s).toFixed(2)),
        text: cap.text,
      })
    }
    timelineOffset = Number((timelineOffset + ch.duration_s).toFixed(2))
  }

  const primary = producedChapters.find((ch) => ch.chapter.card_key === directions.card_key)
  const hasFallback = producedChapters.some((c) => c.fallback_kind !== null)
  const snip: TinSnip | null =
    tinSnipChapters.length > 0
      ? tinSnipSchema.parse({
          snip_id: clipKey,
          source_packet_version: options.packet?.card_key === directions.card_key
            ? options.packet.packet_version
            : primary?.evidence_version ?? directions.evidence_version,
          media_url: primaryMediaUrl,
          poster_url: primaryPosterUrl,
          duration_s: timelineOffset,
          captions: allCaptions,
          chapters: tinSnipChapters,
        })
      : null

  for (const previous of registry.listAll()) {
    if (previous.status === 'superseded' || previous.clip_key === clipKey) continue
    for (const cardKey of regenerated) {
      if (previous.chapters.some((ch) => ch.chapter.card_key === cardKey && !ch.superseded_by_key)) {
        registry.markSuperseded(previous.clip_key, clipKey, cardKey)
      }
    }
  }

  const primaryContext = primary ?? directions
  const record: ProducedClipRecord = {
    clip_key: clipKey,
    card_key: directions.card_key,
    review_cycle_id: primaryContext.review_cycle_id,
    build_revision: primaryContext.build_revision,
    evidence_version: primaryContext.evidence_version,
    site_or_device: primaryContext.site_or_device,
    intent_line: primaryContext.intent_line,
    open_question: primaryContext.open_question,
    proposed_action: primaryContext.proposed_action,
    status: hasFallback ? 'fallback' : 'ready',
    access_rule: primary?.access_rule ?? { allowed: false, reason: 'No primary chapter.', inherited_from_evidence_ids: [] },
    duration_s: timelineOffset,
    snip,
    chapters: producedChapters,
    narration_open_point: directions.chapters.some((ch) => ch.narrated?.voice.length)
      ? 'Spoken narration is part of the clip.'
      : NARRATION_VOICE_OPEN_POINT,
    created_at: now(),
    superseded_by_key: null,
  }

  registry.set(record)
  return { record, cache_hit: false, regenerated_cards: [...regenerated] }
}
