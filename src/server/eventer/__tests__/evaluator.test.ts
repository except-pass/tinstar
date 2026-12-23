import { describe, expect, it } from 'vitest'
import type {
  EventerCondition,
  EventerFact,
  EventerLifetime,
  EventerListener,
  EventerSourceHealth,
  EventerStateObservation,
} from '../../../shared/eventer'
import { evaluateWatch } from '../evaluator'
import { createInitialProgress, type StoredWatch } from '../types'

const T0 = Date.parse('2026-10-15T14:00:00Z')
const iso = (ms: number) => new Date(ms).toISOString()

function makeWatch(
  condition: EventerCondition,
  lifetime: EventerLifetime = { kind: 'once' },
  overrides: Partial<StoredWatch> = {},
): StoredWatch {
  const listener: EventerListener = {
    listener_id: 'sub-test-1',
    revision: 1,
    operation_id: 'op-test-1',
    caller: { id: 'mate-alpha', kind: 'mate', verification: 'proven' },
    family: 'ci',
    label: 'Truth table watch',
    condition,
    lifetime,
    armed_at: iso(T0),
    status: 'armed',
    status_reason: null,
    action: { kind: 'wake_me', target_id: 'target:mate:mate-alpha', message: 'Wake on match' },
    card_binding: null,
    partial_state: null,
  }
  return {
    listener,
    armed_at_ms: T0,
    armed_after_seq: 10,
    progress: createInitialProgress(),
    due_at_ms: null,
    ...overrides,
  }
}

function makeFact(overrides: Partial<EventerFact> = {}): EventerFact {
  return {
    kind: 'fact',
    event_id: 'evt-1',
    source_id: 'ci:runner',
    environment: 'staging',
    family: 'ci',
    event_type: 'build.completed',
    subject: { type: 'build', id: 'build-1' },
    observed_at: iso(T0 + 1000),
    occurred_at: iso(T0 + 1000),
    timing_honesty: 'source_occurred',
    summary: 'Build completed',
    evidence_pointer: 'ci:runner#1',
    fields: { passed: true, branch: 'main' },
    ...overrides,
  }
}

function makeState(overrides: Partial<EventerStateObservation> = {}): EventerStateObservation {
  return {
    kind: 'state',
    event_id: 'state-1',
    source_id: 'lab:bench',
    environment: 'lab',
    family: 'resource',
    topic: 'tinstar.state.lab.bench-north',
    subject: { type: 'resource', id: 'bench-north' },
    observed_at: iso(T0),
    fresh_until: iso(T0 + 60_000),
    revision: 1,
    freshness: 'fresh',
    state: { calibrated: true, temp: 22 },
    summary: 'Bench calibrated',
    evidence_pointer: 'lab:bench#1',
    ...overrides,
  }
}

function okSource(sourceId = 'ci:runner', family: EventerSourceHealth['family'] = 'ci', freshUntil: string | null = iso(T0 + 3600_000)): EventerSourceHealth {
  return {
    source_id: sourceId,
    provider: sourceId.split(':')[0]!,
    family,
    health: 'ok',
    reason: null,
    last_observed_at: iso(T0),
    last_success_at: iso(T0),
    fresh_until: freshUntil,
    journal_accounting: null,
  }
}

describe('Eventer pure evaluator truth table', () => {
  it('1. next_occurrence enforces registration boundary, duplicates, late facts, and exact deadlines', () => {
    const cond: EventerCondition = {
      type: 'next_occurrence',
      family: 'github',
      event_type: 'pr.merged',
      filters: [{ field: 'base_branch', op: 'eq', value: 'main' }],
    }
    const watch = makeWatch(cond, {
      kind: 'once_with_deadline',
      deadline_at: iso(T0 + 60_000),
      notify_on_timeout: true,
    })

    // Prior sequence (<= armed_after_seq) -> ignored
    const preSeq = evaluateWatch(watch, {
      kind: 'fact',
      event: makeFact({ event_id: 'evt-pre-seq', family: 'github', event_type: 'pr.merged', fields: { base_branch: 'main' } }),
      sequence: 10,
      currentStates: new Map(),
    }, T0 + 1000)
    expect(preSeq.reservation).toBeNull()
    expect(preSeq.outcome?.result).toBe('no_match')

    // Prior occurred_at (< armed_at) even at higher sequence -> ignored
    const preTime = evaluateWatch(watch, {
      kind: 'fact',
      event: makeFact({
        event_id: 'evt-pre-time',
        family: 'github',
        event_type: 'pr.merged',
        occurred_at: iso(T0 - 1),
        observed_at: iso(T0 + 500),
        fields: { base_branch: 'main' },
      }),
      sequence: 11,
      currentStates: new Map(),
    }, T0 + 1000)
    expect(preTime.reservation).toBeNull()

    // Exact registration instant (occurred_at === armed_at) -> matches
    const atReg = evaluateWatch(watch, {
      kind: 'fact',
      event: makeFact({
        event_id: 'evt-at-reg',
        family: 'github',
        event_type: 'pr.merged',
        occurred_at: iso(T0),
        observed_at: iso(T0),
        fields: { base_branch: 'main' },
      }),
      sequence: 11,
      currentStates: new Map(),
    }, T0)
    expect(atReg.nextStatus).toBe('matched')
    expect(atReg.reservation?.cause).toBe('match')

    // Repeat event_id in recurring watch -> deduplicated
    const recurring = makeWatch(cond, { kind: 'until_cancelled' })
    const first = evaluateWatch(recurring, {
      kind: 'fact',
      event: makeFact({ event_id: 'evt-dup', family: 'github', event_type: 'pr.merged', fields: { base_branch: 'main' } }),
      sequence: 11,
      currentStates: new Map(),
    }, T0 + 1000)
    expect(first.reservation?.matchEventId).toBe('evt-dup')
    const dupWatch: StoredWatch = { ...recurring, progress: first.progress }
    const second = evaluateWatch(dupWatch, {
      kind: 'fact',
      event: makeFact({ event_id: 'evt-dup', family: 'github', event_type: 'pr.merged', fields: { base_branch: 'main' } }),
      sequence: 12,
      currentStates: new Map(),
    }, T0 + 2000)
    expect(second.reservation).toBeNull()
    expect(second.outcome?.reason).toContain('Duplicate')

    // Late fact arriving at exact deadline_at wins over timeout
    const atDeadline = evaluateWatch(watch, {
      kind: 'fact',
      event: makeFact({
        event_id: 'evt-late',
        family: 'github',
        event_type: 'pr.merged',
        occurred_at: iso(T0 + 30_000),
        observed_at: iso(T0 + 60_000),
        fields: { base_branch: 'main' },
      }),
      sequence: 12,
      currentStates: new Map(),
    }, T0 + 60_000)
    expect(atDeadline.nextStatus).toBe('matched')
    expect(atDeadline.reservation?.cause).toBe('match')

    // Already matched watch ignores subsequent deadline tick
    const matchedWatch: StoredWatch = {
      ...watch,
      listener: { ...watch.listener, status: atDeadline.nextStatus },
      progress: atDeadline.progress,
    }
    const tickAfterMatch = evaluateWatch(matchedWatch, {
      kind: 'tick',
      currentStates: new Map(),
      sourceHealth: new Map(),
      coverageGaps: [],
    }, T0 + 60_000)
    expect(tickAfterMatch.nextStatus).toBe('matched')
    expect(tickAfterMatch.reservation).toBeNull()
  })

  it('2. current_state checks fresh truth at registration, suppresses unchanged repeats, ignores out-of-order, and refuses stale truth', () => {
    const cond: EventerCondition = {
      type: 'current_state',
      topic: 'tinstar.state.lab.bench-north',
      filters: [{ field: 'calibrated', op: 'eq', value: true }],
    }
    const freshTrue = makeState()
    const watch = makeWatch(cond, { kind: 'until_cancelled' })

    // Fresh already-true state at registration matches immediately
    const regMatch = evaluateWatch(watch, {
      kind: 'registration_check',
      currentStates: new Map([[freshTrue.topic, freshTrue]]),
      sourceHealth: new Map(),
    }, T0)
    expect(regMatch.reservation?.cause).toBe('match')
    expect(regMatch.nextStatus).toBe('armed')

    // Repeated unchanged truth does not refire
    let current: StoredWatch = { ...watch, progress: regMatch.progress }
    const repeat = evaluateWatch(current, {
      kind: 'state',
      state: makeState({ event_id: 'state-2', revision: 2, observed_at: iso(T0 + 5000), fresh_until: iso(T0 + 65_000) }),
      sequence: 11,
      currentStates: new Map(),
    }, T0 + 5000)
    expect(repeat.reservation).toBeNull()
    expect(repeat.outcome?.result).toBe('no_match')

    // Out-of-order older revision ignored
    current = { ...current, progress: repeat.progress }
    const older = evaluateWatch(current, {
      kind: 'state',
      state: makeState({ event_id: 'state-0', revision: 1, observed_at: iso(T0), state: { calibrated: false } }),
      sequence: 12,
      currentStates: new Map(),
    }, T0 + 6000)
    expect(older.progress.last_state_matched).toBe(true)

    // Stale state does NOT claim no_match and does NOT reset edge state
    const stale = evaluateWatch(current, {
      kind: 'state',
      state: makeState({ event_id: 'state-3', revision: 3, observed_at: iso(T0 + 10_000), freshness: 'stale', state: { calibrated: false } }),
      sequence: 13,
      currentStates: new Map(),
    }, T0 + 10_000)
    expect(stale.evaluationStatus).toBe('source_stale')
    expect(stale.outcome?.result).toBe('unknown')
    expect(stale.progress.last_state_matched).toBe(true)

    // Transition false -> true refires
    const turnedFalse = evaluateWatch(current, {
      kind: 'state',
      state: makeState({ event_id: 'state-4', revision: 4, observed_at: iso(T0 + 15_000), fresh_until: iso(T0 + 75_000), state: { calibrated: false } }),
      sequence: 14,
      currentStates: new Map(),
    }, T0 + 15_000)
    expect(turnedFalse.progress.last_state_matched).toBe(false)
    current = { ...current, progress: turnedFalse.progress }
    const refired = evaluateWatch(current, {
      kind: 'state',
      state: makeState({ event_id: 'state-5', revision: 5, observed_at: iso(T0 + 20_000), fresh_until: iso(T0 + 80_000), state: { calibrated: true } }),
      sequence: 15,
      currentStates: new Map(),
    }, T0 + 20_000)
    expect(refired.reservation?.cause).toBe('match')
    expect(refired.reservation?.matchEventId).toBe('state-5')

    // Expired fresh_until at exact boundary (now === fresh_until) -> source_stale, no match
    const oneShot = makeWatch(cond, { kind: 'once' })
    const expiredReg = evaluateWatch(oneShot, {
      kind: 'registration_check',
      currentStates: new Map([[freshTrue.topic, freshTrue]]),
      sourceHealth: new Map(),
    }, T0 + 60_000)
    expect(expiredReg.reservation).toBeNull()
    expect(expiredReg.evaluationStatus).toBe('source_stale')
  })

  it('3. all_of (AND) tracks partial progress, handles out-of-order events, and enforces window limits', () => {
    const cond: EventerCondition = {
      type: 'all_of',
      parts: [
        { kind: 'event_in_window', part_id: 'part-a', window_ms: 10_000, family: 'ci', event_type: 'a.done', filters: [] },
        { kind: 'event_in_window', part_id: 'part-b', window_ms: 10_000, family: 'ci', event_type: 'b.done', filters: [] },
        { kind: 'current_truth', part_id: 'part-c', topic: 'tinstar.state.lab.bench-north', filters: [{ field: 'calibrated', op: 'eq', value: true }] },
      ],
    }
    const watch = makeWatch(cond, { kind: 'once' })
    const freshState = makeState()
    const states = new Map([[freshState.topic, freshState]])

    // Event B arrives first -> partial
    const step1 = evaluateWatch(watch, {
      kind: 'fact',
      event: makeFact({ event_id: 'evt-b', event_type: 'b.done', occurred_at: iso(T0 + 5000), observed_at: iso(T0 + 5000) }),
      sequence: 11,
      currentStates: states,
    }, T0 + 5000)
    expect(step1.reservation).toBeNull()
    expect(step1.outcome?.result).toBe('partial')
    expect(step1.outcome?.satisfied_parts).toEqual(['part-b', 'part-c'])
    expect(step1.outcome?.pending_parts).toEqual(['part-a'])

    // Out-of-order earlier event A arrives within overlapping window -> matches!
    const step2 = evaluateWatch({ ...watch, progress: step1.progress }, {
      kind: 'fact',
      event: makeFact({ event_id: 'evt-a', event_type: 'a.done', occurred_at: iso(T0 + 1000), observed_at: iso(T0 + 6000) }),
      sequence: 12,
      currentStates: states,
    }, T0 + 6000)
    expect(step2.nextStatus).toBe('matched')
    expect(step2.reservation?.cause).toBe('match')

    const older = evaluateWatch({ ...watch, progress: step1.progress }, {
      kind: 'fact',
      event: makeFact({ event_id: 'older-b', event_type: 'b.done', occurred_at: iso(T0 + 1000), observed_at: iso(T0 + 6000) }),
      sequence: 12, currentStates: states,
    }, T0 + 6000)
    expect(older.nextPartialState?.window_expires_at).toBe(iso(T0 + 15_000))
    const completion = evaluateWatch({ ...watch, progress: older.progress }, {
      kind: 'fact',
      event: makeFact({ event_id: 'later-a', event_type: 'a.done', occurred_at: iso(T0 + 12_000), observed_at: iso(T0 + 12_000) }),
      sequence: 13, currentStates: states,
    }, T0 + 12_000)
    expect(completion.reservation?.cause).toBe('match')

    // Expired window on tick clears part-b
    const expiredTick = evaluateWatch({ ...watch, progress: step1.progress }, {
      kind: 'tick',
      currentStates: states,
      sourceHealth: new Map(),
      coverageGaps: [],
    }, T0 + 15_001)
    expect(expiredTick.nextPartialState?.satisfied_parts).toEqual(['part-c'])
    expect(expiredTick.nextPartialState?.pending_parts).toEqual(['part-a', 'part-b'])
  })

  it.each(['all_of', 'any_of'] as const)('reports incomplete %s state evaluations', type => {
    const state = makeState()
    const sibling = makeState({ topic: 'tinstar.state.lab.bench-south', freshness: 'stale' })
    const watch = makeWatch({
      type, parts: [state, sibling].map(({ topic }, index) => ({
        kind: 'current_truth' as const, part_id: `part-${index}`, topic,
        filters: [{ field: 'calibrated', op: 'eq' as const, value: true }],
      })),
    })
    const currentStates = new Map([[sibling.topic, sibling]])
    const input = { kind: 'state' as const, state, sequence: 11, currentStates }
    const future = { ...input, state: makeState({ observed_at: iso(T0 + 1000) }) }
    expect(evaluateWatch(watch, future, T0)).toMatchObject({
      evaluationStatus: 'not_evaluated', outcome: { result: 'not_evaluated' }, reservation: null,
    })
    expect(evaluateWatch(watch, input, T0)).toMatchObject(type === 'all_of'
      ? { evaluationStatus: 'source_stale', outcome: { result: 'partial' } }
      : { evaluationStatus: 'complete', outcome: { result: 'matched' } })
    const negative = { ...input, state: makeState({ state: { calibrated: false } }) }
    expect(evaluateWatch(watch, negative, T0)).toMatchObject({
      evaluationStatus: 'source_stale', outcome: { result: 'unknown' },
    })
    currentStates.clear()
    expect(evaluateWatch(watch, negative, T0)).toMatchObject({
      evaluationStatus: 'source_missing', outcome: { result: 'unknown' },
    })
  })

  it('completes recurring all_of when expired truth recovers during the event window', () => {
    const original = makeState({ fresh_until: iso(T0 + 1000) })
    const states = new Map([[original.topic, original]])
    const watch = makeWatch({
      type: 'all_of', parts: [
        { kind: 'current_truth', part_id: 'ready', topic: original.topic, filters: [{ field: 'calibrated', op: 'eq', value: true }] },
        { kind: 'event_in_window', part_id: 'done', window_ms: 10_000, family: 'ci', event_type: 'build.completed', filters: [] },
      ],
    }, { kind: 'until_cancelled' })
    watch.progress = evaluateWatch(watch, { kind: 'registration_check', currentStates: states, sourceHealth: new Map() }, T0).progress
    const partial = evaluateWatch(watch, { kind: 'fact', event: makeFact(), sequence: 11, currentStates: states }, T0 + 1000)
    expect(partial.reservation).toBeNull()
    const state = makeState({ event_id: 'restored', revision: 2, observed_at: iso(T0 + 2000) })
    states.set(state.topic, state)
    const restored = evaluateWatch({ ...watch, progress: partial.progress }, { kind: 'state', state, sequence: 12, currentStates: states }, T0 + 2000)
    expect(restored.reservation?.cause).toBe('match')
  })

  it('4. any_of (OR) matches on any event_in_window or current_truth part', () => {
    const cond: EventerCondition = {
      type: 'any_of',
      parts: [
        { kind: 'event_in_window', part_id: 'ci-pass', window_ms: 60_000, family: 'ci', event_type: 'ci.passed', filters: [] },
        { kind: 'current_truth', part_id: 'override', topic: 'tinstar.state.lab.bench-north', filters: [{ field: 'override', op: 'eq', value: true }] },
      ],
    }
    const watch = makeWatch(cond, { kind: 'once' })
    const matched = evaluateWatch(watch, {
      kind: 'state',
      state: makeState({ event_id: 'state-ov', state: { override: true } }),
      sequence: 11,
      currentStates: new Map(),
    }, T0 + 1000)
    expect(matched.nextStatus).toBe('matched')
    expect(matched.reservation?.cause).toBe('match')
  })

  it('5. date_time handles mode at vs not_before and fires once at exact instant', () => {
    const targetIso = iso(T0 + 30_000)
    const atWatch = makeWatch({
      type: 'date_time',
      at: targetIso,
      timezone: 'America/New_York',
      mode: 'at',
    })
    const early = evaluateWatch(atWatch, {
      kind: 'tick',
      currentStates: new Map(),
      sourceHealth: new Map(),
      coverageGaps: [],
    }, T0 + 29_999)
    expect(early.reservation).toBeNull()

    const exact = evaluateWatch(atWatch, {
      kind: 'tick',
      currentStates: new Map(),
      sourceHealth: new Map(),
      coverageGaps: [],
    }, T0 + 30_000)
    expect(exact.nextStatus).toBe('matched')
    expect(exact.reservation?.cause).toBe('match')

    // not_before in the past fires immediately on registration_check
    const notBeforeWatch = makeWatch({
      type: 'date_time',
      at: iso(T0 - 5000),
      timezone: 'UTC',
      mode: 'not_before',
    })
    const reg = evaluateWatch(notBeforeWatch, {
      kind: 'registration_check',
      currentStates: new Map(),
      sourceHealth: new Map(),
    }, T0)
    expect(reg.nextStatus).toBe('matched')
    expect(reg.reservation?.cause).toBe('match')
  })

  it('6. missing_expected_event distinguishes genuine absence from stale or missing coverage', () => {
    const cond: EventerCondition = {
      type: 'missing_expected_event',
      family: 'ci',
      event_type: 'heartbeat',
      filters: [],
      window_ms: 60_000,
      deadline_at: iso(T0 + 60_000),
      require_complete_coverage: true,
    }
    const watch = makeWatch(cond, { kind: 'once' })

    // Healthy source, no heartbeat -> matches at deadline
    const healthyMap = new Map([['ci:runner', okSource('ci:runner', 'ci', iso(T0 + 120_000))]])
    const absent = evaluateWatch(watch, {
      kind: 'tick',
      currentStates: new Map(),
      sourceHealth: healthyMap,
      coverageGaps: [],
    }, T0 + 60_000)
    expect(absent.nextStatus).toBe('matched')
    expect(absent.reservation?.cause).toBe('match')

    // Stale source -> NEVER proves absence
    const staleMap = new Map([['ci:runner', { ...okSource('ci:runner', 'ci'), health: 'stale' as const, reason: 'Heartbeat poller stale' }]])
    const stale = evaluateWatch(watch, {
      kind: 'tick',
      currentStates: new Map(),
      sourceHealth: staleMap,
      coverageGaps: [],
    }, T0 + 60_000)
    expect(stale.reservation).toBeNull()
    expect(stale.nextStatus).toBe('expired')
    expect(stale.evaluationStatus).toBe('source_stale')
    expect(stale.outcome?.result).toBe('unknown')

    // Heartbeat observed at exact deadline -> does not fire missing_expected_event
    const seen = evaluateWatch(watch, {
      kind: 'fact',
      event: makeFact({ event_id: 'hb-1', event_type: 'heartbeat', occurred_at: iso(T0 + 60_000), observed_at: iso(T0 + 60_000) }),
      sequence: 11,
      currentStates: new Map(),
      sourceHealth: okSource('ci:runner', 'ci'),
    }, T0 + 60_000)
    const afterSeen = evaluateWatch({ ...watch, progress: seen.progress }, {
      kind: 'tick',
      currentStates: new Map(),
      sourceHealth: healthyMap,
      coverageGaps: [],
    }, T0 + 60_000)
    expect(afterSeen.reservation).toBeNull()
    expect(afterSeen.nextStatus).toBe('expired')
  })

  it('7. count supports 7 consecutive ET daily rounds, interrupted streaks, duplicates, out-of-order, and distinct mode', () => {
    // Start before DST fallback in America/New_York (Nov 1 2026) to verify calendar-day accuracy
    const dstStart = Date.parse('2026-10-29T12:00:00-04:00')
    const dailyCond: EventerCondition = {
      type: 'count',
      mode: 'consecutive',
      target_count: 7,
      timezone: 'America/New_York',
      calendar_period: 'day',
      family: 'resource',
      event_type: 'round.completed',
      filters: [{ field: 'clean', op: 'eq', value: true }],
      reset_on: [{ field: 'clean', op: 'eq', value: false }],
    }
    let watch = makeWatch(dailyCond, { kind: 'once' }, { armed_at_ms: dstStart })
    watch.listener.armed_at = iso(dstStart)

    // 6 clean days do not fire; 7th clean day fires!
    for (let day = 0; day < 7; day++) {
      const ts = dstStart + day * 86_400_000
      const res = evaluateWatch(watch, {
        kind: 'fact',
        event: makeFact({
          event_id: `round-${day}`,
          family: 'resource',
          event_type: 'round.completed',
          occurred_at: iso(ts),
          observed_at: iso(ts),
          fields: { clean: true },
        }),
        sequence: 11 + day,
        currentStates: new Map(),
      }, ts)
      if (day < 6) {
        expect(res.reservation).toBeNull()
        expect(res.outcome?.result).toBe('partial')
        expect(res.nextPartialState?.count).toBe(day + 1)
        watch = { ...watch, progress: res.progress }
      } else {
        expect(res.nextStatus).toBe('matched')
        expect(res.reservation?.cause).toBe('match')
      }
    }

    // Interrupted streak by reset_on
    let interrupted = makeWatch(dailyCond, { kind: 'once' }, { armed_at_ms: dstStart })
    for (let day = 0; day < 4; day++) {
      const ts = dstStart + day * 86_400_000
      const res = evaluateWatch(interrupted, {
        kind: 'fact',
        event: makeFact({
          event_id: `int-${day}`,
          family: 'resource',
          event_type: 'round.completed',
          occurred_at: iso(ts),
          observed_at: iso(ts),
          fields: { clean: day !== 2 },
        }),
        sequence: 11 + day,
        currentStates: new Map(),
      }, ts)
      interrupted = { ...interrupted, progress: res.progress }
      if (day === 2) expect(res.outcome?.result).toBe('reset')
      if (day === 3) expect(res.nextPartialState?.count).toBe(1)
    }

    // Distinct count with rolling window
    const distinctWatch = makeWatch({
      type: 'count',
      mode: 'distinct',
      target_count: 2,
      distinct_by: 'device',
      window_ms: 10_000,
      family: 'resource',
      event_type: 'ping',
      filters: [],
    })
    const d1 = evaluateWatch(distinctWatch, {
      kind: 'fact',
      event: makeFact({ event_id: 'p1', family: 'resource', event_type: 'ping', occurred_at: iso(T0), observed_at: iso(T0), fields: { device: 'a' } }),
      sequence: 11,
      currentStates: new Map(),
    }, T0)
    const d1Dup = evaluateWatch({ ...distinctWatch, progress: d1.progress }, {
      kind: 'fact',
      event: makeFact({ event_id: 'p2', family: 'resource', event_type: 'ping', occurred_at: iso(T0 + 2000), observed_at: iso(T0 + 2000), fields: { device: 'a' } }),
      sequence: 12,
      currentStates: new Map(),
    }, T0 + 2000)
    expect(d1Dup.reservation).toBeNull()
    expect(d1Dup.nextPartialState?.count).toBe(1)
    const d2 = evaluateWatch({ ...distinctWatch, progress: d1Dup.progress }, {
      kind: 'fact',
      event: makeFact({ event_id: 'p3', family: 'resource', event_type: 'ping', occurred_at: iso(T0 + 10_000), observed_at: iso(T0 + 10_000), fields: { device: 'b' } }),
      sequence: 13,
      currentStates: new Map(),
    }, T0 + 10_000)
    expect(d2.nextStatus).toBe('matched')
  })

  it('orders resets and late counts by event time across calendar boundaries', () => {
    const start = Date.parse('2026-03-08T06:30:00Z')
    const hour = 3_600_000
    const count = (mode: 'distinct' | 'consecutive') => {
      const watch = makeWatch({
        type: 'count', mode, target_count: 2, timezone: 'America/New_York',
        ...(mode === 'distinct' ? { distinct_by: 'device', calendar_period: 'day' as const } : { calendar_period: 'hour' as const }),
        filters: [], reset_on: [{ field: 'reset', op: 'eq', value: true }],
      }, { kind: 'once' }, { armed_at_ms: start })
      let sequence = 10
      return (offset: number, device: string, reset = false) => {
        const event = makeFact({ event_id: device, occurred_at: iso(start + offset * hour), fields: { device, reset } })
        const result = evaluateWatch(watch, { kind: 'fact', event, sequence: ++sequence, currentStates: new Map() }, start + 24 * hour)
        watch.progress = result.progress
        return result
      }
    }
    const distinct = count('distinct')
    distinct(3, 'a')
    distinct(2, 'reset', true)
    expect(distinct(1, 'early').reservation).toBeNull()
    expect(distinct(4, 'b').reservation?.cause).toBe('match')
    const consecutive = count('consecutive')
    consecutive(0, 'first')
    consecutive(2, 'later-reset', true)
    expect(consecutive(1, 'second').reservation?.cause).toBe('match')
  })

  it.each(['distinct', 'consecutive'] as const)('matches late %s facts without consuming the active interval', mode => {
    const watch = makeWatch({
      type: 'count', mode, ...(mode === 'distinct' ? { distinct_by: 'device' } : {}), target_count: 2, window_ms: 1000,
      filters: [], reset_on: [{ field: 'reset', op: 'eq', value: true }],
    }, { kind: 'until_cancelled' })
    let sequence = 10
    const send = (offset: number, device: string, reset = false) => {
      const event = makeFact({ event_id: device, occurred_at: iso(T0 + offset), fields: { device, reset } })
      const result = evaluateWatch(watch, { kind: 'fact', event, sequence: ++sequence, currentStates: new Map() }, T0 + 6000)
      watch.progress = result.progress
      return result
    }
    send(1000, 'a')
    send(3000, 'reset', true)
    send(5000, 'c')
    const late = send(2000, 'b')
    expect(late.reservation?.cause).toBe('match')
    expect(late.nextPartialState?.count).toBe(1)
    expect(send(3500, 'late-reset', true).nextPartialState?.count).toBe(1)
    expect(send(5500, 'd').reservation?.cause).toBe('match')
  })

  it.each(['distinct', 'consecutive'] as const)('preserves independent %s intervals without explicit resets', mode => {
    const day = 86_400_000
    for (const calendar of [false, true]) {
      for (const earlierFirst of [true, false]) {
        const watch = makeWatch({
          type: 'count', mode, target_count: 2, filters: [],
          ...(mode === 'distinct' ? { distinct_by: 'device' } : {}),
          ...(calendar ? { calendar_period: 'day' as const, timezone: 'UTC' } : { window_ms: 1000 }),
        }, calendar ? { kind: 'until_date', expires_at: iso(T0 + 10 * day) } : { kind: 'until_cancelled' })
        const gap = calendar ? 5 * day : 5000
        const step = calendar && mode === 'consecutive' ? day : 500
        let sequence = 10
        const send = (offset: number, device: string) => {
          const event = makeFact({ event_id: device, occurred_at: iso(T0 + offset), fields: { device } })
          const result = evaluateWatch(watch, { kind: 'fact', event, sequence: ++sequence, currentStates: new Map() }, T0 + gap + step)
          watch.progress = result.progress
          return result
        }
        expect(send(0, 'a').reservation).toBeNull()
        expect(send(gap, 'c').reservation).toBeNull()
        const first = send(earlierFirst ? step : gap + step, 'b')
        expect(first.reservation?.cause).toBe('match')
        if (earlierFirst) expect(first.nextPartialState?.count).toBe(1)
        expect(send(earlierFirst ? gap + step : step, 'd').reservation?.cause).toBe('match')
      }
    }
  })

  it('8. enforces until_date expiry and paused watches', () => {
    const cond: EventerCondition = { type: 'next_occurrence', family: 'ci', event_type: 'job.ok', filters: [] }
    const untilDate = makeWatch(cond, { kind: 'until_date', expires_at: iso(T0 + 10_000) })

    // Match before expires_at keeps status armed for recurring matches
    const m1 = evaluateWatch(untilDate, {
      kind: 'fact',
      event: makeFact({ event_id: 'j1', event_type: 'job.ok', occurred_at: iso(T0 + 5000), observed_at: iso(T0 + 5000) }),
      sequence: 11,
      currentStates: new Map(),
    }, T0 + 5000)
    expect(m1.nextStatus).toBe('armed')
    expect(m1.reservation?.cause).toBe('match')

    // At exact expires_at -> expired, no match
    const m2 = evaluateWatch({ ...untilDate, progress: m1.progress }, {
      kind: 'fact',
      event: makeFact({ event_id: 'j2', event_type: 'job.ok', occurred_at: iso(T0 + 10_000), observed_at: iso(T0 + 10_000) }),
      sequence: 12,
      currentStates: new Map(),
    }, T0 + 10_000)
    expect(m2.reservation).toBeNull()

    const tickExpire = evaluateWatch({ ...untilDate, progress: m1.progress }, {
      kind: 'tick',
      currentStates: new Map(),
      sourceHealth: new Map(),
      coverageGaps: [],
    }, T0 + 10_000)
    expect(tickExpire.nextStatus).toBe('expired')

    // Paused watch does not evaluate
    const paused = makeWatch(cond, { kind: 'until_cancelled' })
    paused.listener.status = 'paused'
    const pRes = evaluateWatch(paused, {
      kind: 'fact',
      event: makeFact({ event_id: 'j3', event_type: 'job.ok' }),
      sequence: 11,
      currentStates: new Map(),
    }, T0 + 1000)
    expect(pRes.evaluationStatus).toBe('not_evaluated')
    expect(pRes.reservation).toBeNull()
  })

  it('B7-B10: enforces stream catchup before deadline, requires fresh/recent source health at deadline, allows late pre-deadline reads, and isolates unrelated gaps', () => {
    const cond: EventerCondition = {
      type: 'missing_expected_event',
      family: 'ci',
      event_type: 'heartbeat',
      filters: [],
      window_ms: 60_000,
      deadline_at: iso(T0 + 60_000),
      require_complete_coverage: true,
    }
    const watch = makeWatch(cond, { kind: 'once' })
    const healthyRecent = new Map([['ci:runner', okSource('ci:runner', 'ci', iso(T0 + 60_000))]])

    // B7: Consumer still behind at deadline -> waits (stays armed, not timed out or matched)
    const waiting = evaluateWatch(watch, {
      kind: 'tick',
      currentStates: new Map(),
      sourceHealth: healthyRecent,
      coverageGaps: [],
      catchup: {
        graceMs: 30_000,
        streams: new Map([['facts', { stream: 'TINSTAR_FACTS', connected: true, caughtUp: false, caughtUpAtMs: T0 + 50_000, disconnectedSinceMs: null, reason: '5 pending' }]]),
      },
    }, T0 + 60_000)
    expect(waiting.nextStatus).toBe('armed')
    expect(waiting.reservation).toBeNull()
    expect(waiting.evaluationStatus).toBe('not_evaluated')

    // B7: Consumer stays unreachable past graceMs -> absence becomes unknown (expired)
    const incompleteAbsence = evaluateWatch(watch, {
      kind: 'tick',
      currentStates: new Map(),
      sourceHealth: healthyRecent,
      coverageGaps: [],
      catchup: {
        graceMs: 30_000,
        streams: new Map([['facts', { stream: 'TINSTAR_FACTS', connected: false, caughtUp: false, caughtUpAtMs: null, disconnectedSinceMs: T0 + 60_000, reason: 'Disconnected' }]]),
      },
    }, T0 + 90_001)
    expect(incompleteAbsence.nextStatus).toBe('expired')
    expect(incompleteAbsence.outcome?.result).toBe('unknown')
    expect(incompleteAbsence.reservation).toBeNull()

    // B7: once_with_deadline waits while behind, times out with incomplete note after grace, AND still matches a pre-deadline event read late
    const timeoutWatch = makeWatch(
      { type: 'next_occurrence', family: 'ci', event_type: 'job.ok', filters: [] },
      { kind: 'once_with_deadline', deadline_at: iso(T0 + 60_000), notify_on_timeout: true },
    )
    const timeoutWait = evaluateWatch(timeoutWatch, {
      kind: 'tick',
      currentStates: new Map(),
      sourceHealth: healthyRecent,
      coverageGaps: [],
      catchup: {
        graceMs: 30_000,
        streams: new Map([['facts', { stream: 'TINSTAR_FACTS', connected: true, caughtUp: false, caughtUpAtMs: null, disconnectedSinceMs: null, reason: 'backlog' }]]),
      },
    }, T0 + 60_000)
    expect(timeoutWait.nextStatus).toBe('armed')
    expect(timeoutWait.reservation).toBeNull()

    // Pre-deadline event arrives late while watch waited (at T0 + 70s, occurred at T0 + 55s) -> still matches!
    const lateMatch = evaluateWatch({ ...timeoutWatch, progress: timeoutWait.progress }, {
      kind: 'fact',
      event: makeFact({ event_id: 'j-late', event_type: 'job.ok', occurred_at: iso(T0 + 55_000), observed_at: iso(T0 + 70_000) }),
      sequence: 11,
      currentStates: new Map(),
    }, T0 + 70_000)
    expect(lateMatch.nextStatus).toBe('matched')
    expect(lateMatch.reservation?.cause).toBe('match')

    // Timeout sent after grace expires explains coverage was incomplete
    const incompleteTimeout = evaluateWatch(timeoutWatch, {
      kind: 'tick',
      currentStates: new Map(),
      sourceHealth: healthyRecent,
      coverageGaps: [],
      catchup: {
        graceMs: 30_000,
        streams: new Map([['facts', { stream: 'TINSTAR_FACTS', connected: false, caughtUp: false, caughtUpAtMs: null, disconnectedSinceMs: T0 + 60_000, reason: 'Disconnected' }]]),
      },
    }, T0 + 90_001)
    expect(incompleteTimeout.nextStatus).toBe('timed_out')
    expect(incompleteTimeout.reservation?.cause).toBe('timeout')
    expect(incompleteTimeout.nextStatusReason).toMatch(/incomplete/i)

    // B8: Source with old last_success_at (week old) and fresh_until: null -> unknown at deadline
    const oldSourceMap = new Map([['ci:runner', {
      source_id: 'ci:runner',
      provider: 'ci',
      family: 'ci' as const,
      health: 'ok' as const,
      reason: null,
      last_observed_at: iso(T0 - 7 * 86_400_000),
      last_success_at: iso(T0 - 7 * 86_400_000),
      fresh_until: null,
      journal_accounting: null,
    }]])
    const staleAtDeadline = evaluateWatch(watch, {
      kind: 'tick',
      currentStates: new Map(),
      sourceHealth: oldSourceMap,
      coverageGaps: [],
    }, T0 + 60_000)
    expect(staleAtDeadline.nextStatus).toBe('expired')
    expect(staleAtDeadline.outcome?.result).toBe('unknown')
    expect(staleAtDeadline.reservation).toBeNull()

    // B10: Coverage gap in github must NOT make a ci missing_expected_event watch unknown
    const withGithubSourceAndGap = new Map([
      ['ci:runner', okSource('ci:runner', 'ci', iso(T0 + 65_000))],
      ['github:org', okSource('github:org', 'github', iso(T0 + 65_000))],
    ])
    const unrelatedGap = evaluateWatch(watch, {
      kind: 'tick',
      currentStates: new Map(),
      sourceHealth: withGithubSourceAndGap,
      coverageGaps: [{
        gap_id: 'gap-gh-1',
        source_id: 'github:org',
        reason: 'dropped_events',
        expected_count: 2,
        accounted_count: 1,
        missing_count: 1,
        from_cursor: '1',
        to_cursor: '2',
        detected_at: iso(T0 + 30_000),
        detail: 'GitHub gap only',
      }],
    }, T0 + 60_000)
    expect(unrelatedGap.nextStatus).toBe('matched')
    expect(unrelatedGap.reservation?.cause).toBe('match')
  })

  it('7. unchanged state repeats produce identical evaluator matches across next_occurrence, current_state, all_of, count, and missing_expected_event', () => {
    const makeNamedWatch = (id: string, condition: EventerCondition, lifetime: EventerLifetime = { kind: 'once' }): StoredWatch => {
      const base = makeWatch(condition, lifetime)
      return { ...base, listener: { ...base.listener, listener_id: id } }
    }
    const runScenario = (includeRepeats: boolean) => {
      const watches: StoredWatch[] = [
        makeNamedWatch('w-next', { type: 'next_occurrence', family: 'github', event_type: 'pr.merged', filters: [{ field: 'base_branch', op: 'eq', value: 'main' }] }),
        makeNamedWatch('w-state', { type: 'current_state', topic: 'tinstar.state.lab.bench-north', filters: [{ field: 'calibrated', op: 'eq', value: true }] }, { kind: 'until_cancelled' }),
        makeNamedWatch('w-all', {
          type: 'all_of',
          parts: [
            { kind: 'event_in_window', part_id: 'p-evt', window_ms: 60_000, family: 'ci', event_type: 'build.completed', filters: [{ field: 'passed', op: 'eq', value: true }] },
            { kind: 'current_truth', part_id: 'p-st', topic: 'tinstar.state.lab.bench-north', filters: [{ field: 'calibrated', op: 'eq', value: true }] },
          ],
        }),
        makeNamedWatch('w-count', { type: 'count', mode: 'consecutive', family: 'ci', event_type: 'build.completed', filters: [{ field: 'passed', op: 'eq', value: true }], target_count: 2 }),
        makeNamedWatch('w-missing', { type: 'missing_expected_event', family: 'ci', event_type: 'heartbeat', filters: [], window_ms: 60_000, deadline_at: iso(T0 + 60_000), require_complete_coverage: true }),
      ]

      const states = new Map<string, EventerStateObservation>()
      const matches: Array<{ listenerId: string; matchEventId: string | null }> = []
      let seq = 10

      const stepState = (st: EventerStateObservation, atMs: number) => {
        states.set(st.topic, st)
        const src = okSource(st.source_id, st.family, st.fresh_until)
        for (let i = 0; i < watches.length; i++) {
          const d = evaluateWatch(watches[i]!, { kind: 'state', state: st, sequence: ++seq, currentStates: states, sourceHealth: src }, atMs)
          watches[i] = { ...watches[i]!, listener: { ...watches[i]!.listener, status: d.nextStatus }, progress: d.progress }
          if (d.reservation?.cause === 'match') matches.push({ listenerId: watches[i]!.listener.listener_id, matchEventId: d.reservation.matchEventId })
        }
      }

      const stepFact = (ev: EventerFact, atMs: number) => {
        const src = okSource(ev.source_id, ev.family, iso(atMs + 3600_000))
        for (let i = 0; i < watches.length; i++) {
          const d = evaluateWatch(watches[i]!, { kind: 'fact', event: ev, sequence: ++seq, currentStates: states, sourceHealth: src }, atMs)
          watches[i] = { ...watches[i]!, listener: { ...watches[i]!.listener, status: d.nextStatus }, progress: d.progress }
          if (d.reservation?.cause === 'match') matches.push({ listenerId: watches[i]!.listener.listener_id, matchEventId: d.reservation.matchEventId })
        }
      }

      const stepTick = (atMs: number) => {
        const srcMap = new Map([['ci:runner', okSource('ci:runner', 'ci', iso(atMs + 60_000))]])
        for (let i = 0; i < watches.length; i++) {
          const d = evaluateWatch(watches[i]!, { kind: 'tick', currentStates: states, sourceHealth: srcMap, coverageGaps: [] }, atMs)
          watches[i] = { ...watches[i]!, listener: { ...watches[i]!.listener, status: d.nextStatus }, progress: d.progress }
          if (d.reservation?.cause === 'match') matches.push({ listenerId: watches[i]!.listener.listener_id, matchEventId: d.reservation.matchEventId })
        }
      }

      // Initial false state + optional repeats
      stepState(makeState({ event_id: 's-init', revision: 1, observed_at: iso(T0 + 1000), fresh_until: iso(T0 + 30_000), state: { calibrated: false } }), T0 + 1000)
      if (includeRepeats) {
        stepState(makeState({ event_id: 's-rep-1', revision: 2, observed_at: iso(T0 + 2000), fresh_until: iso(T0 + 35_000), state: { calibrated: false } }), T0 + 2000)
        stepState(makeState({ event_id: 's-rep-2', revision: 3, observed_at: iso(T0 + 3000), fresh_until: iso(T0 + 40_000), state: { calibrated: false } }), T0 + 3000)
      }

      // Build 1 + PR merged + Build 2
      stepFact(makeFact({ event_id: 'f-build-1', occurred_at: iso(T0 + 10_000), observed_at: iso(T0 + 10_000) }), T0 + 10_000)
      stepFact(makeFact({ event_id: 'f-pr', family: 'github', event_type: 'pr.merged', occurred_at: iso(T0 + 15_000), observed_at: iso(T0 + 15_000), fields: { base_branch: 'main' } }), T0 + 15_000)
      stepFact(makeFact({ event_id: 'f-build-2', occurred_at: iso(T0 + 20_000), observed_at: iso(T0 + 20_000) }), T0 + 20_000)

      // State turns true -> matches w-state and w-all + optional unchanged repeats
      stepState(makeState({ event_id: 's-true', revision: 4, observed_at: iso(T0 + 25_000), fresh_until: iso(T0 + 90_000), state: { calibrated: true } }), T0 + 25_000)
      if (includeRepeats) {
        stepState(makeState({ event_id: 's-true-rep-1', revision: 5, observed_at: iso(T0 + 30_000), fresh_until: iso(T0 + 95_000), state: { calibrated: true } }), T0 + 30_000)
        stepState(makeState({ event_id: 's-true-rep-2', revision: 6, observed_at: iso(T0 + 35_000), fresh_until: iso(T0 + 100_000), state: { calibrated: true } }), T0 + 35_000)
      }

      // Missing expected event deadline tick
      stepTick(T0 + 60_000)
      return matches
    }

    const withoutRepeats = runScenario(false)
    const withRepeats = runScenario(true)
    expect(withRepeats).toEqual(withoutRepeats)
    expect(withRepeats.map(m => m.listenerId)).toEqual(['w-next', 'w-count', 'w-state', 'w-all', 'w-missing'])
  })
})
