import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it, onTestFinished, vi } from 'vitest'
import { TINSNIPS_API_FIXTURE_V1 as fixture } from '../../../shared/tinsnipsApi.fixture'
import { tinsnipsOperationOkSchema, tinsnipsQueueOkSchema, tinsnipsSelectionOkSchema } from '../../../shared/tinsnipsApi'
import { TinsnipsApi } from '../api'
import { IsolatedSource } from '../isolated'
import { TinsnipsStore } from '../store'
import { liveApi, seedAutomaticResult, seedPlacedResult } from './liveApi'

it('allows live accept, send back and skip only for placed cards and ignores the legacy setting', async () => {
  const root = await mkdtemp(join(tmpdir(), 'review-live-cards-'))
  const live = new TinsnipsStore(join(root, 'live.sqlite'))
  const isolated = new TinsnipsStore(join(root, 'isolated.sqlite'))
  const packets = structuredClone(fixture.cards.filter(row => ['DEMO-201', 'DEMO-202', 'DEMO-203'].includes(row.packet.card_key)).map(row => row.packet))
  const source = new IsolatedSource(join(root, 'control'), live, packets)
  const other = new IsolatedSource(root, isolated, structuredClone(packets))
  for (const row of fixture.cards) if (row.verdict && packets.some(packet => packet.card_key === row.packet.card_key))
    (row.packet.card_key === 'DEMO-203' ? seedAutomaticResult : seedPlacedResult)(live, row.packet, row.verdict)
  await writeFile(join(root, 'config.json'), JSON.stringify({
    ask: { ownerLogins: ['demo'], bridgeToken: 'x'.repeat(32) },
    tinsnips: { liveActions: true, intake: true, live_action_cards: ['DEMO-203'], no_write_hosts: ['demo-computer'] },
  }))
  const api = new TinsnipsApi({
    kind: 'live', label: null, jiraTarget: source.jiraTarget,
    listReviewCards: () => source.listReviewCards(), readPacket: target => source.readPacket(target),
    readHold: target => source.readHold(target), readFacts: target => source.readFacts(target),
  }, other, live, root, isolated, undefined,
  { whois: async () => ({ Node: { ComputedName: 'demo-phone', Name: 'demo-phone.sample.example.' } }) })
  const server = createServer((req, res) => void api.handle(req, res))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  onTestFinished(async () => {
    server.closeAllConnections()
    server.close()
    live.close()
    isolated.close()
    await rm(root, { recursive: true, force: true })
  })
  const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/api/tinsnips/'
  const call = async (route: string, body?: unknown) => (await fetch(base + route, {
    method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined,
    headers: { 'Tailscale-User-Login': 'demo', 'X-Tinstar-UI': '1', 'X-Forwarded-For': '192.0.2.10', 'Content-Type': 'application/json' },
  })).json()

  const queue = tinsnipsQueueOkSchema.parse(await call('queue')).data
  expect(queue.cards.find(card => card.card_key === 'DEMO-202')?.live_action_allowed).toBe(true)
  expect(queue.cards.find(card => card.card_key === 'DEMO-203')?.live_action_allowed).toBe(false)

  expect(await call('card/DEMO-203?scope=live')).toMatchObject({ data: { live_actions_enabled: false } })
  const allowed = queue.cards.find(card => card.card_key === 'DEMO-202')!
  const selection = tinsnipsSelectionOkSchema.parse(await call('selection', {
    operation_id: 'sel-in', scope: 'live', snapshot_id: queue.snapshot_id, purpose: 'single',
    items: [{ card_key: allowed.card_key, packet_version: allowed.packet_version, verdict_at: allowed.verdict_at, question: allowed.owner_question }],
    filter: null,
  })).data
  const approved = tinsnipsOperationOkSchema.parse(await call('approve', {
    operation_id: 'apr-in', selection_id: selection.selection_id, confirmed: true,
  })).data
  expect(approved.items[0]?.result).toBe('accepted')
  expect(source.writes).toEqual(['DEMO-202'])

  expect(await call('selection', {
    operation_id: 'sel-out', scope: 'live', snapshot_id: queue.snapshot_id, purpose: 'single',
    items: [{ card_key: 'DEMO-203', packet_version: queue.cards.find(card => card.card_key === 'DEMO-203')!.packet_version,
      verdict_at: queue.cards.find(card => card.card_key === 'DEMO-203')!.verdict_at, question: null }],
    filter: null,
  })).toMatchObject({ error: { message: 'The card changed or is no longer eligible. Review it again.' } })

  const send = fixture.cards.find(row => row.packet.card_key === 'DEMO-201')!
  live.removePlacement(send.packet.card_key)
  expect(await call('skip', {
    operation_id: 'skip-taken', scope: 'live', card_key: 'DEMO-201', review_cycle_id: send.packet.review_cycle_id,
    text_version: send.packet.card_title, verdict_at: send.verdict!.logged_at, result_version: queue.cards.find(row => row.card_key === 'DEMO-201')!.result_version,
    packet_version: send.packet.packet_version, path: 'later',
  })).toMatchObject({ error: { message: 'The card changed or is no longer eligible. Review it again.' } })

  seedPlacedResult(live, send.packet, send.verdict!)
  const reason = '  Keep the third sample row fully visible.  '
  const sent = tinsnipsOperationOkSchema.parse(await call('skip', {
    operation_id: 'skip-back', scope: 'live', card_key: 'DEMO-201', review_cycle_id: send.packet.review_cycle_id,
    text_version: send.packet.card_title, verdict_at: send.verdict!.logged_at, result_version: queue.cards.find(row => row.card_key === 'DEMO-201')!.result_version,
    packet_version: send.packet.packet_version, path: 'request_changes', reason,
  })).data
  expect(sent.skip?.result).toBe('skipped')
  expect(sent.skip?.reason).toBe(reason)
  expect(JSON.stringify((source as unknown as { notes: Map<string, unknown> }).notes.get('DEMO-201'))).toContain(reason)
  expect(source.status('DEMO-201')).toBe('Queued')
  expect(source.writes).toContain('DEMO-201')
})

it('refuses a placement withdrawn between confirmation and the Jira write', async () => {
  const phone = '192.0.2.10'
  const { live, cards, select, approve } = await liveApi({
    tinsnips: { no_write_hosts: ['demo-computer'] },
    whois: async () => ({ Node: { ComputedName: 'demo-phone', Name: 'demo-phone.sample.example.' } }),
  })
  const key = 'DEMO-202'
  const selection = tinsnipsSelectionOkSchema.parse(await select(phone, key)).data
  const transition = cards.jiraTarget.transition.bind(cards.jiraTarget)
  const move = vi.spyOn(cards.jiraTarget, 'transition').mockImplementationOnce((...args) => {
    live.removePlacement(key)
    return transition(...args)
  })
  const answer = tinsnipsOperationOkSchema.parse(await approve(phone, selection.selection_id)).data
  expect(move).toHaveBeenCalledOnce()
  expect(answer.items[0]?.result).toBe('skipped')
  expect(cards.writes).toEqual([])
})
