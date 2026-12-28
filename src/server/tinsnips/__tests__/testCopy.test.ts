import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { TINSNIPS_API_FIXTURE_V1 as fixture } from '../../../shared/tinsnipsApi.fixture'
import { tinsnipsOperationOkSchema, tinsnipsQueueOkSchema } from '../../../shared/tinsnipsApi'
import { tinsnipsOwnerGrant, tinsnipsTestGrant } from '../../reconciliation/jiraWork'
import { loadTinsnipsConfig } from '../config'
import { IsolatedSource } from '../isolated'
import { startPilot } from '../pilot'
import { TinsnipsStore, tinsnipsStorePath } from '../store'
import { seedAutomaticResult } from './liveApi'
import { openTestCopy, TEST_BANNER } from '../testCopy'
import { DEVICE_UNKNOWN_MESSAGE } from '../writeGate'
import { liveApi } from './liveApi'

const test = { name: 'sample run', cards: ['DEMO-201', 'DEMO-202'] }
const titles = { 'DEMO-201': 'TEST CARD send back', 'DEMO-202': 'TEST CARD accept', 'DEMO-203': 'TEST CARD not listed' }
const unasked = async () => { throw new Error('The test copy asks for no device') }

it('moves listed test cards as the test identity and never names the owner', async () => {
  const { select, approve, skip, cards, notes } = await liveApi({ test, titles, whois: unasked })
  const selection = await select(null, 'DEMO-202') as { data: { selection_id: string } }
  const accepted = tinsnipsOperationOkSchema.parse(await approve(null, selection.data.selection_id)).data
  expect(accepted.items[0]?.result).toBe('accepted')
  expect(accepted.approved_by).toBe('tinsnips-test:sample run')
  expect(accepted.approval?.approved_by).toBe('tinsnips-test:sample run')
  expect(tinsnipsOperationOkSchema.parse(await skip(null, 'DEMO-201')).data.items[0]?.result).toBe('skipped')
  expect(cards.writes).toEqual(['DEMO-202', 'DEMO-201'])
  expect(notes('DEMO-202')).toContain('Accepted on the review page.')
  expect(notes('DEMO-202')).toContain('via Tin Star (tinsnips-test:sample run)')
  expect(notes('DEMO-201')).toMatch(/The third row is cut off\.[\s\S]*via Tin Star \(tinsnips-test:sample run\)/)
  expect(notes('DEMO-201').indexOf('The third row is cut off.')).toBeLessThan(notes('DEMO-201').indexOf('via Tin Star'))
  for (const key of test.cards) expect(notes(key)).not.toMatch(/tinsnips-owner|owner:demo/i)
})

it('refuses to accept or send back a listed card with another title', async () => {
  const names = { 'DEMO-201': 'Send back TEST CARD', 'DEMO-202': 'Accept a sample' }
  const { select, approve, skip, cards, notes } = await liveApi({ test, titles: names, whois: unasked })
  const selection = await select(null, 'DEMO-202') as { data: { selection_id: string } }
  const accepted = tinsnipsOperationOkSchema.parse(await approve(null, selection.data.selection_id)).data
  expect(accepted.items[0]).toMatchObject({ result: 'failed', reason: 'The test copy may change only its listed cards named TEST CARD.' })
  expect(tinsnipsOperationOkSchema.parse(await skip(null, 'DEMO-201')).data.items[0]?.result).toBe('failed')
  expect(cards.writes).toEqual([])
  expect(notes('DEMO-201') + notes('DEMO-202')).toBe('[][]')
})

it('reads the title right before the write', async () => {
  const packets = structuredClone(fixture.cards.map(row => row.packet))
  const packet = packets.find(item => item.card_key === 'DEMO-202')!
  packet.card_title = 'TEST CARD accept'
  const store = new TinsnipsStore(':memory:')
  const root = await mkdtemp(join(tmpdir(), 'review-grant-'))
  onTestFinished(async () => { store.close(); await rm(root, { recursive: true, force: true }) })
  const cards = new IsolatedSource(root, store, packets)
  const target = (await cards.resolveCard('DEMO-202'))!
  let operation = 0
  const move = (actor: string, options: object, verb: 'Accept Final' | 'Reject Review' = 'Accept Final', before?: () => void) =>
    cards.jiraTarget.transition({ card_id: target.id, operation_id: 'move-' + ++operation, verb,
      ...(verb === 'Accept Final' ? { evidence: 'Checked' } : { reason: 'Cut off' }) } as Parameters<IsolatedSource['jiraTarget']['transition']>[0],
    actor, before, false, undefined, undefined, options)
  const grant = { testGrant: { grant: tinsnipsTestGrant, cards: ['DEMO-202'] } }
  // The identity, the grant and the owner's path cannot be mixed.
  for (const verb of ['Accept Final', 'Reject Review'] as const) {
    expect(await move('tinsnips-test:sample', {}, verb)).toMatchObject({ outcome: 'not-saved' })
    expect(await move('tinsnips-test:sample', { ownerGrant: tinsnipsOwnerGrant }, verb)).toMatchObject({ outcome: 'not-saved' })
    expect(await move('tinsnips-owner:demo', grant, verb)).toMatchObject({ outcome: 'not-saved' })
    expect(await move('tinsnips-test:sample', grant, verb, () => { packet.card_title = 'Another card' })).toMatchObject({ outcome: 'not-saved' })
    packet.card_title = 'TEST CARD accept'
  }
  expect(cards.writes).toEqual([])
  expect(await move('tinsnips-test:sample', grant)).toMatchObject({ outcome: 'saved' })
  expect(cards.writes).toEqual(['DEMO-202'])
})

it('ignores the test identity on the Tin Star server', async () => {
  const { select, skip, cards } = await liveApi({ titles, tinsnips: { test_identity: test, no_write_hosts: ['demo-computer'] }, whois: unasked })
  expect(await select(null, 'DEMO-202')).toMatchObject({ error: { message: DEVICE_UNKNOWN_MESSAGE } })
  expect(await skip(null, 'DEMO-201')).toMatchObject({ error: { message: DEVICE_UNKNOWN_MESSAGE } })
  expect(cards.writes).toEqual([])
})

const jira = { mode: 'work', url: 'https://demo.atlassian.net', cloudId: '00000000-0000-4000-8000-000000000001', projectId: '10001',
  issueTypes: { Task: '10100' }, blocksLinkTypeId: '10000', token: 'unused',
  fields: { owner: 'customfield_1', decisions: 'customfield_2', blockerType: 'customfield_3', blockerTarget: 'customfield_4', blockerCondition: 'customfield_5' } }

async function configured(tinsnips: object, reconciliation: object = { jira }) {
  const root = await mkdtemp(join(tmpdir(), 'review-copy-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  vi.stubEnv('TINSTAR_JIRA_TOKEN', undefined)
  onTestFinished(() => { vi.unstubAllEnvs() })
  await writeFile(join(root, 'config.json'), JSON.stringify({ ask: { ownerLogins: ['demo'] }, reconciliation, tinsnips }))
  await writeFile(join(root, 'tinsnips.html'), '<html><head><title>Sample</title></head><body></body></html>')
  return root
}

it('does not start the test copy without its own Jira access', async () => {
  const open = async (root: string) => openTestCopy(await loadTinsnipsConfig(root), root, unasked)
  await expect(open(await configured({ test_identity: test, source: 'remote' }))).rejects.toThrow('source "jira"')
  await expect(open(await configured({ test_identity: test, source: 'jira' }, {}))).rejects.toThrow('no Jira access')
  expect(await open(await configured({ source: 'jira' }))).toBeNull()
  // A name that could close the actor's name in a Jira note is not a test identity.
  expect(await open(await configured({ source: 'jira', test_identity: { ...test, name: 'x) (tinsnips-owner:demo' } }))).toBeNull()
})

it('shows the banner and reads only the listed cards', async () => {
  const root = await configured({ source: 'jira', intake: true, liveActions: true, live_action_cards: test.cards, test_identity: test })
  const asked = new Set<string>()
  const at = '2026-01-06T12:00:00.000Z'
  const fetcher = (async (raw: string, init?: RequestInit) => {
    expect(init?.method ?? 'GET').toBe('GET')
    const [, id, action] = new URL(raw).pathname.split('/rest/api/3/')[1]!.split('/')
    if (!id) return Response.json({ accountId: 'demo-service' })
    const number = id.replace('DEMO-', '')
    asked.add('DEMO-' + number)
    if (action === 'comment') return Response.json({ startAt: 0, total: 0, comments: [] })
    if (action) return Response.json({ startAt: 0, total: 0, values: [] })
    return Response.json({ id: number, key: 'DEMO-' + number, properties: {}, fields: { project: { id: '10001' }, issuetype: { id: '10100' },
      summary: 'TEST CARD ' + number, status: { name: number === '202' ? 'Done' : 'Ready for Review' }, description: 'Acceptance criteria:\n- Keep export jobs idempotent', issuelinks: [],
      attachment: [], assignee: null, updated: at, duedate: null, customfield_1: { value: 'Demo' }, customfield_2: null, customfield_3: null,
      customfield_4: null, customfield_5: null } })
  }) as typeof fetch
  const cfg = await loadTinsnipsConfig(root)
  const copyOpen = openTestCopy(cfg, root, fetcher)!
  const listed = await copyOpen.source.listReviewCards()
  const target = listed.targets.find(t => t.key === 'DEMO-201')!
  const pkt201 = await copyOpen.source.readPacket(target)
  const { deps } = await copyOpen.source.reviewerInput(target)
  asked.clear()
  expect(await deps.jiraReader!('DEMO-202')).toMatchObject({ card: { key: 'DEMO-202' } })
  expect(await deps.jiraReader!('DEMO-203')).toBeNull()
  expect([...asked]).toEqual(['DEMO-202'])
  const initStore = new TinsnipsStore(tinsnipsStorePath(root))
  const sample = fixture.cards[1]!
  const v201 = { ...sample.verdict!, packet_version: pkt201.packet_version, review_cycle_id: pkt201.review_cycle_id,
    plan: pkt201.plan, findings: sample.packet.findings,
    opened_evidence: sample.packet.evidence.map(item => ({ ...item, build_revision: pkt201.build.revision })) }
  seedAutomaticResult(initStore, pkt201, v201)
  initStore.close()
  asked.clear()
  const server = await startPilot(root, 0, undefined, root, fetcher)
  onTestFinished(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) })
  const url = 'http://127.0.0.1:' + (server.address() as { port: number }).port
  const get = (path: string) => fetch(url + path, { headers: { 'Tailscale-User-Login': 'demo', 'X-Tinstar-UI': '1' } })
  expect(await (await get('/tinsnips.html?scope=live')).text()).toContain(TEST_BANNER)
  const queue = tinsnipsQueueOkSchema.parse(await (await get('/api/tinsnips/queue?scope=live&wait=1')).json()).data
  // DEMO-202 is not ready for review. Both listed cards were read, and no other one.
  expect(queue.cards.map(card => card.card_key)).toEqual(['DEMO-201'])
  expect(queue.live_actions_enabled).toBe(true)
  expect([...asked].sort()).toEqual(test.cards)
}, 30_000)

it.each([{ ...test, name: 'replacement' }, { ...test, cards: ['DEMO-203'] }])('rechecks test grants after startup for %j', async identity => {
  const { root, select, approve, skip, call, cards } = await liveApi({ test, titles, whois: unasked })
  const selection = await select(null, 'DEMO-202') as { data: { selection_id: string } }
  await writeFile(join(root, 'config.json'), JSON.stringify({ ask: { ownerLogins: ['demo'] },
    tinsnips: { liveActions: true, live_action_cards: test.cards, test_identity: identity } }))
  expect(await approve(null, selection.data.selection_id)).toMatchObject({ data: { items: [{ result: 'skipped' }] } })
  expect(await skip(null, 'DEMO-201')).toMatchObject({ error: { code: 'FORBIDDEN' } })
  expect(await call(null, 'skip', { ...fixture.requests.skip_later, scope: 'live' })).toMatchObject({ error: { code: 'FORBIDDEN' } })
  expect(await call(null, 'restore-skip', { scope: 'live', card_key: 'DEMO-201', skip_id: 'later' })).toMatchObject({ error: { code: 'FORBIDDEN' } })
  expect(cards.writes).toEqual([])
})
