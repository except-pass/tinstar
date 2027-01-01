import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { z } from 'zod'
import type { TinsnipsChapter } from '../../shared/tinsnipsApi'
import type { OpenedMedia } from './source'
import { getConfigRoot } from '../configRoot'

const preparedClipSchema = z.object({
  result_at: z.string().trim().min(1),
  video: z.string().trim().min(1),
  captions: z.string().trim().min(1),
  voice_available: z.boolean().optional(),
  clean_media: z.boolean().optional(),
  media_revision: z.string().min(1).optional(),
  poster: z.string().trim().min(1).optional(),
  title: z.string().optional(),
}).passthrough()

export interface PreparedClip {
  result_at: string
  video: string
  captions: string
  voice_available?: boolean
  clean_media?: boolean
  media_revision?: string
  poster?: string
  title?: string
  videoPath: string
  captionsPath: string
  posterPath: string | null
}

function preparedTitle(value: string | undefined): string | undefined {
  const title = value?.trim()
  if (!title || title.length > 80) return undefined
  return title
}

export function preparedPosterUrl(cardKey: string): string {
  return `/api/tinsnips/media/${encodeURIComponent(cardKey)}/prepared-poster`
}

/** File names stay inside the prepared-clips folder. */
export function safeMediaName(name: string): boolean {
  return Boolean(name) && name === name.trim() && !name.includes('/') && !name.includes('\\')
    && name !== '.' && name !== '..' && !name.includes('..')
}

export function preparedClip(
  cardKey: string,
  resultAt: string | null | undefined,
  root = getConfigRoot(),
): PreparedClip | null {
  if (!resultAt || !safeMediaName(cardKey)) return null
  const folder = join(root, 'prepared-clips')
  const metaPath = join(folder, `${cardKey}.json`)
  if (!existsSync(metaPath)) return null
  try {
    const parsed = preparedClipSchema.parse(JSON.parse(readFileSync(metaPath, 'utf8')))
    if (parsed.result_at !== resultAt) return null
    if (!safeMediaName(parsed.video) || !safeMediaName(parsed.captions)) return null
    const posterName = parsed.poster && safeMediaName(parsed.poster) && parsed.poster.toLowerCase().endsWith('.jpg')
      ? parsed.poster : null
    const title = preparedTitle(parsed.title)
    const videoPath = join(folder, parsed.video)
    const captionsPath = join(folder, parsed.captions)
    const posterPath = posterName ? join(folder, posterName) : null
    if (!statSync(videoPath, { throwIfNoEntry: false })?.isFile()) return null
    if (posterPath && !statSync(posterPath, { throwIfNoEntry: false })?.isFile()) {
      return { ...parsed, poster: undefined, title, videoPath, captionsPath, posterPath: null }
    }
    return { ...parsed, title, videoPath, captionsPath, posterPath }
  } catch {
    return null
  }
}

function stampSeconds(value: string): number | null {
  const match = /^(?:(\d+):)?(\d{2}):(\d{2})[.,](\d{1,3})$/.exec(value.trim())
  if (!match) return null
  const hours = Number(match[1] ?? 0)
  return hours * 3600 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0) + Number((match[4] ?? '0').padEnd(3, '0')) / 1000
}

export function captionsFromVtt(text: string): TinsnipsChapter['captions'] {
  const captions: TinsnipsChapter['captions'] = []
  const blocks = text.replace(/^\uFEFF/, '').split(/\r?\n\r?\n/)
  for (const block of blocks) {
    const lines = block.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
    const timing = lines.find(line => line.includes('-->'))
    if (!timing) continue
    const [from, to] = timing.split('-->').map(part => part.trim().split(' ')[0] ?? '')
    const start = stampSeconds(from ?? '')
    const end = stampSeconds(to ?? '')
    const body = lines.slice(lines.indexOf(timing) + 1).join(' ')
    if (start == null || end == null || end < start || !body) continue
    captions.push({ start_s: start, end_s: end, text: body })
  }
  return captions
}

export function preparedChapter(cardKey: string, clip: PreparedClip): TinsnipsChapter {
  let captions: TinsnipsChapter['captions'] = []
  try { captions = captionsFromVtt(readFileSync(clip.captionsPath, 'utf8')) }
  catch { /* A missing sidecar must not take down the recording or the write-up. */ }
  const revision = clip.media_revision ?? clip.result_at
  const duration = captions.reduce((end, item) => Math.max(end, item.end_s), 1)
  return {
    chapter_id: 'prepared',
    card_key: cardKey,
    title: clip.title ?? 'Clip',
    clean_media: clip.clean_media,
    media_revision: revision,
    narration_text: captions.map(cue => cue.text).join(' '),
    start_s: 0,
    end_s: duration,
    duration_s: duration,
    criterion_ids: [],
    open_question: null,
    proposed_action: null,
    request: 'Watch the clip.',
    decisive_moment: 'Prepared clip',
    media_url: `/api/tinsnips/media/${encodeURIComponent(cardKey)}/prepared`
      + (clip.clean_media ? `?revision=${encodeURIComponent(revision)}` : ''),
    original_url: null,
    original_start_s: null,
    media_id: 'prepared',
    poster_url: clip.posterPath ? preparedPosterUrl(cardKey) : null,
    captions,
    narration_cues: clip.clean_media ? captions.map((cue, index) => ({ ...cue, cue_id: `cue-${index + 1}` })) : [],
    silent_stretches: [],
    voice_available: clip.voice_available === true,
    current: true,
    fallback_reason: null,
  }
}

export function openPreparedFile(path: string, mime: string, range?: string): OpenedMedia {
  const size = statSync(path, { throwIfNoEntry: false })?.size
  if (!size) return { status: 404, headers: {}, body: null, closedReason: 'Media is not available' }
  const headers = { 'Content-Type': mime, 'Accept-Ranges': 'bytes' }
  let start = 0
  let end = size - 1
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim())
    if (match?.[1]) {
      start = Number(match[1])
      if (match[2]) end = Math.min(end, Number(match[2]))
    } else if (match?.[2]) start = Math.max(0, size - Number(match[2]))
    else start = size
    if (start > end) {
      return { status: 416, headers: { 'Content-Range': `bytes */${size}` }, body: null, closedReason: 'Range not satisfiable' }
    }
  }
  return {
    status: range ? 206 : 200,
    headers: {
      ...headers,
      'Content-Length': String(end - start + 1),
      ...(range ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}),
    },
    body: Readable.toWeb(createReadStream(path, { start, end })) as unknown as ReadableStream<Uint8Array>,
    closedReason: null,
  }
}
