import { describe, expect, it } from 'vitest'
import fixtureBundle from '../fixtures/reviewPackets.v1.json'
import {
  REVIEW_PACKET_SCHEMA,
  approvalRecordSchema,
  batchSelectionSchema,
  evidenceMediaSchema,
  evidenceRequestSchema,
  evidenceSourceSchema,
  findingStates,
  isCriterionProven,
  isEvidenceStaleForBuild,
  isPacketEligibleForBatch,
  queueReportCardSchema,
  queueReportSchema,
  reviewBuildSchema,
  reviewRecommendationSchema,
  reviewPacketFixtureBundleSchema,
  reviewPacketSchema,
  tinSnipSchema,
  unmetCriteria,
  type ReviewPacket,
} from '../reviewPacket'

const bundle = reviewPacketFixtureBundleSchema.parse(fixtureBundle)
const byCard = (cardKey: string): ReviewPacket => {
  const found = bundle.packets.find(packet => packet.card_key === cardKey)
  if (!found) throw new Error(`Missing fixture packet ${cardKey}`)
  return found
}

describe('reviewPacket schema and fixtures', () => {
  it('validates the entire v1 fixture bundle against tinstar.review-packet.v1', () => {
    expect(bundle.schema).toBe(REVIEW_PACKET_SCHEMA)
    expect(bundle.packets.length).toBeGreaterThanOrEqual(8)
    for (const packet of bundle.packets) {
      expect(reviewPacketSchema.parse(packet).schema).toBe(REVIEW_PACKET_SCHEMA)
    }
    for (const clip of bundle.clips) expect(tinSnipSchema.parse(clip)).toBeTruthy()
    for (const req of bundle.evidence_requests) expect(evidenceRequestSchema.parse(req)).toBeTruthy()
    for (const sel of bundle.batch_selections) expect(batchSelectionSchema.parse(sel)).toBeTruthy()
    for (const rec of bundle.approval_records) expect(approvalRecordSchema.parse(rec)).toBeTruthy()
    for (const rep of bundle.queue_reports) expect(queueReportSchema.parse(rep)).toBeTruthy()
  })

  it('covers every required scenario in the v1 samples', () => {
    // 1. Objective backend fix with full proof
    const backendFix = byCard('DEMO-101')
    expect(backendFix.recommendation.action).toBe('accept')
    expect(backendFix.recommendation.destination).toBe('Done')

    // 2. Subjective app visual comparison needing the owner
    const subjectiveApp = byCard('DEMO-102')
    expect(subjectiveApp.plan.some(c => c.owner_reserved !== null)).toBe(true)
    expect(subjectiveApp.recommendation.action).toBe('needs_owner')

    // 3. Card with missing & inaccessible proof
    const missingProof = byCard('DEMO-103')
    expect(missingProof.findings.map(f => f.state)).toEqual(['inaccessible', 'missing'])

    // 4. Two cards sharing one fix where one is proven and the other stays open
    const sharedPass = byCard('DEMO-104')
    const sharedOpen = byCard('DEMO-105')
    expect(sharedPass.build.revision).toBe(sharedOpen.build.revision)
    expect(sharedPass.related_cards.some(r => r.key === 'DEMO-105')).toBe(true)
    expect(sharedOpen.related_cards.some(r => r.key === 'DEMO-104')).toBe(true)
    expect(isPacketEligibleForBatch(sharedPass)).toBe(true)
    expect(isPacketEligibleForBatch(sharedOpen)).toBe(false)

    // 5. Card whose build was replaced so proof is stale
    const staleCard = byCard('DEMO-106')
    expect(staleCard.findings[0]?.state).toBe('stale')

    // 6. Waived check with source and scope (and inferred import)
    const waivedCard = byCard('DEMO-107')
    expect(waivedCard.import_kind).toBe('inferred')
    expect(waivedCard.findings.find(f => f.criterion_id === 'AC-02')?.waiver).toMatchObject({
      source: expect.any(String),
      scope: expect.any(String),
    })

    // 7. Evidence requests: open and answered
    expect(bundle.evidence_requests.some(r => r.state === 'open')).toBe(true)
    expect(bundle.evidence_requests.some(r => r.state === 'answered' && r.result?.evidence_ids.length)).toBe(true)

    // 8. One clip whose chapters cover two cards
    const multiClip = bundle.clips.find(clip => new Set(clip.chapters.map(ch => ch.card_key)).size >= 2)
    expect(multiClip).toBeDefined()

    // 9. Batch selection with both destinations and approval record with all 4 results
    const selection = bundle.batch_selections[0]!
    expect(new Set(selection.items.map(item => item.destination))).toEqual(
      new Set(['Done', 'Waiting for Prod Release']),
    )
    const approval = bundle.approval_records[0]!
    expect(approval.approved_by).not.toBe(approval.recommended_by)
    expect(new Set(approval.items.map(item => item.result))).toEqual(
      new Set(['accepted', 'skipped', 'failed', 'uncertain']),
    )

    // 10. Queue report with interrupted paging and failures
    const report = bundle.queue_reports[0]!
    expect(report.coverage.complete).toBe(false)
    expect(report.coverage.expected).toBeGreaterThan(report.coverage.read)
    expect(report.coverage.reason).toBeTruthy()
    expect(report.cards.some(card => card.read_status === 'failed')).toBe(true)
  })

  it.each([
    [reviewBuildSchema.shape.url],
    [evidenceSourceSchema.shape.url],
    [evidenceMediaSchema.shape.url],
    [tinSnipSchema.shape.media_url],
    [tinSnipSchema.shape.poster_url],
  ])('limits review URL field %# to safe links', schema => {
    for (const url of [null, 'http://example.org', 'https://example.org/a', '/api/a', './clips/a.mp4',
      '/'.padEnd(2048, 'a')]) {
      expect(schema.safeParse(url).success).toBe(true)
    }
    for (const url of ['javascript:alert(1)', 'data:text/plain,x', 'file:///tmp/a', '//host', '/\\host',
      'https://user:pass@host', 'http://user@host', 'https://:pass@host', '/'.padEnd(2049, 'a')]) {
      expect(schema.safeParse(url).success).toBe(false)
    }
  })

  it('uses build for documents and preserves playback when staged for later', () => {
    const packet = reviewPacketSchema.parse({
      ...byCard('DEMO-107'),
      build: { kind: 'document', revision: 'draft-1' },
    })
    expect(packet.build.kind).toBe('document')
    expect(packet.owner_choice).toEqual({ kind: 'later' })
    expect(packet.playback_position_s).toBe(7.2)
  })

  it('keeps sample requests and selected cards consistent with packets and snapshots', () => {
    expect(bundle.evidence_requests).toEqual(bundle.packets.flatMap(packet => packet.evidence_requests))
    for (const selection of bundle.batch_selections) {
      const report = bundle.queue_reports.find(row => row.snapshot_id === selection.snapshot_id)!
      expect(report.coverage.read).toBe(report.cards.length)
      expect(report.counts.found).toBe(report.cards.filter(card => card.read_status === 'found').length)
      for (const { card_key, review_cycle_id, packet_version, build_revision, destination } of selection.items) {
        const identity = { card_key, review_cycle_id, packet_version, build_revision, destination }
        expect(report.cards).toContainEqual(expect.objectContaining({ ...identity, eligible: true }))
      }
    }
  })

  it('requires unique request IDs within the same card and cycle', () => {
    const packet = byCard('DEMO-103')
    const request = packet.evidence_requests[0]!
    for (const evidence_requests of [[request, request], [{ ...request, card_key: 'other' }],
      [{ ...request, review_cycle_id: 'other' }]]) {
      expect(reviewPacketSchema.safeParse({ ...packet, evidence_requests }).success).toBe(false)
    }
  })

  it('rejects results on open requests and blockers on answers', () => {
    const result = { evidence_ids: ['ev-1'], blocker: null }
    const request = bundle.evidence_requests[0]!
    expect(evidenceRequestSchema.safeParse({ ...request, state: 'open', result }).success).toBe(false)
    expect(evidenceRequestSchema.safeParse({
      ...request, state: 'answered', result: { ...result, blocker: 'offline' },
    }).success).toBe(false)
  })

  it('requires eligible recommendations to have a destination and no blockers', () => {
    const rec = byCard('DEMO-101').recommendation
    expect(reviewRecommendationSchema.safeParse({ ...rec, destination: null }).success).toBe(false)
    expect(reviewRecommendationSchema.safeParse({ ...rec, blockers: ['waiting'] }).success).toBe(false)
  })

  it('requires explicit queue failures and honest coverage and eligibility', () => {
    const report = bundle.queue_reports[0]!
    const coverage = { ...report.coverage, complete: true }
    expect(queueReportSchema.safeParse({ ...report, coverage }).success).toBe(false)
    expect(queueReportSchema.safeParse({
      ...report, counts: { ...report.counts, failed: undefined },
    }).success).toBe(false)
    for (const card of report.cards) {
      if (card.read_status === 'failed') {
        expect(queueReportCardSchema.safeParse({ ...card, error: null }).success).toBe(false)
      }
      if (card.read_status !== 'found') {
        expect(queueReportCardSchema.safeParse({ ...card, eligible: true }).success).toBe(false)
      }
    }
  })

  it('rejects duplicate cards in queues, selections and approvals', () => {
    const report = bundle.queue_reports[0]!
    const selection = bundle.batch_selections[0]!
    const approval = bundle.approval_records[0]!
    expect(queueReportSchema.safeParse({ ...report, cards: [...report.cards, report.cards[0]] }).success).toBe(false)
    expect(batchSelectionSchema.safeParse({
      ...selection, items: [...selection.items, selection.items[0]],
    }).success).toBe(false)
    expect(approvalRecordSchema.safeParse({
      ...approval, items: [...approval.items, approval.items[0]],
    }).success).toBe(false)
  })

  it('accepts only objects or null as batch filters', () => {
    const selection = bundle.batch_selections[0]!
    expect(batchSelectionSchema.safeParse({ ...selection, filter: null }).success).toBe(true)
    expect(batchSelectionSchema.safeParse({ ...selection, filter: 'eligible' }).success).toBe(false)
  })

  it('keeps dangling references and clip overruns readable', () => {
    const packet = byCard('DEMO-101')
    const parsed = reviewPacketSchema.parse({
      ...packet,
      findings: [{ ...packet.findings[0], criterion_id: 'unknown' },
        { ...packet.findings[1], evidence_ids: ['missing'] }],
      evidence: [{ ...packet.evidence[0], criterion_ids: ['unknown'] }],
      tin_snip: { ...bundle.clips[0], duration_s: 0 },
    })
    expect(unmetCriteria(parsed)).toEqual(packet.plan)
    expect(isCriterionProven(parsed, 'unknown')).toBe(false)
  })

  it('allows unknown extra fields without breaking readers', () => {
    const extended = {
      ...byCard('DEMO-101'),
      future_top_level_field: { nested: true },
      build: { ...byCard('DEMO-101').build, future_build_tag: 'canary' },
      recommendation: { ...byCard('DEMO-101').recommendation, future_score: 0.99 },
    }
    const parsed = reviewPacketSchema.parse(extended)
    expect(parsed).toMatchObject({
      future_top_level_field: { nested: true },
      build: { future_build_tag: 'canary' },
      recommendation: { future_score: 0.99 },
    })
  })

  it('keeps non-pass states, reported basis, waivers without scope/source, and same-actor approvals invalid or non-passing', () => {
    const base = byCard('DEMO-101')
    // Waived without waiver details is rejected
    expect(reviewPacketSchema.safeParse({
      ...base,
      findings: [{ ...base.findings[0]!, state: 'waived' }, base.findings[1]!],
    }).success).toBe(false)

    // Same actor for owner and inspector is rejected
    expect(approvalRecordSchema.safeParse({
      ...bundle.approval_records[0]!,
      approved_by: 'inspector:review-bot',
    }).success).toBe(false)

    // Incomplete coverage without reason is rejected
    expect(queueReportSchema.safeParse({
      ...bundle.queue_reports[0]!,
      coverage: { complete: false, expected: 10, read: 5, reason: null },
    }).success).toBe(false)
  })
})

describe('pure reviewPacket helpers', () => {
  it('checks isEvidenceStaleForBuild against the current build revision', () => {
    expect(isEvidenceStaleForBuild({ build_revision: ' rev ' }, 'rev ')).toBe(false)
    const staleCard = byCard('DEMO-106')
    const oldEvidence = staleCard.evidence[0]!
    expect(isEvidenceStaleForBuild(oldEvidence, staleCard.build.revision)).toBe(true)
    expect(isEvidenceStaleForBuild(oldEvidence, 'rev-106-v1')).toBe(false)

    const freshCard = byCard('DEMO-101')
    expect(isEvidenceStaleForBuild(freshCard.evidence[0]!, freshCard.build.revision)).toBe(false)
  })

  it('treats only independent pass with fresh available evidence as proven in isCriterionProven', () => {
    // Full independent pass
    const p101 = byCard('DEMO-101')
    expect(isCriterionProven(p101, 'AC-01')).toBe(true)
    expect(isCriterionProven(p101, 'AC-02')).toBe(true)
    expect(isCriterionProven(p101, 'AC-99')).toBe(false)

    // Worker-reported pass, blocked, and substitute are never proven
    const p109 = byCard('DEMO-109')
    expect(p109.findings.find(f => f.criterion_id === 'AC-01')?.basis).toBe('reported')
    expect(isCriterionProven(p109, 'AC-01')).toBe(false)
    expect(isCriterionProven(p109, 'AC-02')).toBe(false)
    expect(isCriterionProven(p109, 'AC-03')).toBe(false)

    // Every non-pass state stays unproven even when basis is independent
    for (const state of findingStates) {
      if (state === 'pass') continue
      const mutated: ReviewPacket = {
        ...p101,
        findings: [
          {
            ...p101.findings[0]!,
            state,
            waiver: state === 'waived' ? { source: 'DEMO-101 #1', scope: 'once' } : undefined,
          },
          p101.findings[1]!,
        ],
      }
      expect(isCriterionProven(mutated, 'AC-01')).toBe(false)
    }

    // Stale evidence keeps criterion unproven even if finding state says pass
    const stalePass: ReviewPacket = {
      ...p101,
      build: { ...p101.build, revision: 'rev-101-b' },
    }
    expect(isCriterionProven(stalePass, 'AC-01')).toBe(false)
  })

  it('requires every linked item to identify the proven criterion', () => {
    const packet = byCard('DEMO-101')
    const mislinked = reviewPacketSchema.parse({
      ...packet,
      evidence: packet.evidence.map(item => ({ ...item, criterion_ids: ['AC-01'] })),
    })
    expect(isCriterionProven(mislinked, 'AC-02')).toBe(false)
    expect(unmetCriteria(mislinked)).toEqual([packet.plan[1]])
    expect(isPacketEligibleForBatch(mislinked)).toBe(false)
  })

  it('requires a staged ship destination to match the recommendation', () => {
    const packet = byCard('DEMO-101')
    expect(isPacketEligibleForBatch({
      ...packet, owner_choice: { kind: 'ship', destination: 'Waiting for Prod Release' },
    })).toBe(false)
    expect(isPacketEligibleForBatch({ ...packet, owner_choice: { kind: 'ship', destination: 'Done' } })).toBe(true)
  })

  it('returns unmet criteria in plan order via unmetCriteria', () => {
    expect(unmetCriteria(byCard('DEMO-101'))).toEqual([])
    expect(unmetCriteria(byCard('DEMO-102')).map(c => c.criterion_id)).toEqual(['AC-02'])
    expect(unmetCriteria(byCard('DEMO-103')).map(c => c.criterion_id)).toEqual(['AC-01', 'AC-02'])
    expect(unmetCriteria(byCard('DEMO-104'))).toEqual([])
    expect(unmetCriteria(byCard('DEMO-105')).map(c => c.criterion_id)).toEqual(['AC-01'])
    expect(unmetCriteria(byCard('DEMO-106')).map(c => c.criterion_id)).toEqual(['AC-01'])
    expect(unmetCriteria(byCard('DEMO-107')).map(c => c.criterion_id)).toEqual(['AC-02'])
    expect(unmetCriteria(byCard('DEMO-108'))).toEqual([])
    expect(unmetCriteria(byCard('DEMO-109')).map(c => c.criterion_id)).toEqual(['AC-01', 'AC-02', 'AC-03'])
  })

  it('gates batch selection eligibility accurately in isPacketEligibleForBatch', () => {
    expect(isPacketEligibleForBatch(byCard('DEMO-101'))).toBe(true)
    expect(isPacketEligibleForBatch(byCard('DEMO-102'))).toBe(false)
    expect(isPacketEligibleForBatch(byCard('DEMO-103'))).toBe(false)
    expect(isPacketEligibleForBatch(byCard('DEMO-104'))).toBe(true)
    expect(isPacketEligibleForBatch(byCard('DEMO-105'))).toBe(false)
    expect(isPacketEligibleForBatch(byCard('DEMO-106'))).toBe(false)
    expect(isPacketEligibleForBatch(byCard('DEMO-107'))).toBe(false)
    expect(isPacketEligibleForBatch(byCard('DEMO-108'))).toBe(true)
    expect(isPacketEligibleForBatch(byCard('DEMO-109'))).toBe(false)
    expect(isPacketEligibleForBatch(byCard('DEMO-110'))).toBe(true)

    for (const item of bundle.batch_selections[0]!.items) {
      expect(isPacketEligibleForBatch(byCard(item.card_key))).toBe(true)
    }

    // A staged skip disposition (later / more_evidence / request_changes) removes eligibility
    const skippedPacket: ReviewPacket = {
      ...byCard('DEMO-101'),
      owner_choice: { kind: 'later' },
    }
    expect(isPacketEligibleForBatch(skippedPacket)).toBe(false)
  })
})
