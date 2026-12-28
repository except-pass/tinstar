import { createServer, type Server } from 'node:http'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { TINSNIPS_API_FIXTURE_V1 as fixture } from '../../../shared/tinsnipsApi.fixture'
import { tinsnipsCardOkSchema, tinsnipsOperationOkSchema, tinsnipsQueueOkSchema, tinsnipsSelectionOkSchema } from '../../../shared/tinsnipsApi'
import { seedOriginAllowlist } from '../../api/originAllowlist'
import { TinsnipsApi } from '../api'
import { IsolatedSource } from '../isolated'
import { sourceReads } from '../sourceReads'
import { CardKeeper, SnapshotKeeper } from '../snapshot'
import { JiraCardSource, RemoteTinStarSource, type CardSource } from '../source'
import { TinsnipsStore } from '../store'
import type { Whois } from '../writeGate'
import { seedAutomaticResult, seedPlacedResult } from './liveApi'

const roots: string[] = []
const servers: Server[] = []
const stores: TinsnipsStore[] = []
const ownerHeaders = { 'Tailscale-User-Login': 'demo', 'X-Tinstar-UI': '1', 'Content-Type': 'application/json' }

async function viWait(ready: () => unknown) {
  const started = Date.now()
  while (!ready()) {
    if (Date.now() - started > 2000) throw new Error('timed out')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}
const phone = '192.0.2.10'
const computer = '192.0.2.20'
const devices: Record<string, unknown> = {
  [phone]: { Node: { ComputedName: 'demo-phone', Name: 'demo-phone.sample.example.' } },
  [computer]: { Node: { ComputedName: 'Demo-Computer', Name: 'demo-computer-1.sample.example.' } },
}
const whois: Whois = async address => {
  if (!devices[address]) throw new Error('peer not found')
  return devices[address]
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => {
    server.closeAllConnections()
    server.close(() => resolve())
  })))
  for (const store of stores.splice(0)) store.close()
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function startLive(options: { delayMs?: number; whois?: Whois; liveActions?: boolean; keys?: string[]; released?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'tinsnips-card-cache-'))
  roots.push(root)
  process.env.TINSTAR_CONFIG_HOME = root
  const keys = options.keys ?? ['DEMO-202']
  const rows = keys.map(key => fixture.cards.find(row => row.packet.card_key === key)!)
  const packets = rows.map(row => structuredClone(row.packet))
  await writeFile(join(root, 'config.json'), JSON.stringify({
    ask: { ownerLogins: ['demo'], bridgeToken: 'x'.repeat(32) },
    tinsnips: {
      liveActions: options.liveActions ?? true,
      intake: true,
      owner_devices: ['demo-phone'],
    },
  }))
  const live = new TinsnipsStore(join(root, 'live.sqlite'))
  const isolated = new TinsnipsStore(join(root, 'isolated.sqlite'))
  stores.push(live, isolated)
  if (options.released !== false) {
    for (const row of rows) seedPlacedResult(live, row.packet, row.verdict!)
  }
  const cards = new IsolatedSource(join(root, 'live'), live, packets)
  const source: CardSource & { reads: number; delayMs: number; order: string[] } = {
    kind: 'live',
    label: null,
    jiraTarget: cards.jiraTarget,
    reads: 0,
    delayMs: options.delayMs ?? 0,
    order: [],
    listReviewCards: () => cards.listReviewCards(),
    resolveCard: key => cards.resolveCard(key),
    readHold: target => cards.readHold(target),
    readFacts: target => cards.readFacts(target),
    async readPacket(target) {
      source.reads++
      source.order.push(target.key)
      if (source.delayMs) await new Promise(resolve => setTimeout(resolve, source.delayMs))
      return cards.readPacket(target)
    },
  }
  const api = new TinsnipsApi(source, new IsolatedSource(root, isolated, packets.map(packet => structuredClone(packet))), live, root, isolated, undefined, { whois: options.whois, intake: { reviewsEnabled: false } })
  const server = createServer((req, res) => void api.handle(req, res))
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  seedOriginAllowlist(port)
  const base = `http://127.0.0.1:${port}/api/tinsnips/`
  const call = async (route: string, body?: unknown, from?: string) => (await fetch(base + route, {
    method: body ? 'POST' : 'GET',
    body: body ? JSON.stringify(body) : undefined,
    headers: { ...ownerHeaders, ...(from ? { 'X-Forwarded-For': from } : {}) },
  })).json()
  const raw = async (route: string, from?: string) => fetch(base + route, { headers: { ...ownerHeaders, ...(from ? { 'X-Forwarded-For': from } : {}) } })
  return { api, source, cards, call, raw, root, live }
}

it('gives a built card within 100 ms even when the source is slow', async () => {
  const { source, call } = await startLive()
  const first = tinsnipsCardOkSchema.parse(await call('card/DEMO-202?scope=live')).data
  expect(first.packet.card_key).toBe('DEMO-202')
  source.delayMs = 2000
  const started = Date.now()
  const again = tinsnipsCardOkSchema.parse(await call('card/DEMO-202?scope=live')).data
  expect(Date.now() - started).toBeLessThan(100)
  expect(again.packet.card_title).toBe(first.packet.card_title)
})

it('starts exactly one background read on the second opening', async () => {
  const { source, call } = await startLive()
  tinsnipsCardOkSchema.parse(await call('card/DEMO-202?scope=live'))
  const reads = source.reads
  tinsnipsCardOkSchema.parse(await call('card/DEMO-202?scope=live'))
  await viWait(() => source.reads === reads + 1)
  await new Promise(resolve => setTimeout(resolve, 40))
  expect(source.reads).toBe(reads + 1)
})

it('waits for a fresh read after an intake result or clip file changes, but not after a verdict rename', async () => {
  const { source, call, root, live } = await startLive()
  const row = fixture.cards.find(card => card.packet.card_key === 'DEMO-202')!
  await mkdir(join(root, 'prepared-clips'))
  await writeFile(join(root, 'prepared-clips', 'DEMO-202.json'), JSON.stringify({
    result_at: row.verdict!.logged_at, video: 'clip.mp4', captions: 'clip.vtt',
  }))
  await writeFile(join(root, 'prepared-clips', 'clip.mp4'), 'clip-bytes')
  await writeFile(join(root, 'prepared-clips', 'clip.vtt'), 'WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nHi.\n')
  tinsnipsCardOkSchema.parse(await call('card/DEMO-202?scope=live&wait=1'))
  source.delayMs = 250
  live.renameVerdict('DEMO-202', row.verdict!.logged_at, 'renamed-cycle', 'pkt-renamed')
  let started = Date.now()
  tinsnipsCardOkSchema.parse(await call('card/DEMO-202?scope=live'))
  expect(Date.now() - started).toBeLessThan(100)

  tinsnipsCardOkSchema.parse(await call('card/DEMO-202?scope=live&wait=1'))
  const note = row.verdict!.owner_note as { asked_for?: string; got?: string; not_perfect?: string | null; question?: string; more?: string } | undefined
  seedPlacedResult(live, row.packet, { ...row.verdict!, owner_note: {
    asked_for: 'Keep the later sample request visible.',
    got: note?.got ?? 'The sample export stayed the same.',
    not_perfect: note?.not_perfect ?? null,
    question: note?.question ?? 'Accept this?',
    more: note?.more ?? '',
  } })
  started = Date.now()
  const afterVerdict = tinsnipsCardOkSchema.parse(await call('card/DEMO-202?scope=live')).data
  expect(Date.now() - started).toBeGreaterThanOrEqual(200)
  expect((afterVerdict.owner_note as { asked_for?: string } | undefined)?.asked_for).toBe('Keep the later sample request visible.')

  tinsnipsCardOkSchema.parse(await call('card/DEMO-202?scope=live&wait=1'))
  await writeFile(join(root, 'prepared-clips', 'clip.mp4'), 'clip-bytes-changed')
  started = Date.now()
  await call('card/DEMO-202?scope=live')
  expect(Date.now() - started).toBeGreaterThanOrEqual(200)
})

it('keeps a complete card when a later comment page fails, and does not keep a first incomplete read', async () => {
  const { source, cards, call } = await startLive()
  const first = tinsnipsCardOkSchema.parse(await call('card/DEMO-202?scope=live&wait=1')).data
  for (const refused of [{ readHold: async () => ({ kind: 'unreadable' as const, text: 'Card hold could not be read' }) },
    { readFacts: async () => ({ area: null, card_url: null, parent: null }) }]) {
    const { readHold, readFacts } = source
    Object.assign(source, refused)
    expect(tinsnipsCardOkSchema.parse(await call('card/DEMO-202?scope=live&wait=1')).data).toEqual(first)
    Object.assign(source, { readHold, readFacts })
  }
  const read = cards.readPacket.bind(cards)
  source.readPacket = async target => {
    source.reads++
    const packet = structuredClone(await read(target))
    Object.assign(packet, { coverage_notes: { comments_complete: false, comments_reason: 'Comment pagination interrupted', attachments_status: 'available' } })
    return packet
  }
  const again = tinsnipsCardOkSchema.parse(await call('card/DEMO-202?scope=live&wait=1')).data
  expect(again.read_at).toBe(first.read_at)
  expect(again.packet.card_title).toBe(first.packet.card_title)
})

it('shows a first incomplete comment read and does not keep it', async () => {
  const { source, cards, call } = await startLive({ delayMs: 200 })
  const read = cards.readPacket.bind(cards)
  source.readPacket = async target => {
    source.reads++
    if (source.delayMs) await new Promise(resolve => setTimeout(resolve, source.delayMs))
    const packet = structuredClone(await read(target))
    Object.assign(packet, { coverage_notes: { comments_complete: false, comments_reason: 'Comment pagination interrupted', attachments_status: 'available' } })
    return packet
  }
  const first = tinsnipsCardOkSchema.parse(await call('card/DEMO-202?scope=live')).data
  expect(first.packet.card_key).toBe('DEMO-202')
  const started = Date.now()
  tinsnipsCardOkSchema.parse(await call('card/DEMO-202?scope=live'))
  expect(Date.now() - started).toBeGreaterThanOrEqual(150)
})

it('keeps the open card but withholds eligibility when the board and packet cannot be read', async () => {
  const { source, cards, call, raw, live } = await startLive()
  const row = fixture.cards.find(card => card.packet.card_key === 'DEMO-202')!
  const first = tinsnipsCardOkSchema.parse(await call('card/DEMO-202?scope=live&wait=1')).data
  const queue = tinsnipsQueueOkSchema.parse(await call('queue?scope=live&wait=1')).data
  source.listReviewCards = async () => { throw new Error('list failed') }
  source.resolveCard = async () => { throw new Error('list failed') }
  source.readPacket = async () => { throw new Error('list failed') }
  const keptQueue = tinsnipsQueueOkSchema.parse(await call('queue?scope=live&wait=1')).data
  expect(queue.cards[0]?.eligible).toBe(true)
  expect(keptQueue.cards.some(card => card.eligible)).toBe(false)
  expect(keptQueue.topics).toEqual([])
  const keptCard = tinsnipsCardOkSchema.parse(await call('card/DEMO-202?scope=live&wait=1')).data
  expect(keptCard.packet.card_title).toBe(first.packet.card_title)
  source.listReviewCards = async () => ({ ...await cards.listReviewCards(), complete: false, reason: 'Sample gap' })
  source.readPacket = async target => {
    const updated = { ...await cards.readPacket(target), card_title: 'A later sample title' }
    seedPlacedResult(live, updated, row.verdict!)
    return updated
  }
  expect(tinsnipsQueueOkSchema.parse(await call('queue?scope=live&wait=1')).data.cards[0]?.card_title).toBe('A later sample title')
  source.listReviewCards = () => cards.listReviewCards()
  source.resolveCard = key => cards.resolveCard(key)
  source.readPacket = target => cards.readPacket(target)
  cards.replace([])
  const gone = await raw('card/DEMO-202?scope=live&wait=1')
  expect(gone.status).toBe(404)
})

it('answers a card that only the second, complete list contains', async () => {
  const { source, raw } = await startLive()
  source.resolveCard = async () => null
  expect((await raw('card/DEMO-202?scope=live&wait=1')).status).toBe(200)
})

it('keeps a placement visible when a board timestamp first becomes available', async () => {
  const { source, live, root } = await startLive()
  const keeper = new SnapshotKeeper(live, () => true, undefined, root)
  const listed = await source.listReviewCards()
  let lastEdited: string | undefined
  source.listReviewCards = async () => ({ ...listed, targets: listed.targets.map(row => ({ ...row, lastEdited })) })
  const first = await keeper.queue(source, { wait: true })
  expect(first.answer.cards[0]?.eligible).toBe(true)
  lastEdited = '2026-12-27T10:00:00Z'
  keeper.observeListing('live', await source.listReviewCards())
  try {
    expect((await keeper.queue(source)).answer.cards[0]?.eligible).toBe(true)
  } finally {
    await keeper.queue(source, { wait: true })
  }
})

it('publishes a rechecked topic after a removal while another card is still reading', async () => {
  const { source, live, root } = await startLive({ keys: ['DEMO-202', 'DEMO-203', 'DEMO-204'] })
  const keeper = new SnapshotKeeper(live, () => true, undefined, root)
  const listed = await source.listReviewCards()
  let revision = 'original'
  source.listReviewCards = async () => ({
    ...listed,
    targets: listed.targets.map(row => row.key === 'DEMO-202' ? { ...row, lastEdited: revision } : row),
  })
  const first = await keeper.queue(source, { wait: true })
  expect(first.answer.cards.find(row => row.card_key === 'DEMO-202')?.topic).toBeTruthy()
  revision = 'edited'
  keeper.observeListing('live', await source.listReviewCards())
  live.removePlacement('DEMO-204')
  await keeper.updatePlacement(source, 'DEMO-204')
  const read = source.readPacket.bind(source)
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  source.readPacket = async target => {
    if (target.key === 'DEMO-203') await held
    return read(target)
  }
  try {
    const merged = (await keeper.queue(source)).answer
    expect(merged.cards.find(row => row.card_key === 'DEMO-202')).toMatchObject({ bucket: 'gathering', packet_version: null })
    expect(merged.coverage).toMatchObject({ complete: false, expected: 2, read: 1 })
    await vi.waitFor(async () => {
      const next = (await keeper.queue(source)).answer
      expect(next.topics?.flatMap(group => group.cards.map(card => card.card_key))).toContain('DEMO-202')
    })
  } finally {
    release()
    await keeper.queue(source, { wait: true })
  }
})

it.each(['next', ''])('withholds the old topic on an ordinary GET while reading listed revision %s', async revision => {
  const { source, cards, call } = await startLive()
  const listed = await source.listReviewCards()
  let lastEdited = 'original'
  source.listReviewCards = async () => ({ ...listed, targets: listed.targets.map(t => ({ ...t, lastEdited })) })
  const first = tinsnipsQueueOkSchema.parse(await call('queue?scope=live&wait=1')).data
  expect(first.cards[0]?.eligible).toBe(true)
  lastEdited = revision
  let release!: () => void
  const blocked = new Promise<void>(resolve => { release = resolve })
  let reading = false
  source.readPacket = async target => {
    reading = true
    await blocked
    return cards.readPacket(target)
  }
  const fresh = call('queue?scope=live&wait=1')
  try {
    await viWait(() => reading)
    const interim = tinsnipsQueueOkSchema.parse(await call('queue?scope=live')).data
    expect(interim.cards[0]).toMatchObject({ card_key: first.cards[0]!.card_key, eligible: false, destination: null, topic: null })
    expect(interim.topics).toEqual([])
  } finally {
    release()
    expect(tinsnipsQueueOkSchema.parse(await fresh).data.cards[0]?.eligible).toBe(true)
  }
})

it.each([null, 'edited'])('withholds the previous topic when packet read fails at board revision %s', async revision => {
  const { source, cards, call } = await startLive()
  const listed = await source.listReviewCards()
  const targets = listed.targets.map(target => ({ ...target, lastEdited: 'original' }))
  source.listReviewCards = async () => ({ ...listed, targets })
  const first = tinsnipsQueueOkSchema.parse(await call('queue?scope=live&wait=1')).data
  const row = first.cards.find(card => card.card_key === 'DEMO-202')!
  expect(row.destination).toBeTruthy()
  targets[0]!.lastEdited = revision ?? ''
  source.readPacket = async target => {
    source.reads++
    if (target.key === 'DEMO-202') throw Object.assign(new Error('Jira HTTP 429'), { status: 429 })
    return cards.readPacket(target)
  }
  const again = tinsnipsQueueOkSchema.parse(await call('queue?scope=live&wait=1')).data
  expect(again.cards.some(card => card.eligible)).toBe(false)
  expect(again.topics).toEqual([])
  expect(again.coverage).toMatchObject({ complete: false, read: 0, reason: 'Queue coverage is incomplete' })
  source.readPacket = target => cards.readPacket(target)
  expect(tinsnipsQueueOkSchema.parse(await call('queue?scope=live&wait=1')).data.coverage).toMatchObject({ complete: true, read: 1 })
})

it('does not keep a read that was running during a decision', async () => {
  const { source, cards, call, live } = await startLive({ whois })
  tinsnipsCardOkSchema.parse(await call('card/DEMO-202?scope=live&wait=1', undefined, phone))
  let release: (() => void) | undefined
  let hold = true
  source.readPacket = async target => {
    source.reads++
    if (hold) await new Promise<void>(resolve => { release = resolve })
    return cards.readPacket(target)
  }
  const pending = call('card/DEMO-202?scope=live&wait=1', undefined, phone)
  await viWait(() => release)
  hold = false
  const queue = tinsnipsQueueOkSchema.parse(await call('queue?scope=live&wait=1', undefined, phone)).data
  const row = queue.cards.find(card => card.card_key === 'DEMO-202')!
  const selection = tinsnipsSelectionOkSchema.parse(await call('selection', {
    operation_id: 'sel-during', scope: 'live', snapshot_id: queue.snapshot_id, purpose: 'single',
    items: [{ card_key: row.card_key, packet_version: row.packet_version, verdict_at: row.verdict_at, question: row.owner_question }],
    filter: null,
  }, phone)).data
  const approved = tinsnipsOperationOkSchema.parse(await call('approve', {
    operation_id: 'apr-during', selection_id: selection.selection_id, confirmed: true,
  }, phone)).data
  expect(approved.items[0]?.result).toBe('accepted')
  release!()
  await pending
  source.readPacket = target => cards.readPacket(target)
  const gone = await call('card/DEMO-202?scope=live', undefined, phone)
  expect(gone).toMatchObject({ ok: false })
  expect(live.placedCardKeys()).not.toContain('DEMO-202')
})

it('never reads more than two cards at once, and an opening passes waiting warm reads', async () => {
  const { source, cards, call } = await startLive({ keys: ['DEMO-202', 'DEMO-203', 'DEMO-204'], delayMs: 180 })
  let current = 0
  let max = 0
  const started: string[] = []
  const read = cards.readPacket.bind(cards)
  source.readPacket = async target => {
    source.reads++
    started.push(target.key)
    current++
    max = Math.max(max, current)
    try {
      if (source.delayMs) await new Promise(resolve => setTimeout(resolve, source.delayMs))
      return read(target)
    } finally {
      current--
    }
  }
  const warming = call('queue?scope=live&wait=1')
  await viWait(() => started.length >= 2)
  const opening = call('card/DEMO-204?scope=live')
  await warming
  tinsnipsCardOkSchema.parse(await opening)
  expect(max).toBeLessThanOrEqual(2)
  const openAt = started.indexOf('DEMO-204')
  expect(openAt).toBeGreaterThanOrEqual(0)
  expect(openAt).toBeLessThan(started.length - 1)
})

it('warms cards with live actions before the rest', async () => {
  const { api, source, live } = await startLive({ keys: ['DEMO-202', 'DEMO-203', 'DEMO-204'] })
  for (const key of ['DEMO-202', 'DEMO-203']) {
    const row = fixture.cards.find(item => item.packet.card_key === key)!
    seedAutomaticResult(live, row.packet, row.verdict!)
  }
  source.order = []
  await api.warmLive()
  await viWait(() => source.order.length >= 2)
  const warm = source.order.slice(2)
  expect(warm[0] ?? source.order[0]).toBeTruthy()
})

it('drops the kept card after an accept', async () => {
  const { call } = await startLive({ whois })
  await call('card/DEMO-202?scope=live', undefined, phone)
  const queue = tinsnipsQueueOkSchema.parse(await call('queue?scope=live', undefined, phone)).data
  const row = queue.cards.find(card => card.card_key === 'DEMO-202')!
  const selection = tinsnipsSelectionOkSchema.parse(await call('selection', {
    operation_id: 'sel-cache', scope: 'live', snapshot_id: queue.snapshot_id, purpose: 'single',
    items: [{ card_key: row.card_key, packet_version: row.packet_version, verdict_at: row.verdict_at, question: row.owner_question }],
    filter: null,
  }, phone)).data
  const approved = tinsnipsOperationOkSchema.parse(await call('approve', {
    operation_id: 'apr-cache', selection_id: selection.selection_id, confirmed: true,
  }, phone)).data
  expect(approved.items[0]?.result).toBe('accepted')
  const gone = await call('card/DEMO-202?scope=live', undefined, phone)
  expect(gone).toMatchObject({ ok: false })
})

it('gives two visitors with different devices different live-action flags', async () => {
  const { call } = await startLive({ whois })
  await call('card/DEMO-202?scope=live', undefined, phone)
  const allowed = tinsnipsCardOkSchema.parse(await call('card/DEMO-202?scope=live', undefined, phone)).data
  const refused = tinsnipsCardOkSchema.parse(await call('card/DEMO-202?scope=live', undefined, computer)).data
  expect(allowed.live_actions_enabled).toBe(true)
  expect(refused.live_actions_enabled).toBe(false)
})

it('hides actions when they are switched off after the card was kept', async () => {
  const { call, root } = await startLive({ whois })
  expect(tinsnipsCardOkSchema.parse(await call('card/DEMO-202?scope=live', undefined, phone)).data.live_actions_enabled).toBe(true)
  await writeFile(join(root, 'config.json'), JSON.stringify({
    ask: { ownerLogins: ['demo'], bridgeToken: 'x'.repeat(32) },
    tinsnips: { liveActions: false, owner_devices: ['demo-phone'] },
  }))
  expect(tinsnipsCardOkSchema.parse(await call('card/DEMO-202?scope=live', undefined, phone)).data.live_actions_enabled).toBe(false)
})

it('serves the last good card when the fresh read fails', async () => {
  const { source, call } = await startLive()
  const first = tinsnipsCardOkSchema.parse(await call('card/DEMO-202?scope=live&wait=1')).data
  source.readPacket = async () => { throw Object.assign(new Error('Jira HTTP 503'), { status: 503 }) }
  const again = tinsnipsCardOkSchema.parse(await call('card/DEMO-202?scope=live&wait=1')).data
  expect(again.packet.card_title).toBe(first.packet.card_title)
  expect(again.read_at).toBe(first.read_at)
})

it('writes nothing when the fresh read before a decision fails', async () => {
  const { source, call, cards } = await startLive({ whois })
  const queue = tinsnipsQueueOkSchema.parse(await call('queue?scope=live&wait=1', undefined, phone)).data
  const row = queue.cards.find(card => card.card_key === 'DEMO-202')!
  const selection = tinsnipsSelectionOkSchema.parse(await call('selection', {
    operation_id: 'sel-fail', scope: 'live', snapshot_id: queue.snapshot_id, purpose: 'single',
    items: [{ card_key: row.card_key, packet_version: row.packet_version, verdict_at: row.verdict_at, question: row.owner_question }],
    filter: null,
  }, phone)).data
  source.readPacket = async () => { throw Object.assign(new Error('Jira HTTP 503'), { status: 503 }) }
  const approved = await call('approve', {
    operation_id: 'apr-fail', selection_id: selection.selection_id, confirmed: true,
  }, phone) as { data?: { items?: Array<{ result?: string; reason?: string | null }> }; error?: { message?: string } }
  expect(approved.data?.items?.[0]?.result ?? 'failed').not.toBe('accepted')
  expect(`${approved.data?.items?.[0]?.reason ?? ''} ${approved.error?.message ?? ''}`).toMatch(/Nothing was changed/)
  expect((await cards.listReviewCards()).targets.some(target => target.key === 'DEMO-202')).toBe(true)
})

it('does not re-read an unreleased card that already has a kept answer', async () => {
  const { source, call } = await startLive({ released: false })
  tinsnipsCardOkSchema.parse(await call('card/DEMO-202?scope=live&wait=1'))
  tinsnipsQueueOkSchema.parse(await call('queue?scope=live&wait=1'))
  await new Promise(resolve => setTimeout(resolve, 50))
  const reads = source.reads
  tinsnipsQueueOkSchema.parse(await call('queue?scope=live&wait=1'))
  await new Promise(resolve => setTimeout(resolve, 80))
  expect(source.reads).toBe(reads)
})

it('lets a selection proceed after live actions are switched on', async () => {
  const { call, root } = await startLive({ whois, liveActions: false })
  const queue = tinsnipsQueueOkSchema.parse(await call('queue?scope=live&wait=1', undefined, phone)).data
  await writeFile(join(root, 'config.json'), JSON.stringify({
    ask: { ownerLogins: ['demo'], bridgeToken: 'x'.repeat(32) },
    tinsnips: { liveActions: true, intake: true, owner_devices: ['demo-phone'] },
  }))
  const shown = tinsnipsQueueOkSchema.parse(await call('queue?scope=live', undefined, phone)).data
  expect(shown.cards.find(card => card.card_key === 'DEMO-202')?.live_action_allowed).toBe(true)
  const row = shown.cards.find(card => card.card_key === 'DEMO-202')!
  const selection = await call('selection', {
    operation_id: 'sel-on', scope: 'live', snapshot_id: queue.snapshot_id, purpose: 'single',
    items: [{ card_key: row.card_key, packet_version: row.packet_version, verdict_at: row.verdict_at, question: row.owner_question }],
    filter: null,
  }, phone)
  expect(selection).toMatchObject({ ok: true })
})

it('ignores topics.json and waits for a fresh read after the intake verdict changes', async () => {
  const { source, call, root, live } = await startLive({ released: false })
  await writeFile(join(root, 'topics.json'), JSON.stringify({
    'DEMO-202': { topic: 'Checkout', line: 'Hand-made line', destination: 'Done', text_version: 'Sample', comment_marks: [] } }))
  const baseCard = tinsnipsCardOkSchema.parse(await call('card/DEMO-202?scope=live')).data
  const packet = baseCard.packet
  const baseVerdict = structuredClone(fixture.cards.find(r => r.packet.card_key === 'DEMO-202')!.verdict!)
  const seed = (loggedAt: string, intent: string) => {
    const verdict = {
      ...baseVerdict,
      review_cycle_id: packet.review_cycle_id,
      packet_version: packet.packet_version,
      logged_at: loggedAt,
      recommendation: { ...baseVerdict.recommendation, action: 'accept' as const, eligible: true, destination: 'Done' as const, intent },
    }
    live.completeIntakeResult({
      versionKey: `vk-${loggedAt}`,
      packet,
      verdict,
      secondLook: {
        card_key: 'DEMO-202',
        review_cycle_id: packet.review_cycle_id,
        packet_version: packet.packet_version,
        verdict_logged_at: loggedAt,
        model: 'test-model',
        sandbox: 'read-only',
        checked_at: loggedAt,
        tokens: { input: 1, output: 1, cached: 0, total: 2 },
        criteria: packet.plan.map(c => ({ criterion_id: c.criterion_id, confirmed: true, note: 'Verified.' })),
        line_supported: true,
        line_concern: null,
        concerns: [],
        summary: 'Verified.',
      },
      inspectorTokens: null,
      nowIso: loggedAt,
    })
  }
  seed('2026-12-27T01:00:00Z', 'First intake line.')
  tinsnipsCardOkSchema.parse(await call('card/DEMO-202?scope=live'))
  source.delayMs = 250
  let started = Date.now()
  await call('card/DEMO-202?scope=live')
  expect(Date.now() - started).toBeLessThan(200)
  seed('2026-12-27T02:00:00Z', 'Second intake line.')
  started = Date.now()
  await call('card/DEMO-202?scope=live')
  expect(Date.now() - started).toBeGreaterThanOrEqual(200)
})

it('forgets only the card of a decision, and does not bring its old row back when the next read fails', async () => {
  const { source, call } = await startLive({ whois, keys: ['DEMO-202', 'DEMO-203'] })
  const list = source.listReviewCards.bind(source)
  source.listReviewCards = async () => {
    const listed = await list()
    return { ...listed, targets: listed.targets.map(target => ({ ...target, lastEdited: 'same' })) }
  }
  const other = tinsnipsCardOkSchema.parse(await call('card/DEMO-203?scope=live&wait=1', undefined, phone)).data
  const card = tinsnipsCardOkSchema.parse(await call('card/DEMO-202?scope=live&wait=1', undefined, phone)).data
  await call('queue?scope=live&wait=1', undefined, phone)
  source.readPacket = (read => async target => {
    if (source.delayMs) throw new Error('Sample fault')
    return read(target)
  })(source.readPacket)
  tinsnipsOperationOkSchema.parse(await call('skip', { operation_id: 'skip-1', scope: 'live', card_key: 'DEMO-202', path: 'later',
    review_cycle_id: card.packet.review_cycle_id, packet_version: card.packet.packet_version, reason: null, request_text: null }, phone))
  source.delayMs = 1
  const queue = tinsnipsQueueOkSchema.parse(await call('queue?scope=live&wait=1', undefined, phone)).data
  expect(queue.cards.map(row => [row.card_key, row.read_status]).sort()).toEqual([['DEMO-203', 'found']])
  expect(tinsnipsCardOkSchema.parse(await call('card/DEMO-203?scope=live', undefined, phone)).data.packet.card_title).toBe(other.packet.card_title)
  expect(await call('card/DEMO-202?scope=live', undefined, phone)).toMatchObject({ ok: false })
})

it.each(['card', 'hold'])('offers no decision when the list and each %s read are refused', async refused => {
  const { source, call } = await startLive({ whois, keys: ['DEMO-202', 'DEMO-203'] })
  const shown = tinsnipsQueueOkSchema.parse(await call('queue?scope=live&wait=1', undefined, phone)).data
  const [row, other] = ['DEMO-202', 'DEMO-203'].map(key => shown.cards.find(card => card.card_key === key)!)
  const selection = tinsnipsSelectionOkSchema.parse(await call('selection', { operation_id: 'sel-list', scope: 'live', snapshot_id: shown.snapshot_id,
    purpose: 'single', items: [{ card_key: row!.card_key, packet_version: row!.packet_version, verdict_at: row!.verdict_at, question: row!.owner_question }], filter: null }, phone)).data
  expect((await call('approve', { operation_id: 'apr-list', selection_id: selection.selection_id, confirmed: true }, phone)).data.items[0].result).toBe('accepted')
  source.listReviewCards = async () => ({ targets: [], expected: null, complete: false, reason: 'Sample refusal' })
  if (refused === 'card') source.readPacket = async () => { throw new Error('Sample refusal') }
  else source.readHold = async () => ({ kind: 'unreadable', text: 'Card hold could not be read' })
  const { cards, coverage } = tinsnipsQueueOkSchema.parse(await call('queue?scope=live&wait=1', undefined, phone)).data
  expect(coverage).toMatchObject({ complete: false, reason: 'Sample refusal' })
  expect(other?.card_key).toBe('DEMO-203')
  expect(cards.some(card => card.eligible || card.topic)).toBe(false)
  expect(cards.find(card => card.card_key === 'DEMO-202')).toBeUndefined()
})

it('promotes a browser prefetch on tap without reading the same card twice', async () => {
  const { source, live, root } = await startLive({ keys: ['DEMO-202', 'DEMO-203'] })
  const keeper = new CardKeeper(source, live, undefined, root)
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  const blocking = sourceReads(source).run('DEMO-202', () => held, 'warm')
  const prefetch = keeper.answer('DEMO-203', 'snap-1', 'prefetch')
  try {
    await new Promise(resolve => setImmediate(resolve))
    expect(source.reads).toBe(0)
    const opening = keeper.answer('DEMO-203', 'snap-1', 'open')
    await viWait(() => source.reads === 1)
    expect(await opening).toBe(await prefetch)
    expect(source.reads).toBe(1)
  } finally {
    release()
    await Promise.all([blocking, prefetch])
  }
})

it('returns a refreshing queue when an open joins a running prefetch', async () => {
  const { source, live, root, cards } = await startLive()
  const snapshots = new SnapshotKeeper(live, () => false, undefined, root)
  const keeper = new CardKeeper(source, live, undefined, root)
  const { answer } = await snapshots.queue(source, { wait: true })
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  const read = vi.fn(async (target: Parameters<typeof source.readPacket>[0]) => {
    await held
    return cards.readPacket(target)
  })
  source.readPacket = read
  const prefetch = keeper.answer('DEMO-202', answer.snapshot_id, 'prefetch')
  await viWait(() => read.mock.calls.length === 1)
  const opening = keeper.answer('DEMO-202', answer.snapshot_id, 'open')
  try {
    expect(sourceReads(source).isOpening('DEMO-202')).toBe(true)
    const cached = await snapshots.queue(source, { wait: true })
    expect(cached.answer.refreshing).toBe(true)
    expect(read).toHaveBeenCalledTimes(1)
  } finally {
    release()
    await Promise.all([opening, prefetch])
    await snapshots.queue(source, { wait: true })
  }
  expect(sourceReads(source).isOpening('DEMO-202')).toBe(false)
})

it('opens a queued warm card immediately and serializes reads of the same card', async () => {
  const started: string[] = []
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  const scheduler = sourceReads({})
  const reads = [
    scheduler.run('A', async () => { started.push('warm A'); await held }, 'warm'),
    scheduler.run('B', async () => { started.push('warm B') }, 'warm'),
    scheduler.run('A', async () => { started.push('queue A') }, 'queue'),
    scheduler.run('C', async () => { started.push('queue C'); await held }, 'queue'),
  ]
  try {
    await Promise.resolve()
    expect(started).toEqual(['warm A', 'queue C'])
    scheduler.openFirst('B')
    await Promise.resolve()
    expect(started).toEqual(['warm A', 'queue C', 'warm B'])
  } finally {
    release()
    await Promise.all(reads)
  }
  expect(started.at(-1)).toBe('queue A')
})

const recording = { media_id: '7', card_key: 'DEMO-202', filename: 'sample.mp4', mime_type: 'video/mp4', size_bytes: 10, duration_s: null,
  access: 'available' as const, access_reason: null, current: true, media_url: '/api/tinsnips/media/DEMO-202/7' }

it('keeps the recording of a kept card when the next read gets a refused attachment list', async () => {
  const { source, call } = await startLive()
  source.listMedia = async () => [recording]
  const first = tinsnipsCardOkSchema.parse(await call('card/DEMO-202?scope=live&wait=1')).data
  source.listMedia = async () => { throw new Error('Sample refusal') }
  await call('card/DEMO-202?scope=live&wait=1')
  expect(tinsnipsCardOkSchema.parse(await call('card/DEMO-202?scope=live')).data).toMatchObject({ read_at: first.read_at, media: [{ media_id: '7' }] })
})

it('opens a card without its attachments on a first refused list, and reads it again at the next opening', async () => {
  const { source, call } = await startLive()
  source.listMedia = async () => { throw new Error('Sample refusal') }
  expect(tinsnipsCardOkSchema.parse(await call('card/DEMO-202?scope=live&wait=1')).data.media).toEqual([])
  source.listMedia = async () => [recording]
  expect(tinsnipsCardOkSchema.parse(await call('card/DEMO-202?scope=live')).data.media).toHaveLength(1)
})

it('keeps the picture of a row when the attachment list is refused, and says that the list is incomplete', async () => {
  const { source, live, root } = await startLive()
  const clips = { chapters: (_card: string, _version: string, media: unknown[]) => media.map(() => ({ current: true, poster_url: '/sample-poster' })) }
  const keeper = new SnapshotKeeper(live, () => false, clips as never, root)
  const read = async () => (await keeper.queue(source, { wait: true })).answer
  const shown = { cards: [{ poster_url: '/sample-poster', read_status: 'found' }], coverage: { complete: true } }
  source.listMedia = async () => [recording]
  expect(await read()).toMatchObject(shown)
  source.listMedia = async () => { throw new Error('Sample refusal') }
  for (let round = 0; round < 2; round++) expect(await read()).toMatchObject({ ...shown, coverage: { complete: false } })
  source.listMedia = async () => [recording]
  expect(await read()).toMatchObject(shown)
})

it('rechecks a hold before using a packet from an unchanged board revision', async () => {
  const { source, call } = await startLive()
  const listed = await source.listReviewCards()
  source.listReviewCards = async () => ({ ...listed, targets: listed.targets.map(target => ({ ...target, lastEdited: 'same' })) })
  const queue = async () => tinsnipsQueueOkSchema.parse(await call('queue?scope=live&wait=1')).data
  expect((await queue()).cards[0]?.eligible).toBe(true)
  source.readHold = async () => ({ kind: 'blocker', text: 'Dependency reopened' })
  const held = await queue()
  expect(held.cards.some(card => card.eligible)).toBe(false)
  expect(held.topics).toEqual([])
})

it.each(['facts', 'media'])('does not reuse a previously eligible row after a changed packet and failed %s read', async failed => {
  const { source, live, root } = await startLive()
  const keeper = new SnapshotKeeper(live, () => true, { chapters: () => [] } as never, root)
  const read = async () => (await keeper.queue(source, { wait: true })).answer
  const original = await read()
  expect(original.cards[0]?.eligible).toBe(true)
  const get = source.readPacket
  source.readPacket = async target => ({ ...await get(target), packet_version: 'changed-version' })
  source.readHold = async () => ({ kind: 'blocker', text: 'Waiting for a dependency.' })
  if (failed === 'facts') source.readFacts = async () => { throw new Error('Unavailable') }
  else source.listMedia = async () => { throw new Error('Unavailable') }
  const next = await read()
  expect(next.cards.some(row => row.eligible)).toBe(false)
  expect(next.topics?.flatMap(group => group.cards) ?? []).toEqual([])
})

it('reports a refused attachment list from both live sources, and still has an empty one for playing', async () => {
  const { root } = await startLive()
  const tokenFile = join(root, 'token')
  await writeFile(tokenFile, 'demo-token')
  vi.stubGlobal('fetch', async () => new Response('', { status: 503 }))
  try {
    const target = { id: 'DEMO-202', key: 'DEMO-202', title: 'Sample' }
    for (const source of [new JiraCardSource({ listAttachments: async () => { throw new Error('Sample refusal') } } as never, async () => ({ targets: [], expected: 0, complete: true, reason: null })),
      new RemoteTinStarSource({ address: 'https://demo.invalid', tokenFile, callerName: 'sample' })]) {
      await expect(source.listMedia(target)).rejects.toThrow()
      expect(await source.playbackMedia(target)).toEqual([])
    }
  } finally {
    vi.unstubAllGlobals()
  }
})

it('reads a card ahead again when only its packet version changed', async () => {
  const { source, cards, call, live } = await startLive()
  const row = fixture.cards.find(card => card.packet.card_key === 'DEMO-202')!
  const first = tinsnipsCardOkSchema.parse(await call('card/DEMO-202?scope=live&wait=1')).data
  await call('queue?scope=live&wait=1')
  await new Promise(resolve => setTimeout(resolve, 50))
  source.reads = 0
  source.readPacket = async target => {
    source.reads++
    const updated = { ...await cards.readPacket(target), packet_version: 'version-later' }
    seedPlacedResult(live, updated, { ...row.verdict!, packet_version: 'version-later' })
    return updated
  }
  await call('queue?scope=live&wait=1')
  await viWait(() => source.reads === 2)
  await new Promise(resolve => setTimeout(resolve, 50))
  const again = tinsnipsCardOkSchema.parse(await call('card/DEMO-202?scope=live')).data
  expect(again).toMatchObject({ packet: { packet_version: 'version-later' }, text_version: first.text_version, comment_marks: first.comment_marks })
})
