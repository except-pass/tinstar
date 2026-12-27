import type { ProtoIconId } from './icons'
import type { QueueAnswer, QueueCard, TopicCard, TopicGroup } from './types'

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

/** Picks the card's consistent plain title across Bulk, Individual, Preparing, and Detail. */
export function cardDisplayTitle(card: { line?: string | null; preparedTitle?: string | null; title: string }): string {
  return card.line?.trim() || card.preparedTitle?.trim() || card.title
}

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

  return [...taken, ...active, ...skipped]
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
  if (answer.takenOut?.some(card => card.id === id)) return answer.takenOut
  const bulkIds = new Set(bulkGroups(answer).flatMap(group => group.cards.map(card => card.id)))
  const row = answer.cards.find(card => card.id === id && (!bulkIds.has(card.id) || card.snipState === 'ready' || card.snipState === 'fallback'))
  if (!row) return []
  if (row.group === 'skipped') return [row]
  if (row.group === 'gathering') return [row]
  const singles = answer.cards.filter(card => !bulkIds.has(card.id) && card.snipState !== 'preparing')
  if (row.group === 'needs_input') return needsInput(singles)
  return row.batchEligible ? recommended(singles) : [row]
}

export function refreshFlow(items: QueueCard[], current: QueueCard, answer: QueueAnswer, complete: boolean) {
  const pos = items.findIndex(item => item.id === current.id)
  const singles = answer.cards.filter(card => !card.topic && card.snipState !== 'preparing')
  const eligible = [...(answer.takenOut ?? []), ...needsInput(singles), ...recommended(singles),
    ...singles.filter(card => card.snipState === 'ready' || card.snipState === 'fallback')]
  return items.flatMap((item, index) => {
    if (index < pos) return item
    if (index === pos) return answer.takenOut?.find(card => card.id === item.id) ?? answer.cards.find(card => card.id === item.id) ?? item
    return eligible.find(card => card.id === item.id) ?? (complete ? [] : item)
  })
}
