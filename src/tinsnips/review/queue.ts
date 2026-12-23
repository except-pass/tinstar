import type { QueueAnswer, QueueCard, QueueFilter } from './types'

export function needsInput(cards: QueueCard[]): QueueCard[] {
  return cards.filter((card) => card.group === 'needs_input' || card.held)
}

export function recommended(cards: QueueCard[]): QueueCard[] {
  return cards.filter((card) => card.group === 'recommended' && card.batchEligible && !card.held)
}

export function gatheringCount(cards: QueueCard[]): number {
  return cards.filter((card) => card.group === 'gathering' && !card.held).length
}

export function matchesSearch(card: QueueCard, term: string): boolean {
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
  const pool = filter === 'all' ? [...needs, ...rec] : filter === 'needs' ? needs : rec
  return pool.filter((card) => matchesSearch(card, term))
}

export function queueCounts(answer: QueueAnswer): {
  needs: number
  recommended: number
  gathering: number
} {
  return {
    needs: needsInput(answer.cards).length,
    recommended: recommended(answer.cards).length,
    gathering: gatheringCount(answer.cards),
  }
}
