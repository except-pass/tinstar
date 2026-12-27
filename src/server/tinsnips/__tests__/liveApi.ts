import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { onTestFinished } from 'vitest'
import { TINSNIPS_API_FIXTURE_V1 as fixture } from '../../../shared/tinsnipsApi.fixture'
import { tinsnipsQueueOkSchema } from '../../../shared/tinsnipsApi'
import { resultVersion } from '../queue'
import { TinsnipsApi } from '../api'
import type { TestIdentity } from '../config'
import { IsolatedSource } from '../isolated'
import { TinsnipsStore } from '../store'
import type { Whois } from '../writeGate'

export function displayed<T extends { card_key: string }>(request: T) {
  const row = fixture.cards.find(item => item.packet.card_key === request.card_key)!
  return { ...request, verdict_at: row.verdict!.logged_at, text_version: row.packet.card_title, result_version: resultVersion(row.verdict) }
}

/** A live scope on invented cards. Every Jira request ends in IsolatedSource. */
export async function liveApi(options: { tinsnips?: object; whois?: Whois; test?: TestIdentity; titles?: Record<string, string> } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'review-live-'))
  const live = new TinsnipsStore(join(root, 'live.sqlite'))
  const store = new TinsnipsStore(join(root, 'isolated.sqlite'))
  const packets = structuredClone(fixture.cards.map(row => row.packet))
  for (const packet of packets) packet.card_title = options.titles?.[packet.card_key] ?? packet.card_title
  const cards = new IsolatedSource(join(root, 'live'), live, packets)
  const released: Record<string, string> = {}
  for (const row of fixture.cards) if (row.verdict) {
    live.saveVerdict(row.packet.card_key, row.verdict)
    released[row.packet.card_key] = row.verdict.logged_at
  }
  await writeFile(join(root, 'released.json'), JSON.stringify(released))
  await writeFile(join(root, 'config.json'), JSON.stringify({ ask: { ownerLogins: ['demo'] }, tinsnips: { liveActions: true,
    test_identity: options.test, live_action_cards: packets.map(packet => packet.card_key), ...options.tinsnips } }))
  const api = new TinsnipsApi({ kind: 'live', label: null, jiraTarget: cards.jiraTarget, resolveCard: key => cards.resolveCard(key),
    listReviewCards: () => cards.listReviewCards(), readPacket: target => cards.readPacket(target) },
  new IsolatedSource(root, store, packets), live, root, store, undefined, { whois: options.whois, test: options.test })
  const server = createServer((req, res) => void api.handle(req, res))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  onTestFinished(async () => {
    server.closeAllConnections()
    server.close()
    store.close()
    live.close()
    await rm(root, { recursive: true, force: true })
  })
  const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/api/tinsnips/'
  const call = async (from: string | null, route: string, body?: unknown) => (await fetch(base + route, { method: body ? 'POST' : 'GET', body: JSON.stringify(body),
    headers: { 'Tailscale-User-Login': 'demo', 'X-Tinstar-UI': '1', ...(from === null ? {} : { 'X-Forwarded-For': from }) } })).json()
  const queue = async (from: string | null) => {
    for (let attempt = 0; attempt < 40; attempt++) {
      const listed = tinsnipsQueueOkSchema.parse(await call(from, 'queue?scope=live&wait=1')).data
      if (!listed.topics_reading) return listed
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    return tinsnipsQueueOkSchema.parse(await call(from, 'queue?scope=live&wait=1')).data
  }
  const select = async (from: string | null, key: string) => {
    const { snapshot_id, cards: rows } = await queue(from)
    const row = rows.find(item => item.card_key === key)!
    return call(from, 'selection', { operation_id: 'select-' + key, scope: 'live', snapshot_id, purpose: 'batch',
      items: [{ card_key: key, packet_version: row.packet_version, verdict_at: row.verdict_at, question: null }] })
  }
  const approve = (from: string | null, selection_id: string) => call(from, 'approve', { operation_id: 'approve-' + selection_id, selection_id, confirmed: true })
  const skip = (from: string | null, key: string, path: 'request_changes' | 'more_evidence' = 'request_changes') => {
    const packet = packets.find(item => item.card_key === key)!
    return call(from, 'skip', { operation_id: ['skip', path, key].join('-'), scope: 'live', card_key: key, review_cycle_id: packet.review_cycle_id,
      text_version: packet.card_title, verdict_at: released[key], result_version: resultVersion(live.latestVerdict(key)),
      packet_version: packet.packet_version, path, ...(path === 'request_changes' ? { reason: 'The third row is cut off.' } : { request_text: 'Show the third row.' }) })
  }
  /** The Jira notes of one card, as plain JSON. */
  const notes = (key: string) => JSON.stringify((cards as unknown as { notes: Map<string, unknown[]> }).notes.get(key) ?? [])
  return { root, live, cards, call, queue, select, approve, skip, notes }
}
