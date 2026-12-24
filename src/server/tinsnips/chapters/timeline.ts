import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { TinSnipCaption } from '../../../shared/reviewPacket'
import type { TinsnipsNarrationCue, TinsnipsSilentStretch } from '../../../shared/tinsnipsApi'
import { toPlainCaptionSentence, type NarratedClipSpec } from '../../inspector/producer'
import { formatTime } from './citations'
import type { PlannedChapter, PlayWindow } from './types'
import type { Speak } from './voice'

const AIM_S = 45
const GAP_S = 0.35
const EDGE_S = 0.4
/** Seconds of original kept after the last cited time even when the clip runs long. */
const KEEP_AFTER_CITED_S = 6
const LABEL_S = 2
const PICTURE_S = 4
const WORDS_PER_SECOND = 2.5
const MAX_SPEECH_S = 20

const round = (value: number) => Number(value.toFixed(2))

/** The same words as the caption, with times written the way they are spoken. */
export function spokenText(caption: string): string {
  return caption
    .replace(/\b(?:(\d{1,2}):)?(\d{1,2}):(\d{2})\b/g, (_, h: string | undefined, m: string, s: string) => [
      h && Number(h) ? `${Number(h)} hours` : '',
      Number(m) ? `${Number(m)} minute${Number(m) === 1 ? '' : 's'}` : '',
      Number(s) || !Number(m) ? `${Number(s)} seconds` : '',
    ].filter(Boolean).join(' '))
    .replace(/[“”"`*_]/g, '')
}

type Role = 'context' | 'takeaway' | 'question'

export interface ClipTimeline {
  play: PlayWindow | null
  duration_s: number
  narrated: NarratedClipSpec
  captions: TinSnipCaption[]
  cues: Array<TinsnipsNarrationCue & { role: Role }>
  silent_stretches: TinsnipsSilentStretch[]
}

/**
 * Lays out one clip: spoken opening over the held first picture, the original
 * without narration, spoken ending over the held last picture. The same cues
 * drive voice and captions.
 */
export async function layOutClip(chapter: PlannedChapter, options: {
  speak: Speak
  voiceDir: string
  frame: { width: number; height: number }
  has_audio: boolean
  mono_audio?: boolean
  has_video: boolean
  stills?: string[]
}): Promise<ClipTimeline> {
  const { request, moment, subject, question, more, action } = chapter.spoken
  const all: Array<{ part: 'before' | 'after'; role: Role; text: string; droppable: number }> = []
  const add = (part: 'before' | 'after', role: Role, text: string | null, droppable = 0) => {
    if (text) all.push({ part, role, text: toPlainCaptionSentence(text), droppable })
  }
  add('before', 'context', request, 2)
  add('before', 'takeaway', moment)
  for (const line of subject) add('after', 'context', line)
  add('after', 'question', question)
  add('after', 'context', more)
  add('after', 'takeaway', action, 1)

  mkdirSync(options.voiceDir, { recursive: true })
  const spoken = new Map<string, { path: string; seconds: number }>()
  let voiced = all.length > 0
  for (const { text } of all) {
    const words = spokenText(text)
    const path = join(options.voiceDir, `${createHash('sha256').update(words).digest('hex').slice(0, 16)}.wav`)
    const length = await options.speak(words, path)
    // A clip with half its lines spoken would be a silent gap, so it is all or nothing.
    if (length === null) {
      voiced = false
      break
    }
    spoken.set(text, { path, seconds: length })
  }
  const length = (text: string) => voiced ? spoken.get(text)!.seconds : Math.max(2.5, text.split(/\s+/).length / WORDS_PER_SECOND)
  // Too much speech: leave out the suggestion first, then the request. The page shows both in writing.
  let kept = all
  for (const step of [1, 2]) {
    if (kept.reduce((sum, item) => sum + length(item.text), 0) > MAX_SPEECH_S) kept = kept.filter(item => item.droppable !== step)
  }
  const before = kept.filter(item => item.part === 'before')
  const lines = [...before, ...kept.filter(item => item.part === 'after')]
  const seconds = lines.map(item => length(item.text))

  const cues: ClipTimeline['cues'] = []
  const voice: NarratedClipSpec['voice'] = []
  let at = EDGE_S
  const say = (from: number, to: number) => {
    for (let index = from; index < to; index++) {
      const { role, text } = lines[index]!
      const start_s = round(at)
      cues.push({ cue_id: `${chapter.chapter_id}-cue-${index + 1}`, start_s, end_s: round(start_s + seconds[index]!), text, role })
      if (voiced) voice.push({ path: spoken.get(text)!.path, start_s })
      at += seconds[index]! + GAP_S
    }
  }
  const base = { frame: options.frame, has_video: options.has_video, has_audio: options.has_audio, mono_audio: options.mono_audio, voice }

  if (!chapter.play) {
    say(0, lines.length)
    // Each picture stays long enough to be looked at.
    const duration_s = round(Math.max(at + EDGE_S, (options.stills?.length ?? 0) * PICTURE_S))
    const stills = options.stills ?? []
    const each = duration_s / Math.max(1, stills.length)
    return {
      play: null,
      duration_s,
      narrated: {
        ...base,
        hold_before_s: 0,
        hold_after_s: 0,
        stills: stills.map(evidence_id => ({ evidence_id, duration_s: each })),
        labels: stills.map((_, index) => ({ start_s: each * index, end_s: each * (index + 1), text: chapter.picture_labels[index] ?? '' })),
      },
      captions: cues.map(({ start_s, end_s, text }) => ({ start_s, end_s, text })),
      cues,
      silent_stretches: [],
    }
  }

  say(0, before.length)
  const hold_before_s = before.length ? round(at + EDGE_S - GAP_S) : 0
  const spokenAfter = seconds.slice(before.length).reduce((sum, value) => sum + value + GAP_S, 0)
  const hold_after_s = lines.length > before.length ? round(spokenAfter + 2 * EDGE_S) : 0
  const lastCited = chapter.cited_times_s.at(-1) ?? chapter.play.start_s + KEEP_AFTER_CITED_S
  const over = hold_before_s + (chapter.play.end_s - chapter.play.start_s) + hold_after_s - AIM_S
  const end_s = over > 0
    ? Math.min(chapter.play.end_s, Math.max(lastCited + KEEP_AFTER_CITED_S, chapter.play.end_s - over))
    : chapter.play.end_s
  const play = { start_s: round(chapter.play.start_s), end_s: round(end_s) }
  const playEnd = round(hold_before_s + play.end_s - play.start_s)
  at = playEnd + EDGE_S
  say(before.length, lines.length)
  const duration_s = round(playEnd + hold_after_s)
  const range = `${formatTime(play.start_s)} to ${formatTime(play.end_s)}`
  const captions = [
    ...cues.map(({ start_s, end_s: stop, text }) => ({ start_s, end_s: stop, text })),
    {
      start_s: hold_before_s,
      end_s: playEnd,
      text: options.has_audio ? `Original sound, ${range}. No narration.` : `Original picture, ${range}. The recording has no sound.`,
    },
  ].sort((a, b) => a.start_s - b.start_s)
  return {
    play,
    duration_s,
    narrated: {
      ...base,
      hold_before_s,
      hold_after_s,
      labels: [
        { start_s: 0, end_s: hold_before_s, text: 'Paused' },
        // Shown briefly so that it does not cover the evidence. The caption keeps the range.
        { start_s: hold_before_s, end_s: Math.min(playEnd, hold_before_s + LABEL_S), text: `Original ${range.replace(' to ', '–')}` },
        { start_s: playEnd, end_s: duration_s, text: 'Paused' },
      ].filter(label => label.end_s > label.start_s),
    },
    captions,
    cues,
    silent_stretches: options.has_audio
      ? [{ start_s: hold_before_s, end_s: playEnd, reason: 'The original sound is judged here.' }]
      : [],
  }
}
