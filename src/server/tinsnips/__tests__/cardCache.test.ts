import { createServer, type Server } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { TINSNIPS_API_FIXTURE_V1 as fixture } from '../../../shared/tinsnipsApi.fixture'
import { tinsnipsCardOkSchema, tinsnipsOperationOkSchema, tinsnipsQueueOkSchema, tinsnipsSelectionOkSchema } from '../../../shared/tinsnipsApi'
import { seedOriginAllowlist } from '../../api/originAllowlist'
import { TinsnipsApi } from '../api'
import { IsolatedSource } from '../isolated'
import type { CardSource } from '../source'
import { TinsnipsStore } from '../store'
import type { Whois } from '../writeGate'

const roots: string[] = []
const servers: Server[] = []
const stores: TinsnipsStore[] = []
const ownerHeaders = { 'Tailscale-User-Login': 'demo', 'X-Tinstar-UI': '1', 'Content-Type': 'application/json' }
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

async function startLive(options: { delayMs?: number; whois?: Whois; liveActions?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'tinsnips-card-cache-'))
  roots.push(root)
  process.env.TINSTAR_CONFIG_HOME = root
  const packet = structuredClone(fixture.cards.find(row => row.packet.card_key === 'DEMO-202')!.packet)
  const verdict = fixture.cards.find(row => row.packet.card_key === 'DEMO-202')!.verdict!
  await writeFile(join(root, 'config.json'), JSON.stringify({
    ask: { ownerLogins: ['demo'], bridgeToken: 'x'.repeat(32) },
    tinsnips: {
      liveActions: options.liveActions ?? true,
      live_action_cards: ['DEMO-202'],
      no_write_hosts: ['demo-computer'],
    },
  }))
  await writeFile(join(root, 'released.json'), JSON.stringify({ 'DEMO-202': verdict.logged_at }))
  const live = new TinsnipsStore(join(root, 'live.sqlite'))
  const isolated = new TinsnipsStore(join(root, 'isolated.sqlite'))
  stores.push(live, isolated)
  live.saveVerdict('DEMO-202', verdict)
  const cards = new IsolatedSource(join(root, 'live'), live, [packet])
  const source: CardSource & { reads: number; delayMs: number } = {
    kind: 'live',
    label: null,
    jiraTarget: cards.jiraTarget,
    reads: 0,
    delayMs: options.delayMs ?? 0,
    listReviewCards: () => cards.listReviewCards(),
    resolveCard: key => cards.resolveCard(key),
    readHold: target => cards.readHold(target),
    readFacts: target => cards.readFacts(target),
    async readPacket(target) {
      source.reads++
      if (source.delayMs) await new Promise(resolve => setTimeout(resolve, source.delayMs))
      return cards.readPacket(target)
    },
  }
  const api = new TinsnipsApi(source, new IsolatedSource(root, isolated, [structuredClone(packet)]), live, root, isolated, undefined, { whois: options.whois })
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
  return { api, source, cards, call, root }
}

it('gives a built card within 200 ms even when the source is slow', async () => {
  const { source, call } = await startLive()
  const first = tinsnipsCardOkSchema.parse(await call('card/DEMO-202?scope=live')).data
  expect(first.packet.card_key).toBe('DEMO-202')
  source.delayMs = 3000
  const started = Date.now()
  const again = tinsnipsCardOkSchema.parse(await call('card/DEMO-202?scope=live')).data
  expect(Date.now() - started).toBeLessThan(200)
  expect(again.packet.card_title).toBe(first.packet.card_title)
})

it('drops the kept card after an accept', async () => {
  const { source, call } = await startLive({ whois })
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
