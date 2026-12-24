import { expect, it, vi } from 'vitest'
import { loadSavedCards, saveSavedCard } from '../../src/tinsnips/review/cardStore'
import type { CardDetail } from '../../src/tinsnips/review/types'

it('keeps the page working when the saved cards cannot be written', () => {
  const card = { id: 'DEMO-202' } as CardDetail
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new Error('quota')
  })
  expect(() => saveSavedCard(card)).not.toThrow()
  expect(loadSavedCards()).toEqual([])
})
