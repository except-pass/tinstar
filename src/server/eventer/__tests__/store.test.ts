import { afterEach, describe, expect, it, vi } from 'vitest'
import { createRequire } from 'node:module'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync as SqliteDatabase } from 'node:sqlite'
import { JetStreamApiCodes, JetStreamApiError } from '@nats-io/jetstream'
import {
  eventerDeltaSchema,
  eventerHistoryEntrySchema,
  eventerHistoryResumeSchema,
  eventerSnapshotSchema,
  type EventerDelta,
} from '../../../shared/eventer'
import { probeBrokerStreams, processStreamMessage, startEventerRuntime, syncFromLocalJournal } from '../broker'
import { evaluateWatch } from '../evaluator'
import { normalizeIncomingEvent } from '../normalize'
import {
  EventerAuthorizationError,
  EventerOperationConflictError,
  EventerStore,
  EventerValidationError,
} from '../store'
import { createInitialProgress, type StoredWatch, type StreamCategory, type StreamConsumerCatchup, type WatchRegistrationInput } from '../types'

const req = createRequire(import.meta.url)
const { DatabaseSync } = req('node:sqlite') as typeof import('node:sqlite')
const { factTopic } = req('../../../../event-publisher/jetstream.js') as { factTopic(e: unknown): string }
const { deploymentDiff, deploymentSource, observeDeploymentEndpoint, parseFloorAudit } = req('../../../../event-publisher/deployment.js') as {
  deploymentDiff(b: unknown, a: unknown): { changes: Array<Record<string, unknown>> }
  deploymentSource: Record<string, unknown> & { source_id: string }
  observeDeploymentEndpoint(
    journal: unknown,
    signal: AbortSignal | undefined,
    opts: { fetchEndpoint: () => Promise<Response>; now: () => Date },
  ): Promise<boolean>
  parseFloorAudit(jsonl: string, opts: { target: string }): Array<{ id: string; event_type: string; occurredAt: string; fields: Record<string, unknown>; evidence: Record<string, unknown> }>
}
const { releaseStateSource, tagSource } = req('../../../../event-publisher/releaseTags.js') as {
  releaseStateSource: Record<string, unknown>
  tagSource: Record<string, unknown>
}
const { githubSource } = req('../../../../event-publisher/github.js') as { githubSource: Record<string, unknown> }
const { guardianSource } = req('../../../../event-publisher/guardian.js') as { guardianSource(opts: { serial: string }): Record<string, unknown> }
const { sourcesFor } = req('../../../../event-publisher/firstmate.js') as { sourcesFor(h: { id: string; path: string; mode: string }): Array<Record<string, unknown>> }
const { subjectToken } = req('../../../../event-publisher/state.js') as { subjectToken(s: string): string }

const { Journal } = req('../../../../event-publisher/journal.js') as {
  Journal: new (path: string, opts?: { readOnly?: boolean }) => {
    db: { exec(sql: string): void; prepare(sql: string): { run(...args: unknown[]): void; get(...args: unknown[]): unknown } }
    registerSources(sources: Array<{ provider: string; source_id: string; home_path: string | null }>, options?: { reconcile: boolean }): void
    events(): Array<Record<string, unknown>>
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
    expect(store.getListener(reg.listener.listener_id)?.status_reason).toBeNull()

    // Close and reopen store (simulating restart)
    store.close()
    store = new EventerStore({ dbPath, now: () => now })
    expect(store.getListener(reg.listener.listener_id)?.partial_state?.satisfied_parts).toEqual(['pr'])
    expect(store.getListener(reg.listener.listener_id)?.status_reason).toBeNull()

    // Second part arrives at exact deadline -> match wins and creates delivery atomically
    now = T0 + 120_000
    const calibration = {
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
    } as const
    const early = store.ingestState({ ...calibration, event_id: 'early-bench', revision: 0 }, now - 1000)
    expect(eventerHistoryEntrySchema.parse(early.entry)).toMatchObject({
      evaluation_status: 'not_evaluated', outcomes: [{ result: 'not_evaluated' }],
    })
    const second = store.ingestState(calibration, now)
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

  it.each(['timer', 'deadline', 'expiry'])('resolves operation retries after the %s passes', mode => {
    const store = new EventerStore({ dbPath: ':memory:' })
    const cutoff = iso(T0 + 1000)
    const input: WatchRegistrationInput = {
      operation_id: 'retry', label: 'Time boundary',
      condition: mode === 'timer'
        ? { type: 'date_time', mode: 'at', timezone: 'UTC', at: cutoff }
        : { type: 'next_occurrence', family: 'ci', event_type: 'job.done', filters: [] },
      lifetime: mode === 'timer' ? { kind: 'once' }
        : mode === 'deadline' ? { kind: 'once_with_deadline', deadline_at: cutoff, notify_on_timeout: true }
          : { kind: 'until_date', expires_at: cutoff },
      caller: { id: 'alpha', kind: 'mate', verification: 'proven' },
      action: { kind: 'wake_me', target_id: 'target:mate:alpha', message: 'Wake' }, target: targetMate('alpha'),
    }
    const original = store.registerWatch(input, T0)
    store.processTicks(T0 + 1000)
    const before = store.getSnapshot(T0 + 2000)
    const retry = store.registerWatch(input, T0 + 2000)
    expect(retry.duplicate).toBe(true)
    expect(retry.listener.listener_id).toBe(original.listener.listener_id)
    expect(retry.listener).toEqual(before.listeners[0])
    expect(store.getSnapshot(T0 + 2000)).toEqual(before)
    expect(() => store.registerWatch({ ...input, label: 'Changed' }, T0 + 2000)).toThrow(EventerOperationConflictError)
    expect(() => store.registerWatch({ ...input, operation_id: 'new' }, T0 + 2000)).toThrow(EventerValidationError)
    store.close()
  })

  it.each(['matched', 'timeout', 'silent'])('retains only the latest waking card binding after cleanup (%s)', mode => {
    const dir = mkdtempSync(join(tmpdir(), 'eventer-claims-'))
    dirs.push(dir)
    const dbPath = join(dir, 'claims.sqlite')
    const store = new EventerStore({ dbPath, closedWatchRetentionMs: 1000 })
    const db = new DatabaseSync(dbPath)
    const bind = (generation: string, at: number, operationId = generation) => {
      const { listener } = store.registerWatch({
        operation_id: operationId, label: generation,
        condition: mode === 'matched'
          ? { type: 'date_time', mode: 'at', at: iso(at + 1000), timezone: 'UTC' }
          : { type: 'next_occurrence', family: 'ci', event_type: 'job.done', filters: [] },
        lifetime: { kind: 'once_with_deadline', deadline_at: iso(at + 2000), notify_on_timeout: mode === 'timeout' },
        caller: { id: 'alpha', kind: 'mate', verification: 'proven' },
        action: { kind: 'wake_me', target_id: 'target:mate:alpha' }, target: targetMate('alpha'),
      }, at)
      db.prepare('UPDATE eventer_listeners SET card_binding_json = ? WHERE listener_id = ?').run(
        JSON.stringify({ card_id: 'card', card_key: 'DEMO-1', wait_generation: generation }), listener.listener_id,
      )
      return listener.listener_id
    }
    const cleanup = (at: number) => store.upsertSourceHealth({
      source_id: 'ci:runner', family: 'ci', provider: 'ci', health: 'ok', reason: null,
      last_observed_at: iso(at), last_success_at: iso(at), fresh_until: iso(at + 1000), journal_accounting: null,
    }, at)
    const first = bind('first', T0)
    const { deliveries } = store.processTicks(T0 + 2000)
    expect(deliveries).toHaveLength(mode === 'silent' ? 0 : 1)
    for (const delivery of deliveries) {
      store.recordDeliveryAttempt(delivery.delivery_id, {
        outcome: 'accepted', nextStatus: 'accepted', receipt_id: 'receipt', http_status: null,
        error: null, via: 'inbox', parked_reason: null, next_attempt_at_ms: null,
      }, T0 + 2100)
    }
    expect(store.isCardWaitClaimed('card', 'first')).toBe(mode !== 'silent')
    const cancelled = bind('first', T0 + 2200, 'cancelled')
    store.cancelListener(cancelled, { id: 'alpha', kind: 'mate', verification: 'proven' }, undefined, T0 + 2300)
    cleanup(T0 + 4000)
    expect(store.getListener(cancelled)).toBeNull()
    expect(store.listDeliveriesForListener(first)).toEqual([])
    expect(store.isCardWaitClaimed('card', 'first')).toBe(mode !== 'silent')
    bind('second', T0 + 5000)
    cleanup(T0 + 5100)
    expect(store.getListener(first)).toBeNull()
    expect(store.isCardWaitClaimed('card', 'first')).toBe(false)
    expect(store.isCardWaitClaimed('card', 'second')).toBe(true)
    db.close()
    store.close()
  })

  it.each([
    ['github:workflow-completion', 60_000, 180_000],
    ['github:workflow-deployment', 60_000, 180_000],
    ['guardian:lab:sample', 600_000, 720_000],
  ] as const)('ages %s across restart and streams expiry and repeat recovery once', (source_id, interval, lifetime) => {
    const dir = mkdtempSync(join(tmpdir(), 'eventer-freshness-'))
    dirs.push(dir)
    const dbPath = join(dir, 'events.sqlite')
    let store = new EventerStore({ dbPath })
    const report = (at: number) => store.ingestState({
      kind: 'state', event_id: iso(at), source_id, environment: 'lab', family: source_id.startsWith('github') ? 'github' : 'guardian',
      topic: 'tinstar.state.lab.sample', subject: { type: 'sample', id: 'sample' },
      observed_at: iso(at), fresh_until: iso(at + lifetime), freshness: 'fresh', revision: null,
      state: { online: true }, summary: 'The sample is online', evidence_pointer: null,
    }, at)
    report(T0)
    const deltas: EventerDelta[] = []
    const listen = () => store.subscribeDeltas(delta => deltas.push(eventerDeltaSchema.parse(delta)))
    listen()
    store.processTicks(T0 + interval)
    expect(deltas).toEqual([])
    expect(report(T0 + interval).entry).toBeNull()
    store.processTicks(T0 + lifetime + 1)
    expect(store.getCoverageSummary(T0 + lifetime + 1).sources[0]?.health).toBe('ok')
    store.close()
    const expired = T0 + interval + lifetime + 1
    store = new EventerStore({ dbPath })
    listen()
    const aged = source_id === 'github:workflow-completion'
      ? { source_id, health: 'unknown', reason: 'Reports only when a CI run finishes', last_success_at: iso(T0 + interval) }
      : { source_id, health: 'stale', reason: 'The source has not reported in time' }
    expect(store.getSnapshot(expired).coverage.sources[0]).toMatchObject(aged)
    store.processTicks(expired)
    store.processTicks(expired + 1)
    store.close()
    store = new EventerStore({ dbPath })
    listen()
    expect(store.getCoverageSummary(expired + 2).sources[0]).toMatchObject(aged)
    expect(report(expired + 3).entry).toBeNull()
    expect(store.getSnapshot(expired + 3).coverage.sources[0]).toMatchObject({ health: 'ok', reason: null })
    expect(deltas.flatMap(d => d.changes).filter(c => c.kind === 'source_health_changed')).toMatchObject([
      { source: { health: 'ok', fresh_until: iso(T0 + interval + lifetime) } },
      { source: aged },
      { source: { health: 'ok', reason: null } },
    ])
    store.close()
  })

  it.each(['replay', 'delayed tick'] as const)('keeps expired CI observations quiet on %s', mode => {
    const store = new EventerStore({ dbPath: ':memory:' })
    const deltas: EventerDelta[] = []
    store.subscribeDeltas(delta => deltas.push(delta))
    const deadline = T0 + 180_000
    store.ingestState({
      kind: 'state', event_id: 'ci-run', source_id: 'github:workflow-completion', environment: 'lab', family: 'github',
      topic: 'tinstar.state.lab.sample', subject: { type: 'sample', id: 'sample' },
      observed_at: iso(T0), fresh_until: iso(deadline), freshness: mode === 'replay' ? 'stale' : 'fresh',
      revision: null, state: { completed: true }, summary: 'Run finished', evidence_pointer: null,
    }, mode === 'replay' ? deadline : T0 - 1)
    store.processTicks(deadline)
    const quiet = { health: 'unknown', reason: 'Reports only when a CI run finishes', last_success_at: null }
    expect(store.getCoverageSummary(deadline).sources[0]).toMatchObject(quiet)
    expect(deltas.flatMap(d => d.changes).filter(c => c.kind === 'source_health_changed')).toMatchObject([
      { source: quiet },
    ])
    store.close()
  })

  it.each(['The source has not reported in time', 'State tinstar.state.lab.sample is stale',
    'State tinstar.state.lab.sample is fresh', 'Publisher reported stale data'])('handles persisted CI staleness from %s', reason => {
    const store = new EventerStore({ dbPath: ':memory:' })
    const source = {
      source_id: 'github:workflow-completion', provider: 'github', family: 'github', health: 'stale',
      reason, last_observed_at: iso(T0), last_success_at: iso(T0), fresh_until: iso(T0 + 180_000), journal_accounting: null,
    } as const
    store.upsertSourceHealth(source, T0)
    const expected = reason === 'Publisher reported stale data'
      ? source : { ...source, health: 'unknown', reason: 'Reports only when a CI run finishes' }
    expect(store.getSnapshot(T0 + 180_001).coverage.sources[0]).toMatchObject(expected)
    store.processTicks(T0 + 180_001)
    expect(store.getCoverageSummary(T0 + 180_001).sources[0]).toMatchObject(expected)
    store.close()
  })

  it('preserves a reported CI source failure after the observation expires', () => {
    const store = new EventerStore({ dbPath: ':memory:' })
    const failure = {
      source_id: 'github:workflow-completion', provider: 'github', family: 'github', health: 'unavailable',
      reason: 'Cannot read runs', last_observed_at: iso(T0), last_success_at: iso(T0 - 1000),
      fresh_until: iso(T0 + 180_000), journal_accounting: null,
    } as const
    store.upsertSourceHealth(failure, T0)
    store.processTicks(T0 + 180_001)
    expect(store.getCoverageSummary(T0 + 180_001).sources[0]).toMatchObject(failure)
    store.close()
  })

  it('keeps upstream mismatch counts independent of local publisher observations', () => {
    const store = new EventerStore({ dbPath: ':memory:' })
    const source = {
      source_id: 'team:upstream', provider: 'team', family: 'team', health: 'ok', reason: null,
      last_observed_at: iso(T0), last_success_at: iso(T0), fresh_until: null,
      journal_accounting: { from_position: 0, journal_position: 8, forwarded: 8, not_selected: 0, restricted: 0 },
    } as const
    const { gaps } = store.syncJournalAccounting([source], 10, T0)
    expect(gaps).toMatchObject([{ accounted_count: 8, expected_count: 10, missing_count: 2 }])
    const local = {
      ...source, source_id: 'publish:mate.alpha.sample.v1:fixture:one', provider: 'publish',
      journal_accounting: { ...source.journal_accounting, journal_position: 5, forwarded: 5 },
    }
    store.upsertSourceHealth(local, T0)
    expect(store.getCoverageSummary(T0).gaps).toEqual(gaps)
    store.upsertSourceHealth({ ...local, health: 'stale' }, T0)
    expect(store.getCoverageSummary(T0).gaps).toMatchObject([...gaps, { source_id: local.source_id, reason: 'source_stale' }])
    store.close()
  })

  it('keeps the state deadline when journal accounting repeats the same successful poll', () => {
    const store = new EventerStore({ dbPath: ':memory:' })
    const report = {
      source_id: 'guardian:lab:sample', provider: 'guardian', family: 'guardian', health: 'ok', reason: null,
      last_observed_at: iso(T0), last_success_at: iso(T0), fresh_until: null,
      journal_accounting: { from_position: 0, journal_position: 1, forwarded: 1, not_selected: 0, restricted: 0 },
    } as const
    store.upsertSourceHealth({ ...report, fresh_until: iso(T0 + 1000) }, T0)
    store.syncJournalAccounting([report], 1, T0 + 500)
    store.processTicks(T0 + 1001)
    expect(store.syncJournalAccounting([report], 1, T0 + 2000)).toMatchObject({
      status: 'coverage_gap', gaps: [{ source_id: report.source_id, reason: 'source_stale' }],
    })
    expect(store.getCoverageSummary(T0 + 2000).sources[0]).toMatchObject({ health: 'stale', fresh_until: iso(T0 + 1000) })
    store.close()
  })

  it('leaves never-reporting sources and sources without a deadline alone', () => {
    const store = new EventerStore({ dbPath: ':memory:' })
    const quiet = {
      source_id: 'ci:quiet', provider: 'ci', family: 'ci', health: 'unknown', reason: null,
      last_observed_at: null, last_success_at: null, fresh_until: iso(T0), journal_accounting: null,
    } as const
    const untimed = { ...quiet, source_id: 'ci:untimed', health: 'ok', fresh_until: null } as const
    store.upsertSourceHealth(quiet, T0)
    store.upsertSourceHealth(untimed, T0)
    store.processTicks(T0 + 1)
    expect(store.getCoverageSummary(T0 + 1).sources).toEqual([quiet, untimed])
    store.close()
  })

  function scanFrame(at: number, health: string, reason = 'Read failed') {
    const topic = 'tinstar.coordinator.workflow.scan'
    const frame = normalizeIncomingEvent(topic, {
      schema: 'tinstar.state.v1', topic, event_id: topic + at, source_id: 'github:workflow-completion',
      observed_at: iso(at), fresh_until: iso(at + 180_000), state: { health, reason },
    }, iso(at))
    if (frame?.kind !== 'state') throw new Error('Expected workflow scan')
    return frame
  }

  it('accepts one interval of CI scan clock skew and respects the original expiry', () => {
    const store = new EventerStore({ dbPath: ':memory:' })
    store.ingestState(scanFrame(T0 + 60_000, 'ok'), T0)
    store.ingestState(scanFrame(T0 + 60_001, 'unavailable'), T0)
    expect(store.getCoverageSummary(T0).sources[0]).toMatchObject({
      health: 'ok', last_observed_at: iso(T0 + 60_000), fresh_until: iso(T0 + 240_000),
    })
    expect(store.getCoverageSummary(T0 + 240_001).sources[0]?.health).toBe('stale')
    store.close()
  })

  it('keeps only trimmed CI scan reasons within the source health limit', () => {
    const store = new EventerStore({ dbPath: ':memory:' })
    for (const [index, reason] of ['  Read failed  ', '   ', 'x'.repeat(4001)].entries()) {
      store.ingestState(scanFrame(T0 + index, 'partial', reason), T0 + index)
      expect(store.getCoverageSummary(T0 + index).sources[0]?.reason)
        .toBe(index === 0 ? 'Read failed' : 'Could not read all CI runs')
    }
    store.close()
  })

  it.each([180_002, 190_000])('streams CI scan expiry once with a future run at tick %i', tick => {
    const store = new EventerStore({ dbPath: ':memory:' })
    store.ingestState(scanFrame(T0, 'ok'), T0)
    const deltas: EventerDelta[] = []
    store.subscribeDeltas(delta => deltas.push(eventerDeltaSchema.parse(delta)))
    const topic = `tinstar.coordinator.workflow.${'a'.repeat(64)}.42.1`
    const run = normalizeIncomingEvent(topic, {
      schema: 'tinstar.state.v1', topic, event_id: 'future-run', source_id: 'github:workflow-completion',
      observed_at: iso(T0 + 190_000), fresh_until: iso(T0 + 370_000), state: { conclusion: 'success' },
    }, iso(T0 + 180_001))
    if (run?.kind !== 'state') throw new Error('Expected workflow run')
    store.ingestState(run, T0 + 180_001)
    store.processTicks(T0 + tick)
    store.processTicks(T0 + 190_001)
    expect(deltas.flatMap(d => d.changes).filter(c => c.kind === 'source_health_changed')).toMatchObject([
      { source: { source_id: 'github:workflow-completion', health: 'stale' } },
    ])
    store.close()
  })

  function armMissingCiWatch(store: EventerStore) {
    return store.registerWatch({
      operation_id: 'absence', label: 'Missing CI event',
      condition: { type: 'missing_expected_event', family: 'github', event_type: 'heartbeat',
        filters: [{ field: 'source_id', op: 'eq', value: 'github:workflow-completion' }], window_ms: 9000,
        deadline_at: iso(T0 + 10_000), require_complete_coverage: true },
      lifetime: { kind: 'once' },
      action: { kind: 'wake_me', target_id: 'target:mate:alpha', message: 'Absent' },
      caller: { id: 'alpha', kind: 'mate', verification: 'proven' },
      target: targetMate('alpha'),
    }, T0 + 1000)
  }

  describe.each(['stream', 'journal'])('CI scan recovery via %s', path => {
    it.each(['unavailable', 'partial', 'unknown', 'absent', 'run only', 'ok'])('preserves coverage at registration (%s)', initial => {
      const store = new EventerStore({ dbPath: ':memory:' })
      const source_id = 'github:workflow-completion'
      if (initial === 'run only') {
        const topic = `tinstar.coordinator.workflow.${'a'.repeat(64)}.42.1`
        const run = normalizeIncomingEvent(topic, {
          schema: 'tinstar.state.v1', topic, event_id: 'finished-run', source_id,
          observed_at: iso(T0), fresh_until: iso(T0 + 180_000), state: { conclusion: 'success' },
        }, iso(T0))
        if (run?.kind !== 'state') throw new Error('Expected workflow run')
        store.ingestState(run, T0)
      } else if (initial === 'unknown') {
        store.upsertSourceHealth({
          source_id, provider: 'github', family: 'github', health: 'unknown', reason: 'Scan pending',
          last_observed_at: null, last_success_at: null, fresh_until: null, journal_accounting: null,
        }, T0)
      } else if (initial !== 'absent') {
        store.ingestState(scanFrame(T0, initial), T0)
      }
      const { listener } = armMissingCiWatch(store)
      expect(listener.status).toBe('armed')
      const at = T0 + 4000
      if (path === 'stream') {
        store.ingestState(scanFrame(at, 'ok'), at)
      } else {
        const result = store.syncJournalAccounting([{
          source_id, provider: 'github', family: 'github', workflow_scan: true, health: 'ok', reason: null,
          last_observed_at: iso(at), last_success_at: iso(at), fresh_until: iso(at + 180_000),
          journal_accounting: { from_position: 0, journal_position: 1, forwarded: 1, not_selected: 0, restricted: 0 },
        }], 1, at)
        expect(result.status).toBe('complete')
      }
      expect(store.getCoverageSummary(at).sources[0]).toMatchObject({ workflow_scan: true, health: 'ok', last_success_at: iso(at) })
      expect(store.processTicks(T0 + 11_000).deliveries).toHaveLength(initial === 'ok' ? 1 : 0)
      if (initial !== 'ok') expect(store.getListener(listener.listener_id)?.status_reason).toMatch(/^Unknown because/)
      store.close()
    })
  })

  it.each(['run only', 'ok', 'partial', 'unavailable', 'expired', 'late failure', 'overlap', 'recovered', 'expired before window'])('requires scan coverage for missing CI events (%s)', mode => {
    const store = new EventerStore({ dbPath: ':memory:' })
    const source_id = 'github:workflow-completion'
    const send = (topic: string, at: number, state: Record<string, string>, ttl = 180_000) => {
      const frame = normalizeIncomingEvent(topic, {
        schema: 'tinstar.state.v1', topic, event_id: topic + at, source_id,
        observed_at: iso(at), fresh_until: iso(at + ttl), state,
      }, iso(at))
      if (frame?.kind !== 'state') throw new Error('Expected workflow state')
      return store.ingestState(frame, at)
    }
    const scan = 'tinstar.coordinator.workflow.scan'
    const run = `tinstar.coordinator.workflow.${'a'.repeat(64)}.42.1`
    const failure = mode === 'partial' || mode === 'unavailable'
    if (mode !== 'run only') {
      expect(send(scan, T0, failure ? { health: mode, reason: 'Read failed' } : { health: 'ok' },
        mode === 'expired' ? 5000 : 180_000).entry).toBeNull()
    }
    send(run, T0 + 1, { conclusion: 'success' })
    const health = (at: number) => store.getCoverageSummary(at).sources[0]
    if (failure) expect(health(T0 + 1)).toMatchObject({ health: mode, reason: 'Read failed' })
    else expect(health(T0 + 1)?.health).toBe('ok')
    const { listener } = armMissingCiWatch(store)
    const gap = mode === 'late failure' || mode === 'overlap'
    const covered = mode === 'ok' || mode === 'recovered' || mode === 'expired before window'
    if (gap || mode === 'recovered' || mode === 'expired before window') {
      const recovery = mode === 'recovered' ? T0 + 1000 : T0 + 4000
      store.ingestState(scanFrame(recovery, 'ok'), recovery)
      const late = scanFrame(T0 + (mode === 'late failure' ? 2000 : 500), 'unavailable')
      if (mode === 'expired before window') late.fresh_until = iso(T0 + 1000)
      expect(store.ingestState(late, T0 + 5000).duplicate).toBe(false)
      expect(store.ingestState(late, T0 + 6000).duplicate).toBe(true)
      expect(health(T0 + 6000)).toMatchObject({ health: 'ok', last_observed_at: iso(recovery) })
    }
    expect(store.processTicks(T0 + 11_000).deliveries).toHaveLength(covered ? 1 : 0)
    if (gap) expect(store.getListener(listener.listener_id)?.status_reason).toMatch(/^Unknown because/)
    expect(health(T0 + 185_000)?.health).toBe(failure ? mode : mode === 'run only' ? 'unknown' : 'stale')
    store.close()
  })

  it.each(['pause', 'stale', 'unavailable', 'accounting', 'late gap', 'expired', 'recovery with tick', 'recovery without tick', 'quiet CI recovery', 'boundary', 'healthy'])('checks absence coverage through %s', mode => {
    const store = new EventerStore({ dbPath: ':memory:' })
    const source = {
      source_id: mode === 'quiet CI recovery' ? 'github:workflow-completion' : 'ci:runner',
      provider: 'ci', family: 'ci' as const, health: 'ok' as const,
      reason: null, last_observed_at: iso(T0), last_success_at: iso(T0), fresh_until: iso(T0 + (mode === 'expired' ? 11_999 : mode === 'boundary' ? 12_000 : 20_000)),
      journal_accounting: { from_position: 0, journal_position: 1, forwarded: 1, not_selected: 0, restricted: 0 },
    }
    const recovers = mode === 'recovery with tick' || mode === 'recovery without tick' || mode === 'quiet CI recovery'
    store.syncJournalAccounting([recovers ? { ...source, fresh_until: iso(T0 + 1000) } : source], 1, T0)
    const { listener } = store.registerWatch({
      operation_id: 'absence', label: 'Missing heartbeat',
      condition: { type: 'missing_expected_event', family: 'ci', event_type: 'heartbeat', filters: [], window_ms: 10_000, deadline_at: iso(T0 + 10_000), require_complete_coverage: true },
      lifetime: { kind: 'once' },
      action: { kind: 'wake_me', target_id: 'target:mate:alpha', message: 'Absent' },
      caller: { id: 'alpha', kind: 'mate', verification: 'proven' },
      target: targetMate('alpha'),
    }, T0)
    if (mode === 'recovery with tick') store.processTicks(T0 + 2000)
    if (mode === 'pause') {
      store.pauseListener(listener.listener_id, listener.caller, undefined, T0 + 1000)
      store.resumeListener(listener.listener_id, listener.caller, T0 + 2000)
    }
    if (mode === 'stale') store.syncJournalAccounting([{ ...source, health: 'stale' }], 1, T0 + 1000)
    if (mode === 'unavailable') store.upsertSourceHealth({ ...source, health: 'unavailable' }, T0 + 1000)
    if (mode === 'accounting') store.syncJournalAccounting([source], 2, T0 + 1000)
    store.syncJournalAccounting([source], 1, T0 + 3000)
    if (mode === 'late gap') store.recordCoverageGap({
      gap_id: 'gap:late', source_id: null, reason: 'dropped_events', expected_count: 1, accounted_count: 0,
      missing_count: 1, from_cursor: null, to_cursor: null, detected_at: iso(T0 + 11_000), detail: 'Gap during catch-up',
    }, T0 + 11_000)
    expect(store.processTicks(T0 + 12_000).deliveries).toHaveLength(mode === 'healthy' || mode === 'boundary' ? 1 : 0)
    if (recovers || mode === 'expired') expect(store.getListener(listener.listener_id)?.status_reason).toMatch(/^Unknown because/)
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

    expect(store.getHistory({ after: 'ev:seq:0' }, now).status).toBe('expired_cursor')
    const ret = store.getRetention()
    const paged = store.getHistory({ limit: 2 }, now)
    const parsedPage = eventerHistoryResumeSchema.parse(paged)
    expect(parsedPage.status).toBe('ok')
    if (parsedPage.status === 'ok') {
      expect(parsedPage.entries[0]?.cursor).toBe(ret.oldest_cursor)
      expect(parsedPage.entries).toHaveLength(2)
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

    const updatedJournal = new Journal(journalPath)
    updatedJournal.registerSources([{ provider: 'ci', source_id: 'ci:quiet', home_path: null }], { reconcile: true })
    syncFromLocalJournal(b9Store, journalPath, 'test-relay', now + 2000)
    expect(b9Store.getCoverageSummary()).toMatchObject({ status: 'complete', gaps: [], sources: [{ source_id: 'ci:quiet' }] })
    updatedJournal.registerSources([], { reconcile: true })
    syncFromLocalJournal(b9Store, journalPath, 'test-relay', now + 3000)
    expect(b9Store.getCoverageSummary()).toMatchObject({ status: 'complete', gaps: [], sources: [] })
    updatedJournal.db.exec("UPDATE jetstream_relay_source_accounting SET forwarded = 0 WHERE source_id = 'ci:active'")
    syncFromLocalJournal(b9Store, journalPath, 'test-relay', now + 4000)
    expect(b9Store.getCoverageSummary().gaps).toMatchObject([
      { source_id: 'ci:active', reason: 'dropped_events', expected_count: 1, accounted_count: 0, missing_count: 1 },
    ])
    updatedJournal.close()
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

  it('E24-E26: infers environment across all real publisher shapes without gaps, distinguishes StreamNotFound from timeouts/permission errors, and preserves stream gaps across accounting runs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eventer-e-fixes-'))
    dirs.push(dir)
    const now = T0
    const nowIso = iso(now)
    const freshIso = iso(now + 120_000)
    const store = new EventerStore({ dbPath: join(dir, 'eventer-e.sqlite'), maxStreamGaps: 2, now: () => now })

    // E24: Build real-shaped events across all publishers (using publisher exports where available)
    const fmSources = sourcesFor({ id: 'mate-alpha', path: '/srv/example-mates/mate-alpha', mode: 'live' })
    const fmTaskSrc = fmSources.find(s => s.type === 'task')!
    const fmWorkerSrc = fmSources.find(s => s.type === 'worker')!
    const floorSha = 'a'.repeat(40)
    const floorObs = parseFloorAudit(JSON.stringify({ action: 'floor-deployment', time: nowIso, newSha: floorSha, id: `floor:${floorSha}` }), { target: 'demo-host' })[0]!
    const floorDiff = deploymentDiff({ revision: 'b'.repeat(40) }, { revision: floorSha }).changes[0]!
    const gSrc = guardianSource({ serial: 'G-DEMO-1' })

    const publisherPayloads: Array<{ subject: string; payload: Record<string, unknown>; expectedEnv: string }> = [
      // 1 & 2. Jira facts without mode -> prod
      {
        subject: 'tinstar.fact.jira.ticket.tsw-1',
        expectedEnv: 'prod',
        payload: {
          schema: 'event-publisher.event.v1',
          event_id: 'e24-jira-comment',
          event_type: 'ticket.comment.created',
          source: { provider: 'jira', source_id: 'jira:cloud:demo:project:10001' },
          subject: { type: 'ticket', id: 'jira:ticket:demo:1' },
          observed_at: nowIso,
          occurred_at: nowIso,
          evidence: { source_reference: { issue_id: '1', issue_key: 'DEMO-1', comment_id: 'c1', comment_visibility_restricted: false } },
        },
      },
      {
        subject: 'tinstar.fact.jira.ticket.tsw-2',
        expectedEnv: 'prod',
        payload: {
          schema: 'event-publisher.event.v1',
          event_id: 'e24-jira-status',
          event_type: 'ticket.status.changed',
          source: { provider: 'jira', source_id: 'jira:cloud:demo:project:10001' },
          subject: { type: 'ticket', id: 'jira:ticket:demo:2' },
          observed_at: nowIso,
          occurred_at: nowIso,
          change: { field: 'status', before: 'In Progress', after: 'Done' },
          evidence: { source_reference: { issue_id: '2', issue_key: 'DEMO-2' } },
        },
      },
      // 3. Jira ticket state observation without mode -> prod
      {
        subject: `tinstar.state.jira.ticket.${subjectToken('jira:ticket:demo:3')}`,
        expectedEnv: 'prod',
        payload: {
          schema: 'tinstar.state.v1',
          kind: 'state',
          event_id: 'e24-jira-state',
          topic: `tinstar.state.jira.ticket.${subjectToken('jira:ticket:demo:3')}`,
          source_id: 'jira:ticket:demo:project:10001',
          observed_at: nowIso,
          fresh_until: freshIso,
          revision: 1,
          state: { status: 'In Progress' },
        },
      },
      // 4. GitHub workflow state observation (bare frame) -> prod
      {
        subject: 'tinstar.state.github.workflow.demo_repo.ci_yml.main',
        expectedEnv: 'prod',
        payload: {
          schema: 'tinstar.state.v1',
          kind: 'state',
          event_id: 'e24-workflow-state',
          topic: 'tinstar.state.github.workflow.demo_repo.ci_yml.main',
          source_id: 'github:workflow-completion',
          observed_at: nowIso,
          fresh_until: freshIso,
          state: { conclusion: 'success' },
        },
      },
      // 5. Release state observation (publisher source & .prod. topic) -> prod
      {
        subject: 'tinstar.state.release.cmsandbox.prod',
        expectedEnv: 'prod',
        payload: {
          schema: 'tinstar.state.v1',
          kind: 'state',
          event_id: 'e24-release-state',
          topic: 'tinstar.state.release.cmsandbox.prod',
          source_id: String(releaseStateSource.source_id),
          observed_at: nowIso,
          fresh_until: freshIso,
          state: { version: 'v1.0.0' },
        },
      },
      // 6. GitHub tag.pushed (mode: live) -> prod
      {
        subject: factTopic({ source: tagSource, subject: { type: 'tag', id: 'tag-1' } }),
        expectedEnv: 'prod',
        payload: {
          schema: 'event-publisher.event.v1',
          event_id: 'e24-tag-pushed',
          event_type: 'tag.pushed',
          source: { provider: tagSource.provider, source_id: tagSource.source_id, mode: tagSource.mode },
          subject: { type: 'tag', id: 'github:tag:acme/app:v1.0.0' },
          observed_at: nowIso,
          occurred_at: nowIso,
          change: { field: 'sha', before: null, after: floorSha },
          evidence: { source_reference: { repo: 'acme/app', tag: 'v1.0.0' } },
        },
      },
      // 7. GitHub pr.checks.observed (mode: live) -> prod
      {
        subject: 'tinstar.fact.github.pr.pr-1',
        expectedEnv: 'prod',
        payload: {
          schema: 'event-publisher.event.v1',
          event_id: 'e24-pr-checks',
          event_type: 'pr.checks.observed',
          source: { provider: githubSource.provider, source_id: githubSource.source_id, mode: githubSource.mode },
          subject: { type: 'pr', id: 'https://github.com/acme/app/pull/1' },
          observed_at: nowIso,
          change: { after: { state: 'passed' } },
          evidence: { source_reference: { repository: 'acme/app', number: 1 } },
        },
      },
      // 8 & 9. Firstmate worker.current_state.changed & task.state.changed (mode: live) -> prod
      {
        subject: 'tinstar.fact.firstmate.worker.w1',
        expectedEnv: 'prod',
        payload: {
          schema: 'event-publisher.event.v1',
          event_id: 'e24-worker-state',
          event_type: 'worker.current_state.changed',
          source: { provider: 'firstmate', source_id: fmWorkerSrc.source_id, mode: fmWorkerSrc.mode },
          subject: { type: 'worker', id: 'worker:mate-alpha:1' },
          observed_at: nowIso,
          change: { field: 'current_state', before: 'idle', after: 'working' },
          evidence: { source_reference: { spawn_gen: 'g1' } },
        },
      },
      {
        subject: 'tinstar.fact.firstmate.task.t1',
        expectedEnv: 'prod',
        payload: {
          schema: 'event-publisher.event.v1',
          event_id: 'e24-task-state',
          event_type: 'task.state.changed',
          source: { provider: 'firstmate', source_id: fmTaskSrc.source_id, mode: fmTaskSrc.mode },
          subject: { type: 'task', id: 'task:mate-alpha:t1' },
          observed_at: nowIso,
          change: { field: 'state', before: 'open', after: 'done' },
          evidence: { source_reference: { task_id: 't1' } },
        },
      },
      // 10. Floor deployment.revision.changed -> prod
      {
        subject: 'tinstar.fact.deployment.deployment.floor',
        expectedEnv: 'prod',
        payload: {
          schema: 'event-publisher.event.v1',
          event_id: 'e24-deploy-floor',
          event_type: String(floorDiff.event_type),
          source: { provider: 'deployment', source_id: 'deployment:demo-host', mode: 'live' },
          subject: { type: 'deployment', id: floorObs.id },
          observed_at: nowIso,
          occurred_at: floorObs.occurredAt,
          fields: floorObs.fields,
          change: floorDiff.change,
          evidence: floorObs.evidence,
        },
      },
      // 11. Guardian state with explicit lab environment -> lab
      {
        subject: 'tinstar.state.guardian.G-DEMO-1',
        expectedEnv: 'lab',
        payload: {
          schema: 'tinstar.state.v1',
          kind: 'state',
          event_id: 'e24-guardian-lab',
          topic: 'tinstar.state.guardian.G-DEMO-1',
          source_id: String(gSrc.source_id),
          observed_at: nowIso,
          fresh_until: freshIso,
          revision: 1,
          state: { online: true },
          evidence: { source_reference: { environment: 'lab', serial: 'G-DEMO-1' } },
        },
      },
    ]

    for (let i = 0; i < publisherPayloads.length; i++) {
      const item = publisherPayloads[i]!
      const normalized = normalizeIncomingEvent(item.subject, item.payload, nowIso)
      expect(normalized).not.toBeNull()
      expect(normalized?.environment).toBe(item.expectedEnv)
      const outcome = await processStreamMessage('TINSTAR_FACTS', {
        subject: item.subject,
        seq: i + 1,
        info: { deliveryCount: 1 },
        json: () => item.payload,
        async ackAck() { return true },
        nak() {},
      }, store, now)
      expect(outcome).toBe('ingested')
    }
    // Whole batch leaves ZERO gaps
    expect(store.getSnapshot(now).coverage.gaps).toEqual([])

    // Guardian state with environment named in source_id (e.g. guardian:lab:<serial>) is accepted with that environment,
    // while bare guardian / unknown environment / unknown deployment without env or topic or floor remain refused
    const guardianBySourceId = normalizeIncomingEvent('tinstar.state.guardian.G-DEMO-1', {
      schema: 'tinstar.state.v1',
      kind: 'state',
      event_id: 'e24-guardian-source-env',
      topic: 'tinstar.state.guardian.G-DEMO-1',
      source_id: String(gSrc.source_id),
      observed_at: nowIso,
      fresh_until: freshIso,
      state: { online: true },
    }, nowIso)
    expect(guardianBySourceId).toMatchObject({
      kind: 'state',
      environment: 'lab',
      summary: 'Gateway G-DEMO-1 is online',
    })
    expect(normalizeIncomingEvent('tinstar.state.guardian.G-DEMO-1', {
      schema: 'tinstar.state.v1',
      kind: 'state',
      event_id: 'e24-guardian-no-env',
      topic: 'tinstar.state.guardian.G-DEMO-1',
      source_id: 'guardian:G-DEMO-1',
      observed_at: nowIso,
      fresh_until: freshIso,
      state: { online: true },
    }, nowIso)).toBeNull()
    expect(normalizeIncomingEvent('tinstar.state.guardian.G-DEMO-1', {
      schema: 'tinstar.state.v1',
      kind: 'state',
      event_id: 'e24-guardian-unknown-env',
      topic: 'tinstar.state.guardian.G-DEMO-1',
      source_id: 'guardian:mars:G-DEMO-1',
      observed_at: nowIso,
      fresh_until: freshIso,
      state: { online: true },
    }, nowIso)).toBeNull()
    expect(normalizeIncomingEvent('tinstar.fact.deployment.unknown', {
      schema: 'event-publisher.event.v1',
      event_id: 'e24-deploy-no-env',
      event_type: 'deployment.revision.changed',
      source: { provider: 'deployment', source_id: 'deployment:other', mode: 'live' },
      subject: { type: 'deployment', id: 'other' },
      observed_at: nowIso,
    }, nowIso)).toBeNull()

    // E25: probeBrokerStreams removes StreamNotFoundError, keeps timeout/permission errors as disconnected & retries -> waiting then unknown
    const catchupNotFound = new Map<StreamCategory, StreamConsumerCatchup>([
      ['facts', { stream: 'TINSTAR_FACTS', connected: false, caughtUp: false, caughtUpAtMs: null, disconnectedSinceMs: now, reason: null }],
      ['workflows', { stream: 'TINSTAR_WORKFLOW_STATES', connected: false, caughtUp: false, caughtUpAtMs: null, disconnectedSinceMs: now, reason: null }],
    ])
    const activeFeeds = await probeBrokerStreams({
      async info(stream) {
        if (stream === 'TINSTAR_WORKFLOW_STATES') {
          throw new JetStreamApiError({ code: 404, err_code: JetStreamApiCodes.StreamNotFound, description: 'stream not found' })
        }
        return {}
      },
    }, [
      { category: 'facts', stream: 'TINSTAR_FACTS', durable: 'eventer-facts', filter: 'tinstar.fact.>' },
      { category: 'workflows', stream: 'TINSTAR_WORKFLOW_STATES', durable: 'eventer-workflows', filter: 'workflow.state.>' },
    ], catchupNotFound, now)
    expect(activeFeeds.map(f => f.stream)).toEqual(['TINSTAR_FACTS'])
    expect(catchupNotFound.has('workflows')).toBe(false)

    const catchupError = new Map<StreamCategory, StreamConsumerCatchup>([
      ['facts', { stream: 'TINSTAR_FACTS', connected: true, caughtUp: true, caughtUpAtMs: now, disconnectedSinceMs: null, reason: null }],
    ])
    await expect(probeBrokerStreams({
      async info() { throw new Error('Permissions Violation for $JS.API.STREAM.INFO.TINSTAR_FACTS') },
    }, [
      { category: 'facts', stream: 'TINSTAR_FACTS', durable: 'eventer-facts', filter: 'tinstar.fact.>' },
    ], catchupError, now)).rejects.toThrow(/Permissions Violation/)
    expect(catchupError.get('facts')?.connected).toBe(false)
    expect(catchupError.get('facts')?.reason).toMatch(/Permissions Violation/)

    const e25Reg = store.registerWatch({
      operation_id: 'op-e25-missing',
      label: 'E25 stream unreachable wait',
      condition: { type: 'missing_expected_event', family: 'ci', event_type: 'hb', filters: [], window_ms: 10_000, deadline_at: iso(now + 10_000), require_complete_coverage: true },
      lifetime: { kind: 'once' },
      action: { kind: 'wake_me', target_id: 'target:mate:mate-alpha', message: 'Missing hb' },
      caller: { id: 'mate-alpha', kind: 'mate', verification: 'proven' },
      target: targetMate('mate-alpha'),
    }, now)
    const e25Watch: StoredWatch = {
      listener: e25Reg.listener,
      armed_at_ms: now,
      armed_after_seq: 0,
      progress: createInitialProgress(),
      due_at_ms: now + 10_000,
    }
    const waitDecision = evaluateWatch(e25Watch, {
      kind: 'tick',
      currentStates: new Map(),
      sourceHealth: new Map([['ci:hb', {
        source_id: 'ci:hb', provider: 'ci', family: 'ci', health: 'ok', reason: null,
        last_observed_at: iso(now + 10_000), last_success_at: iso(now + 10_000), fresh_until: null, journal_accounting: null,
      }]]),
      coverageGaps: [],
      catchup: { graceMs: 30_000, streams: catchupError },
    }, now + 10_000)
    expect(waitDecision.nextStatus).toBe('armed')
    const unknownDecision = evaluateWatch(e25Watch, {
      kind: 'tick',
      currentStates: new Map(),
      sourceHealth: new Map([['ci:hb', {
        source_id: 'ci:hb', provider: 'ci', family: 'ci', health: 'ok', reason: null,
        last_observed_at: iso(now + 50_000), last_success_at: iso(now + 50_000), fresh_until: null, journal_accounting: null,
      }]]),
      coverageGaps: [],
      catchup: { graceMs: 30_000, streams: catchupError },
    }, now + 40_001)
    expect(unknownDecision.nextStatus).toBe('expired')
    expect(unknownDecision.outcome?.result).toBe('unknown')

    // E26: Stream gaps survive clean accounting runs and keep missing_expected_event honest (unknown)
    await processStreamMessage('TINSTAR_FACTS', {
      subject: 'tinstar.fact.ci.corrupt',
      seq: 501,
      info: { deliveryCount: 1 },
      json() { throw new SyntaxError('bad json') },
      async ackAck() { return true },
      nak() {},
    }, store, now + 5_000)

    // Clean accounting sync with 0 accounting gaps must NOT wipe out gap:stream:TINSTAR_FACTS:501
    store.syncJournalAccounting([{
      source_id: 'ci:runner',
      provider: 'ci',
      family: 'ci',
      health: 'ok',
      reason: null,
      last_observed_at: iso(now + 10_000),
      last_success_at: iso(now + 10_000),
      fresh_until: null,
      journal_accounting: { from_position: 0, journal_position: 1, forwarded: 1, not_selected: 0, restricted: 0 },
    }], 1, now + 6_000)
    expect(store.getSnapshot(now + 6_000).coverage.gaps.some(g => g.gap_id === 'gap:stream:TINSTAR_FACTS:501')).toBe(true)

    const e26Tick = store.processTicks(now + 10_000)
    const e26Listener = store.getListener(e25Reg.listener.listener_id)
    expect(e26Listener?.status).toBe('expired')
    expect(e26Listener?.status_reason).toMatch(/Unknown because/i)
    expect(e26Tick.deliveries).toHaveLength(0)

    // E26 limit: exceeding maxStreamGaps (2) records gap:stream:evicted-before floor so overlapping window still reports unknown
    await processStreamMessage('TINSTAR_FACTS', {
      subject: 'tinstar.fact.ci.corrupt2',
      seq: 502,
      info: { deliveryCount: 1 },
      json() { throw new SyntaxError('bad json 2') },
      async ackAck() { return true },
      nak() {},
    }, store, now + 11_000)
    await processStreamMessage('TINSTAR_FACTS', {
      subject: 'tinstar.fact.ci.corrupt3',
      seq: 503,
      info: { deliveryCount: 1 },
      json() { throw new SyntaxError('bad json 3') },
      async ackAck() { return true },
      nak() {},
    }, store, now + 12_000)
    const floorGap = store.getSnapshot(now + 12_000).coverage.gaps.find(g => g.gap_id === 'gap:stream:evicted-before')
    expect(floorGap?.reason).toBe('history_evicted')

    // Point 27: real deployment.revision.changed emitted by observeDeploymentEndpoint (no floor field) is accepted as prod,
    // while other deployment events without environment remain refused.
    const depJournal = new Journal(join(dir, 'deploy-journal.sqlite'))
    depJournal.registerSources([{ provider: 'deployment', source_id: deploymentSource.source_id, home_path: null }])
    const sha1 = '1'.repeat(40)
    const sha2 = '2'.repeat(40)
    let depNow = now
    await observeDeploymentEndpoint(depJournal, undefined, {
      fetchEndpoint: async () => Response.json({ ok: true, data: { sha: sha1 } }),
      now: () => { depNow += 100; return new Date(depNow) },
    })
    await observeDeploymentEndpoint(depJournal, undefined, {
      fetchEndpoint: async () => Response.json({ ok: true, data: { sha: sha2 } }),
      now: () => { depNow += 1000; return new Date(depNow) },
    })
    const depRevEvent = depJournal.events().find(e => e.event_type === 'deployment.revision.changed')!
    depJournal.close()
    expect(depRevEvent).toBeDefined()
    const normalizedDeploy = normalizeIncomingEvent(factTopic(depRevEvent), depRevEvent, iso(depNow))
    expect(normalizedDeploy).not.toBeNull()
    expect(normalizedDeploy?.kind).toBe('fact')
    expect(normalizedDeploy?.environment).toBe('prod')

    //Non-/api/deployment deployment event or deployment.gate_failed without env still refused
    expect(normalizeIncomingEvent('tinstar.fact.deployment.other', {
      schema: 'event-publisher.event.v1',
      event_id: 'e27-other-deploy-endpoint',
      event_type: 'deployment.revision.changed',
      source: { provider: 'deployment', source_id: 'deployment:other', mode: 'live' },
      subject: { type: 'deployment', id: 'other' },
      observed_at: nowIso,
      change: { field: 'revision', before: sha1, after: sha2 },
      evidence: { source_reference: { endpoint: 'http://127.0.0.1:9999/other' } },
    }, iso(depNow))).toBeNull()
    expect(normalizeIncomingEvent('tinstar.fact.deployment.gate', {
      schema: 'event-publisher.event.v1',
      event_id: 'e27-other-deploy-type',
      event_type: 'deployment.gate_failed',
      source: { provider: 'deployment', source_id: 'deployment:other', mode: 'live' },
      subject: { type: 'deployment', id: 'other' },
      observed_at: nowIso,
      evidence: { source_reference: { endpoint: 'http://127.0.0.1:5281/api/deployment' } },
    }, iso(depNow))).toBeNull()

    store.close()
  })

  it.each(['register', 'resume', 'tick'])('records a suppressed observation once when matched on %s', path => {
    const store = new EventerStore({ dbPath: ':memory:', now: () => T0 })
    const topic = 'tinstar.state.lab.bench'
    const watch: WatchRegistrationInput = {
      operation_id: 'bench-watch',
      label: 'Bench calibrated',
      condition: { type: 'current_state', topic, filters: [{ field: 'calibrated', op: 'eq', value: true }] },
      lifetime: { kind: 'once' },
      action: { kind: 'wake_me', target_id: 'target:mate:mate-alpha', message: 'Calibrated' },
      caller: { id: 'mate-alpha', kind: 'mate', verification: 'proven' },
      target: targetMate(),
    }
    const first = {
      kind: 'state', event_id: 'first', topic, source_id: 'lab:bench', environment: 'lab',
      family: 'resource', subject: { type: 'bench', id: 'bench' }, observed_at: iso(T0 - 2000),
      fresh_until: iso(T0 - 1000), freshness: 'stale', revision: 1, state: { calibrated: true },
      summary: 'Bench calibrated', evidence_pointer: null,
    } as const
    store.ingestState(first, T0)
    const listener = path === 'register' ? null : store.registerWatch(watch, T0).listener
    if (listener && path === 'resume') store.pauseListener(listener.listener_id, watch.caller, undefined, T0)
    const repeat = {
      ...first, event_id: 'repeat', observed_at: iso(T0 + 1000), fresh_until: iso(T0 + 60000),
      freshness: 'fresh' as const, revision: 2,
    }
    const now = T0 + 1000
    expect(store.ingestState(repeat, path === 'tick' ? T0 : now).entry).toBeNull()
    const deltas: EventerDelta[] = []
    store.subscribeDeltas(delta => deltas.push(eventerDeltaSchema.parse(delta)))
    const delivery = path === 'tick' ? store.processTicks(now).deliveries[0]
      : listener ? store.resumeListener(listener.listener_id, watch.caller, now).delivery
        : store.registerWatch(watch, now).delivery
    expect(delivery?.match_event_id).toBe(repeat.event_id)
    const entry = store.inspectHistoryEntry(repeat.event_id)
    expect(entry).toMatchObject({
      event: repeat, outcome_summary: 'matched', delivery_ids: [delivery!.delivery_id],
      outcomes: [{ result: 'matched', delivery_id: delivery!.delivery_id }],
    })
    expect(store.registerWatch({ ...watch, operation_id: 'second-watch' }, now).delivery?.match_event_id).toBe(repeat.event_id)
    expect(deltas.flatMap(d => d.changes).filter(c => c.kind === 'event_evaluated'))
      .toEqual([{ kind: 'event_evaluated', entry }])
    store.close()
  })

  it.each([
    ['firstmate:home:lab:worker-lifecycle', 'prod'],
    ['jira:cloud:staging:project:dev:state', 'prod'],
    ['guardian:qa:lab', null],
    ['guardian:unknown:test', null],
    ['guardian:fixture:G-100', null],
    ['guardian:test:G-100', null],
    ['guardian:dev', 'dev'],
    ['guardian:site:staging:G-100', 'staging'],
  ] as const)('infers only genuine environment segments in %s', (source_id, expected) => {
    const topic = 'tinstar.state.sensor.reading'
    const event = normalizeIncomingEvent(topic, {
      schema: 'tinstar.state.v1', topic, event_id: 'reading', source_id,
      observed_at: iso(T0), fresh_until: iso(T0 + 1000), state: { online: true },
    }, iso(T0))
    expect(event?.environment ?? null).toBe(expected)
  })

  it.each([
    ['cmsandbox.release.deployed', { after: { tag: 'v1', outcome: 'SUCCESS' } }, 'Release v1 deployed'],
    ['release.deployed', { after: { outcome: 'SuCcEeDeD' } }, 'Release deployed'],
    ['cmsandbox.release.deployed', { after: { tag: 'v1', outcome: 'partial_failure' } }, 'Release v1 deployment partially failed'],
    ['deployment.revision.changed', { after: 'a'.repeat(40) }, 'Staging deployment updated'],
    ['deployment.gate_failed', {}, 'Staging deployment check failed'],
    ['worker.started', { after: { state: 'running' } }, 'Worker is running'],
    ['task.status.changed', { field: 'status', after: 'in_progress' }, 'Task is in progress'],
    ['task.jira_issue_id.changed', { field: 'jira_issue_id', after: 'jira:ticket:123' }, 'Task status updated'],
    ['worker.name.changed', { field: 'name', after: 'someone' }, 'Worker status updated'],
    ['worker.state.changed', { field: 'state', after: 'a'.repeat(40) }, 'Worker status updated'],
    ['task.updated', { after: { state: 'jira:ticket:123' } }, 'Task status updated'],
  ] as const)('summarizes %s using displayable values', (event_type, change, summary) => {
    const event = normalizeIncomingEvent('tinstar.fact.example', {
      schema: 'event-publisher.event.v1', event_id: 'example', event_type, change,
      source: { environment: 'staging', source_id: 'example:source' },
      subject: { type: 'resource', id: 'example' }, observed_at: iso(T0),
    }, iso(T0))
    expect(event?.summary).toBe(summary)
  })

  it('names workflow runs and deployments without treating the attempt or default provider environment as a label', () => {
    const prefix = `tinstar.coordinator.workflow.${'a'.repeat(64)}`
    const topic = `${prefix}.42.2`
    const run = {
      schema: 'tinstar.state.v1', topic, event_id: 'run', source_id: 'github:workflow-completion',
      observed_at: iso(T0), fresh_until: iso(T0 + 180_000), state: { conclusion: 'success' },
    }
    const ref = { workflow: 'Evening checks', repository: 'application' }
    expect(normalizeIncomingEvent(topic, run, iso(T0))?.summary).toBe('A CI run passed')
    expect(normalizeIncomingEvent(topic, { ...run, evidence: { source_reference: ref } }, iso(T0)))
      .toMatchObject({ summary: 'CI: Evening checks passed (application)', topic, state: run.state, revision: null })
    const deploy = {
      ...run, topic: `${prefix}.${'b'.repeat(64)}.${'c'.repeat(64)}`, source_id: 'github:workflow-deployment',
      state: { revision: 'd'.repeat(64) },
    }
    const rollout = { ...ref, workflow: 'Preview rollout' }
    expect(normalizeIncomingEvent(deploy.topic, { ...deploy, evidence: { source_reference: rollout } }, iso(T0)))
      .toMatchObject({ summary: 'application deployed (Preview rollout)', state: deploy.state })
    expect(normalizeIncomingEvent(deploy.topic, {
      ...deploy, evidence: { source_reference: { ...rollout, environment: 'staging' } },
    }, iso(T0))?.summary).toBe('application deployed to staging')
  })

  it('humanizes workflow and check conclusions with and without a workflow name', () => {
    const genericTopic = 'tinstar.state.github.workflow.run'
    const numberedTopic = 'tinstar.state.github.workflow.1234567890'
    const baseState = {
      schema: 'tinstar.state.v1', topic: genericTopic, event_id: 'run', source_id: 'github:workflow-completion',
      observed_at: iso(T0), fresh_until: iso(T0 + 1000), state: { conclusion: 'timed_out' },
    }
    expect(normalizeIncomingEvent(genericTopic, baseState, iso(T0))?.summary).toBe('A CI run timed out')
    expect(normalizeIncomingEvent(genericTopic, {
      ...baseState, evidence: { source_reference: { workflow: 'Build' } },
    }, iso(T0))?.summary).toBe('CI: Build timed out')

    for (const [conclusion, expected] of [
      ['success', 'passed'],
      ['failure', 'failed'],
      ['cancelled', 'was cancelled'],
      ['timed_out', 'timed out'],
      ['action_required', 'needs action'],
      ['skipped', 'was skipped'],
    ] as const) {
      expect(normalizeIncomingEvent(numberedTopic, {
        ...baseState,
        topic: numberedTopic,
        state: { conclusion },
      }, iso(T0))?.summary).toBe(`A CI run ${expected}`)
      expect(normalizeIncomingEvent(numberedTopic, {
        ...baseState,
        topic: numberedTopic,
        state: { conclusion },
        evidence: { source_reference: { workflow: 'Deploy' } },
      }, iso(T0))?.summary).toBe(`CI: Deploy ${expected}`)
    }

    for (const [stateStr, expected] of [
      ['success', 'passed'],
      ['failure', 'failed'],
      ['cancelled', 'were cancelled'],
      ['timed_out', 'timed out'],
      ['action_required', 'need action'],
      ['skipped', 'were skipped'],
    ] as const) {
      expect(normalizeIncomingEvent('tinstar.fact.github.pr', {
        schema: 'event-publisher.event.v1',
        event_id: `pr-check-${stateStr}`,
        event_type: 'pr.checks.observed',
        change: { after: { state: stateStr } },
        evidence: { source_reference: { repository: 'example/app', number: 42 } },
        source: { provider: 'github', mode: 'live' },
        subject: { type: 'pr', id: 'github:pr:example/app#42' },
        observed_at: iso(T0),
      }, iso(T0))?.summary).toBe(`app PR #42 checks ${expected}`)
    }
  })

  it('produces plain human summaries without internal names, accepts source-part environments, and suppresses unchanged state repeats', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eventer-readable-'))
    dirs.push(dir)
    const now = T0
    const stalePastIso = iso(now - 60_000)
    const freshIso = iso(now + 120_000)
    const store = new EventerStore({ dbPath: join(dir, 'eventer-readable.sqlite'), now: () => now })

    const hex64 = 'c'.repeat(64)
    const wfTopic = `tinstar.coordinator.workflow.${hex64}.${hex64}.${hex64}`
    const ticketTopic = `tinstar.state.jira.ticket.${subjectToken('jira:ticket:demo:12')}`

    const samples: Array<{ subject: string; payload: Record<string, unknown>; expectedSummary: string; expectedEnv?: string }> = [
      {
        subject: 'tinstar.fact.jira.ticket.demo12',
        expectedSummary: 'DEMO-12: Decision to Queued',
        payload: {
          schema: 'event-publisher.event.v1',
          kind: 'fact',
          event_id: 'evt-readable-status',
          event_type: 'ticket.status.changed',
          source: { provider: 'jira', source_id: 'jira:cloud:demo:project:10001' },
          subject: { type: 'ticket', id: 'jira:ticket:demo:12' },
          observed_at: iso(now),
          occurred_at: iso(now - 500),
          change: { field: 'status', before: 'Decision', after: 'Queued' },
          evidence: { source_reference: { issue_id: '12', issue_key: 'DEMO-12' } },
        },
      },
      {
        subject: 'tinstar.fact.jira.ticket.demo12',
        expectedSummary: 'DEMO-12: Blocker updated',
        payload: {
          schema: 'event-publisher.event.v1',
          kind: 'fact',
          event_id: 'evt-readable-blocker',
          event_type: 'ticket.blockerCondition.changed',
          source: { provider: 'jira', source_id: 'jira:cloud:demo:project:10001' },
          subject: { type: 'ticket', id: 'jira:ticket:demo:12' },
          observed_at: iso(now),
          occurred_at: iso(now),
          change: { field: 'blockerCondition' },
          evidence: { source_reference: { issue_id: '12', issue_key: 'DEMO-12' } },
        },
      },
      {
        subject: `tinstar.fact.jira.tend.${subjectToken('jira:ticket:demo:12')}`,
        expectedSummary: 'DEMO-12: Waiting card needs unblock condition',
        payload: {
          schema: 'event-publisher.event.v1',
          kind: 'fact',
          event_id: 'evt-readable-tend',
          event_type: 'ticket.tend.wake',
          source: { provider: 'jira', source_id: 'jira:cloud:demo:project:10001' },
          subject: { type: 'ticket', id: 'jira:ticket:demo:12' },
          observed_at: iso(now),
          occurred_at: iso(now),
          change: { field: 'tend', after: { key: 'DEMO-12', to_status: 'Waiting For', reason: 'missing_unblock_condition' } },
        },
      },
      {
        subject: 'tinstar.fact.github.release.v140',
        expectedSummary: 'Release v1.4.0 deployed',
        payload: {
          schema: 'event-publisher.event.v1',
          kind: 'fact',
          event_id: 'evt-readable-release',
          event_type: 'cmsandbox.release.deployed',
          source: { provider: 'github', source_id: 'github:example-tags', mode: 'live' },
          subject: { type: 'tag', id: 'github:tag:example/repo:v1.4.0' },
          observed_at: iso(now),
          occurred_at: null,
          change: { after: { repo: 'example/repo', tag: 'v1.4.0', outcome: 'succeeded' } },
          evidence: { source_reference: { repository: 'example/repo', tag: 'v1.4.0' }, action: 'succeeded' },
        },
      },
      {
        subject: 'tinstar.state.release.example.prod',
        expectedSummary: 'Release v1.4.0 is published',
        payload: {
          schema: 'tinstar.state.v1',
          kind: 'state',
          event_id: 'st-readable-release',
          topic: 'tinstar.state.release.example.prod',
          source_id: 'github:example-release-state',
          observed_at: iso(now),
          fresh_until: stalePastIso,
          state: { tag: 'v1.4.0', revision: 'd'.repeat(40), status: 'published' },
        },
      },
      {
        subject: ticketTopic,
        expectedSummary: 'DEMO-12 is Canceled',
        payload: {
          schema: 'tinstar.state.v1',
          kind: 'state',
          event_id: 'st-readable-ticket',
          topic: ticketTopic,
          source_id: 'jira:cloud:demo:project:10001:state',
          observed_at: iso(now),
          fresh_until: stalePastIso,
          revision: 123456,
          state: { status: 'Canceled' },
          evidence: { source_reference: { issue_key: 'DEMO-12' } },
        },
      },
      {
        subject: 'tinstar.state.guardian.G-100',
        expectedSummary: 'Gateway G-100 is online',
        expectedEnv: 'lab',
        payload: {
          schema: 'tinstar.state.v1',
          kind: 'state',
          event_id: 'st-readable-guardian',
          topic: 'tinstar.state.guardian.G-100',
          source_id: 'guardian:lab:G-100',
          observed_at: iso(now),
          fresh_until: freshIso,
          revision: 999999,
          state: { online: true },
          subject: { type: 'guardian', id: 'guardian:lab:G-100' },
          evidence: { source_reference: { site_id: '100', serial: 'G-100' } },
        },
      },
      {
        subject: wfTopic,
        expectedSummary: 'A deployment succeeded',
        payload: {
          schema: 'tinstar.state.v1',
          kind: 'state',
          event_id: 'st-readable-workflow',
          topic: wfTopic,
          source_id: 'github:workflow-deployment',
          observed_at: iso(now),
          fresh_until: stalePastIso,
          state: { revision: 'e'.repeat(64) },
        },
      },
      {
        subject: 'tinstar.fact.ci.custom_internal_signal',
        expectedSummary: 'CI event recorded',
        payload: {
          schema: 'event-publisher.event.v1',
          kind: 'fact',
          event_id: 'evt-readable-unknown-fact',
          event_type: 'custom.internal_v2.signal',
          source: { provider: 'ci', source_id: 'ci:runner', environment: 'staging' },
          subject: { type: 'job', id: 'internal-job-9999' },
          observed_at: iso(now),
          occurred_at: iso(now),
        },
      },
      {
        subject: 'tinstar.state.staging.mystery',
        expectedSummary: 'System status updated',
        payload: {
          schema: 'tinstar.state.v1',
          kind: 'state',
          event_id: 'st-readable-unknown-state',
          topic: 'tinstar.state.staging.mystery',
          source_id: 'custom:staging:node-1',
          observed_at: iso(now),
          fresh_until: stalePastIso,
          state: { value: 'ok' },
        },
      },
      {
        subject: `tinstar.fact.jira.tend.${subjectToken('jira:review-list:demo:10001')}`,
        expectedSummary: '2 cards ready for review',
        payload: {
          schema: 'event-publisher.event.v1',
          kind: 'fact',
          event_id: 'evt-readable-review-list',
          event_type: 'ticket.tend.wake',
          source: { provider: 'jira', source_id: 'jira:cloud:demo:project:10001' },
          subject: { type: 'ticket', id: 'jira:review-list:demo:10001' },
          observed_at: iso(now),
          occurred_at: iso(now),
          change: { field: 'tend', after: { to_status: 'Ready for Review', reason: 'review_list', detail: 'Two cards', cards: [{ key: 'DEMO-12' }, { key: 'DEMO-13' }] } },
        },
      },
      {
        subject: `tinstar.fact.jira.tend.${subjectToken('jira:ticket:demo:13')}`,
        expectedSummary: 'DEMO-13: Review needed',
        payload: {
          schema: 'event-publisher.event.v1',
          kind: 'fact',
          event_id: 'evt-readable-stored-review',
          event_type: 'ticket.tend.wake',
          source: { provider: 'jira', source_id: 'jira:cloud:demo:project:10001' },
          subject: { type: 'ticket', id: 'jira:ticket:demo:13' },
          observed_at: iso(now),
          occurred_at: iso(now),
          change: { field: 'tend', after: { key: 'DEMO-13', to_status: 'Ready for Review', reason: 'review_needed' } },
        },
      },
    ]

    for (const sample of samples) {
      const normalized = normalizeIncomingEvent(sample.subject, sample.payload, iso(now))
      expect(normalized).not.toBeNull()
      expect(normalized?.summary).toBe(sample.expectedSummary)
      expect(normalized?.summary).not.toMatch(/\(stale\)|tinstar\.|amly|internal_v2|internal-job-9999|[a-f0-9]{20,}/i)
      if (sample.expectedEnv) expect(normalized?.environment).toBe(sample.expectedEnv)
    }

    // Criterion 3: unknown environment on state is refused and counted as coverage gap
    const gapRes = await processStreamMessage('TINSTAR_STATES', {
      subject: 'tinstar.state.guardian.G-999',
      seq: 801,
      info: { deliveryCount: 1 },
      json: () => ({
        schema: 'tinstar.state.v1',
        kind: 'state',
        event_id: 'st-guardian-bad-env',
        topic: 'tinstar.state.guardian.G-999',
        source_id: 'guardian:unknown:G-999',
        observed_at: iso(now),
        fresh_until: freshIso,
        state: { online: true },
      }),
      async ackAck() { return true },
      nak() {},
    }, store, now)
    expect(gapRes).toBe('gap')
    expect(store.getSnapshot(now).coverage.gaps).toHaveLength(1)

    // Criterion 2: unchanged state repeats update current state + freshness without adding log rows;
    // real changes (including known -> missing/unavailable) and matching repeats ARE recorded.
    const deltas: EventerDelta[] = []
    const unsub = store.subscribeDeltas(d => deltas.push(d))
    const gw1 = normalizeIncomingEvent('tinstar.state.guardian.G-100', samples[6]!.payload, iso(now))!
    expect(gw1.kind).toBe('state')
    if (gw1.kind !== 'state') throw new Error('Expected state')

    const firstIngest = store.ingestState(gw1, now)
    expect(firstIngest.entry).not.toBeNull()

    // Repeat with new revision (measurement time) and extended fresh_until -> suppressed from history
    const repeat1 = store.ingestState({
      ...gw1,
      event_id: 'st-readable-guardian-2',
      observed_at: iso(now + 10_000),
      fresh_until: iso(now + 130_000),
      revision: 1000005,
    }, now + 10_000)
    expect(repeat1.duplicate).toBe(false)
    expect(repeat1.entry).toBeNull()

    // Repeat after previous fresh_until expired, confirming same values -> also suppressed
    const repeatAfterExpiry = store.ingestState({
      ...gw1,
      event_id: 'st-readable-guardian-3',
      observed_at: iso(now + 150_000),
      fresh_until: iso(now + 270_000),
      revision: 1000150,
    }, now + 150_000)
    expect(repeatAfterExpiry.entry).toBeNull()

    // Current state and source freshness WERE updated
    const snapAfterRepeats = store.getSnapshot(now + 150_000)
    const gwCurrent = snapAfterRepeats.current_states.find(s => s.topic === 'tinstar.state.guardian.G-100')
    expect(gwCurrent?.event_id).toBe('st-readable-guardian-3')
    expect(gwCurrent?.fresh_until).toBe(iso(now + 270_000))
    const gwSource = snapAfterRepeats.coverage.sources.find(s => s.source_id === 'guardian:lab:G-100')
    expect(gwSource?.fresh_until).toBe(iso(now + 270_000))
    expect(gwSource?.health).toBe('ok')
    expect(snapAfterRepeats.recent_history.filter(h => h.event?.kind === 'state' && h.event.topic === 'tinstar.state.guardian.G-100')).toHaveLength(1)
    expect(deltas.some(d => d.changes.some(c => c.kind === 'state_updated'))).toBe(true)

    // Change from known to missing/unavailable IS recorded; repeated missing is suppressed; recovery IS recorded
    const wentMissing = store.ingestState({
      ...gw1,
      event_id: 'st-readable-guardian-missing-1',
      observed_at: iso(now + 160_000),
      fresh_until: iso(now + 280_000),
      revision: null,
      freshness: 'missing',
      state: null,
      summary: 'Gateway G-100 status unavailable',
    }, now + 160_000)
    expect(wentMissing.entry).not.toBeNull()
    const repeatMissing = store.ingestState({
      ...gw1,
      event_id: 'st-readable-guardian-missing-2',
      observed_at: iso(now + 170_000),
      fresh_until: iso(now + 290_000),
      revision: null,
      freshness: 'missing',
      state: null,
      summary: 'Gateway G-100 status unavailable',
    }, now + 170_000)
    expect(repeatMissing.entry).toBeNull()

    // Now arm a current_state listener while state is missing, recover to online -> recorded,
    // and test a stale->fresh repeat making a listener match -> recorded so delivery points to its event!
    store.registerWatch({
      operation_id: 'op-gw-online',
      label: 'Gateway online',
      condition: { type: 'current_state', topic: 'tinstar.state.guardian.G-100', filters: [{ field: 'online', op: 'eq', value: true }] },
      lifetime: { kind: 'once' },
      action: { kind: 'wake_me', target_id: 'target:mate:mate-alpha', message: 'GW online' },
      caller: { id: 'mate-alpha', kind: 'mate', verification: 'proven' },
      target: targetMate('mate-alpha'),
    }, now + 175_000)

    const recovered = store.ingestState({
      ...gw1,
      event_id: 'st-readable-guardian-recover',
      observed_at: iso(now + 180_000),
      fresh_until: iso(now + 300_000),
      revision: 1000180,
    }, now + 180_000)
    expect(recovered.entry).not.toBeNull()
    expect(recovered.deliveries).toHaveLength(1)

    // Repeat that makes a listener match when state was previously stale
    store.ingestState({
      kind: 'state',
      event_id: 'st-bench-stale',
      source_id: 'lab:bench',
      environment: 'lab',
      family: 'resource',
      topic: 'tinstar.state.lab.bench-repeat',
      subject: { type: 'resource', id: 'bench-repeat' },
      observed_at: iso(now + 190_000),
      fresh_until: iso(now + 195_000),
      revision: 1,
      freshness: 'stale',
      state: { calibrated: true },
      summary: 'Lab bench is calibrated',
      evidence_pointer: null,
    }, now + 190_000)
    store.registerWatch({
      operation_id: 'op-bench-fresh-repeat',
      label: 'Bench fresh match on repeat',
      condition: { type: 'current_state', topic: 'tinstar.state.lab.bench-repeat', filters: [{ field: 'calibrated', op: 'eq', value: true }] },
      lifetime: { kind: 'once' },
      action: { kind: 'wake_me', target_id: 'target:mate:mate-alpha', message: 'Bench ready' },
      caller: { id: 'mate-alpha', kind: 'mate', verification: 'proven' },
      target: targetMate('mate-alpha'),
    }, now + 196_000)
    const matchingRepeat = store.ingestState({
      kind: 'state',
      event_id: 'st-bench-fresh-repeat',
      source_id: 'lab:bench',
      environment: 'lab',
      family: 'resource',
      topic: 'tinstar.state.lab.bench-repeat',
      subject: { type: 'resource', id: 'bench-repeat' },
      observed_at: iso(now + 200_000),
      fresh_until: iso(now + 260_000),
      revision: 2,
      freshness: 'fresh',
      state: { calibrated: true },
      summary: 'Lab bench is calibrated',
      evidence_pointer: null,
    }, now + 200_000)
    expect(matchingRepeat.deliveries).toHaveLength(1)
    expect(matchingRepeat.entry).not.toBeNull()
    expect(store.inspectHistoryEntry(matchingRepeat.deliveries[0]!.match_event_id!)).not.toBeNull()

    unsub()
    store.close()
  })

  it('records history entries for due reminders, missed deadlines, past registration, and resume without waking other listeners or duplicating on reopen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'eventer-reminder-history-'))
    dirs.push(dir)
    const dbPath = join(dir, 'eventer.sqlite')
    let now = T0

    let store = new EventerStore({ dbPath, now: () => now })
    store.syncJournalAccounting([{
      source_id: 'ci:runner',
      provider: 'ci',
      family: 'ci',
      health: 'ok',
      reason: null,
      last_observed_at: iso(now),
      last_success_at: iso(now),
      fresh_until: iso(now + 60_000),
      journal_accounting: { from_position: 0, journal_position: 0, forwarded: 0, not_selected: 0, restricted: 0 },
    }], 0, now)

    // Listener on any event must never be woken by reminder or deadline history entries.
    const wildcard = store.registerWatch({
      operation_id: 'op-wildcard',
      label: 'Any event watcher',
      condition: { type: 'next_occurrence', filters: [] },
      lifetime: { kind: 'until_cancelled' },
      action: { kind: 'wake_me', target_id: 'target:mate:mate-beta', message: 'Saw an event' },
      caller: { id: 'mate-beta', kind: 'mate', verification: 'proven' },
      target: targetMate('mate-beta'),
    }, now)

    // Tick with no due listeners writes no history.
    expect(store.processTicks(now).deliveries).toHaveLength(0)
    expect(store.getSnapshot(now).recent_history).toHaveLength(0)

    // Single due reminder writes one history entry with receiver and one delivery.
    const dueAt = iso(now + 5_000)
    const reminder = store.registerWatch({
      operation_id: 'op-rem-1',
      label: 'Check build queue',
      condition: { type: 'date_time', at: dueAt, timezone: 'UTC', mode: 'at' },
      lifetime: { kind: 'once' },
      action: { kind: 'wake_me', target_id: 'target:mate:mate-alpha', message: 'Check build queue' },
      caller: { id: 'mate-alpha', kind: 'mate', verification: 'proven' },
      target: targetMate('mate-alpha'),
    }, now)

    now += 6_000
    const tick1 = store.processTicks(now)
    expect(tick1.deliveries).toHaveLength(1)
    const snap1 = eventerSnapshotSchema.parse(store.getSnapshot(now))
    expect(snap1.recent_history).toHaveLength(1)
    const entry1 = eventerHistoryEntrySchema.parse(snap1.recent_history[0])
    expect(entry1.kind).toBe('fact')
    expect(entry1.outcome_summary).toBe('matched')
    expect(entry1.delivery_ids).toEqual([tick1.deliveries[0]!.delivery_id])
    expect(entry1.outcomes).toHaveLength(1)
    expect(entry1.outcomes[0]!.listener_id).toBe(reminder.listener.listener_id)
    expect(entry1.outcomes[0]!.delivery_id).toBe(tick1.deliveries[0]!.delivery_id)
    expect(entry1.event).toMatchObject({
      kind: 'fact',
      event_id: `timer:${reminder.listener.listener_id}:1:${dueAt}`,
      family: 'timer',
      event_type: 'timer.fired',
      occurred_at: dueAt,
      observed_at: iso(now),
      summary: 'Check build queue',
    })
    expect(snap1.deliveries.find(d => d.delivery_id === entry1.delivery_ids[0])?.recipient.display_name).toBe('mate-alpha')
    expect(store.listDeliveriesForListener(wildcard.listener.listener_id)).toHaveLength(0)

    // Reopen store and run processTicks again: still exactly one entry and one delivery.
    store.close()
    store = new EventerStore({ dbPath, now: () => now })
    expect(store.processTicks(now + 1000).deliveries).toHaveLength(0)
    const snapReopen = store.getSnapshot(now + 1000)
    expect(snapReopen.recent_history).toHaveLength(1)
    expect(snapReopen.deliveries).toHaveLength(1)

    // Two reminders due in the same tick produce two distinct history entries.
    const batchAt = iso(now + 2_000)
    const remA = store.registerWatch({
      operation_id: 'op-rem-a',
      label: 'First batch reminder',
      condition: { type: 'date_time', at: batchAt, timezone: 'UTC', mode: 'at' },
      lifetime: { kind: 'once' },
      action: { kind: 'wake_me', target_id: 'target:mate:mate-alpha', message: 'First' },
      caller: { id: 'mate-alpha', kind: 'mate', verification: 'proven' },
      target: targetMate('mate-alpha'),
    }, now)
    const remB = store.registerWatch({
      operation_id: 'op-rem-b',
      label: 'Second batch reminder',
      condition: { type: 'date_time', at: batchAt, timezone: 'UTC', mode: 'at' },
      lifetime: { kind: 'once' },
      action: { kind: 'wake_me', target_id: 'target:mate:mate-beta', message: 'Second' },
      caller: { id: 'mate-beta', kind: 'mate', verification: 'proven' },
      target: targetMate('mate-beta'),
    }, now)
    now += 2_000
    const tick2 = store.processTicks(now)
    expect(tick2.deliveries).toHaveLength(2)
    const snap2 = eventerSnapshotSchema.parse(store.getSnapshot(now))
    expect(snap2.recent_history).toHaveLength(3)
    expect(snap2.recent_history.slice(1).map(h => h.event?.event_id).sort()).toEqual([
      `timer:${remA.listener.listener_id}:1:${batchAt}`,
      `timer:${remB.listener.listener_id}:1:${batchAt}`,
    ].sort())

    // Missed deadline writes one history entry.
    const deadlineAt = iso(now + 5_000)
    store.syncJournalAccounting([{
      source_id: 'ci:runner',
      provider: 'ci',
      family: 'ci',
      health: 'ok',
      reason: null,
      last_observed_at: iso(now + 5_000),
      last_success_at: iso(now + 5_000),
      fresh_until: iso(now + 30_000),
      journal_accounting: { from_position: 0, journal_position: 0, forwarded: 0, not_selected: 0, restricted: 0 },
    }], 0, now)
    const missing = store.registerWatch({
      operation_id: 'op-missing-1',
      label: 'Expected heartbeat missed',
      condition: { type: 'missing_expected_event', family: 'ci', event_type: 'heartbeat', filters: [], window_ms: 5_000, deadline_at: deadlineAt, require_complete_coverage: true },
      lifetime: { kind: 'once' },
      action: { kind: 'wake_me', target_id: 'target:mate:mate-alpha', message: 'Heartbeat missing' },
      caller: { id: 'mate-alpha', kind: 'mate', verification: 'proven' },
      target: targetMate('mate-alpha'),
    }, now)
    now += 5_000
    const tick3 = store.processTicks(now)
    expect(tick3.deliveries).toHaveLength(1)
    const missingEntry = store.inspectHistoryEntry(`missing:${missing.listener.listener_id}:1:${deadlineAt}`)
    expect(eventerHistoryEntrySchema.parse(missingEntry)).toMatchObject({
      kind: 'fact',
      outcome_summary: 'matched',
      delivery_ids: [tick3.deliveries[0]!.delivery_id],
      event: {
        family: 'timer',
        event_type: 'timer.deadline_missed',
        occurred_at: deadlineAt,
        observed_at: iso(now),
        summary: 'Expected heartbeat missed',
      },
    })

    // not_before time already past at registration writes one history entry immediately.
    const pastAt = iso(now - 1_000)
    const pastReg = store.registerWatch({
      operation_id: 'op-past-not-before',
      label: 'Already due reminder',
      condition: { type: 'date_time', at: pastAt, timezone: 'UTC', mode: 'not_before' },
      lifetime: { kind: 'once' },
      action: { kind: 'wake_me', target_id: 'target:mate:mate-alpha', message: 'Already due' },
      caller: { id: 'mate-alpha', kind: 'mate', verification: 'proven' },
      target: targetMate('mate-alpha'),
    }, now)
    expect(pastReg.delivery).not.toBeNull()
    expect(store.inspectHistoryEntry(`timer:${pastReg.listener.listener_id}:1:${pastAt}`)).toMatchObject({
      outcome_summary: 'matched',
      delivery_ids: [pastReg.delivery!.delivery_id],
    })

    // Paused reminder whose due time passes before resume writes one history entry on resume.
    const resumeAt = iso(now + 1_000)
    const pausedRem = store.registerWatch({
      operation_id: 'op-paused-rem',
      label: 'Resumed reminder',
      condition: { type: 'date_time', at: resumeAt, timezone: 'UTC', mode: 'at' },
      lifetime: { kind: 'once' },
      action: { kind: 'wake_me', target_id: 'target:mate:mate-alpha', message: 'Resumed' },
      caller: { id: 'mate-alpha', kind: 'mate', verification: 'proven' },
      target: targetMate('mate-alpha'),
    }, now)
    store.pauseListener(pausedRem.listener.listener_id, pausedRem.listener.caller, 'Hold', now)
    now += 2_000
    const resumed = store.resumeListener(pausedRem.listener.listener_id, pausedRem.listener.caller, now)
    expect(resumed.delivery).not.toBeNull()
    expect(store.inspectHistoryEntry(`timer:${pausedRem.listener.listener_id}:1:${resumeAt}`)).toMatchObject({
      outcome_summary: 'matched',
      delivery_ids: [resumed.delivery!.delivery_id],
    })

    const timeoutAt = iso(now + 1_000)
    const beforeTimeoutHistoryCount = store.getSnapshot(now).recent_history.length
    const timeout = store.registerWatch({
      operation_id: 'op-timeout-no-match',
      label: 'Timeout only',
      condition: { type: 'next_occurrence', family: 'ci', event_type: 'never.arrives', filters: [] },
      lifetime: { kind: 'once_with_deadline', deadline_at: timeoutAt, notify_on_timeout: true },
      action: { kind: 'wake_me', target_id: 'target:mate:mate-alpha', message: 'Timed out' },
      caller: { id: 'mate-alpha', kind: 'mate', verification: 'proven' },
      target: targetMate('mate-alpha'),
    }, now)
    now += 2_000
    const timeoutTick = store.processTicks(now)
    expect(timeoutTick.deliveries).toMatchObject([{ cause: 'timeout', match_event_id: null }])
    const timeoutDeliveryId = timeoutTick.deliveries[0]!.delivery_id
    expect(store.getSnapshot(now).recent_history).toHaveLength(beforeTimeoutHistoryCount + 1)
    const timeoutId = `timeout:${timeout.listener.listener_id}:${timeout.listener.revision}:${timeoutAt}`
    expect(eventerHistoryEntrySchema.parse(store.inspectHistoryEntry(timeoutId))).toMatchObject({
      event: { event_type: 'timer.deadline_missed', occurred_at: timeoutAt, summary: 'Timeout only' },
      evaluation_status: 'complete',
      outcome_summary: 'no_match',
      outcomes: [{ listener_id: timeout.listener.listener_id, result: 'no_match', delivery_id: timeoutDeliveryId }],
      delivery_ids: [timeoutDeliveryId],
    })
    expect(store.listDeliveriesForListener(wildcard.listener.listener_id)).toHaveLength(0)

    // armCardWaitListener: overdue timer writes history with card key, and missed-fact replay skips timer entries.
    const cardTimerAt = iso(now + 500)
    store.writeCardWaitIntent({
      operation_id: 'op-card-timer',
      jira_actor: 'mate-alpha',
      card_id: 'jira:demo:101',
      issue_id: '101',
      card_key: 'DEMO-101',
      expected_from_status: 'In Progress',
      expected_owner: 'mate-alpha',
      pre_wait_generation: null,
      blocker: { type: 'Actor', target: 'mate-alpha', unblocks_when: 'Card reminder' },
      next_check_in: cardTimerAt,
      label: 'Card wait timer',
      condition: { type: 'date_time', at: cardTimerAt, timezone: 'UTC', mode: 'at' },
      lifetime: { kind: 'once' },
      action: { kind: 'wake_me', target_id: 'target:mate:mate-alpha', message: 'Card reminder' },
      caller: { id: 'mate-alpha', kind: 'mate', verification: 'proven' },
      target: targetMate('mate-alpha'),
      waiting_on: { kind: 'person', label: 'mate-alpha', id: 'mate-alpha' },
    }, now)
    store.registerPendingCardWaitListener('op-card-timer', now)

    store.writeCardWaitIntent({
      operation_id: 'op-card-any',
      jira_actor: 'mate-beta',
      card_id: 'jira:demo:102',
      issue_id: '102',
      card_key: 'DEMO-102',
      expected_from_status: 'In Progress',
      expected_owner: 'mate-beta',
      pre_wait_generation: null,
      blocker: { type: 'Event', target: 'Any event', unblocks_when: 'Any event' },
      next_check_in: iso(now + 60_000),
      label: 'Card wait any event',
      condition: { type: 'next_occurrence', filters: [] },
      lifetime: { kind: 'once' },
      action: { kind: 'wake_me', target_id: 'target:mate:mate-beta', message: 'Card any' },
      caller: { id: 'mate-beta', kind: 'mate', verification: 'proven' },
      target: targetMate('mate-beta'),
      waiting_on: { kind: 'event', label: 'Any event', id: null },
    }, now)
    store.registerPendingCardWaitListener('op-card-any', now)

    store.markCardWaitWritten('op-card-timer', 'wg-1', 'DEMO-101', now)
    store.markCardWaitWritten('op-card-any', 'wg-2', 'DEMO-102', now)
    now += 1_000
    const armedTimer = store.armCardWaitListener('op-card-timer', now)
    expect(armedTimer.deliveries).toHaveLength(1)
    expect(store.inspectHistoryEntry(`timer:${armedTimer.listener.listener_id}:1:${cardTimerAt}`)).toMatchObject({
      outcome_summary: 'matched',
      affected_card_keys: ['DEMO-101'],
      delivery_ids: [armedTimer.deliveries[0]!.delivery_id],
    })
    store.ingestFact({
      kind: 'fact',
      event_id: 'incoming-timer',
      source_id: 'eventer:timer',
      environment: 'prod',
      family: 'timer',
      event_type: 'timer.fired',
      subject: { type: 'listener', id: 'external' },
      observed_at: iso(now),
      occurred_at: iso(now),
      timing_honesty: 'source_occurred',
      summary: 'Incoming timer',
      evidence_pointer: null,
    }, now)
    const armedAny = store.armCardWaitListener('op-card-any', now)
    expect(armedAny.listener.status).toBe('matched')
    expect(armedAny.deliveries).toMatchObject([{ match_event_id: 'incoming-timer' }])

    store.close()
  })
})
