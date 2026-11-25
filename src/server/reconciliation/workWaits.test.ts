import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CardLeases } from './cardLeases'
import { parseWaitCondition, type JiraEventWait, type WaitState, type WorkWakeRoute } from './waitProtocol'
import { WorkWaits } from './workWaits'

const topic = 'tinstar.state.guardian.lab-0083'
const condition = { topic, field: 'online', equals: true, reason: 'Guardian connectivity for verification' }
const route = { mate: 'hilda', home: '/tmp/fm-hilda', task: 'verify-device', spawn: '1' }
const nextRoute = { mate: 'other', home: '/tmp/fm-other', task: 'verify-device', spawn: '2' }
const dirs: string[] = []
const firstTime = Date.parse('2026-11-25T00:40:00Z')

function jira(issueId: string, generation = '8'): JiraEventWait {
  return { issueId, cardId: `jira:example.atlassian.net:10639:${issueId}`,
    key: `TSW-${issueId}`, generation, owner: 'Firstmate', condition }
}

function source(at: number, revision: number, state: WaitState['state'] = { online: true }): WaitState {
  return { schema: 'tinstar.state.v1', kind: 'state', event_id: `state:${at}:${revision}`, source_id: 'guardian:lab',
    topic, revision, observed_at: new Date(at).toISOString(), fresh_until: new Date(at + 60_000).toISOString(), state }
}

async function fixture(initial = [jira('17')]) {
  const dir = mkdtempSync(join(tmpdir(), 'tinstar-work-waits-'))
  dirs.push(dir)
  const journal = new CardLeases(dir)
  const current = {
    now: firstTime,
    cards: new Map(initial.map(card => [card.cardId, card])),
    route: route as WorkWakeRoute | null,
    ack: false,
  }
  let sequence = 0
  const warn = vi.fn()
  const transport = {
    list: async () => [...current.cards.keys()],
    read: async (card: string) => current.cards.get(card) ?? null,
    route: async () => current.route,
    publish: vi.fn(async (_route: WorkWakeRoute, _event: { event_id: string; route_key: string }) =>
      ({ sequence: ++sequence, streamCreated: 'stream1', consumerCreated: 'consumer1' })),
    receipt: vi.fn(async () => current.ack ? 'acknowledged' as const : 'pending' as const),
    warn,
  }
  const runtime = () => new WorkWaits(journal, transport, () => current.now)
  const waits = runtime()
  await waits.initialize()
  const statuses = () => journal.readStorage(db => db.prepare('SELECT status, generation FROM work_wait_index ORDER BY card').all())
  return { current, waits, runtime, statuses, transport, warn }
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('Jira work wait subscriptions', () => {
  it('accepts one typed equality in an Event blocker and leaves human-only waits to their owners', () => {
    expect(parseWaitCondition('Actor', 'will', 'Ask Will')).toBeNull()
    expect(parseWaitCondition('Event', topic, 'Guardian online')).toBeNull()
    expect(parseWaitCondition('Event', topic, 'tinstar-wait-v1 {"field":"online","equals":true}\nGuardian connectivity for verification'))
      .toEqual(condition)
    expect(() => parseWaitCondition('Event', 'tinstar.state.guardian.*', 'tinstar-wait-v1 {"field":"online","equals":true}'))
      .toThrow('one exact')
    expect(() => parseWaitCondition('Event', topic, 'tinstar-wait-v1 {"field":"online","equals":true,"or":true}'))
      .toThrow('single field')
  })

  it('fans out already-satisfied waits and keeps one handoff per generation across restart', async () => {
    const { waits, current, transport, runtime, statuses } = await fixture([jira('17'), jira('18')])
    await waits.observe(topic, source(current.now, 1))
    await waits.reconcile()
    expect(transport.publish).toHaveBeenCalledTimes(2)
    const notices = transport.publish.mock.calls.map(([, event]) => event)
    expect(new Set(notices.map(event => event.event_id)).size).toBe(2)
    for (const event of notices) await expect(waits.verify(event.event_id, route.mate, event.route_key)).resolves.toBe('current')
    current.ack = true
    const restarted = runtime()
    await restarted.initialize()
    await restarted.reconcile()
    expect(statuses()).toEqual([{ status: 'retired', generation: '8' }, { status: 'retired', generation: '8' }])
    expect(transport.publish).toHaveBeenCalledTimes(2)

    current.ack = false
    const second = jira('17', '12')
    current.cards.set(second.cardId, second)
    await restarted.reconcile()
    expect(statuses()).toEqual([{ status: 'queued', generation: '12' }, { status: 'retired', generation: '8' }])
    expect(transport.publish).toHaveBeenCalledTimes(3)
    expect(transport.publish.mock.calls[2]?.[1].event_id).not.toBe(notices[0]?.event_id)
  })

  it('ignores older observations and requires a fresh known state of the requested type', async () => {
    const { waits, current, transport } = await fixture()
    await waits.observe(topic, source(current.now, 1))
    current.now += 1_000
    await waits.observe(topic, source(current.now, 2, null))
    current.now += 1_000
    expect(await waits.observe(topic, source(current.now, 1))).toBe(false)
    await waits.reconcile()
    expect(transport.publish).not.toHaveBeenCalled()
    await waits.observe(topic, source(current.now, 3, { online: 'true' }))
    await waits.reconcile()
    expect(transport.publish).not.toHaveBeenCalled()
    current.now += 1_000
    await waits.observe(topic, source(current.now, 4))
    current.now += 60_000
    await waits.reconcile()
    expect(transport.publish).not.toHaveBeenCalled()
    await waits.observe(topic, source(current.now, 5))
    await waits.reconcile()
    expect(transport.publish).toHaveBeenCalledTimes(1)
  })

  it('rejects an obsolete delivery after cancellation or a new wait generation', async () => {
    const card = jira('17')
    const { waits, current, transport, statuses } = await fixture([card])
    await waits.observe(topic, source(current.now, 1))
    await waits.reconcile()
    const first = transport.publish.mock.calls[0]![1]
    current.cards.clear()
    await expect(waits.verify(first.event_id, route.mate, first.route_key)).resolves.toBe('obsolete')
    await waits.reconcile()
    expect(statuses()).toEqual([])

    current.cards.set(card.cardId, jira('17', '10'))
    await waits.reconcile()
    const second = transport.publish.mock.calls[1]![1]
    current.cards.set(card.cardId, jira('17', '11'))
    await expect(waits.verify(second.event_id, route.mate, second.route_key)).resolves.toBe('obsolete')
    await waits.reconcile()
    expect(transport.publish).toHaveBeenCalledTimes(3)
  })

  it('moves a wake before approval and rejects the old route without a second logical ID', async () => {
    const { waits, current, transport } = await fixture()
    await waits.observe(topic, source(current.now, 1))
    await waits.reconcile()
    const first = transport.publish.mock.calls[0]![1]
    current.route = nextRoute
    await waits.reconcile()
    const replacement = transport.publish.mock.calls[1]![1]
    expect(replacement.event_id).toBe(first.event_id)
    expect(replacement.route_key).not.toBe(first.route_key)
    await expect(waits.verify(first.event_id, route.mate, first.route_key)).resolves.toBe('obsolete')
    await expect(waits.verify(replacement.event_id, nextRoute.mate, replacement.route_key)).resolves.toBe('current')
  })

  it('holds ambiguous routing and republishes the same logical ID after a lost publish acknowledgment', async () => {
    const { waits, current, transport, runtime, warn } = await fixture()
    await waits.observe(topic, source(current.now, 1))
    current.route = null
    await waits.reconcile()
    expect(transport.publish).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('No unique fresh First Mate'))

    current.route = route
    transport.publish.mockRejectedValueOnce(new Error('lost publish acknowledgment'))
    await waits.reconcile()
    const first = transport.publish.mock.calls[0]![1]
    const restarted = runtime()
    await restarted.initialize()
    await restarted.reconcile()
    expect(transport.publish.mock.calls[1]![1]).toEqual(first)
    await expect(restarted.verify(first.event_id, route.mate, first.route_key)).resolves.toBe('current')
  })
})
