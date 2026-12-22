import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  eventerDeltaSchema,
  eventerHistoryResumeSchema,
  eventerSnapshotSchema,
} from '../../../shared/eventer'
import {
  EventerAuthorizationError,
  EventerOperationConflictError,
  EventerStore,
} from '../store'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const T0 = Date.parse('2026-10-15T14:00:00Z')
const iso = (ms: number) => new Date(ms).toISOString()

function targetMate(mate = 'mate-alpha') {
  return {
    recipient: {
      target_id: `target:mate:${mate}`,
      kind: 'mate' as const,
      mate,
      home: `/tmp/${mate}`,
      display_name: mate,
    },
  }
}

describe('EventerStore SQLite persistence, atomicity, restart & cursor retention', () => {
  it('persists watches, partial progress, atomic once reservation + delivery across store close/reopen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'eventer-store-'))
    dirs.push(dir)
    let now = T0
    const dbPath = join(dir, 'eventer.sqlite')

    let store = new EventerStore({ dbPath, now: () => now })
    const reg = store.registerWatch({
      operation_id: 'op-all-of-1',
      label: 'PR merged and bench calibrated',
      condition: {
        type: 'all_of',
        parts: [
          { kind: 'event_in_window', part_id: 'pr', window_ms: 120_000, family: 'github', event_type: 'pr.merged', filters: [{ field: 'pr_number', op: 'eq', value: 101 }] },
          { kind: 'current_truth', part_id: 'bench', topic: 'tinstar.state.lab.bench-north', filters: [{ field: 'calibrated', op: 'eq', value: true }] },
        ],
      },
      lifetime: { kind: 'once_with_deadline', deadline_at: iso(T0 + 120_000), notify_on_timeout: true },
      action: { kind: 'wake_me', target_id: 'target:mate:mate-alpha', message: 'Resume check' },
      caller: { id: 'mate-alpha', kind: 'mate', verification: 'proven' },
      target: targetMate('mate-alpha'),
    }, now)
    expect(reg.duplicate).toBe(false)
    expect(reg.listener.status).toBe('armed')

    // Idempotent operation_id returns identical registration without creating a second watch
    const dup = store.registerWatch({
      operation_id: 'op-all-of-1',
      label: 'PR merged and bench calibrated',
      condition: reg.listener.condition,
      lifetime: reg.listener.lifetime,
      action: reg.listener.action,
      caller: reg.listener.caller,
      target: targetMate('mate-alpha'),
    }, now + 1000)
    expect(dup.duplicate).toBe(true)
    expect(dup.listener.listener_id).toBe(reg.listener.listener_id)
    expect(store.listListeners()).toHaveLength(1)

    // Same operation_id with different params throws conflict
    expect(() => store.registerWatch({
      operation_id: 'op-all-of-1',
      label: 'Different label',
      condition: reg.listener.condition,
      lifetime: reg.listener.lifetime,
      action: reg.listener.action,
      caller: reg.listener.caller,
      target: targetMate('mate-alpha'),
    }, now + 1000)).toThrow(EventerOperationConflictError)

    // Latch first part before restart
    now += 10_000
    const first = store.ingestFact({
      kind: 'fact',
      event_id: 'evt-pr-101',
      source_id: 'github:linked-pulls',
      environment: 'prod',
      family: 'github',
      event_type: 'pr.merged',
      subject: { type: 'pr', id: 'acme/repo#101' },
      observed_at: iso(now),
      occurred_at: iso(now),
      timing_honesty: 'source_occurred',
      summary: 'PR 101 merged',
      evidence_pointer: 'https://github.com/acme/repo/pull/101',
      fields: { pr_number: 101 },
    }, now)
    expect(first.deliveries).toHaveLength(0)
    expect(store.getListener(reg.listener.listener_id)?.partial_state?.satisfied_parts).toEqual(['pr'])

    // Close and reopen store (simulating restart)
    store.close()
    store = new EventerStore({ dbPath, now: () => now })
    expect(store.getListener(reg.listener.listener_id)?.partial_state?.satisfied_parts).toEqual(['pr'])

    // Second part arrives at exact deadline -> match wins and creates delivery atomically
    now = T0 + 120_000
    const second = store.ingestState({
      kind: 'state',
      event_id: 'state-bench-1',
      source_id: 'lab:bench',
      environment: 'lab',
      family: 'resource',
      topic: 'tinstar.state.lab.bench-north',
      subject: { type: 'resource', id: 'bench-north' },
      observed_at: iso(now),
      fresh_until: iso(now + 60_000),
      revision: 1,
      freshness: 'fresh',
      state: { calibrated: true },
      summary: 'Bench calibrated',
      evidence_pointer: 'lab:bench#1',
    }, now)
    expect(second.deliveries).toHaveLength(1)
    expect(store.getListener(reg.listener.listener_id)?.status).toBe('matched')

    // Deadline tick after match cannot cancel or create a timeout delivery
    const tick = store.processTicks(now)
    expect(tick.deliveries).toHaveLength(0)
    expect(store.getListener(reg.listener.listener_id)?.status).toBe('matched')
    expect(store.listDeliveriesForListener(reg.listener.listener_id)).toHaveLength(1)

    // Snapshot, deltas, and history all validate strictly against shared contract schemas
    const snapshot = store.getSnapshot(now)
    expect(eventerSnapshotSchema.parse(snapshot).listeners).toHaveLength(1)
    const deltas = store.getDeltasAfter('ev:seq:0', now)
    expect(deltas.ok).toBe(true)
    if (deltas.ok) {
      for (const d of deltas.deltas) eventerDeltaSchema.parse(d)
    }
    const hist = store.getHistory({ after: 'ev:seq:0', limit: 10 }, now)
    expect(eventerHistoryResumeSchema.parse(hist).status).toBe('ok')
    store.close()
  })

  it('enforces pause, resume, cancel, authorization, and retention cursor expiry', () => {
    const dir = mkdtempSync(join(tmpdir(), 'eventer-ret-'))
    dirs.push(dir)
    let now = T0
    const store = new EventerStore({ dbPath: join(dir, 'eventer.sqlite'), maxEvents: 3, now: () => now })

    const reg = store.registerWatch({
      operation_id: 'op-pause-1',
      label: 'Pause test',
      condition: { type: 'next_occurrence', family: 'ci', event_type: 'job.done', filters: [] },
      lifetime: { kind: 'until_cancelled' },
      action: { kind: 'wake_me', target_id: 'target:mate:mate-alpha', message: 'Job done' },
      caller: { id: 'mate-alpha', kind: 'mate', verification: 'proven' },
      target: targetMate('mate-alpha'),
    }, now)

    // Wrong caller cannot pause
    expect(() => store.pauseListener(reg.listener.listener_id, { id: 'mate-beta', kind: 'mate', verification: 'proven' }))
      .toThrow(EventerAuthorizationError)

    const paused = store.pauseListener(reg.listener.listener_id, reg.listener.caller, 'Maintenance')
    expect(paused.status).toBe('paused')

    // Emit 5 events (exceeding maxEvents: 3) while paused
    for (let i = 1; i <= 5; i++) {
      now += 1000
      store.ingestFact({
        kind: 'fact',
        event_id: `evt-job-${i}`,
        source_id: 'ci:runner',
        environment: 'staging',
        family: 'ci',
        event_type: 'job.done',
        subject: { type: 'job', id: `j-${i}` },
        observed_at: iso(now),
        occurred_at: iso(now),
        timing_honesty: 'source_occurred',
        summary: `Job ${i}`,
        evidence_pointer: null,
      }, now)
    }
    expect(store.listDeliveriesForListener(reg.listener.listener_id)).toHaveLength(0)

    const resumed = store.resumeListener(reg.listener.listener_id, reg.listener.caller, now)
    expect(resumed.listener.status).toBe('armed')

    // Expired cursor returns expired_cursor with rebuild_required: true
    const expiredHist = store.getHistory({ after: 'ev:seq:1' }, now)
    expect(eventerHistoryResumeSchema.parse(expiredHist)).toMatchObject({
      status: 'expired_cursor',
      rebuild_required: true,
    })

    // Before pagination returns oldest-first entries
    const ret = store.getRetention()
    const paged = store.getHistory({ before: ret.newest_cursor!, limit: 2 }, now)
    const parsedPage = eventerHistoryResumeSchema.parse(paged)
    expect(parsedPage.status).toBe('ok')
    if (parsedPage.status === 'ok') {
      expect(parsedPage.entries.length).toBeLessThanOrEqual(2)
      if (parsedPage.entries.length === 2) {
        expect(parsedPage.entries[0]!.sequence).toBeLessThan(parsedPage.entries[1]!.sequence)
      }
    }

    const cancelled = store.cancelListener(reg.listener.listener_id, reg.listener.caller, 'No longer needed', now)
    expect(cancelled.status).toBe('cancelled')
    store.close()
  })
})
