import { describe, expect, it } from 'vitest'
import fixtureBundle from '../../shared/eventer.fixture.json'
import {
  eventerReplayFixtureBundleSchema,
  reconcileJournalAccounting,
  type EventerDelta,
  type EventerHistoryEntry,
  type EventerSnapshot,
} from '../../shared/eventer'
import {
  applyDelta,
  applyHistoryResume,
  applySnapshot,
  cardFreshness,
  cardNodeKey,
  checkStaleness,
  createInitialMonitorState,
  deriveActivePath,
  deriveActivePathAtProgress,
  deriveBackgroundEdges,
  deriveSummaryCounts,
  entryDisplayTime,
  eventNodeKey,
  findLinkedCardKeyForWorker,
  formatAlarmSourceSummary,
  formatCoverageGapEntrySummary,
  formatCoverageGapsSummary,
  formatEntryVerdict,
  formatMonitorTime,
  formatSelectionOutcomeLabel,
  formatSourceName,
  formatTimeZoneLabel,
  isCardOld,
  isListenerEnded,
  isListenerFinished,
  listenerNodeKey,
  MAX_ACTIVE_ANIMATIONS,
  MAX_ENDED_ITEMS,
  type EventerMonitorState,
  MAX_RETAINED_EVENTS,
  partitionGroupItems,
  resolveListenerForOutcome,
  selectMonitorItem,
  setFollowingLatest,
  STALE_FEED_TIMEOUT_MS,
  targetNodeKey,
} from '../store'

const bundle = eventerReplayFixtureBundleSchema.parse(fixtureBundle)
const T0 = Date.parse('2026-10-15T14:05:00Z')

function makeEntry(seq: number, matched = false): EventerHistoryEntry {
  const sec = String(seq % 60).padStart(2, '0')
  const min = String(Math.floor(seq / 60) % 60).padStart(2, '0')
  const hr = String(Math.floor(seq / 3600) % 24).padStart(2, '0')
  const ts = `2026-10-15T${hr}:${min}:${sec}Z`
  return {
    cursor: `ev:seq:${seq}`,
    sequence: seq,
    recorded_at: ts,
    kind: 'fact',
    event: {
      kind: 'fact',
      event_id: `evt-long-${seq}`,
      source_id: 'github:linked-pulls',
      environment: 'prod',
      family: 'github',
      event_type: matched ? 'pr.merged' : 'pr.updated',
      subject: { type: 'pr', id: `github:pr:acme-iot/field-controller#${seq}` },
      observed_at: ts,
      occurred_at: ts,
      timing_honesty: 'source_occurred',
      summary: `Synthetic event #${seq}`,
      evidence_pointer: null,
    },
    evaluation_status: 'complete',
    outcome_summary: matched ? 'matched' : 'no_match',
    outcomes: matched
      ? [
          {
            listener_id: 'sub-demo-101',
            listener_revision: 1,
            result: 'matched',
            reason: 'Matched',
            satisfied_parts: ['pr.merged'],
            pending_parts: [],
            card_key: 'DEMO-101',
            delivery_id: 'del-demo-101',
          },
        ]
      : [],
    affected_card_keys: matched ? ['DEMO-101'] : [],
    delivery_ids: matched ? ['del-demo-101'] : [],
    gap: null,
  }
}

function advance(state: EventerMonitorState, changes: EventerDelta['changes'], now = T0) {
  const sequence = state.sequence! + 1
  const result = applyDelta(state, {
    ...bundle.deltas[0]!, changes, sequence, cursor: `ev:seq:${sequence}`, previous_cursor: state.cursor,
    server_time: new Date(now).toISOString(),
  }, now)
  expect(result.action).toBe('applied')
  return result.state
}

describe('EventerMonitor pure store', () => {
  const initial = applySnapshot(createInitialMonitorState(), bundle.snapshot, T0).state

  it('does not treat history rows as applied feed changes', () => {
    const { state } = applyHistoryResume(initial, bundle.resume_examples[0], T0)
    expect(state.sources).toEqual(initial.sources)
    expect(state.coverage?.sources).toEqual(initial.sources)
    expect(state.cursor).toBe(initial.cursor)
    expect(state.history).toEqual(initial.history)
  })

  it('pages gap rows without counting them as logged or newly arrived events', () => {
    const resume = bundle.resume_examples[1]!
    if (resume.status !== 'history_gap') throw new Error('Expected gap fixture')
    const gap: EventerHistoryEntry = {
      ...makeEntry(7), kind: 'coverage_gap', event: null, gap: resume.gap,
      outcome_summary: 'coverage_gap', evaluation_status: 'partial_coverage',
    }
    const paused = setFollowingLatest({ ...initial, visibleLogLimit: 2 }, false)
    const { state, action } = applyHistoryResume(paused, {
      ...resume, rebuild_required: false, entries: [gap, makeEntry(8)],
    }, T0)
    expect(action).toBe('rebuild_snapshot')
    expect(state.cursor).toBeNull()
    expect(state.history).toHaveLength(8)
    expect(deriveSummaryCounts(state)).toMatchObject({ totalRetained: 7, newSincePause: 1, visibleLogStart: 4 })
  })

  it('keeps a reported gap, older rows and the paused window when rebuilding from a shorter snapshot', () => {
    const selection = { kind: 'event', cursor: initial.history[0]!.cursor, replay: true } as const
    const paused = selectMonitorItem({ ...initial, visibleLogLimit: 6 }, selection)
    const gap = applyHistoryResume(paused, bundle.resume_examples[1], T0).state
    const snap = {
      ...bundle.snapshot,
      snapshot_watermark: { ...bundle.snapshot.snapshot_watermark, sequence: 7, cursor: 'ev:seq:7' },
      recent_history: [makeEntry(7)],
      deliveries: [], listeners: [], targets: [], cards: [],
    }
    const rebuilt = applySnapshot(gap, snap, T0).state
    expect(rebuilt.gaps).toEqual(gap.gaps)
    expect(rebuilt.coverage?.status).toBe('coverage_gap')
    expect(rebuilt.history).toEqual([...initial.history, makeEntry(7)])
    expect(rebuilt.selection).toEqual(selection)
    expect(rebuilt.visibleLogLimit).toBe(7)
    expect(rebuilt.newSincePause).toBe(1)
    expect(rebuilt.deliveries).toEqual(initial.deliveries)
    const recipients = Object.values(initial.deliveries).map(delivery => delivery.recipient)
    expect(rebuilt.targets).toEqual([...new Map(recipients.map(target => [target.target_id, target])).values()])
    const uninterrupted = advance(paused, [{ kind: 'event_evaluated', entry: makeEntry(7) }])
    const verdict = formatEntryVerdict(uninterrupted.history[5]!, uninterrupted)
    expect(verdict.text).toContain('accepted')
    expect(formatEntryVerdict(rebuilt.history[5]!, rebuilt)).toEqual(verdict)
  })

  it.each(['unknown', 'rollback'])('replaces the prior timeline after %s', reason => {
    const paused = selectMonitorItem({
      ...initial, retentionEvictedCount: 3, visibleLogLimit: 6, newSincePause: 2,
    }, { kind: 'event', cursor: 'ev:seq:2', replay: true })
    const gap = applyHistoryResume(paused, bundle.resume_examples[1], T0).state
    const expired = applyHistoryResume(gap, bundle.resume_examples[2], T0).state
    expect(expired.retentionNotice).not.toBeNull()
    const pending = reason === 'unknown' ? applyHistoryResume(expired, {
      schema: bundle.snapshot.schema, status: 'unknown', server_time: bundle.snapshot.server_time,
      reason: 'Unknown cursor',
    }, T0).state : expired
    if (reason === 'unknown') {
      expect(pending.status).toBe('stale')
      expect(pending.retentionNotice).toEqual(expired.retentionNotice)
      expect(pending.lastReliableAt).toBe(gap.lastReliableAt)
      expect(pending.history).toEqual(gap.history)
    }
    const sequence = reason === 'unknown' ? 6 : 2
    const snap = {
      ...bundle.snapshot,
      snapshot_watermark: { ...bundle.snapshot.snapshot_watermark, sequence, cursor: `ev:seq:${sequence}` },
      recent_history: [makeEntry(2, true)], listeners: [], cards: [], deliveries: [], targets: [],
    }
    const fresh = applySnapshot(createInitialMonitorState(), snap, T0)
    expect(fresh.ok).toBe(true)
    expect(applySnapshot(pending, snap, T0)).toEqual(fresh)
  })

  it('extends expiry through the next snapshot only and combines successive interruptions', () => {
    const refusal = bundle.resume_examples[2]!
    const expired = applyHistoryResume(initial, refusal, T0).state
    expect(expired.retentionNotice).toMatchObject({ from: initial.lastReliableAt, to: refusal.server_time })
    expect(applySnapshot(expired, bundle.snapshot, T0).state.retentionNotice?.to).toBe(bundle.snapshot.server_time)
    const snapshot = { ...bundle.snapshot, server_time: '2026-10-25T14:07:00Z' }
    const rebuilt = applySnapshot(expired, snapshot, T0).state
    expect(rebuilt.retentionNotice).toMatchObject({ from: initial.lastReliableAt, to: snapshot.server_time })
    const resumed = applyHistoryResume(rebuilt, bundle.resume_examples[0], T0).state
    const later = applySnapshot(resumed, { ...snapshot, server_time: '2026-10-25T14:08:00Z' }, T0).state
    expect(later.retentionNotice).toEqual(rebuilt.retentionNotice)
    const second = applyHistoryResume(later, { ...refusal, server_time: '2026-10-25T14:09:00Z' }, T0).state
    const to = '2026-10-25T14:10:00Z'
    expect(applySnapshot(second, { ...snapshot, server_time: to }, T0).state.retentionNotice)
      .toMatchObject({ from: initial.lastReliableAt, to })
  })

  it('clears the notice only after eviction moves the oldest event past the gap', () => {
    const expired = applyHistoryResume({ ...initial, lastReliableAt: null }, {
      ...bundle.resume_examples[2], server_time: makeEntry(2).recorded_at,
    }, T0).state
    const history = Array.from({ length: MAX_RETAINED_EVENTS }, (_, i) => makeEntry(i + 1))
    const last = history.at(-1)!
    let state = applySnapshot({ ...expired, history: [] }, {
      ...bundle.snapshot, recent_history: history, server_time: makeEntry(2).recorded_at,
      snapshot_watermark: { ...bundle.snapshot.snapshot_watermark, sequence: last.sequence, cursor: last.cursor },
    }, T0).state
    expect(state.retentionNotice?.from).toBeNull()
    state = advance(state, [{ kind: 'event_evaluated', entry: makeEntry(last.sequence + 1) }])
    expect(state.retentionNotice?.to).toBe(makeEntry(2).recorded_at)
    state = advance(state, [{ kind: 'event_evaluated', entry: makeEntry(last.sequence + 2) }])
    expect(state.retentionNotice).toBeNull()
  })

  it.each([
    { kind: 'event', cursor: 'ev:seq:2', replay: true },
    { kind: 'listener', listenerId: initial.listeners[0]!.listener.listener_id },
    { kind: 'card', cardId: initial.cards[0]!.card.card_id },
    { kind: 'target', targetId: initial.targets[0]!.target_id },
  ] as const)('clears missing $kind selections only when removed', selection => {
    const selected = selectMonitorItem(initial, selection)
    expect(applySnapshot(selected, bundle.snapshot, T0).state.selection).toEqual(selection)
    const empty = { ...bundle.snapshot, listeners: [], cards: [], targets: [], deliveries: [], recent_history: [] }
    expect(applySnapshot(selected, empty, T0).state.selection.kind).toBe('none')
  })

  it('counts unique events across a snapshot rebuild while paused at capacity', () => {
    const history = Array.from({ length: MAX_RETAINED_EVENTS }, (_, i) => makeEntry(i + 1))
    let state = setFollowingLatest({ ...initial, history }, false)
    const next = makeEntry(MAX_RETAINED_EVENTS + 1)
    state = advance(state, [{ kind: 'event_evaluated', entry: next }])
    const last = makeEntry(next.sequence + 1)
    const expired = applyHistoryResume(state, bundle.resume_examples[2], T0).state
    state = applySnapshot(expired, {
      ...bundle.snapshot, recent_history: [next, last],
      snapshot_watermark: { ...bundle.snapshot.snapshot_watermark, sequence: last.sequence, cursor: last.cursor },
    }, T0).state
    expect(state.history).toHaveLength(MAX_RETAINED_EVENTS)
    expect(deriveSummaryCounts(state).newSincePause).toBe(2)
    expect(deriveSummaryCounts(setFollowingLatest(state, true)).newSincePause).toBe(0)
  })

  it('bounds ended records and workers over days of steady hourly deltas', () => {
    let state = initial
    const worker = initial.targets[0]!
    if (worker.kind !== 'worker') throw new Error('Expected worker')
    for (let hour = 1; hour <= 24 * 14; hour++) {
      const entry = makeEntry(state.sequence! + 1, true)
      const deliveryId = `match-${hour}`
      entry.delivery_ids = [deliveryId]
      entry.outcomes[0]!.delivery_id = deliveryId
      state = advance(state, [
        { kind: 'event_evaluated', entry },
        { kind: 'delivery_updated', delivery: {
          ...bundle.snapshot.deliveries[0]!, delivery_id: deliveryId, match_event_id: entry.event!.event_id,
          recipient: { ...worker, target_id: `linked-${hour}` },
        } },
        { kind: 'listener_changed', listener: { ...bundle.snapshot.listeners[0]!, listener_id: `old-${hour}`, status: 'expired' } },
        { kind: 'card_wait_changed', card: { ...bundle.snapshot.cards[0]!, card_id: `old-${hour}`, status: 'Done' } },
        { kind: 'delivery_updated', delivery: {
          ...bundle.snapshot.deliveries[0]!, delivery_id: `timeout-${hour}`, cause: 'timeout', match_event_id: null,
          recipient: { ...worker, target_id: `worker-${hour}`, link_status: 'finished' },
        } },
      ], T0 + hour * 3600000)
    }
    expect(state.listeners.filter(l => l.ended)).toHaveLength(MAX_ENDED_ITEMS)
    expect(state.cards.filter(c => c.ended)).toHaveLength(MAX_ENDED_ITEMS)
    expect(state.listeners.filter(l => !l.ended)).toEqual(initial.listeners.filter(l => !l.ended))
    expect(state.cards.filter(c => !c.ended)).toEqual(initial.cards.filter(c => !c.ended))
    expect(state.listeners.at(-1)?.listener.listener_id).toBe('old-336')
    expect(state.cards.at(-1)?.card.card_id).toBe('old-336')
    expect(state.targets.filter(t => t.target_id.startsWith('linked-'))).toHaveLength(336)
    const entries = Array.from({ length: MAX_RETAINED_EVENTS }, (_, i) => makeEntry(state.sequence! + i + 1))
    state = advance(state, entries.map(entry => ({ kind: 'event_evaluated', entry })), T0 + 15 * 86400000)
    expect(state.deliveries['match-336']).toBeUndefined()
    expect(state.targets.some(t => t.target_id === 'linked-1')).toBe(false)
    expect(state.targets.some(t => t.target_id === 'linked-336')).toBe(true)
    expect(state.targets.length).toBeLessThanOrEqual(initial.targets.length + 2 * MAX_ENDED_ITEMS)
    expect(Object.values(state.deliveries).filter(d => d.cause === 'timeout')).toHaveLength(MAX_ENDED_ITEMS)
  })

  it('evicts by end order while keeping the remaining cards in position', () => {
    const cards = Array.from({ length: MAX_ENDED_ITEMS + 1 }, (_, i) => ({ ...bundle.snapshot.cards[0]!, card_id: `card-${i}` }))
    let state = applySnapshot(initial, { ...bundle.snapshot, cards }, T0).state
    for (const card of [...cards].reverse()) {
      state = advance(state, [{ kind: 'card_wait_changed', card: { ...card, status: 'Done' } }])
    }
    expect(state.cards.map(c => c.card.card_id)).toEqual(cards.slice(0, -1).map(c => c.card_id))
  })

  it('retains timeout evidence through unrelated deltas', () => {
    const delivery = { ...bundle.snapshot.deliveries[0]!, cause: 'timeout' as const, delivery_id: 'timeout', match_event_id: null }
    const updated = advance(initial, [{ kind: 'delivery_updated', delivery }])
    const state = advance(updated, [])
    expect(state.deliveries.timeout).toEqual(delivery)
  })

  it('links late evidence to the original listener revision and updates worker state in place', () => {
    const original = initial.history[1]!
    const entry = { ...original, delivery_ids: [], outcomes: original.outcomes.map(o => ({ ...o, delivery_id: null, card_key: null })) }
    const worker = initial.targets[0]!
    if (worker.kind !== 'worker') throw new Error('Expected worker')
    const delivery = { ...bundle.snapshot.deliveries[0]!, recipient: { ...worker, link_status: 'finished' as const } }
    const start = applySnapshot(initial, { ...bundle.snapshot, recent_history: [entry], deliveries: [] }, T0).state
    const state = advance(start, [{ kind: 'delivery_updated', delivery }])
    expect(state.targets[0]).toEqual(delivery.recipient)
    expect(deriveActivePath(state).activeEdges.map(e => e.stageSpan)).toEqual(['ev-li', 'li-ca', 'ca-wo'])
    expect(formatEntryVerdict(state.history[0]!, state).text).toContain('DEMO-101 → demo-task-401')
  })

  it('recovers coverage after the last stale source reports healthy accounting', () => {
    const source = initial.sources[0]!
    const stale = advance(initial, [{ kind: 'source_health_changed', source: { ...source, health: 'stale' } }])
    expect(stale.coverage?.status).toBe('partial')
    expect(advance(stale, [{ kind: 'source_health_changed', source }]).coverage?.status).toBe('complete')
  })

  it('retains a history gap through source removal and applies later changes in the same delta', () => {
    const publisher = { ...initial.sources[0]!, source_id: 'publish:mate.alpha.sample.v1:fixture:one', health: 'stale' as const, journal_accounting: null }
    const { gaps, status } = reconcileJournalAccounting([publisher], 0, bundle.snapshot.server_time)
    const interrupted = applyHistoryResume(initial, bundle.resume_examples[1], T0).state
    const rebuilt = applySnapshot(interrupted, {
      ...bundle.snapshot, coverage: { ...bundle.snapshot.coverage, status, gaps, sources: [...initial.sources, publisher] },
    }, T0).state
    expect(rebuilt.gaps).toHaveLength(2)
    const removal = { kind: 'source_removed' as const, source_id: publisher.source_id, coverage: bundle.snapshot.coverage }
    const removed = advance(rebuilt, [removal])
    expect(removed.gaps).toEqual(interrupted.gaps)
    expect(removed.coverage).toMatchObject({ status: 'coverage_gap', gaps: interrupted.gaps, sources: initial.sources })
    const stale = { ...initial.sources[0]!, health: 'stale' as const }
    const another = { ...gaps[0]!, gap_id: 'gap:other', source_id: stale.source_id }
    const mixed = advance(rebuilt, [removal, { kind: 'source_health_changed', source: stale }, { kind: 'coverage_gap_recorded', gap: another }])
    expect(mixed.sources[0]).toEqual(stale)
    expect(mixed.gaps).toEqual([...interrupted.gaps, another])
    expect(mixed.coverage).toMatchObject({ status: 'coverage_gap', gaps: mixed.gaps, sources: mixed.sources })
  })

  it('clears only the recovered source health gap from live and rebuilt coverage', () => {
    const publisher = { ...initial.sources[0]!, source_id: 'publish:mate.alpha.sample.v1:fixture:one', provider: 'publish', family: 'team' as const }
    const other = initial.sources[0]!
    const sources = [publisher, other].map(source => ({ ...source, health: 'stale' as const, journal_accounting: null }))
    const { gaps, status } = reconcileJournalAccounting(sources, 0, bundle.snapshot.server_time)
    const snapshot = { ...bundle.snapshot, coverage: { sources, gaps, status, lag_ms: null } }
    const start = applySnapshot(createInitialMonitorState(), snapshot, T0).state
    expect(start.gaps).toHaveLength(2)
    const pending = advance(start, [{ kind: 'source_health_changed', source: { ...publisher, journal_accounting: null } }])
    expect(pending.gaps).toEqual(start.gaps)
    const live = advance(pending, [{ kind: 'source_health_changed', source: publisher }])
    expect(live.gaps).toEqual([gaps[1]])
    expect(live.coverage).toMatchObject({ status: 'coverage_gap', gaps: live.gaps })
    const recovered = advance(live, [{ kind: 'source_health_changed', source: other }])
    expect(recovered.gaps).toEqual([])
    expect(recovered.coverage).toMatchObject({ status: 'complete', gaps: [] })
    const rebuilt = applySnapshot({ ...start, cursor: null }, { ...snapshot, coverage: recovered.coverage! }, T0)
    expect(rebuilt.state.gaps).toEqual([])
    expect(rebuilt.state.coverage).toEqual(recovered.coverage)
  })

  it.each(['source_missing', 'source_stale', 'partial_coverage'] as const)('shows %s on uncertain paths', status => {
    const entry = { ...makeEntry(7), evaluation_status: status, outcome_summary: 'unknown' as const }
    const label = status.replaceAll('_', ' ')
    expect(deriveActivePath({ ...initial, history: [entry] }).outcomeLabel).toBe(label)
    expect(formatEntryVerdict(entry, initial).text).toBe(label)
  })

  it('shows matched routes and incomplete coverage together', () => {
    const entry = { ...initial.history[1]!, evaluation_status: 'partial_coverage' as const }
    for (const text of [deriveActivePath({ ...initial, history: [entry] }).outcomeLabel, formatEntryVerdict(entry, initial).text]) {
      expect(text).toContain('partial coverage')
      expect(text).toContain('DEMO-101 → demo-task-401')
    }
  })

  it('loads the five shared fixture cases without inventing listeners or cards', () => {
    const { ok, state } = applySnapshot(createInitialMonitorState(), bundle.snapshot, T0)
    expect(ok).toBe(true)
    expect(state.hasSnapshot).toBe(true)
    expect(state.status).toBe('live')
    expect(state.cards).toHaveLength(7)
    expect(state.listeners).toHaveLength(7)
    expect(state.history).toHaveLength(6)

    const counts = deriveSummaryCounts(state)
    expect(counts.totalRetained).toBe(6)
    // ev:seq:1 (PR update) and ev:seq:3 (gateway online) are complete no_match
    expect(counts.unmatchedRetained).toBe(2)
    expect(counts.notEvaluatedRetained).toBe(0)

    // Unwired/manual card DEMO-107 stays visible with no background listener wire
    const bgEdges = deriveBackgroundEdges(state)
    expect(bgEdges.some(e => e.toKey === cardNodeKey('jira:demo.atlassian.invalid:10001:90107') && e.stageSpan === 'li-ca')).toBe(false)

    // Direct listener sub-direct-201 wires straight to target:endpoint:demo-hooks without an invented card
    expect(
      bgEdges.some(
        e => e.fromKey === listenerNodeKey('sub-direct-201') && e.toKey === targetNodeKey('target:endpoint:demo-hooks') && e.stageSpan === 'li-wo',
      ),
    ).toBe(true)

    // Case 1: PR #412 update miss fades at listener stage
    const missPr = deriveActivePath(selectMonitorItem(state, { kind: 'event', cursor: 'ev:seq:1', replay: true }))
    expect(missPr.isReplay).toBe(true)
    expect(missPr.missGroupId).toBe('code_ci')
    expect(missPr.activeEdges).toHaveLength(0)

    // Case 1: PR #412 merge reaches worker target with carried_out execution
    const hitPr = deriveActivePath(selectMonitorItem(state, { kind: 'event', cursor: 'ev:seq:2', replay: true }))
    expect(hitPr.missGroupId).toBeNull()
    expect(hitPr.hitKeys).toContain(targetNodeKey('target:worker:mate-alpha:demo-task-401'))
    expect(formatEntryVerdict(bundle.snapshot.recent_history[1]!, state).text).toContain('carried out')

    // Case 2: Gateway online misses unrelated wait
    const missDevice = deriveActivePath(selectMonitorItem(state, { kind: 'event', cursor: 'ev:seq:3', replay: true }))
    expect(missDevice.missGroupId).toBe('lab_ops')
    expect(missDevice.outcomeLabel).toBe('No match')

    // Case 3: Nightly batch satisfies DEMO-103 (accepted, execution not_started) and leaves DEMO-104 partial
    const batchPath = deriveActivePath(selectMonitorItem(state, { kind: 'event', cursor: 'ev:seq:4', replay: true }))
    expect(batchPath.hitKeys).toContain(cardNodeKey('jira:demo.atlassian.invalid:10001:90103'))
    expect(batchPath.halfKeys).toContain(cardNodeKey('jira:demo.atlassian.invalid:10001:90104'))
    expect(batchPath.hitKeys).not.toContain(cardNodeKey('jira:demo.atlassian.invalid:10001:90104'))
    expect(batchPath.outcomeLabel).toContain('DEMO-103 matched')
    expect(batchPath.outcomeLabel).toContain('DEMO-104 still waiting')
    expect(formatEntryVerdict(bundle.snapshot.recent_history[3]!, state).text).toBe('DEMO-103 matched · DEMO-104 held')

    // Case 4: Firmware release note satisfies both DEMO-105 and DEMO-106
    const fwPath = deriveActivePath(selectMonitorItem(state, { kind: 'event', cursor: 'ev:seq:5', replay: true }))
    expect(fwPath.hitKeys).toContain(cardNodeKey('jira:demo.atlassian.invalid:10001:90105'))
    expect(fwPath.hitKeys).toContain(cardNodeKey('jira:demo.atlassian.invalid:10001:90106'))
    expect(fwPath.hitKeys).toContain(targetNodeKey('target:mate:mate-gamma'))

    // Case 5: Direct webhook bulletin routes straight from listener to endpoint without an invented card
    const directPath = deriveActivePath(selectMonitorItem(state, { kind: 'event', cursor: 'ev:seq:6', replay: true }))
    expect(directPath.activeEdges.some(e => e.stageSpan === 'li-wo' && e.toKey === targetNodeKey('target:endpoint:demo-hooks'))).toBe(true)
    expect(directPath.activeEdges.some(e => e.stageSpan === 'li-ca')).toBe(false)
    expect(formatEntryVerdict(bundle.snapshot.recent_history[5]!, state).text).toContain('accepted')
  })

  it('distinguishes not_evaluated from no_match on delta arrival and requests reconnect on cursor mismatch', () => {
    const { state: s1 } = applySnapshot(createInitialMonitorState(), bundle.snapshot, T0)

    // Matching previous_cursor applies cleanly
    const { action, state: s2 } = applyDelta(s1, bundle.deltas[0], T0 + 30_000)
    expect(action).toBe('applied')
    expect(s2.history).toHaveLength(7)
    const counts = deriveSummaryCounts(s2)
    expect(counts.unmatchedRetained).toBe(2)
    expect(counts.notEvaluatedRetained).toBe(1)

    // Out-of-order delta (previous_cursor !== current cursor) refuses to apply and requests reconnect
    const gapDelta: EventerDelta = {
      ...bundle.deltas[0]!,
      previous_cursor: 'ev:seq:99',
      cursor: 'ev:seq:100',
      sequence: 100,
    }
    const resGap = applyDelta(s2, gapDelta, T0 + 40_000)
    expect(resGap.action).toBe('reconnect')
    expect(resGap.state.cursor).toBe('ev:seq:7')
  })

  it('deduplicates repeated deltas, events, and deliveries', () => {
    const { state: s1 } = applySnapshot(createInitialMonitorState(), bundle.snapshot, T0)
    const { state: s2 } = applyDelta(s1, bundle.deltas[0], T0 + 1000)

    // Replaying exact same delta cursor is a noop
    const dupCursor = applyDelta(s2, bundle.deltas[0], T0 + 2000)
    expect(dupCursor.action).toBe('noop')
    expect(dupCursor.state.history).toHaveLength(7)

    // A new cursor carrying an already-seen event_id updates in place instead of duplicating the row
    const duplicateEventDelta: EventerDelta = {
      schema: 'tinstar.eventer.v1',
      server_time: '2026-10-15T14:05:45Z',
      previous_cursor: 'ev:seq:7',
      cursor: 'ev:seq:8',
      sequence: 8,
      replay_side_effects: false,
      changes: [
        {
          kind: 'event_evaluated',
          entry: {
            ...bundle.deltas[0]!.changes[0]!.kind === 'event_evaluated' ? bundle.deltas[0]!.changes[0]!.entry : makeEntry(7),
            cursor: 'ev:seq:8',
            sequence: 8,
            evaluation_status: 'complete',
            outcome_summary: 'no_match',
          },
        },
      ],
    }
    const dupEvt = applyDelta(s2, duplicateEventDelta, T0 + 3000)
    expect(dupEvt.action).toBe('applied')
    expect(dupEvt.state.history).toHaveLength(7)
    expect(dupEvt.state.history[6]!.outcome_summary).toBe('no_match')
  })

  it('handles expired_cursor, history_gap, and malformed payloads without blanking last good state', () => {
    const { state: s1 } = applySnapshot(createInitialMonitorState(), bundle.snapshot, T0)

    // Malformed snapshot retains last good state and appends warning
    const badSnap = applySnapshot(s1, { broken: true }, T0 + 1000)
    expect(badSnap.ok).toBe(false)
    expect(badSnap.state.hasSnapshot).toBe(true)
    expect(badSnap.state.cards).toHaveLength(7)
    expect(badSnap.state.parseWarnings).toHaveLength(1)

    // Malformed delta retains last good state and appends warning
    const badDelta = applyDelta(badSnap.state, { schema: 'wrong' }, T0 + 2000)
    expect(badDelta.action).toBe('warn')
    expect(badDelta.state.cards).toHaveLength(7)
    expect(badDelta.state.parseWarnings).toHaveLength(2)

    const gapResume = applyHistoryResume(s1, bundle.resume_examples[1], T0 + 3000)
    expect(gapResume.action).toBe('rebuild_snapshot')
    expect(gapResume.state.gaps).toHaveLength(1)
    expect(gapResume.state.coverage?.status).toBe('coverage_gap')

    // Expired cursor resume records retention notice and triggers rebuild_snapshot
    const expiredResume = applyHistoryResume(s1, bundle.resume_examples[2], T0 + 4000)
    expect(expiredResume.action).toBe('rebuild_snapshot')
    expect(expiredResume.state.retentionNotice?.reason).toContain('retention floor')
    expect(expiredResume.state.cursor).toBeNull()
  })

  it('marks feed stale after 45s silence and clears animations', () => {
    const { state: s1 } = applySnapshot(createInitialMonitorState(), bundle.snapshot, T0)
    expect(s1.pulses.length).toBeGreaterThan(0)
    expect(checkStaleness(s1, T0 + STALE_FEED_TIMEOUT_MS - 1).status).toBe('live')

    const staleState = checkStaleness(s1, T0 + STALE_FEED_TIMEOUT_MS)
    expect(staleState.status).toBe('stale')
    expect(staleState.pulses).toEqual([])
    expect(staleState.lastReliableAt).toBe(bundle.snapshot.server_time)
  })

  it('preserves historical wiring on replay after a listener or card is reassigned, and keeps ended items dimmed until next snapshot', () => {
    let { state } = applySnapshot(createInitialMonitorState(), bundle.snapshot, T0)

    // Reassign card DEMO-101 to mate-beta and mark listener sub-demo-101 cancelled at rev 2
    const updatedCard = { ...bundle.snapshot.cards[0]!, owner: 'mate-beta', status: 'In Progress' }
    const updatedListener = { ...bundle.snapshot.listeners[0]!, revision: 2, status: 'cancelled' as const }
    const delta: EventerDelta = {
      schema: 'tinstar.eventer.v1',
      server_time: '2026-10-15T14:06:00Z',
      previous_cursor: 'ev:seq:6',
      cursor: 'ev:seq:7',
      sequence: 7,
      replay_side_effects: false,
      changes: [
        { kind: 'card_wait_changed', card: updatedCard },
        { kind: 'listener_changed', listener: updatedListener },
      ],
    }
    state = applyDelta(state, delta, T0 + 60_000).state

    // Ended listener and card stay in place marked ended until next snapshot
    expect(state.listeners[0]!.ended).toBe(true)
    expect(state.cards[0]!.ended).toBe(true)

    // Replaying ev:seq:2 still routes to original worker target target:worker:mate-alpha:demo-task-401 (not mate-beta!)
    const replay = deriveActivePath(selectMonitorItem(state, { kind: 'event', cursor: 'ev:seq:2', replay: true }))
    expect(replay.hitKeys).toContain(targetNodeKey('target:worker:mate-alpha:demo-task-401'))
    expect(replay.hitKeys).not.toContain(targetNodeKey('target:mate:mate-beta'))

    // New snapshot removes items no longer present
    const slimSnap: EventerSnapshot = {
      ...bundle.snapshot,
      snapshot_watermark: { cursor: 'ev:seq:8', sequence: 8, captured_at: '2026-10-15T14:07:00Z' },
      listeners: bundle.snapshot.listeners.slice(1),
      cards: bundle.snapshot.cards.slice(1),
    }
    const rebuilt = applySnapshot(state, slimSnap, T0 + 120_000).state
    expect(rebuilt.listeners.some(l => l.listener.listener_id === 'sub-demo-101')).toBe(false)
    expect(rebuilt.cards.some(c => c.card.card_id === 'jira:demo.atlassian.invalid:10001:90101')).toBe(false)
  })

  it('retains the recorded listener and card route after both leave the snapshot', () => {
    const rebuilt = applySnapshot(initial, { ...bundle.snapshot, listeners: [], cards: [], deliveries: [] }, T0).state
    expect(resolveListenerForOutcome(rebuilt, 'sub-demo-101', 1)).toEqual(bundle.snapshot.listeners[0])
    const replay = deriveActivePath(selectMonitorItem(rebuilt, { kind: 'event', cursor: 'ev:seq:2', replay: true }))
    expect(replay.outcomeLabel).toBe('DEMO-101 → demo-task-401 (mate-alpha)')
    expect(replay.activeEdges.some(edge => edge.stageSpan === 'li-wo')).toBe(false)
    expect(replay.hitKeys).toContain(targetNodeKey(initial.targets[0]!.target_id))
    const batch = deriveActivePath(selectMonitorItem(rebuilt, { kind: 'event', cursor: 'ev:seq:4', replay: true }))
    expect(batch.outcomeLabel).toBe('DEMO-103 matched · DEMO-104 still waiting')
  })

  it('uses the recorded card ID when no card key or registration is available', () => {
    const hit = initial.history[1]!
    const entry = { ...hit, outcomes: hit.outcomes.map(o => ({ ...o, card_key: null })) }
    const delivery = { ...bundle.snapshot.deliveries[0]!, card_key: null }
    const state = applySnapshot(createInitialMonitorState(), {
      ...bundle.snapshot, listeners: [], cards: [], recent_history: [entry], deliveries: [delivery],
    }, T0).state
    expect(deriveActivePath(state).outcomeLabel).toContain(delivery.card_id)
    expect(formatEntryVerdict(entry, state).routePart).toContain(delivery.card_id)
  })

  it('keeps history, deliveries, historical listeners, and pulses bounded over thousands of events', () => {
    let { state } = applySnapshot(createInitialMonitorState(), bundle.snapshot, T0)
    state = setFollowingLatest(state, false)

    // Feed 5,000 events across 500 batched deltas (10 events each)
    let prevCursor = state.cursor!
    let seq = state.sequence!
    for (let batch = 0; batch < 500; batch++) {
      const entries: EventerHistoryEntry[] = []
      for (let j = 0; j < 10; j++) {
        seq++
        entries.push(makeEntry(seq, j % 5 === 0))
      }
      const nextCursor = `ev:seq:${seq}`
      const delta: EventerDelta = {
        schema: 'tinstar.eventer.v1',
        server_time: '2026-10-15T15:00:00Z',
        previous_cursor: prevCursor,
        cursor: nextCursor,
        sequence: seq,
        replay_side_effects: false,
        changes: entries.map(entry => ({ kind: 'event_evaluated' as const, entry })),
      }
      state = applyDelta(state, delta, T0 + batch * 100).state
      prevCursor = nextCursor
    }

    expect(state.history.length).toBe(MAX_RETAINED_EVENTS)
    expect(state.retentionEvictedCount).toBeGreaterThan(4000)
    expect(state.pulses.length).toBeLessThanOrEqual(MAX_ACTIVE_ANIMATIONS)
    expect(Object.keys(state.historicalListeners).length).toBeLessThanOrEqual(20)
    expect(Object.keys(state.deliveries).length).toBeLessThanOrEqual(10)
    expect(state.visibleLogLimit).toBeLessThanOrEqual(MAX_RETAINED_EVENTS)
  })

  it.each(['accepted', 'parked'] as const)('finishes a %s replay without a live card or direct wire', status => {
    const original = bundle.snapshot.deliveries[0]!
    const delivery = status === 'accepted' ? original : {
      ...original, status, parked_reason: 'Receiver unavailable',
      acceptance: { accepted: false, accepted_at: null, receipt_id: null, via: null },
      execution: { status: 'not_started', observed_at: null, evidence_pointer: null, summary: null },
    }
    const { state } = applySnapshot(createInitialMonitorState(), {
      ...bundle.snapshot, cards: [], deliveries: [delivery], recent_history: [bundle.snapshot.recent_history[1]],
    }, T0)
    const path = deriveActivePath(selectMonitorItem(state, { kind: 'event', cursor: 'ev:seq:2', replay: true }))
    const recipient = targetNodeKey(original.recipient.target_id)
    const keys = status === 'parked' ? 'errKeys' : 'hitKeys'
    expect(path.activeEdges.map(edge => edge.stageSpan)).toEqual(['ev-li'])
    expect(deriveActivePathAtProgress(path, 1)[keys]).not.toContain(recipient)
    for (const time of [1.1, 3.41, 4]) {
      const view = deriveActivePathAtProgress(path, time)
      expect(view.stageStatusText).toBe(path.outcomeLabel)
      expect(view[keys]).toContain(recipient)
    }
  })

  it('lights stages sequentially by path progress and highlights listener/card/mate selections as a still picture', () => {
    const { state } = applySnapshot(createInitialMonitorState(), bundle.snapshot, T0)
    const matchPath = deriveActivePath(selectMonitorItem(state, { kind: 'event', cursor: 'ev:seq:2', replay: true }))
    expect(matchPath.isStaticInspection).toBe(false)

    // Before t=1: only event is focused; downstream listener, card, and worker are not lit yet
    const t05 = deriveActivePathAtProgress(matchPath, 0.5)
    expect(t05.focusedKeys).toEqual([eventNodeKey('ev:seq:2')])
    expect(t05.hitKeys).toEqual([])
    expect(t05.stageStatusText).toBe('Incoming')

    // At t=1.2: listener lit, card & worker not yet lit
    const t12 = deriveActivePathAtProgress(matchPath, 1.2)
    expect(t12.hitKeys).toEqual([listenerNodeKey('sub-demo-101')])
    expect(t12.stageStatusText).toBe('Listener matched')

    // At t=2.2: listener & card lit, worker not yet lit
    const t22 = deriveActivePathAtProgress(matchPath, 2.2)
    expect(t22.hitKeys).toEqual([
      listenerNodeKey('sub-demo-101'),
      cardNodeKey('jira:demo.atlassian.invalid:10001:90101'),
    ])
    expect(t22.stageStatusText).toBe('Card reached')

    // At t=3.2 and t=4 (or reduced motion): entire path lit & finished
    const t32 = deriveActivePathAtProgress(matchPath, 3.2)
    expect(t32.hitKeys).toContain(targetNodeKey('target:worker:mate-alpha:demo-task-401'))
    expect(t32.stageStatusText).toBe(matchPath.outcomeLabel)

    // Static inspections (listener, card, target) highlight all existing wiring at once even at progress=0
    for (const sel of [
      { kind: 'listener' as const, listenerId: 'sub-demo-101' },
      { kind: 'card' as const, cardId: 'jira:demo.atlassian.invalid:10001:90101' },
      { kind: 'target' as const, targetId: 'target:mate:mate-alpha' },
    ]) {
      const staticPath = deriveActivePath(selectMonitorItem(state, sel))
      expect(staticPath.isStaticInspection).toBe(true)
      expect(staticPath.activeEdges.length).toBeGreaterThan(0)
      const immediate = deriveActivePathAtProgress(staticPath, 0)
      expect(immediate.hitKeys).toEqual(staticPath.hitKeys)
    }

    // Partial card selection stays amber and stops at the card without lighting a mate
    const partialCardPath = deriveActivePath(
      selectMonitorItem(state, { kind: 'card', cardId: 'jira:demo.atlassian.invalid:10001:90104' }),
    )
    expect(partialCardPath.outcomeTone).toBe('mid')
    expect(partialCardPath.halfKeys).toContain(listenerNodeKey('sub-demo-104'))
    expect(partialCardPath.activeEdges.some(e => e.stageSpan === 'ca-wo')).toBe(false)
    expect(formatEntryVerdict(bundle.snapshot.recent_history[3]!, state).tone).toBe('mid')
  })

  it('resolves linked worker card keys and formats 24-hour times with date only when not today', () => {
    const { state } = applySnapshot(createInitialMonitorState(), bundle.snapshot, T0)
    expect(findLinkedCardKeyForWorker(state, 'target:worker:mate-alpha:demo-task-401')).toBe('DEMO-101')

    const refNow = new Date(2026, 9, 15, 14, 5, 0).getTime()
    const sameDay = new Date(2026, 9, 15, 19, 41, 39).toISOString()
    const otherDay = new Date(2026, 9, 16, 3, 17, 5).toISOString()

    expect(formatMonitorTime(sameDay, refNow)).toBe('19:41:39')
    expect(formatMonitorTime(otherDay, refNow)).toBe('Oct 16 03:17:05')
    expect(formatMonitorTime(sameDay, refNow)).not.toMatch(/AM|PM/i)
    expect(formatTimeZoneLabel(sameDay, refNow).length).toBeGreaterThan(0)
  })

  it('formats listener, card, and target headline labels consistently through one helper', () => {
    const { state } = applySnapshot(createInitialMonitorState(), bundle.snapshot, T0)

    const armedPath = deriveActivePath(selectMonitorItem(state, { kind: 'listener', listenerId: 'sub-demo-102' }))
    expect(armedPath.outcomeLabel).toBe('Armed')
    expect(formatSelectionOutcomeLabel({ kind: 'listener', listener: { ...bundle.snapshot.listeners[1]!, status: 'paused' } })).toBe('Paused')

    const eventCardPath = deriveActivePath(selectMonitorItem(state, { kind: 'card', cardId: 'jira:demo.atlassian.invalid:10001:90101' }))
    expect(eventCardPath.outcomeLabel).toBe('Waiting for event')

    const personCardPath = deriveActivePath(selectMonitorItem(state, { kind: 'card', cardId: 'jira:demo.atlassian.invalid:10001:90102' }))
    expect(personCardPath.outcomeLabel).toBe('Waiting for a person')

    const manualCardPath = deriveActivePath(selectMonitorItem(state, { kind: 'card', cardId: 'jira:demo.atlassian.invalid:10001:90107' }))
    expect(manualCardPath.outcomeLabel).toBe('Waiting for a vendor · manual')

    const targetPath = deriveActivePath(selectMonitorItem(state, { kind: 'target', targetId: 'target:mate:mate-alpha' }))
    expect(targetPath.outcomeLabel).toBe('First Mate')

    const verdict = formatEntryVerdict(bundle.snapshot.recent_history[1]!, state)
    expect(verdict.routePart).toBe('DEMO-101 → demo-task-401 (mate-alpha)')
    expect(verdict.statusPart).toBe('· carried out')
  })

  it('uses event happened time rather than recorded_at and formats missing-event notices plainly', () => {
    const refNow = new Date(2026, 9, 15, 14, 5, 0).getTime()
    const yesterday = new Date(2026, 9, 14, 9, 30, 0).toISOString()
    const earlierToday = new Date(2026, 9, 15, 11, 20, 0).toISOString()
    const receivedNow = new Date(2026, 9, 15, 14, 5, 0).toISOString()

    const baseFact = makeEntry(1)
    expect(baseFact.kind).toBe('fact')
    if (baseFact.kind !== 'fact' || !baseFact.event || baseFact.event.kind !== 'fact') throw new Error('Expected fact')

    const factWithOccurred = {
      ...baseFact,
      recorded_at: receivedNow,
      event: { ...baseFact.event, occurred_at: yesterday, observed_at: earlierToday },
    }
    expect(entryDisplayTime(factWithOccurred)).toBe(yesterday)
    expect(formatMonitorTime(entryDisplayTime(factWithOccurred), refNow)).toBe('Oct 14 09:30:00')

    const factObservedOnly = {
      ...baseFact,
      recorded_at: receivedNow,
      event: { ...baseFact.event, occurred_at: null, timing_honesty: 'observed_only' as const, observed_at: earlierToday },
    }
    expect(entryDisplayTime(factObservedOnly)).toBe(earlierToday)
    expect(formatMonitorTime(entryDisplayTime(factObservedOnly), refNow)).toBe('11:20:00')

    const stateEntry = {
      ...makeEntry(2),
      kind: 'state' as const,
      recorded_at: receivedNow,
      event: { ...bundle.snapshot.current_states[0]!, observed_at: yesterday },
    }
    expect(entryDisplayTime(stateEntry)).toBe(yesterday)

    const gap1 = {
      gap_id: 'gap-1',
      source_id: null,
      reason: 'dropped_events' as const,
      expected_count: 1,
      accounted_count: 0,
      missing_count: 1,
      from_cursor: '1',
      to_cursor: '1',
      detected_at: earlierToday,
      detail: 'Technical stream detail 1',
    }
    const gap2 = {
      ...gap1,
      gap_id: 'gap-2',
      missing_count: 4,
      detected_at: yesterday,
      detail: 'Technical stream detail 2',
    }
    const gapUnknown = {
      ...gap1,
      gap_id: 'gap-3',
      reason: 'unobserved_window' as const,
      expected_count: null,
      accounted_count: null,
      missing_count: null,
      detected_at: yesterday,
      detail: 'not observed before yesterday',
    }

    const zero = { ...gap1, missing_count: 0 }
    const balanced = { ...gap2, missing_count: null, accounted_count: 1 }
    expect(formatCoverageGapEntrySummary(zero, refNow)).toBe('Some events may be missing since 11:20:00')
    expect(formatCoverageGapsSummary([balanced, gapUnknown], refNow)).toBe('Some events may be missing since Oct 14 09:30:00')
    expect(formatCoverageGapsSummary([gap1, balanced], refNow)).toBe('At least 1 event missing since Oct 14 09:30:00')
    expect(formatCoverageGapEntrySummary(gap1, refNow)).toBe('1 event missing since 11:20:00')
    expect(formatCoverageGapsSummary([gap1, gap2], refNow)).toBe('5 events missing since Oct 14 09:30:00')
    expect(formatCoverageGapsSummary([gapUnknown], refNow)).toBe('Some events may be missing since Oct 14 09:30:00')
    expect(formatCoverageGapsSummary([gap1, gapUnknown], refNow)).toBe('At least 1 event missing since Oct 14 09:30:00')
  })

  it('treats missing card freshness as unknown (never fresh) and updates unwired cards across deltas', () => {
    const baseCard = bundle.snapshot.cards[0]!
    expect(cardFreshness({ freshness: undefined })).toBe('unknown')
    expect(isCardOld({ freshness: undefined })).toBe(false)
    expect(isCardOld({ freshness: 'fresh' })).toBe(false)
    expect(isCardOld({ freshness: 'stale' })).toBe(true)

    const unwiredCard = {
      ...baseCard,
      card_id: 'jira:demo.atlassian.invalid:10001:90999',
      card_key: 'DEMO-999',
      wiring_status: 'unwired' as const,
      listener_ids: [],
      freshness: 'fresh' as const,
    }
    let state = applySnapshot(createInitialMonitorState(), { ...bundle.snapshot, cards: [unwiredCard] }, T0).state
    expect(state.cards[0]?.ended).toBe(false)

    state = advance(state, [{ kind: 'card_wait_changed', card: { ...unwiredCard, freshness: 'stale' } }], T0 + 10_000)
    expect(isCardOld(state.cards[0]!.card)).toBe(true)

    state = advance(state, [{ kind: 'card_wait_changed', card: { ...unwiredCard, status: 'Done', freshness: 'fresh' } }], T0 + 20_000)
    expect(state.cards[0]?.ended).toBe(true)
    state = selectMonitorItem(state, { kind: 'card', cardId: unwiredCard.card_id })
    state = advance(state, [{ kind: 'card_removed', card_id: 'another-card' }], T0 + 25_000)
    expect(state.selection).toEqual({ kind: 'card', cardId: unwiredCard.card_id })
    state = advance(state, [{ kind: 'card_removed', card_id: unwiredCard.card_id }], T0 + 30_000)
    expect(state.cards).toEqual([])
    expect(state.selection).toEqual({ kind: 'none' })
  })

  it('keeps failed_to_arm active for display without changing isListenerEnded trimming semantics', () => {
    expect(isListenerEnded('armed')).toBe(false)
    expect(isListenerEnded('paused')).toBe(false)
    expect(isListenerEnded('failed_to_arm')).toBe(true)
    expect(isListenerEnded('matched')).toBe(true)

    expect(isListenerFinished('armed')).toBe(false)
    expect(isListenerFinished('paused')).toBe(false)
    expect(isListenerFinished('failed_to_arm')).toBe(false)
    for (const status of ['matched', 'timed_out', 'expired', 'cancelled'] as const) {
      expect(isListenerFinished(status)).toBe(true)
    }

    const items = [
      { id: 'f1', finished: true, pinned: false },
      { id: 'a1', finished: false, pinned: false },
      { id: 'f2', finished: true, pinned: true },
      { id: 'a2', finished: false, pinned: false },
    ]
    const collapsed = partitionGroupItems(items, {
      isFinished: item => item.finished,
      isPinned: item => item.pinned,
      activeExpanded: false,
      finishedExpanded: false,
      maxActiveVisible: 1,
    })
    expect(collapsed.visibleActive.map(i => i.id)).toEqual(['a1'])
    expect(collapsed.hiddenActiveCount).toBe(1)
    expect(collapsed.visibleFinished.map(i => i.id)).toEqual(['f2'])
    expect(collapsed.collapsibleFinishedCount).toBe(1)
    expect(collapsed.totalFinishedCount).toBe(2)

    const expanded = partitionGroupItems(items, {
      isFinished: item => item.finished,
      isPinned: item => item.pinned,
      activeExpanded: true,
      finishedExpanded: true,
      maxActiveVisible: 1,
    })
    expect(expanded.visibleActive.map(i => i.id)).toEqual(['a1', 'a2'])
    expect(expanded.visibleFinished.map(i => i.id)).toEqual(['f1', 'f2'])
  })

  it('formats plain source names and alarm summaries', () => {
    expect(formatSourceName({ source_id: 'jira:cloud:demo:project:10001', family: 'jira' })).toBe('Jira')
    expect(formatSourceName({ source_id: 'jira:cloud:demo:project:10001:state', family: 'jira' })).toBe('Jira status')
    expect(formatSourceName({ source_id: 'github:workflow-completion', family: 'ci' })).toBe('CI runs')
    expect(formatSourceName({ source_id: 'github:workflow-deployment', family: 'deployment' })).toBe('Deployments')
    expect(formatSourceName({ source_id: 'github:demo-release-state', family: 'release' })).toBe('Release status')
    expect(formatSourceName({ source_id: 'github:demo-release-tags', family: 'github' })).toBe('Version tags')
    expect(formatSourceName({ source_id: 'guardian:lab:GW-DEMO-1', family: 'guardian' })).toBe('Gateway GW-DEMO-1')
    expect(formatSourceName({ source_id: 'board:jira', family: 'jira' })).toBe('Tin Star board')
    expect(formatSourceName({ source_id: 'partner:custom-feed', family: 'partner' })).toBe('Partner')

    const lastSuccess = '2026-10-15T14:01:00Z'
    const summary = formatAlarmSourceSummary({
      source_id: 'github:demo-release-state',
      family: 'release',
      health: 'unavailable',
      last_success_at: lastSuccess,
      last_observed_at: '2026-10-15T14:04:00Z',
    }, T0)
    const localTime = new Date(lastSuccess).toLocaleTimeString('en-US', {
      hourCycle: 'h23',
      timeZoneName: 'short',
    })
    expect(summary).toBe(`Release status is not available since ${localTime}`)
  })

  it.each(['no_match', 'unknown'] as const)('routes a notified %s timeout without reporting a match', result => {
    const base = makeEntry(7, true)
    const delivery = { ...bundle.snapshot.deliveries[0]!, cause: 'timeout' as const, match_event_id: null }
    const entry: EventerHistoryEntry = {
      ...base,
      evaluation_status: result === 'unknown' ? 'partial_coverage' : 'complete',
      outcome_summary: result,
      outcomes: [{
        ...base.outcomes[0]!,
        result,
        reason: 'Deadline passed',
        satisfied_parts: [],
        delivery_id: result === 'unknown' ? delivery.delivery_id : null,
      }],
      delivery_ids: result === 'unknown' ? [] : [delivery.delivery_id],
    }
    const state = { ...initial, history: [entry], deliveries: { [delivery.delivery_id]: delivery } }
    const path = deriveActivePath(state)
    expect(path.hitKeys).toContain(targetNodeKey(delivery.recipient.target_id))
    expect(deriveActivePathAtProgress(path, 1.5).stageStatusText).toBe('time ran out')
    for (const label of [path.outcomeLabel, formatEntryVerdict(entry, state).text]) {
      expect(label).toContain('time ran out')
      expect(label).toContain(delivery.recipient.display_name)
      expect(label).not.toMatch(/match/i)
      if (result === 'unknown') expect(label).toContain('partial coverage')
    }
    const silent = { ...state, deliveries: {} }
    const expected = result === 'unknown' ? 'partial coverage' : 'No match'
    expect(deriveActivePath(silent).outcomeLabel).toBe(expected)
    expect(formatEntryVerdict(entry, silent).text).toBe(expected)
  })

  it('turns a reminder history entry into a log line with receiver and a drawn route', () => {
    const dueAt = '2026-10-15T14:06:00.000Z'
    const observedAt = '2026-10-15T14:06:01.000Z'
    const baseTarget = bundle.snapshot.targets[0]!
    const baseCard = bundle.snapshot.cards[0]!
    const reminderListener = {
      ...bundle.snapshot.listeners[0]!,
      listener_id: 'sub-rem-1',
      revision: 1,
      family: 'timer' as const,
      label: 'Check deploy status',
      condition: { type: 'date_time' as const, at: dueAt, timezone: 'UTC', mode: 'at' as const },
      lifetime: { kind: 'once' as const },
      status: 'matched' as const,
      status_reason: `Timer fired: Scheduled time ${dueAt} (UTC) reached`,
      action: { kind: 'wake_me' as const, target_id: baseTarget.target_id, message: 'Check deploy status' },
      card_binding: null,
      partial_state: null,
    }
    const reminderDelivery = {
      ...bundle.snapshot.deliveries[0]!,
      delivery_id: 'del-rem-1',
      listener_id: reminderListener.listener_id,
      listener_revision: 1,
      cause: 'match' as const,
      match_event_id: `timer:${reminderListener.listener_id}:1:${dueAt}`,
      card_id: null,
      card_key: null,
      recipient: baseTarget,
    }
    const reminderEntry: EventerHistoryEntry = {
      cursor: 'ev:seq:99',
      sequence: 99,
      recorded_at: observedAt,
      kind: 'fact',
      event: {
        kind: 'fact',
        event_id: reminderDelivery.match_event_id!,
        source_id: 'eventer:timer',
        environment: 'prod',
        family: 'timer',
        event_type: 'timer.fired',
        subject: { type: 'listener', id: reminderListener.listener_id },
        observed_at: observedAt,
        occurred_at: dueAt,
        timing_honesty: 'source_occurred',
        summary: reminderListener.label,
        evidence_pointer: null,
      },
      evaluation_status: 'complete',
      outcome_summary: 'matched',
      outcomes: [{
        listener_id: reminderListener.listener_id,
        listener_revision: 1,
        result: 'matched',
        reason: reminderListener.status_reason,
        satisfied_parts: ['date_time'],
        pending_parts: [],
        card_key: null,
        delivery_id: reminderDelivery.delivery_id,
      }],
      affected_card_keys: [],
      delivery_ids: [reminderDelivery.delivery_id],
      gap: null,
    }

    const directState = applySnapshot(createInitialMonitorState(), {
      ...bundle.snapshot,
      snapshot_watermark: { ...bundle.snapshot.snapshot_watermark, cursor: 'ev:seq:99', sequence: 99 },
      listeners: [reminderListener],
      deliveries: [reminderDelivery],
      recent_history: [reminderEntry],
    }, Date.parse(observedAt)).state

    expect(entryDisplayTime(reminderEntry)).toBe(dueAt)
    expect(formatEntryVerdict(reminderEntry, directState).text).toContain(baseTarget.display_name)
    const directPath = deriveActivePath(directState)
    expect(directPath.headline).toBe('Check deploy status')
    expect(directPath.outcomeLabel).toBe(`Direct → ${baseTarget.display_name}`)
    expect(directPath.activeEdges.map(e => [e.fromKey, e.toKey])).toEqual([
      [eventNodeKey(reminderEntry.cursor), listenerNodeKey(reminderListener.listener_id)],
      [listenerNodeKey(reminderListener.listener_id), targetNodeKey(baseTarget.target_id)],
    ])

    // Card-bound reminder routes event -> listener -> card -> receiver
    const boundListener = {
      ...reminderListener,
      listener_id: 'sub-rem-card',
      card_binding: { card_id: baseCard.card_id, card_key: baseCard.card_key, wait_generation: 'wg-1' },
    }
    const boundDelivery = {
      ...reminderDelivery,
      delivery_id: 'del-rem-card',
      listener_id: boundListener.listener_id,
      match_event_id: `timer:${boundListener.listener_id}:1:${dueAt}`,
      card_id: baseCard.card_id,
      card_key: baseCard.card_key,
    }
    const boundEntry: EventerHistoryEntry = {
      ...reminderEntry,
      cursor: 'ev:seq:100',
      sequence: 100,
      event: { ...reminderEntry.event!, event_id: boundDelivery.match_event_id! },
      outcomes: [{
        ...reminderEntry.outcomes[0]!,
        listener_id: boundListener.listener_id,
        card_key: baseCard.card_key,
        delivery_id: boundDelivery.delivery_id,
      }],
      affected_card_keys: [baseCard.card_key],
      delivery_ids: [boundDelivery.delivery_id],
    }
    const cardState = applySnapshot(createInitialMonitorState(), {
      ...bundle.snapshot,
      snapshot_watermark: { ...bundle.snapshot.snapshot_watermark, cursor: 'ev:seq:100', sequence: 100 },
      listeners: [boundListener],
      cards: [{ ...baseCard, listener_ids: [boundListener.listener_id] }],
      deliveries: [boundDelivery],
      recent_history: [boundEntry],
    }, Date.parse(observedAt)).state

    expect(formatEntryVerdict(boundEntry, cardState).text).toContain(`${baseCard.card_key} → ${baseTarget.display_name}`)
    const cardPath = deriveActivePath(cardState)
    expect(cardPath.outcomeLabel).toBe(`${baseCard.card_key} → ${baseTarget.display_name}`)
    expect(cardPath.activeEdges.map(e => [e.fromKey, e.toKey])).toEqual([
      [eventNodeKey(boundEntry.cursor), listenerNodeKey(boundListener.listener_id)],
      [listenerNodeKey(boundListener.listener_id), cardNodeKey(baseCard.card_id)],
      [cardNodeKey(baseCard.card_id), targetNodeKey(baseTarget.target_id)],
    ])
  })
})
