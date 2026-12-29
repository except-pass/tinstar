import { createServer, type Server } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { TINSNIPS_API_FIXTURE_V1 } from '../../../shared/tinsnipsApi.fixture'
import { tinsnipsQueueOkSchema } from '../../../shared/tinsnipsApi'
import { seedOriginAllowlist } from '../../api/originAllowlist'
import { TinsnipsApi } from '../api'
import { MemoryCardSource } from '../source'
import { TinsnipsStore } from '../store'
import { sourceReads } from '../sourceReads'
import { SnapshotKeeper } from '../snapshot'
import { seedAutomaticResult, seedPlacedResult } from './liveApi'

const roots: string[] = []
const servers: Server[] = []
const stores: TinsnipsStore[] = []
const ownerHeaders = { 'Tailscale-User-Login': 'demo-owner', 'X-Tinstar-UI': '1' }

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => {
    server.closeAllConnections()
    server.close(() => resolve())
  })))
  for (const store of stores.splice(0)) store.close()
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

it('returns the first queue content under two seconds with 100 slow cards', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tinsnips-ready-'))
  roots.push(root)
  process.env.TINSTAR_CONFIG_HOME = root
  await writeFile(join(root, 'config.json'), JSON.stringify({
    ask: { ownerLogins: ['demo-owner'], bridgeToken: 'x'.repeat(32) },
    tinsnips: { liveActions: false, intake: true },
  }))
  const template = TINSNIPS_API_FIXTURE_V1.cards[1]!
  const packets = Array.from({ length: 100 }, (_, index) => {
    const packet = structuredClone(template.packet)
    packet.card_key = `DEMO-${300 + index}`
    packet.card_title = `Sample card ${index + 1}`
    packet.review_cycle_id = `rc-${packet.card_key}`
    packet.packet_version = `pkt-${packet.card_key}`
    return packet
  })
  const store = new TinsnipsStore(join(root, 'live.sqlite'))
  stores.push(store)
  for (const packet of packets.slice(0, 2)) {
    const verdict = { ...template.verdict!, review_cycle_id: packet.review_cycle_id, packet_version: packet.packet_version }
    seedAutomaticResult(store, packet, verdict)
  }
  const source = new MemoryCardSource('live', packets)
  const read = source.readPacket.bind(source)
  source.readPacket = async target => {
    await new Promise(resolve => setTimeout(resolve, 150))
    return read(target)
  }
  const isolated = new TinsnipsStore(join(root, 'isolated.sqlite'))
  stores.push(isolated)
  const api = new TinsnipsApi(source, new MemoryCardSource('isolated', []), store, root, isolated, undefined, { intake: { reviewsEnabled: false } })
  const server = createServer((req, res) => {
    void api.handle(req, res).then(handled => { if (!handled) { res.writeHead(404); res.end() } })
  })
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  seedOriginAllowlist(port)
  const started = Date.now()
  const body = tinsnipsQueueOkSchema.parse(await (await fetch(`http://127.0.0.1:${port}/api/tinsnips/queue`, { headers: ownerHeaders })).json())
  const { data: { cards } } = body
  expect(Date.now() - started).toBeLessThan(2000)
  expect(cards).toHaveLength(2)
  expect(cards.every(card => card.eligible)).toBe(true)
  expect(cards.find(card => card.card_key === 'DEMO-300')?.card_title).toBe('Sample card 1')
})

it('gives the last saved queue at once after a restart and refreshes behind it', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tinsnips-restart-'))
  roots.push(root)
  process.env.TINSTAR_CONFIG_HOME = root
  await writeFile(join(root, 'config.json'), JSON.stringify({ tinsnips: { intake: true } }))
  const packet = structuredClone(TINSNIPS_API_FIXTURE_V1.cards[1]!.packet)
  const verdict = TINSNIPS_API_FIXTURE_V1.cards[1]!.verdict!
  const store = new TinsnipsStore(join(root, 'live.sqlite'))
  stores.push(store)
  seedAutomaticResult(store, packet, verdict)
  const source = new MemoryCardSource('live', [packet])
  const first = new SnapshotKeeper(store, () => false, undefined, root)
  const saved = await first.queue(source)
  const read = source.readPacket.bind(source)
  let reads = 0
  source.readPacket = async target => {
    reads++
    await new Promise(resolve => setTimeout(resolve, 400))
    return read(target)
  }
  const restarted = new SnapshotKeeper(store, () => false, undefined, root)
  const started = Date.now()
  const last = await restarted.queue(source)
  expect(Date.now() - started).toBeLessThan(200)
  expect(last.answer.snapshot_id).toBe(saved.answer.snapshot_id)
  expect(last.answer.age_ms).toBeGreaterThanOrEqual(0)
  expect(last.answer.refreshing).toBe(true)
  const fresh = await restarted.queue(source, { wait: true })
  expect(fresh.answer.snapshot_id).not.toBe(saved.answer.snapshot_id)
  expect(reads).toBe(1)
  source.readPacket = read
  const completed = await restarted.queue(source)
  expect(completed.answer.snapshot_id).toBe(fresh.answer.snapshot_id)
  expect(completed.answer.refreshing).toBe(false)
  await restarted.queue(source, { wait: true })
})

it.each([false, true])('rechecks the intake result on cached reads, restart %s', async restart => {
  const root = await mkdtemp(join(tmpdir(), 'tinsnips-release-'))
  roots.push(root)
  await writeFile(join(root, 'config.json'), JSON.stringify({ tinsnips: { intake: true } }))
  const { packet, verdict } = TINSNIPS_API_FIXTURE_V1.cards[1]!
  const store = new TinsnipsStore(':memory:')
  stores.push(store)
  seedAutomaticResult(store, packet, verdict!)
  const source = new MemoryCardSource('live', [packet])
  const keeper = () => new SnapshotKeeper(store, () => false, undefined, root)
  const first = keeper()
  expect((await first.queue(source)).answer.topics).toHaveLength(1)
  seedAutomaticResult(store, packet, { ...verdict!, logged_at: '2026-12-23T00:00:00Z', card_kind: 'visual' })
  expect((await (restart ? keeper() : first).queue(source)).answer.counts.gathering).toBe(1)
  expect((await (restart ? keeper() : first).queue(source, { wait: true })).answer.counts.needs_input).toBe(1)
})

it('keeps a progressively completed topic when another card is removed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tinsnips-partial-'))
  roots.push(root)
  await writeFile(join(root, 'config.json'), JSON.stringify({ tinsnips: { intake: true } }))
  const { packet, verdict } = TINSNIPS_API_FIXTURE_V1.cards[1]!
  const other = { ...packet, card_key: 'DEMO-980', review_cycle_id: 'rc-980', packet_version: 'pkt-980' }
  const store = new TinsnipsStore(':memory:')
  stores.push(store)
  seedAutomaticResult(store, packet, verdict!)
  seedAutomaticResult(store, other, { ...verdict!, review_cycle_id: other.review_cycle_id, packet_version: other.packet_version })
  const keeper = new SnapshotKeeper(store, () => false, undefined, root)
  const source = new MemoryCardSource('live', [packet, other])
  const read = source.readPacket.bind(source)
  let releaseFirst!: () => void
  let releaseOther!: () => void
  const firstHeld = new Promise<void>(resolve => { releaseFirst = resolve })
  const otherHeld = new Promise<void>(resolve => { releaseOther = resolve })
  source.readPacket = async target => {
    await (target.key === packet.card_key ? firstHeld : otherHeld)
    return read(target)
  }
  try {
    expect((await keeper.queue(source)).answer.counts.gathering).toBe(2)
    releaseFirst()
    await vi.waitFor(async () => {
      expect((await keeper.queue(source)).answer.topics?.[0]?.cards[0]?.card_key).toBe(packet.card_key)
    })
    source.replace([packet])
    await keeper.updatePlacement(source, other.card_key)
    const remaining = (await keeper.queue(source)).answer
    expect(remaining.cards.map(row => row.card_key)).toEqual([packet.card_key])
    expect(remaining.topics?.[0]?.cards[0]?.card_key).toBe(packet.card_key)
    expect(remaining.coverage).toMatchObject({ expected: 1, read: 1 })
    expect(remaining.topics_reading).toBeUndefined()
  } finally {
    releaseFirst()
    releaseOther()
    await keeper.queue(source, { wait: true })
  }
})

it('marks a wait as refreshing while A opens and lists again after B leaves review', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tinsnips-opening-'))
  roots.push(root)
  await writeFile(join(root, 'config.json'), JSON.stringify({ tinsnips: { intake: true } }))
  const { packet: a, verdict } = TINSNIPS_API_FIXTURE_V1.cards[1]!
  const b = { ...a, card_key: 'DEMO-981', review_cycle_id: 'rc-981', packet_version: 'pkt-981' }
  const store = new TinsnipsStore(':memory:')
  stores.push(store)
  for (const packet of [a, b]) {
    seedAutomaticResult(store, packet, { ...verdict!, review_cycle_id: packet.review_cycle_id, packet_version: packet.packet_version })
  }
  const source = new MemoryCardSource('live', [a, b])
  const keeper = new SnapshotKeeper(store, () => false, undefined, root)
  const wait = async () => (await keeper.queue(source, { wait: true })).answer
  expect((await wait()).cards.map(row => row.card_key)).toContain(b.card_key)
  const list = vi.spyOn(source, 'listReviewCards')
  await sourceReads(source).run(a.card_key, async () => {
    source.replace([a])
    const cached = await wait()
    expect(cached.refreshing).toBe(true)
    expect(cached.cards.map(row => row.card_key)).toContain(b.card_key)
    await vi.waitFor(() => expect(list).toHaveBeenCalled())
  }, 'open')
  const checked = await wait()
  expect(checked.refreshing).toBeFalsy()
  expect(checked.cards.map(row => row.card_key)).toEqual([a.card_key])
})

it.each(['immediate', 'refresh', 'second restart', 'source edit', 'partial', 'reread'])(
  'keeps checked rows through five decisions (%s)', async scenario => {
    const root = await mkdtemp(join(tmpdir(), 'tinsnips-decisions-'))
    roots.push(root)
    const store = new TinsnipsStore(':memory:')
    stores.push(store)
    const template = TINSNIPS_API_FIXTURE_V1.cards[1]!
    const packets = Array.from({ length: 8 }, (_, index) => {
      const packet = structuredClone(template.packet)
      packet.card_key = `DEMO-${400 + index}`
      packet.review_cycle_id = `rc-${index}`
      packet.packet_version = `pkt-${index}`
      seedPlacedResult(store, packet, { ...template.verdict!, review_cycle_id: packet.review_cycle_id, packet_version: packet.packet_version })
      return packet
    })
    const source = new MemoryCardSource('live', packets)
    const listed = await source.listReviewCards()
    const targets = listed.targets.map(target => ({ ...target, lastEdited: 'original' }))
    source.listReviewCards = async () => ({ ...listed, targets })
    const keeper = () => new SnapshotKeeper(store, () => true, undefined, root)
    let current = keeper()
    const partial = scenario === 'partial'
    if (!partial) {
      expect((await current.queue(source, { wait: true })).answer.cards).toHaveLength(8)
      if (scenario === 'reread') {
        targets[5]!.lastEdited = 'changed'
        targets[7]!.lastEdited = 'changed'
      } else current = keeper()
    }
    const progressive = partial || scenario === 'reread'
    const latePacket = packets[5]!
    const lateRow = async () => (await current.queue(source)).answer.cards.find(row => row.card_key === latePacket.card_key)
    let releaseLate!: () => void
    const lateHeld = new Promise<void>(resolve => { releaseLate = resolve })
    const read = source.readPacket.bind(source)
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    const reading = vi.spyOn(source, 'readPacket').mockImplementation(async target => {
      if (progressive && target.key === latePacket.card_key) await lateHeld
      if (!progressive || target.key === packets[7]!.card_key) await held
      return read(target)
    })
    try {
      await current.queue(source)
      if (progressive) {
        await vi.waitFor(async () => {
          expect(await lateRow()).toMatchObject({ bucket: 'gathering', packet_version: null })
          expect(reading.mock.calls.some(([target]) => target.key === packets[7]!.card_key)).toBe(true)
        })
        current.observeListing('live', await source.listReviewCards())
        releaseLate()
        await vi.waitFor(async () => expect(await lateRow()).toMatchObject({ eligible: true, packet_version: latePacket.packet_version }))
      }
      if (scenario === 'refresh') await vi.waitFor(() => expect(reading).toHaveBeenCalled())
      if (scenario === 'source edit') {
        targets[7]!.lastEdited = 'changed'
        current.observeListing('live', await source.listReviewCards())
      }
      for (const [index, packet] of packets.slice(0, 5).entries()) {
        const { card_key, review_cycle_id } = packet
        const answer = structuredClone(TINSNIPS_API_FIXTURE_V1.operation)
        answer.operation_id = card_key
        answer.recorded_at = new Date().toISOString()
        answer.approval!.items = [{ ...answer.approval!.items[0]!, card_key, review_cycle_id }]
        answer.items = [{ ...answer.items[0]!, card_key }]
        store.saveOperation(card_key, { answer })
        current.invalidate('live', [card_key])
        if (scenario === 'second restart' && index === 2) current = keeper()
        const { cards } = (await current.queue(source)).answer
        expect(cards.map(row => row.card_key)).toEqual(packets.slice(index + 1).map(row => row.card_key))
        for (const row of packets.slice(index + 1)) {
          const pending = row === packets[7] && (progressive || scenario === 'source edit')
          expect(cards.find(card => card.card_key === row.card_key)).toMatchObject(
            pending ? { bucket: 'gathering', packet_version: null } : { eligible: true, packet_version: row.packet_version },
          )
        }
        if (progressive && index === 0) {
          current.observeListing('live', await source.listReviewCards())
          expect(await lateRow()).toMatchObject({ eligible: true, packet_version: latePacket.packet_version })
        }
      }
      if (progressive) {
        targets[5]!.lastEdited = 'newer'
        current.observeListing('live', await source.listReviewCards())
        expect(await lateRow()).toMatchObject({ bucket: 'gathering', packet_version: null })
      }
    } finally {
      releaseLate()
      release()
      await current.queue(source, { wait: true })
    }
  },
)
