import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { EventerCondition, EventerFact, EventerLifetime, EventerStateObservation } from '../../../shared/eventer'
import { EventerDeliveryDispatcher } from '../delivery'
import { EventerStore } from '../store'
import type { ResolvedTargetBinding } from '../types'

const dirs: string[] = []
const servers: Server[] = []
const proof: string[] = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map(s => new Promise<void>(resolve => {
    s.closeAllConnections()
    s.close(() => resolve())
  })))
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

afterAll(() => {
  const path = process.env.EVENTER_PROOF_FILE
  if (path) writeFileSync(path, `${proof.join('\n')}\n`)
})

const T0 = Date.parse('2026-10-15T14:00:00Z')
const iso = (ms: number) => new Date(ms).toISOString()
const caller = { id: 'mate-alpha', kind: 'mate' as const, verification: 'proven' as const }

type Arrival = { key: string; action_id: string; match_event_id: string | null }
type DeliveryRow = { listener: string; match: string | null; dest: string }
type CaseResult = { matched: string[]; deliveries: DeliveryRow[] }

function fact(id: string, family: EventerFact['family'], event_type: string, at: number, fields: EventerFact['fields'] = {}): EventerFact {
  return {
    kind: 'fact', event_id: id, source_id: `${family}:example`, environment: 'prod', family, event_type,
    subject: { type: 'item', id }, observed_at: iso(at), occurred_at: iso(at), timing_honesty: 'source_occurred',
    summary: event_type, evidence_pointer: null, fields,
  }
}

function state(id: string, topic: string, at: number, body: Record<string, boolean | string>, family: EventerStateObservation['family'] = 'resource'): EventerStateObservation {
  return {
    kind: 'state', event_id: id, source_id: `${family}:example`, environment: family === 'guardian' ? 'lab' : 'staging',
    family, topic, subject: { type: 'device', id: topic }, observed_at: iso(at), fresh_until: iso(at + 60_000),
    revision: 1, freshness: 'fresh', state: body, summary: topic, evidence_pointer: null,
  }
}

function endpointTarget(name: string, url: string): ResolvedTargetBinding {
  return { recipient: { target_id: `target:endpoint:${name}`, kind: 'endpoint', endpoint_id: name, url, display_name: name } }
}

async function startReceiver(opts: { port?: number; failFirst?: number; arrived: Arrival[] }): Promise<{ url: string; port: number; server: Server }> {
  let remainingFails = opts.failFirst ?? 0
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(Buffer.from(c))
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { action_id: string; match_event_id: string | null }
    if (remainingFails > 0) {
      remainingFails -= 1
      res.writeHead(503).end()
      return
    }
    opts.arrived.push({
      key: String(req.headers['idempotency-key'] ?? ''),
      action_id: body.action_id,
      match_event_id: body.match_event_id,
    })
    res.writeHead(200, { 'x-receipt-id': `rcpt-${opts.arrived.length}` }).end()
  })
  server.listen(opts.port ?? 0, '127.0.0.1')
  servers.push(server)
  await once(server, 'listening')
  const port = (server.address() as { port: number }).port
  return { url: `http://127.0.0.1:${port}/hook`, port, server }
}

function openHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'eventer-shared-'))
  dirs.push(dir)
  const dbPath = join(dir, 'eventer.sqlite')
  let now = T0
  let store = new EventerStore({ dbPath, now: () => now })
  const targets = new Map<string, ResolvedTargetBinding>()
  const dispatcher = () => new EventerDeliveryDispatcher(store, {
    maxAttempts: 5, initialBackoffMs: 1000, timeoutMs: 2000, now: () => now,
    targetResolver: id => targets.get(id),
  })
  return {
    get now() { return now },
    set now(value: number) { now = value },
    get store() { return store },
    dbPath,
    targets,
    dispatcher,
    restart() {
      store.close()
      store = new EventerStore({ dbPath, now: () => now })
    },
    close() { store.close() },
  }
}

function register(
  h: ReturnType<typeof openHarness>,
  operation_id: string,
  condition: EventerCondition,
  lifetime: EventerLifetime,
  target: ResolvedTargetBinding,
) {
  h.targets.set(target.recipient.target_id, target)
  return h.store.registerWatch({
    operation_id, label: operation_id, condition, lifetime,
    action: { kind: target.recipient.kind === 'endpoint' ? 'webhook' : 'wake_me', target_id: target.recipient.target_id, message: operation_id },
    caller, target,
  }, h.now).listener
}

function snapshotResult(h: ReturnType<typeof openHarness>): CaseResult {
  const listeners = h.store.listListeners({ limit: 100 })
  const byId = new Map(listeners.map(l => [l.listener_id, l.operation_id]))
  const deliveries = h.store.getSnapshot(h.now).deliveries
    .filter(d => d.cause === 'match')
    .map(d => ({ listener: byId.get(d.listener_id) ?? d.listener_id, match: d.match_event_id, dest: d.recipient.target_id }))
    .sort((a, b) => a.listener.localeCompare(b.listener) || String(a.match).localeCompare(String(b.match)))
  const matched = [...new Set(deliveries.map(d => d.listener))].sort()
  return { matched, deliveries }
}

function recordProof(name: string, input: unknown, expected: unknown, actual: unknown) {
  proof.push(`CASE ${name}`, `input: ${JSON.stringify(input)}`, `expected: ${JSON.stringify(expected)}`, `actual: ${JSON.stringify(actual)}`, '')
}

describe('Eventer shared cases, lifetimes, and receiver recovery', () => {
  it('runs the five shared example cases from a table of input, matched listeners, and deliveries', async () => {
    const healthyA = await startReceiver({ arrived: [] })
    const healthyB = await startReceiver({ arrived: [] })
    const flakyArrived: Arrival[] = []
    const flaky = await startReceiver({ arrived: flakyArrived, failFirst: 1 })
    const destA = endpointTarget('dest-a', healthyA.url)
    const destB = endpointTarget('dest-b', healthyB.url)
    const destFlaky = endpointTarget('dest-flaky', flaky.url)

    const cases: Array<{
      name: string
      listeners: Array<{ id: string; condition: EventerCondition; dest: ResolvedTargetBinding }>
      seed?: EventerStateObservation[]
      events: Array<EventerFact | EventerStateObservation>
      expected: CaseResult
      retry?: boolean
    }> = [
      {
        name: 'pr-update-wakes-nobody-merge-wakes-listener',
        listeners: [{
          id: 'wait-pr', dest: destA,
          condition: { type: 'next_occurrence', family: 'github', event_type: 'pr.merged', filters: [
            { field: 'repo', op: 'eq', value: 'example/repo' }, { field: 'pr_number', op: 'eq', value: 1 }, { field: 'base_branch', op: 'eq', value: 'main' },
          ] },
        }],
        events: [
          fact('evt-pr-update', 'github', 'pr.updated', T0 + 1000, { repo: 'example/repo', pr_number: 1, base_branch: 'main' }),
          fact('evt-pr-merge', 'github', 'pr.merged', T0 + 2000, { repo: 'example/repo', pr_number: 1, base_branch: 'main' }),
        ],
        expected: { matched: ['wait-pr'], deliveries: [{ listener: 'wait-pr', match: 'evt-pr-merge', dest: destA.recipient.target_id }] },
      },
      {
        name: 'device-online-does-not-wake-unrelated-wait',
        listeners: [{
          id: 'wait-bench', dest: destA,
          condition: { type: 'current_state', topic: 'tinstar.state.lab.bench', filters: [{ field: 'calibrated', op: 'eq', value: true }] },
        }],
        events: [state('st-device-1', 'tinstar.state.guardian.device-1', T0 + 1000, { online: true }, 'guardian')],
        expected: { matched: [], deliveries: [] },
      },
      {
        name: 'clean-event-fulfils-simple-wait-leaves-composite-open',
        listeners: [
          { id: 'wait-simple', dest: destA, condition: { type: 'next_occurrence', family: 'ci', event_type: 'batch.nightly.completed', filters: [{ field: 'passed', op: 'eq', value: true }] } },
          { id: 'wait-composite', dest: destB, condition: { type: 'all_of', parts: [
            { kind: 'event_in_window', part_id: 'batch', window_ms: 60_000, family: 'ci', event_type: 'batch.nightly.completed', filters: [{ field: 'passed', op: 'eq', value: true }] },
            { kind: 'current_truth', part_id: 'staging', topic: 'tinstar.state.deploy.staging', filters: [{ field: 'approved', op: 'eq', value: true }] },
          ] } },
        ],
        seed: [state('st-staging', 'tinstar.state.deploy.staging', T0, { approved: false })],
        events: [fact('evt-batch-clean', 'ci', 'batch.nightly.completed', T0 + 1000, { passed: true })],
        expected: { matched: ['wait-simple'], deliveries: [{ listener: 'wait-simple', match: 'evt-batch-clean', dest: destA.recipient.target_id }] },
      },
      {
        name: 'one-answer-fulfils-two-waits',
        listeners: [
          { id: 'wait-card-a', dest: destA, condition: { type: 'next_occurrence', family: 'team', event_type: 'team.release_note.posted', filters: [{ field: 'covers_group', op: 'in', value: ['group-a', 'group-all'] }] } },
          { id: 'wait-card-b', dest: destB, condition: { type: 'next_occurrence', family: 'team', event_type: 'team.release_note.posted', filters: [{ field: 'covers_group', op: 'in', value: ['group-b', 'group-all'] }] } },
        ],
        events: [fact('evt-release-all', 'team', 'team.release_note.posted', T0 + 1000, { covers_group: 'group-all' })],
        expected: {
          matched: ['wait-card-a', 'wait-card-b'],
          deliveries: [
            { listener: 'wait-card-a', match: 'evt-release-all', dest: destA.recipient.target_id },
            { listener: 'wait-card-b', match: 'evt-release-all', dest: destB.recipient.target_id },
          ],
        },
      },
      {
        name: 'failed-destination-retries-same-action-other-delivers',
        listeners: [
          { id: 'wait-ok', dest: destA, condition: { type: 'next_occurrence', family: 'team', event_type: 'team.bulletin.published', filters: [{ field: 'channel', op: 'eq', value: 'release-updates' }] } },
          { id: 'wait-flaky', dest: destFlaky, condition: { type: 'next_occurrence', family: 'team', event_type: 'team.bulletin.published', filters: [{ field: 'channel', op: 'eq', value: 'release-updates' }] } },
        ],
        events: [fact('evt-bulletin', 'team', 'team.bulletin.published', T0 + 1000, { channel: 'release-updates' })],
        expected: {
          matched: ['wait-flaky', 'wait-ok'],
          deliveries: [
            { listener: 'wait-flaky', match: 'evt-bulletin', dest: destFlaky.recipient.target_id },
            { listener: 'wait-ok', match: 'evt-bulletin', dest: destA.recipient.target_id },
          ],
        },
        retry: true,
      },
    ]

    for (const row of cases) {
      const h = openHarness()
      for (const seeded of row.seed ?? []) h.store.ingestState(seeded, h.now)
      for (const listener of row.listeners) register(h, listener.id, listener.condition, { kind: 'once' }, listener.dest)
      for (const event of row.events) {
        h.now = Date.parse(event.kind === 'fact' ? event.observed_at : event.observed_at)
        if (event.kind === 'fact') h.store.ingestFact(event, h.now)
        else h.store.ingestState(event, h.now)
      }
      const dispatch = h.dispatcher()
      await dispatch.drainDue(h.now)
      if (row.retry) {
        const flakyListener = h.store.listListeners().find(l => l.operation_id === 'wait-flaky')!
        const first = h.store.listDeliveriesForListener(flakyListener.listener_id)[0]!
        expect(first.status).toBe('retrying')
        expect(h.store.listDeliveriesForListener(h.store.listListeners().find(l => l.operation_id === 'wait-ok')!.listener_id)[0]?.status).toBe('accepted')
        h.now += 1000
        await dispatch.drainDue(h.now)
        const retried = h.store.listDeliveriesForListener(flakyListener.listener_id)[0]!
        expect(retried.status).toBe('accepted')
        expect(retried.attempts).toHaveLength(2)
        expect(retried.attempts[0]?.action_id).toBe(retried.attempts[1]?.action_id)
        expect(retried.attempts[0]?.idempotency_key).toBe(retried.attempts[1]?.idempotency_key)
        expect(flakyArrived).toHaveLength(1)
        expect(flakyArrived[0]?.action_id).toBe(retried.action_id)
      }
      const actual = snapshotResult(h)
      recordProof(row.name, { listeners: row.listeners.map(l => l.id), events: row.events.map(e => e.event_id) }, row.expected, actual)
      expect(actual).toEqual(row.expected)
      if (row.name === 'clean-event-fulfils-simple-wait-leaves-composite-open') {
        expect(h.store.listListeners().find(l => l.operation_id === 'wait-composite')?.status).toBe('armed')
        expect(h.store.listListeners().find(l => l.operation_id === 'wait-composite')?.partial_state?.pending_parts).toEqual(['staging'])
      }
      h.close()
    }
  })

  it('keeps one-time, expiring, and ongoing lifetimes across a restart', async () => {
    const arrived: Arrival[] = []
    const receiver = await startReceiver({ arrived })
    const dest = endpointTarget('life-dest', receiver.url)
    const condition: EventerCondition = { type: 'next_occurrence', family: 'ci', event_type: 'job.ok', filters: [] }
    const rows: Array<{
      name: string
      lifetime: EventerLifetime
      expireWhileClosed?: boolean
      expireAfterRestart?: boolean
      cancelAfter?: boolean
      expected: { matched: string[]; deliveries: DeliveryRow[]; status: string }
    }> = [
      { name: 'once', lifetime: { kind: 'once' }, expected: { matched: ['once'], deliveries: [{ listener: 'once', match: 'evt-before', dest: dest.recipient.target_id }], status: 'matched' } },
      { name: 'expiring', lifetime: { kind: 'until_date', expires_at: iso(T0 + 5_000) }, expireWhileClosed: true, expected: { matched: ['expiring'], deliveries: [{ listener: 'expiring', match: 'evt-before', dest: dest.recipient.target_id }], status: 'expired' } },
      { name: 'expiring-open', lifetime: { kind: 'until_date', expires_at: iso(T0 + 10_000) }, expireAfterRestart: true, expected: { matched: ['expiring-open'], deliveries: [
        { listener: 'expiring-open', match: 'evt-after', dest: dest.recipient.target_id },
        { listener: 'expiring-open', match: 'evt-before', dest: dest.recipient.target_id },
      ], status: 'expired' } },
      { name: 'ongoing', lifetime: { kind: 'until_cancelled' }, cancelAfter: true, expected: { matched: ['ongoing'], deliveries: [
        { listener: 'ongoing', match: 'evt-after', dest: dest.recipient.target_id },
        { listener: 'ongoing', match: 'evt-before', dest: dest.recipient.target_id },
      ], status: 'cancelled' } },
    ]

    for (const row of rows) {
      const h = openHarness()
      const listener = register(h, row.name, condition, row.lifetime, dest)
      h.now = T0 + 1000
      h.store.ingestFact(fact('evt-before', 'ci', 'job.ok', h.now), h.now)
      await h.dispatcher().drainDue(h.now)
      if (row.expireWhileClosed) h.now = T0 + 6_000
      else h.now = T0 + 2_000
      h.restart()
      h.store.processTicks(h.now)
      h.store.ingestFact(fact('evt-after', 'ci', 'job.ok', h.now), h.now)
      await h.dispatcher().drainDue(h.now)
      if (row.expireAfterRestart) {
        h.now = T0 + 10_000
        h.store.processTicks(h.now)
        h.store.ingestFact(fact('evt-expired', 'ci', 'job.ok', h.now), h.now)
        await h.dispatcher().drainDue(h.now)
      }
      if (row.cancelAfter) {
        h.store.cancelListener(listener.listener_id, caller, 'done', h.now)
        h.now += 1000
        h.store.ingestFact(fact('evt-cancelled', 'ci', 'job.ok', h.now), h.now)
        await h.dispatcher().drainDue(h.now)
      }
      const actual = { ...snapshotResult(h), status: h.store.getListener(listener.listener_id)?.status ?? 'missing' }
      recordProof(`lifetime-${row.name}`, { lifetime: row.lifetime, expireWhileClosed: Boolean(row.expireWhileClosed), expireAfterRestart: Boolean(row.expireAfterRestart) }, row.expected, actual)
      expect(actual).toEqual(row.expected)
      h.close()
    }
  }, 15_000)

  it('agrees receiver arrivals with delivery records after the receiver returns, counting unmatched events', async () => {
    const arrived: Arrival[] = []
    const probe = await startReceiver({ arrived: [] })
    const port = probe.port
    await new Promise<void>(resolve => probe.server.close(() => resolve()))
    servers.splice(servers.indexOf(probe.server), 1)

    const h = openHarness()
    const dest = endpointTarget('recover-dest', `http://127.0.0.1:${port}/hook`)
    const matched = register(h, 'wait-recover', { type: 'next_occurrence', family: 'ci', event_type: 'job.ok', filters: [] }, { kind: 'once' }, dest)
    register(h, 'wait-other', { type: 'next_occurrence', family: 'github', event_type: 'pr.merged', filters: [] }, { kind: 'once' }, dest)

    h.now = T0 + 1000
    h.store.ingestFact(fact('evt-unmatched', 'github', 'pr.updated', h.now, { repo: 'example/repo' }), h.now)
    h.now = T0 + 2000
    h.store.ingestFact(fact('evt-match', 'ci', 'job.ok', h.now), h.now)
    await h.dispatcher().drainDue(h.now)
    expect(h.store.listDeliveriesForListener(matched.listener_id)[0]?.status).toBe('retrying')
    expect(arrived).toEqual([])

    await startReceiver({ port, arrived })
    h.now += 1000
    await h.dispatcher().drainDue(h.now)

    const history = h.store.getHistory({ after: 'ev:seq:0', limit: 50 }, h.now)
    expect(history.status).toBe('ok')
    const events = history.status === 'ok' ? history.entries.filter(e => e.event) : []
    const records = h.store.getSnapshot(h.now).deliveries.map(d => {
      const stored = h.store.getDelivery(d.delivery_id)!
      return { delivery_id: d.delivery_id, action_id: d.action_id, match: d.match_event_id, status: d.status, key: stored.idempotency_key, attempts: d.attempts.length }
    })
    const accepted = records.filter(r => r.status === 'accepted')
    expect(events.map(e => e.event!.event_id).sort()).toEqual(['evt-match', 'evt-unmatched'])
    expect(events).toHaveLength(2)
    expect(accepted).toHaveLength(1)
    expect(arrived).toHaveLength(1)
    expect(arrived[0]?.key).toBe(accepted[0]?.key)
    expect(arrived[0]?.action_id).toBe(accepted[0]?.action_id)
    expect(arrived[0]?.match_event_id).toBe('evt-match')
    expect(accepted[0]?.attempts).toBe(2)
    recordProof('receiver-down-and-back', { events: ['evt-unmatched', 'evt-match'] }, { eventCount: 2, arrivals: 1 }, { eventCount: events.length, arrivals: arrived, records })
    proof.push(`receiver list: ${JSON.stringify(arrived)}`, `delivery records: ${JSON.stringify(records)}`, '')
    h.close()
  }, 15_000)
})
