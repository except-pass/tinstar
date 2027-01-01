import {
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
    const end = cap.end_s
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
          end_s: stretch.start_s,
        })
      }
      // Keep the part after the silent stretch if >= 0.4s remains.
      if (cue.end_s - stretch.end_s >= 0.4) {
        next.push({
          ...cue,
          cue_id: `${cue.cue_id}-after`,
          start_s: stretch.end_s,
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
  if (direction.narrated) {
    const { hold_before_s, hold_after_s, stills } = direction.narrated
    const range = direction.original_time_range
    const play = range ? range.end_s - range.start_s : (stills ?? []).reduce((sum, item) => sum + item.duration_s, 0)
    return Number((hold_before_s + play + hold_after_s).toFixed(2))
  }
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
 * Strips metadata labels, separators, and status prefixes so captions stay
 * plain short sentences about what is asked, seen/heard, and checked.
 */
export function toPlainCaptionSentence(raw: string): string {
  let clean = raw
    .replace(/\[Original audio\]\s*/gi, '')
    .replace(/\b(?:Asked|Question|Proposed|Inspector proposed|Status)\s*:\s*/gi, '')
    .replace(/\bReal footage,\s*simulated review\s*[:.]?\s*/gi, '')
    .replace(/\s*[·|]\s*/g, '. ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!clean) return ''
  if (!/[.!?]$/.test(clean)) {
    clean = `${clean}.`
  }
  return clean
}

/**
 * Generates synchronized captions and narration cues for a chapter:
 * three plain short sentences (what was asked, what happens now / what to listen for,
 * and what to check), with no labels, separators, or status words.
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

  let openEnd = Number(Math.min(durationS * 0.25, 6).toFixed(2))
  let closeStart = Number((durationS * 0.72).toFixed(2))
  if (chapterDir.keep_original_audio && !silentStretches.length) {
    silentStretches.push({
      start_s: openEnd,
      end_s: closeStart,
      reason: 'Original recording audio is being judged.',
    })
  }
  const [window] = silentStretches
  if (silentStretches.length === 1 && window && window.start_s > 0 && window.end_s < durationS) {
    openEnd = window.start_s
    closeStart = window.end_s
  }

  const generated: TinSnipCaption[] = [
    { start_s: 0, end_s: openEnd, text: directions.intent_line },
    {
      start_s: openEnd,
      end_s: closeStart,
      text: chapterDir.listen_for ?? (chapterDir.keep_original_audio
        ? `Listen to the original sound during ${chapterDir.title}.`
        : chapterDir.summary ?? chapterDir.title),
    },
    {
      start_s: closeStart,
      end_s: durationS,
      text: chapterDir.what_to_check ?? directions.open_question ?? directions.proposed_action ??
        'Check whether this matches what was asked.',
    },
  ]
  const captions = chapterDir.captions?.length ? chapterDir.captions : generated
  const roles = ['context', 'takeaway', 'question'] as const
  const rawCues = chapterDir.narration_cues ?? captions.map((cap, index) => ({
    ...cap,
    cue_id: `${chapterDir.chapter_id}-cue-${index}`,
    role: roles[index],
  }))
  const narration_cues = stripCuesInSilentStretches(rawCues, silentStretches)
    .map((cue) => ({ ...cue, text: toPlainCaptionSentence(cue.text) }))
    .filter((cue) => cue.text && cue.end_s > cue.start_s)
    .sort((a, b) => a.start_s - b.start_s)

  const timed_captions: TinSnipCaption[] = narration_cues.map(({ start_s, end_s, text }) =>
    ({ start_s, end_s, text }))
  for (const cap of captions) {
    const text = toPlainCaptionSentence(cap.text)
    if (!text) continue
    let start = cap.start_s
    for (const cue of narration_cues) {
      if (cue.end_s <= start || cue.start_s >= cap.end_s) continue
      if (cue.start_s > start) timed_captions.push({ start_s: start, end_s: cue.start_s, text })
      start = cue.end_s
    }
    if (start < cap.end_s) timed_captions.push({ start_s: start, end_s: cap.end_s, text })
  }
  timed_captions.sort((a, b) => a.start_s - b.start_s)
  return { timed_captions, narration_cues, silent_stretches: silentStretches }
}

/** Keep the identity and script beside the exact timed track that belongs to this render. */
export function narrationMetadata<T extends { text: string }>(cardKey: string, title: string, revision: string, cues: T[]) {
  return {
    card_key: cardKey, title, media_revision: revision,
    narration_text: cues.map(cue => cue.text).join(' '),
    narration_cues: cues,
  }
}
