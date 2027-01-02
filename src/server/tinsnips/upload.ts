import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { rm, writeFile } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import { join } from 'node:path'
import Busboy from 'busboy'
import type { ErrorCode } from '../../domain/api'
import { discardBody } from '../api/readBody'
import { tinsnipsTextUploadSchema, tinsnipsUploadSchema, type TinsnipsPlaceRequest, type TinsnipsTextUpload, type TinsnipsUpload } from '../../shared/tinsnipsApi'
import { createMemoryLimitedFfmpegExecutor, writeFileAtomic } from '../inspector/producer/ffmpegRunner'
import { log } from '../logger'
import type { JiraAttachmentSummary, JiraWork } from '../reconciliation/jiraWork'
import { jiraAttachmentMaxBytes } from '../reconciliation/jiraWorkRules'
import { loadTinsnipsConfig } from './config'
import { captionsFromVtt } from './prepared'
import type { CardSource } from './source'
import type { TinsnipsStore } from './store'

/** A Snip can also arrive as Jira attachments, so both ways share the smaller limit of that read. */
export const SNIP_CLIP_MAX_BYTES = jiraAttachmentMaxBytes
const SNIP_TEXT_MAX_BYTES = 64 * 1024
const UPLOAD_TIMEOUT_MS = 60_000
/** Writers aim for 15 to 30 seconds. The spare time covers the pause after the last word. */
export const SNIP_CLIP_SECONDS = { min: 15, max: 32 }
const SNIP_SHAPE = 4 / 5
/** Jira stamps the card a moment after it stamps the attachment. */
const ATTACH_SLACK_MS = 10_000
/** Reading attachments costs one Jira request a card. */
const PICKUP_CARDS_PER_RUN = 25

/** A review without a clip is the text file alone. */
export interface SnipFiles { clip?: Buffer; captions?: Buffer; snip: Buffer }
export interface PlacedSnip {
  /** Links the stored clip to the placement with this time. */
  link?(loggedAt: string): void
  /** Refuse the card when a review of it already waits for the owner. */
  keepWaiting?: boolean
  /** Set when the files came as attachments of the card itself. */
  attached?: { ids: string[]; untilMs: number }
}
/** retry: the card or the server was not ready, and the same Snip can pass later. */
export type Refusal = { ok: false; code: ErrorCode; message: string; status?: number; retry?: boolean }
export type Placed = { ok: true; data: Record<string, unknown> } | Refusal
export const refused = (code: ErrorCode, message: string, status?: number): Refusal => ({ ok: false, code, message, status })

const NAMES = ['clip', 'captions', 'snip'] as const
const missing = (files: Partial<SnipFiles>) =>
  refused('BAD_REQUEST', `Missing or empty: ${NAMES.filter(name => !files[name]?.length).join(', ')}. ${FORM}`)
const megabytes = (bytes: number) => `${Math.floor(bytes / 1024 / 1024)} MB`
const FORM = 'Send one multipart form with the files clip, captions and snip.'
const tooLarge = (name: typeof NAMES[number]) =>
  refused('BAD_REQUEST', name === 'clip' ? `The clip is larger than ${megabytes(SNIP_CLIP_MAX_BYTES)}.` : `The ${name} file is larger than 64 KB.`, 413)

/** Reads the three files of one multipart request. */
export function readUpload(req: IncomingMessage): Promise<{ ok: true; data: SnipFiles } | Refusal> {
  return new Promise(resolve => {
    const files: Partial<SnipFiles> = {}
    let settled = false
    const finish = (answer: { ok: true; data: SnipFiles } | Refusal) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      req.unpipe()
      void discardBody(req).then(() => resolve(answer))
    }
    const timer = setTimeout(() => finish(refused('BAD_REQUEST', 'The upload took longer than 60 seconds.', 408)), UPLOAD_TIMEOUT_MS)
    let busboy: ReturnType<typeof Busboy>
    try {
      busboy = Busboy({ headers: req.headers, limits: { fileSize: SNIP_CLIP_MAX_BYTES + 1, files: 4, fields: 1 } })
    } catch {
      finish(refused('BAD_REQUEST', FORM))
      return
    }
    busboy.on('field', () => finish(refused('BAD_REQUEST', FORM)))
    busboy.on('file', (field, stream) => {
      const name = NAMES.find(item => item === field)
      if (!name || files[name]) {
        stream.resume()
        finish(refused('BAD_REQUEST', FORM))
        return
      }
      const limit = name === 'clip' ? SNIP_CLIP_MAX_BYTES : SNIP_TEXT_MAX_BYTES
      const chunks: Buffer[] = []
      let size = 0
      stream.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > limit) finish(tooLarge(name))
        else if (!settled) chunks.push(chunk)
      })
      stream.on('error', () => finish(refused('BAD_REQUEST', 'The upload ended early.')))
      files[name] = Buffer.alloc(0)
      stream.on('end', () => { files[name] = Buffer.concat(chunks) })
    })
    busboy.on('close', () => {
      const { clip, captions, snip } = files
      if (snip?.length) finish({ ok: true, data: { clip, captions, snip } })
      else finish(missing(files))
    })
    busboy.on('error', () => finish(refused('BAD_REQUEST', 'The upload could not be read.')))
    req.on('aborted', () => finish(refused('BAD_REQUEST', 'The upload ended early.')))
    req.pipe(busboy)
  })
}

const parseText = (bytes: Buffer): unknown => { try { return JSON.parse(bytes.toString('utf8')) } catch { return undefined } }
/** A text that names its place comes without a clip. */
const withoutClip = (value: unknown) => typeof value === 'object' && value !== null && 'place' in value

function readText(bytes: Buffer): { ok: true; snip: TinsnipsUpload | TinsnipsTextUpload } | Refusal {
  const value = parseText(bytes)
  if (value === undefined) return refused('BAD_REQUEST', 'The snip file is not valid JSON.')
  const parsed = withoutClip(value) ? tinsnipsTextUploadSchema.safeParse(value) : tinsnipsUploadSchema.safeParse(value)
  if (parsed.success) return { ok: true, snip: parsed.data }
  return refused('BAD_REQUEST', parsed.error.issues
    .map(issue => issue.path.length ? `${issue.path.join('.')}: ${issue.message}` : issue.message).join('; '))
}

function lastCaptionEnd(bytes: Buffer): number | null {
  const text = bytes.toString('utf8')
  if (!/^\uFEFF?WEBVTT(?:\s|$)/.test(text)) return null
  const cues = captionsFromVtt(text)
  return cues.length ? Math.max(...cues.map(cue => cue.end_s)) : null
}

/** Decodes the whole clip once, so a cut-off file never reaches the page. */
async function checkClip(path: string, captionsEnd: number, lockFilePath: string): Promise<{ ok: true; voice: boolean } | Refusal> {
  const run = createMemoryLimitedFfmpegExecutor({ lockFilePath })
  const read = await run(['-hide_banner', '-nostats', '-stats_period', '30', '-progress', 'pipe:2', '-threads', '2', '-xerror', '-i', path, '-map', '0:v:0', '-map', '0:a?', '-f', 'null', '-'])
  if (read.busy || read.timedOut) return refused('BACKEND_UNAVAILABLE', 'The clip could not be checked just now. Send it again.')
  const video = /Stream #[^\n]*Video: (\w+)[^\n]*?\b(\d{2,5})x(\d{2,5})\b/.exec(read.stderr)
  const length = /Duration: (\d+):(\d+):([\d.]+)/.exec(read.stderr)
  if (read.exitCode !== 0 || !video || !length || !/Input #0, mov,mp4/.test(read.stderr)) {
    return refused('BAD_REQUEST', 'The clip is not a complete MP4 video.')
  }
  const [, codec, width, height] = video
  if (codec !== 'h264') return refused('BAD_REQUEST', `The clip uses ${codec}. Use H.264, which every phone plays.`)
  if (Math.abs(Number(width) / Number(height) / SNIP_SHAPE - 1) > 0.01) {
    return refused('BAD_REQUEST', `The clip is ${width}x${height}. Use a 4:5 picture, such as 1080x1350.`)
  }
  const seconds = Number(length[1]) * 3600 + Number(length[2]) * 60 + Number(length[3])
  if (seconds < SNIP_CLIP_SECONDS.min || seconds > SNIP_CLIP_SECONDS.max) {
    return refused('BAD_REQUEST', `The clip is ${seconds.toFixed(1)} seconds long. Use ${SNIP_CLIP_SECONDS.min} to ${SNIP_CLIP_SECONDS.max}.`)
  }
  // Some ffmpeg builds end a cut-off file without an error, so the decoded length decides.
  const end = [...read.stderr.matchAll(/out_time=(\d+):(\d+):([\d.]+)/g)].at(-1)
  if (!end || Number(end[1]) * 3600 + Number(end[2]) * 60 + Number(end[3]) < seconds - 0.5) {
    return refused('BAD_REQUEST', 'The clip is not a complete MP4 video.')
  }
  if (captionsEnd > seconds + 0.5) return refused('BAD_REQUEST', 'The captions run past the end of the clip.')
  return { ok: true, voice: /Stream #[^\n]*Audio:/.test(read.stderr) }
}

const hash = (...parts: Array<string | Buffer>) => {
  const digest = createHash('sha256')
  for (const part of parts) digest.update(createHash('sha256').update(part).digest())
  return digest.digest('hex')
}
const retryLater = (answer: Placed) => !answer.ok && (answer.retry || answer.code === 'BACKEND_UNAVAILABLE' || answer.code === 'INTERNAL')

/** Takes finished Snips without an agent: every check is in this file or in the shared placement. */
export class SnipUploads {
  private queue: Promise<unknown> = Promise.resolve()
  private picking = false
  private readonly looked = new Map<string, string | null | undefined>()

  constructor(
    private readonly store: TinsnipsStore,
    private readonly source: CardSource,
    private readonly root: string,
    private readonly place: (data: TinsnipsPlaceRequest, caller: string, snip: PlacedSnip) => Promise<Placed>,
  ) {}

  /** One at a time, so two uploads of the same card cannot mix their files. */
  accept(files: SnipFiles, caller: string, attached?: PlacedSnip['attached'], expectedCard?: string): Promise<Placed> {
    const run = this.queue.then(() => this.take(files, caller, attached, expectedCard))
    this.queue = run.catch(() => {})
    return run
  }

  private async take(files: SnipFiles, caller: string, attached?: PlacedSnip['attached'], expectedCard?: string): Promise<Placed> {
    const text = readText(files.snip)
    if (!text.ok) return text
    const { snip } = text
    if (expectedCard && snip.card !== expectedCard) return refused('BAD_REQUEST', `The snip file names ${snip.card}, but it is attached to ${expectedCard}.`)
    if ('place' in snip) {
      if (files.clip || files.captions) return refused('BAD_REQUEST', 'A review with a place has no clip. Send the snip file alone, or leave out place.')
      return this.takeText(snip, caller, attached)
    }
    if (!files.clip?.length || !files.captions?.length) return missing(files)
    const captionsEnd = lastCaptionEnd(files.captions)
    if (captionsEnd === null) return refused('BAD_REQUEST', 'The captions file has no WebVTT captions.')

    const id = hash(JSON.stringify(snip), files.clip, files.captions)
    const earlier = this.repeated(id, snip.card)
    if (earlier) return earlier

    const folder = join(this.root, 'prepared-clips')
    const video = `${snip.card}-${id.slice(0, 16)}.mp4`
    const captions = `${snip.card}-${id.slice(0, 16)}.vtt`
    let linked = false
    try {
      mkdirSync(folder, { recursive: true, mode: 0o700 })
      await writeFile(join(folder, video), files.clip, { mode: 0o600 })
      await writeFile(join(folder, captions), files.captions, { mode: 0o600 })
      const clip = await checkClip(join(folder, video), captionsEnd, join(this.root, 'tinsnips', 'upload-check.lock'))
      if (!clip.ok) return clip
      const answer = await this.place({
        card_key: snip.card, read_at: snip.read_at, place: 'individual', topic: null, line: null,
        asked_for: snip.asked, got: snip.got, looking_at: snip.where, doubt: snip.missing, more: snip.more,
        destination: snip.destination,
      }, caller, {
        attached,
        link: loggedAt => {
          writeFileAtomic(join(folder, `${snip.card}.json`), JSON.stringify({
            result_at: loggedAt, video, captions, voice_available: clip.voice, title: snip.title,
          }), 0o600)
          linked = true
        },
      })
      if (answer.ok) this.store.saveSnipUpload(id, snip.card, answer.data)
      return answer
    } catch (error) {
      log.warn('tinsnips', 'Snip upload failed', { card_key: snip.card, error: error instanceof Error ? error.message : String(error) })
      return refused('INTERNAL', 'The Snip could not be saved. Send it again.')
    } finally {
      if (!linked) await Promise.all([video, captions].map(name => rm(join(folder, name), { force: true }).catch(() => {})))
    }
  }

  private async takeText(snip: TinsnipsTextUpload, caller: string, attached?: PlacedSnip['attached']): Promise<Placed> {
    const id = hash(JSON.stringify(snip))
    const earlier = this.repeated(id, snip.card)
    if (earlier) return earlier
    const shared = { card_key: snip.card, read_at: snip.read_at, destination: snip.destination }
    const answer = await this.place(snip.place === 'bulk'
      ? { ...shared, place: 'bulk', topic: snip.topic, line: snip.line, asked_for: null, got: null, looking_at: null, doubt: null, more: null }
      : { ...shared, place: 'individual', topic: null, line: snip.title, asked_for: snip.asked, got: snip.got, looking_at: snip.where, doubt: snip.missing, more: snip.more },
    caller, { attached, keepWaiting: !snip.replace })
    if (answer.ok) this.store.saveSnipUpload(id, snip.card, answer.data)
    return answer
  }

  private repeated(id: string, card: string): Placed | null {
    const earlier = this.store.snipUpload(id)
    return earlier && { ok: true, data: { ...earlier, repeated: true, on_page: this.store.placement(card)?.logged_at === earlier.logged_at } }
  }

  /**
   * Places Snips that a named Jira account attached to a card in review, for makers outside the private network.
   * The text file goes last and completes the Snip. The answer is a note on the card.
   */
  async pickUp(): Promise<void> {
    if (this.picking) return
    this.picking = true
    try {
      const uploaders = new Set((await loadTinsnipsConfig(this.root)).snipUploaders)
      const jira = this.source.jiraTarget
      if (!uploaders.size || !jira) return
      const { targets } = await this.source.listReviewCards()
      const changed = targets.filter(card => !this.looked.has(card.key) || this.looked.get(card.key) !== card.lastEdited)
        .sort((a, b) => (b.lastEdited ?? '').localeCompare(a.lastEdited ?? ''))
      for (const card of changed.slice(0, PICKUP_CARDS_PER_RUN)) {
        try {
          if (await this.pickUpCard(jira, card, uploaders)) this.looked.set(card.key, card.lastEdited)
        } catch (error) {
          log.warn('tinsnips', 'Snip pickup will retry', { card_key: card.key, error: error instanceof Error ? error.message : String(error) })
        }
      }
    } catch (error) {
      log.warn('tinsnips', 'Snip pickup will retry', { error: error instanceof Error ? error.message : String(error) })
    } finally {
      this.picking = false
    }
  }

  /** False means that the card must be looked at again. */
  private async pickUpCard(jira: JiraWork, card: { id: string; key: string }, uploaders: Set<string>): Promise<boolean> {
    const named = (await jira.listAttachments(card.id)).filter(item => item.author_id && uploaders.has(item.author_id)
      && NAMES.some(name => isFile(item.filename, card.key, name)))
    const newest = (name: typeof NAMES[number], before = Infinity) => named
      .filter(item => isFile(item.filename, card.key, name) && createdMs(item) <= before)
      .sort((a, b) => createdMs(b) - createdMs(a) || Number(b.id) - Number(a.id))[0]
    const text = newest('snip')
    if (!text) return true
    const receipt = `jira:${text.id}`
    if (this.store.snipUpload(receipt)) return true
    const parts = { snip: text, clip: newest('clip', createdMs(text)), captions: newest('captions', createdMs(text)) }
    const answer = await this.readAttached(jira, card, parts, named)
    if (retryLater(answer)) return false
    const what = answer.ok && answer.data.place === 'bulk' ? 'bulk pick' : 'Snip'
    const note = answer.ok ? `This ${what} is on the TinSnips page.` : `This ${what} is not on the TinSnips page. ${answer.message}`
    // The operation ID stays the same, so a lost reply cannot leave two notes.
    const written = await jira.edit({ kind: 'jira_edit', card_id: card.id, operation_id: `snip-upload-${text.id}`, note }, 'tinsnips-upload')
    if (written.outcome !== 'saved') {
      log.warn('tinsnips', 'Snip answer is not confirmed on the card and will be checked again', { card_key: card.key, outcome: written.outcome })
      return false
    }
    this.store.saveSnipUpload(receipt, card.key, answer.ok ? answer.data : { refused: answer.message })
    return true
  }

  private async readAttached(jira: JiraWork, card: { id: string; key: string },
    parts: Record<typeof NAMES[number], JiraAttachmentSummary | undefined>, named: JiraAttachmentSummary[]): Promise<Placed> {
    const text = parts.snip!
    if (text.size > SNIP_TEXT_MAX_BYTES) return tooLarge('snip')
    const files: SnipFiles = { snip: (await jira.readAttachmentContent(card.id, text.id, SNIP_TEXT_MAX_BYTES)).content }
    // A clip from an earlier Snip can still be on the card, so only the text decides.
    if (!withoutClip(parseText(files.snip))) {
      const absent = NAMES.filter(name => !parts[name])
      if (absent.length) {
        return refused('BAD_REQUEST', `Attach ${absent.map(name => fileName(card.key, name)).join(' and ')} first and ${fileName(card.key, 'snip')} last.`)
      }
      for (const name of ['clip', 'captions'] as const) {
        const item = parts[name]!
        const limit = name === 'clip' ? SNIP_CLIP_MAX_BYTES : SNIP_TEXT_MAX_BYTES
        if (item.size > limit) return tooLarge(name)
        files[name] = (await jira.readAttachmentContent(card.id, item.id, limit)).content
      }
    }
    return this.accept(files, `Jira attachment (${text.author ?? 'unknown'})`.slice(0, 128), {
      ids: named.map(item => item.id),
      untilMs: Math.max(...named.map(createdMs)) + ATTACH_SLACK_MS,
    }, card.key)
  }
}

const EXTENSION = { clip: 'mp4', captions: 'vtt', snip: 'json' } as const
const fileName = (cardKey: string, name: keyof typeof EXTENSION) => `${cardKey}.${EXTENSION[name]}`
/** Jira adds an ID to a name that the card already has: `DEMO-1 (4f0c...).mp4`. */
const isFile = (filename: string, cardKey: string, name: keyof typeof EXTENSION) =>
  filename.replace(/ \([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\)(?=\.[^.]+$)/, '') === fileName(cardKey, name)
const createdMs = (item: JiraAttachmentSummary) => Date.parse(item.created_at ?? '') || 0
