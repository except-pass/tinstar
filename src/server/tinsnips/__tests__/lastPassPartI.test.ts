import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ReviewPacket, ReviewerVerdictRef } from '../../../shared/reviewPacket'
import { TINSNIPS_API_FIXTURE_V1 as fixture } from '../../../shared/tinsnipsApi.fixture'
import {
  tinsnipsCardOkSchema,
  tinsnipsOperationOkSchema,
  tinsnipsQueueOkSchema,
  tinsnipsSnipOkSchema,
} from '../../../shared/tinsnipsApi'
import { reviewSinglePacket, type ModelVerdictDraft } from '../../inspector/reviewer/runner'
import { TinsnipsApi } from '../api'
import { IntakeWorker } from '../intake'
import { inspectorProvedAll } from '../inspectorPlan'
import { IsolatedSource } from '../isolated'
import { MemoryCardSource } from '../source'
import { TinsnipsStore, intakeVersionKey } from '../store'

const dirs: string[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  while (dirs.length) {
    await rm(dirs.pop()!, { recursive: true, force: true })
  }
})

function makePacket(cardKey: string, title = `Sample ${cardKey}`): ReviewPacket {
  const packet = structuredClone(fixture.cards[1]!.packet)
  packet.card_key = cardKey
  packet.card_title = title
  packet.review_cycle_id = `rc-${cardKey}`
  packet.packet_version = `pkt-${cardKey}-1`
  packet.build = { ...packet.build, revision: 'cur1234' }
  packet.comment_marks = []
  packet.coverage_notes = { comments_complete: true, attachments_status: 'available' }
  packet.recommendation.remaining_question = null
  packet.evidence = packet.evidence.map(ev => ({
    ...ev,
    reported_by: 'inspector:test-model',
    build_revision: packet.build.revision,
    access: { status: 'available', reason: null },
  }))
  packet.findings = packet.plan.map(c => ({
    criterion_id: c.criterion_id,
    state: 'pass',
    basis: 'independent',
    verifier: 'inspector:test-model',
    checked_at: '2026-12-27T01:00:00Z',
    evidence_ids: [packet.evidence[0]!.evidence_id],
    note: 'Verified.',
  }))
  return packet
}

function makeConfirmedIntake(store: TinsnipsStore, packet: ReviewPacket, topic = 'Checkout') {
  const verdict: ReviewerVerdictRef = {
    review_cycle_id: packet.review_cycle_id,
    packet_version: packet.packet_version,
    logged_at: '2026-12-27T01:00:00Z',
    comments_read: packet.comment_marks,
    plan: packet.plan,
    findings: packet.findings,
    recommendation: {
      ...packet.recommendation,
      action: 'accept',
      destination: 'Done',
      eligible: true,
      blockers: [],
      remaining_question: null,
      unmet_criterion_ids: [],
      intent: `${packet.card_title} line`,
    },
    short_reason: 'Verified.',
  }
  Object.assign(verdict, { topic, line: `${packet.card_title} line`, card_kind: 'simple' })
  store.completeIntakeResult({
    versionKey: intakeVersionKey(packet),
    packet,
    verdict,
    secondLook: {
      card_key: packet.card_key,
      review_cycle_id: packet.review_cycle_id,
      packet_version: packet.packet_version,
      verdict_logged_at: verdict.logged_at,
      model: 'test-model',
      sandbox: 'read-only',
      checked_at: verdict.logged_at,
      tokens: { input: 1, output: 1, cached: 0, total: 2 },
      criteria: packet.plan.map(c => ({ criterion_id: c.criterion_id, confirmed: true, note: 'Verified.' })),
      line_supported: true,
      line_concern: null,
      concerns: [],
      summary: 'Verified.',
    },
    inspectorTokens: null,
    nowIso: verdict.logged_at,
  })
  return verdict
}

describe('Part I server invariants', () => {
  it('R1+R5: ignores topics.json, uses confirmed intake results for Bulk, and moves card to Individual with chapter when Make Snip completes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tinsnips-parti-r1-'))
    dirs.push(root)
    await writeFile(join(root, 'config.json'), JSON.stringify({ ask: { ownerLogins: ['demo'], bridgeToken: 'x'.repeat(32) } }))
    const p901 = makePacket('DEMO-901', 'Intake verified card')
    const p902 = makePacket('DEMO-902', 'Hand topics file only')
    await writeFile(join(root, 'topics.json'), JSON.stringify({
      'DEMO-902': { topic: 'Checkout', line: 'From topics.json only', destination: 'Done', text_version: p902.card_title, comment_marks: [] },
    }))
    const live = new TinsnipsStore(join(root, 'live.sqlite'))
    const store = new TinsnipsStore(join(root, 'isolated.sqlite'))
    makeConfirmedIntake(store, p901, 'Checkout')
    const source = new IsolatedSource(root, store, [p901, p902])
    const api = new TinsnipsApi(new MemoryCardSource('live', []), source, live, root, store)
    const server = createServer((req, res) => void api.handle(req, res))
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
      const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/tinsnips/`
      const headers = { 'Tailscale-User-Login': 'demo', 'X-Tinstar-UI': '1', 'Content-Type': 'application/json' }
      const q0 = tinsnipsQueueOkSchema.parse(await (await fetch(base + 'queue?scope=isolated&wait=1', { headers })).json()).data
      expect(q0.topics?.flatMap(g => g.cards.map(c => c.card_key))).toEqual(['DEMO-901'])
      expect(q0.cards.find(c => c.card_key === 'DEMO-902')?.topic ?? null).toBeNull()

      const row901 = q0.cards.find(c => c.card_key === 'DEMO-901')!
      const snip = tinsnipsSnipOkSchema.parse(await (await fetch(base + 'snip', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          scope: 'isolated',
          operation_id: 'op-snip-901',
          card_key: 'DEMO-901',
          review_cycle_id: row901.review_cycle_id,
          result_version: row901.result_version,
          packet_version: row901.packet_version,
        }),
      })).json()).data
      expect(snip.state).toBe('preparing')

      const baseChapter = structuredClone(fixture.cards[1]!.chapters[0]!)
      store.saveChapter('DEMO-901', baseChapter.chapter_id, row901.packet_version!, {
        ...baseChapter,
        packet_version: row901.packet_version!,
        current: true,
        media_url: '/api/tinsnips/media/DEMO-901/clip?scope=isolated',
      })
      const qReady = tinsnipsQueueOkSchema.parse(await (await fetch(base + 'queue?scope=isolated&wait=1', { headers })).json()).data
      expect(qReady.topics).toEqual([])
      expect(qReady.cards.find(c => c.card_key === 'DEMO-901')).toMatchObject({
        bucket: 'needs_input',
        snip_state: 'ready',
        has_clip: true,
      })
      const detail = tinsnipsCardOkSchema.parse(await (await fetch(base + 'card/DEMO-901?scope=isolated', { headers })).json()).data
      expect(detail.chapters.length).toBeGreaterThan(0)
    } finally {
      server.closeAllConnections()
      server.close()
      store.close()
      live.close()
    }
  })

  it('R3: keeps snip requests and clip jobs across incomplete listings, and only closes on complete observation', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tinsnips-parti-r3-'))
    dirs.push(root)
    await writeFile(join(root, 'config.json'), JSON.stringify({ ask: { ownerLogins: ['demo'], bridgeToken: 'x'.repeat(32) } }))
    const p903 = makePacket('DEMO-903', 'Missing during partial list')
    const p904 = makePacket('DEMO-904', 'Present sibling')
    const store = new TinsnipsStore(join(root, 'live.sqlite'))
    const boardPackets = [p904]
    const source = new MemoryCardSource('live', boardPackets)
    ;(source as unknown as { resolveCard?: unknown }).resolveCard = undefined
    const listState = { complete: false }
    source.listReviewCards = async () => ({
      targets: boardPackets.map(p => ({ id: p.card_key, key: p.card_key, title: p.card_title, lastEdited: null })),
      expected: listState.complete ? boardPackets.length : 2,
      complete: listState.complete,
      reason: listState.complete ? null : 'Partial list',
    })
    const rv903 = makeConfirmedIntake(store, p903).packet_version
    store.saveSnipRequest({
      card_key: 'DEMO-903',
      review_cycle_id: p903.review_cycle_id,
      result_version: 'rv-903',
      operation_id: 'op-snip-903',
      requested_at: '2026-12-27T01:00:00Z',
      state: 'preparing',
    })
    const job = store.enqueueClipJob({
      card_key: 'DEMO-903',
      review_cycle_id: p903.review_cycle_id,
      packet_version: rv903,
      result_version: 'rv-903',
      nowIso: '2026-12-27T01:00:00Z',
    })

    const worker = new IntakeWorker(source, store, {
      root,
      reviewsEnabled: false,
      retryDelaysMs: [60_000],
      invokeClipPlanner: () => new Promise(() => {}),
    })
    try {
      // Partial / incomplete listing omits DEMO-903: request stays preparing and clip job is requeued (not dropped).
      worker.observeListed([{ id: 'DEMO-904', key: 'DEMO-904', title: p904.card_title, lastEdited: null }], undefined, false)
      await worker.waitForIdle()
      expect(store.snipRequest('DEMO-903', p903.review_cycle_id, 'rv-903')?.state).toBe('preparing')
      const partialJob = store.clipJob(job.job_key)
      expect(partialJob).not.toBeNull()
      expect(partialJob?.state).toBe('queued')

      // Reset retry backoff so complete observation confirming DEMO-903 is gone closes its request.
      store.db.prepare('UPDATE clip_jobs SET next_retry_at = NULL WHERE job_key = ?').run(job.job_key)
      listState.complete = true
      worker.observeListed([{ id: 'DEMO-904', key: 'DEMO-904', title: p904.card_title, lastEdited: null }], undefined, true)
      await worker.waitForIdle()
      expect(store.clipJob(job.job_key)).toBeNull()
      expect(store.snipRequest('DEMO-903', p903.review_cycle_id, 'rv-903')).toBeNull()
    } finally {
      worker.stop()
      await worker.waitForIdle()
      store.close()
    }
  })

  it('R10: Send Back after fallback still runs fresh card checks and rejects edits as changed', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tinsnips-parti-r10-'))
    dirs.push(root)
    await writeFile(join(root, 'config.json'), JSON.stringify({ ask: { ownerLogins: ['demo'], bridgeToken: 'x'.repeat(32) } }))
    const p905 = makePacket('DEMO-905', 'Fallback card A')
    const p906 = makePacket('DEMO-906', 'Fallback card B')
    const live = new TinsnipsStore(join(root, 'live.sqlite'))
    const store = new TinsnipsStore(join(root, 'isolated.sqlite'))
    makeConfirmedIntake(store, p905)
    makeConfirmedIntake(store, p906)
    for (const pkt of [p905, p906]) {
      store.saveSnipRequest({
        card_key: pkt.card_key,
        review_cycle_id: pkt.review_cycle_id,
        result_version: 'any',
        operation_id: `op-snip-${pkt.card_key}`,
        requested_at: '2026-12-27T01:00:00Z',
        state: 'preparing',
      })
      const job = store.enqueueClipJob({
        card_key: pkt.card_key,
        review_cycle_id: pkt.review_cycle_id,
        packet_version: pkt.packet_version,
        result_version: 'any',
        nowIso: '2026-12-27T01:00:00Z',
      })
      store.failClipJobFallback({
        jobKey: job.job_key,
        fallbackLine: 'No spoken script needed',
        nowIso: '2026-12-27T01:01:00Z',
      })
    }
    const packets = [p905, p906]
    const source = new IsolatedSource(root, store, packets)
    const api = new TinsnipsApi(new MemoryCardSource('live', []), source, live, root, store)
    const server = createServer((req, res) => void api.handle(req, res))
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
      const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/tinsnips/`
      const headers = { 'Tailscale-User-Login': 'demo', 'X-Tinstar-UI': '1', 'Content-Type': 'application/json' }
      const q = tinsnipsQueueOkSchema.parse(await (await fetch(base + 'queue?scope=isolated&wait=1', { headers })).json()).data
      const r905 = q.cards.find(c => c.card_key === 'DEMO-905')!
      const r906 = q.cards.find(c => c.card_key === 'DEMO-906')!

      // Mutate p906 title after loading the queue.
      p906.card_title = 'Fallback card B edited'
      const refusedRes = await fetch(base + 'skip', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          scope: 'isolated',
          operation_id: 'op-skip-906',
          card_key: 'DEMO-906',
          review_cycle_id: r906.review_cycle_id,
          packet_version: r906.packet_version,
          text_version: r906.text_version,
          result_version: r906.result_version,
          comment_marks: r906.comment_marks,
          verdict_at: r906.verdict_at,
          path: 'request_changes',
          reason: 'Fix contrast on timer.',
        }),
      })
      expect(refusedRes.status).toBe(409)

      // Unchanged p905 succeeds cleanly.
      const okRes = await fetch(base + 'skip', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          scope: 'isolated',
          operation_id: 'op-skip-905',
          card_key: 'DEMO-905',
          review_cycle_id: r905.review_cycle_id,
          packet_version: r905.packet_version,
          text_version: r905.text_version,
          result_version: r905.result_version,
          comment_marks: r905.comment_marks,
          verdict_at: r905.verdict_at,
          path: 'request_changes',
          reason: 'Fix contrast on timer.',
        }),
      })
      expect(okRes.status).toBe(200)
      const okData = tinsnipsOperationOkSchema.parse(await okRes.json()).data
      expect(okData.skip?.result).toBe('skipped')
      expect(source.writes).toEqual(['DEMO-905'])
    } finally {
      server.closeAllConnections()
      server.close()
      store.close()
      live.close()
    }
  })

  it('R11: exempts needs_browser ONLY for criteria citing supplied current frames/pictures', async () => {
    const pkt = makePacket('DEMO-907', 'Per-criterion browser check')
    pkt.build = { ...pkt.build, revision: 'cur999a', source_kind: 'commit', source_url: null }
    pkt.plan = [
      { ...pkt.plan[0]!, criterion_id: 'AC-01', owner_reserved: null },
      { ...pkt.plan[0]!, criterion_id: 'AC-02', owner_reserved: null },
    ]
    pkt.evidence = [{
      evidence_id: 'att-frame-1',
      criterion_ids: ['AC-01', 'AC-02'],
      role: 'worker',
      environment: 'dev',
      reported_by: 'worker-alex',
      captured_at: '2026-12-27T01:00:00Z',
      build_revision: 'cur999a',
      source: { kind: 'jira_attachment', id: 'att-frame-1', url: null },
      access: { status: 'available', reason: null },
      media: [{ kind: 'image', url: null, caption: 'rec-frame.png' }],
    }]

    const draft: ModelVerdictDraft = {
      problem: null,
      asked_for: null,
      falsifying_tests: [
        { criterion_id: 'AC-01', hypothesis: 'Fails visual', check_attempted: 'Checked frame', result: 'confirmed_true', evidence_ids: ['att-frame-1'], note: 'Visible in frame' },
        { criterion_id: 'AC-02', hypothesis: 'Fails hover', check_attempted: 'Need browser', result: 'browser_unavailable', evidence_ids: [], note: 'Needs live hover' },
      ],
      findings: [
        {
          criterion_id: 'AC-01',
          state: 'pass',
          basis: 'independent',
          evidence_ids: ['att-frame-1'],
          opened_proof: 'Frame shows AC-01.',
          needs_browser: true,
          disclosed: 'none',
          waiver_source: null,
          follow_up_card: null,
          follow_up_status: null,
          remaining_gap: null,
          action_beyond_owner_words: null,
          owner_decision_ref: null,
          note: 'Shown in supplied frame.',
        },
        {
          criterion_id: 'AC-02',
          state: 'inaccessible',
          basis: 'reported',
          evidence_ids: [],
          opened_proof: null,
          needs_browser: true,
          disclosed: 'none',
          waiver_source: null,
          follow_up_card: null,
          follow_up_status: null,
          remaining_gap: null,
          action_beyond_owner_words: null,
          owner_decision_ref: null,
          note: 'Hover state requires a live browser.',
        },
      ],
      omitted_criteria_caught: [],
      omitted_sources: [],
      proposed_action: 'gathering',
      doubt: true,
      question_for: 'worker',
      question_kind: null,
      open_question: 'Open browser for AC-02.',
      needs_release: false,
      short_reason: 'AC-02 still needs live browser.',
      exact_consequence: 'AC-02 unchecked.',
      key_question: null,
      proposed_next_action: null,
      playbook_refs_used: [],
      prompt_injection_detected: false,
      topic: 'Checkout',
      line: 'Checks visual frame.',
      card_kind: 'visual',
    }

    const verdict = await reviewSinglePacket({
      packet: pkt,
      recordingFramesSupplied: true,
      sourceAvailability: { browserAllowedToday: false, externalCheckerAvailable: false, labQueueAvailable: false },
      attachedImages: [{
        attachmentId: 'att-frame-1',
        number: 1,
        filename: 'demo.mp4 (frame @ 2.0s)',
        createdAt: '2026-12-27T01:00:00Z',
        bytes: 1200,
        mimeType: 'image/png',
        path: '/tmp/frame.png',
        evidenceId: 'att-frame-1',
        timeS: 2.0,
      }],
    }, { invokeModel: async () => draft })

    const f1 = verdict.findings.find(f => f.criterion_id === 'AC-01')!
    const f2 = verdict.findings.find(f => f.criterion_id === 'AC-02')!
    expect(f1.state).toBe('pass')
    expect(f1.note).not.toContain('no browser allowed on this machine today')
    expect(f2.state).toBe('inaccessible')
    expect(f2.note).toContain('no browser allowed on this machine today')
  })

  it('R12: never stamps packet build or card_wide on prefetched attachments, rejects older builds, and gates unreported builds on secondLook', async () => {
    const pkt = makePacket('DEMO-908', 'Attachment build isolation')
    pkt.build = { ...pkt.build, revision: 'cur999b', source_kind: 'commit', source_url: null }
    pkt.plan = [
      { ...pkt.plan[0]!, criterion_id: 'AC-01', owner_reserved: null },
      { ...pkt.plan[0]!, criterion_id: 'AC-02', owner_reserved: null },
    ]
    pkt.evidence = [{
      evidence_id: 'att-unstated',
      criterion_ids: [],
      role: 'worker',
      environment: 'dev',
      reported_by: 'worker-alex',
      captured_at: '2026-12-27T01:00:00Z',
      build_revision: 'unreported',
      source: { kind: 'jira_attachment', id: 'att-unstated', url: null },
      access: { status: 'available', reason: null },
      media: [{ kind: 'file', url: null, caption: 'proof-unstated.txt' }],
    }, {
      evidence_id: 'att-old',
      criterion_ids: [],
      role: 'worker',
      environment: 'dev',
      reported_by: 'worker-alex',
      captured_at: '2026-12-26T01:00:00Z',
      build_revision: 'unreported',
      source: { kind: 'jira_attachment', id: 'att-old', url: null },
      access: { status: 'available', reason: null },
      media: [{ kind: 'image', url: null, caption: 'screen-a1b2c3d.png' }],
    }]

    const opened: ReviewPacket['evidence'] = []
    const verdict = await reviewSinglePacket({
      packet: pkt,
      allowUnstatedBuildProof: true,
      attachedTextFiles: [{
        attachmentId: 'att-unstated',
        number: 1,
        filename: 'proof-unstated.txt',
        createdAt: null,
        author: null,
        bytes: 40,
        totalChars: 40,
        shownChars: 40,
        truncatedNotice: null,
        content: 'Counter stayed above zero in test.',
        evidenceId: 'att-unstated',
      }],
      attachedImages: [{
        attachmentId: 'att-old',
        number: 1,
        filename: 'screen-a1b2c3d.png',
        createdAt: null,
        bytes: 400,
        mimeType: 'image/png',
        path: '/tmp/old.png',
        evidenceId: 'att-old',
      }],
    }, {
      independentCheck: async input => {
        opened.push(...input.packet.evidence.filter(e => e.reported_by.startsWith('inspector:')))
        return null
      },
      invokeModel: async () => ({
        problem: null,
        asked_for: null,
        falsifying_tests: [
          { criterion_id: 'AC-01', hypothesis: 'Fails AC-01', check_attempted: 'Read log', result: 'confirmed_true', evidence_ids: ['att-unstated'], note: 'Proved' },
          { criterion_id: 'AC-02', hypothesis: 'Fails AC-02', check_attempted: 'Checked old screenshot', result: 'confirmed_true', evidence_ids: ['att-old'], note: 'Old screen' },
        ],
        findings: [
          {
            criterion_id: 'AC-01',
            state: 'pass',
            basis: 'independent',
            evidence_ids: ['att-unstated'],
            opened_proof: 'Log text confirms AC-01',
            needs_browser: false,
            disclosed: 'none',
            waiver_source: null,
            follow_up_card: null,
            follow_up_status: null,
            remaining_gap: null,
            action_beyond_owner_words: null,
            owner_decision_ref: null,
            note: 'Confirmed from text file.',
          },
          {
            criterion_id: 'AC-02',
            state: 'pass',
            basis: 'independent',
            evidence_ids: ['att-old'],
            opened_proof: 'Old screenshot',
            needs_browser: false,
            disclosed: 'none',
            waiver_source: null,
            follow_up_card: null,
            follow_up_status: null,
            remaining_gap: null,
            action_beyond_owner_words: null,
            owner_decision_ref: null,
            note: 'Attempted with old build filename.',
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
        short_reason: 'Checked both',
        exact_consequence: '',
        key_question: null,
        proposed_next_action: null,
        playbook_refs_used: [],
        prompt_injection_detected: false,
        topic: 'Checkout',
        line: 'Checks attachment builds.',
        card_kind: 'simple',
      }),
    })

    const synthUnstated = opened.find(e => e.evidence_id === 'opened-att-unstated') as (ReviewPacket['evidence'][number] & { card_wide?: boolean })
    const synthOld = opened.find(e => e.evidence_id === 'opened-att-old')!
    expect(synthUnstated.build_revision).toBe('unreported')
    expect(synthUnstated.card_wide).toBeUndefined()
    // AC-01 is cited by modelFinding, so only AC-01 is assigned—never AC-02.
    expect(verdict.findings.find(f => f.criterion_id === 'AC-01')!.state).toBe('pass')
    // Older filename commit token is rejected by runner.
    expect(synthOld.build_revision).toBe('a1b2c3d')
    expect(verdict.findings.find(f => f.criterion_id === 'AC-02')!.state).toBe('unknown')

    // Now test inspectorProvedAll directly with an unreported proof on a single-criterion packet:
    const singlePkt = makePacket('DEMO-909', 'Unreported proof requires secondLook')
    singlePkt.build = { ...singlePkt.build, revision: 'cur999c', source_kind: 'commit', source_url: null }
    const oneCritId = singlePkt.plan[0]!.criterion_id
    singlePkt.evidence = [{
      evidence_id: 'opened-att-unreported',
      criterion_ids: [oneCritId],
      role: 'inspector',
      environment: 'isolated',
      reported_by: 'inspector:test',
      captured_at: '2026-12-27T01:59:00Z',
      build_revision: 'unreported',
      source: { kind: 'jira_attachment', id: 'att-u', url: null },
      access: { status: 'available', reason: null },
      media: [{ kind: 'file', url: null, caption: 'proof.txt' }],
    }]
    singlePkt.findings = [{
      criterion_id: oneCritId,
      state: 'pass',
      basis: 'independent',
      verifier: 'inspector:test',
      checked_at: '2026-12-27T02:00:00Z',
      evidence_ids: ['opened-att-unreported'],
      note: 'Confirmed from unreported attachment.',
    }]
    const ref: ReviewerVerdictRef & { opened_evidence?: ReviewPacket['evidence'] } = {
      review_cycle_id: singlePkt.review_cycle_id,
      packet_version: singlePkt.packet_version,
      logged_at: '2026-12-27T02:00:00Z',
      plan: singlePkt.plan,
      recommendation: { action: 'accept', destination: 'Done', eligible: true, blockers: [], remaining_question: null, intent: 'Done.', unmet_criterion_ids: [] },
      findings: singlePkt.findings,
      short_reason: 'Done.',
      opened_evidence: singlePkt.evidence,
    }
    expect(inspectorProvedAll(singlePkt, ref, null, null)).toBe(false)
    expect(inspectorProvedAll(singlePkt, ref, null, {
      review_cycle_id: singlePkt.review_cycle_id,
      packet_version: singlePkt.packet_version,
      verdict_logged_at: '2026-12-27T01:00:00Z', // Wrong logged_at
      criteria: [{ criterion_id: oneCritId, confirmed: true }],
    })).toBe(false)
    expect(inspectorProvedAll(singlePkt, ref, null, {
      review_cycle_id: singlePkt.review_cycle_id,
      packet_version: singlePkt.packet_version,
      verdict_logged_at: ref.logged_at,
      criteria: [{ criterion_id: oneCritId, confirmed: true }],
    })).toBe(true)
  })

  it('keeps build unreported for prose phrases like build passed / the build shows / commit message while keeping real versions', async () => {
    const nonVersionPhrases = [
      'Everything in the build passed.',
      'Screenshot from the build shows the updated drawer.',
      'Check the latest commit message.',
    ]
    for (const phrase of nonVersionPhrases) {
      const pkt = makePacket('DEMO-912', 'Attachment prose phrase does not invent a build version')
      pkt.build = { ...pkt.build, revision: 'cur999c', source_kind: 'commit', source_url: null }
      const critId = pkt.plan[0]!.criterion_id
      pkt.evidence = [{
        evidence_id: 'att-phrase',
        criterion_ids: [critId],
        role: 'worker',
        environment: 'dev',
        reported_by: 'worker-alex',
        captured_at: '2026-12-27T01:55:00Z',
        build_revision: 'unreported',
        source: { kind: 'jira_attachment', id: 'att-phrase', url: null },
        access: { status: 'available', reason: null },
        media: [{ kind: 'file', url: null, caption: 'proof-note.txt' }],
        observation: phrase,
      }]

      const opened: ReviewPacket['evidence'] = []
      const verdict = await reviewSinglePacket({
        packet: pkt,
        allowUnstatedBuildProof: true,
        cardDescription: `proof-note.txt: ${phrase}`,
        recentComments: [{ id: 'c-1', created_at: '2026-12-27T01:56:00Z', body: `Previous build abc1234 failed. Current file: proof-note.txt — ${phrase}\nBuild def5678 shipped.` }],
        attachedTextFiles: [{
          attachmentId: 'att-phrase',
          number: 1,
          filename: 'proof-note.txt',
          createdAt: null,
          author: null,
          bytes: phrase.length,
          totalChars: phrase.length,
          shownChars: phrase.length,
          truncatedNotice: null,
          content: phrase,
          evidenceId: 'att-phrase',
        }],
      }, {
        independentCheck: async input => {
          opened.push(...input.packet.evidence.filter(e => e.reported_by.startsWith('inspector:')))
          return null
        },
        invokeModel: async () => ({
          problem: null,
          asked_for: null,
          falsifying_tests: [
            { criterion_id: critId, hypothesis: 'Fails', check_attempted: 'Read note', result: 'confirmed_true', evidence_ids: ['att-phrase'], note: 'Verified' },
          ],
          findings: [{
            criterion_id: critId,
            state: 'pass',
            basis: 'independent',
            evidence_ids: ['att-phrase'],
            opened_proof: 'Confirmed from note',
            needs_browser: false,
            disclosed: 'none',
            waiver_source: null,
            follow_up_card: null,
            follow_up_status: null,
            remaining_gap: null,
            action_beyond_owner_words: null,
            owner_decision_ref: null,
            note: 'Confirmed from note.',
          }],
          omitted_criteria_caught: [],
          omitted_sources: [],
          proposed_action: 'accept',
          doubt: false,
          question_for: null,
          question_kind: null,
          open_question: null,
          needs_release: false,
          short_reason: 'Checked note',
          exact_consequence: '',
          key_question: null,
          proposed_next_action: null,
          playbook_refs_used: [],
          prompt_injection_detected: false,
          topic: 'Checkout',
          line: 'Checks attachment build phrase handling.',
          card_kind: 'simple',
        }),
      })
      const att = opened.find(e => e.evidence_id === 'opened-att-phrase')!
      expect(att.build_revision).toBe('unreported')
      expect(verdict.findings.find(f => f.criterion_id === critId)?.state).toBe('pass')
    }

    const versionPhrases: Array<[string, string]> = [
      ['Measured on build v2.3 in staging.', 'v2.3'],
      ['Tested against revision rc.45.', 'rc.45'],
      ['Verified in build 1234.', '1234'],
      ['Tested commit a1b2c3d cleanly.', 'a1b2c3d'],
    ]
    for (const [phrase, expected] of versionPhrases) {
      const pkt = makePacket('DEMO-913', 'Attachment labelled version extraction')
      pkt.build = { ...pkt.build, revision: 'cur999c', source_kind: 'commit', source_url: null }
      const critId = pkt.plan[0]!.criterion_id
      pkt.evidence = [{
        evidence_id: 'att-ver',
        criterion_ids: [critId],
        role: 'worker',
        environment: 'dev',
        reported_by: 'worker-alex',
        captured_at: '2026-12-27T01:55:00Z',
        build_revision: 'unreported',
        source: { kind: 'jira_attachment', id: 'att-ver', url: null },
        access: { status: 'available', reason: null },
        media: [{ kind: 'file', url: null, caption: 'version-note.txt' }],
      }]

      const opened: ReviewPacket['evidence'] = []
      await reviewSinglePacket({
        packet: pkt,
        attachedTextFiles: [{
          attachmentId: 'att-ver',
          number: 1,
          filename: 'version-note.txt',
          createdAt: null,
          author: null,
          bytes: phrase.length,
          totalChars: phrase.length,
          shownChars: phrase.length,
          truncatedNotice: null,
          content: phrase,
          evidenceId: 'att-ver',
        }],
      }, {
        independentCheck: async input => {
          opened.push(...input.packet.evidence.filter(e => e.reported_by.startsWith('inspector:')))
          return null
        },
        invokeModel: async () => ({
          problem: null,
          asked_for: null,
          falsifying_tests: [],
          findings: [],
          omitted_criteria_caught: [],
          omitted_sources: [],
          proposed_action: 'gathering',
          doubt: false,
          question_for: null,
          question_kind: null,
          open_question: null,
          needs_release: false,
          short_reason: 'Check version',
          exact_consequence: '',
          key_question: null,
          proposed_next_action: null,
          playbook_refs_used: [],
          prompt_injection_detected: false,
          topic: 'Checkout',
          line: 'Checks attachment version extraction.',
          card_kind: 'simple',
        }),
      })
      const att = opened.find(e => e.evidence_id === 'opened-att-ver')!
      expect(att.build_revision).toBe(expected)
    }
  })
})
