import type { TinsnipsHold } from '../../shared/tinsnipsApi'
import type { CardSource, CardListResult } from './source'
import { cardHold, reusable, type QueueCopy } from './queue'

type Target = CardListResult['targets'][number]

const AT_ONCE = 3
const RETRY_MS = 30_000
const MAX_AGE_MS = 5 * 60_000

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
}

/**
 * Reads the finished cards that only topics.json puts on the page. It lives beside the lists: a new list
 * changes which cards are wanted, but never stops or repeats a read. Memory only.
 */
export class TopicReader {
  private cards = new Map<string, Card>()
  /** Keys with a read under way. A key stays here until its read ends, even when the card is no longer wanted. */
  private readonly reading = new Set<string>()
  private source?: CardSource
  /** Grows whenever a copy arrives or is lost, so that a list knows when it is behind. */
  version = 0

  /** Names the cards that are in review now. Without targets it only looks again at the ones it has. */
  ensure(source: CardSource, targets = this.targets()) {
    this.source = source
    const now = Date.now()
    // Copies grow old only between readings. A slow reading would otherwise never end.
    const idle = !this.progress()
    const cards = new Map<string, Card>()
    for (const target of targets) {
      const known = this.cards.get(target.key)
      const card = known?.target.id === target.id ? known : { target, due: true, readAt: 0, lasting: false }
      card.target = target
      if (card.copy) {
        if (target.lastEdited && card.asked !== target.lastEdited) card.due = true
        else if (idle && (!target.lastEdited || !card.lasting) && now - card.readAt >= MAX_AGE_MS) card.due = true
      } else if (card.failedAt !== undefined && !this.reading.has(target.key) && now - card.failedAt >= RETRY_MS) card.due = true
      cards.set(target.key, card)
    }
    this.cards = cards
    this.pump()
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
    for (const [key, card] of this.cards) if (card.due || this.reading.has(key)) open += 1
    return open ? { done: this.cards.size - open, total: this.cards.size } : undefined
  }

  unread() {
    return [...this.cards.values()].filter(card => card.failedAt !== undefined)
      .map(({ target }) => ({ card_key: target.key, title: target.title }))
  }

  /** Forgets these cards, also a read under way for them. The next list says whether they are still wanted. */
  invalidate(keys: string[]) {
    for (const key of keys) if (this.cards.delete(key)) this.version += 1
  }

  private pump() {
    for (const [key, card] of this.cards) {
      if (this.reading.size >= AT_ONCE) return
      if (card.due && !this.reading.has(key)) void this.read(key, card)
    }
  }

  private async read(key: string, card: Card) {
    const { source } = this
    const { target } = card
    this.reading.add(key)
    card.due = false
    card.asked = target.lastEdited
    let copy: QueueCopy | undefined
    let lasting = false
    try {
      const packet = await source!.readPacket(target)
      const hold: TinsnipsHold | null = cardHold(packet, await source!.readHold?.(target))
      if (packet.read_failed !== true && hold?.kind !== 'unreadable') {
        const facts = await source!.readFacts?.(target).catch(() => null) ?? null
        copy = { lastEdited: target.lastEdited ?? '', packet, facts, hold }
        lasting = reusable(packet, hold, facts, Boolean(source!.readFacts))
      }
    } catch { /* The card is named as unread. */ }
    this.reading.delete(key)
    // Not the same entry: the card was decided or left the list while it was read.
    if (this.cards.get(key) === card) {
      if (copy || card.copy) this.version += 1
      card.copy = copy
      card.lasting = lasting
      card.readAt = Date.now()
      card.failedAt = copy ? undefined : card.readAt
    }
    this.pump()
  }
}
