import type { QueueAnswer, QueueCard, QueueFilter } from './types'

export function needsInput(cards: QueueCard[]): QueueCard[] {
  return cards.filter((card) => card.group === 'needs_input')
}

export function recommended(cards: QueueCard[]): QueueCard[] {
  return cards.filter((card) => card.group === 'recommended' && card.batchEligible)
}

export function reviewFlow(answer: QueueAnswer, id: string): QueueCard[] {
  if (answer.takenOut?.some(card => card.id === id)) return answer.takenOut
  const row = answer.cards.find(card => card.id === id && !card.topic)
  if (!row || row.group === 'skipped') return []
  if (row.group === 'gathering') return [row]
  return row.group === 'needs_input' ? needsInput(answer.cards) : recommended(answer.cards)
}

export function refreshFlow(items: QueueCard[], current: QueueCard, fromTopic: boolean, answer: QueueAnswer, complete: boolean) {
  const pos = items.findIndex(item => item.id === current.id)
  const ahead = fromTopic ? answer.takenOut ?? [] : current.group === 'needs_input'
    ? needsInput(answer.cards) : recommended(answer.cards)
  return items.flatMap((item, index) => {
    if (index < pos) return item
    if (index === pos) return answer.takenOut?.find(card => card.id === item.id) ?? answer.cards.find(card => card.id === item.id) ?? item
    return ahead.find(card => card.id === item.id && !card.topic) ?? (complete ? [] : item)
  })
}

function matchesSearch(card: QueueCard, term: string): boolean {
  if (!term) return true
  return [card.id, card.area, card.title, card.preparedTitle].join(' ').toLowerCase().includes(term)
}

export function visibleCards(
  answer: QueueAnswer,
  filter: QueueFilter,
  search: string,
): QueueCard[] {
  const term = search.trim().toLowerCase()
  const needs = needsInput(answer.cards)
  const rec = recommended(answer.cards)
  const pool = (filter === 'all' ? [...needs, ...rec] : filter === 'needs' ? needs : rec).filter(card => !card.topic)
  const matches = pool.filter((card) => matchesSearch(card, term))
  if (!term) return matches
  return matches.concat(answer.cards.filter(card => card.group === 'gathering' && !card.topic &&
    (card.id.toLowerCase() === term || card.id.split('-').at(-1) === term)))
}
