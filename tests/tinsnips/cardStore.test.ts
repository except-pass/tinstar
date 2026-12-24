import { expect, it, vi } from 'vitest'
import { dropSavedCard, loadSavedCards, saveSavedCard } from '../../src/tinsnips/review/cardStore'
import type { CardDetail } from '../../src/tinsnips/review/types'

it('keeps the page working when the saved cards cannot be written', () => {
  const card = { id: 'DEMO-202' } as CardDetail
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new Error('quota')
  })
  expect(() => saveSavedCard(card)).not.toThrow()
  expect(loadSavedCards()).toEqual([])
})

it('drops a saved card from the page store', () => {
  vi.restoreAllMocks()
  const kept = { id: 'DEMO-202' } as CardDetail
  const other = { id: 'DEMO-203' } as CardDetail
  saveSavedCard(kept)
  saveSavedCard(other)
  dropSavedCard('DEMO-202')
  expect(loadSavedCards().map(card => card.id)).toEqual(['DEMO-203'])
})
