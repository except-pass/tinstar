import { describe, expect, it } from 'vitest'
import { gatheringCount, needsInput, queueCounts, recommended, visibleCards } from '../../src/tinsnips/review/queue'
import { SAMPLE_QUEUE } from '../../src/tinsnips/review/sampleQueue'

describe('TinSnips queue derivation', () => {
  it('takes list, counts and eligibility from the same answer', () => {
    const counts = queueCounts(SAMPLE_QUEUE)
    expect(counts.needs).toBe(needsInput(SAMPLE_QUEUE.cards).length)
    expect(counts.recommended).toBe(recommended(SAMPLE_QUEUE.cards).length)
    expect(counts.gathering).toBe(gatheringCount(SAMPLE_QUEUE.cards))
    expect(visibleCards(SAMPLE_QUEUE, 'all', '')).toHaveLength(counts.needs + counts.recommended)
    expect(recommended(SAMPLE_QUEUE.cards).every((card) => card.batchEligible)).toBe(true)
  })

  it('keeps gathering cards out of the two summary groups', () => {
    const ids = visibleCards(SAMPLE_QUEUE, 'all', '').map((card) => card.id)
    expect(ids).not.toContain('DEMO-41')
    expect(ids).not.toContain('DEMO-42')
    expect(queueCounts(SAMPLE_QUEUE).gathering).toBe(2)
  })

  it('filters and searches without changing the source counts', () => {
    expect(visibleCards(SAMPLE_QUEUE, 'needs', '').every((card) => card.group === 'needs_input')).toBe(true)
    expect(visibleCards(SAMPLE_QUEUE, 'recommended', '').every((card) => card.batchEligible)).toBe(true)
    expect(visibleCards(SAMPLE_QUEUE, 'all', 'invoice').map((card) => card.id)).toEqual(['DEMO-21'])
    expect(queueCounts(SAMPLE_QUEUE).needs).toBe(3)
  })

  it('uses only invented DEMO keys', () => {
    expect(SAMPLE_QUEUE.cards.every((card) => /^DEMO-\d+$/.test(card.id))).toBe(true)
    expect(SAMPLE_QUEUE.sample).toBe(true)
  })
})
