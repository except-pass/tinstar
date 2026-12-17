import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CardLeases } from './cardLeases'
import { loadReconciliationConfig } from './config'
import type { JiraEventWait, WorkWakeRoute } from './waitProtocol'
import { createWorkWaits } from './workWaitRuntime'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('workWaitRuntime config and wiring', () => {
  it('defaults respentNudgeHours to 2, accepts 0 or positive values, and rejects negative values', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tinstar-work-waits-config-'))
    dirs.push(dir)
    const base = {
      server: 'nats://127.0.0.1:4222',
      routes: [{ mate: 'alpha', home: '/tmp/mates/alpha' }],
    }

    writeFileSync(join(dir, 'config.json'), JSON.stringify({ reconciliation: { workWaits: base } }))
    expect(loadReconciliationConfig(dir).workWaits?.respentNudgeHours).toBe(2)

    writeFileSync(join(dir, 'config.json'), JSON.stringify({ reconciliation: { workWaits: { ...base, respentNudgeHours: 0 } } }))
    expect(loadReconciliationConfig(dir).workWaits?.respentNudgeHours).toBe(0)

    writeFileSync(join(dir, 'config.json'), JSON.stringify({ reconciliation: { workWaits: { ...base, respentNudgeHours: 4.5 } } }))
    expect(loadReconciliationConfig(dir).workWaits?.respentNudgeHours).toBe(4.5)

    writeFileSync(join(dir, 'config.json'), JSON.stringify({ reconciliation: { workWaits: { ...base, respentNudgeHours: -1 } } }))
    const invalid = loadReconciliationConfig(dir)
    expect(invalid.workWaits).toBeUndefined()
    expect(invalid.warnings).toContain('Invalid work wait settings; check the broker and exact mate routes')
  })

  it('wires respentNudgeHours and Owner broker msgID through createWorkWaits', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tinstar-work-waits-runtime-'))
    dirs.push(dir)
    const leases = new CardLeases(dir)
    const topic = 'tinstar.state.lab.example-bench'
    const card: JiraEventWait = {
      issueId: '301',
      cardId: 'jira:example.atlassian.net:10001:301',
      key: 'EXAMPLE-301',
      generation: '12',
      owner: 'Group A',
      condition: { topic, field: 'ready', equals: true, reason: 'Recheck bench' },
    }
    const route: WorkWakeRoute = { mate: 'alpha', home: '/tmp/mates/alpha', task: null, spawn: null }
    let acknowledged = false
    const publish = vi.fn(async (_mate: string, _event: { event_id: string; route_key?: string; kind?: string; topic: string; body: string }, _msgId: string) =>
      ({ sequence: 1, streamCreated: 's1', consumerCreated: 'c1' }))
    const workWakeRoute = vi.fn(async (_wait: JiraEventWait, _purpose?: 'wake' | 'renudge') => route)
    const waits = createWorkWaits({
      leases,
      jiraWork: { eventWaitCards: async () => [card.cardId], eventWait: async () => card } as never,
      workWaitSettings: { server: 'nats://127.0.0.1:4222', routes: [{ mate: 'alpha', home: '/tmp/mates/alpha' }], respentNudgeHours: 1 },
      workWakeRoute,
    }, {
      publish,
      receipt: async () => acknowledged ? 'acknowledged' : 'pending',
    }, vi.fn())
    await waits.initialize()

    const now = Date.now()
    await waits.observe(topic, {
      schema: 'tinstar.state.v1', kind: 'state', event_id: 'state:301:1', source_id: 'lab:bench',
      topic, observed_at: new Date(now).toISOString(), fresh_until: new Date(now + 60_000).toISOString(), state: { ready: true },
    })
    await waits.reconcile()
    expect(publish).toHaveBeenCalledTimes(1)
    const wake = publish.mock.calls[0]![1]
    await waits.verify(wake.event_id, 'alpha', wake.route_key!, false, { epoch: 'bridge-1', sequence: 1, started: 0 })
    await waits.verify(wake.event_id, 'alpha', wake.route_key!, true, { epoch: 'bridge-1', sequence: 1, started: 0 })
    acknowledged = true
    await waits.reconcile()

    // Wind delivered_at back 2 hours to verify createWorkWaits honors respentNudgeHours: 1.
    const twoHoursAgo = new Date(now - 2 * 3_600_000).toISOString()
    await leases.writeStorage(db => {
      db.prepare('UPDATE work_wait_deliveries SET delivered_at = ? WHERE card = ?').run(twoHoursAgo, card.cardId)
    })
    await waits.reconcile()
    expect(publish).toHaveBeenCalledTimes(2)
    expect(workWakeRoute).toHaveBeenLastCalledWith(card, 'renudge')
    const [mate, renudge, msgId] = publish.mock.calls[1]!
    expect(mate).toBe('alpha')
    expect(renudge.kind).toBe('work_wait_renudge')
    expect(renudge.topic).toBe('inbox.mate.alpha')
    expect(msgId).toBe(`${renudge.event_id}:${renudge.route_key}`)
    expect(renudge.body.startsWith(`This wait fired at ${twoHoursAgo} and cannot fire again. Clear it or write the next wait.`)).toBe(true)
  })
})
