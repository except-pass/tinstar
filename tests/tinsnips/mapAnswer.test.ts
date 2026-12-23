import { describe, expect, it } from 'vitest'
import { mapCardAnswer, mapQueueAnswer } from '../../src/tinsnips/review/mapAnswer'
import { TINSNIPS_API_FIXTURE_V1 } from '../../src/shared/tinsnipsApi.fixture'

describe('TinSnips answer mapping', () => {
  it('maps queue counts from the same fixture answer', () => {
    const queue = mapQueueAnswer(TINSNIPS_API_FIXTURE_V1.queue, true)
    expect(queue.counts.needs).toBe(TINSNIPS_API_FIXTURE_V1.queue.counts.needs_input)
    expect(queue.counts.recommended).toBe(TINSNIPS_API_FIXTURE_V1.queue.counts.recommended)
    expect(queue.sample).toBe(true)
  })

  it('shows stale, missing and closed sources honestly', () => {
    const stale = TINSNIPS_API_FIXTURE_V1.cards.find((card) => card.packet.card_key === 'DEMO-205')
    const missing = TINSNIPS_API_FIXTURE_V1.cards.find((card) => card.packet.card_key === 'DEMO-204')
    const closed = TINSNIPS_API_FIXTURE_V1.cards.find((card) => card.packet.card_key === 'DEMO-206')
    expect(mapCardAnswer(stale!, true).card.media.sourceState).toBe('stale')
    expect(mapCardAnswer(missing!, true).card.criteria[0]?.sourceState).toBe('missing')
    expect(mapCardAnswer(closed!, true).card.media.sourceState).toBe('closed')
  })
})
