/**
 * Private pilot: reads finished chapters for the daily reel. Use make to generate chapters separately.
 * It makes no request to any server and changes no card.
 *
 *   npx tsx src/server/tinsnips/chapters/pilot.ts [make --media <dir>] --out <dir> [--packets <dir>]
 *     [--moments <file.json>] [--verdicts <file.jsonl>]... [--cards <dir>] [--card <KEY>]... [--date YYYY-MM-DD]
 *
 * packets  <KEY>.json review packets; optional when --cards holds complete card copies
 * moments  card key -> attachment id -> [{ at_s, label, source }]
 * verdicts Inspector log lines; the newest line of a card counts
 * cards    <KEY>.json card copies; a card without a packet gets one from its copy
 * media    <KEY>/<attachment id>.<ext>, <KEY>/<attachment id>-<name> or <KEY>/<name>
 */
import { randomUUID } from 'node:crypto'
import { Corpus } from '../corpus'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { reviewPacketSchema, type ReviewPacket } from '../../../shared/reviewPacket'
import type { TinsnipsMediaDescriptor } from '../../../shared/tinsnipsApi'
import { writeFileAtomic } from '../../inspector/producer'
import { usableVerdict } from './plan'
import { readMoments } from './moments'
import { ChapterService, type ChapterServiceOptions } from './service'
import { packetFromCopy } from '../source'
import type { CardChapters, ChapterVerdict, FetchMedia } from './types'

const TYPES: Record<string, string> = {
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mkv: 'video/x-matroska',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', ogg: 'audio/ogg',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', bmp: 'image/bmp',
}
const ATTACHED = /^Attached\s+(.+?)\s+\((\d+)\s+bytes\)\s+via\s+Tin\s+Star\s+\([^)]*\)\s+\[Jira attachment (\d+)\]/m

const readJson = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'))

/** The attachment list of a card, taken from its packet and, for closed files, from the card copy. */
export function mediaFromPacket(packet: ReviewPacket, card?: { comments?: Array<{ body?: string }> }): TinsnipsMediaDescriptor[] {
  const named = new Map((card?.comments ?? []).flatMap(item => {
    const match = ATTACHED.exec(item.body ?? '')
    return match ? [[match[3]!, { filename: match[1]!, size: Number(match[2]) }] as const] : []
  }))
  return packet.evidence.filter(item => item.source.kind === 'jira_attachment').map(item => {
    const caption = /^(.*) \((\d+) bytes\)$/.exec(item.media[0]?.caption ?? '')
    const copy = named.get(item.source.id)
    const filename = caption?.[1] ?? copy?.filename ?? item.source.id
    return {
      media_id: item.source.id,
      card_key: packet.card_key,
      filename,
      mime_type: TYPES[filename.split('.').at(-1)!.toLowerCase()] ?? 'application/octet-stream',
      size_bytes: caption ? Number(caption[2]) : copy?.size ?? null,
      duration_s: null,
      access: item.access.status,
      access_reason: item.access.reason,
      current: true,
      media_url: `/api/tinsnips/media/${encodeURIComponent(packet.card_key)}/${encodeURIComponent(item.source.id)}`,
    }
  })
}

function localMedia(root: string, attachments: TinsnipsMediaDescriptor[]): FetchMedia {
  return async media => {
    const folder = join(root, media.card_key)
    const files = existsSync(folder) ? readdirSync(folder) : []
    const byId = files.filter(file => (file.startsWith(media.media_id + '.') || file.startsWith(media.media_id + '-'))
      && !attachments.some(other => other.media_id !== media.media_id && other.filename === file))
    const name = byId.length === 1 ? byId[0] : files.find(file => file === media.filename
      && !attachments.some(other => other.media_id !== media.media_id && other.filename === file))
    return name
      ? { ok: true, path: join(folder, name) }
      : { ok: false, kind: 'missing_media', reason: `${media.filename} was not downloaded for this pilot.` }
  }
}

export interface PilotInput {
  packets?: string
  media?: string
  command?: 'make' | 'reel'
  out: string
  moments?: string
  verdicts?: string[]
  cards?: string
  only?: string[]
  date?: string
  service?: Omit<ChapterServiceOptions, 'dir'>
}

export async function runPilot(input: PilotInput, log: (line: string) => void = () => {}) {
  const verdicts = new Map<string, ChapterVerdict>()
  for (const path of input.verdicts ?? []) {
    for (const line of readFileSync(path, 'utf8').split('\n').filter(item => item.trim())) {
      const entry = JSON.parse(line) as ChapterVerdict & { card_key: string }
      verdicts.set(entry.card_key, entry)
    }
  }
  const moments = input.command === 'make' && input.moments ? readMoments(input.moments) : {}
  const problems: Array<{ card_key: string; reason: string }> = []
  const cards: Array<{ packet: ReviewPacket; media: TinsnipsMediaDescriptor[] }> = []
  const list = (dir?: string) => dir ? readdirSync(dir).filter(name => name.endsWith('.json')) : []
  const files = new Set([...list(input.packets), ...list(input.cards)])
  for (const key of new Set(input.only)) {
    if (!files.has(key + '.json')) problems.push({ card_key: key, reason: 'No card or packet was found.' })
  }
  for (const file of [...files].sort()) {
    const card_key = file.slice(0, -5)
    if (input.only?.length && !input.only.includes(card_key)) continue
    try {
      const path = input.packets && join(input.packets, file)
      const copyPath = input.cards && join(input.cards, file)
      const copy = copyPath && existsSync(copyPath) ? readJson(copyPath) as Record<string, unknown> : undefined
      const packet = path && existsSync(path) ? reviewPacketSchema.parse(readJson(path)) : packetFromCopy(copy!)
      if (packet.card_key !== card_key) throw new Error('The saved card key differs from the requested card.')
      cards.push({ packet, media: mediaFromPacket(packet, copy as { comments?: Array<{ body?: string }> } | undefined) })
    } catch (error) {
      problems.push({ card_key, reason: `The card could not be read. ${error instanceof Error ? error.message.slice(0, 300) : ''}` })
    }
  }

  const service = new ChapterService({ ...input.service, dir: resolve(input.out) })
  const results: Array<CardChapters & { files: Array<{ chapter_id: string; file: string; bytes: number }> }> = []
  for (const item of problems) log(`${item.card_key}  skipped  ${item.reason}`)
  if (input.command !== 'make') {
    const reel = service.buildReel(cards.map(({ packet, media }) => {
      const saved = verdicts.get(packet.card_key)
      return { card_key: packet.card_key, packet_version: packet.packet_version, media,
        result_at: saved ? usableVerdict(packet, saved)?.logged_at ?? 'stale' : null }
    }), input.date, problems.map(item => item.card_key))
    log(`Reel: ${reel.chapters.length} clips, ${reel.total_duration_s} s, ${reel.gaps.length} without a clip.`)
    return { results, problems, reel }
  }
  if (!input.media) throw new Error('Making clips requires a media folder.')
  const corpus = new Corpus(resolve(input.out))
  for (const { packet, media } of cards) {
    const verdict = verdicts.get(packet.card_key) ?? null
    const made = await service.make({ packet, verdict, media, moments: moments[packet.card_key] }, localMedia(input.media, media))
    const files = made.chapters.flatMap(chapter => {
      const file = chapter.current && chapter.media_url && chapter.media_id ? service.clipPath(packet.card_key, chapter.media_id) : null
      return file ? [{ chapter_id: chapter.chapter_id, file, bytes: statSync(file).size }] : []
    })
    corpus.enqueue({ schema: 1, id: randomUUID(), card: packet.card_key, kind: 'event', stage: 'render',
      at: new Date().toISOString(), outcome: files.length ? 'success' : 'no clip',
      omissions: ['storyboard', 'transcript', 'source proof'],
      payload: { partial: true, deterministic: true, revision: packet.packet_version, context: { packet }, final: made } },
    Object.fromEntries(files.map(({ chapter_id, file }) => ['clip-' + chapter_id, file])))
    results.push({ ...made, files })
    if (!made.chapters.length) log(`${packet.card_key}  no clip  ${made.notes.join(' ')}`)
    for (const chapter of made.chapters) {
      log(`${packet.card_key}  ${chapter.media_url ? `clip ${chapter.duration_s.toFixed(1)} s` : chapter.fallback_reason}  ${chapter.title}  ${chapter.fallback_text ?? ''}`.trimEnd())
    }
  }
  await corpus.sweep()
  writeFileAtomic(join(resolve(input.out), 'report.json'), JSON.stringify({ cards: results, problems }, null, 2))
  return { results, problems, reel: null }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const command = process.argv[2] === 'make' ? 'make' : 'reel'
  const { values } = parseArgs({
    args: process.argv.slice(command === 'make' ? 3 : 2),
    options: {
      packets: { type: 'string' }, media: { type: 'string' }, out: { type: 'string' }, cards: { type: 'string' },
      moments: { type: 'string' }, verdicts: { type: 'string', multiple: true }, card: { type: 'string', multiple: true }, date: { type: 'string' },
    },
  })
  if (!(values.packets || values.cards) || (command === 'make' && !values.media) || !values.out) {
    console.error('Usage: pilot.ts [make --media <dir>] --out <dir> [--packets <dir>] [--moments <file>] [--verdicts <file>]... [--cards <dir>] [--card <KEY>]... [--date YYYY-MM-DD]')
    process.exit(2)
  }
  await runPilot({ command, packets: values.packets, media: values.media, out: values.out, cards: values.cards, moments: values.moments, verdicts: values.verdicts, only: values.card, date: values.date }, line => console.log(line))
}
