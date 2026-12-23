import { createServer, type Server } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { TINSNIPS_API_FIXTURE_V1 } from '../../../shared/tinsnipsApi.fixture'
import { tinsnipsCardOkSchema, tinsnipsQueueOkSchema } from '../../../shared/tinsnipsApi'
import { seedOriginAllowlist } from '../../api/originAllowlist'
import { TinsnipsApi } from '../api'
import { MemoryCardSource } from '../source'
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
  const api = new TinsnipsApi(
    new MemoryCardSource('live', livePackets),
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
  return { base: `http://127.0.0.1:${port}`, root, store }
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
    expect(card).toMatchObject({ bucket: 'needs_input', eligible: false, skip_path: 'later', hold: null })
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
  const store = new TinsnipsStore(':memory:')
  stores.push(store)
  const packets = TINSNIPS_API_FIXTURE_V1.cards.slice(0, 2).map(row => row.packet)
  const source = new MemoryCardSource('live', packets)
  const listed = await source.listReviewCards()
  const targets = listed.targets.map(target => ({ ...target, lastEdited: 'first' }))
  source.listReviewCards = async () => ({ ...listed, targets })
  const reads: string[] = []
  const read = source.readPacket.bind(source)
  source.readPacket = target => { reads.push(target.key); return read(target) }
  const keeper = new SnapshotKeeper(store, () => false)
  await keeper.queue(source)
  targets[1]!.lastEdited = 'edited'
  await keeper.queue(source, { fresh: true })
  expect(reads).toEqual([targets[0]!.key, targets[1]!.key, targets[1]!.key])
})
