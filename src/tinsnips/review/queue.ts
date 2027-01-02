import type { QueueAnswer, QueueCard, QueueFilter } from './types'

export function needsInput(cards: QueueCard[]): QueueCard[] {
  return cards.filter((card) => card.group === 'needs_input')
}

export function recommended(cards: QueueCard[]): QueueCard[] {
  return cards.filter((card) => card.group === 'recommended' && card.batchEligible)
}

function matchesSearch(card: QueueCard, term: string): boolean {
  if (!term) return true
  return [card.id, card.area, card.title].join(' ').toLowerCase().includes(term)
}

export function visibleCards(
  answer: QueueAnswer,
  filter: QueueFilter,
  search: string,
): QueueCard[] {
  const term = search.trim().toLowerCase()
  const needs = needsInput(answer.cards)
  const rec = recommended(answer.cards)
  const taken = new Set((answer.takenOut ?? []).map(card => card.id))
  const pool = (filter === 'all' ? [...needs, ...rec] : filter === 'needs' ? needs : rec).filter(card => !card.topic && !taken.has(card.id))
  const matches = pool.filter((card) => matchesSearch(card, term))
  if (!term) return matches
  return matches.concat(answer.cards.filter(card => card.group === 'gathering' && !card.topic &&
    (card.id.toLowerCase() === term || card.id.split('-').at(-1) === term)))
}
