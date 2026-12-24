import type { CardDetail } from './types'

const KEY = 'tinsnips.review.cards'

export function loadSavedCards(): CardDetail[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(KEY) ?? '[]') as CardDetail[]
    return Array.isArray(parsed) ? parsed.filter(card => card && typeof card.id === 'string') : []
  } catch {
    return []
  }
}

export function saveSavedCard(card: CardDetail): void {
  try {
    const next = loadSavedCards().filter(item => item.id !== card.id)
    next.push(card)
    localStorage.setItem(KEY, JSON.stringify(next.slice(-40)))
  } catch { /* the page still works when the store is full or blocked */ }
}

export function dropSavedCard(cardId: string): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(loadSavedCards().filter(card => card.id !== cardId)))
  } catch { /* the page still works when the store is full or blocked */ }
}
