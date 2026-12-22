import {
  findNarrationSilentOverlaps,
  type NarrationCue,
  type SilentStretch,
} from '../../../tinsnips/presentation'
import type { TinSnipCaption } from '../../../shared/reviewPacket'
import type { ProducerChapterDirection, ProducerDirections } from './types'

/**
 * Open point reported by the producer: voice audio synthesis is intentionally
 * deferred while captions and timed narration cues carry the script.
 */
export const NARRATION_VOICE_OPEN_POINT =
  'Voice generation deferred: real voice output will need TTS engine selection, per-cue duration budgeting so spoken audio never spills into silent_stretches, audio ducking/muxing with original recordings, and mobile browser audio-unlock handling.'

function formatVttTimestamp(seconds: number): string {
  const safe = Math.max(0, seconds)
  const totalMs = Math.round(safe * 1000)
  const ms = totalMs % 1000
  const totalSec = Math.floor(totalMs / 1000)
  const s = totalSec % 60
  const totalMin = Math.floor(totalSec / 60)
  const m = totalMin % 60
  const h = Math.floor(totalMin / 60)
  return `${h.toString().padStart(2, '0')}:${m.toString().padStart(2, '0')}:${s
    .toString()
    .padStart(2, '0')}.${ms.toString().padStart(3, '0')}`
}

export function formatWebVtt(captions: readonly TinSnipCaption[]): string {
  const lines: string[] = ['WEBVTT', '']
  captions.forEach((cap, idx) => {
    const start = Math.max(0, cap.start_s)
    const end = Math.max(start + 0.1, cap.end_s)
    lines.push(String(idx + 1))
    lines.push(`${formatVttTimestamp(start)} --> ${formatVttTimestamp(end)}`)
    lines.push(cap.text.trim())
    lines.push('')
  })
  return lines.join('\n')
}

/**
 * Removes or trims narration cues that overlap any silent stretch so narration
 * is guaranteed silent while original audio is judged.
 */
export function stripCuesInSilentStretches(
  cues: readonly NarrationCue[],
  silentStretches: readonly SilentStretch[],
): NarrationCue[] {
  if (silentStretches.length === 0) return [...cues]

  let current = [...cues]
  for (const stretch of silentStretches) {
    const next: NarrationCue[] = []
    for (const cue of current) {
      if (cue.end_s <= stretch.start_s || cue.start_s >= stretch.end_s) {
        next.push(cue)
        continue
      }
      // Keep the part before the silent stretch if >= 0.4s remains.
      if (stretch.start_s - cue.start_s >= 0.4) {
        next.push({
          ...cue,
          end_s: Number(stretch.start_s.toFixed(2)),
        })
      }
      // Keep the part after the silent stretch if >= 0.4s remains.
      if (cue.end_s - stretch.end_s >= 0.4) {
        next.push({
          ...cue,
          cue_id: `${cue.cue_id}-after`,
          start_s: Number(stretch.end_s.toFixed(2)),
        })
      }
    }
    current = next
  }

  return current
}

export function computeChapterDurationS(
  direction: ProducerChapterDirection,
  targetDurationS?: number,
): number {
  if (direction.original_time_range) {
    const span = direction.original_time_range.end_s - direction.original_time_range.start_s
    if (span > 0) return Math.min(60, Math.max(1, Number(span.toFixed(2))))
  }
  if (typeof targetDurationS === 'number' && Number.isFinite(targetDurationS) && targetDurationS > 0) {
    return Math.min(60, Math.max(1, Number(targetDurationS.toFixed(2))))
  }
  return 18
}

/**
 * Generates synchronized captions and narration cues for a chapter:
 * opens with what was asked for, covers the decisive moment (silencing
 * narration during original audio), and closes with the open question & proposed action.
 */
export function buildChapterCaptionsAndNarration(
  directions: ProducerDirections,
  chapterDir: ProducerChapterDirection,
  durationS: number,
): {
  timed_captions: TinSnipCaption[]
  narration_cues: NarrationCue[]
  silent_stretches: SilentStretch[]
} {
  const silentStretches: SilentStretch[] = [...(chapterDir.silent_stretches ?? [])]

  // If the chapter keeps original audio and no explicit silent stretch was given,
  // mark the middle decisive window as silent so original sound stays unobstructed.
  if (chapterDir.keep_original_audio && silentStretches.length === 0 && durationS >= 6) {
    const silentStart = Number((durationS * 0.25).toFixed(2))
    const silentEnd = Number((durationS * 0.72).toFixed(2))
    silentStretches.push({
      start_s: silentStart,
      end_s: silentEnd,
      reason: 'Original recording audio is being judged.',
    })
  }

  if (chapterDir.captions && chapterDir.captions.length > 0 && chapterDir.narration_cues) {
    const safeCues = stripCuesInSilentStretches(chapterDir.narration_cues, silentStretches)
    const overlaps = findNarrationSilentOverlaps({
      narration_cues: safeCues,
      silent_stretches: silentStretches,
    })
    if (overlaps.length === 0) {
      return {
        timed_captions: chapterDir.captions,
        narration_cues: safeCues,
        silent_stretches: silentStretches,
      }
    }
  }

  const openEnd = Number(Math.min(durationS * 0.25, 6).toFixed(2))
  const closeStart = Number(Math.max(openEnd + 0.5, durationS * 0.72).toFixed(2))

  const closingText = [
    directions.open_question ? `Question: ${directions.open_question}` : null,
    directions.proposed_action ? `Proposed: ${directions.proposed_action}` : null,
  ]
    .filter(Boolean)
    .join(' · ') || `${chapterDir.card_key}: ready for owner judgement.`

  const decisiveText = chapterDir.keep_original_audio
    ? `[Original audio] ${chapterDir.summary ?? chapterDir.title}`
    : chapterDir.summary ?? chapterDir.title

  const timed_captions: TinSnipCaption[] = [
    {
      start_s: 0,
      end_s: openEnd,
      text: `Asked: ${directions.intent_line}`,
    },
    {
      start_s: openEnd,
      end_s: closeStart,
      text: decisiveText,
    },
    {
      start_s: closeStart,
      end_s: durationS,
      text: closingText,
    },
  ]

  const rawCues: NarrationCue[] = [
    {
      cue_id: `${chapterDir.chapter_id}-cue-open`,
      start_s: 0,
      end_s: openEnd,
      text: directions.intent_line,
      role: 'context',
    },
    {
      cue_id: `${chapterDir.chapter_id}-cue-mid`,
      start_s: openEnd,
      end_s: closeStart,
      text: chapterDir.summary ?? chapterDir.title,
      role: 'takeaway',
    },
    {
      cue_id: `${chapterDir.chapter_id}-cue-close`,
      start_s: closeStart,
      end_s: durationS,
      text: closingText,
      role: 'question',
    },
  ]

  const narration_cues = stripCuesInSilentStretches(rawCues, silentStretches)
  return {
    timed_captions,
    narration_cues,
    silent_stretches: silentStretches,
  }
}
