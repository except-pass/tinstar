import { describe, expect, it } from 'vitest'
import { gatheringCount, needsInput, queueCounts, recommended, visibleCards } from '../../src/tinsnips/review/queue'
import { SAMPLE_QUEUE } from '../../src/tinsnips/review/sampleQueue'
import { TINSNIPS_API_FIXTURE_V1 } from '../../src/shared/tinsnipsApi.fixture'

describe('TinSnips queue derivation', () => {
  it('takes list, counts and eligibility from the same answer', () => {
    const counts = queueCounts(SAMPLE_QUEUE)
    expect(counts).toEqual({
      needs: TINSNIPS_API_FIXTURE_V1.queue.counts.needs_input,
      recommended: TINSNIPS_API_FIXTURE_V1.queue.counts.recommended,
      gathering: TINSNIPS_API_FIXTURE_V1.queue.counts.gathering,
    })
    expect(needsInput(SAMPLE_QUEUE.cards)).toHaveLength(counts.needs)
    expect(recommended(SAMPLE_QUEUE.cards)).toHaveLength(counts.recommended)
    expect(gatheringCount(SAMPLE_QUEUE)).toBe(counts.gathering)
    expect(visibleCards(SAMPLE_QUEUE, 'all', '')).toHaveLength(counts.needs + counts.recommended)
    expect(recommended(SAMPLE_QUEUE.cards).every((card) => card.batchEligible)).toBe(true)
  })

  it('keeps gathering cards out of the two summary groups', () => {
    const ids = visibleCards(SAMPLE_QUEUE, 'all', '').map((card) => card.id)
    expect(ids).not.toContain('DEMO-204')
    expect(SAMPLE_QUEUE.counts.gathering).toBeGreaterThan(0)
  })

  it('filters and searches without changing the source counts', () => {
    expect(visibleCards(SAMPLE_QUEUE, 'needs', '').every((card) => card.group === 'needs_input')).toBe(true)
    expect(visibleCards(SAMPLE_QUEUE, 'recommended', '').every((card) => card.batchEligible)).toBe(true)
    expect(visibleCards(SAMPLE_QUEUE, 'all', 'DEMO-202').map((card) => card.id)).toEqual(['DEMO-202'])
    expect(queueCounts(SAMPLE_QUEUE).needs).toBe(TINSNIPS_API_FIXTURE_V1.queue.counts.needs_input)
  })

  it('uses only invented DEMO keys', () => {
    expect(SAMPLE_QUEUE.cards.every((card) => /^DEMO-\d+$/.test(card.id))).toBe(true)
    expect(SAMPLE_QUEUE.sample).toBe(true)
  })
})
