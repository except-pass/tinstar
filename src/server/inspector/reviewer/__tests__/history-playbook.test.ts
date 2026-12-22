import { describe, expect, it } from 'vitest'
import {
  classifyOwnerSource,
  detectConflictingComments,
  evaluateRelayedOwnerAnswer,
  extractRelayedOwnerAnswers,
  inventoryOwnerSources,
  reconstructReviewEpisodes,
} from '../history'
import {
  PlaybookAuthorityError,
  findPlaybookConflicts,
  promoteExceptionToRule,
  proposeExceptionCandidate,
  recordOneTimeWaiver,
  retirePlaybookEntry,
  retrievePlaybookLessons,
  seedDefaultPlaybook,
} from '../playbook'
import type { RawWorkCardRecord } from '../types'

function makeDemoCard(
  key: string,
  overrides: Partial<RawWorkCardRecord['card']> = {},
  comments: RawWorkCardRecord['comments'] = [],
  extra: Partial<RawWorkCardRecord> = {},
): RawWorkCardRecord {
  return {
    outcome: 'available',
    card: {
      id: `jira:demo.atlassian.net:10001:${key.replace(/\D+/g, '') || '1'}`,
      key,
      name: `Demo card ${key}`,
      status: 'Ready for Review',
      owner: 'owner:demo-owner',
      labels: ['demo-area'],
      url: `https://demo.example.com/browse/${key}`,
      description: `Specification for ${key}`,
      last_edited_time: '2026-12-18T12:00:00Z',
      flagged: false,
      ...overrides,
    },
    comments,
    more_comments: false,
    ...extra,
  }
}

describe('history reconstruction and exclusions', () => {
  it('keeps submissions before the current exit and excludes non-owner receipts', () => {
    const record = makeDemoCard('DEMO-41', { description: null }, [
      { id: '1', created_at: '2026-01-01T07:00:00Z', body: 'Old evidence' },
      { id: '2', created_at: '2026-01-01T10:00:00Z', body: 'Submit for Review via Tin Star (worker)\nEvidence: https://example.invalid/result' },
      { id: '3', created_at: '2026-01-01T11:00:01Z', body: 'Accept Final via Tin Star (owner-chatgpt)' },
      { id: '4', created_at: '2026-01-01T12:00:00Z', body: 'Accept Final via Tin Star (Firstmate)' },
    ], {
      changelog: [
        { field: 'status', from: 'Ready for Review', to: 'Done', created_at: '2026-01-01T11:00:00Z' },
        { field: 'status', from: 'Queued', to: 'Ready for Review', created_at: '2026-01-01T09:00:00Z' },
        { field: 'status', from: 'Ready for Review', to: 'Queued', created_at: '2026-01-01T08:00:00Z' },
      ],
    })
    const [owner, relay] = reconstructReviewEpisodes(record)
    expect(owner?.asOfInput.priorComments.map(c => c.id)).toEqual(['2'])
    expect(owner?.reconstructable).toBe(true)
    expect(relay).toMatchObject({ excluded: true, reconstructable: false })
  })

  it('reconstructs as-of episodes without post-decision hindsight and distinguishes owner sources', () => {
    const record = makeDemoCard('DEMO-1', {}, [
      {
        id: '101',
        created_at: '2026-12-17T10:00:00Z',
        body: 'Submit for Review via Tin Star (Firstmate demo)\nReason: Full scope verified\nEvidence: https://demo.example.com/pr/10',
      },
      {
        id: '102',
        created_at: '2026-12-17T12:00:00Z',
        body: 'Reject Review via Tin Star (owner-chatgpt)\nReason: Every item in the full scope must be covered before acceptance.',
      },
      {
        id: '103',
        created_at: '2026-12-18T08:00:00Z',
        body: 'Later post-decision comment that must never leak into episode 102 as-of input',
      },
    ])

    const episodes = reconstructReviewEpisodes(record)
    expect(episodes).toHaveLength(1)
    const ep = episodes[0]!
    expect(ep.reconstructable).toBe(true)
    expect(ep.groundTruth?.action).toBe('Reject Review')
    expect(ep.groundTruth?.ownerSource).toBe('owner-chatgpt')
    expect(ep.groundTruth?.interpretation).toBe('scope_failure')
    expect(ep.asOfInput.priorComments.map(c => c.id)).toEqual(['101'])
    expect(ep.postDecisionComments.map(c => c.id)).toEqual(['102', '103'])
  })

  it('captures timeout/failed step, split scope, waiver, feedback, and routing exclusion accurately', () => {
    const timeoutCard = makeDemoCard('DEMO-2', {}, [
      {
        id: '201',
        created_at: '2026-12-17T09:00:00Z',
        body: 'Submit for Review via Tin Star (Firstmate demo)\nReason: Export latency check timed out and was not verified\nEvidence: https://demo.example.com/pr/20',
      },
      {
        id: '202',
        created_at: '2026-12-17T11:00:00Z',
        body: 'Reject Review via Tin Star (owner-chatgpt)\nReason: Rerun the timed-out step before review.',
      },
    ])

    const splitCard = makeDemoCard('DEMO-3', {}, [
      {
        id: '301',
        created_at: '2026-12-17T09:00:00Z',
        body: 'Submit for Review via Tin Star (Firstmate demo)\nReason: CSV export passed; scheduled digest follow-on tracked separately in DEMO-8\nEvidence: https://demo.example.com/pr/21',
      },
      {
        id: '302',
        created_at: '2026-12-17T11:00:00Z',
        body: 'Accept Review via Tin Star (owner-chatgpt)\nReason: Accept CSV export and track scheduled digest separately in DEMO-8.',
      },
    ])

    const waiverCard = makeDemoCard('DEMO-4', {}, [
      {
        id: '401',
        created_at: '2026-12-17T09:00:00Z',
        body: 'Submit for Review via Tin Star (Firstmate demo)\nReason: Legacy retest waived for this cycle\nEvidence: https://demo.example.com/pr/40',
      },
      {
        id: '402',
        created_at: '2026-12-17T11:00:00Z',
        body: 'Accept Review via Tin Star (owner-chatgpt)\nReason: Accept closeout with retest waived.',
      },
    ])

    const routingCard = makeDemoCard('DEMO-5', {}, [
      {
        id: '501',
        created_at: '2026-12-17T09:00:00Z',
        body: 'Submit for Review via Tin Star (Firstmate demo)\nReason: Work verified\nEvidence: https://demo.example.com/pr/50',
      },
      {
        id: '502',
        created_at: '2026-12-17T11:00:00Z',
        body: 'Reject Review via Tin Star (Firstmate demo)\nReason: Routing only: moving through Queued so the owner sees decision D1.',
      },
    ])

    const timeoutEp = reconstructReviewEpisodes(timeoutCard)[0]!
    expect(timeoutEp.groundTruth?.interpretation).toBe('failed_step')
    expect(timeoutEp.markers.hasTimeoutOrFailedStep).toBe(true)

    const splitEp = reconstructReviewEpisodes(splitCard)[0]!
    expect(splitEp.groundTruth?.interpretation).toBe('split_scope')
    expect(splitEp.markers.splitScope).toBe(true)
    expect(splitEp.relatedKeys).toContain('DEMO-8')

    const waiverEp = reconstructReviewEpisodes(waiverCard)[0]!
    expect(waiverEp.groundTruth?.interpretation).toBe('waiver')
    expect(waiverEp.markers.waived).toBe(true)

    const routingEp = reconstructReviewEpisodes(routingCard)[0]!
    expect(routingEp.excluded).toBe(true)
    expect(routingEp.groundTruth?.action).toBe('Routing Move')

    const inventory = inventoryOwnerSources([timeoutCard, routingCard])
    expect(inventory.some(i => i.kind === 'owner-chatgpt-receipt' && i.cardKey === 'DEMO-2')).toBe(true)
    expect(inventory.some(i => i.kind === 'firstmate-routing-move' && i.cardKey === 'DEMO-5')).toBe(true)
  })

  it('excludes synthetic/fixture records and marks truncated histories unreconstructable', () => {
    const fixture = makeDemoCard('DEMO-6', {
      source: { provider: 'jira', displayKey: 'DEMO-6', synthetic: true },
    })
    const truncated = makeDemoCard(
      'DEMO-7',
      { description: null },
      [{
        id: '701',
        created_at: '2026-12-17T12:00:00Z',
        body: 'Accept Final via Tin Star (owner-chatgpt)\nReason: Accepted',
      }],
      { more_comments: true },
    )

    expect(reconstructReviewEpisodes(fixture)[0]!.excluded).toBe(true)
    const truncatedEp = reconstructReviewEpisodes(truncated)[0]!
    expect(truncatedEp.reconstructable).toBe(false)
    expect(truncatedEp.unreconstructableReason).toMatch(/truncated/i)
  })

  it('detects later conflicting comments after old staging proof', () => {
    const comments: RawWorkCardRecord['comments'] = [
      {
        id: '401',
        created_at: '2026-12-17T15:00:00Z',
        body: 'Submit for Review via Tin Star (Firstmate demo)\nReason: Staging build check passed\nEvidence: https://demo.example.com/staging/1',
      },
      {
        id: '402',
        created_at: '2026-12-21T21:00:00Z',
        body: 'Blocker for release DEMO-9: nightly export fails validation and drops rows; production hold active.',
      },
    ]

    const conflicts = detectConflictingComments(comments, '2026-12-17T15:00:00Z')
    expect(conflicts).toHaveLength(1)
    expect(conflicts[0]!.comment_id).toBe('402')
    expect(conflicts[0]!.cancels_recommendation).toBe(true)

    // Non-receipt comments carrying "(owner-chatgpt)" without Owner words are not trusted as owner-authored
    expect(classifyOwnerSource('owner-chatgpt', 'Worker relay posted via Tin Star (owner-chatgpt)')).toBe('unknown')
    expect(classifyOwnerSource('owner-chatgpt', 'Accept Review via Tin Star (owner-chatgpt)\nReason: Verified')).toBe('owner-chatgpt')
    expect(classifyOwnerSource('owner-chatgpt', 'Answer Decision (D1) via Tin Star (owner-chatgpt)\nOwner words: Proceed')).toBe('owner-chatgpt')
  })

  it('evaluates relayed owner records into counts, contradicted, no_quote, or no_date and skips status-only notes', () => {
    const dated = {
      id: '10',
      created_at: '2026-01-05T09:00:00Z',
      author_id: 'worker-alex',
      body: 'Answer Decision (D1) via Tin Star (worker-alex)\nChosen option: A\nOwner words: Accept staging check.',
    }
    const normalWorker = {
      id: '11',
      created_at: '2026-01-05T10:00:00Z',
      author_id: 'worker-alex',
      body: 'Submit for Review via Tin Star (worker-alex)\nEvidence: https://demo.example.com/11',
    }
    const extracted = extractRelayedOwnerAnswers([dated, normalWorker])
    expect(extracted).toHaveLength(1)
    expect(evaluateRelayedOwnerAnswer(extracted[0]!, [dated, normalWorker])).toEqual({ status: 'counts' })

    const laterContradiction = {
      id: '12',
      created_at: '2026-01-06T08:00:00Z',
      author_id: 'owner-chatgpt',
      body: 'Answer Decision (D1) via Tin Star (owner-chatgpt)\nChosen option: B\nOwner words: Require live check.',
    }
    expect(evaluateRelayedOwnerAnswer(extracted[0]!, [dated, normalWorker, laterContradiction])).toMatchObject({
      status: 'contradicted',
      otherText: 'Require live check.',
    })

    const noDate = { ...dated, id: '13', created_at: '' }
    const [noDateRec] = extractRelayedOwnerAnswers([noDate])
    expect(evaluateRelayedOwnerAnswer(noDateRec!, [])).toEqual({ status: 'no_date' })

    const noQuote = {
      id: '14',
      created_at: '2026-01-05T09:00:00Z',
      author_id: 'worker-alex',
      body: 'Answer Decision (D1) via Tin Star (worker-alex)\nChosen option: A - Accept staging check',
    }
    const [noQuoteRec] = extractRelayedOwnerAnswers([noQuote])
    expect(evaluateRelayedOwnerAnswer(noQuoteRec!, [])).toEqual({ status: 'no_quote' })

    const statusOnly = [
      { id: '15', created_at: '2026-01-05T09:00:00Z', author_id: 'worker-alex', body: 'answered by worker-alex' },
      { id: '16', created_at: '2026-01-05T09:00:00Z', author_id: 'worker-alex', body: 'D1 withdrawn by worker-alex' },
      { id: '17', created_at: '2026-01-05T09:00:00Z', author_id: 'worker-alex', body: 'Answer Decision (D1) via Tin Star (worker-alex)\nReason: settled by worker-alex' },
    ]
    expect(extractRelayedOwnerAnswers(statusOnly)).toEqual([])
  })
})

describe('versioned playbook governance', () => {
  it('never allows one-time waivers or unconfirmed exceptions to grant future authority', () => {
    let store = seedDefaultPlaybook()
    store = recordOneTimeWaiver(store, {
      id: 'waiver-demo-4',
      productScope: 'demo-area',
      effectiveFrom: '2026-12-17T11:00:00Z',
      summary: 'One-time legacy browser waiver on DEMO-4',
      guidance: 'Does not apply to future builds.',
      sourceLinks: ['https://demo.example.com/browse/DEMO-4#402'],
    })

    // Waivers never appear as standing rules in retrieval
    const lessons = retrievePlaybookLessons(store, {
      productScope: 'demo-area',
      text: 'legacy browser waiver',
      asOf: '2026-12-22T00:00:00Z',
    })
    expect(lessons.some(l => l.id === 'waiver-demo-4')).toBe(false)

    // Waivers cannot be promoted directly into standing rules
    expect(() =>
      promoteExceptionToRule(store, 'waiver-demo-4', {
        confirmedBy: 'owner:demo-owner',
        confirmedAt: '2026-12-18T00:00:00Z',
        sourceLink: 'https://demo.example.com/browse/DEMO-4#405',
      }),
    ).toThrow(PlaybookAuthorityError)

    // Exception candidates require non-Inspector owner confirmation to become rules
    store = proposeExceptionCandidate(store, {
      id: 'exc-demo-staging',
      productScope: 'demo-area',
      effectiveFrom: '2026-12-18T00:00:00Z',
      summary: 'Allow local mock for billing webhook in non-prod builds',
      guidance: 'Use local mock receiver only when sandbox webhook is offline.',
      sourceLinks: ['https://demo.example.com/browse/DEMO-10'],
      keywords: ['staging', 'webhook'],
    })
    expect(
      retrievePlaybookLessons(store, {
        productScope: 'demo-area',
        text: 'staging webhook',
        asOf: '2026-12-22T00:00:00Z',
      }).some(l => l.id === 'exc-demo-staging'),
    ).toBe(false)

    // Self-confirmation by Inspector is rejected
    expect(() =>
      promoteExceptionToRule(store, 'exc-demo-staging', {
        confirmedBy: 'inspector:review-bot',
        confirmedAt: '2026-12-19T00:00:00Z',
        sourceLink: 'https://demo.example.com/browse/DEMO-10',
      }),
    ).toThrow(PlaybookAuthorityError)

    // Explicit owner confirmation activates version 2 rule
    store = promoteExceptionToRule(store, 'exc-demo-staging', {
      confirmedBy: 'owner:demo-owner',
      confirmedAt: '2026-12-19T00:00:00Z',
      sourceLink: 'https://demo.example.com/browse/DEMO-10#901',
    })
    expect(
      retrievePlaybookLessons(store, {
        productScope: 'demo-area',
        text: 'staging webhook',
        asOf: '2026-12-20T00:00:00Z',
      }).some(l => l.id === 'exc-demo-staging' && l.version === 2),
    ).toBe(true)

    // As-of query before effectiveFrom must not leak future rules
    expect(
      retrievePlaybookLessons(store, {
        productScope: 'demo-area',
        text: 'staging webhook',
        asOf: '2026-12-18T12:00:00Z',
      }).some(l => l.id === 'exc-demo-staging'),
    ).toBe(false)

    // Retirement removes rule from active retrieval
    store = retirePlaybookEntry(store, 'exc-demo-staging', 'Partner sandbox restored', '2026-12-21T00:00:00Z')
    expect(retrievePlaybookLessons(store, {
      productScope: 'demo-area', text: 'staging webhook', asOf: '2026-12-20T23:59:59Z',
    }).some(l => l.id === 'exc-demo-staging')).toBe(true)
    expect(
      retrievePlaybookLessons(store, {
        productScope: 'demo-area',
        text: 'staging webhook',
        asOf: '2026-12-22T00:00:00Z',
      }).some(l => l.id === 'exc-demo-staging'),
    ).toBe(false)
  })

  it('surfaces active conflicts between playbook entries', () => {
    const store = seedDefaultPlaybook()
    store.entries[0]!.conflictsWith = [store.entries[1]!.id]
    const conflicts = findPlaybookConflicts(store)
    expect(conflicts).toHaveLength(1)
  })
})
