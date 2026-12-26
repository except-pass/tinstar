import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it, onTestFinished } from 'vitest'
import { TINSNIPS_API_FIXTURE_V1 as fixture } from '../../../shared/tinsnipsApi.fixture'
import { COMMENT_ADDED_MESSAGE, type ReviewPacket } from '../../../shared/reviewPacket'
import { tinsnipsCardOkSchema, tinsnipsOperationAnswerSchema, tinsnipsOperationOkSchema, tinsnipsQueueOkSchema, tinsnipsReviewOkSchema, tinsnipsSelectionOkSchema, type TinsnipsScope } from '../../../shared/tinsnipsApi'
import { displayed } from './liveApi'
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
  for (const row of fixture.cards) if (row.verdict) for (const db of [store, live]) db.saveVerdict(row.packet.card_key, row.verdict)
  const switchLive = (on: boolean) => writeFile(join(root, 'config.json'),
    JSON.stringify({ ask: { ownerLogins: ['demo'], bridgeToken: 'x'.repeat(32) }, tinsnips: { liveActions: on, no_write_hosts: ['demo-computer'], live_action_cards: on ? ['DEMO-202'] : [] } }))
  await switchLive(liveActions)
  await writeFile(join(root, 'released.json'), JSON.stringify({ 'DEMO-202': live.latestVerdict('DEMO-202')!.logged_at }))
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
      { whois: async () => ({ Node: { ComputedName: 'demo-phone', Name: 'demo-phone.sample.example.' } }) })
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
const cardOf = async (call: Call, key: string) => tinsnipsCardOkSchema.parse(await call('card/' + key + '?scope=isolated')).data
async function select(call: Call, scope: TinsnipsScope, key: string) {
  const queue = tinsnipsQueueOkSchema.parse(await call('queue?scope=' + scope)).data
  return tinsnipsSelectionOkSchema.parse(await call('selection', { operation_id: 'select', scope, snapshot_id: queue.snapshot_id, purpose: 'batch',
    items: [{ card_key: key, packet_version: queue.cards.find(row => row.card_key === key)!.packet_version,
      verdict_at: queue.cards.find(row => row.card_key === key)!.verdict_at, question: null }] })).data
}
const evidenceFor = (packet: ReviewPacket) => displayed({ operation_id: 'request', scope: 'isolated', card_key: packet.card_key,
  review_cycle_id: packet.review_cycle_id, packet_version: packet.packet_version, path: 'more_evidence', request_text: 'Show the receipt after a retry' })

it('does not approve when a comment arrives after the owner chose the card', async () => {
  const { start, source, packets } = await setup()
  const call = await start()
  const selection = await select(call, 'isolated', 'DEMO-202')
  packets.find(row => row.card_key === 'DEMO-202')!.comment_marks = [{ id: '9', at: new Date().toISOString(), hash: 'a' }]
  const answer = tinsnipsOperationOkSchema.parse(await call('approve', { operation_id: 'approve', selection_id: selection.selection_id, confirmed: true })).data
  expect(answer.items[0]).toMatchObject({ result: 'skipped', reason: COMMENT_ADDED_MESSAGE })
  expect(source.writes).toEqual([])
})

it('keeps an evidence request through a deferral and a new card version until an answer resolves it', async () => {
  const { start, store, packets } = await setup()
  const packet = packets.find(row => row.card_key === 'DEMO-202')!
  const call = await start()
  await call('skip', evidenceFor(packet))
  await call('skip', { ...evidenceFor(packet), operation_id: 'later', path: 'later', request_text: null })
  expect((await cardOf(call, 'DEMO-202')).evidence_requests).toMatchObject([{ text: 'Show the receipt after a retry', state: 'blocked' }])

  packet.packet_version += '-new'
  store.saveVerdict('DEMO-202', verdictFor(packet))
  const again = await start(async (_source, _target, input) => {
    const request = input.evidence_requests.find(item => item.state === 'open')!
    return { ...verdictFor(packet), evidence_request_resolution: { request_id: request.request_id, state: 'answered', evidence_ids: [input.evidence[0]!.evidence_id], blocker: null } }
  })
  expect(await cardOf(again, 'DEMO-202')).toMatchObject({ verdict_currency: 'current', eligible: false, bucket: 'needs_input', skip_path: null,
    evidence_requests: [{ state: 'blocked' }] })

  tinsnipsReviewOkSchema.parse(await again('review/DEMO-202', { operation_id: 'refresh', scope: 'isolated', kind: 'refresh' }))
  expect(await cardOf(again, 'DEMO-202')).toMatchObject({ eligible: true, bucket: 'recommended', evidence_requests: [{ state: 'answered' }] })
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

it('ends a check that was running when the server stopped', async () => {
  const { start } = await setup()
  let started!: () => void
  const running = new Promise<void>(resolve => { started = resolve })
  const call = await start(() => { started(); return new Promise(() => {}) })
  void call('skip', displayed(fixture.requests.skip_more_evidence)).catch(() => {})
  await running
  const again = await start()
  const card = await cardOf(again, 'DEMO-204')
  expect(card.review_run).toMatchObject({ state: 'failed', message: expect.stringContaining('interrupted') })
  expect(card.evidence_requests.at(-1)).toMatchObject({ state: 'blocked', result: { blocker: expect.stringContaining('interrupted') } })
  const replay = tinsnipsOperationOkSchema.parse(await again('skip', displayed(fixture.requests.skip_more_evidence))).data
  expect(replay.review?.review_run.state).toBe('failed')
  expect(replay).toMatchObject({ reconciled: true, skip: { result: 'skipped', reason: expect.stringContaining('interrupted') },
    items: [{ result: 'skipped', reason: expect.stringContaining('interrupted') }] })
})

it.each([false, true])('rechecks a queued evidence request before starting, changed %s', async changed => {
  const { start, packets } = await setup()
  let started!: () => void
  let release!: () => void
  const running = new Promise<void>(resolve => { started = resolve })
  const finish = new Promise<void>(resolve => { release = resolve })
  const checked: string[] = []
  const call = await start(async (_source, _target, packet) => {
    checked.push(packet.card_key)
    started()
    await finish
    return verdictFor(packet)
  })
  const first = call('review/DEMO-202', { operation_id: 'first', scope: 'isolated', kind: 'refresh' })
  await running
  const second = call('skip', displayed(fixture.requests.skip_more_evidence))
  await expect.poll(async () => (await cardOf(call, 'DEMO-204')).review_run.message, { timeout: 4000 }).toBe('Waiting for another check to finish.')
  expect(checked).toEqual(['DEMO-202'])
  if (changed) packets.find(item => item.card_key === 'DEMO-204')!.packet_version += '-changed'
  release()
  await first
  const answer = tinsnipsOperationOkSchema.parse(await second).data
  expect(answer.review?.review_run.state).toBe(changed ? 'failed' : 'succeeded')
  expect(checked).toEqual(changed ? ['DEMO-202'] : ['DEMO-202', 'DEMO-204'])
  if (changed) expect(answer.skip?.receipt).toContain('changed while waiting')
})

it('confirms an unclear approval after live actions were switched off, without another write', async () => {
  const { start, switchLive, other } = await setup(true)
  const call = await start()
  const selection = await select(call, 'live', 'DEMO-202')
  const target = other.jiraTarget as unknown as { fetcher: (url: string, init?: RequestInit) => Promise<Response> }
  const fetcher = target.fetcher
  let commented = false
  let lost = false
  target.fetcher = async (url, init) => {
    const response = await fetcher(url, init)
    if (init?.method === 'POST' && url.endsWith('/comment')) commented = true
    else if (commented && !lost && (!init?.method || init.method === 'GET')) {
      lost = true
      throw new Error('Simulated lost readback')
    }
    return response
  }
  const answer = tinsnipsOperationOkSchema.parse(await call('approve', { operation_id: 'approve', selection_id: selection.selection_id, confirmed: true })).data
  expect(answer.items[0]?.result).toBe('uncertain')
  await switchLive(false)
  expect(tinsnipsOperationOkSchema.parse(await call('operation/approve')).data.items[0]?.result).toBe('accepted')
  expect(other.writes).toEqual(['DEMO-202'])
})

it('closes an answered request with its finding and clears the requested label', async () => {
  const { start, packets } = await setup()
  const packet = packets.find(item => item.card_key === 'DEMO-202')!
  const call = await start(async (_source, _target, input) => ({
    ...verdictFor(input), short_reason: 'The lamp is blue.',
    evidence_request_resolution: { request_id: input.evidence_requests[0]!.request_id, state: 'answered',
      evidence_ids: [input.evidence[0]!.evidence_id], blocker: null },
  }))
  const answer = tinsnipsOperationOkSchema.parse(await call('skip', evidenceFor(packet))).data
  expect(answer.skip?.reason).toBe('The lamp is blue.')
  expect(answer.skip?.receipt).toBe('Evidence check finished. The lamp is blue.')
  expect(await cardOf(call, packet.card_key)).toMatchObject({ skip_path: null, evidence_requests: [{ state: 'answered' }] })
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
  expect(saved.answer.items.map(item => item.result)).toEqual(['uncertain', 'skipped'])
  expect(saved.answer.approval?.items[1]?.reason).toContain('never sent')
})

it.each(['request_changes', 'more_evidence'])('refuses %s after a comment or replacement result', async path => {
  const { start, source, packets, store } = await setup()
  const call = await start()
  const request = displayed(path === 'request_changes' ? fixture.requests.skip_request_changes : fixture.requests.skip_more_evidence)
  const packet = packets.find(item => item.card_key === request.card_key)!
  packet.comment_marks = [{ id: 'new', hash: 'changed', at: '2026-12-23T00:00:00Z' }]
  expect(await call('skip', request)).toMatchObject({ error: { code: 'CONFLICT' } })
  packet.comment_marks = []
  store.saveVerdict(packet.card_key, { ...store.latestVerdict(packet.card_key)!, short_reason: 'Replacement' })
  expect(await call('skip', request)).toMatchObject({ error: { code: 'CONFLICT' } })
  expect(source.writes).toEqual([])
  expect(store.requests(packet.card_key, packet.review_cycle_id)).toEqual([])
})

it('gates standalone inspection and hides the resulting verdict until released', async () => {
  const { start, switchLive } = await setup()
  const call = await start()
  const review = { ...fixture.requests.review, scope: 'live' }
  expect(await call('review/DEMO-202', review)).toMatchObject({ error: { code: 'FORBIDDEN' } })
  await switchLive(true)
  expect(await call('review/DEMO-201', review)).toMatchObject({ error: { code: 'FORBIDDEN' } })
  expect(await call('review/DEMO-202', review)).toMatchObject({ data: { review_run: { state: 'succeeded' } } })
  expect(await call('card/DEMO-202')).toMatchObject({ data: { verdict: null, bucket: 'gathering' } })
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

it('treats a missing acceptance note like a send-back and repairs it without repeating the move', async () => {
  const { start, source } = await setup()
  const call = await start()
  const target = source.jiraTarget as unknown as { fetcher: (url: string, init?: RequestInit) => Promise<Response> }
  const fetcher = target.fetcher
  let attempts = 0
  target.fetcher = async (url, init) => {
    if (init?.method === 'POST' && url.endsWith('/comment') && ++attempts === 1) return Response.json({}, { status: 429 })
    return fetcher(url, init)
  }
  const queue = tinsnipsQueueOkSchema.parse(await call('queue?scope=isolated&wait=1')).data
  const row = queue.cards.find(card => card.card_key === 'DEMO-202')!
  const selection = tinsnipsSelectionOkSchema.parse(await call('selection', {
    operation_id: 'op-sel-missing-note', scope: 'isolated', snapshot_id: queue.snapshot_id, purpose: 'single',
    items: [{ card_key: row.card_key, packet_version: row.packet_version, verdict_at: row.verdict_at, question: row.owner_question }],
  })).data
  const first = tinsnipsOperationOkSchema.parse(await call('approve', {
    operation_id: 'op-apr-missing-note', selection_id: selection.selection_id, confirmed: true,
  })).data
  expect(first.reconciled).toBe(false)
  expect(first.items[0]).toMatchObject({ card_key: 'DEMO-202', result: 'uncertain', reason: expect.stringContaining('note is not on it') })
  expect(source.status('DEMO-202')).toBe('Done')
  expect(attempts).toBe(1)

  const read = tinsnipsOperationOkSchema.parse(await call('operation/op-apr-missing-note')).data
  expect(read.reconciled).toBe(true)
  expect(read.items[0]).toMatchObject({ card_key: 'DEMO-202', result: 'accepted' })
  expect(attempts).toBe(2)
  expect(source.writes).toEqual(['DEMO-202'])
})
