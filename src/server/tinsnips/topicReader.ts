import { isDeepStrictEqual } from 'node:util'
import type { TinsnipsHold } from '../../shared/tinsnipsApi'
import type { CardSource, CardListResult } from './source'
import { textVersion } from './savedInput'
import { hasAllComments, sameComments, type TopicEntry } from './topics'
import { cardHold, reusable, type QueueCopy } from './queue'

type Target = CardListResult['targets'][number]

const AT_ONCE = 3
const RETRY_MS = 30_000
const MAX_AGE_MS = 5 * 60_000
/** How often a card that failed or does not match its topic is read again every 30 seconds. Then every five minutes. */
const QUIET_TRIES = 10

interface Card {
  target: Target
  /** Must be read, and no read for it has started yet. */
  due: boolean
  /** The edit time that the last read was started for. */
  asked?: string | null
  /** An outdated copy stays until the new one is there. The acceptance reads the card again itself. */
  copy?: QueueCopy
  readAt: number
  /** False when something outside the card can change the copy, for example a blocker. */
  lasting: boolean
  failedAt?: number
  /** What the topic file says about the card. */
  entry?: TopicEntry
  /** The next read, or the one under way, only looks whether the card is well by now. The page does not show it. */
  quiet: boolean
  tries: number
  /** The version of the reader in which the copy last changed. */
  changed: number
}

/** The board can give the new edit time while the card itself still comes with its old comments. */
const differs = ({ copy, entry }: Card) => Boolean(copy && entry
  && (textVersion(copy.packet) !== entry.text_version || !sameComments(copy.packet.comment_marks, entry.comment_marks)))

const failed = (card: Card) => card.failedAt !== undefined
const wait = (card: Card) => card.tries < QUIET_TRIES ? RETRY_MS : MAX_AGE_MS

/**
 * Reads the finished cards that only topics.json puts on the page. It lives beside the lists: a new list
 * changes which cards are wanted, but never stops or repeats a read. Memory only.
 */
export class TopicReader {
  private cards = new Map<string, Card>()
  /** Keys with a read under way. A key stays here until its read ends, even when the card is no longer wanted. */
  private readonly reading = new Set<string>()
  /** The keys of the quiet reads under way. They have their own place, so they never delay another card. */
  private readonly quiet = new Set<string>()
  private timer?: ReturnType<typeof setTimeout>
  private topics: Record<string, TopicEntry> = {}
  private source?: CardSource
  /** Grows whenever a copy arrives or is lost, so that a list knows when it is behind. */
  version = 0

  /** Names the cards that are in review now. Without targets it only looks again at the ones it has. */
  ensure(source: CardSource, targets = this.targets(), topics = this.topics) {
    this.source = source
    this.topics = topics
    const now = Date.now()
    // Copies grow old only between readings. A slow reading would otherwise never end.
    const idle = !this.progress()
    const cards = new Map<string, Card>()
    for (const target of targets) {
      const known = this.cards.get(target.key)
      const card = known?.target.id === target.id ? known : { target, due: true, readAt: 0, lasting: false, quiet: false, tries: 0, changed: 0 }
      card.target = target
      const entry = topics[target.key]
      if (!isDeepStrictEqual(card.entry, entry)) card.tries = 0
      card.entry = entry
      if (card.copy) {
        if (target.lastEdited && card.asked !== target.lastEdited) Object.assign(card, { due: true, quiet: false, tries: 0 })
        else if (!differs(card) && idle && (!target.lastEdited || !card.lasting) && now - card.readAt >= MAX_AGE_MS) card.due = true
      }
      cards.set(target.key, card)
    }
    this.cards = cards
    this.retry()
  }

  targets(): Target[] {
    return [...this.cards.values()].map(card => card.target)
  }

  copy(target: Target): QueueCopy | undefined {
    const card = this.cards.get(target.key)
    return card?.target.id === target.id ? card.copy : undefined
  }

  /** Undefined when nothing is left to read. */
  progress(): { done: number; total: number } | undefined {
    let open = 0
    for (const [key, card] of this.cards) if (!card.quiet && (card.due || this.reading.has(key))) open += 1
    return open ? { done: this.cards.size - open, total: this.cards.size } : undefined
  }

  /** The topics with cards that are still to be read, or that came after the list of version `since` was built. */
  topicsReading(since: number) {
    const topics = new Map<string, { left: number; total: number }>()
    for (const [key, card] of this.cards) {
      if (!card.entry || failed(card)) continue
      const topic = topics.get(card.entry.topic) ?? { left: 0, total: 0 }
      topics.set(card.entry.topic, topic)
      topic.total += 1
      if (card.changed > since || (!card.quiet && (card.due || this.reading.has(key)))) topic.left += 1
    }
    for (const [name, { left }] of topics) if (!left) topics.delete(name)
    return topics
  }

  unread() {
    return [...this.cards.values()].filter(failed)
      .map(({ target }) => ({ card_key: target.key, title: target.title }))
  }

  /** Forgets these cards, also a read under way for them. The next list says whether they are still wanted. */
  invalidate(keys: string[]) {
    for (const key of keys) if (this.cards.delete(key)) this.version += 1
  }

  private pump() {
    const start = (quiet: boolean, free: () => boolean) => {
      for (const [key, card] of this.cards)
        if (card.due && card.quiet === quiet && !this.reading.has(key) && free()) void this.read(key, card)
    }
    start(false, () => this.reading.size - this.quiet.size < AT_ONCE)
    start(true, () => !this.quiet.size || this.reading.size < AT_ONCE)
  }

  /** Reads the cards again that failed or do not match their topic, and comes back by itself for the next one. */
  private retry() {
    const now = Date.now()
    let next = Infinity
    for (const [key, card] of this.cards) {
      if (card.due || this.reading.has(key) || !(failed(card) || differs(card))) continue
      const left = card.readAt + wait(card) - now
      if (left <= 0) Object.assign(card, { due: true, quiet: true })
      // After its tries a card that only does not match waits for the next request.
      else if (failed(card) || card.tries < QUIET_TRIES) next = Math.min(next, left)
    }
    clearTimeout(this.timer)
    if (next < Infinity) {
      this.timer = setTimeout(() => this.retry(), next)
      this.timer.unref?.()
    }
    this.pump()
  }

  private async read(key: string, card: Card) {
    const { source } = this
    const { target, quiet } = card
    this.reading.add(key)
    if (quiet) {
      this.quiet.add(key)
      card.tries += 1
    }
    card.due = false
    card.asked = target.lastEdited
    let copy: QueueCopy | undefined
    let lasting = false
    try {
      const packet = await source!.readPacket(target)
      const hold: TinsnipsHold | null = cardHold(packet, await source!.readHold?.(target))
      if (packet.read_failed !== true && hasAllComments(packet) && hold?.kind !== 'unreadable') {
        const facts = await source!.readFacts?.(target).catch(() => null) ?? null
        copy = { lastEdited: target.lastEdited ?? '', packet, facts, hold }
        lasting = reusable(packet, hold, facts, Boolean(source!.readFacts))
      }
    } catch { /* The card is named as unread. */ }
    this.reading.delete(key)
    this.quiet.delete(key)
    // Not the same entry: the card was decided or left the list while it was read.
    if (this.cards.get(key) === card) {
      card.readAt = Date.now()
      // A quiet look that fails keeps the copy, and one that finds no match changes nothing on the page.
      if (copy || !quiet) {
        const before = card.copy
        card.copy = copy
        card.lasting = lasting
        card.failedAt = copy ? undefined : card.readAt
        if (quiet ? !differs(card) : copy || before) card.changed = ++this.version
      }
      if (!card.due) card.quiet = false
    }
    this.retry()
  }
}
