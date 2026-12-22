import { afterEach, describe, expect, it, vi } from 'vitest'
import { createRequire } from 'node:module'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync as SqliteDatabase } from 'node:sqlite'
import {
  eventerDeltaSchema,
  eventerHistoryResumeSchema,
  eventerSnapshotSchema,
  type EventerDelta,
} from '../../../shared/eventer'
import { processStreamMessage, startEventerRuntime, syncFromLocalJournal } from '../broker'
import { normalizeIncomingEvent } from '../normalize'
import {
  EventerAuthorizationError,
  EventerOperationConflictError,
  EventerStore,
  EventerValidationError,
} from '../store'

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')

const { Journal } = createRequire(import.meta.url)('../../../../event-publisher/journal.js') as {
  Journal: new (path: string, opts?: { readOnly?: boolean }) => {
    db: { exec(sql: string): void; prepare(sql: string): { run(...args: unknown[]): void; get(...args: unknown[]): unknown } }
    registerSources(sources: Array<{ provider: string; source_id: string; home_path: string | null }>): void
    close(): void
  }
}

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

  it('B8, B9, B11, B12, B13, B14: keeps fact source unknown until healthy, reconciles pre-upgrade journal once, records invalid/throwing stream events as gaps without payload, rejects missing env/fresh_until, re-evaluates future states on tick, and preserves journal_accounting across states', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eventer-b-fixes-'))
    dirs.push(dir)
    let now = T0
    const store = new EventerStore({ dbPath: join(dir, 'eventer.sqlite'), now: () => now })

    // B8: Ingesting a fact from an unknown source must NOT mark health 'ok' or set last_success_at
    store.ingestFact({
      kind: 'fact',
      event_id: 'fact-unk-src-1',
      source_id: 'ci:new-runner',
      environment: 'staging',
      family: 'ci',
      event_type: 'job.ok',
      subject: { type: 'job', id: 'j-1' },
      observed_at: iso(now),
      occurred_at: iso(now),
      timing_honesty: 'source_occurred',
      summary: 'Job finished',
      evidence_pointer: null,
    }, now)
    const srcHealth = store.getSnapshot(now).coverage.sources.find(s => s.source_id === 'ci:new-runner')
    expect(srcHealth?.health).toBe('unknown')
    expect(srcHealth?.last_success_at).toBeNull()

    // B14: seed journal_accounting via syncJournalAccounting, then ingest a state for the same source -> accounting preserved
    store.syncJournalAccounting([{
      source_id: 'lab:sensor-1',
      provider: 'lab',
      family: 'resource',
      health: 'ok',
      reason: null,
      last_observed_at: iso(now),
      last_success_at: iso(now),
      fresh_until: null,
      journal_accounting: {
        from_position: 10,
        journal_position: 15,
        forwarded: 3,
        not_selected: 2,
        restricted: 0,
      },
    }], 5, now)
    store.ingestState({
      kind: 'state',
      event_id: 'st-preserve-acc',
      source_id: 'lab:sensor-1',
      environment: 'lab',
      family: 'resource',
      topic: 'tinstar.state.lab.sensor-1',
      subject: { type: 'bench', id: 'sensor-1' },
      observed_at: iso(now),
      fresh_until: iso(now + 60_000),
      freshness: 'fresh',
      revision: 1,
      state: { calibrated: false },
      summary: 'Bench uncalibrated',
      evidence_pointer: null,
    }, now)
    const preserved = store.getSnapshot(now).coverage.sources.find(s => s.source_id === 'lab:sensor-1')
    expect(preserved?.journal_accounting).toEqual({
      from_position: 10,
      journal_position: 15,
      forwarded: 3,
      not_selected: 2,
      restricted: 0,
    })

    // B13: future-dated state observation is re-evaluated once the clock reaches observed_at_ms
    store.registerWatch({
      operation_id: 'op-future-state',
      label: 'Wait for future calibration',
      condition: {
        type: 'current_state',
        topic: 'tinstar.state.lab.sensor-1',
        filters: [{ field: 'calibrated', op: 'eq', value: true }],
      },
      lifetime: { kind: 'once' },
      action: { kind: 'wake_me', target_id: 'target:mate:mate-alpha', message: 'Calibrated!' },
      caller: { id: 'mate-alpha', kind: 'mate', verification: 'proven' },
      target: targetMate('mate-alpha'),
    }, now)
    store.ingestState({
      kind: 'state',
      event_id: 'st-future-calibrated',
      source_id: 'lab:sensor-1',
      environment: 'lab',
      family: 'resource',
      topic: 'tinstar.state.lab.sensor-1',
      subject: { type: 'bench', id: 'sensor-1' },
      observed_at: iso(now + 5_000),
      fresh_until: iso(now + 60_000),
      freshness: 'fresh',
      revision: 2,
      state: { calibrated: true },
      summary: 'Bench calibrated',
      evidence_pointer: null,
    }, now)
    // Not yet matched before observed_at
    expect(store.listListeners({ status: 'matched' })).toHaveLength(0)
    // Advance clock past observed_at and run processTicks -> evaluates future state and matches
    now += 5_000
    const tickRes = store.processTicks(now)
    expect(tickRes.deliveries).toHaveLength(1)
    expect(store.listListeners({ status: 'matched' })).toHaveLength(1)

    // B12: never guess prod; reject state missing fresh_until
    expect(normalizeIncomingEvent('tinstar.fact.ci.job.1', {
      schema: 'event-publisher.event.v1',
      event_id: 'no-env-1',
      event_type: 'job.ok',
      source: { provider: 'ci' },
      subject: { type: 'job', id: 'j-1' },
      observed_at: iso(now),
    })).toBeNull()
    expect(normalizeIncomingEvent('tinstar.state.lab.bench.1', {
      schema: 'tinstar.state.v1',
      event_id: 'no-fresh-until-1',
      topic: 'tinstar.state.lab.bench.1',
      environment: 'lab',
      source: { provider: 'lab', environment: 'lab' },
      subject: { type: 'bench', id: 'b-1' },
      observed_at: iso(now),
      state: { calibrated: true },
    })).toBeNull()
    expect(normalizeIncomingEvent('tinstar.state.lab.bench.1', {
      kind: 'state',
      event_id: 'no-fresh-until-2',
      source_id: 'lab:bench',
      environment: 'lab',
      family: 'resource',
      topic: 'tinstar.state.lab.bench.1',
      subject: { type: 'bench', id: 'b-1' },
      observed_at: iso(now),
      freshness: 'fresh',
      state: { calibrated: true },
    })).toBeNull()

    // B11: bad JSON, null normalized event, and repeated store throws record coverage gaps without payload and nak/ack properly
    let acked = 0
    let naks = 0
    await processStreamMessage('TINSTAR_FACTS', {
      subject: 'tinstar.fact.ci.bad',
      seq: 101,
      info: { deliveryCount: 1 },
      json() { throw new SyntaxError('Unexpected token <SECRET_PAYLOAD>') },
      async ackAck() { acked++; return true },
      nak() { naks++ },
    }, store, now)
    expect(acked).toBe(1)
    expect(store.getSnapshot(now).coverage.gaps.some(g => g.gap_id === 'gap:stream:TINSTAR_FACTS:101' && g.reason === 'dropped_events' && !g.detail.includes('SECRET_PAYLOAD'))).toBe(true)

    await processStreamMessage('TINSTAR_FACTS', {
      subject: 'tinstar.fact.ci.noenv',
      seq: 102,
      info: { deliveryCount: 1 },
      json() {
        return {
          schema: 'event-publisher.event.v1',
          event_id: 'no-env-stream',
          event_type: 'job.ok',
          source: { provider: 'ci' },
          subject: { type: 'job', id: 'j-9' },
          observed_at: iso(now),
        }
      },
      async ackAck() { acked++; return true },
      nak() { naks++ },
    }, store, now)
    expect(acked).toBe(2)
    expect(store.getSnapshot(now).coverage.gaps.some(g => g.gap_id === 'gap:stream:TINSTAR_FACTS:102')).toBe(true)

    const failingStore = Object.assign(Object.create(Object.getPrototypeOf(store)), store, {
      ingestFact() { throw new Error('synthetic sqlite error') },
    }) as EventerStore
    const validMsg = (deliveryCount: number) => ({
      subject: 'tinstar.fact.ci.job.throw',
      seq: 103,
      info: { deliveryCount },
      json() {
        return {
          schema: 'event-publisher.event.v1',
          event_id: 'evt-throw-1',
          event_type: 'job.ok',
          source: { provider: 'ci', source_id: 'ci:runner', environment: 'staging' },
          subject: { type: 'job', id: 'j-throw' },
          observed_at: iso(now),
        }
      },
      async ackAck() { acked++; return true },
      nak() { naks++ },
    })
    expect(await processStreamMessage('TINSTAR_FACTS', validMsg(1), failingStore, now)).toBe('retry')
    expect(naks).toBe(1)
    expect(await processStreamMessage('TINSTAR_FACTS', validMsg(2), failingStore, now)).toBe('retry')
    expect(naks).toBe(2)
    expect(await processStreamMessage('TINSTAR_FACTS', validMsg(3), failingStore, now)).toBe('gap')
    expect(acked).toBe(3)
    expect(store.getSnapshot(now).coverage.gaps.some(g => g.gap_id === 'gap:stream:TINSTAR_FACTS:103')).toBe(true)

    store.close()

    // B9: Pre-upgrade journal with historical events and accounting starting at seq 2 reports zero dropped gap + single unobserved_window notice in history
    const b9Store = new EventerStore({ dbPath: join(dir, 'eventer-b9.sqlite'), now: () => now })
    const journalPath = join(dir, 'journal.sqlite')
    const journal = new Journal(journalPath)
    journal.registerSources([
      { provider: 'ci', source_id: 'ci:active', home_path: null },
      { provider: 'ci', source_id: 'ci:quiet', home_path: null },
    ])
    journal.db.exec(`
      UPDATE sources SET health = 'ok', last_attempt_at = '${iso(now)}', last_success_at = '${iso(now)}';
      INSERT INTO events (event_id, source_id, subject_type, subject_id, envelope)
      VALUES
        ('pre-1', 'ci:active', 'job', '1', '{}'),
        ('pre-2', 'ci:active', 'job', '2', '{}'),
        ('post-3', 'ci:active', 'job', '3', '{}');
      INSERT INTO jetstream_relays (name, stream, sequence, health, accounting_from_seq, accounting_started_at)
      VALUES ('test-relay', 'TINSTAR_FACTS', 3, 'ok', 2, '2026-10-15T14:00:00Z');
      INSERT INTO jetstream_relay_source_accounting (relay_name, source_id, from_position, journal_position, forwarded, not_selected, restricted, updated_at)
      VALUES ('test-relay', 'ci:active', 2, 3, 1, 0, 0, '2026-10-15T14:00:01Z');
    `)
    journal.close()

    syncFromLocalJournal(b9Store, journalPath, 'test-relay', now)
    expect(b9Store.getSnapshot(now).coverage.gaps).toEqual([])
    const notices = (b9Store.getHistory({}) as { entries: Array<{ kind: string; gap?: { reason: string; detail: string } | null }> }).entries
      .filter(e => e.kind === 'coverage_gap' && e.gap?.reason === 'unobserved_window')
    expect(notices).toHaveLength(1)
    expect(notices[0]!.gap!.detail).toContain('not observed before')

    // Syncing again does NOT duplicate the unobserved_window notice
    syncFromLocalJournal(b9Store, journalPath, 'test-relay', now + 1000)
    const noticesAfter = (b9Store.getHistory({}) as { entries: Array<{ kind: string; gap?: { reason: string } | null }> }).entries
      .filter(e => e.kind === 'coverage_gap' && e.gap?.reason === 'unobserved_window')
    expect(noticesAfter).toHaveLength(1)

    b9Store.close()
  })

  it('C15-C18: suppresses no-op accounting deltas, separates history/delta limits, throttles journal reads, keeps tick/delivery reasons, prunes processed events & closed watches, and rejects repeating one-shot conditions', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eventer-c-fixes-'))
    dirs.push(dir)
    let now = T0
    const dbPath = join(dir, 'eventer-c.sqlite')
    const deltas: EventerDelta[] = []
    const store = new EventerStore({
      dbPath,
      maxEvents: 2,
      maxDeltas: 10,
      maxAgeMs: null,
      processedRetentionMs: 10_000,
      closedWatchRetentionMs: 10_000,
      now: () => now,
    })
    store.subscribeDeltas(d => deltas.push(d))

    // C18: refuse repeating lifetimes on date_time and missing_expected_event
    expect(() => store.registerWatch({
      operation_id: 'op-repeat-dt',
      label: 'Bad repeating timer',
      condition: { type: 'date_time', at: iso(now + 5000), timezone: 'UTC', mode: 'at' },
      lifetime: { kind: 'until_cancelled' },
      action: { kind: 'wake_me', target_id: 'target:mate:mate-alpha', message: 'Ping' },
      caller: { id: 'mate-alpha', kind: 'mate', verification: 'proven' },
      target: targetMate('mate-alpha'),
    }, now)).toThrow(EventerValidationError)
    expect(() => store.registerWatch({
      operation_id: 'op-repeat-missing',
      label: 'Bad repeating absence',
      condition: { type: 'missing_expected_event', family: 'ci', event_type: 'hb', filters: [], window_ms: 5000, deadline_at: iso(now + 5000), require_complete_coverage: true },
      lifetime: { kind: 'until_date', expires_at: iso(now + 10_000) },
      action: { kind: 'wake_me', target_id: 'target:mate:mate-alpha', message: 'Missing' },
      caller: { id: 'mate-alpha', kind: 'mate', verification: 'proven' },
      target: targetMate('mate-alpha'),
    }, now)).toThrow(EventerValidationError)

    // C15: syncJournalAccounting writes a delta once when sources appear, NOT on repeated identical calls with newer timestamps
    const makeAccSources = (tsMs: number, health: 'ok' | 'stale' = 'ok') => ([{
      source_id: 'ci:runner',
      provider: 'ci',
      family: 'ci' as const,
      health,
      reason: health === 'stale' ? 'Poller stalled' : null,
      last_observed_at: iso(tsMs),
      last_success_at: iso(tsMs),
      fresh_until: null,
      journal_accounting: { from_position: 0, journal_position: 1, forwarded: 1, not_selected: 0, restricted: 0 },
    }])
    store.syncJournalAccounting(makeAccSources(now), 1, now)
    expect(deltas).toHaveLength(1)
    now += 1000
    store.syncJournalAccounting(makeAccSources(now), 1, now)
    now += 1000
    store.syncJournalAccounting(makeAccSources(now), 1, now)
    expect(deltas).toHaveLength(1)

    // When health actually changes, a new delta is emitted
    now += 1000
    store.syncJournalAccounting(makeAccSources(now, 'stale'), 1, now)
    expect(deltas).toHaveLength(2)

    // C15: Separate limits — 4 history entries prune old history (maxEvents: 2) while deltas (maxDeltas: 10) keep cursor ev:seq:1 readable
    for (let i = 1; i <= 4; i++) {
      now += 1000
      store.ingestFact({
        kind: 'fact',
        event_id: `evt-sep-${i}`,
        source_id: 'ci:runner',
        environment: 'staging',
        family: 'ci',
        event_type: 'job.ok',
        subject: { type: 'job', id: `j-${i}` },
        observed_at: iso(now),
        occurred_at: iso(now),
        timing_honesty: 'source_occurred',
        summary: `Job ${i}`,
        evidence_pointer: null,
      }, now)
    }
    expect(store.getDeltasAfter('ev:seq:1', now).ok).toBe(true)
    expect(store.getHistory({ after: 'ev:seq:1' }, now).status).toBe('expired_cursor')

    // C16: Tick outcomes (date_time fired, once_with_deadline timeout, missing_expected_event unknown) carry reasons on listener_changed AND delivery message
    const timerWatch = store.registerWatch({
      operation_id: 'op-c16-timer',
      label: 'Timer fire reason',
      condition: { type: 'date_time', at: iso(now + 2000), timezone: 'UTC', mode: 'at' },
      lifetime: { kind: 'once' },
      action: { kind: 'wake_me', target_id: 'target:mate:mate-alpha', message: 'Alarm' },
      caller: { id: 'mate-alpha', kind: 'mate', verification: 'proven' },
      target: targetMate('mate-alpha'),
    }, now)
    const timeoutWatch = store.registerWatch({
      operation_id: 'op-c16-timeout',
      label: 'Timeout reason',
      condition: { type: 'next_occurrence', family: 'ci', event_type: 'never.happens', filters: [] },
      lifetime: { kind: 'once_with_deadline', deadline_at: iso(now + 2000), notify_on_timeout: true },
      action: { kind: 'wake_me', target_id: 'target:mate:mate-alpha', message: 'Watch timed' },
      caller: { id: 'mate-alpha', kind: 'mate', verification: 'proven' },
      target: targetMate('mate-alpha'),
    }, now)
    const missingWatch = store.registerWatch({
      operation_id: 'op-c16-missing',
      label: 'Missing unknown reason',
      condition: { type: 'missing_expected_event', family: 'ci', event_type: 'hb', filters: [], window_ms: 2000, deadline_at: iso(now + 2000), require_complete_coverage: true },
      lifetime: { kind: 'once' },
      action: { kind: 'wake_me', target_id: 'target:mate:mate-alpha', message: 'Absent' },
      caller: { id: 'mate-alpha', kind: 'mate', verification: 'proven' },
      target: targetMate('mate-alpha'),
    }, now)

    const deltaCountBeforeTick = deltas.length
    now += 2000
    const c16Tick = store.processTicks(now)
    expect(c16Tick.deliveries).toHaveLength(2)
    const tickDeltas = deltas.slice(deltaCountBeforeTick)
    const listenerChanges = tickDeltas.flatMap(d => d.changes)
      .filter((c): c is Extract<EventerDelta['changes'][number], { kind: 'listener_changed' }> => c.kind === 'listener_changed')
    const byId = new Map(listenerChanges.map(c => [c.listener.listener_id, c.listener]))
    expect(byId.get(timerWatch.listener.listener_id)?.status_reason).toMatch(/Timer fired/i)
    expect(byId.get(timeoutWatch.listener.listener_id)?.status_reason).toMatch(/Timed out/i)
    expect(byId.get(missingWatch.listener.listener_id)?.status_reason).toMatch(/Unknown because/i)

    const timerDelivery = store.listDeliveriesForListener(timerWatch.listener.listener_id)[0]!
    const timeoutDelivery = store.listDeliveriesForListener(timeoutWatch.listener.listener_id)[0]!
    expect(store.getDelivery(timerDelivery.delivery_id)?.message).toMatch(/Timer fired/i)
    expect(store.getDelivery(timeoutDelivery.delivery_id)?.message).toMatch(/Timed out/i)

    // C17: Prune old processed events and finished closed watches; keep unfinished closed watches
    store.recordDeliveryAttempt(timerDelivery.delivery_id, {
      outcome: 'accepted',
      nextStatus: 'accepted',
      http_status: null,
      receipt_id: 'rcpt-c17',
      via: 'inbox',
      error: null,
      parked_reason: null,
      next_attempt_at_ms: null,
    }, now)
    now += 15_000
    store.ingestFact({
      kind: 'fact',
      event_id: 'evt-prune-trigger',
      source_id: 'ci:runner',
      environment: 'staging',
      family: 'ci',
      event_type: 'job.ok',
      subject: { type: 'job', id: 'j-prune' },
      observed_at: iso(now),
      occurred_at: iso(now),
      timing_honesty: 'source_occurred',
      summary: 'Prune trigger',
      evidence_pointer: null,
    }, now)

    expect(store.getListener(timerWatch.listener.listener_id)).toBeNull()
    expect(store.getListener(timeoutWatch.listener.listener_id)).not.toBeNull()
    store.close()
    const rawDb = new DatabaseSync(dbPath) as SqliteDatabase
    const oldProcessed = rawDb.prepare("SELECT 1 FROM eventer_processed_events WHERE event_id = 'evt-sep-1'").get()
    const recentProcessed = rawDb.prepare("SELECT 1 FROM eventer_processed_events WHERE event_id = 'evt-prune-trigger'").get()
    rawDb.close()
    expect(oldProcessed).toBeUndefined()
    expect(recentProcessed).toBeDefined()

    // C15: Runtime tick loop throttles journal reads to at most once every 30s
    const jPath = join(dir, 'throttle-journal.sqlite')
    const j = new Journal(jPath)
    j.registerSources([{ provider: 'ci', source_id: 'ci:throttle', home_path: null }])
    j.db.exec(`
      INSERT INTO jetstream_relays (name, stream, sequence, health, accounting_from_seq, accounting_started_at)
      VALUES ('r-throttle', 'TINSTAR_FACTS', 0, 'ok', 0, '${iso(now)}');
    `)
    j.close()

    const throttleStore = new EventerStore({ dbPath: join(dir, 'eventer-throttle.sqlite'), now: () => now })
    const syncSpy = vi.spyOn(throttleStore, 'syncJournalAccounting')
    let simNow = now
    const stop = startEventerRuntime({
      journalPath: jPath,
      relayName: 'r-throttle',
      retention: { maxEvents: 100, maxDeltas: 500, maxAgeMs: null, processedRetentionMs: null, closedWatchRetentionMs: null },
      targets: [],
      delivery: { maxAttempts: 3, initialBackoffMs: 100, maxBackoffMs: 1000, timeoutMs: 2000 },
    }, throttleStore, {
      drainDue: async () => {},
    } as never, { now: () => simNow, tickIntervalMs: 15 })
    await new Promise(r => setTimeout(r, 35))
    expect(syncSpy).toHaveBeenCalledTimes(1)
    simNow += 10_000
    await new Promise(r => setTimeout(r, 40))
    expect(syncSpy).toHaveBeenCalledTimes(1)
    simNow += 25_000
    await new Promise(r => setTimeout(r, 40))
    expect(syncSpy).toHaveBeenCalledTimes(2)
    stop()
    throttleStore.close()
  })
})
