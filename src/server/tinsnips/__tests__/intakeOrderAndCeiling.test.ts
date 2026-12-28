import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { NO_CRITERIA_ID, type ReviewPacket, type ReviewerVerdictRef } from '../../../shared/reviewPacket'
import type { TinsnipsQueueAnswer } from '../../../shared/tinsnipsApi'
import type { JiraWork } from '../../reconciliation/jiraWork'
import { TinsnipsApi } from '../api'
import { evaluateBulkRule, secondLookPassed } from '../bulkRule'
import { loadTinsnipsConfigSync, tinsnipsConfigSchema } from '../config'
import { IntakeWorker, TOO_LONG_FOLLOW_UP_REASON, measureFirstCheckReviewMaterialChars } from '../intake'
import { buildQueueAnswer } from '../queue'
import { runSecondLook, type SecondLookResult } from '../secondLook'
import { MemoryCardSource, type CardSource } from '../source'
import { TinsnipsStore, intakeVersionKey } from '../store'

const tempDirs: string[] = []
function makeRoot(config?: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), 'tinsnips-order-ceiling-'))
  tempDirs.push(dir)
  if (config) {
    writeFileSync(join(dir, 'config.json'), JSON.stringify(config, null, 2), 'utf8')
  }
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

// Minimal valid 1x1 PNG (67 bytes) so openSecondLookProof treats it as an opened picture without scaling.
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)

function makePacket(overrides: Partial<ReviewPacket> = {}): ReviewPacket {
  return {
    schema: 'tinstar.review-packet.v1',
    card_key: 'DEMO-951',
    card_title: 'Verify newest first and review size ceiling',
    review_cycle_id: 'rc-951-1',
    contract_version: null,
    build: { kind: 'app', revision: 'rev-951', url: null },
    packet_version: 'pkt-951-1',
    assembled_at: '2026-12-27T10:00:00Z',
    import_kind: 'live',
    related_cards: [],
    plan: [
      {
        criterion_id: 'AC-01',
        source_kind: 'listed' as const,
        outcome: { given: 'Card ready', when: 'Checked', expect: 'Passes check', fails_if: 'Fails check' },
        method: 'independent_check',
        setup: { environment: 'isolated', role: 'inspector', data: 'sample', equipment: 'read-only', steps: ['Check'] },
        proof_required: 'Screenshot or log',
        reviewer: 'inspector:gpt-6.3-astra',
        owner_reserved: null,
        release_checks: [],
      },
    ],
    evidence: [
      {
        evidence_id: 'ev-1',
        criterion_ids: ['AC-01'],
        role: 'inspector',
        environment: 'isolated',
        reported_by: 'inspector:gpt-6.3-astra',
        captured_at: '2026-12-27T10:05:00Z',
        build_revision: 'rev-951',
        source: { kind: 'jira_attachment', id: 'ev-1-1', url: null },
        access: { status: 'available', reason: null },
        media: [{ kind: 'image', url: 'https://example.invalid/att-1.png', caption: 'verified.png' }],
      },
    ],
    findings: [
      {
        criterion_id: 'AC-01',
        state: 'pass',
        basis: 'independent',
        verifier: 'inspector:gpt-6.3-astra',
        checked_at: '2026-12-27T10:06:00Z',
        evidence_ids: ['ev-1'],
        note: 'Verified cleanly.',
      },
    ],
    recommendation: {
      action: 'accept',
      destination: 'Done',
      eligible: true,
      blockers: [],
      remaining_question: null,
      intent: 'Verified cleanly.',
      unmet_criterion_ids: [],
    },
    tin_snip: null,
    owner_choice: null,
    playback_position_s: 0,
    evidence_requests: [],
    comment_marks: [{ id: 'c1', at: '2026-12-27T09:00:00Z', hash: 'h1' }],
    coverage_notes: { comments_complete: true, attachments_status: 'available' },
    ...overrides,
  }
}

function makePlaceholderPacket(overrides: Partial<ReviewPacket> = {}): ReviewPacket {
  return makePacket({
    import_kind: 'inferred',
    evidence: [],
    findings: [],
    plan: [
      {
        criterion_id: NO_CRITERIA_ID,
        source_kind: 'placeholder',
        outcome: { given: 'Card ready', when: 'Planned', expect: 'Extract criteria', fails_if: 'Unclear' },
        method: 'inferred_review',
        setup: { environment: 'isolated', role: 'inspector', data: 'sample', equipment: 'read-only', steps: [] },
        proof_required: 'Check description',
        reviewer: 'inspector:gpt-6.3-astra',
        owner_reserved: null,
        release_checks: [],
      },
    ],
    ...overrides,
  })
}

function makeVerdict(packet: ReviewPacket): ReviewerVerdictRef {
  return {
    schema: 'tinstar.inspector-verdict.v1',
    plan: packet.plan,
    card_key: packet.card_key,
    review_cycle_id: packet.review_cycle_id,
    packet_version: packet.packet_version,
    text_version: packet.card_title,
    comments_read: packet.comment_marks,
    recommendation: packet.recommendation,
    findings: packet.plan.map(c => ({
      criterion_id: c.criterion_id,
      state: 'pass',
      basis: 'independent',
      verifier: 'inspector:gpt-6.3-astra',
      checked_at: '2026-12-27T10:10:00Z',
      evidence_ids: packet.evidence[0] ? [packet.evidence[0].evidence_id] : [],
      note: 'Verified.',
    })),
    doubt: false,
    open_question: null,
    topic: 'Intake queue',
    line: 'Queue ordering and size limits behave as configured.',
    card_kind: 'simple',
    logged_at: '2026-12-27T10:10:00Z',
    model: 'gpt-6.3-astra',
    sandbox: 'read-only',
  } as unknown as ReviewerVerdictRef
}

function invokeApi(api: TinsnipsApi, method: string, path: string) {
  const req = new Readable({ read() { this.push(null) } }) as unknown as IncomingMessage
  req.method = method
  req.url = path
  ;(req as unknown as { socket: { remoteAddress: string } }).socket = { remoteAddress: '127.0.0.1' }
  req.headers = {
    'x-tinstar-ui': '1',
    'tailscale-user-login': 'owner@example.ts.net',
    'x-forwarded-for': '192.0.2.10',
  }
  return new Promise<{ status: number; json: Record<string, unknown> }>((resolve, reject) => {
    let status = 200
    let chunks = ''
    const res = {
      destroyed: false,
      writeHead(code: number) { status = code; return res },
      setHeader() { return res },
      end(data?: string | Buffer) {
        if (data) chunks += String(data)
        try {
          resolve({ status, json: chunks ? JSON.parse(chunks) as Record<string, unknown> : {} })
        } catch (err) {
          reject(err)
        }
      },
      on() { return res },
      off() { return res },
    } as unknown as ServerResponse
    void api.handle(req, res).catch(reject)
  })
}

function fakeTargetWork(): JiraWork {
  return {
    get: async () => ({ outcome: 'unavailable', card: null, error: 'none' }),
    listAttachments: async () => [],
    statusHistory: async () => null,
    transition: async () => ({ outcome: 'saved', card: {}, receiptId: 'rec-1' }),
    repairTransitionAudit: async () => ({ outcome: 'not-saved', message: 'not needed' }),
  } as unknown as JiraWork
}

describe('TinSnips intake newest-first order and review_size_ceiling', () => {
  it('claims newest last_edited first among equal-priority jobs, keeps higher priority first, and puts jobs without last_edited last', () => {
    const dir = makeRoot()
    const store = new TinsnipsStore(join(dir, 'order.sqlite'))

    const enqueueAndComplete = (key: string, priority: number, lastEdited: string | null, createdAt: string) => {
      store.enqueueIntakeJob({
        version_key: `vk-${key}`,
        card_key: key,
        review_cycle_id: `rc-${key}`,
        packet_version: `pkt-${key}`,
        text_version: `tv-${key}`,
        comments_hash: `ch-${key}`,
        last_edited: lastEdited,
        priority,
        nowIso: createdAt,
      })
    }

    // Same priority: older created earlier, newer created later, missing last_edited created earliest.
    enqueueAndComplete('DEMO-NONE', 0, null, '2026-12-27T10:00:00Z')
    enqueueAndComplete('DEMO-OLD', 0, '2026-12-25T10:00:00Z', '2026-12-27T10:01:00Z')
    enqueueAndComplete('DEMO-NEW', 0, '2026-12-27T09:00:00Z', '2026-12-27T10:02:00Z')
    // Tie-break on equal priority + equal last_edited: earlier created_at/rowid wins.
    enqueueAndComplete('DEMO-TIE-2', 0, '2026-12-26T10:00:00Z', '2026-12-27T10:04:00Z')
    enqueueAndComplete('DEMO-TIE-1', 0, '2026-12-26T10:00:00Z', '2026-12-27T10:03:00Z')
    // Higher priority with older/missing last_edited still wins first.
    enqueueAndComplete('DEMO-PRIO-LOW-EDITED', 1, '2026-12-20T00:00:00Z', '2026-12-27T10:05:00Z')
    enqueueAndComplete('DEMO-PRIO-HIGH-NONE', 2, null, '2026-12-27T10:06:00Z')

    const claimOrder: string[] = []
    for (;;) {
      const claimed = store.claimNextIntakeJob('2026-12-27T10:10:00Z')
      if (!claimed) break
      claimOrder.push(claimed.card_key)
      store.cancelIntakeJob(claimed.version_key, '2026-12-27T10:10:00Z')
    }

    expect(claimOrder).toEqual([
      'DEMO-PRIO-HIGH-NONE',
      'DEMO-PRIO-LOW-EDITED',
      'DEMO-NEW',
      'DEMO-TIE-1',
      'DEMO-TIE-2',
      'DEMO-OLD',
      'DEMO-NONE',
    ])
    store.close()
  })

  it.each(['title', 'free_text', 'placeholder', 'inspector_found'] as const)('returns a %s-only card before either check until criteria are listed', async source_kind => {
    const root = makeRoot()
    const store = new TinsnipsStore(join(root, 'review.sqlite'))
    const packet = makePlaceholderPacket()
    packet.plan[0]!.source_kind = source_kind
    if (source_kind !== 'placeholder') packet.plan[0]!.criterion_id = 'F1'
    const source = new MemoryCardSource('live', [packet], null, {}, { 'DEMO-951:ev-1-1': TINY_PNG })
    const calls: string[] = []
    const worker = new IntakeWorker(source, store, {
      root, reviewsPerHour: 1,
      invokePlanner: async () => { calls.push('plan'); throw new Error('Unexpected planning call') },
      runInspector: async (_source, _target, current) => { calls.push('first'); return makeVerdict(current) },
      invokeSecondLook: async () => {
        calls.push('second')
        return { criteria: [{ criterion_id: 'AC-01', confirmed: true, note: 'OK' }], line_supported: true, line_concern: null, concerns: [], summary: 'OK' }
      },
    })
    const observe = async () => {
      worker.observeListed((await source.listReviewCards()).targets)
      await worker.waitForIdle()
    }
    try {
      await observe()
      expect(calls).toEqual([])
      expect(store.nextHourlySlotAt(1)).toBeNull()
      expect(store.followUps()).toMatchObject([{ kind: 'no_criteria', reason: 'no acceptance criteria on the card: please add the list, then it is checked' }])
      const queue = await buildQueueAnswer({ source, store, root, liveActions: false, intakeEnabled: true })
      expect(queue.cards).toEqual([])
      source.replace([makePacket({ packet_version: 'with-list' })])
      await observe()
      expect(calls).toEqual(['first', 'second'])
      expect(store.followUps()).toEqual([])
      const updated = await buildQueueAnswer({ source, store, root, liveActions: false, intakeEnabled: true })
      expect(updated.cards).toMatchObject([{ card_key: packet.card_key, eligible: true }])
    } finally {
      worker.stop()
      store.close()
    }
  })

  it('orders earlier results with changed cards before new cards across restarts', async () => {
    const root = makeRoot()
    const path = join(root, 'review.sqlite')
    const old = makePacket()
    const empty = makePlaceholderPacket({ card_key: 'DEMO-EMPTY' })
    const fresh = makePacket({ card_key: 'DEMO-NEW' })
    const changed = makePacket({ card_key: 'DEMO-CHANGED' })
    const source = new MemoryCardSource('live', [fresh, old, empty, changed], null, {}, {
      'DEMO-CHANGED:ev-1-1': TINY_PNG,
      'DEMO-951:ev-1-1': TINY_PNG, 'DEMO-NEW:ev-1-1': TINY_PNG,
    })
    const targets = (await source.listReviewCards()).targets.map(target => ({
      ...target, lastEdited: target.key === fresh.card_key ? '2026-12-27T13:00:00Z'
        : target.key === changed.card_key ? '2026-12-27T12:00:00Z' : '2026-12-27T10:00:00Z',
    }))
    const earlier = new TinsnipsStore(path)
    for (const packet of [empty, old]) {
      // The previous version key was the bare packet digest.
      const versionKey = intakeVersionKey(packet).slice(-64)
      earlier.enqueueIntakeJob({
        version_key: versionKey, card_key: packet.card_key, review_cycle_id: packet.review_cycle_id,
        packet_version: packet.packet_version, text_version: packet.card_title, comments_hash: 'original',
      })
      earlier.saveIntakeSeen({ cardKey: packet.card_key, lastEdited: '2026-12-27T10:00:00Z', versionKey })
      earlier.completeIntakeResult({ versionKey, packet, verdict: makeVerdict(packet), secondLook: null, inspectorTokens: null })
      expect(earlier.intakeVerdictForPacket(packet)).toBeNull()
      expect(earlier.latestVerdict(packet.card_key, undefined, true)).toBeNull()
    }
    earlier.saveIntakeSeen({ cardKey: changed.card_key, lastEdited: '2026-12-27T09:00:00Z', versionKey: 'previous' })
    earlier.close()
    const checked: string[] = []
    const start = async (hour: number) => {
      const store = new TinsnipsStore(path)
      const worker = new IntakeWorker(source, store, {
        root, reviewsPerHour: 1, now: () => Date.UTC(2026, 11, 27, hour),
        runInspector: async (_source, _target, current) => { checked.push(current.card_key); return makeVerdict(current) },
        invokeSecondLook: async () => ({
          criteria: [{ criterion_id: 'AC-01', confirmed: true, note: 'OK' }], line_supported: true, line_concern: null, concerns: [], summary: 'OK',
        }),
      })
      try {
        worker.observeListed(targets)
        await worker.waitForIdle()
        expect(store.intakeVerdict(intakeVersionKey(old).slice(-64))).not.toBeNull()
        return store.followUps()
      } finally {
        worker.stop()
        store.close()
      }
    }
    await start(14)
    expect(checked).toEqual([changed.card_key])
    await start(14)
    expect(checked).toEqual([changed.card_key])
    await start(16)
    expect(checked).toEqual([changed.card_key, old.card_key])
    expect(await start(18)).toMatchObject([{ card_key: empty.card_key, kind: 'no_criteria' }])
    await start(20)
    expect(checked).toEqual([changed.card_key, old.card_key, fresh.card_key])
  })

  it('defaults missing or invalid ceilings to 120000 and accepts positive integers', () => {
    expect(loadTinsnipsConfigSync(makeRoot()).reviewSizeCeiling).toBe(120_000)
    expect(loadTinsnipsConfigSync(makeRoot({ tinsnips: { review_size_ceiling: 15_000 } })).reviewSizeCeiling).toBe(15_000)
    for (const review_size_ceiling of [-1, 1.5, 'invalid']) {
      expect(tinsnipsConfigSchema.parse({ review_size_ceiling, intake: true })).toMatchObject({
        review_size_ceiling: 120_000, intake: true,
      })
    }
  })

  it('sends cards above the ceiling straight to follow-up too_long with no model or planning call and hides them from the page', async () => {
    const dir = makeRoot({
      ask: { ownerLogins: ['owner@example.ts.net'] },
      tinsnips: { intake: true, reviews_per_hour: 50, review_size_ceiling: 3_800 },
    })
    const store = new TinsnipsStore(join(dir, 'live.sqlite'))
    const isoStore = new TinsnipsStore(join(dir, 'iso.sqlite'))

    // Case 1: A listed card whose description pushes it over the ceiling.
    const longPkt = makePacket({
      card_key: 'DEMO-951',
      packet_version: 'pkt-951-1',
    })
    // Case 2: Card that was previously reviewed and shown, then edited to exceed ceiling via text attachment + picture (2,000).
    const prevPkt = makePacket({ card_key: 'DEMO-952', packet_version: 'pkt-952-1' })
    const editOverPkt = makePacket({
      card_key: 'DEMO-952',
      packet_version: 'pkt-952-2',
      evidence: [
        {
          evidence_id: 'ev-pic',
          criterion_ids: ['AC-01'],
          role: 'worker',
          environment: 'isolated',
          reported_by: 'worker',
          captured_at: '2026-12-27T10:00:00Z',
          build_revision: 'rev-951',
          source: { kind: 'jira_attachment', id: 'ev-pic-1', url: null },
          access: { status: 'available', reason: null },
          media: [{ kind: 'image', url: 'pic.png', caption: 'pic.png' }],
        },
        {
          evidence_id: 'ev-txt',
          criterion_ids: ['AC-01'],
          role: 'worker',
          environment: 'isolated',
          reported_by: 'worker',
          captured_at: '2026-12-27T10:00:00Z',
          build_revision: 'rev-951',
          source: { kind: 'jira_attachment', id: 'ev-txt-1', url: null },
          access: { status: 'available', reason: null },
          media: [{ kind: 'file', url: 'log.txt', caption: 'log.txt' }],
        },
      ],
    })

    const source = new MemoryCardSource('live', [longPkt, prevPkt], null, {}, {
      'DEMO-952:ev-1-1': TINY_PNG,
      'DEMO-952:ev-pic-1': TINY_PNG,
      'DEMO-952:ev-txt-1': Buffer.from('A'.repeat(1_200), 'utf8'),
    }, {
      'DEMO-952:ev-1-1': 'image/png',
      'DEMO-952:ev-pic-1': 'image/png',
      'DEMO-952:ev-txt-1': 'text/plain',
    })
    let editStamp = '2026-12-27T10:00:00Z'
    const origList = source.listReviewCards.bind(source)
    source.listReviewCards = async () => {
      const listed = await origList()
      return {
        ...listed,
        targets: listed.targets.map(t => ({ ...t, lastEdited: editStamp })),
      }
    }
    ;(source as unknown as { jiraTarget: JiraWork }).jiraTarget = fakeTargetWork()
    ;(source as CardSource).readFacts = async target => ({
      area: 'Review',
      card_url: `https://example.invalid/browse/${target.key}`,
      parent: null,
      has_blocker: false,
    })
    ;(source as CardSource).reviewerInput = async target => ({
      record: {
        card: {
          id: target.id,
          key: target.key,
          name: target.title,
          description: target.key === 'DEMO-951' ? 'X'.repeat(4_000) : 'Short.',
        },
        comments: [],
      },
      deps: {},
    })

    let plannerCalls = 0
    let inspectorCalls = 0
    let secondLookCalls = 0

    const api = new TinsnipsApi(source, new MemoryCardSource('isolated', []), store, dir, isoStore, undefined, {
      whois: async () => ({ Node: { ComputedName: 'demo-phone', Name: 'demo-phone.sample.example.' } }),
      intake: {
        invokePlanner: async () => {
          plannerCalls++
          return { criteria: [], prompt_injection_detected: false }
        },
        invokeInspector: async () => {
          inspectorCalls++
          return {
            problem: null,
            asked_for: null,
            topic: 'Intake queue',
            line: 'Reviewed card cleanly.',
            card_kind: 'simple',
            falsifying_tests: [
              { criterion_id: 'AC-01', hypothesis: 'Fails', check_attempted: 'Checked', result: 'confirmed_true', evidence_ids: ['ev-1'], note: 'OK' },
            ],
            findings: [
              {
                criterion_id: 'AC-01', state: 'pass', basis: 'independent', evidence_ids: ['ev-1'],
                opened_proof: 'verified.png', needs_browser: false, disclosed: 'none', waiver_source: null,
                follow_up_card: null, follow_up_status: null, remaining_gap: null,
                action_beyond_owner_words: null, owner_decision_ref: null, note: 'OK',
              },
            ],
            omitted_criteria_caught: [],
            omitted_sources: [],
            proposed_action: 'accept',
            doubt: false,
            question_for: null,
            question_kind: null,
            open_question: null,
            needs_release: false,
            short_reason: 'OK',
            exact_consequence: 'Moves to Done.',
            key_question: null,
            proposed_next_action: null,
            playbook_refs_used: [],
            prompt_injection_detected: false,
          }
        },
        invokeSecondLook: async ({ cardKey }) => {
          secondLookCalls++
          return {
            criteria: [{ criterion_id: 'AC-01', confirmed: true, note: `Confirmed ${cardKey}` }],
            line_supported: true,
            line_concern: null,
            concerns: [],
            summary: 'Confirmed.',
          }
        },
      },
    })

    try {
      // First pass: DEMO-951 is over ceiling (0 model calls), DEMO-952 v1 is under ceiling (1 inspector + 1 second look).
      await api.refreshIntakeFromBoard()
      await api.intake!.waitForIdle()

      expect(plannerCalls).toBe(0)
      expect(inspectorCalls).toBe(1)
      expect(secondLookCalls).toBe(1)
      expect(store.intakeJob(intakeVersionKey(longPkt))?.state).toBe('follow_up')
      expect(store.followUps()).toMatchObject([
        {
          card_key: 'DEMO-951',
          version_key: intakeVersionKey(longPkt),
          kind: 'too_long',
          reason: TOO_LONG_FOLLOW_UP_REASON,
        },
      ])

      // Does NOT retry on wake, restart, or new UTC day.
      expect(store.resetRunningIntakeJobs('2026-12-27T11:00:00Z')).toBe(0)
      expect(store.requeueFollowUpsOnNewDay('2026-12-28', '2026-12-28T00:01:00Z')).toBe(0)
      expect(store.hasNextDayFollowUps()).toBe(false)
      await api.refreshIntakeFromBoard()
      await api.intake!.waitForIdle()
      expect(plannerCalls).toBe(0)
      expect(inspectorCalls).toBe(1)

      // Queue hides DEMO-951 and shows DEMO-952 v1; /follow-ups lists DEMO-951.
      const q1 = await invokeApi(api, 'GET', '/api/tinsnips/queue?scope=live&wait=1')
      expect(q1.status).toBe(200)
      const q1Data = q1.json.data as TinsnipsQueueAnswer
      expect(q1Data.cards.some(c => c.card_key === 'DEMO-951')).toBe(false)
      expect(q1Data.topics?.flatMap(t => t.cards).some(c => c.card_key === 'DEMO-952')).toBe(true)

      const fu1 = await invokeApi(api, 'GET', '/api/tinsnips/follow-ups')
      expect(fu1.status).toBe(200)
      expect(fu1.json.data).toEqual({
        items: [
          expect.objectContaining({
            card_key: 'DEMO-951',
            kind: 'too_long',
            reason: 'too long for the automatic check',
          }),
        ],
      })

      // Edit DEMO-952 to v2 (picture = 2,000 + attached text 1,200 + packet > 3,800) -> 0 new model calls, hidden from queue, in follow-ups!
      editStamp = '2026-12-27T10:05:00Z'
      source.replace([longPkt, editOverPkt])
      await api.refreshIntakeFromBoard()
      await api.intake!.waitForIdle()

      expect(plannerCalls).toBe(0)
      expect(inspectorCalls).toBe(1)
      expect(secondLookCalls).toBe(1)
      expect(store.intakeJob(intakeVersionKey(editOverPkt))?.state).toBe('follow_up')
      const q2 = await invokeApi(api, 'GET', '/api/tinsnips/queue?scope=live&wait=1')
      const q2Data = q2.json.data as TinsnipsQueueAnswer
      expect(q2Data.cards.some(c => c.card_key === 'DEMO-952')).toBe(false)
      expect(q2Data.topics?.flatMap(t => t.cards).some(c => c.card_key === 'DEMO-952')).toBe(false)

      const fu2 = await invokeApi(api, 'GET', '/api/tinsnips/follow-ups')
      expect((fu2.json.data as { items: Array<{ card_key: string; kind: string; reason: string }> }).items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ card_key: 'DEMO-951', kind: 'too_long', reason: 'too long for the automatic check' }),
          expect.objectContaining({ card_key: 'DEMO-952', kind: 'too_long', reason: 'too long for the automatic check' }),
        ]),
      )

      // A later shorter version of DEMO-951 is measured anew and checked normally, resolving its too_long follow-up.
      editStamp = '2026-12-27T10:10:00Z'
      const shortPktV2 = makePacket({ card_key: 'DEMO-951', packet_version: 'pkt-951-2' })
      source.replace([shortPktV2, editOverPkt])
      ;(source as CardSource).reviewerInput = async target => ({
        record: { card: { id: target.id, key: target.key, name: target.title, description: 'Short now.' }, comments: [] },
        deps: {},
      })
      await api.refreshIntakeFromBoard()
      await api.intake!.waitForIdle()

      expect(inspectorCalls).toBe(2)
      expect(secondLookCalls).toBe(2)
      expect(store.intakeJob(intakeVersionKey(shortPktV2))?.state).toBe('completed')
      expect(store.followUps().some(f => f.card_key === 'DEMO-951')).toBe(false)
    } finally {
      api.intake!.stop()
      await api.intake!.waitForIdle()
      store.close()
      isoStore.close()
    }
  })

  it('checks cards at the exact ceiling and diverts cards one character over', async () => {
    const pktExact = makePacket({ card_key: 'DEMO-961', packet_version: 'pkt-961-1' })
    const exactSize = measureFirstCheckReviewMaterialChars({
      packet: pktExact,
      cardDescription: 'Boundary description.',
      recentComments: [{ id: 'c-1', author_id: 'w-1', created_at: '2026-12-27T10:00:00Z', body: 'Fresh comment.' }],
    })

    // At exact ceiling -> checked normally
    const dirExact = makeRoot({ tinsnips: { intake: true, reviews_per_hour: 50, review_size_ceiling: exactSize } })
    const storeExact = new TinsnipsStore(join(dirExact, 'exact.sqlite'))
    const srcExact = new MemoryCardSource('live', [pktExact], null)
    srcExact.listMedia = async () => []
    ;(srcExact as CardSource).reviewerInput = async target => ({
      record: {
        card: { id: target.id, key: target.key, name: target.title, description: 'Boundary description.' },
        comments: [{ id: 'c-1', author_id: 'w-1', created_at: '2026-12-27T10:00:00Z', body: 'Fresh comment.' }],
      },
      deps: {},
    })
    let ranExact = 0
    const workerExact = new IntakeWorker(srcExact, storeExact, {
      root: dirExact,
      runInspector: async (_s, _t, p) => { ranExact++; return makeVerdict(p) },
      invokeSecondLook: async () => ({ criteria: [{ criterion_id: 'AC-01', confirmed: true, note: 'ok' }], line_supported: true, line_concern: null, concerns: [], summary: 'ok' }),
    })
    workerExact.observeListed([{ id: '961', key: 'DEMO-961', title: pktExact.card_title }])
    await workerExact.waitForIdle()
    expect(ranExact).toBe(1)
    expect(storeExact.followUps()).toEqual([])
    expect(storeExact.intakeJob(intakeVersionKey(pktExact))?.state).toBe('completed')
    workerExact.stop()
    await workerExact.waitForIdle()
    storeExact.close()

    // One character below exact size -> too_long with 0 model calls
    const dirJustUnder = makeRoot({ tinsnips: { intake: true, reviews_per_hour: 50, review_size_ceiling: exactSize - 1 } })
    const storeUnder = new TinsnipsStore(join(dirJustUnder, 'under.sqlite'))
    let ranUnder = 0
    const workerUnder = new IntakeWorker(srcExact, storeUnder, {
      root: dirJustUnder,
      runInspector: async (_s, _t, p) => { ranUnder++; return makeVerdict(p) },
      invokeSecondLook: async () => ({ criteria: [{ criterion_id: 'AC-01', confirmed: true, note: 'ok' }], line_supported: true, line_concern: null, concerns: [], summary: 'ok' }),
    })
    workerUnder.observeListed([{ id: '961', key: 'DEMO-961', title: pktExact.card_title }])
    await workerUnder.waitForIdle()
    expect(ranUnder).toBe(0)
    expect(storeUnder.followUps()).toMatchObject([{ card_key: 'DEMO-961', kind: 'too_long', reason: 'too long for the automatic check' }])
    workerUnder.stop()
    await workerUnder.waitForIdle()
    storeUnder.close()
  })

  it('checks current proof without downloading an unreadable picture from another build', async () => {
    const root = makeRoot()
    const store = new TinsnipsStore(join(root, 'pictures.sqlite'))
    const packet = makePacket()
    packet.evidence.push({
      ...packet.evidence[0]!, evidence_id: 'old', build_revision: 'rev-old',
      source: { kind: 'jira_attachment', id: 'old-1', url: null },
      media: [{ kind: 'image', url: null, caption: 'old.png' }],
    })
    const source = new MemoryCardSource('live', [packet], null, {}, {
      'DEMO-951:ev-1-1': TINY_PNG,
    }, { 'DEMO-951:ev-1-1': 'image/png' })
    const opened: string[] = []
    const open = source.openMedia.bind(source)
    source.openMedia = async (target, id) => {
      opened.push(id)
      if (id === 'old-1') throw new Error('Old picture cannot be read')
      return open(target, id)
    }
    let checks = 0
    const worker = new IntakeWorker(source, store, {
      root,
      runInspector: async () => { checks++; return makeVerdict(packet) },
      invokeSecondLook: async () => {
        checks++
        return { criteria: [{ criterion_id: 'AC-01', confirmed: true, note: 'ok' }], line_supported: true, line_concern: null, concerns: [], summary: 'ok' }
      },
    })
    try {
      worker.observeListed((await source.listReviewCards()).targets)
      await worker.waitForIdle()
      expect(opened).toEqual(['ev-1-1'])
      expect(checks).toBe(2)
      expect(store.intakeJob(intakeVersionKey(packet))?.state).toBe('completed')
      expect(store.followUps()).toEqual([])
    } finally {
      worker.stop()
      store.close()
    }
  })

  it('stops before judgment for an oversized pull request linked beyond the text preview', async () => {
    const root = makeRoot({ tinsnips: { review_size_ceiling: 40_000 } })
    const store = new TinsnipsStore(join(root, 'linked.sqlite'))
    const base = makePacket({ evidence: [], findings: [] })
    const packet = {
      ...base,
      plan: [{ ...base.plan[0]!, outcome: { ...base.plan[0]!.outcome, expect: 'a.ts passes check' } }],
    }
    const source: CardSource = new MemoryCardSource('live', [packet])
    let reads = 0
    let calls = 0
    source.reviewerInput = async ({ id, key }) => ({
      record: { card: { id, key, description: 'See details.log' }, comments: [] },
      deps: {
        attachmentReader: {
          list: async () => [{ id: 'log', filename: 'details.log' }],
          download: async () => Buffer.from('line\n'.repeat(4_000) + 'https://github.com/example/project/pull/123 https://github.com/example/project/pull/456'),
        },
        pullReader: async () => {
          reads++
          return { viewText: 'Change', checksText: 'Passed', changedFiles: ['a.ts'],
            diffText: 'diff --git a/a.ts b/a.ts\n' + '+line\n'.repeat(9_000) }
        },
      },
    })
    const unexpected = async (): Promise<never> => { calls++; throw new Error('Unexpected model call') }
    const worker = new IntakeWorker(source, store, {
      root, invokeInspector: unexpected, invokeSecondLook: unexpected, invokePlanner: unexpected,
    })
    try {
      worker.observeListed((await source.listReviewCards()).targets)
      await worker.waitForIdle()
      expect(reads).toBe(1)
      expect(calls).toBe(0)
      const key = intakeVersionKey(packet)
      expect(store.intakeVerdict(key)).toBeNull()
      expect(store.nextHourlySlotAt(1)).toBeNull()
      expect(store.intakeJob(key)?.state).toBe('follow_up')
      expect(store.followUps()).toMatchObject([{ kind: 'too_long', reason: 'too long for the automatic check' }])
    } finally {
      worker.stop()
      store.close()
    }
  })

  it('retries a failed card read without starting either check', async () => {
    const root = makeRoot()
    const store = new TinsnipsStore(join(root, 'retry.sqlite'))
    const packet = makePacket({ card_key: 'DEMO-962' })
    const source: CardSource = new MemoryCardSource('live', [packet])
    source.reviewerInput = async () => { throw new Error('Read failed') }
    let calls = 0
    const worker = new IntakeWorker(source, store, {
      root,
      runInspector: async () => { calls++; return makeVerdict(packet) },
      invokeSecondLook: async () => { calls++; throw new Error('Unexpected second look') },
    })
    try {
      worker.observeListed((await source.listReviewCards()).targets)
      await worker.waitForIdle()
      expect(store.intakeJob(intakeVersionKey(packet))?.state).toBe('retry_wait')
      expect(calls).toBe(0)
    } finally {
      worker.stop()
      store.close()
    }
  })

  it('leaves the hourly slot for the next check after an oversized card', async () => {
    const root = makeRoot({ tinsnips: { reviews_per_hour: 1, review_size_ceiling: 40_000 } })
    const store = new TinsnipsStore(join(root, 'hourly.sqlite'))
    const packets = ['DEMO-963', 'DEMO-964', 'DEMO-965'].map(card_key => makePacket({ card_key }))
    const source: CardSource = new MemoryCardSource('live', packets)
    source.listMedia = async () => []
    source.reviewerInput = async ({ id, key }) => ({
      record: { card: { id, key, description: key === 'DEMO-963' ? 'X'.repeat(60_000) : 'Short' }, comments: [] },
      deps: {},
    })
    const checked: string[] = []
    const worker = new IntakeWorker(source, store, {
      root,
      runInspector: async (_s, target, packet) => { checked.push(target.key); return makeVerdict(packet) },
      invokeSecondLook: async () => ({ criteria: [{ criterion_id: 'AC-01', confirmed: true, note: 'ok' }], line_supported: true, line_concern: null, concerns: [], summary: 'ok' }),
    })
    try {
      worker.observeListed((await source.listReviewCards()).targets)
      await worker.waitForIdle()
      expect(store.followUps()).toMatchObject([{ card_key: 'DEMO-963', kind: 'too_long' }])
      expect(checked).toEqual(['DEMO-964'])
      expect(store.intakeJob(intakeVersionKey(packets[2]!))?.state).toBe('queued')
    } finally {
      worker.stop()
      store.close()
    }
  })

  it('corrects only unconfirmed non-pass criteria for new and stored follow-ups', async () => {
    const packet = makePacket({ card_key: 'DEMO-970', packet_version: 'pkt-970-1' })
    const makeSl = (overrides: Partial<SecondLookResult> = {}): SecondLookResult => ({
      card_key: packet.card_key,
      review_cycle_id: packet.review_cycle_id,
      packet_version: packet.packet_version,
      verdict_logged_at: '2026-12-27T10:10:00Z',
      checked_at: '2026-12-27T10:11:00Z',
      model: 'gpt-6.3-astra',
      sandbox: 'read-only',
      tokens: { input: 10, output: 5, total: 15 },
      criteria: [{ criterion_id: 'AC-01', confirmed: false, note: 'Proof does not cover the check.' }],
      line_supported: true,
      line_concern: null,
      concerns: [],
      summary: 'Missing proof.',
      ...overrides,
    })

    const verdict = makeVerdict(packet)
    verdict.recommendation = { ...verdict.recommendation, action: 'return', eligible: false, destination: null }
    const classify = () => evaluateBulkRule({
      packet, readStatus: 'found', readComplete: true, hold: null, verdict,
      secondLook: makeSl(), skip: null, snipState: null,
    })
    const reason = 'Proof does not cover the check.'
    expect(classify()).toMatchObject({ bucket: 'follow_up', followUp: { kind: 'disagreement', reason } })
    verdict.findings = [{ ...packet.findings[0], state: 'missing', evidence_ids: [] }]
    verdict.recommendation = { ...verdict.recommendation, action: 'gathering', remaining_question: 'Where is the screenshot?' }
    const savedReason = 'Proof does not cover the check — Question: Where is the screenshot?'
    expect(classify()).toEqual({
      bucket: 'follow_up', eligible: false, destination: null,
      followUp: { kind: 'missing_proof', reason: savedReason },
    })
    for (const second of [
      null,
      makeSl({ packet_version: 'old' }),
      makeSl({ criteria: [...makeSl().criteria, ...makeSl().criteria] }),
      makeSl({ criteria: [{ criterion_id: 'AC-01', confirmed: false, note: 'Second look returned duplicate entries for this criterion.' }] }),
    ]) {
      expect(secondLookPassed(packet, verdict, second)).toMatchObject({ ok: false, kind: 'disagreement' })
    }
    expect(secondLookPassed(packet, verdict, makeSl({
      criteria: [{ criterion_id: 'AC-01', confirmed: true, note: 'OK' }],
      line_supported: false, line_concern: 'Summary claims more than proof shows.',
    }))).toEqual({ ok: true, remark: 'Summary claims more than proof shows.' })

    const store = new TinsnipsStore(join(makeRoot(), 'stored.sqlite'))
    try {
      store.completeIntakeResult({
        versionKey: intakeVersionKey(packet), packet, verdict, secondLook: makeSl(), inspectorTokens: null,
        followUp: { kind: 'disagreement', reason: savedReason },
      })
      expect(store.followUps()).toMatchObject([{ kind: 'missing_proof', reason: savedReason }])
      for (const plan of [undefined, [], [null], [...packet.plan, ...packet.plan]]) {
        store.completeIntakeResult({
          versionKey: intakeVersionKey(packet), packet, verdict: { ...verdict, plan }, secondLook: makeSl(), inspectorTokens: null,
          followUp: { kind: 'disagreement', reason: savedReason },
        })
        expect(store.followUps()).toMatchObject([{ kind: 'disagreement', reason: savedReason }])
      }

      const duplicate = await runSecondLook({
        packet, verdict, unopenedProof: [{ evidenceId: 'ev-1', filename: 'spec.pdf', reason: 'Unsupported file.' }],
      }, {
        invokeModel: async () => ({
          criteria: [...makeSl().criteria, ...makeSl().criteria],
          line_supported: true, line_concern: null, concerns: [], summary: 'Duplicate criterion.',
        }),
      })
      const pdfReason = 'spec.pdf: Unsupported file.'
      expect(secondLookPassed(packet, verdict, duplicate)).toEqual({ ok: false, kind: 'disagreement', reason: pdfReason })
      store.completeIntakeResult({
        versionKey: intakeVersionKey(packet), packet, verdict, secondLook: duplicate, inspectorTokens: null,
        followUp: { kind: 'disagreement', reason: pdfReason },
      })
      expect(store.followUps()).toMatchObject([{ kind: 'disagreement', reason: pdfReason }])
    } finally {
      store.close()
    }
  })
})
