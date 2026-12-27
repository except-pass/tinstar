import { describe, expect, it } from 'vitest'
import { TINSNIPS_API_FIXTURE_V1 } from '../tinsnipsApi.fixture'
import {
  LIVE_ACTIONS_OFF_MESSAGE,
  TINSNIPS_API_SCHEMA,
  tinsnipsApiFixtureSchema,
  tinsnipsApproveRequestSchema,
  tinsnipsCardAnswerSchema,
  tinsnipsQueueAnswerSchema,
  tinsnipsSelectionRequestSchema,
  tinsnipsSkipRequestSchema,
} from '../tinsnipsApi'
import {
  isPacketEligibleForBatch,
  rankReviewQueueCard,
  reviewerVerdictCurrency,
} from '../reviewPacket'

const fixture = tinsnipsApiFixtureSchema.parse(TINSNIPS_API_FIXTURE_V1)
const card = (key: string) => {
  const found = fixture.cards.find(item => item.packet.card_key === key)
  if (!found) throw new Error(`Missing fixture card ${key}`)
  return found
}
const queueCard = (key: string) => {
  const found = fixture.queue.cards.find(item => item.card_key === key)
  if (!found) throw new Error(`Missing queue card ${key}`)
  return found
}

describe('tinsnips API types and invented fixture', () => {
  it('validates the invented fixture against every route answer', () => {
    expect(fixture.schema).toBe(TINSNIPS_API_SCHEMA)
    expect(tinsnipsQueueAnswerSchema.parse(fixture.queue).cards).toHaveLength(9)
    for (const answer of fixture.cards) expect(tinsnipsCardAnswerSchema.parse(answer).packet.card_key).toBe(answer.packet.card_key)
  })

  it('covers needs input, both recommended destinations, gathering, stale, inaccessible, blocked, waived and failed media', () => {
    expect(queueCard('DEMO-201').bucket).toBe('needs_input')
    expect(queueCard('DEMO-202')).toMatchObject({ bucket: 'recommended', destination: 'Done', eligible: true })
    expect(queueCard('DEMO-203')).toMatchObject({ bucket: 'recommended', destination: 'Waiting for Prod Release', eligible: true })
    expect(queueCard('DEMO-204').bucket).toBe('gathering')
    expect(queueCard('DEMO-205')).toMatchObject({ bucket: 'gathering', verdict_currency: 'stale', media_status: 'stale' })
    expect(queueCard('DEMO-206').media_status).toBe('inaccessible')
    expect(card('DEMO-207').packet.evidence_requests[0]?.state).toBe('blocked')
    expect(queueCard('DEMO-207').bucket).toBe('needs_input')
    expect(card('DEMO-208').packet.findings[0]?.state).toBe('waived')
    expect(queueCard('DEMO-208').bucket).toBe('needs_input')
    expect(queueCard('DEMO-209').media_status).toBe('failed')
    expect(card('DEMO-209').chapters[0]?.fallback_reason).toBe('render_failed')
  })

  it('keeps list, counts and eligibility on one isolated scope with live actions off', () => {
    expect(fixture.queue.scope).toBe('isolated')
    expect(fixture.queue.cards.every(item => item.record_kind === 'isolated' && item.record_label)).toBe(true)
    expect(fixture.queue.counts).toEqual({
      needs_input: fixture.queue.cards.filter(item => item.bucket === 'needs_input').length,
      recommended: fixture.queue.cards.filter(item => item.bucket === 'recommended').length,
      gathering: fixture.queue.cards.filter(item => item.bucket === 'gathering').length,
    })
    expect(fixture.queue.live_actions_enabled).toBe(false)
    expect(fixture.queue.live_actions_notice).toBe(LIVE_ACTIONS_OFF_MESSAGE)
  })

  it('records an operation with accepted, skipped, failed and uncertain items', () => {
    expect(new Set(fixture.operation.items.map(item => item.result))).toEqual(
      new Set(['accepted', 'skipped', 'failed', 'uncertain']),
    )
    expect(fixture.operation.approved_by).not.toBe(fixture.operation.recommended_by)
    expect(fixture.operation.live_write).toBe(false)
    expect(fixture.operation.items.every(item => item.card_title.length > 0)).toBe(true)
    expect(fixture.selection.destinations.map(item => item.destination)).toEqual([
      'Done',
      'Waiting for Prod Release',
    ])
  })

  it('puts recorded card context on the queue and presentation overlay', () => {
    expect(queueCard('DEMO-202').area).toBe('Not recorded')
    expect(queueCard('DEMO-202').card_url).toBeNull()
    const overlay = card('DEMO-202').presentation
    expect(overlay?.card_key).toBe('DEMO-202')
    expect(overlay?.context.area).toBe('Not recorded')
    expect(overlay?.context.problem.length).toBeGreaterThan(0)
    expect(overlay?.context.check_details['AC-01']?.cited_time_s).toBeNull()
    expect(overlay?.chapters[0]?.blocks.length).toBeGreaterThan(0)
  })

  it('selects cards by the packet version the owner saw', () => {
    expect(tinsnipsSelectionRequestSchema.parse(fixture.requests.selection).purpose).toBe('batch')
    expect(tinsnipsSelectionRequestSchema.parse(fixture.requests.selection).items).toEqual([
      { card_key: 'DEMO-202', packet_version: 'pkt-demo-202-1', verdict_at: '2026-12-22T14:50:00Z', question: null },
      { card_key: 'DEMO-203', packet_version: 'pkt-demo-203-1', verdict_at: '2026-12-22T14:50:00Z', question: null },
    ])
    expect(tinsnipsSelectionRequestSchema.safeParse({
      ...fixture.requests.selection,
      purpose: 'single',
    }).success).toBe(false)
    expect(tinsnipsSelectionRequestSchema.parse({
      operation_id: 'op-demo-select-single',
      scope: 'isolated',
      snapshot_id: 'snap-demo-1',
      purpose: 'single',
      items: [{ card_key: 'DEMO-201', packet_version: 'pkt-demo-201-1', verdict_at: '2026-12-22T14:50:00Z', question: null }],
    }).items).toHaveLength(1)
    expect(tinsnipsSelectionRequestSchema.safeParse({
      ...fixture.requests.selection,
      scope: undefined,
    }).success).toBe(false)
  })

  it('puts hold, group and coverage on the card answer and requires scope on writes', () => {
    expect(card('DEMO-202').bucket).toBe('recommended')
    expect(card('DEMO-202').hold).toBeNull()
    expect(card('DEMO-201').coverage.complete).toBe(true)
    expect(fixture.queue.coverage.complete).toBe(true)
    expect(fixture.requests.review.scope).toBe('isolated')
    expect(fixture.requests.skip_later.scope).toBe('isolated')
    expect(fixture.selection.scope).toBe('isolated')
  })

  it('requires explicit approve confirmation and a reason for request changes, and rejects more_evidence requests', () => {
    expect(tinsnipsApproveRequestSchema.safeParse({ ...fixture.requests.approve, confirmed: false }).success).toBe(false)
    expect(tinsnipsSkipRequestSchema.safeParse({ ...fixture.requests.skip_request_changes, reason: null }).success).toBe(false)
    expect(tinsnipsSkipRequestSchema.parse(fixture.requests.skip_later).path).toBe('later')
    expect(tinsnipsSkipRequestSchema.safeParse({ ...fixture.requests.skip_later, path: 'more_evidence', request_text: 'Capture more.' }).success).toBe(false)
  })
})

describe('review queue ranking', () => {
  it('recommends only a current independent positive verdict with batch eligibility', () => {
    const packet = card('DEMO-202').packet
    expect(isPacketEligibleForBatch(packet)).toBe(true)
    expect(rankReviewQueueCard({
      packet,
      readStatus: 'found',
      verdict: card('DEMO-202').verdict,
    })).toMatchObject({ bucket: 'recommended', eligible: true, destination: 'Done' })
  })

  it('treats a verdict for an older packet version as stale and never recommended', () => {
    const packet = card('DEMO-202').packet
    const staleVerdict = { ...card('DEMO-202').verdict!, packet_version: 'pkt-old' }
    expect(reviewerVerdictCurrency(packet, staleVerdict)).toBe('stale')
    expect(rankReviewQueueCard({ packet, readStatus: 'found', verdict: staleVerdict }).bucket).not.toBe('recommended')
    expect(rankReviewQueueCard({ packet, readStatus: 'found', verdict: staleVerdict }).eligible).toBe(false)
  })

  it('never lets a worker pass qualify for recommendation', () => {
    const packet = {
      ...card('DEMO-202').packet,
      findings: card('DEMO-202').packet.findings.map(finding => ({ ...finding, basis: 'reported' as const })),
    }
    expect(isPacketEligibleForBatch(packet)).toBe(false)
    expect(rankReviewQueueCard({
      packet,
      readStatus: 'found',
      verdict: { ...card('DEMO-202').verdict!, recommendation: packet.recommendation },
    }).eligible).toBe(false)
  })
})
