import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it, onTestFinished } from 'vitest'
import { TINSNIPS_API_FIXTURE_V1 as fixture } from '../../../shared/tinsnipsApi.fixture'
import { COMMENT_ADDED_MESSAGE, type ReviewPacket } from '../../../shared/reviewPacket'
import { tinsnipsOperationAnswerSchema, tinsnipsOperationOkSchema, tinsnipsQueueOkSchema, tinsnipsSelectionOkSchema, type TinsnipsScope } from '../../../shared/tinsnipsApi'
import { displayed, seedPlacedResult } from './liveApi'
import { TinsnipsApi } from '../api'
import { IsolatedSource } from '../isolated'
import type { Reviewer } from '../review'
import type { CardSource } from '../source'
import { TinsnipsStore } from '../store'

const verdictFor = (packet: ReviewPacket) => ({ packet_version: packet.packet_version, review_cycle_id: packet.review_cycle_id,
  logged_at: new Date().toISOString(), recommendation: packet.recommendation, findings: packet.findings,
  owner_note: { asked_for: 'Keep the sample checkout easy to finish.', got: 'The sample screen shows the requested change.',
    not_perfect: null, question: packet.recommendation.remaining_question ?? 'Accept this?', more: 'Inspector recorded the sample proof for this card.' } })
const unclear: Reviewer = async (_source, _target, packet) => verdictFor(packet)

async function setup(liveActions = false) {
  const root = await mkdtemp(join(tmpdir(), 'review-requests-'))
  const live = new TinsnipsStore(join(root, 'live.sqlite'))
  const store = new TinsnipsStore(join(root, 'isolated.sqlite'))
  const packets = structuredClone(fixture.cards.map(row => row.packet))
  const source = new IsolatedSource(root, store, packets)
  const other = new IsolatedSource(join(root, 'control'), live, structuredClone(packets))
  for (const row of fixture.cards) if (row.verdict) {
    store.saveVerdict(row.packet.card_key, row.verdict)
    seedPlacedResult(live, row.packet, row.verdict)
  }
  const switchLive = (on: boolean) => writeFile(join(root, 'config.json'),
    JSON.stringify({ ask: { ownerLogins: ['demo'], bridgeToken: 'x'.repeat(32) }, tinsnips: { liveActions: on, intake: true, owner_devices: ['demo-phone'] } }))
  await switchLive(liveActions)
  const servers: Array<ReturnType<typeof createServer>> = []
  onTestFinished(async () => {
    for (const server of servers) { server.closeAllConnections(); server.close() }
    store.close()
    live.close()
    await rm(root, { recursive: true, force: true })
  })
  /** Starting again on the same stores is a restart. */
  const start = async (reviewer: Reviewer = unclear) => {
    const liveSource: CardSource = { kind: 'live', label: null, jiraTarget: other.jiraTarget,
      listReviewCards: () => other.listReviewCards(), readPacket: target => other.readPacket(target) }
    const api = new TinsnipsApi(liveSource, source, live, root, store, reviewer,
      { intake: { reviewsEnabled: false }, whois: async () => ({ Node: { ComputedName: 'demo-phone', Name: 'demo-phone.sample.example.' } }) })
    const server = createServer((req, res) => void api.handle(req, res))
    servers.push(server)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/api/tinsnips/'
    return async (route: string, body?: unknown) => (await fetch(base + route, { method: body ? 'POST' : 'GET', body: JSON.stringify(body),
      headers: { 'Tailscale-User-Login': 'demo', 'X-Tinstar-UI': '1', 'X-Forwarded-For': '192.0.2.10' } })).json()
  }
  return { start, switchLive, source, other, store, packets }
}
type Call = Awaited<ReturnType<Awaited<ReturnType<typeof setup>>['start']>>
async function select(call: Call, scope: TinsnipsScope, key: string) {
  const queue = tinsnipsQueueOkSchema.parse(await call('queue?scope=' + scope)).data
  return tinsnipsSelectionOkSchema.parse(await call('selection', { operation_id: 'select', scope, snapshot_id: queue.snapshot_id, purpose: 'batch',
    items: [{ card_key: key, packet_version: queue.cards.find(row => row.card_key === key)!.packet_version,
      verdict_at: queue.cards.find(row => row.card_key === key)!.verdict_at, question: null }] })).data
}
const laterFor = (packet: ReviewPacket) => displayed({ operation_id: 'request', scope: 'isolated', card_key: packet.card_key,
  review_cycle_id: packet.review_cycle_id, packet_version: packet.packet_version, path: 'later' })

it('does not approve when a comment arrives after the owner chose the card', async () => {
  const { start, source, packets } = await setup()
  const call = await start()
  const selection = await select(call, 'isolated', 'DEMO-202')
  packets.find(row => row.card_key === 'DEMO-202')!.comment_marks = [{ id: '9', at: new Date().toISOString(), hash: 'a' }]
  const answer = tinsnipsOperationOkSchema.parse(await call('approve', { operation_id: 'approve', selection_id: selection.selection_id, confirmed: true })).data
  expect(answer.items[0]).toMatchObject({ result: 'skipped', reason: COMMENT_ADDED_MESSAGE })
  expect(source.writes).toEqual([])
})

it('keeps a historical saved more_evidence operation readable across restarts', async () => {
  const { start, store, packets } = await setup()
  const packet = packets.find(row => row.card_key === 'DEMO-202')!
  const legacyOp: Record<string, unknown> = {
    operation_id: 'legacy-more-1',
    kind: 'skip',
    selection_id: null,
    approved_by: 'demo',
    recommended_by: 'Inspector',
    recorded_at: '2026-12-20T00:00:00Z',
    reconciled: true,
    live_write: false,
    approval: null,
    review: null,
    items: [{
      card_key: 'DEMO-202',
      card_title: packet.card_title,
      result: 'skipped',
      reason: 'Need clearer capture',
      receipt: 'Evidence check finished.',
      destination: null,
      read_back_at: '2026-12-20T00:00:00Z',
    }],
    skip: {
      card_key: 'DEMO-202',
      path: 'more_evidence',
      result: 'skipped',
      reason: 'Need clearer capture',
      receipt: 'Evidence check finished.',
      evidence_request: {
        request_id: 'legacy-more-1',
        card_key: 'DEMO-202',
        review_cycle_id: packet.review_cycle_id,
        text: 'Show the receipt after a retry',
        requested_at: '2026-12-20T00:00:00Z',
        state: 'answered',
        result: { evidence_ids: [packet.evidence[0]!.evidence_id], blocker: null },
      },
      read_back_at: '2026-12-20T00:00:00Z',
    },
  }
  store.saveOperation('legacy-more-1', { answer: tinsnipsOperationAnswerSchema.parse(legacyOp), login: 'demo', writes: {} })
  const call = await start()
  const readBack = tinsnipsOperationOkSchema.parse(await call('operation/legacy-more-1')).data
  expect(readBack.skip?.path).toBe('more_evidence')
  await call('skip', laterFor(packet))
  expect(await call('skip', { ...displayed(fixture.requests.skip_request_changes), card_key: 'DEMO-202', review_cycle_id: packet.review_cycle_id, packet_version: packet.packet_version, path: 'more_evidence', request_text: 'More' }))
    .toMatchObject({ error: { code: 'BAD_REQUEST' } })
})

it('reports a returned card as done only when the reason is on it', async () => {
  const { start, source } = await setup()
  const call = await start()
  const notes = (source as unknown as { notes: Map<string, Array<{ body: unknown }>> }).notes
  const request = displayed(fixture.requests.skip_request_changes)
  const send = async () => tinsnipsOperationOkSchema.parse(await call('skip', request)).data
  const save = notes.set.bind(notes)
  notes.set = () => { throw new Error('Connection lost') }
  await send()
  expect(source.status(request.card_key)).toBe('Queued')
  expect((await send()).skip).toMatchObject({ result: 'uncertain', reason: expect.stringContaining('your reason is not on it') })
  notes.set = save
  expect((await send()).skip).toMatchObject({ result: 'skipped', reason: request.reason })
  expect(JSON.stringify(notes.get(request.card_key))).toContain(request.reason)
  expect(notes.get(request.card_key)).toHaveLength(1)
  expect(source.writes).toEqual([request.card_key])
})

it('reports a refused return as failed when the card changes during the request', async () => {
  const { start, source, store } = await setup()
  const request = displayed(fixture.requests.skip_request_changes)
  const read = source.readPacket.bind(source)
  let reads = 0
  source.readPacket = async target => {
    const packet = await read(target)
    if (++reads > 1) packet.packet_version += '-new'
    return packet
  }
  const answer = tinsnipsOperationOkSchema.parse(await (await start())('skip', request)).data
  expect(answer.skip?.result).toBe('failed')
  expect(source.status(request.card_key)).toBe('Ready for Review')
  expect(store.skip(request.card_key, request.review_cycle_id, request.packet_version)).toBeNull()
})

it('read-only operation route exposes reconciled historical skip without running new reviews', async () => {
  const { start, packets } = await setup()
  const call = await start()
  const packet = packets.find(row => row.card_key === 'DEMO-202')!
  const res = tinsnipsOperationOkSchema.parse(await call('skip', { ...laterFor(packet), operation_id: 'op-later-replay' })).data
  expect(res.skip?.result).toBe('skipped')
  expect(tinsnipsOperationOkSchema.parse(await call('operation/op-later-replay')).data.skip?.result).toBe('skipped')
})

it('keeps a missing acceptance comment pending while live writes are disabled', async () => {
  const { start, switchLive, other } = await setup(true)
  const call = await start()
  const selection = await select(call, 'live', 'DEMO-202')
  other.loseReadback.add('DEMO-202')
  const answer = tinsnipsOperationOkSchema.parse(await call('approve', { operation_id: 'approve', selection_id: selection.selection_id, confirmed: true })).data
  expect(answer.items[0]?.result).toBe('uncertain')
  await switchLive(false)
  expect(tinsnipsOperationOkSchema.parse(await call('operation/approve')).data.items[0]).toMatchObject({ result: 'uncertain', note_pending: true })
  expect(other.writes).toEqual(['DEMO-202'])
})

it('records a skip later receipt and refuses more_evidence actions', async () => {
  const { start, packets } = await setup()
  const packet = packets.find(item => item.card_key === 'DEMO-202')!
  const call = await start()
  const answer = tinsnipsOperationOkSchema.parse(await call('skip', laterFor(packet))).data
  expect(answer.skip?.result).toBe('skipped')
  expect(await call('skip', { ...laterFor(packet), operation_id: 'bad-more', path: 'more_evidence', request_text: 'More' }))
    .toMatchObject({ error: { code: 'BAD_REQUEST' } })
})

it('finalizes only unsent batch items on restart', async () => {
  const { store, start } = await setup()
  const answer = tinsnipsOperationAnswerSchema.parse(fixture.operation)
  answer.items = answer.items.slice(0, 2)
  answer.approval!.items = answer.approval!.items.slice(0, 2)
  for (const item of answer.items) item.result = 'uncertain'
  const entry = { answer, writes: { 'DEMO-202': { operation_id: 'sent' } } }
  store.saveOperation(answer.operation_id, entry)
  await start()
  const saved = store.operation(answer.operation_id) as typeof entry
  expect(saved.answer.reconciled).toBe(false)
  expect(saved.answer.items.map(item => item.result)).toEqual(['uncertain', 'failed'])
  expect(saved.answer.approval?.items[1]).toMatchObject({
    result: 'failed', reason: 'Not saved. The change was not sent. Review the card again.',
  })
})

it('refuses request_changes after a comment or replacement result', async () => {
  const { start, source, packets, store } = await setup()
  const call = await start()
  const request = displayed(fixture.requests.skip_request_changes)
  const packet = packets.find(item => item.card_key === request.card_key)!
  packet.comment_marks = [{ id: 'new', hash: 'changed', at: '2026-12-23T00:00:00Z' }]
  expect(await call('skip', request)).toMatchObject({ error: { code: 'CONFLICT' } })
  packet.comment_marks = []
  store.saveVerdict(packet.card_key, { ...store.latestVerdict(packet.card_key)!, short_reason: 'Replacement' })
  expect(await call('skip', request)).toMatchObject({ error: { code: 'CONFLICT' } })
  expect(source.writes).toEqual([])
  expect(store.requests(packet.card_key, packet.review_cycle_id)).toEqual([])
})

it('refuses single and batch approvals after a displayed comment disappears', async () => {
  const { start, packets, source, store } = await setup()
  const call = await start()
  const packet = packets.find(row => row.card_key === 'DEMO-202')!
  const marks = [{ id: '9', at: '2025-01-01T00:00:00Z', hash: 'blue' }]
  store.saveVerdict(packet.card_key, { ...store.latestVerdict(packet.card_key)!, comments_read: marks })
  for (const purpose of ['single', 'batch']) {
    packet.comment_marks = marks
    const queue = tinsnipsQueueOkSchema.parse(await call('queue?scope=isolated&wait=1')).data
    const selection = tinsnipsSelectionOkSchema.parse(await call('selection', { ...fixture.requests.selection,
      snapshot_id: queue.snapshot_id, purpose, operation_id: 'select-' + purpose, items: [fixture.requests.selection.items[0]] })).data
    packet.comment_marks = []
    const answer = tinsnipsOperationOkSchema.parse(await call('approve', { operation_id: 'approve-' + purpose,
      selection_id: selection.selection_id, confirmed: true })).data
    expect(answer.items[0]).toMatchObject({ result: 'skipped', reason: expect.stringContaining('changed') })
  }
  expect(source.writes).toEqual([])
})

it('repairs an HTTP 429 rejection of the return reason without repeating the move', async () => {
  const { start, source } = await setup()
  const call = await start()
  const target = source.jiraTarget as unknown as { fetcher: (url: string, init?: RequestInit) => Promise<Response> }
  const fetcher = target.fetcher
  let attempts = 0
  target.fetcher = async (url, init) => {
    if (init?.method === 'POST' && url.endsWith('/comment') && ++attempts === 1) return Response.json({}, { status: 429 })
    return fetcher(url, init)
  }
  const request = displayed(fixture.requests.skip_request_changes)
  const send = async () => tinsnipsOperationOkSchema.parse(await call('skip', request)).data
  expect((await send()).skip).toMatchObject({ result: 'uncertain', reason: expect.stringContaining('your reason is not on it') })
  expect(source.status(request.card_key)).toBe('Queued')
  expect(attempts).toBe(1)
  expect((await send()).skip).toMatchObject({ result: 'skipped', reason: request.reason })
  expect((await send()).reconciled).toBe(true)
  expect(attempts).toBe(2)
  expect(source.writes).toEqual([request.card_key])
})

async function holdRequest(call: Call) {
  const queue = tinsnipsQueueOkSchema.parse(await call('queue?scope=isolated&wait=1')).data
  return {
    operation_id: 'review-hold', confirmed: true, destination: 'Done',
    selection: { ...fixture.requests.selection, purpose: 'single', filter: null,
      snapshot_id: queue.snapshot_id, items: [fixture.requests.selection.items[0]!] },
  }
}

it('cancels before dispatch, including Undo racing the original request and a repeated POST', async () => {
  const { start, source } = await setup()
  const call = await start()
  const held = await holdRequest(call)
  const undo = { scope: 'isolated', operation_id: held.operation_id }
  expect(await call('hold-approval', held)).toMatchObject({ data: { working: true, reconciled: false } })
  expect(await call('undo-approval', undo)).toMatchObject({ data: { cancelled: true } })
  expect(await call('hold-approval', held)).toMatchObject({ data: { cancelled: true, working: false } })
  const next = await start()
  expect(await next('undo-approval', { ...undo, operation_id: 'late' })).toMatchObject({ data: { cancelled: true } })
  expect(await next('hold-approval', { ...held, operation_id: 'late' })).toMatchObject({ data: { cancelled: true } })
  expect(await next('operation/review-hold')).toMatchObject({ data: { cancelled: true } })
  expect(source.writes).toEqual([])
})

it('restarts from a held decision, applies it once without a browser and refuses late Undo', async () => {
  const { start, source, store } = await setup()
  const call = await start()
  const held = await holdRequest(call)
  const posts = await Promise.all([call('hold-approval', held), call('hold-approval', held)])
  expect(posts.every(row => row.data?.working)).toBe(true)
  expect(source.writes).toEqual([])
  // Simulate a restart after the deadline, before the old process timer could fire.
  store.db.prepare('UPDATE approval_holds SET due=0').run()
  const restarted = await start()
  await expect.poll(() => source.writes).toEqual(['DEMO-202'])
  await expect.poll(async () => (await restarted('operation/review-hold')).data?.items[0]?.result).toBe('accepted')
  expect(await restarted('undo-approval', { scope: 'isolated', operation_id: held.operation_id })).toMatchObject({ error: { code: 'CONFLICT' } })
  expect(await restarted('hold-approval', held)).toMatchObject({ data: { items: [{ result: 'accepted' }] } })
  expect(await restarted('hold-approval', { ...held, destination: 'Changed' })).toMatchObject({ error: { code: 'CONFLICT' } })
  expect(source.writes).toEqual(['DEMO-202'])
})

it.each(['changed', 'refused'])('reports an approval %s during the Undo interval without confirming it', async failure => {
  const { start, source, store, packets } = await setup()
  const call = await start()
  const held = await holdRequest(call)
  await call('hold-approval', held)
  if (failure === 'changed') packets.find(item => item.card_key === 'DEMO-202')!.packet_version += '-new'
  else source.failures.add('DEMO-202')
  store.db.prepare('UPDATE approval_holds SET due=0').run()
  const restarted = await start()
  await expect.poll(async () => (await restarted('operation/review-hold')).data?.items[0]?.result)
    .toBe(failure === 'changed' ? 'skipped' : 'failed')
  expect(source.writes).toEqual([])
})

function interceptNotes(source: IsolatedSource, post: (deliver: () => Promise<Response>) => Promise<Response>) {
  const target = source.jiraTarget as unknown as { fetcher: (url: string, init?: RequestInit) => Promise<Response> }
  const original = target.fetcher
  target.fetcher = (url, init) => init?.method === 'POST' && url.endsWith('/comment')
    ? post(() => original(url, init)) : original(url, init)
  return (source as unknown as { notes: Map<string, unknown[]> }).notes
}

it('delivers a return in the background after a worker starts, preserving newer work and the exact reason', async () => {
  const { start, store, source } = await setup()
  const call = await start()
  const request = { ...displayed(fixture.requests.skip_request_changes), reason: 'Keep both values.\nUse fifteen minutes.' }
  let posts = 0
  const notes = interceptNotes(source, async deliver => ++posts === 1 ? Response.json({}, { status: 429 }) : deliver())
  expect(await call('skip', request)).toMatchObject({ data: { working: true, reconciled: false } })
  store.db.prepare("UPDATE demo_status SET status='In Progress' WHERE card_key=?").run(request.card_key)
  await expect.poll(() => store.operation(request.operation_id), { timeout: 4500 })
    .toMatchObject({ answer: { reconciled: true, skip: { result: 'skipped', reason: request.reason, note_pending: false } } })
  expect(source.status(request.card_key)).toBe('In Progress')
  expect(notes.get(request.card_key)).toHaveLength(1)
  expect(JSON.stringify(notes.get(request.card_key))).toContain('Use fifteen minutes.')
  expect(source.writes).toEqual([request.card_key])
}, 9000)

it('finds the already delivered review note when the acknowledgement was lost', async () => {
  const { start, source } = await setup()
  const call = await start()
  const request = displayed(fixture.requests.skip_request_changes)
  const notes = interceptNotes(source, async deliver => { await deliver(); throw new Error('Lost acknowledgement') })
  await call('skip', request)
  const answers = await Promise.all([call('skip', request), call('skip', request)])
  for (const answer of answers) expect(answer.data.skip).toMatchObject({ result: 'skipped', reason: request.reason })
  expect(notes.get(request.card_key)).toHaveLength(1)
  expect(source.writes).toEqual([request.card_key])
})

it.each([['DEMO-202', 'Done'], ['DEMO-203', 'Waiting for Prod Release']] as const)(
  'recovers the acceptance comment for %s in %s after restart and concurrent reads', async (key, destination) => {
  const { start, source, store } = await setup()
  const call = await start()
  const selection = await select(call, 'isolated', key)
  let posts = 0
  const notes = interceptNotes(source, async deliver => ++posts === 1 ? Response.json({}, { status: 403 }) : deliver())
  const request = { operation_id: 'recover-note', selection_id: selection.selection_id, confirmed: true }
  expect(await call('approve', request)).toMatchObject({ data: { working: true, items: [{ result: 'uncertain', note_pending: true }] } })
  const reopened = await start()
  const read = () => reopened('approve', request)
  await Promise.all([read(), read(), call('approve', request)])
  expect(store.operation(request.operation_id)).toMatchObject({ answer: {
    reconciled: true, items: [{ result: 'accepted', note_pending: false }],
    approval: { items: [{ result: 'accepted', note_pending: false }] },
  } })
  expect(notes.get(key)).toHaveLength(1)
  expect(JSON.stringify(notes.get(key))).toContain('Accepted on the review page.')
  expect(source.status(key)).toBe(destination)
  expect(source.writes).toEqual([key])
  expect(posts).toBe(2)
})

it('stops automatic attempts on persistent refusal and repairs only the missing reason on retry', async () => {
  const { start, source } = await setup()
  const call = await start()
  const request = displayed(fixture.requests.skip_request_changes)
  let refuse = true
  const notes = interceptNotes(source, async deliver => refuse ? Response.json({}, { status: 403 }) : deliver())
  for (let i = 0; i < 4; i++) await call('skip', request)
  expect((await call('skip', request)).data).toMatchObject({
    working: false, reconciled: false, skip: { result: 'uncertain', reason: expect.stringContaining('Try again') },
  })
  refuse = false
  expect((await call('operation/' + request.operation_id)).data).toMatchObject({ reconciled: false, working: false })
  expect(notes.get(request.card_key)).toBeUndefined()
  expect((await call('retry-comment/' + request.operation_id, {})).data).toMatchObject({ reconciled: true, skip: { reason: request.reason } })
  expect(notes.get(request.card_key)).toHaveLength(1)
  expect(source.writes).toEqual([request.card_key])
})
