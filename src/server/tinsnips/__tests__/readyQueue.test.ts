import { createServer, type Server } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { TINSNIPS_API_FIXTURE_V1 } from '../../../shared/tinsnipsApi.fixture'
import { tinsnipsQueueOkSchema } from '../../../shared/tinsnipsApi'
import { seedOriginAllowlist } from '../../api/originAllowlist'
import { TinsnipsApi } from '../api'
import { MemoryCardSource } from '../source'
import { TinsnipsStore } from '../store'
import { SnapshotKeeper } from '../snapshot'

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
    tinsnips: { liveActions: false },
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
  const released: Record<string, string> = {}
  for (const packet of packets.slice(0, 2)) {
    const verdict = { ...template.verdict!, review_cycle_id: packet.review_cycle_id, packet_version: packet.packet_version }
    store.saveVerdict(packet.card_key, verdict)
    released[packet.card_key] = verdict.logged_at
  }
  await writeFile(join(root, 'released.json'), JSON.stringify(released))
  const source = new MemoryCardSource('live', packets)
  const read = source.readPacket.bind(source)
  source.readPacket = async target => {
    await new Promise(resolve => setTimeout(resolve, 150))
    return read(target)
  }
  const isolated = new TinsnipsStore(join(root, 'isolated.sqlite'))
  stores.push(isolated)
  const api = new TinsnipsApi(source, new MemoryCardSource('isolated', []), store, root, isolated)
  const server = createServer((req, res) => {
    void api.handle(req, res).then(handled => { if (!handled) { res.writeHead(404); res.end() } })
  })
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  seedOriginAllowlist(port)
  const started = Date.now()
  const body = tinsnipsQueueOkSchema.parse(await (await fetch(`http://127.0.0.1:${port}/api/tinsnips/queue`, { headers: ownerHeaders })).json())
  expect(Date.now() - started).toBeLessThan(2000)
  expect(body.data.cards).toHaveLength(100)
  expect(body.data.cards.filter(card => card.bucket !== 'gathering')).toHaveLength(2)
  expect(body.data.cards.find(card => card.card_key === 'DEMO-300')?.card_title).toBe('Sample card 1')
  expect(body.data.cards.find(card => card.card_key === 'DEMO-399')).toMatchObject({
    card_title: 'Sample card 100', bucket: 'gathering', packet_version: null,
  })
})

it('gives the last saved queue at once after a restart and refreshes behind it', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tinsnips-restart-'))
  roots.push(root)
  process.env.TINSTAR_CONFIG_HOME = root
  const packet = structuredClone(TINSNIPS_API_FIXTURE_V1.cards[1]!.packet)
  const verdict = TINSNIPS_API_FIXTURE_V1.cards[1]!.verdict!
  await writeFile(join(root, 'released.json'), JSON.stringify({ [packet.card_key]: verdict.logged_at }))
  const store = new TinsnipsStore(join(root, 'live.sqlite'))
  stores.push(store)
  store.saveVerdict(packet.card_key, verdict)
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
})

it.each([false, true])('rechecks the release and saved result on cached reads, restart %s', async restart => {
  const root = await mkdtemp(join(tmpdir(), 'tinsnips-release-'))
  roots.push(root)
  const { packet, verdict } = TINSNIPS_API_FIXTURE_V1.cards[1]!
  const store = new TinsnipsStore(':memory:')
  stores.push(store)
  store.saveVerdict(packet.card_key, verdict!)
  const source = new MemoryCardSource('live', [packet])
  const keeper = () => new SnapshotKeeper(store, () => false, undefined, root)
  const first = keeper()
  const release = () => writeFile(join(root, 'released.json'), JSON.stringify({ [packet.card_key]: verdict!.logged_at }))
  await release()
  expect((await first.queue(source)).answer.counts.recommended).toBe(1)
  await writeFile(join(root, 'released.json'), '{}')
  expect((await (restart ? keeper() : first).queue(source)).answer.counts.gathering).toBe(1)
  await release()
  await first.queue(source, { wait: true })
  store.saveVerdict(packet.card_key, { ...verdict!, logged_at: '2026-12-23T00:00:00Z' })
  expect((await (restart ? keeper() : first).queue(source)).answer.counts.gathering).toBe(1)
})
