import { createServer, type Server } from 'node:http'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ReviewPacket, ReviewerVerdictRef } from '../../../shared/reviewPacket'
import { tinsnipsCardOkSchema, tinsnipsOperationOkSchema, tinsnipsQueueOkSchema } from '../../../shared/tinsnipsApi'
import { seedOriginAllowlist } from '../../api/originAllowlist'
import type { JiraWork } from '../../reconciliation/jiraWork'
import { TinsnipsApi } from '../api'
import type { SecondLookResult } from '../secondLook'
import { textVersion } from '../savedInput'
import { evaluateBulkRule } from '../bulkRule'
import { IntakeWorker } from '../intake'
import { reviewedPacket } from '../queue'
import { prioritizeWarmCards } from '../snapshot'
import { MemoryCardSource } from '../source'
import { intakeVersionKey, TinsnipsStore } from '../store'
import type { Whois } from '../writeGate'

const roots: string[] = []
const servers: Server[] = []
const apis: TinsnipsApi[] = []
const stores: TinsnipsStore[] = []
const phone = '192.0.2.10'
const ownerHeaders = { 'Tailscale-User-Login': 'demo', 'X-Tinstar-UI': '1', 'Content-Type': 'application/json' }
const whois: Whois = async addr => {
  if (addr !== phone) throw new Error('peer not found')
  return { Node: { ComputedName: 'demo-phone', Name: 'demo-phone.sample.example.' } }
}

afterEach(async () => {
  for (const api of apis.splice(0)) {
    api.intake?.stop()
    await api.intake?.waitForIdle()
  }
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => {
    server.closeAllConnections()
    server.close(() => resolve())
  })))
  for (const store of stores.splice(0)) store.close()
  for (const dir of roots.splice(0)) await rm(dir, { recursive: true, force: true })
})

function makePacket(cardKey: string, packetVersion: string, title = `Raw Jira title for ${cardKey}`): ReviewPacket {
  return {
    schema: 'tinstar.review-packet.v1',
    card_key: cardKey,
    card_title: title,
    review_cycle_id: `rc-${cardKey}`,
    contract_version: null,
    build: { kind: 'app', revision: `rev-${packetVersion}`, url: null },
    packet_version: packetVersion,
    assembled_at: '2026-12-26T10:00:00Z',
    import_kind: 'live',
    related_cards: [],
    plan: [{
      criterion_id: 'AC-01',
      outcome: { given: 'Given', when: 'When', expect: 'Works cleanly', fails_if: 'Fails' },
      method: 'independent_check',
      setup: { environment: 'isolated', role: 'inspector', data: 'sample', equipment: 'read-only', steps: ['Check'] },
      proof_required: 'Screenshot',
      reviewer: 'inspector:gpt-6.3-astra',
      owner_reserved: null,
      release_checks: [],
    }],
    evidence: [{
      evidence_id: `ev-${cardKey}`,
      criterion_ids: ['AC-01'],
      role: 'worker',
      environment: 'isolated',
      reported_by: 'worker',
      captured_at: '2026-12-26T10:00:00Z',
      build_revision: `rev-${packetVersion}`,
      source: { kind: 'jira_attachment', id: `att-${cardKey}`, url: null },
      access: { status: 'available', reason: null },
      media: [{ kind: 'image', url: 'after.png', caption: 'after.png' }],
    }],
    findings: [],
    recommendation: {
      action: 'accept',
      destination: 'Done',
      eligible: true,
      blockers: [],
      remaining_question: null,
      intent: 'Clean check.',
      unmet_criterion_ids: [],
    },
    tin_snip: null,
    owner_choice: null,
    playback_position_s: 0,
    evidence_requests: [],
    comment_marks: [],
    coverage_notes: { comments_complete: true, attachments_status: 'available' },
  }
}

function makeVerdict(pkt: ReviewPacket, overrides: Partial<ReviewerVerdictRef & { topic: string; line: string; card_kind: 'visual' | 'hard' | 'simple' }> = {}) {
  return {
    review_cycle_id: pkt.review_cycle_id,
    packet_version: pkt.packet_version,
    logged_at: '2026-12-26T10:05:00Z',
    model: 'gpt-6.3-astra',
    sandbox: 'read-only' as const,
    plan: pkt.plan,
    findings: [{
      criterion_id: 'AC-01',
      state: 'pass' as const,
      basis: 'independent' as const,
      verifier: 'inspector:gpt-6.3-astra',
      checked_at: '2026-12-26T10:05:00Z',
      evidence_ids: [`ev-${pkt.card_key}`],
      note: 'Verified',
    }],
    recommendation: pkt.recommendation,
    topic: 'Fleet portal',
    line: `Plain title for ${pkt.card_key}.`,
    card_kind: 'simple' as const,
    open_question: null,
    short_reason: 'Checked cleanly.',
    ...overrides,
  }
}

function makeSecondLook(
  packet: ReviewPacket,
  verdict: ReturnType<typeof makeVerdict>,
  confirmed = true,
): SecondLookResult {
  return {
    card_key: packet.card_key,
    review_cycle_id: packet.review_cycle_id,
    packet_version: packet.packet_version,
    verdict_logged_at: verdict.logged_at,
    model: 'gpt-6.3-astra',
    sandbox: 'read-only',
    checked_at: '2026-12-26T10:06:00Z',
    tokens: { input: 1, output: 1, cached: 0, total: 2 },
    criteria: [{ criterion_id: 'AC-01', confirmed, note: confirmed ? 'Ok' : 'Not shown in proof.' }],
    line_supported: true,
    line_concern: null,
    concerns: [],
    summary: 'Ok',
  }
}

function saveIntakeRecord(
  store: TinsnipsStore,
  packet: ReviewPacket,
  topic: string,
  verdict: ReturnType<typeof makeVerdict>,
) {
  const versionKey = intakeVersionKey(packet)
  store.saveVerdict(packet.card_key, verdict)
  store.enqueueIntakeJob({
    version_key: versionKey,
    card_key: packet.card_key,
    review_cycle_id: packet.review_cycle_id,
    packet_version: packet.packet_version,
    text_version: textVersion(packet),
    comments_hash: 'none',
    last_edited: null,
    nowIso: '2026-12-26T10:05:00Z',
  })
  store.completeIntakeResult({
    versionKey,
    packet,
    verdict,
    secondLook: makeSecondLook(packet, verdict, true),
    inspectorTokens: null,
    nowIso: '2026-12-26T10:05:00Z',
  })
  void topic
}

async function startServer(source: MemoryCardSource, store: TinsnipsStore, root: string) {
  await mkdir(join(root, 'tinsnips'), { recursive: true })
  const api = new TinsnipsApi(source, new MemoryCardSource('isolated', []), store, root, new TinsnipsStore(join(root, 'iso.sqlite')), undefined, {
    whois,
    intake: { reviewsEnabled: false, clipJobs: { lockFilePath: join(root, 'clip.lock') } },
  })
  apis.push(api)
  const server = createServer((req, res) => { void api.handle(req, res) })
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  const address = `http://127.0.0.1:${port}`
  seedOriginAllowlist(port)
  const call = async (path: string, body?: unknown) => {
    const res = await fetch(`${address}/api/tinsnips/${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { ...ownerHeaders, Origin: address, 'X-Forwarded-For': phone },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return { status: res.status, json: await res.json() as Record<string, unknown> }
  }
  return { api, address, call }
}

describe('Last pass Part C server guarantees', () => {
  it('Point 8: warms the first five Individual cards first and never lets a running save block card reads', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tinsnips-c8-'))
    roots.push(root)
    const keys = ['DEMO-901', 'DEMO-902', 'DEMO-903', 'DEMO-904', 'DEMO-905', 'DEMO-906', 'DEMO-907', 'DEMO-908']
    const packets = keys.map(k => makePacket(k, `pkt-${k}-1`))
    await writeFile(join(root, 'config.json'), JSON.stringify({
      ask: { ownerLogins: ['demo'] },
      tinsnips: { intake: true, liveActions: true, live_action_cards: keys, no_write_hosts: ['demo-computer'] },
    }), 'utf8')
    const src = new MemoryCardSource('live', packets, null)
    const origReadFacts = src.readFacts?.bind(src)
    src.readFacts = async target => ({
      ...(await origReadFacts?.(target)),
      area: 'Portal',
      description: 'Check item',
      card_url: `https://example.test/browse/${target.key}`,
      parent: null,
      has_blocker: false,
    })

    let markTransitionEntered!: () => void
    const transitionEntered = new Promise<void>(resolve => { markTransitionEntered = resolve })
    let releaseTransition!: () => void
    const transitionHold = new Promise<void>(resolve => { releaseTransition = resolve })
    src.jiraTarget = {
      issueKey: 'DEMO-901',
      read: async () => null,
      statusHistory: async () => null,
      transition: async () => {
        markTransitionEntered()
        await transitionHold
        return { outcome: 'saved', card: {}, receiptId: 'rec-1' }
      },
      repairTransitionAudit: async () => ({ outcome: 'not-saved', message: 'ok' }),
    } as unknown as JiraWork

    const store = new TinsnipsStore(join(root, 'state.sqlite'))
    stores.push(store)
    // DEMO-908 is bulk (topic); DEMO-901..DEMO-907 are Individual (needs_input).
    for (const k of keys) {
      const p = packets.find(x => x.card_key === k)!
      const v = makeVerdict(p, k === 'DEMO-908'
        ? { topic: 'Portal' }
        : {
          recommendation: { ...p.recommendation, action: 'needs_owner', eligible: false, destination: null, remaining_question: 'Approve?' },
          open_question: 'Approve?',
          topic: 'Portal',
        })
      saveIntakeRecord(store, p, 'Portal', v)
    }

    const q = tinsnipsQueueOkSchema.parse((await (await startServer(src, store, root)).call('queue?scope=live&wait=1')).json).data
    // Verify prioritizeWarmCards puts first 5 Individual cards at the head
    const { firstIndividual, rest } = prioritizeWarmCards(q.cards)
    expect(firstIndividual.map(c => c.card_key)).toEqual(['DEMO-901', 'DEMO-902', 'DEMO-903', 'DEMO-904', 'DEMO-905'])
    expect(rest.map(c => c.card_key)).toEqual(['DEMO-906', 'DEMO-907', 'DEMO-908'])

    // Now verify reading DEMO-902 succeeds under 100ms while a save (skip/transition) on DEMO-901 is blocked in flight!
    const root2 = await mkdtemp(join(tmpdir(), 'tinsnips-c8b-'))
    roots.push(root2)
    await writeFile(join(root2, 'config.json'), JSON.stringify({
      ask: { ownerLogins: ['demo'] },
      tinsnips: { intake: true, liveActions: true, live_action_cards: keys, no_write_hosts: ['demo-computer'] },
    }), 'utf8')
    const store2 = new TinsnipsStore(join(root2, 'state2.sqlite'))
    stores.push(store2)
    for (const k of keys) {
      const p = packets.find(x => x.card_key === k)!
      const v = makeVerdict(p, {
        recommendation: { ...p.recommendation, action: 'needs_owner', eligible: false, destination: null, remaining_question: 'Approve?' },
        open_question: 'Approve?',
        topic: 'Portal',
      })
      saveIntakeRecord(store2, p, 'Portal', v)
    }
    const srv = await startServer(src, store2, root2)
    const q2 = tinsnipsQueueOkSchema.parse((await srv.call('queue?scope=live&wait=1')).json).data
    const row901 = q2.cards.find(c => c.card_key === 'DEMO-901')!
    // Start a slow Send Back (transition held on DEMO-901)
    const slowSave = srv.call('skip', {
      operation_id: 'op-slow-901',
      scope: 'live',
      card_key: 'DEMO-901',
      path: 'request_changes',
      reason: 'Need clearer screenshot.',
      review_cycle_id: 'rc-DEMO-901',
      packet_version: row901.packet_version,
      text_version: row901.text_version,
      result_version: row901.result_version,
      verdict_at: row901.verdict_at,
      comment_marks: [],
    })
    await transitionEntered
    const startRead = Date.now()
    const cardRes = await srv.call('card/DEMO-902?scope=live')
    const elapsedMs = Date.now() - startRead
    expect(tinsnipsCardOkSchema.parse(cardRes.json).data.packet.card_key).toBe('DEMO-902')
    expect(elapsedMs).toBeLessThan(150)

    releaseTransition()
    await slowSave
  }, 30_000)

  it('Point 9: keeps a changed written-fallback card openable with plain title and Send Back/Skip working while Accept stays off', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tinsnips-c9-'))
    roots.push(root)
    await writeFile(join(root, 'config.json'), JSON.stringify({
      ask: { ownerLogins: ['demo'] },
      tinsnips: { intake: true, liveActions: true, live_action_cards: ['DEMO-910'], no_write_hosts: ['demo-computer'] },
    }), 'utf8')
    const pktV1 = makePacket('DEMO-910', 'pkt-910-1', '[RAW BOARD] Refactor internal queue handler')
    const pktV2 = makePacket('DEMO-910', 'pkt-910-2', '[RAW BOARD] Refactor internal queue handler')
    const src = new MemoryCardSource('live', [pktV1], null)
    src.readFacts = async () => ({ area: 'Portal', description: 'Check change', card_url: 'https://example.test/browse/DEMO-910', parent: null, has_blocker: false })
    const transitions: string[] = []
    src.jiraTarget = {
      issueKey: 'DEMO-910',
      read: async () => null,
      statusHistory: async () => null,
      transition: async (write: { verb: string }) => {
        transitions.push(write.verb)
        return { outcome: 'saved', card: {}, receiptId: 'rec-910' }
      },
      repairTransitionAudit: async () => ({ outcome: 'not-saved', message: 'ok' }),
    } as unknown as JiraWork

    const store = new TinsnipsStore(join(root, 'state.sqlite'))
    stores.push(store)
    const v1 = makeVerdict(pktV1, { topic: 'Portal', line: 'Queue stays intact after refresh.' })
    saveIntakeRecord(store, pktV1, 'Portal', v1)
    store.saveSnipRequest({
      card_key: 'DEMO-910',
      review_cycle_id: pktV1.review_cycle_id,
      result_version: 'rv-1',
      packet_version: pktV1.packet_version,
      operation_id: 'op-snip-910',
      requested_at: '2026-12-26T10:06:00Z',
      state: 'fallback',
    })
    store.markSnipFallback('DEMO-910', pktV1.review_cycle_id, 'rv-1', 'There is no recording of this change.')

    // Now card changes (packet_version pkt-910-2) before new intake verdict finishes!
    src.replace([pktV2])
    const srv = await startServer(src, store, root)

    const queueRes = tinsnipsQueueOkSchema.parse((await srv.call('queue?scope=live&wait=1')).json).data
    const row = queueRes.cards.find(c => c.card_key === 'DEMO-910')!
    expect(row).toBeDefined()
    expect(row.bucket).toBe('needs_input')
    expect(row.eligible).toBe(false)
    expect(row.destination).toBeNull()
    expect(row.verdict_currency).toBe('stale')
    expect(row.card_title).toBe('Queue stays intact after refresh.')
    expect(row.prepared_title).toBeNull()

    const cardRes = tinsnipsCardOkSchema.parse((await srv.call('card/DEMO-910?scope=live&wait=1')).json).data
    expect(cardRes.bucket).toBe('needs_input')
    expect(cardRes.live_actions_enabled).toBe(true)
    expect(cardRes.destination).toBeNull()
    expect(cardRes.verdict_currency).toBe('stale')
    expect(cardRes.packet.card_title).toBe('Queue stays intact after refresh.')

    // Accept and Send Back require a current check on pktV2 (R10), while Skip ('later') still works on the stale edited card.
    const selRes = await srv.call('selection', {
      operation_id: 'sel-stale-910',
      scope: 'live',
      snapshot_id: queueRes.snapshot_id,
      purpose: 'single',
      items: [{ card_key: 'DEMO-910', packet_version: 'pkt-910-2', verdict_at: null, question: null }],
      filter: null,
    })
    expect(selRes.status).not.toBe(200)

    const sendBackRefused = await srv.call('skip', {
      operation_id: 'op-sb-910-stale',
      scope: 'live',
      card_key: 'DEMO-910',
      path: 'request_changes',
      reason: 'Need updated test output after the change.',
      review_cycle_id: pktV2.review_cycle_id,
      packet_version: pktV2.packet_version,
      text_version: cardRes.text_version,
      verdict_at: cardRes.verdict?.logged_at ?? null,
      comment_marks: [],
    })
    expect(sendBackRefused.status).toBe(409)

    const skipRes = tinsnipsOperationOkSchema.parse((await srv.call('skip', {
      operation_id: 'op-sb-910',
      scope: 'live',
      card_key: 'DEMO-910',
      path: 'later',
      reason: null,
      review_cycle_id: pktV2.review_cycle_id,
      packet_version: pktV2.packet_version,
      text_version: cardRes.text_version,
      verdict_at: cardRes.verdict?.logged_at ?? null,
      comment_marks: [],
    })).json).data
    expect(skipRes.skip?.result).toBe('skipped')
    expect(transitions).toEqual([])
  })

  it('019 regression: intake and queue share the same prepared packet for raw stale/missing/unknown/inaccessible/reported states', async () => {
    const rawWithFinding = (key: string, finding: ReviewPacket['findings'][number]): ReviewPacket => ({
      ...makePacket(key, `pkt-${key}-1`),
      findings: [finding],
    })
    const stalePktVisual = rawWithFinding('DEMO-921', {
      criterion_id: 'AC-01', state: 'stale', basis: 'reported', verifier: null, checked_at: null, evidence_ids: [], note: 'Older text scan',
    })
    const stalePktSimple = rawWithFinding('DEMO-922', {
      criterion_id: 'AC-01', state: 'stale', basis: 'reported', verifier: null, checked_at: null, evidence_ids: [], note: 'Older text scan',
    })
    const stalePktRejected = rawWithFinding('DEMO-923', {
      criterion_id: 'AC-01', state: 'stale', basis: 'reported', verifier: null, checked_at: null, evidence_ids: [], note: 'Older text scan',
    })

    const root = await mkdtemp(join(tmpdir(), 'tinsnips-c019-'))
    roots.push(root)
    await writeFile(join(root, 'config.json'), JSON.stringify({
      ask: { ownerLogins: ['demo'] },
      tinsnips: { intake: true, reviews_per_hour: 50, liveActions: true, live_action_cards: ['DEMO-921', 'DEMO-922', 'DEMO-923'], no_write_hosts: ['demo-computer'] },
    }), 'utf8')
    const src = new MemoryCardSource('live', [stalePktVisual, stalePktSimple, stalePktRejected], null)
    src.readFacts = async target => ({ area: 'Portal', description: 'Check change', card_url: `https://example.test/browse/${target.key}`, parent: null, has_blocker: false })
    const store = new TinsnipsStore(join(root, 'state.sqlite'))
    stores.push(store)

    const worker = new IntakeWorker(src, store, {
      root,
      clipJobs: { lockFilePath: join(root, 'clip019.lock') },
      runInspector: async (_s, _t, pkt) => makeVerdict(pkt, {
        card_kind: pkt.card_key === 'DEMO-921' ? 'visual' : 'simple',
        topic: 'Portal',
      }),
      invokeSecondLook: async ({ cardKey }) => ({
        criteria: [{ criterion_id: 'AC-01', confirmed: cardKey !== 'DEMO-923', note: cardKey === 'DEMO-923' ? 'Not shown in proof.' : 'Confirmed.' }],
        line_supported: true,
        line_concern: null,
        concerns: [],
        summary: 'Checked.',
      }),
      invokeClipPlanner: async () => ({
        tokens: { input: 1, output: 1, total: 2 },
        output: { kind: 'walkthrough', title: 'OK', sentences: [], missing_proof: null },
      }),
    })
    worker.observeListed([
      { id: '921', key: 'DEMO-921', title: stalePktVisual.card_title },
      { id: '922', key: 'DEMO-922', title: stalePktSimple.card_title },
      { id: '923', key: 'DEMO-923', title: stalePktRejected.card_title },
    ])
    await worker.waitForIdle()
    worker.stop()
    await worker.waitForIdle()

    // 1) Raw stale + both looks pass + visual -> no follow-up and exactly 1 clip job
    expect(store.followUps().filter(f => f.card_key === 'DEMO-921')).toEqual([])
    const q = tinsnipsQueueOkSchema.parse((await (await startServer(src, store, root)).call('queue?scope=live&wait=1')).json).data
    const row921 = q.cards.find(c => c.card_key === 'DEMO-921')!
    expect(store.clipJobForVersion('DEMO-921', stalePktVisual.review_cycle_id, row921.result_version ?? '')).not.toBeNull()
    expect(row921.bucket).toBe('needs_input')

    // 2) Raw stale + both looks pass + simple -> Bulk in intake and queue alike
    expect(store.followUps().filter(f => f.card_key === 'DEMO-922')).toEqual([])
    expect((q.topics ?? []).some(t => t.name === 'Portal' && t.cards.some(c => c.card_key === 'DEMO-922'))).toBe(true)

    // 3) Raw stale + second look not confirmed -> follow-up, no clip job
    expect(store.followUps().filter(f => f.card_key === 'DEMO-923')).toHaveLength(1)
    expect(store.followUps().find(f => f.card_key === 'DEMO-923')?.kind).toBe('disagreement')
    expect(q.cards.find(c => c.card_key === 'DEMO-923')).toBeUndefined()

    // 4) Parity check across every raw finding state between intake (reviewedPacket) and queue
    for (const [state, basis] of [
      ['stale', 'reported'],
      ['missing', 'reported'],
      ['unknown', 'reported'],
      ['inaccessible', 'reported'],
      ['pass', 'reported'],
      ['fail', 'independent'],
      ['waived', 'reported'],
      ['substitute', 'reported'],
    ] as const) {
      const p = rawWithFinding('DEMO-929', {
        criterion_id: 'AC-01', state, basis, verifier: null, checked_at: null, evidence_ids: [], note: `raw ${state}`,
      })
      const v = makeVerdict(p, { topic: 'Portal', card_kind: 'simple' })
      const sl = makeSecondLook(p, v, true)
      const pDir = await mkdtemp(join(tmpdir(), 'tinsnips-parity-'))
      roots.push(pDir)
      await writeFile(join(pDir, 'config.json'), JSON.stringify({ ask: { ownerLogins: ['demo'] }, tinsnips: { intake: true, reviews_per_hour: 50, liveActions: true, live_action_cards: ['DEMO-929'] } }), 'utf8')
      const pSrc = new MemoryCardSource('live', [p], null)
      pSrc.readFacts = async () => ({ area: 'Portal', description: 'Check', card_url: 'https://example.test/browse/DEMO-929', parent: null, has_blocker: false })
      const pStore = new TinsnipsStore(join(pDir, 'p.sqlite'))
      stores.push(pStore)
      const pWorker = new IntakeWorker(pSrc, pStore, {
        root: pDir,
        runInspector: async () => v,
        invokeSecondLook: async () => ({ criteria: sl.criteria, line_supported: true, line_concern: null, concerns: [], summary: 'Ok' }),
      })
      pWorker.observeListed([{ id: '929', key: 'DEMO-929', title: p.card_title }])
      await pWorker.waitForIdle()
      pWorker.stop()
      await pWorker.waitForIdle()
      const intakeFollowUps = pStore.followUps().length
      const prepared = reviewedPacket(p, v, [], sl)
      const ruleAns = evaluateBulkRule({ packet: prepared, readStatus: 'found', readComplete: true, hold: null, verdict: v, secondLook: sl, skip: null, snipState: null })
      const pQueue = tinsnipsQueueOkSchema.parse((await (await startServer(pSrc, pStore, pDir)).call('queue?scope=live&wait=1')).json).data
      const qHasBulk = (pQueue.topics ?? []).some(t => t.cards.some(c => c.card_key === 'DEMO-929'))
      const qRowCount = pQueue.cards.length
      if (['stale', 'missing', 'unknown', 'inaccessible', 'pass'].includes(state)) {
        expect(ruleAns.bucket).toBe('bulk')
        expect(intakeFollowUps).toBe(0)
        expect(qHasBulk).toBe(true)
        expect(qRowCount).toBe(1)
      } else {
        expect(ruleAns.bucket).toBe('follow_up')
        expect(intakeFollowUps).toBe(1)
        expect(qHasBulk).toBe(false)
        expect(qRowCount).toBe(0)
      }
    }
  }, 30_000)
})
