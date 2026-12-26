import type { ProtoIconId } from './icons'
import type { QueueAnswer, QueueCard, TopicCard, TopicGroup } from './types'

export function needsInput(cards: QueueCard[]): QueueCard[] {
  return cards.filter((card) => card.group === 'needs_input')
}

export function recommended(cards: QueueCard[]): QueueCard[] {
  return cards.filter((card) => card.group === 'recommended' && card.batchEligible)
}

/** Maps words in a topic name to prototype icons and colours, with one neutral default. */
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
  return { icon: 'shield', color: '#abb4c2' }
}

/** Bulk = server topics AND ready, eligible recommended cards that carry a topic. */
export function bulkGroups(answer: QueueAnswer): TopicGroup[] {
  const seen = new Set<string>()
  const groups: TopicGroup[] = []
  const byName = new Map<string, TopicGroup>()

  for (const group of answer.topics ?? []) {
    const cards: TopicCard[] = group.cards.map(card => {
      seen.add(card.id)
      return { ...card, purpose: card.purpose ?? 'topic' }
    })
    if (!cards.length) continue
    const next: TopicGroup = { name: group.name, cards, ...(group.reading ? { reading: group.reading } : {}) }
    byName.set(group.name, next)
    groups.push(next)
  }

  for (const card of answer.cards) {
    if (seen.has(card.id)) continue
    if (card.snipState) continue
    if (card.group !== 'recommended' || !card.batchEligible || !card.topic) continue
    if (card.destination !== 'Done' && card.destination !== 'Waiting for Prod Release') continue
    seen.add(card.id)
    const entry: TopicCard = {
      id: card.id,
      title: card.title,
      line: card.preparedTitle ?? card.title,
      destination: card.destination,
      cardUrl: card.cardUrl,
      liveActionAllowed: card.liveActionAllowed,
      reviewCycleId: card.reviewCycleId,
      packetVersion: card.packetVersion,
      textVersion: card.textVersion,
      resultVersion: card.resultVersion,
      commentMarks: card.commentMarks,
      verdictAt: card.verdictAt ?? null,
      ownerQuestion: card.ownerQuestion ?? null,
      purpose: 'batch',
    }
    const existing = byName.get(card.topic)
    if (existing) existing.cards.push(entry)
    else {
      const created: TopicGroup = { name: card.topic, cards: [entry] }
      byName.set(card.topic, created)
      groups.push(created)
    }
  }

  return groups.filter(group => group.cards.length > 0)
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
  const row = answer.cards.find(card => card.id === id && (!card.topic || card.snipState === 'ready' || card.snipState === 'fallback'))
  if (!row) return []
  if (row.group === 'skipped') return [row]
  if (row.group === 'gathering') return [row]
  const singles = answer.cards.filter(card => !card.topic && card.snipState !== 'preparing')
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
