import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CardLeases } from './cardLeases'
import { parseWaitCondition, type JiraEventWait, type WaitState, type WorkWakeRoute } from './waitProtocol'
import { WorkWaits } from './workWaits'
import { ReconciliationSources } from './index'

const topic = 'tinstar.state.guardian.lab-0083'
const condition = { topic, field: 'online', equals: true, reason: 'Guardian connectivity for verification' }
const route = { mate: 'hilda', home: '/tmp/fm-hilda', task: 'verify-device', spawn: '1' }
const defaultAttempt = { epoch: 'bridge-fixture', sequence: 1, started: 0 }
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

async function fixture(initial = [jira('17')], resolveRoute?: (wait: JiraEventWait) => Promise<WorkWakeRoute | null | false>) {
  const dir = mkdtempSync(join(tmpdir(), 'tinstar-work-waits-'))
  dirs.push(dir)
  const journal = new CardLeases(dir)
  const current = {
    now: firstTime,
    cards: new Map(initial.map(card => [card.cardId, card])),
    route: route as WorkWakeRoute | null,
    routeUnavailable: false,
    ack: false,
    acknowledged: new Set<number>(),
  }
  let sequence = 0
  const messages = new Map<string, number>()
  const warn = vi.fn()
  const transport = {
    list: async () => [...current.cards.keys()],
    read: async (card: string) => current.cards.get(card) ?? null,
    route: resolveRoute ?? (async () => {
      if (current.routeUnavailable) throw new Error('fleet snapshot is stale')
      return current.route
    }),
    publish: vi.fn(async (_route: WorkWakeRoute, event: { event_id: string; route_key: string; body: string }) => {
      const messageId = `${event.event_id}:${event.route_key}`
      const published = messages.get(messageId) ?? ++sequence
      messages.set(messageId, published)
      return { sequence: published, streamCreated: 'stream1', consumerCreated: 'consumer1' }
    }),
    receipt: vi.fn(async (_route: WorkWakeRoute, receipt: { sequence: number }) =>
      current.ack || current.acknowledged.has(receipt.sequence) ? 'acknowledged' as const : 'pending' as const),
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
  it.each([true, false])('routes to the unique current owner with worker present = %s', async worker => {
    const dir = mkdtempSync(join(tmpdir(), 'tinstar-work-wait-owner-'))
    dirs.push(dir)
    const home = join(dir, 'hilda')
    const otherHome = join(dir, 'hulk')
    const file = join(dir, 'hilda.json')
    const otherFile = join(dir, 'hulk.json')
    const card = jira('17')
    writeFileSync(file, JSON.stringify({
      schema: 'fm-fleet-snapshot.v1', fm_home: home, generated: new Date().toISOString(),
      main_inventory: { valid: true },
      tasks: worker ? [{ id: 'linked', spawn_gen: '1' }] : [],
      backlog: { present: true, records: [{ id: 'linked', state: 'in_flight', body_lines: [`card: ${card.key}`] }] },
    }))
    writeFileSync(otherFile, JSON.stringify({
      schema: 'fm-fleet-snapshot.v1', fm_home: otherHome, generated: new Date().toISOString(),
      main_inventory: { valid: true }, tasks: [], backlog: { present: true, records: [] },
    }))
    const fleet = [{ home, label: ' Hilda ', snapshotFile: file }, { home: otherHome, label: 'hulk', snapshotFile: otherFile }]
    const workWaits = { server: 'nats://127.0.0.1:4222', routes: [{ home, mate: 'hilda' }, { home: otherHome, mate: 'hulk' }] }
    const sources = new ReconciliationSources({ fleet, workWaits, warnings: [] }, fetch, undefined, dir)
    const owned = { ...card, owner: 'Firstmate Hilda' }
    await expect(sources.workWakeRoute(owned)).resolves.toEqual({ home, mate: 'hilda', task: 'linked', spawn: worker ? '1' : null })
    await expect(sources.workWakeRoute({ ...card, owner: 'Hulk' })).resolves.toBeNull()
    await expect(sources.workWakeRoute({ ...card, owner: 'unmapped' })).resolves.toBeNull()
    const ambiguousFleet = [fleet[0]!, { ...fleet[1]!, label: 'Hilda' }]
    const ambiguous = new ReconciliationSources({ fleet: ambiguousFleet, workWaits, warnings: [] }, fetch, undefined, dir)
    await expect(ambiguous.workWakeRoute(owned)).resolves.toBeNull()

    const ownerRouting = { owners: { Hulk: 'hilda' }, enabledHomes: new Set(['hilda']) }
    const mappedWait = { ...card, owner: 'Hulk' }
    const unroutedLabel = new ReconciliationSources({
      fleet, workWaits: { ...workWaits, routes: [workWaits.routes[0]!], ownerRouting }, warnings: [],
    }, fetch, undefined, dir)
    await expect(unroutedLabel.workWakeRoute(mappedWait)).resolves.toEqual({
      home, mate: 'hilda', task: 'linked', spawn: worker ? '1' : null,
    })
    const conflictingLabel = new ReconciliationSources({
      fleet, workWaits: { ...workWaits, ownerRouting }, warnings: [],
    }, fetch, undefined, dir)
    await expect(conflictingLabel.workWakeRoute(mappedWait)).resolves.toBeNull()
  })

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

  it('matches a private branch revision against only the requested commit and wakes with card data', async () => {
    const topic = `tinstar.coordinator.workflow.${'a'.repeat(64)}.${'b'.repeat(64)}.${'c'.repeat(64)}`
    const sha = 'AbCd'.repeat(10)
    const revision = createHash('sha256').update(sha.toLowerCase()).digest('hex')
    const dependency = parseWaitCondition('Event', topic, `tinstar-wait-v1 {"field":"revision","equals":"${sha}"}\nexample/application .github/workflows/deploy.yml`)!
    const card = { ...jira('17'), condition: dependency }
    const { waits, transport, current } = await fixture([card,
      { ...jira('18'), condition: { ...dependency, equals: 'f'.repeat(40) } },
      { ...jira('19'), condition: { ...dependency, equals: revision } },
    ])
    await waits.observe(topic, { ...source(current.now, 1, { revision }), topic, source_id: 'github:workflow:example/application' })
    await waits.reconcile()
    expect(transport.publish).toHaveBeenCalledTimes(1)
    const body = transport.publish.mock.calls[0]![1].body
    expect(JSON.parse(body.split('\n')[1]!)).toMatchObject({
      card: card.cardId, condition: { topic, field: 'revision', equals: sha }, source: 'github:workflow-deployment',
    })
    expect(body).not.toContain('example/application')
    expect(body).not.toContain('.github/workflows/deploy.yml')
    expect(body).not.toContain(sha.toLowerCase())
    expect(body).not.toContain(revision)
  })

  it('fans out exact workflow waits by current Owner without requiring an in-flight task', async () => {
    const root = mkdtempSync(join(tmpdir(), 'tinstar-workflow-owner-'))
    dirs.push(root)
    const routes = [{ mate: 'alpha', home: join(root, 'alpha') }, { mate: 'beta', home: join(root, 'beta') }]
    const workWaits = { server: 'nats://127.0.0.1:4222', routes,
      ownerRouting: { owners: { 'Group A': 'alpha', 'Group B': 'beta', 'Individual': null }, enabledHomes: new Set(['alpha', 'beta']) } }
    const sources = new ReconciliationSources({ fleet: [], workWaits, warnings: [] }, fetch, undefined, root)
    const workflowTopic = `tinstar.coordinator.workflow.${'a'.repeat(64)}.42.2`
    const dependency = { topic: workflowTopic, field: 'conclusion', equals: 'success', reason: '' }
    const first = { ...jira('17'), owner: 'Group A', condition: dependency }
    const second = { ...jira('18'), owner: 'Group B', condition: dependency }
    const failed = { ...jira('19'), owner: 'Group B', condition: { ...dependency, equals: 'failure' } }
    const excluded = { ...jira('20'), owner: 'Individual', condition: dependency }
    const cleared = { ...jira('21'), owner: null, condition: dependency }
    const { waits, transport, current } = await fixture([first, second, failed, excluded, cleared], card => sources.workWakeRoute(card))
    const withoutOwnerRouting = new ReconciliationSources({ fleet: [], workWaits: { server: 'nats://127.0.0.1:4222', routes }, warnings: [] }, fetch, undefined, root)
    await expect(withoutOwnerRouting.workWakeRoute({ ...first, condition })).resolves.toBeNull()
    await expect(sources.workWakeRoute({ ...first, condition })).resolves.toEqual({ mate: 'alpha', home: join(root, 'alpha'), task: null, spawn: null })
    await expect(sources.workWakeRoute({ ...first, owner: 'Unmapped' })).rejects.toThrow('Owner has no configured route')
    await expect(sources.workWakeRoute(excluded)).resolves.toBe(false)
    for (const stateTopic of ['tinstar.state.release.example.prod', 'tinstar.state.deployment.example.prod.app']) {
      await expect(sources.workWakeRoute({ ...first, condition: { ...dependency, topic: stateTopic } })).resolves.toEqual({
        mate: 'alpha', home: join(root, 'alpha'), task: null, spawn: null,
      })
    }
    const completion = { ...source(current.now, 1, { status: 'completed', conclusion: 'success' }), topic: workflowTopic }
    await waits.observe(workflowTopic, completion)
    await waits.reconcile()
    expect(transport.publish.mock.calls.map(([route, frame]) => [route.mate, route.task, JSON.parse(frame.body.split('\n')[1]!).card]))
      .toEqual([['alpha', null, first.cardId], ['beta', null, second.cardId]])
    const [, firstWake] = transport.publish.mock.calls[0]!
    const [, secondWake] = transport.publish.mock.calls[1]!
    await expect(waits.verify(firstWake.event_id, 'alpha', firstWake.route_key, false, defaultAttempt)).resolves.toEqual({ status: 'verified' })
    current.cards.set(first.cardId, { ...first, owner: 'Group B', generation: '9' })
    await expect(waits.verify(firstWake.event_id, 'alpha', firstWake.route_key, true, defaultAttempt)).resolves.toEqual({ status: 'obsolete' })
    await waits.verify(secondWake.event_id, 'beta', secondWake.route_key, false, defaultAttempt)
    const reserved = await waits.verify(secondWake.event_id, 'beta', secondWake.route_key, true, defaultAttempt)
    expect(reserved.status).toBe('current')
    expect(JSON.parse(reserved.body!.split('\n')[1]!)).toMatchObject({ card: second.cardId, task: null, evidence_event: completion.event_id })
    current.acknowledged.add(2)
    await waits.reconcile()
    await waits.reconcile()
    expect(transport.publish.mock.calls.map(([route]) => route.mate)).toEqual(['alpha', 'beta', 'beta'])
  })

  it('routes unlinked ordinary state waits by Owner while keeping task-linked waits on their worker', async () => {
    const root = mkdtempSync(join(tmpdir(), 'tinstar-state-owner-'))
    dirs.push(root)
    const alphaHome = join(root, 'alpha')
    const betaHome = join(root, 'beta')
    const alphaSnapshot = join(root, 'alpha.json')
    const stateTopic = 'tinstar.state.lab.example-bench'
    const benchCondition = { topic: stateTopic, field: 'ready', equals: true, reason: 'Check bench readiness' }
    const unlinkedCard = { ...jira('31'), owner: 'Group A', condition: benchCondition }
    const linkedCard = { ...jira('32'), owner: 'Group A', condition: benchCondition }
    const optOutCard = { ...jira('33'), owner: 'Individual', condition: benchCondition }
    const writeAlphaSnapshot = (generatedAt = Date.now()) => writeFileSync(alphaSnapshot, JSON.stringify({
      schema: 'fm-fleet-snapshot.v1', fm_home: alphaHome, generated: new Date(generatedAt).toISOString(),
      main_inventory: { valid: true },
      tasks: [{ id: 'linked-task', spawn_gen: 's1.1' }],
      backlog: { present: true, records: [{ id: 'linked-task', state: 'in_flight', body_lines: [`card: ${linkedCard.key}`] }] },
    }))

    const routes = [{ mate: 'alpha', home: alphaHome }, { mate: 'beta', home: betaHome }]
    const workWaits = {
      server: 'nats://127.0.0.1:4222', routes,
      ownerRouting: { owners: { 'Group A': 'alpha', 'Group B': 'beta', 'Individual': null }, enabledHomes: new Set<string>() },
    }
    const sources = new ReconciliationSources({
      fleet: [{ home: alphaHome, label: 'alpha', snapshotFile: alphaSnapshot }], workWaits, warnings: [],
    }, fetch, undefined, root)

    const { waits, transport, current, statuses } = await fixture(
      [unlinkedCard, linkedCard, optOutCard],
      card => sources.workWakeRoute(card),
    )
    writeAlphaSnapshot()
    const benchState = (at: number, revision: number, state: WaitState['state'] = { ready: true }): WaitState => ({
      schema: 'tinstar.state.v1', kind: 'state', event_id: `bench:${at}:${revision}`, source_id: 'lab:bench',
      topic: stateTopic, revision, observed_at: new Date(at).toISOString(),
      fresh_until: new Date(at + 60_000).toISOString(), state,
    })

    // Unmatched values and stale observations never deliver.
    await waits.observe(stateTopic, benchState(current.now, 1, { ready: false }))
    await waits.reconcile()
    expect(transport.publish).not.toHaveBeenCalled()

    current.now += 1_000
    await waits.observe(stateTopic, benchState(current.now, 2, { ready: 'true' }))
    await waits.reconcile()
    expect(transport.publish).not.toHaveBeenCalled()

    current.now += 1_000
    await waits.observe(stateTopic, benchState(current.now, 3, { ready: true }))
    current.now += 60_000
    await waits.reconcile()
    expect(transport.publish).not.toHaveBeenCalled()

    // Owner change before a matching state delivers only to the current Owner.
    current.cards.set(unlinkedCard.cardId, { ...unlinkedCard, owner: 'Group B', generation: '9' })
    await waits.observe(stateTopic, benchState(current.now, 4, { ready: true }))
    await waits.reconcile()
    expect(transport.publish.mock.calls.map(([bound, frame]) => [bound.mate, bound.task, bound.spawn, JSON.parse(frame.body.split('\n')[1]!).card]))
      .toEqual([
        ['beta', null, null, unlinkedCard.cardId],
        ['alpha', 'linked-task', 's1.1', linkedCard.cardId],
      ])
    expect(statuses()).toEqual([
      { status: 'queued', generation: '9' },
      { status: 'queued', generation: '8' },
      { status: 'waiting', generation: '8' },
    ])

    // Duplicate observations (identical event_id or repeated fresh match) deliver once.
    const duplicate = benchState(current.now, 4, { ready: true })
    expect(await waits.observe(stateTopic, duplicate)).toBe(false)
    current.now += 1_000
    await waits.observe(stateTopic, benchState(current.now, 5, { ready: true }))
    await waits.reconcile()
    expect(transport.publish).toHaveBeenCalledTimes(2)

    const [, unlinkedWake] = transport.publish.mock.calls[0]!
    const [, linkedWake] = transport.publish.mock.calls[1]!
    await expect(waits.verify(unlinkedWake.event_id, 'beta', unlinkedWake.route_key, false, defaultAttempt)).resolves.toEqual({ status: 'verified' })
    const unlinkedReserved = await waits.verify(unlinkedWake.event_id, 'beta', unlinkedWake.route_key, true, defaultAttempt)
    expect(unlinkedReserved.status).toBe('current')
    expect(JSON.parse(unlinkedReserved.body!.split('\n')[1]!)).toMatchObject({ card: unlinkedCard.cardId, task: null, spawn: null })

    await expect(waits.verify(linkedWake.event_id, 'alpha', linkedWake.route_key, false, defaultAttempt)).resolves.toEqual({ status: 'verified' })
    const linkedReserved = await waits.verify(linkedWake.event_id, 'alpha', linkedWake.route_key, true, defaultAttempt)
    expect(linkedReserved.status).toBe('current')
    expect(JSON.parse(linkedReserved.body!.split('\n')[1]!)).toMatchObject({ card: linkedCard.cardId, task: 'linked-task', spawn: 's1.1' })

    current.ack = true
    await waits.reconcile()
    expect(statuses()).toEqual([
      { status: 'retired', generation: '9' },
      { status: 'retired', generation: '8' },
      { status: 'waiting', generation: '8' },
    ])

    // Owner changed after queue and before reservation invalidates the old Owner's wake and routes to the new Owner.
    current.ack = false
    const reassignCard = { ...jira('34'), owner: 'Group A', generation: '10', condition: benchCondition }
    current.cards.set(reassignCard.cardId, reassignCard)
    await waits.reconcile()
    const [firstRoute, firstQueued] = transport.publish.mock.calls[2]!
    expect(firstRoute.mate).toBe('alpha')
    current.cards.set(reassignCard.cardId, { ...reassignCard, owner: 'Group B', generation: '11' })
    await expect(waits.verify(firstQueued.event_id, 'alpha', firstQueued.route_key, false, defaultAttempt)).resolves.toEqual({ status: 'obsolete' })
    await waits.reconcile()
    const [reassignedRoute] = transport.publish.mock.calls[3]!
    expect(reassignedRoute.mate).toBe('beta')

    // Owner mapped to null delivers nothing even if it changes from a previously queued Owner.
    current.cards.set(reassignCard.cardId, { ...reassignCard, owner: 'Individual', generation: '12' })
    await waits.reconcile()
    expect(transport.publish).toHaveBeenCalledTimes(4)
    await expect(sources.workWakeRoute(optOutCard)).resolves.toBe(false)

    // Stale fleet evidence on a configured home holds routing instead of dropping task linkage.
    writeAlphaSnapshot(Date.now() - 400_000)
    const staleSources = new ReconciliationSources({
      fleet: [{ home: alphaHome, label: 'alpha', snapshotFile: alphaSnapshot }], workWaits, warnings: [],
    }, fetch, undefined, root)
    await expect(staleSources.workWakeRoute({ ...jira('35'), owner: 'Group A', condition: benchCondition }))
      .rejects.toThrow('no fresh routing evidence')
  })

  it('fans out already-satisfied waits and keeps one handoff per generation across restart', async () => {
    const { waits, current, transport, runtime, statuses } = await fixture([jira('17'), jira('18')])
    await waits.observe(topic, source(current.now, 1))
    await waits.reconcile()
    expect(transport.publish).toHaveBeenCalledTimes(2)
    const notices = transport.publish.mock.calls.map(([, event]) => event)
    expect(new Set(notices.map(event => event.event_id)).size).toBe(2)
    for (const event of notices) {
      await expect(waits.verify(event.event_id, route.mate, event.route_key, false, defaultAttempt)).resolves.toMatchObject({ status: 'verified' })
      await expect(waits.verify(event.event_id, route.mate, event.route_key, true, defaultAttempt)).resolves.toMatchObject({ status: 'current' })
    }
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
    await waits.observe(topic, { ...source(current.now, 2, { online: false }), revision: undefined })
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
    await expect(waits.verify(first.event_id, route.mate, first.route_key, false, defaultAttempt)).resolves.toMatchObject({ status: 'obsolete' })
    await waits.reconcile()
    expect(statuses()).toEqual([])

    current.cards.set(card.cardId, jira('17', '10'))
    await waits.reconcile()
    const second = transport.publish.mock.calls[1]![1]
    current.cards.set(card.cardId, jira('17', '11'))
    await expect(waits.verify(second.event_id, route.mate, second.route_key, false, defaultAttempt)).resolves.toMatchObject({ status: 'obsolete' })
    await waits.reconcile()
    expect(transport.publish).toHaveBeenCalledTimes(3)
  })

  it('moves a wake after a lost verification reply and rejects the old inbox attempt', async () => {
    const { waits, current, transport, runtime, statuses } = await fixture()
    await waits.observe(topic, source(current.now, 1))
    await waits.reconcile()
    const first = transport.publish.mock.calls[0]![1]
    await expect(waits.verify(first.event_id, route.mate, first.route_key, false, defaultAttempt)).resolves.toMatchObject({ status: 'verified' })
    const restarted = runtime()
    await restarted.initialize()
    current.route = nextRoute
    await restarted.reconcile()
    const replacement = transport.publish.mock.calls[1]![1]
    expect(replacement.event_id).toBe(first.event_id)
    await expect(restarted.verify(first.event_id, route.mate, first.route_key, true, defaultAttempt)).resolves.toMatchObject({ status: 'obsolete' })
    await expect(restarted.verify(replacement.event_id, nextRoute.mate, replacement.route_key, false, defaultAttempt)).resolves.toMatchObject({ status: 'verified' })
    await expect(restarted.verify(replacement.event_id, nextRoute.mate, replacement.route_key, true, defaultAttempt)).resolves.toMatchObject({ status: 'current' })
    current.route = route
    await restarted.reconcile()
    expect(transport.publish).toHaveBeenCalledTimes(2)
    current.acknowledged.add(2)
    await restarted.reconcile()
    expect(statuses()).toEqual([{ status: 'retired', generation: '8' }])
  })

  it('moves a wake after a lost reservation reply and fences the previous bridge attempt', async () => {
    const { waits, current, transport, runtime, statuses } = await fixture()
    await waits.observe(topic, source(current.now, 1))
    await waits.reconcile()
    const first = transport.publish.mock.calls[0]![1]
    await expect(waits.verify(first.event_id, route.mate, first.route_key, false, defaultAttempt)).resolves.toEqual({ status: 'verified' })
    await expect(waits.verify(first.event_id, route.mate, first.route_key, true, defaultAttempt)).resolves.toMatchObject({ status: 'current' })
    const restarted = runtime()
    await restarted.initialize()
    current.route = nextRoute
    await restarted.reconcile()
    expect(transport.publish).toHaveBeenCalledTimes(1)
    const retry = { ...defaultAttempt, sequence: 2 }
    await expect(restarted.verify(first.event_id, route.mate, first.route_key, false, retry)).resolves.toEqual({ status: 'retry' })
    await expect(restarted.verify(first.event_id, route.mate, first.route_key, true, defaultAttempt)).resolves.toEqual({ status: 'retry' })
    await restarted.reconcile()
    const replacement = transport.publish.mock.calls[1]![1]
    expect(replacement.event_id).toBe(first.event_id)
    await expect(restarted.verify(first.event_id, route.mate, first.route_key, false, retry)).resolves.toEqual({ status: 'obsolete' })
    await expect(restarted.verify(replacement.event_id, nextRoute.mate, replacement.route_key, false, defaultAttempt)).resolves.toEqual({ status: 'verified' })
    await expect(restarted.verify(replacement.event_id, nextRoute.mate, replacement.route_key, true, defaultAttempt)).resolves.toMatchObject({ status: 'current' })
    current.acknowledged.add(2)
    await restarted.reconcile()
    expect(statuses()).toEqual([{ status: 'retired', generation: '8' }])
  })

  it('retires a confirmed inbox attempt even when the fleet route is unavailable', async () => {
    const { waits, current, transport, statuses } = await fixture()
    await waits.observe(topic, source(current.now, 1))
    await waits.reconcile()
    const event = transport.publish.mock.calls[0]![1]
    await waits.verify(event.event_id, route.mate, event.route_key, false, defaultAttempt)
    await waits.verify(event.event_id, route.mate, event.route_key, true, defaultAttempt)
    current.acknowledged.add(1)
    current.routeUnavailable = true
    await waits.reconcile()
    expect(statuses()).toEqual([{ status: 'retired', generation: '8' }])
    expect(transport.publish).toHaveBeenCalledTimes(1)
  })

  it('returns the current evidence and worker generation when reserving a delayed wake', async () => {
    const { waits, current, transport } = await fixture()
    await waits.observe(topic, source(current.now, 1))
    await waits.reconcile()
    const first = transport.publish.mock.calls[0]![1]
    await waits.verify(first.event_id, route.mate, first.route_key, false, defaultAttempt)
    current.now += 1_000
    current.route = { ...route, spawn: 'replacement' }
    const latest = source(current.now, 2)
    await waits.observe(topic, latest)
    const decision = await waits.verify(first.event_id, route.mate, first.route_key, true, defaultAttempt)
    expect(decision.status).toBe('current')
    expect(JSON.parse(decision.body!.split('\n')[1]!)).toMatchObject({ spawn: 'replacement', evidence_event: latest.event_id })
  })

  it('publishes a fresh broker message when routing rolls back after an obsolete ack', async () => {
    const { waits, current, transport, statuses } = await fixture()
    await waits.observe(topic, source(current.now, 1))
    await waits.reconcile()
    const first = transport.publish.mock.calls[0]![1]
    current.route = nextRoute
    await waits.reconcile()
    await expect(waits.verify(first.event_id, route.mate, first.route_key, false, defaultAttempt)).resolves.toMatchObject({ status: 'obsolete' })
    current.acknowledged.add(1)

    current.route = route
    await waits.reconcile()
    const returned = transport.publish.mock.calls[2]![1]
    expect(returned.event_id).toBe(first.event_id)
    await waits.reconcile()
    expect(transport.receipt).toHaveBeenLastCalledWith(expect.objectContaining(route), expect.objectContaining({ sequence: 3 }))
    await expect(waits.verify(first.event_id, route.mate, first.route_key, false, defaultAttempt)).resolves.toMatchObject({ status: 'obsolete' })
    await expect(waits.verify(returned.event_id, route.mate, returned.route_key, false, defaultAttempt)).resolves.toMatchObject({ status: 'verified' })
    await expect(waits.verify(returned.event_id, route.mate, returned.route_key, true, defaultAttempt)).resolves.toMatchObject({ status: 'current' })
    current.acknowledged.add(3)
    await waits.reconcile()
    expect(statuses()).toEqual([{ status: 'retired', generation: '8' }])
  })

  it('holds ambiguous routing and republishes the same logical ID after a lost publish acknowledgment', async () => {
    const { waits, current, transport, runtime, warn } = await fixture()
    await waits.observe(topic, source(current.now, 1))
    current.route = null
    await waits.reconcile()
    expect(transport.publish).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('No current inbox route matches this card'))

    current.route = route
    transport.publish.mockRejectedValueOnce(new Error('lost publish acknowledgment'))
    await waits.reconcile()
    const first = transport.publish.mock.calls[0]![1]
    const restarted = runtime()
    await restarted.initialize()
    await restarted.reconcile()
    expect(transport.publish.mock.calls[1]![1]).toEqual(first)
    await expect(restarted.verify(first.event_id, route.mate, first.route_key, false, defaultAttempt)).resolves.toMatchObject({ status: 'verified' })
  })

  it('requires verified publishedRevision proof for exact-release waits and rejects tag-only, moved-tag, and unverifiable states', async () => {
    const releaseTopic = 'tinstar.state.release.cmsandbox.prod'
    const sha = 'a'.repeat(40)
    const movedSha = 'b'.repeat(40)
    const card: JiraEventWait = {
      ...jira('104'),
      condition: parseWaitCondition('Event', releaseTopic, `tinstar-wait-v1 {"field":"publishedRevision","equals":"${sha}"}\nProceed after exact release proof`)!,
    }
    const { waits, current, transport, statuses } = await fixture([card])
    const emit = (revision: number, state: WaitState['state']) => waits.observe(releaseTopic, {
      schema: 'tinstar.state.v1', kind: 'state', event_id: `state:rel:${revision}`, source_id: 'github:cmsandbox-release-state',
      topic: releaseTopic, observed_at: new Date(current.now).toISOString(),
      fresh_until: new Date(current.now + 120_000).toISOString(), state,
    })

    // Tag-only state does not satisfy exact-release wait.
    await emit(1, { tag: 'v1.27.0', revision: sha, status: 'tagged' })
    await waits.reconcile()
    expect(transport.publish).not.toHaveBeenCalled()

    // Forged/unverifiable payload with status='tagged' or mismatched revision never satisfies it.
    current.now += 1_000
    await emit(2, { tag: 'v1.27.0', revision: sha, status: 'tagged', publishedRevision: sha })
    await waits.reconcile()
    expect(transport.publish).not.toHaveBeenCalled()

    current.now += 1_000
    await emit(3, { tag: 'v1.27.0', revision: movedSha, status: 'published', publishedRevision: sha })
    await waits.reconcile()
    expect(transport.publish).not.toHaveBeenCalled()

    // Moved tag (unknown -> tagged at moved SHA) does not satisfy it.
    current.now += 1_000
    await emit(4, null)
    current.now += 1_000
    await emit(5, { tag: 'v1.27.0', revision: movedSha, status: 'tagged' })
    await waits.reconcile()
    expect(transport.publish).not.toHaveBeenCalled()

    // Authoritative verified publication satisfies it cleanly.
    current.now += 1_000
    await emit(6, { tag: 'v1.27.0', revision: sha, status: 'published', publishedRevision: sha })
    await waits.reconcile()
    expect(transport.publish).toHaveBeenCalledTimes(1)
    expect(statuses()).toEqual([{ status: 'queued', generation: '8' }])
    const wake = transport.publish.mock.calls[0]![1]
    await expect(waits.verify(wake.event_id, route.mate, wake.route_key, false, defaultAttempt)).resolves.toMatchObject({ status: 'verified' })
  })
})
