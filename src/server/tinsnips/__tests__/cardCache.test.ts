import { createServer, type Server } from 'node:http'
import { statSync } from 'node:fs'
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
      live_action_cards: keys,
      no_write_hosts: ['demo-computer'],
    },
  }))
  await writeFile(join(root, 'released.json'), JSON.stringify(options.released === false ? {} : Object.fromEntries(rows.map(row => [row.packet.card_key, row.verdict!.logged_at]))))
  const live = new TinsnipsStore(join(root, 'live.sqlite'))
  const isolated = new TinsnipsStore(join(root, 'isolated.sqlite'))
  stores.push(live, isolated)
  for (const row of rows) live.saveVerdict(row.packet.card_key, row.verdict!)
  const cards = new IsolatedSource(join(root, 'live'), live, packets)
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
  const api = new TinsnipsApi(source, new IsolatedSource(root, isolated, packets.map(packet => structuredClone(packet))), live, root, isolated, undefined, { whois: options.whois })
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
  return { api, source, cards, call, root, live }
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
    tinsnips: { liveActions: false, live_action_cards: ['DEMO-202'], no_write_hosts: ['demo-computer'] },
  }))
  expect(tinsnipsCardOkSchema.parse(await call('card/DEMO-202?scope=live', undefined, phone)).data.live_actions_enabled).toBe(false)
})

it('reads every card when every second read is refused with 429', async () => {
  const { source, cards, call } = await startLive()
  source.readPacket = async target => {
    source.reads++
    if (source.reads % 2 === 0) throw Object.assign(new Error('Jira HTTP 429'), { status: 429, retryAfterMs: 0 })
    return cards.readPacket(target)
  }
  const queue = tinsnipsQueueOkSchema.parse(await call('queue?scope=live&wait=1')).data
  for (const row of queue.cards) {
    const card = tinsnipsCardOkSchema.parse(await call(`card/${row.card_key}?scope=live&wait=1`)).data
    expect(card.packet.card_key).toBe(row.card_key)
  }
})

it('waits when the source refuses with the real error text', async () => {
  const { source, cards, call } = await startLive()
  let n = 0
  source.readPacket = async target => {
    n++
    if (n === 1) throw new Error('Jira returned HTTP 429')
    if (n === 2) throw new Error('Tin Star read failed (503)')
    return cards.readPacket(target)
  }
  const card = tinsnipsCardOkSchema.parse(await call('card/DEMO-202?scope=live&wait=1')).data
  expect(card.packet.card_key).toBe('DEMO-202')
  expect(n).toBeGreaterThanOrEqual(3)
})

it('serves the last good card when the fresh read fails', async () => {
  const { source, call } = await startLive()
  const first = tinsnipsCardOkSchema.parse(await call('card/DEMO-202?scope=live&wait=1')).data
  source.readPacket = async () => { throw Object.assign(new Error('Jira HTTP 503'), { status: 503, retryAfterMs: 0 }) }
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
  source.readPacket = async () => { throw Object.assign(new Error('Jira HTTP 503'), { status: 503, retryAfterMs: 0 }) }
  const approved = await call('approve', {
    operation_id: 'apr-fail', selection_id: selection.selection_id, confirmed: true,
  }, phone) as { data?: { items?: Array<{ result?: string; reason?: string | null }> }; error?: { message?: string } }
  expect(approved.data?.items?.[0]?.result ?? 'failed').not.toBe('accepted')
  expect(`${approved.data?.items?.[0]?.reason ?? ''} ${approved.error?.message ?? ''}`).toMatch(/Nothing was changed/)
  expect((await cards.listReviewCards()).targets.some(target => target.key === 'DEMO-202')).toBe(true)
})

it('lets a card without a kept answer open while two others wait to retry', async () => {
  const { source, call } = await startLive({ keys: ['DEMO-202', 'DEMO-203', 'DEMO-204'] })
  const read = source.readPacket.bind(source)
  source.readPacket = async target => {
    source.reads++
    if (target.key === 'DEMO-202' || target.key === 'DEMO-203') {
      throw Object.assign(new Error('Jira HTTP 429'), { status: 429, retryAfterMs: 2000 })
    }
    return read(target)
  }
  const waiting = [
    call('card/DEMO-202?scope=live&wait=1'),
    call('card/DEMO-203?scope=live&wait=1'),
  ]
  await new Promise(resolve => setTimeout(resolve, 50))
  const started = Date.now()
  const third = tinsnipsCardOkSchema.parse(await call('card/DEMO-204?scope=live')).data
  expect(Date.now() - started).toBeLessThan(800)
  expect(third.packet.card_key).toBe('DEMO-204')
  source.readPacket = async target => {
    source.reads++
    return read(target)
  }
  await Promise.all(waiting)
})

it('writes kept card answers so only the owner can read them', async () => {
  const { call, root } = await startLive()
  tinsnipsCardOkSchema.parse(await call('card/DEMO-202?scope=live&wait=1'))
  expect(statSync(join(root, 'tinsnips', 'card-answers.json')).mode & 0o777).toBe(0o600)
})

it('replaces a kept card when a later incomplete read shows a changed card', async () => {
  const { cards, call } = await startLive()
  const first = tinsnipsCardOkSchema.parse(await call('card/DEMO-202?scope=live&wait=1')).data
  const packet = structuredClone(fixture.cards.find(row => row.packet.card_key === 'DEMO-202')!.packet)
  packet.packet_version = 'pkt-demo-202-2'
  packet.card_title = 'Keep sample export jobs idempotent after a later comment'
  packet.comment_marks = [{ id: '51', at: '2026-12-23T12:00:00Z', hash: 'later' }]
  Object.assign(packet, { coverage_notes: { comments_complete: false, attachments_status: 'available' } })
  cards.replace([packet])
  const again = tinsnipsCardOkSchema.parse(await call('card/DEMO-202?scope=live&wait=1')).data
  expect(again.packet.packet_version).toBe('pkt-demo-202-2')
  expect(again.packet.card_title).toBe(packet.card_title)
  expect(again.packet.comment_marks).toEqual(packet.comment_marks)
  expect(again.read_at).not.toBe(first.read_at)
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

it('drops a kept card when a newer verdict arrives during the first read', async () => {
  const { source, cards, call, live } = await startLive()
  let holds = 0
  let release: (() => void) | undefined
  source.readHold = async target => {
    holds++
    if (holds >= 2) await new Promise<void>(resolve => { release = resolve })
    return cards.readHold(target)
  }
  const pending = call('card/DEMO-202?scope=live')
  await viWait(() => release)
  const row = fixture.cards.find(card => card.packet.card_key === 'DEMO-202')!
  live.saveVerdict('DEMO-202', {
    ...row.verdict!,
    owner_note: { ...row.verdict!.owner_note!, asked_for: 'Keep the later sample request visible.' },
  })
  release!()
  tinsnipsCardOkSchema.parse(await pending)
  source.readHold = target => cards.readHold(target)
  const again = tinsnipsCardOkSchema.parse(await call('card/DEMO-202?scope=live&wait=1')).data
  expect(again.owner_note?.asked_for).toBe('Keep the later sample request visible.')
})

it('lets a selection proceed after live actions are switched on', async () => {
  const { call, root } = await startLive({ whois, liveActions: false })
  const queue = tinsnipsQueueOkSchema.parse(await call('queue?scope=live&wait=1', undefined, phone)).data
  await writeFile(join(root, 'config.json'), JSON.stringify({
    ask: { ownerLogins: ['demo'], bridgeToken: 'x'.repeat(32) },
    tinsnips: { liveActions: true, live_action_cards: ['DEMO-202'], no_write_hosts: ['demo-computer'] },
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
