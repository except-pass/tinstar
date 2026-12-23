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

  it('leaves a missing destination empty instead of inventing Done', () => {
    const gathering = TINSNIPS_API_FIXTURE_V1.cards.find((card) => card.packet.card_key === 'DEMO-204')
    expect(gathering?.packet.recommendation.destination).toBeNull()
    expect(mapCardAnswer(gathering!, true).card.destination).toBeNull()
    const queueCard = TINSNIPS_API_FIXTURE_V1.queue.cards.find((card) => card.card_key === 'DEMO-204')
    expect(mapQueueAnswer(TINSNIPS_API_FIXTURE_V1.queue, true).cards.find((card) => card.id === 'DEMO-204')?.destination).toBe(
      queueCard?.destination ?? null,
    )
  })

  it('plays the original recording and cites each criterion from its own chapter time', () => {
    const card = TINSNIPS_API_FIXTURE_V1.cards.find((item) => item.packet.card_key === 'DEMO-202')
    const mapped = mapCardAnswer(card!, true).card
    expect(mapped.media.originalSrc).toContain('/original')
    expect(mapped.media.clipSrc).toContain('/clip')
    expect(mapped.media.src).toBe(mapped.media.originalSrc)
    expect(mapped.chapters[0]?.originalStartS).toBe(8)
    expect(mapped.chapters[0]?.startS).toBe(0)
    expect(mapped.criteria[0]?.citedTimeS).toBe(8)
  })

  it('maps area, problem and request from the presentation overlay', () => {
    const card = TINSNIPS_API_FIXTURE_V1.cards.find((item) => item.packet.card_key === 'DEMO-201')
    const mapped = mapCardAnswer(card!, true).card
    expect(mapped.area).toBe(card!.presentation?.context.area)
    expect(mapped.problem).toBe(card!.presentation?.context.problem)
    expect(mapped.askedFor).toBe(card!.presentation?.context.original_design_intent)
    expect(mapped.problem).not.toBe(card!.packet.card_title)
    expect(mapped.area).not.toBe('Isolated review record')
    expect(mapped.chapters[0]?.blocks[0]?.format).toBe('demonstration')
  })
})
