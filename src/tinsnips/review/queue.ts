import type { ProtoIconId } from './icons'
import type { QueueAnswer, QueueCard, TopicCard, TopicGroup } from './types'

export function readingTopics(answer: QueueAnswer) {
  return Boolean(answer.topicsReading && answer.topicsReading.done < answer.topicsReading.total)
    || answer.topics.some(group => group.reading && group.reading.left > 0)
}

export function emptyQueue(answer: QueueAnswer) {
  return !answer.cards.length && !answer.takenOut?.length && !answer.pendingRemakes?.length
    && !answer.topics.some(group => group.cards.length)
}

export function initialQueueTab(answer: QueueAnswer) {
  if (bulkGroups(answer).length) return 'bulk'
  if (individualCards(answer).length) return 'single'
  if (readingTopics(answer)) return null
  return preparingCards(answer).length || answer.pendingRemakes?.length ? 'prep' : null
}

export function needsInput(cards: QueueCard[]): QueueCard[] {
  return cards.filter((card) => card.group === 'needs_input')
}

export function recommended(cards: QueueCard[]): QueueCard[] {
  return cards.filter((card) => card.group === 'recommended' && card.batchEligible)
}

const DEFAULT_TOPIC_VISUALS: ReadonlyArray<{ icon: ProtoIconId; color: string }> = [
  { icon: 'cloud', color: '#87c4ff' },
  { icon: 'bolt', color: '#ffd180' },
  { icon: 'phone', color: '#bba5ff' },
]

function topicVisualHash(name: string): number {
  let hash = 0
  for (let i = 0; i < name.length; i += 1) {
    hash = (hash * 31 + name.charCodeAt(i)) >>> 0
  }
  return hash
}

export { cardDisplayTitle } from '../../shared/snipText'

/** Maps words in a topic name to prototype icons and colours, with a deterministic prototype default. */
export function topicVisual(name: string): { icon: ProtoIconId; color: string } {
  if (/\b(firmware|guardian|inverter|gateway|power|energy|battery|grid|charger|hardware|relay|device)\b/i.test(name)) {
    return { icon: 'bolt', color: '#ffd180' }
  }
  if (/\b(installer|app|mobile|phone|android|ios|setup|screen|tablet)\b/i.test(name)) {
    return { icon: 'phone', color: '#bba5ff' }
  }
  if (/\b(fleet|portal|cloud|web|api|export|report|site|checkout|sync|server|dashboard)\b/i.test(name)) {
    return { icon: 'cloud', color: '#87c4ff' }
  }
  return DEFAULT_TOPIC_VISUALS[topicVisualHash(name.trim().toLowerCase()) % DEFAULT_TOPIC_VISUALS.length]!
}

/** Bulk = authoritative topic groups returned by the server. */
export function bulkGroups(answer: QueueAnswer): TopicGroup[] {
  const groups: TopicGroup[] = []
  for (const group of answer.topics ?? []) {
    const cards: TopicCard[] = group.cards
      .filter(card => !answer.cards.some(row => row.id === card.id && row.snipState))
      .sort((a, b) => a.id.localeCompare(b.id, 'en', { numeric: true }))
      .map(card => ({ ...card, purpose: card.purpose ?? 'topic' }))
    if (!cards.length) continue
    groups.push({ name: group.name, cards, ...(group.reading ? { reading: group.reading } : {}) })
  }
  return groups
}

/** Individual = taken-out cards, finished Snips, non-bulk single cards, then skipped cards at the end. */
export function individualCards(answer: QueueAnswer): QueueCard[] {
  const bulkIds = new Set(bulkGroups(answer).flatMap(group => group.cards.map(card => card.id)))
  const taken = answer.takenOut ?? []
  const takenIds = new Set(taken.map(card => card.id))
  const nonSkippedTaken: QueueCard[] = []
  const skippedTaken: QueueCard[] = []
  for (const card of taken) {
    if (card.group === 'skipped') skippedTaken.push(card)
    else nonSkippedTaken.push(card)
  }
  const active: QueueCard[] = []
  const skipped: QueueCard[] = []

  for (const card of answer.cards) {
    if (takenIds.has(card.id) || bulkIds.has(card.id)) continue
    if (card.snipState === 'preparing') continue
    if (card.group === 'skipped') {
      skipped.push(card)
      continue
    }
    if (card.group === 'gathering' && card.snipState !== 'ready' && card.snipState !== 'fallback') continue
    active.push(card)
  }

  return [...nonSkippedTaken, ...active, ...skippedTaken, ...skipped]
}

export function preparingCards(answer: QueueAnswer): QueueCard[] {
  const seen = new Set<string>()
  const list: QueueCard[] = []
  for (const card of answer.cards) {
    if (card.snipState === 'preparing' && !seen.has(card.id)) {
      seen.add(card.id)
      list.push(card)
    }
  }
  return list
}

export function reviewFlow(answer: QueueAnswer, id: string): QueueCard[] {
  const displayed = individualCards(answer)
  const row = displayed.find(card => card.id === id)
  if (!row) return []
  const active = displayed.filter(card => card.group !== 'skipped')
  if (row.group === 'skipped') return [{ ...row, group: 'needs_input' }, ...active]
  return active
}

export function refreshFlow(items: QueueCard[], current: QueueCard, answer: QueueAnswer, complete: boolean) {
  const pos = items.findIndex(item => item.id === current.id)
  const active = individualCards(answer).filter(card => card.group !== 'skipped')
  const byId = new Map(active.map(card => [card.id, card]))
  const currentRow = byId.get(current.id)
    ?? answer.takenOut?.find(card => card.id === current.id)
    ?? answer.cards.find(card => card.id === current.id)
  const known = new Set(items.map(item => item.id))
  return items.flatMap((item, index) => {
    if (index < pos) return item
    if (index === pos) return currentRow ?? item
    return byId.get(item.id) ?? (complete ? [] : item)
  }).concat(active.filter(card => !known.has(card.id)))
}
