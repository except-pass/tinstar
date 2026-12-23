/**
 * Private pilot: makes chapters and the daily reel from folders on disk.
 * It makes no request to any server and changes no card.
 *
 *   npx tsx src/server/tinsnips/chapters/pilot.ts --packets <dir> --media <dir> --out <dir>
 *     [--moments <file.json>] [--verdicts <file.jsonl>]... [--cards <dir>] [--card <KEY>]... [--date YYYY-MM-DD]
 *
 * packets  <KEY>.json review packets
 * moments  card key -> attachment id -> [{ at_s, label, source }]
 * verdicts Inspector log lines; the newest line of a card counts
 * cards    <KEY>.json card copies; they name attachments the packet could not open
 * media    <KEY>/<attachment id>.<ext>, <KEY>/<attachment id>-<name> or <KEY>/<name>
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { z } from 'zod'
import { reviewPacketSchema, type ReviewPacket } from '../../../shared/reviewPacket'
import type { TinsnipsMediaDescriptor } from '../../../shared/tinsnipsApi'
import { writeFileAtomic } from '../../inspector/producer'
import { ChapterService, type ChapterServiceOptions } from './service'
import type { CardChapters, CardMoments, ChapterVerdict, FetchMedia } from './types'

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

function localMedia(root: string): FetchMedia {
  return async media => {
    const folder = join(root, media.card_key)
    const name = existsSync(folder)
      ? readdirSync(folder).find(file => file === media.filename || file.startsWith(`${media.media_id}.`) || file.startsWith(`${media.media_id}-`))
      : undefined
    return name
      ? { ok: true, path: join(folder, name) }
      : { ok: false, kind: 'missing_media', reason: `${media.filename} was not downloaded for this pilot.` }
  }
}

const momentsFileSchema = z.record(z.string(), z.record(z.string(), z.array(z.object({
  at_s: z.number().nonnegative(), label: z.string().trim().min(1), source: z.string().trim().min(1),
}))))

/** Reads the private moments file. */
export function readMoments(path: string): Record<string, CardMoments> {
  return momentsFileSchema.parse(readJson(path))
}

export interface PilotInput {
  packets: string
  media: string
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
  const moments = input.moments ? readMoments(input.moments) : {}
  const problems: Array<{ card_key: string; reason: string }> = []
  const cards: Array<{ packet: ReviewPacket; media: TinsnipsMediaDescriptor[] }> = []
  for (const file of readdirSync(input.packets).filter(name => name.endsWith('.json')).sort()) {
    const card_key = file.slice(0, -5)
    if (input.only?.length && !input.only.includes(card_key)) continue
    try {
      const packet = reviewPacketSchema.parse(readJson(join(input.packets, file)))
      const copy = input.cards ? join(input.cards, file) : null
      cards.push({ packet, media: mediaFromPacket(packet, copy && existsSync(copy) ? readJson(copy) as { comments?: Array<{ body?: string }> } : undefined) })
    } catch (error) {
      problems.push({ card_key, reason: `The packet could not be read. ${error instanceof Error ? error.message.slice(0, 300) : ''}` })
    }
  }
  if (input.cards) {
    for (const file of readdirSync(input.cards).filter(name => name.endsWith('.json')).sort()) {
      const card_key = file.slice(0, -5)
      if ((!input.only?.length || input.only.includes(card_key)) && !existsSync(join(input.packets, file))) {
        problems.push({ card_key, reason: 'There is a card copy but no review packet.' })
      }
    }
  }

  const service = new ChapterService({ ...input.service, dir: resolve(input.out) })
  const fetchMedia = localMedia(input.media)
  const results: Array<CardChapters & { files: Array<{ chapter_id: string; file: string; bytes: number }> }> = []
  for (const { packet, media } of cards) {
    const related = new Set(packet.related_cards.map(item => item.key))
    const made = await service.make({
      packet,
      verdict: verdicts.get(packet.card_key) ?? null,
      media,
      moments: moments[packet.card_key],
      related_media: cards.filter(item => related.has(item.packet.card_key)).flatMap(item => item.media),
    }, fetchMedia)
    const files = made.chapters.flatMap(chapter => {
      const file = chapter.media_id ? service.clipPath(packet.card_key, chapter.media_id) : null
      return file ? [{ chapter_id: chapter.chapter_id, file, bytes: statSync(file).size }] : []
    })
    results.push({ ...made, files })
    if (!made.chapters.length) log(`${packet.card_key}  no clip  ${made.notes.join(' ')}`)
    for (const chapter of made.chapters) {
      log(`${packet.card_key}  ${chapter.media_url ? `clip ${chapter.duration_s.toFixed(1)} s` : chapter.fallback_reason}  ${chapter.title}  ${chapter.fallback_text ?? ''}`.trimEnd())
    }
  }
  const reel = service.buildReel(cards.map(({ packet, media }) => ({ card_key: packet.card_key, packet_version: packet.packet_version, media })), input.date)
  writeFileAtomic(join(resolve(input.out), 'report.json'), JSON.stringify({ cards: results, problems, reel_id: reel.reel_id }, null, 2))
  for (const item of problems) log(`${item.card_key}  skipped  ${item.reason}`)
  log(`Reel: ${reel.chapters.length} clips, ${reel.total_duration_s} s, ${reel.gaps.length} without a clip.`)
  return { results, problems, reel }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { values } = parseArgs({
    options: {
      packets: { type: 'string' }, media: { type: 'string' }, out: { type: 'string' }, cards: { type: 'string' },
      moments: { type: 'string' }, verdicts: { type: 'string', multiple: true }, card: { type: 'string', multiple: true }, date: { type: 'string' },
    },
  })
  if (!values.packets || !values.media || !values.out) {
    console.error('Usage: pilot.ts --packets <dir> --media <dir> --out <dir> [--moments <file>] [--verdicts <file>]... [--cards <dir>] [--card <KEY>]... [--date YYYY-MM-DD]')
    process.exit(2)
  }
  await runPilot({ packets: values.packets, media: values.media, out: values.out, cards: values.cards, moments: values.moments, verdicts: values.verdicts, only: values.card, date: values.date }, line => console.log(line))
}
