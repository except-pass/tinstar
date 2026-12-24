import { buildPresentationOverlay } from '../overlay'
import { demoComment, demoMedia, demoPacket } from '../chapters/__tests__/demo'
import { createServer, type Server } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TINSNIPS_API_FIXTURE_V1 } from '../../../shared/tinsnipsApi.fixture'
import { tinsnipsCardOkSchema, tinsnipsQueueOkSchema } from '../../../shared/tinsnipsApi'
import { seedOriginAllowlist } from '../../api/originAllowlist'
import { TinsnipsApi } from '../api'
import { MemoryCardSource, packetFromCopy } from '../source'
import { TinsnipsStore } from '../store'

const roots: string[] = []
const servers: Server[] = []
const stores: TinsnipsStore[] = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => {
    server.closeAllConnections()
    server.close(() => resolve())
  })))
  for (const store of stores.splice(0)) store.close()
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function startApi() {
  const root = await mkdtemp(join(tmpdir(), 'tinsnips-queue-'))
  roots.push(root)
  await writeFile(join(root, 'config.json'), JSON.stringify({
    ask: { ownerLogins: ['demo-owner'], bridgeToken: 'x'.repeat(32) },
    tinsnips: { liveActions: false },
  }))
  process.env.TINSTAR_CONFIG_HOME = root
  const store = new TinsnipsStore(join(root, 'tinsnips.sqlite'))
  stores.push(store)
  for (const card of TINSNIPS_API_FIXTURE_V1.cards) {
    if (card.verdict) store.saveVerdict(card.packet.card_key, card.verdict)
  }
  const liveStore = new TinsnipsStore(join(root, 'live.sqlite'))
  stores.push(liveStore)
  const livePackets = TINSNIPS_API_FIXTURE_V1.cards.map(card => card.packet)
  const source = new MemoryCardSource('live', livePackets)
  const api = new TinsnipsApi(
    source,
    new MemoryCardSource('isolated', livePackets),
    liveStore,
    root,
    store,
  )
  const server = createServer((req, res) => {
    void api.handle(req, res).then(handled => {
      if (!handled) { res.writeHead(404); res.end() }
    })
  })
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  seedOriginAllowlist(port)
  return { base: `http://127.0.0.1:${port}`, root, store, source, api, liveStore }
}

const ownerHeaders = {
  'Tailscale-User-Login': 'demo-owner',
  'X-Tinstar-UI': '1',
}

describe('TinSnips queue and card source', () => {
  it('ranks isolated cards from one scope and keeps live actions off', async () => {
    const { base } = await startApi()
    const response = await fetch(`${base}/api/tinsnips/queue?scope=isolated`, { headers: ownerHeaders })
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    const body = tinsnipsQueueOkSchema.parse(await response.json())
    expect(body.data.scope).toBe('isolated')
    expect(body.data.live_actions_enabled).toBe(false)
    expect(body.data.cards.every(card => card.record_kind === 'isolated')).toBe(true)
    expect(body.data.cards.find(card => card.card_key === 'DEMO-202')?.bucket).toBe('recommended')
    expect(body.data.cards.find(card => card.card_key === 'DEMO-201')?.bucket).toBe('needs_input')
    expect(body.data.cards.find(card => card.card_key === 'DEMO-204')?.bucket).toBe('gathering')
    expect(body.data.counts.needs_input + body.data.counts.recommended + body.data.counts.gathering).toBe(body.data.cards.length)
  })

  it('does not mix live and isolated lists', async () => {
    const { base } = await startApi()
    const live = tinsnipsQueueOkSchema.parse(await (await fetch(`${base}/api/tinsnips/queue?scope=live`, { headers: ownerHeaders })).json())
    const isolated = tinsnipsQueueOkSchema.parse(await (await fetch(`${base}/api/tinsnips/queue?scope=isolated`, { headers: ownerHeaders })).json())
    expect(live.data.cards.every(card => card.record_kind === 'live')).toBe(true)
    expect(isolated.data.cards.every(card => card.record_kind === 'isolated')).toBe(true)
  })

  it('returns a card packet with the stored verdict', async () => {
    const { base } = await startApi()
    const response = await fetch(`${base}/api/tinsnips/card/DEMO-202?scope=isolated`, { headers: ownerHeaders })
    expect(response.status).toBe(200)
    const body = tinsnipsCardOkSchema.parse(await response.json())
    expect(body.data.packet.card_key).toBe('DEMO-202')
    expect(body.data.verdict_currency).toBe('current')
    expect(body.data.presentation?.card_key).toBe('DEMO-202')
    expect(body.data.presentation?.context.area).toBe('Not recorded')
    expect(body.data.bucket).toBe('recommended')
    expect(body.data.hold).toBeNull()
    expect(body.data.coverage.complete).toBe(true)
    expect(body.data.destination).toBe('Done')
  })

  it('reports an unconfigured live queue as incomplete', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tinsnips-queue-empty-'))
    roots.push(root)
    await writeFile(join(root, 'config.json'), JSON.stringify({
      ask: { ownerLogins: ['demo-owner'], bridgeToken: 'x'.repeat(32) },
      tinsnips: { liveActions: false },
    }))
    process.env.TINSTAR_CONFIG_HOME = root
    const store = new TinsnipsStore(join(root, 'tinsnips.sqlite'))
    stores.push(store)
    const api = new TinsnipsApi(
      new MemoryCardSource('live', []),
      new MemoryCardSource('isolated', []),
      store,
      root,
    )
    const server = createServer((req, res) => {
      void api.handle(req, res).then(handled => {
        if (!handled) { res.writeHead(404); res.end() }
      })
    })
    servers.push(server)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    seedOriginAllowlist(port)
    const live = tinsnipsQueueOkSchema.parse(await (await fetch(`http://127.0.0.1:${port}/api/tinsnips/queue?scope=live`, { headers: ownerHeaders })).json())
    expect(live.data.coverage.complete).toBe(false)
    expect(live.data.coverage.reason).toMatch(/source|incomplete|configured/i)
  })

  it('moves a later skip out of recommended and keeps counts aligned', async () => {
    const { base, store } = await startApi()
    store.saveSkip('DEMO-202', { path: 'later', card_key: 'DEMO-202', scope: 'isolated', operation_id: 'later',
      packet_version: 'pkt-demo-202-1', review_cycle_id: 'rc-demo-202', reason: null, request_text: null })
    const body = tinsnipsQueueOkSchema.parse(await (await fetch(`${base}/api/tinsnips/queue?scope=isolated`, { headers: ownerHeaders })).json())
    const card = body.data.cards.find(item => item.card_key === 'DEMO-202')
    expect(card).toMatchObject({ bucket: 'skipped', eligible: false, skip_path: 'later', skip_id: 'later', hold: null })
    expect(body.data.cards.at(-1)).toEqual(card)
    expect(body.data.counts.needs_input + body.data.counts.recommended + body.data.counts.gathering).toBe(body.data.cards.length - 1)
    expect(body.data.counts.recommended).toBe(body.data.cards.filter(item => item.bucket === 'recommended').length)
    expect(body.data.counts.needs_input).toBe(body.data.cards.filter(item => item.bucket === 'needs_input').length)
  })

  it('stores the snapshot id the queue returns', async () => {
    const { base, store } = await startApi()
    const body = tinsnipsQueueOkSchema.parse(await (await fetch(`${base}/api/tinsnips/queue?scope=isolated`, { headers: ownerHeaders })).json())
    expect(store.snapshot(body.data.snapshot_id)).toBeTruthy()
    const card = tinsnipsCardOkSchema.parse(await (await fetch(`${base}/api/tinsnips/card/DEMO-202?scope=isolated`, { headers: ownerHeaders })).json())
    expect(card.data.snapshot_id).toBe(body.data.snapshot_id)
  })

  it('refuses callers without owner login or UI handshake', async () => {
    const { base } = await startApi()
    expect((await fetch(`${base}/api/tinsnips/queue`)).status).toBe(403)
    expect((await fetch(`${base}/api/tinsnips/queue`, { headers: { 'Tailscale-User-Login': 'demo-owner' } })).status).toBe(403)
    expect((await fetch(`${base}/api/tinsnips/queue`, { headers: { 'X-Tinstar-UI': '1', 'Tailscale-User-Login': 'other' } })).status).toBe(403)
  })
})

it('reuses unchanged card copies across searches while refreshing edited cards', async () => {
  const { SnapshotKeeper } = await import('../snapshot')
  const root = await mkdtemp(join(tmpdir(), 'tinsnips-copies-'))
  roots.push(root)
  process.env.TINSTAR_CONFIG_HOME = root
  const store = new TinsnipsStore(':memory:')
  stores.push(store)
  const cards = TINSNIPS_API_FIXTURE_V1.cards.slice(0, 2)
  const packets = cards.map(row => row.packet)
  for (const card of cards) if (card.verdict) store.saveVerdict(card.packet.card_key, card.verdict)
  await writeFile(join(root, 'released.json'), JSON.stringify(Object.fromEntries(
    cards.filter(card => card.verdict).map(card => [card.packet.card_key, card.verdict!.logged_at]),
  )))
  const source = new MemoryCardSource('live', packets)
  const listed = await source.listReviewCards()
  const targets = listed.targets.map(target => ({ ...target, lastEdited: 'first' }))
  source.listReviewCards = async () => ({ ...listed, targets })
  const reads: string[] = []
  const read = source.readPacket.bind(source)
  source.readPacket = target => { reads.push(target.key); return read(target) }
  const keeper = new SnapshotKeeper(store, () => false, undefined, root)
  await keeper.queue(source)
  targets[1]!.lastEdited = 'edited'
  await keeper.queue(source, { fresh: true })
  expect(reads).toEqual([targets[0]!.key, targets[1]!.key, targets[1]!.key])
})

it('preserves a long description and linked comment through the card handler', async () => {
  const { base, source } = await startApi()
  const description = 'a'.repeat(20000)
  const comment = 'Sample comment '.repeat(200).trimEnd() + '.'
  const read = source.readPacket.bind(source)
  source.readPacket = async target => {
    const packet = await read(target)
    if (target.key === 'DEMO-202') {
      packet.design_context = packetFromCopy({ card: {
        key: target.key, id: target.id, name: 'Example', status: 'Ready for Review', description,
        updated_at: packet.assembled_at,
      } }).design_context
      packet.evidence[0]!.media[0]!.caption = comment
    }
    return packet
  }
  const response = await fetch(base + '/api/tinsnips/card/DEMO-202', { headers: ownerHeaders })
  expect(response.status).toBe(200)
  const { data } = tinsnipsCardOkSchema.parse(await response.json())
  const context = data.presentation!.context
  expect(context.background).toContain('Full text')
  expect(context.sources_history.filter(row => row.title.startsWith('Background')).map(row => row.description).join('')).toBe(description)
  const entry = context.sources_history.find(row => row.description.includes(comment))
  expect(entry?.links[0]?.label).toMatch(/^Sample( comment Sample)*?( comment)?…$/)
  expect(entry!.links[0]!.label.length).toBeLessThanOrEqual(80)
})

it('reports a malformed server answer with only the key and field path', async () => {
  const { base, source } = await startApi()
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    const media = source.listMedia.bind(source)
    source.listMedia = async (target, packet) => (await media(target, packet)).map(item => ({ ...item, card_key: '' }))
    const response = await fetch(base + '/api/tinsnips/card/DEMO-202', { headers: ownerHeaders })
    expect(response.status).toBe(500)
    expect((await response.json()).error.code).toBe('INTERNAL')
    expect(log).toHaveBeenCalledWith('DEMO-202', 'media.0.card_key')
  } finally { log.mockRestore() }
})

it('returns the count before six concurrent reads finish and shares them with GET', async () => {
  const { base, source, liveStore, root } = await startApi()
  for (const card of TINSNIPS_API_FIXTURE_V1.cards) {
    if (card.verdict) liveStore.saveVerdict(card.packet.card_key, card.verdict)
  }
  await writeFile(join(root, 'released.json'), JSON.stringify(Object.fromEntries(
    TINSNIPS_API_FIXTURE_V1.cards.filter(card => card.verdict).map(card => [card.packet.card_key, card.verdict!.logged_at]),
  )))
  const read = source.readPacket.bind(source)
  const list = vi.spyOn(source, 'listReviewCards')
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  const reads = vi.spyOn(source, 'readPacket').mockImplementation(async target => {
    await pending
    return read(target)
  })
  const url = base + '/api/tinsnips/queue?scope=live'
  try {
    const progress = await fetch(url + '&progress=1', { method: 'HEAD', headers: ownerHeaders, signal: AbortSignal.timeout(5000) })
    expect(Number(progress.headers.get('X-TinSnips-Count'))).toBe(TINSNIPS_API_FIXTURE_V1.cards.length)
    expect(reads).toHaveBeenCalledTimes(6)
  } finally { release() }
  expect((await fetch(url, { headers: ownerHeaders })).status).toBe(200)
  expect(list).toHaveBeenCalledTimes(1)
  expect(reads.mock.calls.length).toBeGreaterThanOrEqual(TINSNIPS_API_FIXTURE_V1.cards.length)
})

it('keeps picture bytes out of the queue, sizes a private poster once and checks access on every read', async () => {
  const { default: sharp } = await import('sharp')
  const { source, base, liveStore, root } = await startApi()
  const ready = TINSNIPS_API_FIXTURE_V1.cards.find(item => item.packet.card_key === 'DEMO-202')!
  liveStore.saveVerdict('DEMO-202', ready.verdict!)
  await writeFile(join(root, 'released.json'), JSON.stringify({ 'DEMO-202': ready.verdict!.logged_at }))
  const picture = await sharp({ create: { width: 800, height: 400, channels: 3, background: 'blue' } }).png().toBuffer()
  const read = source.readPacket.bind(source)
  source.readPacket = async target => {
    const packet = await read(target)
    if (target.key === 'DEMO-202') {
      const evidence = packet.evidence[0]!
      evidence.source = { kind: 'jira_attachment', id: '42', url: null }
      evidence.media[0]!.kind = 'image'
    }
    return packet
  }
  const open = vi.spyOn(source, 'openMedia').mockResolvedValue({ status: 200, body: picture, headers: {}, closedReason: null })
  const descriptor = { media_id: '42', filename: 'sample.png', card_key: 'DEMO-202', mime_type: 'image/png',
    current: true, access: 'available' as const, access_reason: null, size_bytes: picture.length, duration_s: null, media_url: '/picture' }
  source.listMedia = async () => [descriptor]
  const queue = tinsnipsQueueOkSchema.parse(await (await fetch(base + '/api/tinsnips/queue', { headers: ownerHeaders })).json())
  const row = queue.data.cards.find(item => item.card_key === 'DEMO-202')!
  expect(row.area).toBe('')
  expect(row.poster_url).toBe('/api/tinsnips/media/DEMO-202/42?poster=1')
  expect(open).not.toHaveBeenCalled()
  const get = () => fetch(base + row.poster_url, { headers: ownerHeaders })
  const poster = await get()
  expect(poster.headers.get('cache-control')).toBe('no-store')
  expect(await sharp(Buffer.from(await poster.arrayBuffer())).metadata()).toMatchObject({ width: 320, height: 160 })
  expect((await get()).status).toBe(200)
  expect(open).toHaveBeenCalledTimes(1)
  descriptor.size_bytes++
  expect((await get()).status).toBe(200)
  expect(open).toHaveBeenCalledTimes(2)
  descriptor.current = false
  expect((await get()).status).toBe(403)
})

it('resumes only current saved reviews and remembers versions with no clip to produce', async () => {
  const { api, liveStore, source, root } = await startApi()
  const card = TINSNIPS_API_FIXTURE_V1.cards.find(item => item.packet.card_key === 'DEMO-202')!
  liveStore.saveVerdict(card.packet.card_key, card.verdict!)
  await writeFile(join(root, 'released.json'), JSON.stringify({ 'DEMO-202': card.verdict!.logged_at }))
  liveStore.saveVerdict('DEMO-201', { ...card.verdict!, packet_version: 'old' })
  source.listMedia = async () => []
  const make = vi.spyOn(api.clips.service, 'make')
  await api.resumeClips()
  expect(make).toHaveBeenCalledTimes(1)
  expect(make.mock.calls[0]![0].packet.card_key).toBe('DEMO-202')
  await api.resumeClips()
  expect(make).toHaveBeenCalledTimes(1)
  expect(api.clips.service.madeFor('DEMO-202', 'changed')).toBe(false)
})

it('honours a blocker comment in queue and detail without overriding the card’s own hold', async () => {
  const { source, base, liveStore, root } = await startApi()
  await writeFile(join(root, 'released.json'), JSON.stringify({ 'DEMO-202': TINSNIPS_API_FIXTURE_V1.cards[1]!.verdict!.logged_at }))
  const card = structuredClone(TINSNIPS_API_FIXTURE_V1.cards.find(item => item.packet.card_key === 'DEMO-202')!)
  const text = 'Blocked by DEMO-99.'
  card.packet.evidence.push(demoComment('7', text))
  source.replace([card.packet])
  liveStore.saveVerdict(card.packet.card_key, card.verdict!)
  const read = async (path: string) => (await (await fetch(base + '/api/tinsnips/' + path, { headers: ownerHeaders })).json()).data
  const expected = { hold: { kind: 'blocker', text }, eligible: false, destination: null, bucket: 'needs_input' }
  expect((await read('queue')).cards[0]).toMatchObject(expected)
  expect(await read('card/DEMO-202?wait=1')).toMatchObject(expected)
  vi.spyOn(source, 'readHold').mockResolvedValue({ kind: 'decision', text: 'Which colour?' })
  expect((await read('card/DEMO-202?wait=1')).hold.kind).toBe('decision')
})

it('uses only labelled context or the saved review for the two story headings', async () => {
  const { source, base, liveStore, root } = await startApi()
  await writeFile(join(root, 'released.json'), JSON.stringify({ 'DEMO-202': TINSNIPS_API_FIXTURE_V1.cards[1]!.verdict!.logged_at }))
  const card = TINSNIPS_API_FIXTURE_V1.cards.find(item => item.packet.card_key === 'DEMO-202')!
  vi.spyOn(source, 'readFacts').mockResolvedValue({
    description: 'These rows overlap. The timer is unrelated.', area: null, card_url: null, parent: null,
  })
  const context = async () => tinsnipsCardOkSchema.parse(await (await fetch(
    base + '/api/tinsnips/card/DEMO-202', { headers: ownerHeaders },
  )).json()).data.presentation!.context
  expect(await context()).toMatchObject({ from_card: 'These rows overlap. The timer is unrelated.', problem: 'Not recorded' })
  liveStore.saveVerdict(card.packet.card_key, { ...card.verdict!, problem: 'Rows overlap.', asked_for: 'Increase row spacing.' })
  expect(await context()).toMatchObject({ problem: 'Rows overlap.', original_design_intent: 'Increase row spacing.' })
  expect((await context()).from_card).toBeUndefined()
})

it('shows only the released live result even across cached queue reads', async () => {
  const { base, source, liveStore, root } = await startApi()
  const { packet, verdict } = TINSNIPS_API_FIXTURE_V1.cards[0]!
  source.replace([packet])
  liveStore.saveVerdict(packet.card_key, verdict!)
  const row = async () => tinsnipsQueueOkSchema.parse(await (await fetch(base + '/api/tinsnips/queue', { headers: ownerHeaders })).json()).data.cards[0]
  const hidden = { bucket: 'gathering', eligible: false, remaining_question: null, destination: null, owner_question: null }
  expect(await row()).toMatchObject(hidden)
  await writeFile(join(root, 'released.json'), '{}')
  expect(await row()).toMatchObject(hidden)
  await writeFile(join(root, 'released.json'), JSON.stringify({ [packet.card_key]: verdict!.logged_at }))
  const released = tinsnipsQueueOkSchema.parse(await (await fetch(base + '/api/tinsnips/queue?wait=1', { headers: ownerHeaders })).json()).data.cards[0]
  expect(released).toMatchObject({ bucket: 'needs_input', owner_question: verdict!.recommendation.remaining_question })
  liveStore.saveVerdict(packet.card_key, { ...verdict!, logged_at: '2026-12-23T12:00:00Z' })
  vi.spyOn(source, 'readHold').mockResolvedValue({ kind: 'decision', text: 'Which lamp?' })
  const stale = tinsnipsQueueOkSchema.parse(await (await fetch(base + '/api/tinsnips/queue?wait=1', { headers: ownerHeaders })).json()).data.cards[0]
  expect(stale).toMatchObject(hidden)
  const card = await (await fetch(base + '/api/tinsnips/card/' + packet.card_key, { headers: ownerHeaders })).json()
  expect(card.data).toMatchObject({ bucket: 'gathering', verdict: null, decision: null, hold: null, chapters: [] })
})

it('leaves TEST CARD titles out of the live list and its counts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tinsnips-queue-test-card-'))
  roots.push(root)
  process.env.TINSTAR_CONFIG_HOME = root
  const store = new TinsnipsStore(':memory:')
  stores.push(store)
  const packets = structuredClone(TINSNIPS_API_FIXTURE_V1.cards.map(card => card.packet))
  packets[0]!.card_title = 'TEST CARD hide from the live list'
  const { buildQueueAnswer } = await import('../queue')
  const live = await buildQueueAnswer({
    source: new MemoryCardSource('live', packets), store, liveActions: false, root,
  })
  expect(live.cards.some(card => card.card_title.startsWith('TEST CARD'))).toBe(false)
  expect(live.cards).toHaveLength(packets.length - 1)
  expect(live.counts.needs_input + live.counts.recommended + live.counts.gathering).toBe(live.cards.length)
  const isolated = await buildQueueAnswer({
    source: new MemoryCardSource('isolated', packets), store, liveActions: false, root,
  })
  expect(isolated.cards.some(card => card.card_title.startsWith('TEST CARD'))).toBe(true)
})

it('keeps a named TEST CARD on the live list and drops one that is not named', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tinsnips-queue-named-test-card-'))
  roots.push(root)
  process.env.TINSTAR_CONFIG_HOME = root
  const store = new TinsnipsStore(':memory:')
  stores.push(store)
  const packets = structuredClone(TINSNIPS_API_FIXTURE_V1.cards.map(card => card.packet))
  const kept = packets[0]!
  const dropped = packets[1]!
  kept.card_title = 'TEST CARD keep on the named list'
  dropped.card_title = 'TEST CARD hide unless named'
  kept.text_version = kept.card_title
  dropped.text_version = dropped.card_title
  kept.comment_marks = []
  dropped.comment_marks = []
  kept.owner_choice = null
  dropped.owner_choice = null
  const { buildQueueAnswer } = await import('../queue')
  const topics = {
    [kept.card_key]: { topic: 'Checkout', line: 'The named sample stays on the list.', destination: 'Done' as const,
      text_version: kept.card_title, comment_marks: [] },
    [dropped.card_key]: { topic: 'Checkout', line: 'The unnamed sample stays off the list.', destination: 'Done' as const,
      text_version: dropped.card_title, comment_marks: [] },
  }
  const hidden = await buildQueueAnswer({
    source: new MemoryCardSource('live', packets), store, liveActions: true, liveActionCards: ['DEMO-999'], root, topics,
  })
  expect(hidden.cards.map(card => card.card_key)).not.toContain(kept.card_key)
  expect(hidden.cards.map(card => card.card_key)).not.toContain(dropped.card_key)
  expect(hidden.cards).toHaveLength(packets.length - 2)
  expect(hidden.counts.needs_input + hidden.counts.recommended + hidden.counts.gathering)
    .toBe(hidden.cards.filter(card => !card.topic).length)
  expect(hidden.coverage.expected).toBe(packets.length - 2)
  expect(hidden.coverage.read).toBe(hidden.cards.length)
  expect(hidden.topics?.flatMap(group => group.cards.map(card => card.card_key)) ?? []).toEqual([])
  const named = await buildQueueAnswer({
    source: new MemoryCardSource('live', packets), store, liveActions: true, liveActionCards: [kept.card_key], root, topics,
  })
  expect(named.cards.map(card => card.card_key)).toContain(kept.card_key)
  expect(named.cards.map(card => card.card_key)).not.toContain(dropped.card_key)
  expect(named.cards).toHaveLength(packets.length - 1)
  expect(named.counts.needs_input + named.counts.recommended + named.counts.gathering)
    .toBe(named.cards.filter(card => !card.topic).length)
  expect(named.coverage.expected).toBe(packets.length - 1)
  expect(named.coverage.read).toBe(named.cards.length)
  expect(named.topics?.flatMap(group => group.cards.map(card => card.card_key)) ?? []).toEqual([kept.card_key])
})

it('uses the card media address for a worker attachment in checks and history', () => {
  const media = demoMedia('5001', 'lamp.mp4')
  const evidence = demoComment('1', 'Lamp on.', { source: { id: '5001', kind: 'jira_attachment', url: null } })
  const packet = demoPacket({ evidence: [evidence], findings: [{ ...TINSNIPS_API_FIXTURE_V1.cards[0]!.packet.findings[0]!,
    basis: 'reported', criterion_id: 'AC-01', evidence_ids: [evidence.evidence_id] }] })
  const { context } = buildPresentationOverlay({ packet, media: [media], chapters: [] })
  expect(context.check_details['AC-01']?.source_url).toBe(media.media_url)
  expect(context.sources_history.find(item => item.entry_id === evidence.evidence_id)?.links[0]?.url).toBe(media.media_url)
})
