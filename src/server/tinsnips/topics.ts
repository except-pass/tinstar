import { isDeepStrictEqual } from 'node:util'
import { type CommentMark, type ReviewPacket } from '../../shared/reviewPacket'

export interface TopicEntry {
  topic: string
  line: string
  destination: 'Done' | 'Waiting for Prod Release'
  text_version: string
  comment_marks: CommentMark[]
}

export const sameComments = (current: unknown, displayed: unknown) => isDeepStrictEqual(current ?? [], displayed ?? [])

/** False when only a part of the comments came. A newer one could be missing then. */
export const hasAllComments = (packet: ReviewPacket) =>
  (packet.coverage_notes as { comments_complete?: boolean } | undefined)?.comments_complete !== false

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
