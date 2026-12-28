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
      intake: withTopics,
      live_action_cards: ['DEMO-201', 'DEMO-202', 'DEMO-203'],
      owner_devices: ['demo-phone'],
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
    { whois, intake: { reviewsEnabled: withTopics, runInspector: () => new Promise(() => {}), invokeClipPlanner: () => new Promise(() => {}) } },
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

it('enforces owner auth, UI handshake, and write gate on POST /api/tinsnips/snip', { timeout: 15000 }, async () => {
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
  expect(await call('snip', reqBody, { ip: computer, login: 'demo' })).toMatchObject({
    status: 403, json: { error: { message: "You can look on this device, but not decide. This device is demo-computer. Decide on one of the owner's devices." } },
  })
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

it('is idempotent per result version, excludes cards from topics/batch selections, and refuses batch/topic approvals by name', { timeout: 15000 }, async () => {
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

it('marks state ready when a current clip chapter exists for this version and ignores request when card version changes', { timeout: 15000 }, async () => {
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

it('returns saved snip row on operation replay when board read fails, and overlays saved snips on stale/restored/early snapshots', { timeout: 15000 }, async () => {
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

it('gives identical result_version across attachment link rewrites, handles concurrent snip replays, and serves non-current snapshots fast with guards', { timeout: 15000 }, async () => {
  const { root, call, liveStore, liveBacked } = await setupLiveAndIsolated(true)
  const phoneAuth = { ip: phone, login: 'demo' }

  // 1. Verdict citing an attachment link -> Make Snip -> recoverPreparingSnips() keeps one version, 200 replay, no topic, 1 clip job.
  const pkt202 = liveBacked['packets']
    ? (liveBacked as unknown as { packets: typeof fixture.cards[number]['packet'][] }).packets.find(p => p.card_key === 'DEMO-202')!
    : fixture.cards.find(c => c.packet.card_key === 'DEMO-202')!.packet
  const origVerdict = liveStore.latestVerdict('DEMO-202')!
  const origFindings = (origVerdict.findings as Array<{ criterion_id: string; state: string; basis: string; verifier: string; checked_at: string; evidence_ids: string[]; note: string }>)
  const rawVerdict = {
    ...origVerdict,
    findings: origFindings.map((f, i) => i === 0
      ? { ...f, note: 'Checked http://127.0.0.1:4100/api/reconciliation/attachments?card_id=jira:1&attachment_id=att-1 on device.' }
      : f),
  }
  liveStore.completeIntakeResult({
    versionKey: intakeVersionKey(pkt202),
    packet: pkt202,
    verdict: rawVerdict,
    secondLook: {
      card_key: 'DEMO-202',
      review_cycle_id: rawVerdict.review_cycle_id,
      packet_version: rawVerdict.packet_version,
      verdict_logged_at: rawVerdict.logged_at,
      model: 'test-model',
      sandbox: 'read-only',
      checked_at: rawVerdict.logged_at,
      tokens: { input: 1, output: 1, cached: 0, total: 2 },
      criteria: pkt202.plan.map(c => ({ criterion_id: c.criterion_id, confirmed: true, note: 'Verified.' })),
      line_supported: true,
      line_concern: null,
      concerns: [],
      summary: 'Verified.',
    },
    inspectorTokens: null,
    nowIso: rawVerdict.logged_at,
  })

  const qBefore = tinsnipsQueueOkSchema.parse((await call('queue?scope=live&wait=1', undefined, phoneAuth)).json).data
  const row202 = qBefore.cards.find(c => c.card_key === 'DEMO-202')!
  const firstSnip = await call('snip', {
    scope: 'live',
    card_key: 'DEMO-202',
    operation_id: 'op-att-link-1',
    review_cycle_id: row202.review_cycle_id,
    result_version: row202.result_version,
    packet_version: row202.packet_version,
  }, phoneAuth)
  expect(firstSnip.status).toBe(200)
  const firstSnipData = tinsnipsSnipOkSchema.parse(firstSnip.json).data

  const { IntakeWorker } = await import('../intake')
  const worker = new IntakeWorker(liveBacked, liveStore, { root, reviewsEnabled: true })
  worker.recoverPreparingSnips()

  const storedAfterRecover = liveStore.preparingSnipInCycle('DEMO-202', row202.review_cycle_id!)!
  expect(storedAfterRecover.result_version).toBe(row202.result_version)

  const replayAfterRecover = await call('snip', {
    scope: 'live',
    card_key: 'DEMO-202',
    operation_id: 'op-att-link-1',
    review_cycle_id: row202.review_cycle_id,
    result_version: row202.result_version,
    packet_version: row202.packet_version,
  }, phoneAuth)
  expect(replayAfterRecover.status).toBe(200)
  expect(tinsnipsSnipOkSchema.parse(replayAfterRecover.json).data.result_version).toBe(row202.result_version)
  expect(tinsnipsSnipOkSchema.parse(replayAfterRecover.json).data).toEqual(firstSnipData)

  const qAfterRecover = tinsnipsQueueOkSchema.parse((await call('queue?scope=live&wait=1', undefined, phoneAuth)).json).data
  expect((qAfterRecover.topics ?? []).flatMap(t => t.cards).some(c => c.card_key === 'DEMO-202')).toBe(false)
  expect((liveStore.db.prepare("SELECT COUNT(*) AS n FROM clip_jobs WHERE card_key = 'DEMO-202'").get() as { n: number }).n).toBe(1)

  // 2. Concurrent duplicate Make Snip while board read is held -> both 200, 1 snip row, 1 clip job.
  liveStore.db.prepare('DELETE FROM snip_requests').run()
  liveStore.db.prepare('DELETE FROM clip_jobs').run()
  const row203 = qBefore.cards.find(c => c.card_key === 'DEMO-203')!
  let markEntered!: () => void
  const entered = new Promise<void>(resolve => { markEntered = resolve })
  let releaseRead!: () => void
  const heldRead = new Promise<void>(resolve => { releaseRead = resolve })
  const origReadPacket = liveBacked.readPacket.bind(liveBacked)
  liveBacked.readPacket = async target => {
    if (target.key === 'DEMO-203') {
      markEntered()
      await heldRead
    }
    return origReadPacket(target)
  }

  const req1 = call('snip', {
    scope: 'live',
    card_key: 'DEMO-203',
    operation_id: 'op-concurrent-203',
    review_cycle_id: row203.review_cycle_id,
    result_version: row203.result_version,
    packet_version: row203.packet_version,
  }, phoneAuth)
  await entered
  const req2 = call('snip', {
    scope: 'live',
    card_key: 'DEMO-203',
    operation_id: 'op-concurrent-203',
    review_cycle_id: row203.review_cycle_id,
    result_version: row203.result_version,
    packet_version: row203.packet_version,
  }, phoneAuth)
  releaseRead()
  const [res1, res2] = await Promise.all([req1, req2])
  liveBacked.readPacket = origReadPacket
  expect(res1.status).toBe(200)
  expect(res2.status).toBe(200)
  expect(tinsnipsSnipOkSchema.parse(res1.json).data).toEqual(tinsnipsSnipOkSchema.parse(res2.json).data)
  expect((liveStore.db.prepare("SELECT COUNT(*) AS n FROM snip_requests WHERE card_key = 'DEMO-203'").get() as { n: number }).n).toBe(1)
  expect((liveStore.db.prepare("SELECT COUNT(*) AS n FROM clip_jobs WHERE card_key = 'DEMO-203'").get() as { n: number }).n).toBe(1)

  // 3. Last list not current + board read held back -> fast answer with refreshing: true, no accepted card, no old topic entry; complete after release.
  liveStore.db.prepare('DELETE FROM snip_requests').run()
  liveStore.db.prepare('DELETE FROM clip_jobs').run()
  const initialSnap = tinsnipsQueueOkSchema.parse((await call('queue?scope=live&wait=1', undefined, phoneAuth)).json).data
  const fresh203 = initialSnap.cards.find(c => c.card_key === 'DEMO-203')!
  const selRes = await call('selection', {
    scope: 'live',
    operation_id: 'op-sel-i3',
    snapshot_id: initialSnap.snapshot_id,
    purpose: 'topic',
    filter: null,
    items: [{
      card_key: 'DEMO-203',
      packet_version: fresh203.packet_version,
      text_version: fresh203.text_version,
      result_version: fresh203.result_version,
      comment_marks: fresh203.comment_marks,
      verdict_at: fresh203.verdict_at,
      question: fresh203.owner_question,
    }],
  }, phoneAuth)
  const selId = tinsnipsSelectionOkSchema.parse(selRes.json).data.selection_id
  const appRes = await call('approve', {
    scope: 'live',
    operation_id: 'op-app-i3',
    selection_id: selId,
    confirmed: true,
    snapshot_id: initialSnap.snapshot_id,
    purpose: 'topic',
    items: [{
      card_key: 'DEMO-203',
      packet_version: fresh203.packet_version,
      text_version: fresh203.text_version,
      result_version: fresh203.result_version,
      comment_marks: fresh203.comment_marks,
      verdict_at: fresh203.verdict_at,
      question: fresh203.owner_question,
    }],
  }, phoneAuth)
  expect(tinsnipsOperationOkSchema.parse(appRes.json).data.items[0]?.result).toBe('accepted')

  // Also change DEMO-202 verdict so the last snapshot is no longer current.
  const newVerdict202 = {
    ...rawVerdict,
    logged_at: '2026-12-27T05:00:00Z',
    short_reason: 'Updated check.',
  }
  liveStore.completeIntakeResult({
    versionKey: intakeVersionKey(pkt202),
    packet: pkt202,
    verdict: newVerdict202,
    secondLook: {
      card_key: 'DEMO-202',
      review_cycle_id: newVerdict202.review_cycle_id,
      packet_version: newVerdict202.packet_version,
      verdict_logged_at: newVerdict202.logged_at,
      model: 'test-model',
      sandbox: 'read-only',
      checked_at: newVerdict202.logged_at,
      tokens: { input: 1, output: 1, cached: 0, total: 2 },
      criteria: pkt202.plan.map(c => ({ criterion_id: c.criterion_id, confirmed: true, note: 'Verified.' })),
      line_supported: true,
      line_concern: null,
      concerns: [],
      summary: 'Verified.',
    },
    inspectorTokens: null,
    nowIso: newVerdict202.logged_at,
  })

  let releaseBoard!: () => void
  const heldBoard = new Promise<void>(resolve => { releaseBoard = resolve })
  const origList = liveBacked.listReviewCards.bind(liveBacked)
  liveBacked.listReviewCards = async () => {
    await heldBoard
    return origList()
  }

  const t0 = Date.now()
  const fastResp = tinsnipsQueueOkSchema.parse((await call('queue?scope=live', undefined, phoneAuth)).json).data
  expect(Date.now() - t0).toBeLessThan(1500)
  expect(fastResp.refreshing).toBe(true)
  expect(fastResp.cards.some(c => c.card_key === 'DEMO-203')).toBe(false)
  expect((fastResp.topics ?? []).flatMap(t => t.cards).some(c => c.card_key === 'DEMO-203')).toBe(false)
  expect((fastResp.topics ?? []).flatMap(t => t.cards).some(c => c.card_key === 'DEMO-202')).toBe(false)
  expect(fastResp.cards.find(c => c.card_key === 'DEMO-202')).toMatchObject({
    topic: null,
    eligible: false,
    bucket: 'gathering',
  })

  releaseBoard()
  const fullResp = tinsnipsQueueOkSchema.parse((await call('queue?scope=live&wait=1', undefined, phoneAuth)).json).data
  liveBacked.listReviewCards = origList
  expect(fullResp.refreshing).not.toBe(true)
  expect(fullResp.cards.some(c => c.card_key === 'DEMO-203')).toBe(false)
  expect((fullResp.topics ?? []).flatMap(t => t.cards).some(c => c.card_key === 'DEMO-202')).toBe(true)

  // 4. store.decidedCardKeys rules:
  // - accepted long ago + same packet_version + new review_cycle_id -> shown
  // - uncertain + newer list (op started before list taken_at) -> shown
  // - accepted just now + old list (same cycle, op within 10m cutoff) -> not shown
  const nowMs = Date.now()
  const listOldIso = new Date(nowMs - 30_000).toISOString()
  const listNewIso = new Date(nowMs + 30_000).toISOString()
  const opLongAgoIso = new Date(nowMs - 20 * 60_000).toISOString()
  const opBeforeNewListIso = new Date(nowMs).toISOString()
  const opJustNowIso = new Date(nowMs).toISOString()

  liveStore.saveOperation('op-old-cycle-same-pv', {
    answer: {
      operation_id: 'op-old-cycle-same-pv',
      kind: 'approve',
      selection_id: 'sel-old',
      approved_by: 'demo',
      recommended_by: 'Inspector',
      recorded_at: opLongAgoIso,
      reconciled: true,
      live_write: false,
      approval: {
        operation_id: 'op-old-cycle-same-pv',
        selection_id: 'sel-old',
        approved_by: 'demo',
        recommended_by: 'Inspector',
        approved_at: opLongAgoIso,
        items: [{
          card_key: 'DEMO-810',
          review_cycle_id: 'rc-old',
          packet_version: 'pkt-reopened',
          destination: 'Done',
          result: 'accepted',
        }],
      },
      skip: null,
      review: null,
      items: [{ card_key: 'DEMO-810', card_title: 'Reopened card', question: null, approval_text: null, result: 'accepted', reason: null, receipt: 'r', destination: 'Done', read_back_at: opLongAgoIso }],
    } as never,
  })
  expect(liveStore.decidedCardKeys([{ card_key: 'DEMO-810', review_cycle_id: 'rc-new' }], listOldIso).has('DEMO-810')).toBe(false)

  liveStore.saveOperation('op-uncertain-before-new-list', {
    answer: {
      operation_id: 'op-uncertain-before-new-list',
      kind: 'approve',
      selection_id: 'sel-unc',
      approved_by: 'demo',
      recommended_by: 'Inspector',
      recorded_at: opBeforeNewListIso,
      reconciled: false,
      live_write: true,
      approval: {
        operation_id: 'op-uncertain-before-new-list',
        selection_id: 'sel-unc',
        approved_by: 'demo',
        recommended_by: 'Inspector',
        approved_at: opBeforeNewListIso,
        items: [{
          card_key: 'DEMO-811',
          review_cycle_id: 'rc-811',
          packet_version: 'pkt-811',
          destination: 'Done',
          result: 'uncertain',
        }],
      },
      skip: null,
      review: null,
      items: [{ card_key: 'DEMO-811', card_title: 'Uncertain card', question: null, approval_text: null, result: 'uncertain', reason: 'Wait', receipt: null, destination: 'Done', read_back_at: null }],
    } as never,
  })
  // Newer list (taken after uncertain op) shows DEMO-811; older list hides it
  expect(liveStore.decidedCardKeys([{ card_key: 'DEMO-811', review_cycle_id: 'rc-811' }], listNewIso).has('DEMO-811')).toBe(false)
  expect(liveStore.decidedCardKeys([{ card_key: 'DEMO-811', review_cycle_id: 'rc-811' }], listOldIso).has('DEMO-811')).toBe(true)

  liveStore.saveOperation('op-accepted-just-now', {
    answer: {
      operation_id: 'op-accepted-just-now',
      kind: 'approve',
      selection_id: 'sel-now',
      approved_by: 'demo',
      recommended_by: 'Inspector',
      recorded_at: opJustNowIso,
      reconciled: true,
      live_write: true,
      approval: {
        operation_id: 'op-accepted-just-now',
        selection_id: 'sel-now',
        approved_by: 'demo',
        recommended_by: 'Inspector',
        approved_at: opJustNowIso,
        items: [{
          card_key: 'DEMO-812',
          review_cycle_id: 'rc-812',
          packet_version: 'pkt-812',
          destination: 'Done',
          result: 'accepted',
        }],
      },
      skip: null,
      review: null,
      items: [{ card_key: 'DEMO-812', card_title: 'Accepted now card', question: null, approval_text: null, result: 'accepted', reason: null, receipt: 'r', destination: 'Done', read_back_at: opJustNowIso }],
    } as never,
  })
  expect(liveStore.decidedCardKeys([{ card_key: 'DEMO-812', review_cycle_id: 'rc-812' }], listOldIso).has('DEMO-812')).toBe(true)
})
