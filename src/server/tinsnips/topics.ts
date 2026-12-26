import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { commentMarkSchema, type CommentMark, type ReviewPacket } from '../../shared/reviewPacket'
import { getConfigRoot } from '../configRoot'
import { textVersion } from './savedInput'

const topicEntrySchema = z.object({
  topic: z.string().trim().min(1).max(256),
  line: z.string().trim().min(1).max(12000),
  destination: z.enum(['Done', 'Waiting for Prod Release']),
  text_version: z.string().trim().min(1).max(12000),
  comment_marks: z.array(commentMarkSchema),
}).strict()
export type TopicEntry = z.infer<typeof topicEntrySchema>

export const sameComments = (current: unknown, displayed: unknown) => isDeepStrictEqual(current ?? [], displayed ?? [])

/** The entries of topics.json. Read on each request. A broken entry is left out. A missing file means none. */
export function readTopics(root = getConfigRoot()): Record<string, TopicEntry> {
  const topics: Record<string, TopicEntry> = {}
  try {
    for (const [key, entry] of Object.entries(z.record(z.unknown()).parse(JSON.parse(readFileSync(join(root, 'topics.json'), 'utf8'))))) {
      const named = topicEntrySchema.safeParse(entry)
      if (named.success) topics[key] = named.data
    }
  } catch { /* Nothing is listed by topic. */ }
  return topics
}

export function topicsForScope(kind: 'live' | 'isolated', root: string, sample?: Record<string, TopicEntry>) {
  // The isolated page has its own samples. It never reads the file of the live page.
  return kind === 'isolated' ? sample ?? {} : readTopics(root)
}

/** False when only a part of the comments came. A newer one could be missing then. */
export const hasAllComments = (packet: ReviewPacket) =>
  (packet.coverage_notes as { comments_complete?: boolean } | undefined)?.comments_complete !== false

export function belongsToTopic(input: {
  packet: ReviewPacket | null
  readStatus: string
  hold: unknown
  skipped: boolean
  ownerQuestion: string | null
  released: boolean
  snipRequested?: boolean
  entry: TopicEntry | undefined
}) {
  const { packet, entry } = input
  if (!entry || input.released || input.snipRequested || !packet || packet.read_failed || !hasAllComments(packet) || input.readStatus !== 'found') return false
  if (!packet.packet_version || !packet.review_cycle_id || !packet.build?.revision) return false
  if (input.hold || input.skipped || input.ownerQuestion || packet.owner_choice !== null) return false
  return textVersion(packet) === entry.text_version && sameComments(packet.comment_marks, entry.comment_marks)
}

export function groupTopics<T extends { card_key: string }>(
  file: Record<string, TopicEntry>,
  cards: Map<string, T>,
) {
  const groups: Array<{ name: string; cards: T[] }> = []
  const index = new Map<string, number>()
  for (const [card_key, entry] of Object.entries(file)) {
    const card = cards.get(card_key)
    if (!card) continue
    const at = index.get(entry.topic)
    if (at === undefined) {
      index.set(entry.topic, groups.length)
      groups.push({ name: entry.topic, cards: [card] })
    } else groups[at]!.cards.push(card)
  }
  return groups
}

export function sameTopicEntry(current: TopicEntry | undefined, frozen: { topic?: string | null; line?: string | null; destination?: string | null; text_version?: string | null; comment_marks?: CommentMark[] | null }) {
  return Boolean(current && frozen.topic === current.topic && frozen.line === current.line && frozen.destination === current.destination
    && frozen.text_version === current.text_version && sameComments(current.comment_marks, frozen.comment_marks))
}
