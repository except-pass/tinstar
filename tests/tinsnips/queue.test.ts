import { describe, expect, it } from 'vitest'
import { bulkGroups, individualCards, needsInput, recommended } from '../../src/tinsnips/review/queue'
import { SAMPLE_QUEUE } from './sampleClient'
import { TINSNIPS_API_FIXTURE_V1 } from '../../src/shared/tinsnipsApi.fixture'

describe('TinSnips queue derivation', () => {
  it('takes list, counts and eligibility from the same answer', () => {
    const counts = SAMPLE_QUEUE.counts
    expect(counts).toEqual({
      needs: TINSNIPS_API_FIXTURE_V1.queue.counts.needs_input,
      recommended: TINSNIPS_API_FIXTURE_V1.queue.counts.recommended,
      gathering: TINSNIPS_API_FIXTURE_V1.queue.counts.gathering,
    })
    expect(needsInput(SAMPLE_QUEUE.cards)).toHaveLength(counts.needs)
    expect(recommended(SAMPLE_QUEUE.cards)).toHaveLength(counts.recommended)
    expect(individualCards(SAMPLE_QUEUE)).toHaveLength(counts.needs + counts.recommended)
    expect(recommended(SAMPLE_QUEUE.cards).every((card) => card.batchEligible)).toBe(true)
  })

  it('keeps gathering cards out of Bulk and Individual', () => {
    const indIds = individualCards(SAMPLE_QUEUE).map((card) => card.id)
    const bulkIds = bulkGroups(SAMPLE_QUEUE).flatMap(g => g.cards.map(c => c.id))
    expect(indIds).not.toContain('DEMO-204')
    expect(bulkIds).not.toContain('DEMO-204')
    expect(SAMPLE_QUEUE.counts.gathering).toBeGreaterThan(0)
  })

  it('uses server topics as the single authoritative Bulk source and ignores topic fields on cards alone', () => {
    const base = SAMPLE_QUEUE.cards.find(c => c.id === 'DEMO-202')!
    const fromTopics = {
      ...SAMPLE_QUEUE,
      topics: [{ name: 'Export', eligible: true, cards: [{ ...base, line: base.line ?? base.title, destination: 'Done' as const, topic: 'Export' }] }],
      cards: SAMPLE_QUEUE.cards.map(card =>
        card.id === 'DEMO-202' ? { ...card, topic: 'Export' }
          : card.id === 'DEMO-201' ? { ...card, topic: 'Export' }
          : card,
      ),
    }
    expect(bulkGroups(fromTopics).map(g => [g.name, g.cards.map(c => c.id)])).toEqual([['Export', ['DEMO-202']]])
    expect(individualCards(fromTopics).map(c => c.id)).not.toContain('DEMO-202')
    expect(individualCards(fromTopics).map(c => c.id)).toContain('DEMO-201')

    const staleCardsOnly = {
      ...SAMPLE_QUEUE,
      topics: [],
      cards: SAMPLE_QUEUE.cards.map(card => (card.id === 'DEMO-202' ? { ...card, topic: 'Export' } : card)),
    }
    expect(bulkGroups(staleCardsOnly)).toEqual([])
    expect(individualCards(staleCardsOnly).map(c => c.id)).toContain('DEMO-202')
  })

  it('uses only invented DEMO keys', () => {
    expect(SAMPLE_QUEUE.cards.every((card) => /^DEMO-\d+$/.test(card.id))).toBe(true)
    expect(SAMPLE_QUEUE.sample).toBe(true)
  })
})
