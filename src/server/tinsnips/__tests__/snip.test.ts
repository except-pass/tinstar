import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it, onTestFinished } from 'vitest'
import { TINSNIPS_API_FIXTURE_V1 as fixture } from '../../../shared/tinsnipsApi.fixture'
import {
  tinsnipsCardOkSchema,
  tinsnipsOperationOkSchema,
  tinsnipsQueueOkSchema,
  tinsnipsSelectionOkSchema,
  tinsnipsSnipOkSchema,
} from '../../../shared/tinsnipsApi'
import { TinsnipsApi } from '../api'
import { IsolatedSource } from '../isolated'
import { intakeVersionKey, TinsnipsStore } from '../store'
import type { Whois } from '../writeGate'

const phone = '192.0.2.10'
const computer = '192.0.2.20'
const whois: Whois = async address => {
  if (address === phone) return { Node: { ComputedName: 'demo-phone', Name: 'demo-phone.sample.example.' } }
  if (address === computer) return { Node: { ComputedName: 'Demo-Computer', Name: 'demo-computer.sample.example.' } }
  throw new Error('peer not found')
}

async function setupLiveAndIsolated(withTopics = false) {
  const root = await mkdtemp(join(tmpdir(), 'tinsnips-snip-'))
  await writeFile(join(root, 'config.json'), JSON.stringify({
    ask: { ownerLogins: ['demo'], bridgeToken: 'x'.repeat(32) },
    tinsnips: {
      liveActions: true,
      live_action_cards: ['DEMO-201', 'DEMO-202', 'DEMO-203'],
      no_write_hosts: ['demo-computer'],
    },
  }))
  const liveStore = new TinsnipsStore(join(root, 'live.sqlite'))
  const isolatedStore = new TinsnipsStore(join(root, 'isolated.sqlite'))
  const packets = structuredClone(fixture.cards.map(row => row.packet))
  const liveBacked = new IsolatedSource(join(root, 'live-source'), liveStore, packets)
  const isolatedSource = new IsolatedSource(root, isolatedStore, packets)
  for (const row of fixture.cards) {
    if (row.verdict) {
      liveStore.saveVerdict(row.packet.card_key, row.verdict)
      isolatedStore.saveVerdict(row.packet.card_key, row.verdict)
    }
  }
  if (withTopics) {
    for (const key of ['DEMO-202', 'DEMO-203'] as const) {
      const row = fixture.cards.find(r => r.packet.card_key === key)!
      const pkt = packets.find(p => p.card_key === key)!
      pkt.evidence = pkt.evidence.map(ev => ({
        ...ev,
        reported_by: 'inspector:test-model',
        build_revision: pkt.build.revision,
        access: { status: 'available', reason: null },
      }))
      pkt.findings = pkt.plan.map(c => ({
        criterion_id: c.criterion_id,
        state: 'pass',
        basis: 'independent',
        verifier: 'inspector:test-model',
        checked_at: '2026-12-24T00:00:00Z',
        evidence_ids: [pkt.evidence[0]!.evidence_id],
        note: 'Verified.',
      }))
      const verdict = {
        schema: 'tinstar.inspector-verdict.v1',
        card_key: pkt.card_key,
        review_cycle_id: pkt.review_cycle_id,
        packet_version: pkt.packet_version,
        logged_at: row.verdict!.logged_at,
        comments_read: pkt.comment_marks,
        plan: pkt.plan,
        findings: pkt.findings,
        recommendation: {
          ...row.verdict!.recommendation,
          action: 'accept' as const,
          eligible: true,
          blockers: [],
          remaining_question: null,
          unmet_criterion_ids: [],
          intent: pkt.card_title,
        },
        short_reason: 'Verified.',
        topic: 'Fleet portal',
        line: pkt.card_title,
        card_kind: 'simple' as const,
      }
      liveStore.completeIntakeResult({
        versionKey: intakeVersionKey(pkt),
        packet: pkt,
        verdict,
        secondLook: {
          card_key: pkt.card_key,
          review_cycle_id: pkt.review_cycle_id,
          packet_version: pkt.packet_version,
          verdict_logged_at: verdict.logged_at,
          model: 'test-model',
          sandbox: 'read-only',
          checked_at: verdict.logged_at,
          tokens: { input: 1, output: 1, cached: 0, total: 2 },
          criteria: pkt.plan.map(c => ({ criterion_id: c.criterion_id, confirmed: true, note: 'Verified.' })),
          line_supported: true,
          line_concern: null,
          concerns: [],
          summary: 'Verified.',
        },
        inspectorTokens: null,
        nowIso: verdict.logged_at,
      })
    }
  }
  const api = new TinsnipsApi(
    {
      kind: 'live',
      label: null,
      jiraTarget: liveBacked.jiraTarget,
      listReviewCards: () => liveBacked.listReviewCards(),
      readPacket: target => liveBacked.readPacket(target),
      listMedia: (target, packet) => liveBacked.listMedia(target, packet),
    },
    isolatedSource,
    liveStore,
    root,
    isolatedStore,
    undefined,
    { whois, intake: { reviewsEnabled: false, invokeClipPlanner: () => new Promise(() => {}) } },
  )
  const server = createServer((req, res) => void api.handle(req, res))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  onTestFinished(async () => {
    api.intake?.stop()
    server.closeAllConnections()
    server.close()
    isolatedStore.close()
    liveStore.close()
    await rm(root, { recursive: true, force: true })
  })
  const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/api/tinsnips/'
  const call = async (route: string, body?: unknown, opts: { ip?: string; login?: string; ui?: boolean } = {}) => {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (opts.ip !== undefined) headers['x-forwarded-for'] = opts.ip
    if (opts.login !== undefined) headers['Tailscale-User-Login'] = opts.login
    if (opts.ui !== false) headers['X-Tinstar-UI'] = '1'
    const res = await fetch(base + route, { method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined, headers })
    return { status: res.status, json: await res.json() }
  }
  return { root, call, liveStore, isolatedStore, packets, liveBacked }
}

it('enforces owner auth, UI handshake, and write gate on POST /api/tinsnips/snip', async () => {
  const { call, liveStore } = await setupLiveAndIsolated(true)
  const q = tinsnipsQueueOkSchema.parse((await call('queue?scope=live&wait=1', undefined, { ip: phone, login: 'demo' })).json).data
  const row = q.cards.find(c => c.card_key === 'DEMO-202')!
  expect(row.review_cycle_id).toBeTruthy()
  const reqBody = {
    scope: 'live',
    operation_id: 'op-snip-auth-1',
    card_key: 'DEMO-202',
    review_cycle_id: row.review_cycle_id,
    result_version: row.result_version,
    packet_version: row.packet_version,
  }

  expect((await call('snip', reqBody, { ip: phone, login: 'stranger' })).status).toBe(403)
  expect((await call('snip', reqBody, { ip: phone, login: 'demo', ui: false })).status).toBe(403)
  expect((await call('snip', reqBody, { ip: computer, login: 'demo' })).status).toBe(403)
  expect((await call('snip', reqBody, { ip: undefined, login: 'demo' })).status).toBe(403)

  const okRes = await call('snip', reqBody, { ip: phone, login: 'demo' })
  expect(okRes.status).toBe(200)
  const answer = tinsnipsSnipOkSchema.parse(okRes.json).data
  expect(answer).toMatchObject({
    card_key: 'DEMO-202',
    review_cycle_id: row.review_cycle_id,
    result_version: row.result_version,
    operation_id: 'op-snip-auth-1',
    state: 'preparing',
  })
  expect(liveStore.snipRequest('DEMO-202', row.review_cycle_id!, row.result_version!)).toEqual(answer)
})

it('is idempotent per result version, excludes cards from topics/batch selections, and refuses batch/topic approvals by name', async () => {
  const { call, liveStore, liveBacked } = await setupLiveAndIsolated(true)
  const auth = { ip: phone, login: 'demo' }
  const initial = tinsnipsQueueOkSchema.parse((await call('queue?scope=live&wait=1', undefined, auth)).json).data
  expect(initial.topics?.[0]?.cards.map(c => c.card_key)).toEqual(['DEMO-202', 'DEMO-203'])
  const row202 = initial.cards.find(c => c.card_key === 'DEMO-202')!

  // Pre-existing selection taken before Make Snip.
  const preTopicSelection = tinsnipsSelectionOkSchema.parse((await call('selection', {
    scope: 'live',
    operation_id: 'op-sel-topic-pre',
    snapshot_id: initial.snapshot_id,
    purpose: 'topic',
    filter: null,
    items: initial.topics![0]!.cards.map(c => ({
      card_key: c.card_key,
      packet_version: c.packet_version,
      text_version: c.text_version,
      result_version: c.result_version,
      comment_marks: c.comment_marks,
      verdict_at: c.verdict_at,
      question: c.owner_question,
    })),
  }, auth)).json).data

  // Sending Make Snip twice (even with a second operation_id) stores only one request.
  const firstSnip = tinsnipsSnipOkSchema.parse((await call('snip', {
    scope: 'live',
    operation_id: 'op-snip-once-1',
    card_key: 'DEMO-202',
    review_cycle_id: row202.review_cycle_id,
    result_version: row202.result_version,
    packet_version: row202.packet_version,
  }, auth)).json).data
  const secondSnip = tinsnipsSnipOkSchema.parse((await call('snip', {
    scope: 'live',
    operation_id: 'op-snip-once-2',
    card_key: 'DEMO-202',
    review_cycle_id: row202.review_cycle_id,
    result_version: row202.result_version,
    packet_version: row202.packet_version,
  }, auth)).json).data
  expect(secondSnip).toEqual(firstSnip)

  // Reusing an operation ID on another card is refused.
  expect((await call('snip', {
    scope: 'live',
    operation_id: 'op-snip-once-1',
    card_key: 'DEMO-203',
  }, auth)).status).toBe(409)

  // Queue now marks DEMO-202 preparing, takes it out of topics and batch eligibility.
  const afterSnip = tinsnipsQueueOkSchema.parse((await call('queue?scope=live&wait=1', undefined, auth)).json).data
  const updated202 = afterSnip.cards.find(c => c.card_key === 'DEMO-202')!
  expect(updated202).toMatchObject({ snip_state: 'preparing', topic: null, eligible: false, bucket: 'gathering' })
  expect(afterSnip.topics?.[0]?.cards.map(c => c.card_key)).toEqual(['DEMO-203'])

  // Server refuses DEMO-202 by name in selection with purpose='batch'.
  const batchAttempt = await call('selection', {
    ...fixture.requests.selection,
    items: [fixture.requests.selection.items[0]!],
    scope: 'live',
    operation_id: 'op-sel-batch-after',
    snapshot_id: initial.snapshot_id,
  }, auth)
  expect(batchAttempt.status).toBe(409)
  expect((batchAttempt.json as { error: { message: string } }).error.message).toContain('DEMO-202')

  // Server refuses DEMO-202 by name in selection with purpose='topic'.
  const topicAttempt = tinsnipsSelectionOkSchema.parse((await call('selection', {
    scope: 'live',
    operation_id: 'op-sel-topic-after',
    snapshot_id: initial.snapshot_id,
    purpose: 'topic',
    filter: null,
    items: initial.topics![0]!.cards.map(c => ({
      card_key: c.card_key,
      packet_version: c.packet_version,
      text_version: c.text_version,
      result_version: c.result_version,
      comment_marks: c.comment_marks,
      verdict_at: c.verdict_at,
      question: c.owner_question,
    })),
  }, auth)).json).data
  expect(topicAttempt.items.map(i => i.card_key)).toEqual(['DEMO-203'])
  expect(topicAttempt.refused).toEqual([
    expect.objectContaining({ card_key: 'DEMO-202', reason: expect.stringContaining('DEMO-202') }),
  ])

  // Even an in-flight topic approval from a pre-snip selection refuses DEMO-202 by name.
  const preApprove = tinsnipsOperationOkSchema.parse((await call('approve', {
    scope: 'live',
    operation_id: 'op-approve-topic-pre',
    selection_id: preTopicSelection.selection_id,
    confirmed: true,
  }, auth)).json).data
  const res202 = preApprove.items.find(i => i.card_key === 'DEMO-202')!
  expect(res202.result).toBe('skipped')
  expect(res202.reason).toContain('DEMO-202')
  expect(liveBacked.writes).toEqual(['DEMO-203'])

  const rowCount = liveStore.db.prepare('SELECT COUNT(*) as n FROM snip_requests WHERE card_key = ?').get('DEMO-202') as { n: number }
  expect(rowCount.n).toBe(1)
})

it('marks state ready when a current clip chapter exists for this version and ignores request when card version changes', async () => {
  const { call, isolatedStore, packets } = await setupLiveAndIsolated()
  const auth = { ip: phone, login: 'demo' }
  const q0 = tinsnipsQueueOkSchema.parse((await call('queue?scope=isolated&wait=1', undefined, auth)).json).data
  const row202 = q0.cards.find(c => c.card_key === 'DEMO-202')!
  // Remove pre-populated sample chapters for DEMO-202 so it starts without a clip chapter.
  isolatedStore.db.prepare('DELETE FROM chapters WHERE card_key = ?').run('DEMO-202')

  const requested = tinsnipsSnipOkSchema.parse((await call('snip', {
    scope: 'isolated',
    operation_id: 'op-snip-iso-1',
    card_key: 'DEMO-202',
    review_cycle_id: row202.review_cycle_id,
    result_version: row202.result_version,
    packet_version: row202.packet_version,
  }, auth)).json).data
  expect(requested.state).toBe('preparing')

  const qPrep = tinsnipsQueueOkSchema.parse((await call('queue?scope=isolated&wait=1', undefined, auth)).json).data
  expect(qPrep.cards.find(c => c.card_key === 'DEMO-202')).toMatchObject({
    snip_state: 'preparing',
    has_clip: false,
    bucket: 'gathering',
    eligible: false,
  })

  // Saving a current chapter with a clip moves state to ready in queue and card answers.
  const baseChapter = structuredClone(fixture.cards.find(c => c.packet.card_key === 'DEMO-202')!.chapters[0]!)
  isolatedStore.saveChapter('DEMO-202', baseChapter.chapter_id, row202.packet_version!, {
    ...baseChapter,
    current: true,
    media_url: '/api/tinsnips/media/DEMO-202/clip?scope=isolated',
  })
  const qReady = tinsnipsQueueOkSchema.parse((await call('queue?scope=isolated&wait=1', undefined, auth)).json).data
  expect(qReady.cards.find(c => c.card_key === 'DEMO-202')).toMatchObject({
    snip_state: 'ready',
    has_clip: true,
    bucket: 'needs_input',
    eligible: false,
  })
  const cardReady = tinsnipsCardOkSchema.parse((await call('card/DEMO-202?scope=isolated&wait=1', undefined, auth)).json).data
  expect(cardReady.snip_state).toBe('ready')

  // Single-card Individual approval still works after Make Snip clip is ready.
  const singleSel = tinsnipsSelectionOkSchema.parse((await call('selection', {
    scope: 'isolated',
    operation_id: 'op-sel-single-after-snip',
    snapshot_id: qReady.snapshot_id,
    purpose: 'single',
    filter: null,
    items: [{
      card_key: 'DEMO-202',
      packet_version: row202.packet_version,
      text_version: row202.text_version,
      result_version: row202.result_version,
      comment_marks: row202.comment_marks,
      verdict_at: row202.verdict_at,
      question: row202.owner_question,
    }],
  }, auth)).json).data
  expect(singleSel.items.map(i => i.card_key)).toEqual(['DEMO-202'])

  // Changing the card result_version invalidates the old snip_state while keeping the card out of batches.
  const origVerdict = fixture.cards.find(c => c.packet.card_key === 'DEMO-202')!.verdict!
  const p202 = packets.find(p => p.card_key === 'DEMO-202')!
  p202.packet_version = 'pkt-demo-202-v2'
  isolatedStore.saveVerdict('DEMO-202', {
    ...origVerdict,
    packet_version: 'pkt-demo-202-v2',
    logged_at: '2026-12-27T01:00:00Z',
  })
  const qChanged = tinsnipsQueueOkSchema.parse((await call('queue?scope=isolated&wait=1', undefined, auth)).json).data
  expect(qChanged.cards.find(c => c.card_key === 'DEMO-202')).toMatchObject({
    snip_state: null,
    eligible: false,
    bucket: 'needs_input',
  })
})

it('returns saved snip row on operation replay when board read fails, and overlays saved snips on stale/restored/early snapshots', async () => {
  const { root, call, liveStore, liveBacked } = await setupLiveAndIsolated(true)
  const phoneAuth = { ip: phone, login: 'demo' }

  const qBefore = tinsnipsQueueOkSchema.parse((await call('queue?scope=live&wait=1', undefined, phoneAuth)).json).data
  const row202 = qBefore.cards.find(c => c.card_key === 'DEMO-202')!
  expect(row202.topic).toBe('Fleet portal')

  // First Make Snip request saves one snip row and one clip job.
  const first = await call('snip', {
    scope: 'live',
    card_key: 'DEMO-202',
    operation_id: 'op-replay-1',
    review_cycle_id: row202.review_cycle_id,
    result_version: row202.result_version,
    packet_version: row202.packet_version,
  }, phoneAuth)
  expect(first.status).toBe(200)
  const firstData = tinsnipsSnipOkSchema.parse(first.json).data
  expect((liveStore.db.prepare("SELECT COUNT(*) AS n FROM snip_requests WHERE card_key = 'DEMO-202'").get() as { n: number }).n).toBe(1)
  expect((liveStore.db.prepare("SELECT COUNT(*) AS n FROM clip_jobs WHERE card_key = 'DEMO-202'").get() as { n: number }).n).toBe(1)

  // Same operation ID sent again while the board read fails must return 200 with the saved row (never 409/500).
  const origReadPacket = liveBacked.readPacket.bind(liveBacked)
  const origResolveCard = liveBacked.resolveCard.bind(liveBacked)
  liveBacked.readPacket = async () => {
    throw new Error('board read failed temporarily')
  }
  liveBacked.resolveCard = async () => {
    throw new Error('board lookup failed temporarily')
  }
  const replay = await call('snip', {
    scope: 'live',
    card_key: 'DEMO-202',
    operation_id: 'op-replay-1',
    review_cycle_id: 'changed-cycle',
    result_version: 'changed-rv',
    packet_version: 'changed-pkt',
  }, phoneAuth)
  expect(replay.status).toBe(200)
  expect(tinsnipsSnipOkSchema.parse(replay.json).data).toEqual(firstData)
  expect((liveStore.db.prepare("SELECT COUNT(*) AS n FROM snip_requests WHERE card_key = 'DEMO-202'").get() as { n: number }).n).toBe(1)
  expect((liveStore.db.prepare("SELECT COUNT(*) AS n FROM clip_jobs WHERE card_key = 'DEMO-202'").get() as { n: number }).n).toBe(1)

  // Reusing the same operation ID for a different card still conflicts with 409.
  const wrongCard = await call('snip', {
    scope: 'live',
    card_key: 'DEMO-203',
    operation_id: 'op-replay-1',
  }, phoneAuth)
  expect(wrongCard.status).toBe(409)

  // Snapshot taken before Make Snip, then request saved while rebuild is held back -> memory & restored snapshots show Preparing and strip Bulk.
  liveBacked.readPacket = origReadPacket
  liveBacked.resolveCard = origResolveCard
  const { SnapshotKeeper } = await import('../snapshot')
  liveStore.db.prepare('DELETE FROM snip_requests').run()
  liveStore.db.prepare('DELETE FROM clip_jobs').run()

  const keeper1 = new SnapshotKeeper(liveStore, () => true, undefined, root)
  const snapBefore = await keeper1.queue(liveBacked, { wait: true })
  expect((snapBefore.answer.topics ?? []).some(t => t.cards.some(c => c.card_key === 'DEMO-202'))).toBe(true)

  liveStore.saveSnipRequest({
    card_key: 'DEMO-202',
    review_cycle_id: row202.review_cycle_id!,
    result_version: row202.result_version!,
    packet_version: row202.packet_version!,
    operation_id: 'op-snap-overlay',
    requested_at: new Date().toISOString(),
    state: 'preparing',
  })

  liveBacked.listReviewCards = async () => {
    throw new Error('rebuild held back')
  }

  // Memory snapshot served while rebuild is held back shows DEMO-202 out of Bulk and in Preparing.
  const servedMemory = await keeper1.queue(liveBacked)
  expect((servedMemory.answer.topics ?? []).flatMap(t => t.cards).some(c => c.card_key === 'DEMO-202')).toBe(false)
  expect(servedMemory.answer.cards.find(c => c.card_key === 'DEMO-202')).toMatchObject({
    topic: null,
    eligible: false,
    snip_state: 'preparing',
    bucket: 'gathering',
  })

  // Restored snapshot (fresh keeper reading snapshot from SQLite) with rebuild held back does the exact same overlay.
  const keeper2 = new SnapshotKeeper(liveStore, () => true, undefined, root)
  const servedRestored = await keeper2.queue(liveBacked)
  expect((servedRestored.answer.topics ?? []).flatMap(t => t.cards).some(c => c.card_key === 'DEMO-202')).toBe(false)
  expect(servedRestored.answer.cards.find(c => c.card_key === 'DEMO-202')).toMatchObject({
    topic: null,
    eligible: false,
    snip_state: 'preparing',
    bucket: 'gathering',
  })
  expect(servedRestored.answer.counts.gathering).toBe(servedMemory.answer.counts.gathering)
})
