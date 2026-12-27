import { createServer, type Server } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { TINSNIPS_API_FIXTURE_V1 } from '../../../shared/tinsnipsApi.fixture'
import { tinsnipsOperationOkSchema, tinsnipsSelectionOkSchema } from '../../../shared/tinsnipsApi'
import { seedOriginAllowlist } from '../../api/originAllowlist'
import { TinsnipsApi } from '../api'
import { IsolatedSource } from '../isolated'
import { MemoryCardSource } from '../source'
import { SnapshotKeeper } from '../snapshot'
import { intakeVersionKey, TinsnipsStore } from '../store'

const roots: string[] = []
const servers: Server[] = []
const stores: TinsnipsStore[] = []
const ownerHeaders = { 'Tailscale-User-Login': 'demo', 'X-Tinstar-UI': '1', 'Content-Type': 'application/json' }

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => {
    server.closeAllConnections()
    server.close(() => resolve())
  })))
  for (const store of stores.splice(0)) store.close()
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

it('answers cold start under 2s with actionable topic cards first even when 100 unrelated reads take 5s', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tinsnips-pass2-cold-'))
  roots.push(root)
  process.env.TINSTAR_CONFIG_HOME = root
  const template = TINSNIPS_API_FIXTURE_V1.cards[1]!
  const packets = Array.from({ length: 125 }, (_, index) => {
    const packet = structuredClone(template.packet)
    packet.card_key = `DEMO-${500 + index}`
    packet.card_title = `Sample card ${index + 1}`
    packet.review_cycle_id = `rc-${packet.card_key}`
    packet.packet_version = `pkt-${packet.card_key}`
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
      checked_at: '2026-12-24T00:00:00Z',
      evidence_ids: [packet.evidence[0]!.evidence_id],
      note: 'Verified.',
    }))
    return packet
  })
  const store = new TinsnipsStore(':memory:')
  stores.push(store)
  for (const [i, packet] of packets.entries()) {
    const verdict = {
      schema: 'tinstar.inspector-verdict.v1',
      card_key: packet.card_key,
      review_cycle_id: packet.review_cycle_id,
      packet_version: packet.packet_version,
      logged_at: template.verdict!.logged_at,
      comments_read: packet.comment_marks,
      plan: packet.plan,
      findings: packet.findings,
      recommendation: {
        ...template.verdict!.recommendation,
        action: 'accept' as const,
        eligible: true,
        destination: 'Done' as const,
        blockers: [],
        remaining_question: null,
        unmet_criterion_ids: [],
      },
      short_reason: 'Verified.',
    }
    if (i >= 100 && i < 105) {
      Object.assign(verdict, { topic: 'Fleet portal', line: `Sample topic card ${i + 1}`, card_kind: 'simple' })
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
    } else {
      store.saveVerdict(packet.card_key, verdict)
    }
  }
  const source = new IsolatedSource(root, store, packets)
  const read = source.readPacket.bind(source)
  const abort = new AbortController()
  source.readPacket = async target => {
    const num = Number(target.key.replace('DEMO-', '')) - 500
    if (num < 100 && !abort.signal.aborted) {
      await new Promise<void>(resolve => {
        const done = () => { clearTimeout(timer); resolve() }
        const timer = setTimeout(done, 5000)
        timer.unref?.()
        abort.signal.addEventListener('abort', done, { once: true })
      })
    }
    return read(target)
  }

  const keeper = new SnapshotKeeper(store, () => false, undefined, root)
  try {
    const started = Date.now()
    const snap = await keeper.queue(source)
    const elapsed = Date.now() - started
    expect(elapsed).toBeLessThan(2000)
    expect(snap.answer.cards).toHaveLength(125)
    expect(snap.answer.refreshing).toBe(true)
    expect(snap.answer.topics?.find(t => t.name === 'Fleet portal')?.cards).toHaveLength(5)
  } finally {
    abort.abort()
    await keeper.queue(source, { wait: true }).catch(() => {})
  }
})

it('refuses a changed card by name in a batch selection while still saving the unchanged siblings', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tinsnips-pass2-batch-'))
  roots.push(root)
  process.env.TINSTAR_CONFIG_HOME = root
  await writeFile(join(root, 'config.json'), JSON.stringify({ ask: { ownerLogins: ['demo'], bridgeToken: 'x'.repeat(32) } }))
  const live = new TinsnipsStore(join(root, 'live.sqlite'))
  const store = new TinsnipsStore(join(root, 'isolated.sqlite'))
  stores.push(live, store)
  const packets = structuredClone(TINSNIPS_API_FIXTURE_V1.cards.map(row => row.packet))
  const source = new IsolatedSource(root, store, packets)
  for (const row of TINSNIPS_API_FIXTURE_V1.cards) if (row.verdict) store.saveVerdict(row.packet.card_key, row.verdict)
  const api = new TinsnipsApi(new MemoryCardSource('live', []), source, live, root, store)
  const server = createServer((req, res) => {
    void api.handle(req, res).then(handled => { if (!handled) { res.writeHead(404); res.end() } })
  })
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  seedOriginAllowlist(port)
  const base = `http://127.0.0.1:${port}/api/tinsnips/`

  const queueRes = await fetch(base + 'queue?scope=isolated&wait=1', { headers: ownerHeaders })
  const queue = (await queueRes.json() as { data: { snapshot_id: string } }).data

  // Mutate DEMO-203 live after snapshot while DEMO-202 remains valid.
  packets.find(item => item.card_key === 'DEMO-203')!.packet_version += '-edited'

  const selRes = await fetch(base + 'selection', {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify({
      ...TINSNIPS_API_FIXTURE_V1.requests.selection,
      purpose: 'batch',
      operation_id: 'op-batch-partial',
      snapshot_id: queue.snapshot_id,
    }),
  })
  expect(selRes.status).toBe(200)
  const selection = tinsnipsSelectionOkSchema.parse(await selRes.json()).data
  expect(selection.refused).toEqual([
    expect.objectContaining({ card_key: 'DEMO-203', reason: expect.stringContaining('DEMO-203') }),
  ])
  expect(selection.items.map(item => item.card_key)).toEqual(['DEMO-202'])

  const approveRes = await fetch(base + 'approve', {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify({
      scope: 'isolated',
      operation_id: 'op-batch-approve',
      selection_id: selection.selection_id,
      confirmed: true,
    }),
  })
  const op = tinsnipsOperationOkSchema.parse(await approveRes.json()).data
  expect(op.items.map(item => [item.card_key, item.result])).toEqual([['DEMO-202', 'accepted'], ['DEMO-203', 'skipped']])
  expect(source.writes).toEqual(['DEMO-202'])
})

it('answers working: true on GET /operation/<id> while an in-flight approve is still running on the server (never 404)', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tinsnips-pass2-op-'))
  roots.push(root)
  process.env.TINSTAR_CONFIG_HOME = root
  await writeFile(join(root, 'config.json'), JSON.stringify({ ask: { ownerLogins: ['demo'], bridgeToken: 'x'.repeat(32) } }))
  const live = new TinsnipsStore(join(root, 'live.sqlite'))
  const store = new TinsnipsStore(join(root, 'isolated.sqlite'))
  stores.push(live, store)
  const packets = structuredClone(TINSNIPS_API_FIXTURE_V1.cards.map(row => row.packet))
  for (const row of TINSNIPS_API_FIXTURE_V1.cards) if (row.verdict) store.saveVerdict(row.packet.card_key, row.verdict)
  let markEntered!: () => void
  const transitionEntered = new Promise<void>(resolve => { markEntered = resolve })
  let releaseWrite!: () => void
  const writeGate = new Promise<void>(resolve => { releaseWrite = resolve })
  const source = new IsolatedSource(root, store, packets)
  const target = source.jiraTarget!
  const baseTransition = target.transition.bind(target) as (...args: unknown[]) => Promise<unknown>
  target.transition = (async (...args: unknown[]) => {
    markEntered()
    await writeGate
    return baseTransition(...args)
  }) as unknown as typeof target.transition
  const api = new TinsnipsApi(new MemoryCardSource('live', []), source, live, root, store)
  const server = createServer((req, res) => { void api.handle(req, res) })
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  seedOriginAllowlist(port)
  const base = `http://127.0.0.1:${port}/api/tinsnips/`

  const queueRes = await fetch(base + 'queue?scope=isolated&wait=1', { headers: ownerHeaders })
  expect(queueRes.status).toBe(200)
  const queue = (await queueRes.json() as { data: { snapshot_id: string } }).data
  const selRes = await fetch(base + 'selection', {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify({
      ...TINSNIPS_API_FIXTURE_V1.requests.selection,
      scope: 'isolated',
      purpose: 'batch',
      operation_id: 'op-sel-inflight',
      snapshot_id: queue.snapshot_id,
      items: [TINSNIPS_API_FIXTURE_V1.requests.selection.items[0]!],
    }),
  })
  expect(selRes.status).toBe(200)
  const sel = tinsnipsSelectionOkSchema.parse(await selRes.json()).data

  const approvePromise = fetch(base + 'approve', {
    method: 'POST',
    headers: ownerHeaders,
    body: JSON.stringify({
      scope: 'isolated',
      operation_id: 'op-app-inflight',
      selection_id: sel.selection_id,
      confirmed: true,
    }),
  })

  await transitionEntered
  const inflightRes = await fetch(base + 'operation/op-app-inflight', { headers: ownerHeaders })
  expect(inflightRes.status).toBe(200)
  const inflightOp = tinsnipsOperationOkSchema.parse(await inflightRes.json()).data
  expect(inflightOp.working).toBe(true)
  expect(inflightOp.reconciled).toBe(false)

  releaseWrite()
  const finalApprove = tinsnipsOperationOkSchema.parse(await (await approvePromise).json()).data
  expect(finalApprove.working).toBeUndefined()
  expect(finalApprove.items.map(i => i.result)).toEqual(['accepted'])
})
