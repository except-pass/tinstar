import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { extname, join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import {
  VOICE_UNAVAILABLE_MESSAGE,
  tinsnipsChapterSchema,
  tinsnipsReelAnswerSchema,
  type TinsnipsMediaDescriptor,
  type TinsnipsReelAnswer,
} from '../../../shared/tinsnipsApi'
import { pointsElsewhere } from '../../../shared/ownerDecision'
import type { SequenceStep } from '../../../tinsnips/presentation'
import { getConfigRoot } from '../../configRoot'
import {
  FileClipRegistry,
  clipFrame,
  computeClipCacheKey,
  probeRecording,
  produceClip,
  writeFileAtomic,
  type ProducerChapterDirection,
  type ProducerDirections,
  type ProducerSourceMedia,
  type RecordingProbe,
} from '../../inspector/producer'
import type { ClipJobRunOptions } from '../../inspector/producer'
import type { OpenedMedia } from '../source'
import { buildInName, comparisonBlocks } from './comparisons'
import { evidenceFor, isRecording, planChapters, sourceBuild, usableVerdict } from './plan'
import { holdsNumber, writtenBlocks } from './written'
import { layOutClip, type ClipTimeline } from './timeline'
import type { CardChapter, CardChapters, CardContext, ChapterFallback, ChapterPlan, FetchMedia, FetchedMedia, PlannedChapter } from './types'
import { commandVoice, type Speak } from './voice'

const SOUND_ONLY_FRAME = { width: 1280, height: 720 }
const PICTURE_FRAMES = [{ width: 1280, height: 720 }, { width: 960, height: 960 }, { width: 720, height: 1280 }]
const CHANGED_TEXT = 'The card has changed since this clip was made. The clip must be made again.'

interface StoredRow {
  chapter: CardChapter
  /** Equal inputs mean the finished clip can be kept. Null for a chapter without a clip. */
  input_key: string | null
  source_paths: Record<string, string>
  clip_path: string | null
  poster_path: string | null
  files: string[]
}

interface StoredCard {
  /** False until the card was planned once. A planned card may need no clip. */
  result_at?: string | null
  made: boolean
  packet_version?: string
  card_key: string
  notes: string[]
  probes: Record<string, RecordingProbe & { size_bytes: number | null }>
  rows: StoredRow[]
}

export interface ReelCard {
  result_at?: string | null
  card_key: string
  packet_version: string
  /** Attachments as read just now, so that lost access also closes the clip. */
  media?: TinsnipsMediaDescriptor[]
}

export type DailyReelAnswer = TinsnipsReelAnswer & {
  chapters: CardChapter[]
  /** Cards or chapters without a playable clip, each with the reason. */
  gaps: Array<{ card_key: string; chapter_id: string | null; kind: ChapterFallback | 'not_made' | 'no_clip'; reason: string }>
}

export interface ChapterServiceOptions {
  /** Private folder for clips and their list. */
  dir?: string
  speak?: Speak
  mediaUrl?: (cardKey: string, mediaId: string) => string
  clipJobs?: ClipJobRunOptions
  now?: () => string
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error)
const safeName = (text: string) => text.replace(/[^\w-]+/g, '_')

function pictureSteps(context: CardContext, planned: PlannedChapter): SequenceStep[] {
  return planned.pictures.map((item, index) => {
    const evidence = evidenceFor(context.packet, item)
    return {
      step_id: `picture-${index + 1}`,
      timestamp_label: `Picture ${index + 1}`,
      timestamp_s: null,
      actor: evidence?.reported_by ?? 'worker',
      action: item.filename,
      observation: evidence?.observation?.slice(0, 500) || item.filename,
      decisive: false,
      source_evidence_id: item.media_id,
      media_url: item.media_url,
      poster_url: null,
      media_caption: item.filename,
    }
  })
}

/** Brings an attachment to disk through the card source, so its access check runs again. */
export function fetchThrough(open: (mediaId: string) => Promise<OpenedMedia>, dir: string): FetchMedia {
  return async media => {
    const opened = await open(media.media_id)
    if (opened.closedReason || !opened.body || opened.status >= 400) {
      const denied = opened.status === 401 || opened.status === 403
      return { ok: false, kind: denied ? 'access_denied' : 'missing_media', reason: opened.closedReason ?? 'The recording could not be read.' }
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const path = join(dir, `${safeName(media.card_key)}-${safeName(media.media_id)}${extname(media.filename).replace(/[^.\w]/g, '')}`)
    const body = Buffer.isBuffer(opened.body)
      ? Readable.from([opened.body])
      : Readable.fromWeb(opened.body as import('node:stream/web').ReadableStream<Uint8Array>)
    try {
      await pipeline(body, createWriteStream(path, { mode: 0o600 }))
    } catch (error) {
      rmSync(path, { force: true })
      throw error
    }
    return { ok: true, path, cleanup: () => rmSync(path, { force: true }) }
  }
}

/** Plans, makes, reads and opens the narrated chapters of review cards. Sends nothing and changes no card. */
export class ChapterService {
  private readonly dir: string
  private readonly speak: Speak
  private readonly mediaUrl: (cardKey: string, mediaId: string) => string
  private readonly jobs: ClipJobRunOptions
  private readonly now: () => string
  private queue: Promise<unknown> = Promise.resolve()

  constructor(options: ChapterServiceOptions = {}) {
    this.dir = options.dir ?? join(getConfigRoot(), 'tinsnips', 'chapters')
    this.speak = options.speak ?? commandVoice
    this.mediaUrl = options.mediaUrl
      ?? ((cardKey, mediaId) => `/api/tinsnips/media/${encodeURIComponent(cardKey)}/${encodeURIComponent(mediaId)}`)
    this.jobs = options.clipJobs ?? {}
    this.now = options.now ?? (() => new Date().toISOString())
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
  }

  plan(context: CardContext): ChapterPlan {
    return planChapters(context)
  }

  madeFor(cardKey: string, version: string, resultAt: string | null = null, media?: TinsnipsMediaDescriptor[]) {
    return this.read(cardKey, version, media, resultAt).state === 'made'
  }

  /** Same call as the review store: chapters for a card at the packet version the page shows. */
  chapters(cardKey: string, version: string, media?: TinsnipsMediaDescriptor[], resultAt: string | null = null): CardChapter[] {
    return this.read(cardKey, version, media, resultAt).chapters
  }

  read(cardKey: string, version: string, media?: TinsnipsMediaDescriptor[], resultAt: string | null = null): CardChapters {
    const card = this.load(cardKey)
    const current = this.current(card, version, resultAt)
    const chapters = card.rows.map(row => this.asServed(row, current, media))
    const playable = chapters.filter(item => item.media_url)
    const voice_available = playable.length > 0 && playable.every(item => item.voice_available)
    return {
      card_key: cardKey,
      state: current && card.made && chapters.every((item, i) => card.rows[i]!.chapter.fallback_reason !== 'render_failed' && (!card.rows[i]!.clip_path || item.current)) ? 'made' : 'not_made',
      chapters,
      notes: current ? card.notes : [],
      unavailable_reason: card.unavailable_reason,
      voice_available,
      voice_notice: voice_available || !playable.length ? null : VOICE_UNAVAILABLE_MESSAGE,
    }
  }

  /** Opens a clip or its poster. Answers in the shape the card source uses for attachments. */
  openMedia(cardKey: string, mediaId: string, version: string, options: { resultAt?: string | null; range?: string; media?: TinsnipsMediaDescriptor[] } = {}): OpenedMedia {
    const closed = (status: number, closedReason: string, headers: Record<string, string> = {}): OpenedMedia =>
      ({ status, headers, body: null, closedReason })
    const card = this.load(cardKey)
    const row = card.rows.find(item => item.chapter.media_id === mediaId || `${item.chapter.media_id}-poster` === mediaId)
    if (!row?.chapter.media_id) return closed(404, 'This clip does not exist.')
    const served = this.asServed(row, this.current(card, version, options.resultAt), options.media)
    if (!served.current) return closed(served.fallback_reason === 'access_denied' ? 403 : 404, served.fallback_text ?? CHANGED_TEXT)
    const path = mediaId === row.chapter.media_id ? row.clip_path : row.poster_path
    const size = path ? statSync(path, { throwIfNoEntry: false })?.size : undefined
    if (!path || !size) return closed(404, 'The clip file is missing. Make the clip again.')

    const headers = { 'Content-Type': path.endsWith('.mp4') ? 'video/mp4' : 'image/png', 'Accept-Ranges': 'bytes' }
    let start = 0
    let end = size - 1
    if (options.range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(options.range.trim())
      if (match?.[1]) {
        start = Number(match[1])
        if (match[2]) end = Math.min(end, Number(match[2]))
      } else if (match?.[2]) start = Math.max(0, size - Number(match[2]))
      else start = size
      if (start > end) return closed(416, 'This part of the clip does not exist.', { 'Content-Range': `bytes */${size}` })
    }
    return {
      status: options.range ? 206 : 200,
      headers: {
        ...headers,
        'Content-Length': String(end - start + 1),
        ...(options.range ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}),
      },
      body: Readable.toWeb(createReadStream(path, { start, end })) as unknown as ReadableStream<Uint8Array>,
      closedReason: null,
    }
  }

  /** Path of a finished clip in the private folder, for the pilot command. */
  clipPath(cardKey: string, mediaId: string): string | null {
    return this.load(cardKey).rows.find(row => row.chapter.media_id === mediaId)?.clip_path ?? null
  }

  /** Makes the chapters of one card. Unchanged chapters keep their finished clip. One card at a time. */
  make(context: CardContext, fetchMedia: FetchMedia): Promise<CardChapters> {
    const work = this.queue.then(() => this.makeNow(context, fetchMedia))
    this.queue = work.catch(() => {})
    return work
  }

  /** The private daily list of playable chapters. Written to the private folder only. */
  buildReel(cards: ReelCard[], date = this.now().slice(0, 10), unreadable: string[] = []): DailyReelAnswer {
    const chapters: CardChapter[] = []
    const gaps: DailyReelAnswer['gaps'] = unreadable.map(card_key => ({
      card_key, chapter_id: null, kind: 'not_made', reason: 'The card could not be read.',
    }))
    for (const card of new Map(cards.map(item => [item.card_key, item])).values()) {
      let record: CardChapters
      try {
        record = this.read(card.card_key, card.packet_version, card.media, card.result_at)
        tinsnipsChapterSchema.array().parse(record.chapters)
        if (record.chapters.some(item => item.card_key !== card.card_key) || !Array.isArray(record.notes)) throw new Error('Invalid chapter record')
      } catch {
        gaps.push({ card_key: card.card_key, chapter_id: null, kind: 'not_made', reason: 'The saved clips could not be read.' })
        continue
      }
      const { chapters: own, state, notes } = record
      if (!own.length) {
        gaps.push(state === 'made'
          ? { card_key: card.card_key, chapter_id: null, kind: 'no_clip', reason: notes.join(' ') || 'This card needs no clip.' }
          : { card_key: card.card_key, chapter_id: null, kind: 'not_made', reason: 'No clip has been made for this card yet.' })
      }
      for (const chapter of own) {
        if (chapter.current && chapter.media_url) chapters.push(chapter)
        else gaps.push({ card_key: card.card_key, chapter_id: chapter.chapter_id, kind: chapter.fallback_reason ?? 'missing_media', reason: chapter.fallback_text ?? 'No clip is available.' })
      }
    }
    // Cards that show the same moment follow each other. Each keeps its own clip, question and result.
    const order = [...new Set(chapters.map(item => item.moment_id))]
    chapters.sort((a, b) => order.indexOf(a.moment_id) - order.indexOf(b.moment_id))
    const voice_available = chapters.length > 0 && chapters.every(item => item.voice_available)
    const reel = tinsnipsReelAnswerSchema.parse({
      reel_id: `reel-${date}`,
      title: `Daily reel ${date}`,
      generated_at: this.now(),
      private_only: true,
      outbound_notifications_enabled: false,
      mutates_cards: false,
      total_duration_s: Number(chapters.reduce((sum, item) => sum + item.duration_s, 0).toFixed(2)),
      card_keys: [...new Set(chapters.map(item => item.card_key))],
      chapters,
      voice_available,
      voice_notice: voice_available || !chapters.length ? null : VOICE_UNAVAILABLE_MESSAGE,
      gaps,
    }) as DailyReelAnswer
    writeFileAtomic(join(this.dir, 'reels', `reel-${safeName(date)}.json`), JSON.stringify(reel, null, 2))
    return reel
  }

  private cardPath(cardKey: string): string {
    return join(this.dir, 'cards', `${encodeURIComponent(cardKey)}.json`)
  }

  /**
   * A chapter from an earlier version does not name its originals, so their access cannot be checked.
   * Or its narrator asks about something "shown below" that the clip never shows. Both count as not made.
   */
  private load(cardKey: string): StoredCard & { unavailable_reason?: string } {
    const stored = this.loadAll(cardKey)
    const rows = stored.rows.filter(row => stored.result_at !== undefined && Array.isArray(row.chapter.source_media_ids)
      && !row.chapter.narration_cues.some(cue => cue.text.endsWith('?') && pointsElsewhere(cue.text)))
    if (rows.length === stored.rows.length && (!stored.made || stored.result_at !== undefined)) return stored
    return { ...stored, made: false, rows,
      unavailable_reason: rows.length ? undefined : 'The saved clip needs to be refreshed.' }
  }

  private loadAll(cardKey: string): StoredCard {
    const path = this.cardPath(cardKey)
    if (!existsSync(path)) return { made: false, card_key: cardKey, notes: [], probes: {}, rows: [] }
    return JSON.parse(readFileSync(path, 'utf8')) as StoredCard
  }

  private current(card: StoredCard, version: string, resultAt: string | null = null) {
    return card.packet_version === version && card.result_at === resultAt && card.rows.every(row => row.chapter.packet_version === version)
  }

  private asServed(row: StoredRow, current: boolean, media?: TinsnipsMediaDescriptor[]): CardChapter {
    const { chapter } = row
    const close = (fallback_reason: ChapterFallback, fallback_text: string): CardChapter =>
      ({ ...chapter, current: false, blocks: undefined, media_url: null, poster_url: null, original_url: null, fallback_reason, fallback_text })
    if (!current) return close('stale_build', CHANGED_TEXT)
    if (chapter.media_url && (!row.clip_path || !statSync(row.clip_path, { throwIfNoEntry: false })?.size))
      return close('missing_media', 'The finished clip is missing.')
    if (chapter.source_card_key && chapter.source_card_key !== chapter.card_key) return close('access_denied', CHANGED_TEXT)
    if (!media) return chapter
    for (const id of chapter.source_media_ids) {
      const source = media.find(item => item.card_key === chapter.card_key && item.media_id === id)
      if (!source) return close('missing_media', 'The original is no longer attached to the card.')
      if (source.access !== 'available') return close('access_denied', source.access_reason ?? 'The original can no longer be opened.')
      if (!source.current && !chapter.before_media_ids?.includes(id)) return close('stale_build', CHANGED_TEXT)
    }
    return chapter
  }

  private async makeNow(context: CardContext, fetchMedia: FetchMedia): Promise<CardChapters> {
    const { packet } = context
    // Older chapters are included, so that their finished clips are used again or removed.
    const stored = this.loadAll(packet.card_key)
    const fetched = new Map<string, FetchedMedia>()
    const problems = new Map<string, { kind: ChapterFallback; reason: string }>()

    const fetchOnce = async (media: TinsnipsMediaDescriptor) => {
      let result = fetched.get(media.media_id)
      if (!result) {
        result = await fetchMedia(media).catch(() => ({ ok: false as const, kind: 'missing_media' as const, reason: `${media.filename} could not be read.` }))
        fetched.set(media.media_id, result)
        if (!result.ok) problems.set(media.media_id, { kind: result.kind, reason: result.reason })
      }
      return result
    }
    const probe = async (media: TinsnipsMediaDescriptor) => {
      const known = stored.probes[media.media_id]
      if ((known && known.size_bytes === media.size_bytes) || problems.has(media.media_id)) return
      const file = await fetchOnce(media)
      if (!file.ok) return
      try {
        stored.probes[media.media_id] = {
          ...await probeRecording(file.path, { ...this.jobs, still: !isRecording(media) }),
          size_bytes: media.size_bytes,
        }
      } catch (error) {
        problems.set(media.media_id, { kind: 'render_failed', reason: `${media.filename} could not be used. ${message(error)}` })
      }
    }

    try {
      // Lengths decide which cited times count, so plan again after each new length.
      let plan: ChapterPlan
      for (;;) {
        const lengths = new Map(Object.entries(stored.probes).map(([id, item]) => [id, item.duration_s]))
        const lost = context.media.filter(item => !isRecording(item) && problems.has(item.media_id))
        plan = planChapters(context, lengths, new Set(lost.map(item => item.media_id)))
        plan.notes.push(...lost.map(item => `${item.filename} is not shown. ${problems.get(item.media_id)!.reason}`))
        const open = plan.chapters.filter(item => !item.fallback).flatMap(item => item.recording ? [item.recording] : item.pictures)
          .filter(item => stored.probes[item.media_id]?.size_bytes !== item.size_bytes && !problems.has(item.media_id))
        if (!open.length) break
        for (const media of open) await probe(media)
      }

      const rows: Array<StoredRow | null> = []
      const pending: Array<{ index: number; planned: PlannedChapter; timeline: ClipTimeline; key: string }> = []
      const directions: ProducerChapterDirection[] = []
      const sources = new Map<string, ProducerSourceMedia>()
      for (const [index, planned] of plan.chapters.entries()) {
        const used = planned.recording ? [planned.recording] : planned.pictures
        if (planned.written) {
          await this.verifyNumbers(planned, plan.notes, fetchOnce)
          rows.push(this.withoutClip(planned, planned.fallback!))
          continue
        }
        const problem = planned.fallback ?? used.map(item => problems.get(item.media_id)).find(Boolean) ?? null
        if (problem || !used.length) {
          rows.push(this.withoutClip(planned, problem ?? { kind: 'missing_media', reason: planned.decisive_moment }))
          continue
        }
        const { timeline, direction } = await this.direct(context, planned, stored.probes)
        const key = computeClipCacheKey({
          card_key: planned.card_key,
          review_cycle_id: planned.review_cycle_id,
          build_revision: planned.build_revision,
          evidence_version: used.map(item => `${item.media_id}:${item.size_bytes}`).join(','),
          directions: { ...planned, packet_version: '', recording: null, pictures: [], direction } as unknown as ProducerDirections,
        })
        const kept = stored.rows.find(row => row.input_key === key && row.clip_path && row.files.every(path => statSync(path, { throwIfNoEntry: false })?.size))
        const source_paths: Record<string, string> = { ...kept?.source_paths }
        if (!kept) {
          for (const media of used) {
            const file = await fetchOnce(media)
            if (file.ok) source_paths[media.media_id] = file.path
          }
          const failed = used.map(item => problems.get(item.media_id)).find(Boolean)
          if (failed) {
            rows.push(this.withoutClip(planned, failed))
            continue
          }
          pending.push({ index, planned, timeline, key })
          rows.push(null)
        } else {
          rows.push({ ...kept, chapter: this.served(context, planned, stored.probes, timeline, kept.chapter.media_id!, kept.poster_path !== null, kept.chapter.made_at) })
        }
        directions.push(direction)
        for (const media of used) {
          sources.set(media.media_id, {
            card_key: planned.card_key,
            evidence_id: media.media_id,
            media_kind: planned.recording ? 'video' : 'image',
            local_path: source_paths[media.media_id]!,
            public_or_private_url: media.media_url,
            build_revision: planned.source_build_revision,
            has_original_audio: stored.probes[media.media_id]!.has_audio,
            access: { status: 'available', reason: null },
          })
        }
      }

      if (pending.length) {
        const first = plan.chapters[pending[0]!.index]!
        const source_paths = Object.fromEntries([...sources].map(([id, item]) => [id, item.local_path!]))
        try {
          const { record } = await produceClip({
            directions: {
              card_key: packet.card_key,
              review_cycle_id: first.review_cycle_id,
              build_revision: first.build_revision,
              evidence_version: computeClipCacheKey({ card_key: packet.card_key, review_cycle_id: '', build_revision: '', evidence_version: '', directions: directions as unknown as ProducerDirections }),
              site_or_device: null,
              intent_line: first.request,
              open_question: first.open_question,
              proposed_action: first.proposed_action,
              chapters: directions,
            },
            sources: [...sources.values()],
            registry: new FileClipRegistry(join(this.dir, 'producer.json')),
            outputDir: join(this.dir, 'clips'),
            preferOriginalRange: false,
            now: this.now,
            ...this.jobs,
          })
          for (const { index, planned, timeline, key } of pending) {
            const made = record.chapters.find(item => item.chapter.chapter_id === planned.chapter_id)
            const clip_path = made?.generated_paths.find(path => path.endsWith('.mp4')) ?? null
            if (!made || made.fallback_kind || !clip_path) {
              rows[index] = this.withoutClip(planned, { kind: 'render_failed', reason: `The clip could not be made. ${made?.fallback_reason ?? ''}`.trim() })
              continue
            }
            const poster_path = made.generated_paths.find(path => path.endsWith('.png')) ?? null
            rows[index] = {
              input_key: key,
              source_paths,
              clip_path,
              poster_path,
              files: [...made.generated_paths, made.caption_vtt_path, made.narration_cues_path].filter((path): path is string => Boolean(path)),
              chapter: this.served(context, planned, stored.probes, timeline, `clip-${made.artifact_key.replace(/^snip-/, '')}`, poster_path !== null, this.now()),
            }
          }
        } catch (error) {
          for (const { index, planned } of pending) {
            rows[index] ??= this.withoutClip(planned, { kind: 'render_failed', reason: `The clip could not be made. ${message(error)}` })
          }
        }
      }

      const next: StoredCard = { made: true, result_at: usableVerdict(packet, context.verdict)?.logged_at ?? null, packet_version: packet.packet_version, card_key: packet.card_key, notes: plan.notes, probes: stored.probes, rows: rows.filter((row): row is StoredRow => row !== null) }
      writeFileAtomic(this.cardPath(packet.card_key), JSON.stringify(next, null, 2))
      const inUse = new Set(next.rows.flatMap(row => row.files))
      for (const path of stored.rows.flatMap(row => row.files)) if (!inUse.has(path)) rmSync(path, { force: true })
      return this.read(packet.card_key, packet.packet_version, context.media, next.result_at)
    } finally {
      for (const file of fetched.values()) if (file.ok) await file.cleanup?.()
    }
  }

  /** Keeps only measured values that the attached file really holds. */
  private async verifyNumbers(planned: PlannedChapter, notes: string[], open: (media: TinsnipsMediaDescriptor) => Promise<FetchedMedia>) {
    const written = planned.written!
    const texts = new Map<string, string>()
    for (const { source } of written.measurements) {
      if (texts.has(source.media_id)) continue
      const file = await open(source)
      texts.set(source.media_id, file.ok ? readFileSync(file.path, 'utf8') : '')
      if (!file.ok) notes.push(`${source.filename} could not be read, so its measured values are not shown. ${file.reason}`)
    }
    written.measurements = written.measurements.filter(item => holdsNumber(texts.get(item.source.media_id)!, item.observed))
  }

  private async direct(context: CardContext, planned: PlannedChapter, probes: StoredCard['probes']) {
    const probe = planned.recording ? probes[planned.recording.media_id]! : null
    const shapes = planned.pictures.map(item => probes[item.media_id]!)
    // The shape in which the pictures together appear largest.
    const visible = (frame: { width: number; height: number }) => shapes.reduce((sum, item) =>
      sum + Math.min(frame.width / item.width!, frame.height / item.height!) ** 2 * item.width! * item.height! / (frame.width * frame.height), 0)
    const largest = [...PICTURE_FRAMES].sort((a, b) => visible(b) - visible(a))[0]!
    const frame = probe
      ? (probe.width && probe.height ? clipFrame(probe.width, probe.height) : SOUND_ONLY_FRAME)
      : largest
    const timeline = await layOutClip(planned, {
      speak: this.speak,
      voiceDir: join(this.dir, 'voice'),
      frame,
      has_audio: probe?.has_audio ?? false,
      mono_audio: probe?.mono ?? false,
      has_video: probe ? probe.width !== null : true,
      stills: planned.pictures.map(item => item.media_id),
    })
    const direction: ProducerChapterDirection = {
      chapter_id: planned.chapter_id,
      card_key: planned.card_key,
      title: planned.title,
      criterion_ids: planned.criterion_ids,
      formats: [planned.recording ? 'demonstration' : 'sequence'],
      source_evidence_ids: planned.recording ? [planned.recording.media_id] : planned.pictures.map(item => item.media_id),
      original_time_range: timeline.play ? { ...timeline.play } : null,
      decisive_moment_s: planned.cited_times_s[0] ?? null,
      cut_required: true,
      keep_original_audio: probe?.has_audio ?? false,
      narrated: timeline.narrated,
      silent_stretches: timeline.silent_stretches,
      captions: timeline.captions,
      narration_cues: timeline.cues,
      summary: planned.decisive_moment,
      sequence_steps: planned.pictures.length ? pictureSteps(context, planned) : undefined,
      review_cycle_id: planned.review_cycle_id,
      build_revision: planned.build_revision,
      evidence_version: (planned.recording ? [planned.recording] : planned.pictures).map(item => `${item.media_id}:${item.size_bytes}`).join(','),
      intent_line: planned.request,
      open_question: planned.open_question,
      proposed_action: planned.proposed_action,
    }
    return { timeline, direction }
  }

  private base(planned: PlannedChapter) {
    const source = planned.recording ?? planned.pictures[0] ?? null
    return {
      chapter_id: planned.chapter_id,
      card_key: planned.card_key,
      title: planned.title,
      criterion_ids: planned.criterion_ids,
      open_question: planned.open_question,
      proposed_action: planned.proposed_action,
      request: planned.request,
      decisive_moment: planned.decisive_moment,
      decisive_origin: planned.decisive_origin,
      decisive_source: planned.decisive_source,
      decisive_s: planned.cited_times_s[0] ?? null,
      source_media_id: source?.media_id ?? null,
      source_media_ids: (planned.recording ? [planned.recording] : planned.pictures).map(item => item.media_id),
      source_card_key: source?.card_key ?? null,
      source_label: source?.filename ?? null,
      source_build_revision: planned.source_build_revision,
      build_revision: planned.build_revision,
      review_cycle_id: planned.review_cycle_id,
      packet_version: planned.packet_version,
      related_card_keys: planned.related_card_keys,
    }
  }

  private served(context: CardContext, planned: PlannedChapter, probes: StoredCard['probes'], timeline: ClipTimeline, mediaId: string, poster: boolean, made_at: string): CardChapter {
    const source = planned.recording ?? planned.pictures[0]!
    const ratio = (media: TinsnipsMediaDescriptor) => (probes[media.media_id]?.width ?? 0) / (probes[media.media_id]?.height ?? 1)
    const sameShape = (a: TinsnipsMediaDescriptor, b: TinsnipsMediaDescriptor) => ratio(a) > 0 && Math.abs(ratio(a) / ratio(b) - 1) < 0.02
    return {
      ...this.base(planned),
      start_s: 0,
      end_s: timeline.duration_s,
      duration_s: timeline.duration_s,
      media_id: mediaId,
      clean_media: true,
      media_revision: mediaId,
      narration_text: timeline.cues.map(cue => cue.text).join(' '),
      media_url: this.mediaUrl(planned.card_key, mediaId),
      poster_url: poster ? this.mediaUrl(planned.card_key, `${mediaId}-poster`) : null,
      original_url: source.media_url,
      original_start_s: timeline.play?.start_s ?? null,
      original_end_s: timeline.play?.end_s ?? null,
      original_offset_s: timeline.narrated.hold_before_s,
      captions: timeline.captions,
      narration_cues: timeline.cues,
      silent_stretches: timeline.silent_stretches,
      voice_available: timeline.narrated.voice.length > 0,
      current: true,
      fallback_reason: null,
      fallback_text: null,
      source_evidence_id: evidenceFor(context.packet, source)?.evidence_id ?? null,
      moment_id: timeline.play ? `${source.media_id}@${Math.round(timeline.play.start_s)}` : null,
      made_at,
      ...(planned.comparisons?.length ? { blocks: comparisonBlocks(planned.chapter_id, planned.comparisons, planned.criterion_ids,
        item => sameShape(item.first, item.second), media => buildInName(media.filename) ?? sourceBuild(context.packet, media, context.media)) }
        : planned.pictures.length > 1 ? { blocks: [{
          block_id: `blk-${planned.chapter_id}-steps`, format: 'sequence' as const, title: 'Pictures in order', summary: planned.decisive_moment,
          source_evidence_ids: planned.pictures.map(item => item.media_id), criterion_ids: planned.criterion_ids, original_time_range: null,
          timed_captions: [], narration_cues: [], silent_stretches: [], evidence_categories: ['visual' as const], steps: pictureSteps(context, planned),
        }] } : {}),
    }
  }

  /** A chapter that ends in an explanation. The original stays reachable only when nothing is wrong with it. */
  private withoutClip(planned: PlannedChapter, problem: { kind: ChapterFallback; reason: string }): StoredRow {
    const original = problem.kind === 'render_failed' ? planned.recording ?? planned.pictures[0] ?? null : null
    return {
      input_key: null,
      source_paths: {},
      clip_path: null,
      poster_path: null,
      files: [],
      chapter: {
        ...this.base(planned),
        start_s: 0,
        end_s: 0,
        duration_s: 0,
        media_id: null,
        media_url: null,
        poster_url: null,
        original_url: original?.media_url ?? null,
        original_start_s: original && planned.play ? planned.play.start_s : null,
        original_end_s: null,
        original_offset_s: 0,
        captions: [],
        narration_cues: [],
        silent_stretches: [],
        voice_available: false,
        current: false,
        fallback_reason: problem.kind,
        fallback_text: problem.reason,
        source_evidence_id: null,
        moment_id: null,
        made_at: this.now(),
        // Nothing is wrong with a card that has only written proof. It is current and can be read.
        ...(planned.written ? { current: true, blocks: writtenBlocks(planned.chapter_id, planned.written) } : {}),
      },
    }
  }

  /** Persists one validated clip row made by the Pass 4 planner under this card's chapter store. */
  saveMadeClip(input: {
    cardKey: string
    packetVersion: string
    resultAt: string | null
    chapter: CardChapter
    clipPath: string
    posterPath: string | null
    extraFiles?: string[]
    notes?: string[]
  }): CardChapters {
    const stored = this.loadAll(input.cardKey)
    const files = [input.clipPath, ...(input.posterPath ? [input.posterPath] : []), ...(input.extraFiles ?? [])]
    const next: StoredCard = {
      made: true,
      result_at: input.resultAt,
      packet_version: input.packetVersion,
      card_key: input.cardKey,
      notes: input.notes ?? [],
      probes: stored.probes,
      rows: [{
        input_key: `${input.packetVersion}:${input.chapter.chapter_id}`,
        source_paths: {},
        clip_path: input.clipPath,
        poster_path: input.posterPath,
        files,
        chapter: input.chapter,
      }],
    }
    writeFileAtomic(this.cardPath(input.cardKey), JSON.stringify(next, null, 2))
    const inUse = new Set(files)
    for (const path of stored.rows.flatMap(row => row.files)) {
      if (!inUse.has(path)) rmSync(path, { force: true })
    }
    return this.read(input.cardKey, input.packetVersion, undefined, input.resultAt)
  }
}
