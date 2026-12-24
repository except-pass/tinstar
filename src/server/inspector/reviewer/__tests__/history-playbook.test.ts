import { describe, expect, it } from 'vitest'
import {
  classifyOwnerSource,
  detectConflictingComments,
  evaluateRelayedOwnerAnswer,
  extractRecordedOwnerDecisions,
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
    expect(owner?.asOfInput.cardOwner).toBe('owner:demo-owner')
    expect(owner?.reconstructable).toBe(true)
    expect(relay).toMatchObject({ excluded: true, reconstructable: false })
  })

  it.each(['Accept Review', 'Accept Final'])('preserves the review page verb %s in history and inventory', verb => {
    const card = makeDemoCard('DEMO-1', {}, [{ id: '1', created_at: '2026-01-02T12:00:00Z',
      body: 'Accepted on the review page.\n' + verb + '\n(pkt-1)\nvia Tin Star (tinsnips-owner:demo)' }])
    expect(reconstructReviewEpisodes(card)[0]?.groundTruth?.action).toBe(verb)
    expect(inventoryOwnerSources([card])[0]?.action).toBe(verb)
  })

  it('never takes the test identity for the owner', () => {
    const notes = (actor: string) => makeDemoCard('DEMO-1', {}, ['Accept Final', 'Accept Review', 'Reject Review'].map((verb, index) => ({
      id: String(index + 1), created_at: `2026-01-0${index + 2}T12:00:00.000Z`,
      body: `${verb} via Tin Star (${actor})\nReason: Sample\nOwner: stop this card.\nOwner said on 2026-01-02: "Please reject the blue lamp."`,
    })))
    const test = notes('tinsnips-test:sample')
    expect(reconstructReviewEpisodes(test)).toEqual([])
    expect(inventoryOwnerSources([test])).toEqual([])
    expect(extractRelayedOwnerAnswers(test.comments!)).toEqual([])
    // The same notes from another actor are decisions, so the check above is not empty by accident.
    expect(reconstructReviewEpisodes(notes('tinsnips-owner:demo'))).toHaveLength(3)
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

    const laterMateContradiction = {
      id: '12',
      created_at: '2026-01-06T08:00:00Z',
      author_id: 'worker-bob',
      body: 'Answer Decision (D1) via Tin Star (worker-bob)\nChosen option: B\nOwner words: Require live check.',
    }
    expect(evaluateRelayedOwnerAnswer(extracted[0]!, [dated, normalWorker, laterMateContradiction])).toMatchObject({
      status: 'contradicted',
      otherText: 'Require live check.',
    })

    const laterOwnerReplacement = {
      id: '12b',
      created_at: '2026-01-06T09:00:00Z',
      author_id: 'shared-service',
      body: 'Answer Decision (D1) via Tin Star (owner-chatgpt)\nChosen option: B\nOwner words: Require live check.',
    }
    expect(evaluateRelayedOwnerAnswer(extracted[0]!, [dated, normalWorker, laterOwnerReplacement])).toEqual({
      status: 'replaced',
      replacedByDate: '2026-01-06',
      replacedByNumber: 'D1',
    })

    const tied = [dated, { ...laterMateContradiction, id: '12b', created_at: dated.created_at }]
    const [first, second] = extractRelayedOwnerAnswers(tied)
    expect(evaluateRelayedOwnerAnswer(first!, tied).status).toBe('contradicted')
    expect(evaluateRelayedOwnerAnswer(second!, tied).status).toBe('counts')
    const resolved = [...tied, { ...laterOwnerReplacement, id: '13b' }]
    for (const item of extractRelayedOwnerAnswers(resolved)) {
      expect(evaluateRelayedOwnerAnswer(item, resolved).status).toBe('replaced')
    }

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

    // Owner's own channel with Answer Decision header and no "Owner words:" line still counts as owner-chatgpt
    const ownerNoWordsHeader = {
      id: '18',
      created_at: '2026-01-05T11:00:00Z',
      author_id: 'shared-service',
      body: 'Answer Decision (D3) via Tin Star (owner-chatgpt)\nD3: the owner reports the key is installed',
    }
    expect(classifyOwnerSource('owner-chatgpt', ownerNoWordsHeader.body)).toBe('owner-chatgpt')
    expect(extractRecordedOwnerDecisions([ownerNoWordsHeader])).toEqual([{
      number: 'D3',
      date: '2026-01-05T11:00:00Z',
      chosen_option: null,
      owner_words: 'D3: the owner reports the key is installed',
      comment_id: '18',
    }])
    expect(extractRelayedOwnerAnswers([ownerNoWordsHeader])).toEqual([])
  })

  it.each([false, true])('checks withdrawals alongside unrelated quotes in either order (quote first: %s)', quoteFirst => {
    const original = { id: '1', created_at: '2026-01-05', author_id: 'Alex', body: 'Owner answer to D1: "Accept staging proxy log."' }
    const quote = 'Owner answer to D2: "Keep CSV header."'
    const withdrawal = 'D1 withdrawn: require live check instead.'
    const summary = {
      id: '2', created_at: '2026-01-06', author_id: 'Sam',
      body: (quoteFirst ? [quote, withdrawal] : [withdrawal, quote]).join('\n'),
    }
    const comments = [original, summary]
    const [first, second] = extractRelayedOwnerAnswers(comments)
    expect(evaluateRelayedOwnerAnswer(first!, comments)).toMatchObject({
      status: 'contradicted', otherText: withdrawal, otherCommentId: '2',
    })
    expect(evaluateRelayedOwnerAnswer(second!, comments).status).toBe('counts')
    expect(evaluateRelayedOwnerAnswer(first!, [...comments, {
      id: '3', created_at: '2026-01-07', body: 'Answer Decision (D1) via Tin Star (owner-chatgpt)\nOwner words: Require live check.',
    }]).status).toBe('replaced')
  })

  it.each(['D1 on DEMO-1', 'D1 of DEMO-1', 'd1 FoR DEMO-1', 'DEMO-1 DeCiSiOn d1', 'stage-1 d1 ON DEMO-1'])(
    'scopes owner replacements and withdrawals to %s', ref => {
      const options = { cardKey: 'DEMO-2' }
      const read = (name: string) => extractRelayedOwnerAnswers([{
        id: '1', created_at: '2026-01-05', author_id: 'Alex', body: `Owner answer to ${name}: "Accept staging proxy log."`,
      }], options)[0]!
      const local = read('D1')
      const external = read(ref)
      expect(external.decision_card).toBe('DEMO-1')
      const later = { id: '2', created_at: '2026-01-06', author_id: 'Sam' }
      const owner = { ...later, body: `Answer Decision (D2) via Tin Star (owner-chatgpt)\nOwner words: For ${ref}, use option B.` }
      const withdrawal = { ...later, body: `${ref} withdrawn: require live check.` }
      const relay = { ...later, body: `Owner answer to D2: "Withdraw ${ref} and stop using the staging proxy log."` }
      for (const comment of [owner, withdrawal, relay]) {
        expect(evaluateRelayedOwnerAnswer(local, [comment], options).status).toBe('counts')
        expect(evaluateRelayedOwnerAnswer(external, [comment], options).status).toBe(comment === owner ? 'replaced' : 'contradicted')
      }
    },
  )

  it.each(['D1 for phase-2', 'stage-1 d1', 'd1 ON stage-2', 'D1 of tier-1', 'pr-42 decision D1', 'D1 for demo-1'])(
    'keeps %s on the current card during extraction, withdrawal and replacement', ref => {
      const options = { cardKey: 'DEMO-2' }
      const original = { id: '1', created_at: '2026-01-05', author_id: 'Alex', body: `Owner answer to ${ref}: "Accept staging proxy log."` }
      const [record] = extractRelayedOwnerAnswers([original], options)
      expect(record).toMatchObject({ decision_id: 'D1', decision_card: null })
      const evaluate = (body: string) => evaluateRelayedOwnerAnswer(record!, [
        original, { id: '2', created_at: '2026-01-06', author_id: 'Sam', body },
      ], options)
      const withdrawal = `${ref} withdrawn: require live check instead.`
      expect(evaluate(`Owner answer to D2: "Keep CSV header."\n${withdrawal}`)).toMatchObject({
        status: 'contradicted', otherText: withdrawal,
      })
      expect(evaluate(`Owner answer to D2: "Withdraw ${ref}."`).status).toBe('contradicted')
      expect(evaluate(`Answer Decision (D2) via Tin Star (owner-chatgpt)\nOwner words: For ${ref}, require live check.`).status).toBe('replaced')
      expect(evaluate('Owner answer to DEMO-2 D1: "Require live check."').status).toBe('contradicted')
    },
  )

  it('recognizes quoted chat/receipt forms, custom owner names, sentence dates/decisions, and rejects non-owner or negated quotes', () => {
    const multiReceipt = {
      id: '20',
      created_at: '2026-01-08T15:00:00Z',
      author_id: 'shared-service',
      body: [
        'Submit for Review via Tin Star (worker-coordinator)',
        'Reason: Owner answer to D9 (2026-01-05, in chat): "dev only is ok". = A: the worker creates the dev bundle.',
        'Owner answer to DEMO-1 D1 (2026-01-05, in chat): "A, the second one". Moved from backlog.',
        'Owner update (2026-01-05, via the coordinator), verbatim: "the key is ready. copy it as needed."',
        'The owner (via the coordinator, 2026-01-05): "use the sandbox endpoint."',
        'The owner gave the direct OK in the operator\'s chat on Jan 5, 2026 at 9:20 PM EST ("Yes remove the 4").',
        'The owner\'s direct approval in chat at 3:46 PM ET: "Yes, go ahead and remove fallback"',
        'The owner\'s Jan 5 12:35 PM ET instruction ("merge these all")',
        'OWNER DIRECTIVE - supersedes D9 for staging: \'finish all the other sites.\'',
      ].join('\n'),
    }
    const records = extractRelayedOwnerAnswers([multiReceipt])
    expect(records.map(r => ({ quote: r.raw_quote, decision: r.decision_id, date: r.date.slice(0, 10) }))).toEqual([
      { quote: 'dev only is ok', decision: 'D9', date: '2026-01-05' },
      { quote: 'A, the second one', decision: 'D1', date: '2026-01-05' },
      { quote: 'the key is ready. copy it as needed.', decision: null, date: '2026-01-05' },
      { quote: 'use the sandbox endpoint.', decision: null, date: '2026-01-05' },
      { quote: 'Yes remove the 4', decision: null, date: '2026-01-05' },
      { quote: 'Yes, go ahead and remove fallback', decision: null, date: '2026-01-08' },
      { quote: 'merge these all', decision: null, date: '2026-01-05' },
      { quote: 'finish all the other sites.', decision: 'D9', date: '2026-01-08' },
    ])

    expect(evaluateRelayedOwnerAnswer(records[0]!, [multiReceipt])).toMatchObject({
      status: 'contradicted', otherText: 'finish all the other sites.',
    })
    expect(evaluateRelayedOwnerAnswer(records.at(-1)!, [multiReceipt]).status).toBe('counts')

    // Custom owner name from card input and curly quotes
    const custom = extractRelayedOwnerAnswers([{
      id: '21',
      created_at: '2026-01-08T15:00:00Z',
      author_id: 'worker-sam',
      body: 'Jordan Taylor (2026-01-05, in chat): “Accept staging proxy log.”',
    }], { ownerName: 'owner:Jordan Taylor' })
    expect(custom).toHaveLength(1)
    expect(custom[0]).toMatchObject({ raw_quote: 'Accept staging proxy log.', date: '2026-01-05' })

    // Negative cases that must NEVER match
    const negatives = extractRelayedOwnerAnswers([{
      id: '22',
      created_at: '2026-01-08T15:00:00Z',
      author_id: 'worker-sam',
      body: [
        'We checked the owner\'s "everything" list.',
        'There have been four "no reply" events this week.',
        'The owner asked what "ready" means.',
        'The owner did not say "dev only is ok".',
        'We asked the owner "is dev only ok?"',
        'The owner should say "dev only is ok".',
      ].join('\n'),
    }])
    expect(negatives).toEqual([])
  })

  it('takes dates and decision references from attribution and ignores trailing bullets', () => {
    const read = (body: string, author_id = 'Wolfgang', created_at = '') =>
      extractRelayedOwnerAnswers([{ id: '1', body, author_id, created_at }])[0]!
    const receipt = 'Answer Decision (D1) via Tin Star (worker-sam)\nOwner words: Keep waiver until 2026-06-30.'
    expect(evaluateRelayedOwnerAnswer(read(receipt), []).status).toBe('no_date')
    expect(read(receipt, 'Sam', '2026-01-02').date).toBe('2026-01-02')
    expect(read('Owner said (2026-01-05): Accept proxy log').date).toBe('2026-01-05')
    expect(read('Owner answered (DEMO-1 D1): Accept proxy log')).toMatchObject({ decision_card: 'DEMO-1', decision_id: 'D1' })
    expect(read('The owner said "dev only is ok" in chat on 2026-01-05.').date).toBe('2026-01-05')
    const line = 'Owner answered: "Accept staging log" for D1.\n- Passed'
    expect(read(line)).toMatchObject({ decision_id: 'D1', recorder: 'Wolfgang' })
    expect(read(line, 'worker01').recorder).toBe('worker01')
    expect(read(line, 'U12345678').recorder).toBe('a mate')
  })

  it('never exposes raw account ids as recorder and falls back to mate name from text or "a mate"', () => {
    const rawId = '712020:1a2b3c4d-5e6f-7890-abcd-ef1234567890'
    const rawHex = '5e4b2c1a9f8e7d0012345678'
    const records = extractRelayedOwnerAnswers([
      {
        id: '31',
        created_at: '2026-01-05T10:00:00Z',
        author_id: rawId,
        body: 'Owner said: "Accept the staging run log."',
      },
      {
        id: '32',
        created_at: '2026-01-05T11:00:00Z',
        author_id: rawHex,
        body: 'Recorded by Maya: Owner said: "Waive legacy check on dev."',
      },
      {
        id: '33',
        created_at: '2026-01-06T09:00:00Z',
        author_id: rawId,
        body: 'Owner said (recorded by Sam): "Run full mobile check before release."',
      },
    ])
    expect(records.map(r => r.recorder)).toEqual(['a mate', 'Maya', 'Sam'])

    const contradicted = evaluateRelayedOwnerAnswer(records[0]!, [
      {
        id: '31',
        created_at: '2026-01-05T10:00:00Z',
        author_id: rawId,
        body: 'Owner said: "Accept the staging run log."',
      },
      {
        id: '34',
        created_at: '2026-01-06T12:00:00Z',
        author_id: rawHex,
        body: 'Owner said: "Do not accept the staging run log; run prod check."',
      },
    ])
    expect(contradicted.status).toBe('contradicted')
    if (contradicted.status === 'contradicted') {
      expect(contradicted.otherRecorder).toBe('a mate')
      expect(contradicted.otherRecorder).not.toContain(rawHex)
    }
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
