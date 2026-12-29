import { isBoardSource } from '../../shared/eventer'
import type {
  EventerCompositePart,
  EventerCondition,
  EventerCoverageGap,
  EventerEvaluationStatus,
  EventerFact,
  EventerFamily,
  EventerLifetime,
  EventerListener,
  EventerListenerOutcome,
  EventerSourceHealth,
  EventerStateObservation,
} from '../../shared/eventer'
import { matchesFactSpec, matchesFilters, readPredicateField } from './predicates'
import type {
  CountEventRecord,
  EvaluationDecision,
  EvaluationInput,
  PartProgress,
  StoredWatch,
  StreamCategory,
  TickCatchupContext,
  WatchProgress,
} from './types'

const MAX_SEEN_EVENT_IDS = 2048
const MAX_COUNT_RECORDS = 2048

function cloneProgress(progress: WatchProgress): WatchProgress {
  return {
    ...progress,
    seen_event_ids: [...progress.seen_event_ids],
    parts: Object.fromEntries(Object.entries(progress.parts).map(([k, v]) => [k, { ...v }])),
    part_last_state_matched: { ...progress.part_last_state_matched },
    part_last_state_event_id: { ...progress.part_last_state_event_id },
    part_last_state_revision: { ...progress.part_last_state_revision },
    part_last_state_observed_at_ms: { ...progress.part_last_state_observed_at_ms },
    count_records: progress.count_records.map(r => ({ ...r })),
    count_distinct_keys: progress.count_distinct_keys.map(d => ({ ...d })),
  }
}

function recordSeenEventId(progress: WatchProgress, eventId: string): void {
  if (progress.seen_event_ids.includes(eventId)) return
  progress.seen_event_ids.push(eventId)
  if (progress.seen_event_ids.length > MAX_SEEN_EVENT_IDS) {
    progress.seen_event_ids.splice(0, progress.seen_event_ids.length - MAX_SEEN_EVENT_IDS)
  }
}

export function isValidIanaTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone })
    return true
  } catch {
    return false
  }
}

/**
 * Formats a UTC millisecond timestamp into a deterministic calendar bucket
 * string for a local day or UTC hour.
 */
export function calendarPeriodKey(
  ms: number,
  timezone: string,
  period: 'hour' | 'day',
): string {
  if (period === 'hour') return new Date(ms).toISOString().slice(0, 13)
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  })
  const parts = Object.fromEntries(formatter.formatToParts(ms).map(part => [part.type, part.value]))
  return `${parts.year}-${parts.month}-${parts.day}`
}

function periodStepDelta(earlierKey: string, laterKey: string, period: 'hour' | 'day'): number {
  const suffix = period === 'hour' ? ':00:00Z' : 'T00:00:00Z'
  return (Date.parse(laterKey + suffix) - Date.parse(earlierKey + suffix)) / (period === 'hour' ? 3_600_000 : 86_400_000)
}

export function factEventTimeMs(event: EventerFact): number {
  if (event.timing_honesty === 'source_occurred' && event.occurred_at !== null) {
    return Date.parse(event.occurred_at)
  }
  return Date.parse(event.observed_at)
}

function isFactAtOrAfterRegistration(
  watch: StoredWatch,
  event: EventerFact,
  sequence: number,
): boolean {
  if (sequence <= watch.armed_after_seq) return false
  return factEventTimeMs(event) >= watch.armed_at_ms
}

function evaluateStateTruth(
  state: EventerStateObservation | undefined,
  filters: EventerCondition extends never ? never : readonly { field: string; op: 'eq' | 'neq' | 'in' | 'gt' | 'gte' | 'lt' | 'lte' | 'exists' | 'contains'; value?: unknown }[],
  nowMs: number,
  prev: {
    eventId: string | null
    revision: number | null
    observedAtMs: number | null
    lastMatched: boolean
  },
): {
  kind: 'matched' | 'no_match' | 'duplicate' | 'out_of_order' | 'stale' | 'missing' | 'future'
  matched: boolean
  evaluationStatus: EventerEvaluationStatus
  nextPrev: typeof prev
  reason: string
} {
  if (!state) {
    return {
      kind: 'missing',
      matched: false,
      evaluationStatus: 'source_missing',
      nextPrev: prev,
      reason: 'No state observation available for topic',
    }
  }
  const observedMs = Date.parse(state.observed_at)
  const freshUntilMs = Date.parse(state.fresh_until)
  if (state.event_id === prev.eventId) {
    return {
      kind: 'duplicate',
      matched: false,
      evaluationStatus: 'complete',
      nextPrev: prev,
      reason: 'Duplicate state observation ignored',
    }
  }
  if (state.revision !== null && prev.revision !== null && state.revision < prev.revision) {
    return {
      kind: 'out_of_order',
      matched: false,
      evaluationStatus: 'complete',
      nextPrev: prev,
      reason: 'Out-of-order older state revision ignored',
    }
  }
  if (prev.observedAtMs !== null && observedMs < prev.observedAtMs) {
    return {
      kind: 'out_of_order',
      matched: false,
      evaluationStatus: 'complete',
      nextPrev: prev,
      reason: 'Out-of-order older state observation ignored',
    }
  }
  if (state.freshness === 'stale' || (state.freshness === 'fresh' && nowMs >= freshUntilMs)) {
    return {
      kind: 'stale',
      matched: false,
      evaluationStatus: 'source_stale',
      nextPrev: {
        ...prev,
        eventId: state.event_id,
        revision: state.revision ?? prev.revision,
        observedAtMs: observedMs,
      },
      reason: state.freshness === 'stale' ? 'State source is stale' : 'State observation freshness expired',
    }
  }
  if (state.freshness !== 'fresh' || state.state === null) {
    return {
      kind: 'missing',
      matched: false,
      evaluationStatus: 'source_missing',
      nextPrev: {
        ...prev,
        eventId: state.event_id,
        revision: state.revision ?? prev.revision,
        observedAtMs: observedMs,
      },
      reason: `State observation is ${state.freshness}`,
    }
  }
  if (observedMs > nowMs) {
    return {
      kind: 'future',
      matched: false,
      evaluationStatus: 'not_evaluated',
      nextPrev: prev,
      reason: 'State observation timestamp is ahead of clock',
    }
  }
  const matches = matchesFilters(filters as Parameters<typeof matchesFilters>[0], state)
  return {
    kind: matches ? 'matched' : 'no_match',
    matched: matches,
    evaluationStatus: 'complete',
    nextPrev: {
      eventId: state.event_id,
      revision: state.revision ?? prev.revision,
      observedAtMs: observedMs,
      lastMatched: matches,
    },
    reason: matches ? 'State truth matches condition' : 'State truth does not match condition',
  }
}

export function computeNextDueAtMs(
  condition: EventerCondition,
  lifetime: EventerLifetime,
  progress: WatchProgress,
  partialState: EventerListener['partial_state'],
): number | null {
  const candidates: number[] = []
  if (lifetime.kind === 'once_with_deadline') {
    candidates.push(Date.parse(lifetime.deadline_at))
  } else if (lifetime.kind === 'until_date') {
    candidates.push(Date.parse(lifetime.expires_at))
  }
  if (condition.type === 'date_time' && !progress.timer_fired) {
    candidates.push(Date.parse(condition.at))
  }
  if (condition.type === 'missing_expected_event') {
    candidates.push(Date.parse(condition.deadline_at))
  }
  if (partialState?.window_expires_at) {
    candidates.push(Date.parse(partialState.window_expires_at) + 1)
  }
  if (!candidates.length) return null
  return Math.min(...candidates)
}

export function isRecurring(lifetime: EventerLifetime): boolean {
  return lifetime.kind === 'until_date' || lifetime.kind === 'until_cancelled'
}

function withinLifetimeForMatch(
  lifetime: EventerLifetime,
  nowMs: number,
  eventMs?: number,
): boolean {
  if (lifetime.kind === 'once_with_deadline') {
    const deadlineMs = Date.parse(lifetime.deadline_at)
    // Events occurring at or before deadline_at remain eligible even if read slightly late.
    return eventMs !== undefined ? eventMs <= deadlineMs : nowMs <= deadlineMs
  }
  if (lifetime.kind === 'until_date') {
    const expiresMs = Date.parse(lifetime.expires_at)
    return eventMs !== undefined ? eventMs < expiresMs : nowMs < expiresMs
  }
  return true
}

function requiredStreamsForCondition(condition: EventerCondition): StreamCategory[] {
  switch (condition.type) {
    case 'next_occurrence':
    case 'missing_expected_event':
    case 'count':
      return ['facts']
    case 'current_state':
      return ['states', 'workflows']
    case 'all_of':
    case 'any_of': {
      const needed = new Set<StreamCategory>()
      for (const part of condition.parts) {
        if (part.kind === 'event_in_window') needed.add('facts')
        else {
          needed.add('states')
          needed.add('workflows')
        }
      }
      return [...needed]
    }
    case 'date_time':
      return []
  }
}

function checkCatchupForDeadline(
  condition: EventerCondition,
  deadlineMs: number,
  nowMs: number,
  catchup: TickCatchupContext | undefined,
): { status: 'ready' | 'wait' | 'incomplete'; detail: string | null } {
  if (!catchup || catchup.streams.size === 0) return { status: 'ready', detail: null }
  const required = requiredStreamsForCondition(condition)
  const behind: string[] = []
  for (const cat of required) {
    const st = catchup.streams.get(cat)
    if (!st) continue
    const readyPastDeadline = st.connected && st.caughtUp && st.caughtUpAtMs !== null && st.caughtUpAtMs >= deadlineMs
    if (!readyPastDeadline) {
      behind.push(`${st.stream}${st.reason ? ` (${st.reason})` : st.connected ? ' (backlog pending)' : ' (disconnected)'}`)
    }
  }
  if (behind.length === 0) return { status: 'ready', detail: null }
  if (nowMs < deadlineMs + catchup.graceMs) {
    return { status: 'wait', detail: `Waiting for stream catch-up past deadline: ${behind.join(', ')}` }
  }
  return {
    status: 'incomplete',
    detail: `Upstream stream consumer remained behind or disconnected past deadline (${behind.join(', ')})`,
  }
}

function makeOutcome(
  listener: EventerListener,
  result: EventerListenerOutcome['result'],
  reason: string | null,
  satisfiedParts: string[] = [],
  pendingParts: string[] = [],
  deliveryId: string | null = null,
): EventerListenerOutcome {
  return {
    listener_id: listener.listener_id,
    listener_revision: listener.revision,
    result,
    reason,
    satisfied_parts: satisfiedParts,
    pending_parts: pendingParts,
    card_key: listener.card_binding?.card_key ?? null,
    delivery_id: deliveryId,
  }
}

export function buildPartialState(
  condition: EventerCondition,
  progress: WatchProgress,
  nowMs: number,
  currentStates: ReadonlyMap<string, EventerStateObservation>,
): EventerListener['partial_state'] {
  if (condition.type === 'all_of' || condition.type === 'any_of') {
    const satisfied: string[] = []
    const pending: string[] = []
    let minExpire: number | null = null
    for (const part of condition.parts) {
      if (part.kind === 'event_in_window') {
        const p = progress.parts[part.part_id]
        if (p?.satisfied && p.expires_at_ms !== null && nowMs <= p.expires_at_ms) {
          satisfied.push(part.part_id)
          minExpire = minExpire === null ? p.expires_at_ms : Math.min(minExpire, p.expires_at_ms)
        } else {
          pending.push(part.part_id)
        }
      } else {
        const st = currentStates.get(part.topic)
        const check = evaluateStateTruth(st, part.filters, nowMs, {
          eventId: null,
          revision: null,
          observedAtMs: null,
          lastMatched: false,
        })
        if (check.matched) satisfied.push(part.part_id)
        else pending.push(part.part_id)
      }
    }
    if (!satisfied.length && !pending.length) return null
    return {
      satisfied_parts: satisfied,
      pending_parts: pending,
      window_expires_at: minExpire === null ? null : new Date(minExpire).toISOString(),
    }
  }
  if (condition.type === 'count') {
    return {
      satisfied_parts: [],
      pending_parts: [],
      count: condition.mode === 'distinct' ? progress.count_distinct_keys.length : progress.count_streak,
      target_count: condition.target_count,
      window_expires_at: null,
    }
  }
  return null
}

export function stateTopics(condition: EventerCondition): string[] {
  if (condition.type === 'current_state') return [condition.topic]
  if (condition.type === 'all_of' || condition.type === 'any_of') {
    return condition.parts.flatMap(part => part.kind === 'current_truth' ? [part.topic] : [])
  }
  return []
}

function isSourceHealthyFor(
  sourceHealth: ReadonlyMap<string, EventerSourceHealth>,
  family: EventerFamily | undefined,
  nowMs: number,
  requireFreshThroughMs?: number,
): { ok: boolean; status: EventerEvaluationStatus; reason: string | null } {
  const checkOne = (s: EventerSourceHealth): { ok: boolean; status: EventerEvaluationStatus; reason: string | null } | null => {
    if (s.source_id === 'github:workflow-completion' && (!s.workflow_scan || !s.fresh_until)) {
      return { ok: false, status: 'unknown', reason: 'No CI scan report covers this window' }
    }
    if (s.health === 'stale' || (s.fresh_until !== null && Date.parse(s.fresh_until) < nowMs)) {
      return { ok: false, status: 'source_stale', reason: s.reason ?? `Source ${s.source_id} is stale` }
    }
    if (s.health !== 'ok') {
      const status: EventerEvaluationStatus = s.health === 'partial' ? 'partial_coverage'
        : s.health === 'unavailable' || s.health === 'unconnected' ? 'source_missing'
          : 'unknown'
      return { ok: false, status, reason: s.reason ?? `Source ${s.source_id} is ${s.health}` }
    }
    if (requireFreshThroughMs !== undefined) {
      const freshUntilOk = s.fresh_until !== null && Date.parse(s.fresh_until) >= requireFreshThroughMs
      const lastSuccessOk = s.last_success_at !== null && Date.parse(s.last_success_at) >= requireFreshThroughMs
      if (!freshUntilOk && !lastSuccessOk) {
        return {
          ok: false,
          status: 'source_stale',
          reason: `Source ${s.source_id} has no fresh health check covering ${new Date(requireFreshThroughMs).toISOString()}`,
        }
      }
    }
    return null
  }
  const relevant = [...sourceHealth.values()].filter(s => !isBoardSource(s) &&
    (family === undefined || s.family === family || s.source_id === 'eventer:broker'))
  if (!relevant.length) {
    return { ok: false, status: 'source_missing', reason: family ? `No configured source for family ${family}` : 'No configured sources' }
  }
  for (const s of relevant) {
    const fail = checkOne(s)
    if (fail) return fail
  }
  return { ok: true, status: 'complete', reason: null }
}

export function absenceCoverageFailure(
  watch: StoredWatch,
  sources: ReadonlyMap<string, EventerSourceHealth>,
  gaps: readonly EventerCoverageGap[],
  nowMs: number,
): string | null {
  const { condition } = watch.listener
  if (condition.type !== 'missing_expected_event') return null
  for (const filter of condition.filters) {
    if (filter.field !== 'source_id' || (filter.op !== 'eq' && filter.op !== 'in')) continue
    for (const id of Array.isArray(filter.value) ? filter.value : [filter.value]) {
      if (typeof id === 'string' && !sources.has(id)) return `Source ${id} is unavailable`
    }
  }
  const start = Math.min(watch.armed_at_ms, Date.parse(condition.deadline_at) - condition.window_ms)
  const gap = gaps.find(g => {
    const detected = Date.parse(g.detected_at)
    if (isBoardSource(g) || detected < start || detected > nowMs) return false
    return g.reason === 'history_evicted' || condition.family === undefined || g.source_id === null ||
      sources.get(g.source_id)?.family === condition.family || g.source_id.startsWith(`${condition.family}:`)
  })
  return gap?.detail ?? isSourceHealthyFor(sources, condition.family, nowMs).reason
}

function recomputeCountStreak(
  records: readonly CountEventRecord[],
  condition: Extract<EventerCondition, { type: 'count' }>,
  nowMs: number,
) {
  let peak = 0
  let peakStart = 0
  let peakEnd = 0
  let start = 0
  let streak = 0
  let lastAtMs: number | null = null
  let lastPeriodKey: string | null = null
  for (const [index, rec] of records.entries()) {
    if (rec.is_reset) {
      streak = 0
      lastAtMs = null
      lastPeriodKey = null
      continue
    }
    const steps = condition.calendar_period && lastPeriodKey && rec.period_key
      ? periodStepDelta(lastPeriodKey, rec.period_key, condition.calendar_period) : null
    if (lastAtMs === null || (condition.window_ms !== undefined && rec.at_ms - lastAtMs > condition.window_ms) ||
        (steps !== null && steps > 1)) {
      start = index
      streak = 1
    } else if (steps !== 0) {
      streak++
    }
    if (streak >= peak) {
      peak = streak
      peakStart = start
      peakEnd = index + 1
    }
    lastAtMs = rec.at_ms
    lastPeriodKey = rec.period_key
  }
  if (lastAtMs !== null) {
    if (condition.window_ms !== undefined && nowMs - lastAtMs > condition.window_ms) {
      streak = 0
    }
    if (condition.calendar_period !== undefined && lastPeriodKey !== null) {
      const nowPeriod = calendarPeriodKey(nowMs, condition.timezone ?? 'UTC', condition.calendar_period)
      if (periodStepDelta(lastPeriodKey, nowPeriod, condition.calendar_period) > 1) {
        streak = 0
      }
    }
  }
  return { streak, peak, peakStart, peakEnd, lastPeriodKey }
}

function recomputeDistinctKeys(
  records: readonly CountEventRecord[],
  condition: Extract<EventerCondition, { type: 'count' }>,
  anchorMs: number,
  eventIndex?: number,
) {
  const currentPeriod = condition.calendar_period
    ? calendarPeriodKey(anchorMs, condition.timezone ?? 'UTC', condition.calendar_period)
    : null
  const byKey = new Map<string, { key: string; at_ms: number; period_key: string | null }>()
  let first = eventIndex ?? records.length
  while (first > 0 && !records[first - 1]!.is_reset) first--
  let end = first
  for (let i = first; i < records.length; i++) {
    const rec = records[i]!
    if (rec.is_reset) break
    if (rec.distinct_key === null) continue
    if (currentPeriod !== null && rec.period_key !== currentPeriod) {
      if (rec.at_ms > anchorMs) break
      first = i + 1
      continue
    }
    if (condition.window_ms !== undefined) {
      if (anchorMs - rec.at_ms > condition.window_ms) {
        first = i + 1
        continue
      }
      if (rec.at_ms > anchorMs && (eventIndex === undefined || rec.at_ms - anchorMs > condition.window_ms)) break
      while (records[first]!.at_ms < rec.at_ms - condition.window_ms) {
        const old = records[first++]!
        if (old.distinct_key !== null && byKey.get(old.distinct_key)?.at_ms === old.at_ms) byKey.delete(old.distinct_key)
      }
    }
    byKey.set(rec.distinct_key, { key: rec.distinct_key, at_ms: rec.at_ms, period_key: rec.period_key })
    end = i + 1
    if (eventIndex !== undefined && condition.window_ms !== undefined && byKey.size >= condition.target_count) break
  }
  return { keys: [...byKey.values()], start: first, end }
}

function checkCompositeEventOverlap(
  parts: readonly EventerCompositePart[],
  partStates: Record<string, PartProgress>,
  nowMs: number,
): boolean {
  const windows: Array<{ start: number; end: number }> = []
  for (const part of parts) {
    if (part.kind !== 'event_in_window') continue
    const p = partStates[part.part_id]
    if (!p?.satisfied || p.matched_at_ms === null || p.expires_at_ms === null) return false
    if (nowMs > p.expires_at_ms) return false
    windows.push({ start: p.matched_at_ms, end: p.expires_at_ms })
  }
  if (windows.length <= 1) return true
  const maxStart = Math.max(...windows.map(w => w.start))
  const minEnd = Math.min(...windows.map(w => w.end))
  return maxStart <= minEnd && nowMs <= minEnd
}

/**
 * Pure deterministic evaluator for one watch against a registration check,
 * fact event, state observation, or clock tick. Never mutates inputs.
 */
export function evaluateWatch(
  watch: StoredWatch,
  input: EvaluationInput,
  nowMs: number,
): EvaluationDecision {
  const { listener } = watch
  const progress = cloneProgress(watch.progress)
  const { condition, lifetime } = listener

  const noAction = (
    evaluationStatus: EventerEvaluationStatus = 'complete',
    outcome: EventerListenerOutcome | null = null,
    nextStatus: EventerListener['status'] = listener.status,
    nextStatusReason: string | null = listener.status === 'armed' ? null : listener.status_reason,
  ): EvaluationDecision => {
    const partialState = buildPartialState(condition, progress, nowMs, input.currentStates)
    if (nextStatus === 'armed' && !nextStatusReason) {
      const missing = stateTopics(condition).find(topic => topic.startsWith('mate.') && !input.currentStates.has(topic))
      if (missing) nextStatusReason = `Source for ${missing} is unavailable`
    }
    return {
      progress,
      nextStatus,
      nextStatusReason,
      nextPartialState: partialState,
      nextDueAtMs: nextStatus === 'armed' ? computeNextDueAtMs(condition, lifetime, progress, partialState) : null,
      evaluationStatus,
      outcome,
      reservation: null,
    }
  }

  // Non-armed watches never match or reserve new deliveries.
  if (listener.status !== 'armed') {
    return noAction(
      input.kind === 'tick' ? 'complete' : 'not_evaluated',
      input.kind === 'fact' || input.kind === 'state'
        ? makeOutcome(listener, 'not_evaluated', `Listener is ${listener.status}`)
        : null,
    )
  }

  // Check if missing_expected_event saw a source health degradation or gap while armed.
  if (condition.type === 'missing_expected_event') {
    if ((input.kind === 'fact' || input.kind === 'state') && input.sourceHealth && !isBoardSource(input.sourceHealth) &&
      (condition.family === undefined || input.sourceHealth.family === condition.family)) {
      const check = isSourceHealthyFor(new Map([[input.sourceHealth.source_id, input.sourceHealth]]), condition.family, nowMs)
      if (!check.ok) {
        progress.missing_had_gap = true
        progress.missing_gap_reason = check.reason
      }
    } else if (input.kind === 'tick' || input.kind === 'registration_check') {
      const reason = absenceCoverageFailure(watch, input.sourceHealth, input.kind === 'tick' ? input.coverageGaps : [], nowMs)
      if (reason) {
        progress.missing_had_gap = true
        progress.missing_gap_reason = reason
      }
    }
  }

  // Prune expired event_in_window parts before evaluation.
  if (condition.type === 'all_of' || condition.type === 'any_of') {
    for (const part of condition.parts) {
      if (part.kind === 'event_in_window') {
        const p = progress.parts[part.part_id]
        if (p?.satisfied && p.expires_at_ms !== null && nowMs > p.expires_at_ms) {
          delete progress.parts[part.part_id]
        }
      }
    }
  }

  const finalizeMatch = (
    matchEventId: string | null,
    reason: string,
    satisfiedParts: string[] = [],
    pendingParts: string[] = [],
  ): EvaluationDecision => {
    const recurring = isRecurring(lifetime)
    const nextStatus: EventerListener['status'] = recurring ? 'armed' : 'matched'
    const partialState = recurring
      ? buildPartialState(condition, progress, nowMs, input.currentStates)
      : null
    return {
      progress,
      nextStatus,
      nextStatusReason: recurring ? null : reason,
      nextPartialState: partialState,
      nextDueAtMs: nextStatus === 'armed' ? computeNextDueAtMs(condition, lifetime, progress, partialState) : null,
      evaluationStatus: 'complete',
      outcome: makeOutcome(listener, 'matched', reason, satisfiedParts, pendingParts),
      reservation: {
        cause: 'match',
        reservationKey: recurring ? (matchEventId ?? `tick:${nowMs}`) : 'once',
        matchEventId,
        reason,
      },
    }
  }

  // Handle clock tick (timers, missing_expected_event deadline, lifetime expiry/timeout).
  if (input.kind === 'tick') {
    if (condition.type === 'date_time' && !progress.timer_fired) {
      const dueMs = Date.parse(condition.at)
      if (nowMs >= dueMs && withinLifetimeForMatch(lifetime, nowMs)) {
        progress.timer_fired = true
        return finalizeMatch(`timer:${listener.listener_id}:${listener.revision}:${condition.at}`, `Timer fired: Scheduled time ${condition.at} (${condition.timezone}) reached`, ['date_time'])
      }
    }

    if (condition.type === 'missing_expected_event') {
      const deadlineMs = Date.parse(condition.deadline_at)
      if (nowMs >= deadlineMs) {
        if (progress.missing_saw_expected) {
          const nextStatus: EventerListener['status'] = isRecurring(lifetime) ? 'armed' : 'expired'
          return noAction('complete', makeOutcome(listener, 'no_match', 'Expected event arrived before deadline'), nextStatus, nextStatus === 'expired' ? 'Expected event observed within window' : null)
        }
        const catchupCheck = checkCatchupForDeadline(condition, deadlineMs, nowMs, input.catchup)
        if (catchupCheck.status === 'wait') {
          const res = noAction('not_evaluated', null, 'armed', catchupCheck.detail)
          return { ...res, nextDueAtMs: Math.min(nowMs + 1000, deadlineMs + (input.catchup?.graceMs ?? 60_000)) }
        }
        if (catchupCheck.status === 'incomplete') {
          const nextStatus: EventerListener['status'] = isRecurring(lifetime) ? 'armed' : 'expired'
          const reason = `Unknown because ${catchupCheck.detail}`
          return noAction('partial_coverage', makeOutcome(listener, 'unknown', reason), nextStatus, reason)
        }
        const healthCheck = isSourceHealthyFor(input.sourceHealth, condition.family, nowMs, deadlineMs)
        const windowStartMs = deadlineMs - condition.window_ms
        const armedAfterWindowStart = watch.armed_at_ms > windowStartMs
        if (progress.missing_had_gap || armedAfterWindowStart || !healthCheck.ok) {
          const detail = progress.missing_gap_reason ??
            (armedAfterWindowStart ? 'Watch was armed after the expected-event window started; coverage is incomplete' : null) ??
            healthCheck.reason ??
            'Coverage gap prevented proving event absence'
          const reason = `Unknown because ${detail}`
          const nextStatus: EventerListener['status'] = isRecurring(lifetime) ? 'armed' : 'expired'
          const evalStatus: EventerEvaluationStatus = !healthCheck.ok
            ? healthCheck.status
            : 'partial_coverage'
          return noAction(
            evalStatus,
            makeOutcome(listener, 'unknown', reason),
            nextStatus,
            reason,
          )
        }
        if (withinLifetimeForMatch(lifetime, nowMs, deadlineMs)) {
          return finalizeMatch(`missing:${listener.listener_id}:${listener.revision}:${condition.deadline_at}`, `Expected event was absent through ${condition.deadline_at} with complete coverage`, ['missing_expected_event'])
        }
      }
    }

    if (condition.type === 'count') {
      if (condition.mode === 'distinct') {
        progress.count_distinct_keys = recomputeDistinctKeys(progress.count_records, condition, nowMs).keys
      } else {
        const res = recomputeCountStreak(progress.count_records, condition, nowMs)
        progress.count_streak = res.streak
        progress.count_last_period_key = res.lastPeriodKey
      }
    }

    // Lifetime deadline / expiration checks (never overwrite an already-reserved match).
    if (lifetime.kind === 'once_with_deadline') {
      const deadlineMs = Date.parse(lifetime.deadline_at)
      if (nowMs >= deadlineMs) {
        const catchupCheck = checkCatchupForDeadline(condition, deadlineMs, nowMs, input.catchup)
        if (catchupCheck.status === 'wait') {
          const res = noAction('not_evaluated', null, 'armed', catchupCheck.detail)
          return { ...res, nextDueAtMs: Math.min(nowMs + 1000, deadlineMs + (input.catchup?.graceMs ?? 60_000)) }
        }
        const incompleteNote = catchupCheck.status === 'incomplete'
          ? `Coverage was incomplete (${catchupCheck.detail})`
          : null
        const reason = incompleteNote
          ? `Timed out: Deadline ${lifetime.deadline_at} reached without a match; ${incompleteNote}`
          : `Timed out: Deadline ${lifetime.deadline_at} reached without a match`
        const partialState = buildPartialState(condition, progress, nowMs, input.currentStates)
        return {
          progress,
          nextStatus: 'timed_out',
          nextStatusReason: reason,
          nextPartialState: partialState,
          nextDueAtMs: null,
          evaluationStatus: catchupCheck.status === 'incomplete' ? 'partial_coverage' : 'complete',
          outcome: makeOutcome(listener, catchupCheck.status === 'incomplete' ? 'unknown' : 'no_match', reason),
          reservation: lifetime.notify_on_timeout
            ? {
                cause: 'timeout',
                reservationKey: 'once',
                matchEventId: null,
                reason,
              }
            : null,
        }
      }
    } else if (lifetime.kind === 'until_date') {
      const expiresMs = Date.parse(lifetime.expires_at)
      if (nowMs >= expiresMs) {
        return noAction('complete', null, 'expired', `Subscription expired at ${lifetime.expires_at}`)
      }
    }

    return noAction('complete', null)
  }

  // Handle registration_check (current_state / current_truth / not_before date_time).
  if (input.kind === 'registration_check') {
    if (condition.type === 'current_state') {
      const st = input.currentStates.get(condition.topic)
      const check = evaluateStateTruth(st, condition.filters, nowMs, {
        eventId: progress.last_state_event_id,
        revision: progress.last_state_revision,
        observedAtMs: progress.last_state_observed_at_ms,
        lastMatched: progress.last_state_matched,
      })
      progress.last_state_event_id = check.nextPrev.eventId
      progress.last_state_revision = check.nextPrev.revision
      progress.last_state_observed_at_ms = check.nextPrev.observedAtMs
      progress.last_state_matched = check.nextPrev.lastMatched
      if (check.kind === 'matched' && withinLifetimeForMatch(lifetime, nowMs)) {
        return finalizeMatch(st!.event_id, check.reason, ['current_state'])
      }
      return noAction(check.evaluationStatus, null)
    }

    if (condition.type === 'date_time' && condition.mode === 'not_before' && !progress.timer_fired) {
      const dueMs = Date.parse(condition.at)
      if (nowMs >= dueMs && withinLifetimeForMatch(lifetime, nowMs)) {
        progress.timer_fired = true
        return finalizeMatch(`timer:${listener.listener_id}:${listener.revision}:${condition.at}`, `Time ${condition.at} (${condition.timezone}) already reached`, ['date_time'])
      }
    }

    if (condition.type === 'all_of' || condition.type === 'any_of') {
      const satisfied: string[] = []
      const pending: string[] = []
      let worstStatus: EventerEvaluationStatus = 'complete'
      for (const part of condition.parts) {
        if (part.kind === 'event_in_window') {
          pending.push(part.part_id)
          continue
        }
        const st = input.currentStates.get(part.topic)
        const check = evaluateStateTruth(st, part.filters, nowMs, {
          eventId: progress.part_last_state_event_id[part.part_id] ?? null,
          revision: progress.part_last_state_revision[part.part_id] ?? null,
          observedAtMs: progress.part_last_state_observed_at_ms[part.part_id] ?? null,
          lastMatched: progress.part_last_state_matched[part.part_id] ?? false,
        })
        progress.part_last_state_event_id[part.part_id] = check.nextPrev.eventId
        progress.part_last_state_revision[part.part_id] = check.nextPrev.revision
        progress.part_last_state_observed_at_ms[part.part_id] = check.nextPrev.observedAtMs
        progress.part_last_state_matched[part.part_id] = check.kind === 'stale' || check.kind === 'missing'
          ? false : check.nextPrev.lastMatched
        if (worstStatus === 'complete') worstStatus = check.evaluationStatus
        if (check.matched) satisfied.push(part.part_id)
        else pending.push(part.part_id)
      }
      const allMatched = condition.type === 'all_of' ? pending.length === 0 : satisfied.length > 0
      if (allMatched && withinLifetimeForMatch(lifetime, nowMs)) {
        const triggerStateId = condition.parts
          .filter(p => p.kind === 'current_truth' && satisfied.includes(p.part_id))
          .map(p => input.currentStates.get((p as Extract<EventerCompositePart, { kind: 'current_truth' }>).topic)?.event_id)
          .find(Boolean) ?? `reg:${listener.listener_id}`
        return finalizeMatch(triggerStateId, 'Composite condition satisfied at registration', satisfied, pending)
      }
      return noAction(worstStatus, null)
    }

    return noAction('complete', null)
  }

  // Handle incoming state observation.
  if (input.kind === 'state') {
    const { state } = input
    if (condition.type === 'current_state') {
      if (state.topic !== condition.topic) {
        return noAction('complete', makeOutcome(listener, 'no_match', 'Topic does not match'))
      }
      const wasMatched = progress.last_state_matched
      const check = evaluateStateTruth(state, condition.filters, nowMs, {
        eventId: progress.last_state_event_id,
        revision: progress.last_state_revision,
        observedAtMs: progress.last_state_observed_at_ms,
        lastMatched: wasMatched,
      })
      if (check.kind === 'duplicate' || check.kind === 'out_of_order') {
        return noAction('complete', makeOutcome(listener, 'no_match', check.reason))
      }
      progress.last_state_event_id = check.nextPrev.eventId
      progress.last_state_revision = check.nextPrev.revision
      progress.last_state_observed_at_ms = check.nextPrev.observedAtMs
      progress.last_state_matched = check.nextPrev.lastMatched
      if (check.kind === 'stale' || check.kind === 'missing' || check.kind === 'future') {
        return noAction(check.evaluationStatus, makeOutcome(listener, check.kind === 'future' ? 'not_evaluated' : 'unknown', check.reason))
      }
      if (check.kind === 'matched') {
        if (isRecurring(lifetime) && wasMatched) {
          return noAction('complete', makeOutcome(listener, 'no_match', 'Unchanged matching state truth does not refire'))
        }
        if (!withinLifetimeForMatch(lifetime, nowMs, Date.parse(state.observed_at))) {
          return noAction('complete', makeOutcome(listener, 'no_match', 'Match arrived past subscription lifetime'))
        }
        return finalizeMatch(state.event_id, check.reason, ['current_state'])
      }
      return noAction('complete', makeOutcome(listener, 'no_match', check.reason))
    }

    if (condition.type === 'all_of' || condition.type === 'any_of') {
      const truthParts = condition.parts.filter((p): p is Extract<EventerCompositePart, { kind: 'current_truth' }> => p.kind === 'current_truth' && p.topic === state.topic)
      if (!truthParts.length) {
        return noAction('complete', makeOutcome(listener, 'no_match', 'State topic is not part of composite condition'))
      }
      let newlyMatched = false
      let anyStaleOrMissing: EventerEvaluationStatus | null = null
      let lastReason: string | null = null
      for (const part of truthParts) {
        const wasMatched = progress.part_last_state_matched[part.part_id] ?? false
        const check = evaluateStateTruth(state, part.filters, nowMs, {
          eventId: progress.part_last_state_event_id[part.part_id] ?? null,
          revision: progress.part_last_state_revision[part.part_id] ?? null,
          observedAtMs: progress.part_last_state_observed_at_ms[part.part_id] ?? null,
          lastMatched: wasMatched,
        })
        if (check.kind === 'future') {
          return noAction(check.evaluationStatus, makeOutcome(listener, 'not_evaluated', check.reason))
        }
        if (check.kind === 'duplicate' || check.kind === 'out_of_order') {
          lastReason = check.reason
          continue
        }
        progress.part_last_state_event_id[part.part_id] = check.nextPrev.eventId
        progress.part_last_state_revision[part.part_id] = check.nextPrev.revision
        progress.part_last_state_observed_at_ms[part.part_id] = check.nextPrev.observedAtMs
        progress.part_last_state_matched[part.part_id] = check.kind === 'stale' || check.kind === 'missing'
          ? false : check.nextPrev.lastMatched
        lastReason = check.reason
        if (check.kind === 'stale' || check.kind === 'missing') anyStaleOrMissing = check.evaluationStatus
        if (check.kind === 'matched' && (!isRecurring(lifetime) || !wasMatched)) {
          newlyMatched = true
        }
      }
      if (anyStaleOrMissing) {
        return noAction(anyStaleOrMissing, makeOutcome(listener, 'unknown', lastReason))
      }
      const satisfied: string[] = []
      const pending: string[] = []
      for (const part of condition.parts) {
        if (part.kind === 'event_in_window') {
          const p = progress.parts[part.part_id]
          if (p?.satisfied && p.expires_at_ms !== null && nowMs <= p.expires_at_ms) satisfied.push(part.part_id)
          else pending.push(part.part_id)
        } else if (part.topic === state.topic) {
          if (progress.part_last_state_matched[part.part_id]) satisfied.push(part.part_id)
          else pending.push(part.part_id)
        } else {
          const otherState = input.currentStates.get(part.topic)
          const otherCheck = evaluateStateTruth(otherState, part.filters, nowMs, {
            eventId: null,
            revision: null,
            observedAtMs: null,
            lastMatched: false,
          })
          if (otherCheck.matched) satisfied.push(part.part_id)
          else {
            pending.push(part.part_id)
            if (otherCheck.kind === 'stale' || otherCheck.kind === 'missing') {
              progress.part_last_state_matched[part.part_id] = false
              if (!anyStaleOrMissing) {
                anyStaleOrMissing = otherCheck.evaluationStatus
                lastReason = otherCheck.reason
              }
            }
          }
        }
      }
      if (condition.type === 'all_of') {
        const eventsOverlap = checkCompositeEventOverlap(condition.parts, progress.parts, nowMs)
        if (pending.length === 0 && eventsOverlap && newlyMatched && withinLifetimeForMatch(lifetime, nowMs, Date.parse(state.observed_at))) {
          if (isRecurring(lifetime)) {
            for (const part of condition.parts) {
              if (part.kind === 'event_in_window') delete progress.parts[part.part_id]
            }
          }
          return finalizeMatch(state.event_id, 'All composite parts satisfied', satisfied, pending)
        }
        if (satisfied.length > 0 && pending.length > 0) {
          return noAction(anyStaleOrMissing ?? 'complete', makeOutcome(listener, 'partial', 'Some composite parts satisfied', satisfied, pending))
        }
      } else if (newlyMatched && withinLifetimeForMatch(lifetime, nowMs, Date.parse(state.observed_at))) {
        return finalizeMatch(state.event_id, 'Composite any_of state part matched', satisfied, pending)
      }
      return noAction(anyStaleOrMissing ?? 'complete', makeOutcome(listener,
        anyStaleOrMissing ? 'unknown' : 'no_match', lastReason ?? 'Composite state did not satisfy condition'))
    }

    return noAction('complete', makeOutcome(listener, 'no_match', 'Watch evaluates facts or timers, not state'))
  }

  // Handle incoming fact event.
  const { event, sequence } = input
  if (progress.seen_event_ids.includes(event.event_id)) {
    return noAction('complete', makeOutcome(listener, 'no_match', 'Duplicate event_id ignored'))
  }

  const eventMs = factEventTimeMs(event)

  // Conditions that check registration boundary (next_occurrence, composite event_in_window, count).
  if (condition.type === 'next_occurrence') {
    if (!isFactAtOrAfterRegistration(watch, event, sequence)) {
      return noAction('complete', makeOutcome(listener, 'no_match', 'Event predates registration boundary'))
    }
    if (!matchesFactSpec(condition, event)) {
      return noAction('complete', makeOutcome(listener, 'no_match', 'Event did not match predicate'))
    }
    if (!withinLifetimeForMatch(lifetime, nowMs, eventMs)) {
      return noAction('complete', makeOutcome(listener, 'no_match', 'Event arrived past subscription lifetime'))
    }
    recordSeenEventId(progress, event.event_id)
    return finalizeMatch(event.event_id, `Matched ${event.event_type}`, ['next_occurrence'])
  }

  if (condition.type === 'all_of' || condition.type === 'any_of') {
    if (!isFactAtOrAfterRegistration(watch, event, sequence)) {
      return noAction('complete', makeOutcome(listener, 'no_match', 'Event predates registration boundary'))
    }
    const matchedPartIds: string[] = []
    for (const part of condition.parts) {
      if (part.kind !== 'event_in_window') continue
      if (matchesFactSpec(part, event)) {
        const expiresAtMs = eventMs + part.window_ms
        if (nowMs > expiresAtMs) continue
        matchedPartIds.push(part.part_id)
        const previousExpiry = progress.parts[part.part_id]?.expires_at_ms
        if (previousExpiry == null || expiresAtMs >= previousExpiry) {
          progress.parts[part.part_id] = {
            satisfied: true,
            matched_at_ms: eventMs,
            expires_at_ms: expiresAtMs,
            event_id: event.event_id,
          }
        }
      }
    }
    if (!matchedPartIds.length) {
      return noAction('complete', makeOutcome(listener, 'no_match', 'Event did not match any composite part in window'))
    }
    recordSeenEventId(progress, event.event_id)

    // Evaluate all parts (including current_truth against latest currentStates).
    const satisfied: string[] = []
    const pending: string[] = []
    let staleOrMissingTruth: EventerEvaluationStatus | null = null
    for (const part of condition.parts) {
      if (part.kind === 'event_in_window') {
        const p = progress.parts[part.part_id]
        if (p?.satisfied && p.expires_at_ms !== null && nowMs <= p.expires_at_ms) satisfied.push(part.part_id)
        else pending.push(part.part_id)
      } else {
        const st = input.currentStates.get(part.topic)
        const check = evaluateStateTruth(st, part.filters, nowMs, {
          eventId: null,
          revision: null,
          observedAtMs: null,
          lastMatched: false,
        })
        if (check.matched) satisfied.push(part.part_id)
        else {
          pending.push(part.part_id)
          if (check.kind === 'stale' || check.kind === 'missing') {
            progress.part_last_state_matched[part.part_id] = false
            staleOrMissingTruth = check.evaluationStatus
          }
        }
      }
    }

    if (condition.type === 'any_of') {
      if (withinLifetimeForMatch(lifetime, nowMs, eventMs)) {
        if (isRecurring(lifetime)) {
          for (const partId of matchedPartIds) delete progress.parts[partId]
        }
        return finalizeMatch(event.event_id, `Composite any_of matched part(s): ${matchedPartIds.join(', ')}`, satisfied, pending)
      }
      return noAction('complete', makeOutcome(listener, 'no_match', 'Match arrived past subscription lifetime'))
    }

    // all_of
    if (pending.length === 0 && checkCompositeEventOverlap(condition.parts, progress.parts, nowMs)) {
      if (withinLifetimeForMatch(lifetime, nowMs, eventMs)) {
        if (isRecurring(lifetime)) {
          for (const part of condition.parts) {
            if (part.kind === 'event_in_window') delete progress.parts[part.part_id]
          }
        }
        return finalizeMatch(event.event_id, 'All composite parts satisfied within window', satisfied, pending)
      }
      return noAction('complete', makeOutcome(listener, 'no_match', 'Match arrived past subscription lifetime'))
    }

    return noAction(
      staleOrMissingTruth ?? 'complete',
      makeOutcome(
        listener,
        'partial',
        `Matched part(s) ${matchedPartIds.join(', ')}; waiting on ${pending.join(', ')}`,
        satisfied,
        pending,
      ),
    )
  }

  if (condition.type === 'missing_expected_event') {
    const deadlineMs = Date.parse(condition.deadline_at)
    const windowStartMs = deadlineMs - condition.window_ms
    if (sequence > watch.armed_after_seq && eventMs >= windowStartMs && eventMs <= deadlineMs && matchesFactSpec(condition, event)) {
      recordSeenEventId(progress, event.event_id)
      progress.missing_saw_expected = true
      progress.missing_seen_event_id = event.event_id
      return noAction('complete', makeOutcome(listener, 'no_match', `Observed expected event ${event.event_id} before deadline`))
    }
    return noAction('complete', makeOutcome(listener, 'no_match', 'Event is not the expected missing event'))
  }

  if (condition.type === 'count') {
    if (!isFactAtOrAfterRegistration(watch, event, sequence)) {
      return noAction('complete', makeOutcome(listener, 'no_match', 'Event predates registration boundary'))
    }
    if (!withinLifetimeForMatch(lifetime, nowMs, eventMs)) {
      return noAction('complete', makeOutcome(listener, 'no_match', 'Event arrived past subscription lifetime'))
    }
    if (condition.family !== undefined && event.family !== condition.family) {
      return noAction('complete', makeOutcome(listener, 'no_match', 'Event family does not match'))
    }
    if (condition.event_type !== undefined && event.event_type !== condition.event_type) {
      return noAction('complete', makeOutcome(listener, 'no_match', 'Event type does not match'))
    }
    const isReset = Boolean(condition.reset_on?.length && matchesFilters(condition.reset_on, event))
    const isMatch = !isReset && matchesFilters(condition.filters, event)
    if (!isReset && !isMatch) {
      return noAction('complete', makeOutcome(listener, 'no_match', 'Event did not match count filter or reset'))
    }
    recordSeenEventId(progress, event.event_id)

    const periodKey = condition.calendar_period
      ? calendarPeriodKey(eventMs, condition.timezone ?? 'UTC', condition.calendar_period)
      : null

    const distinct = condition.mode === 'distinct'
    const rawKey = distinct && !isReset ? readPredicateField(event, condition.distinct_by!) : undefined
    if (distinct && !isReset && rawKey === undefined) {
      return noAction('complete', makeOutcome(listener, 'no_match', `Distinct field ${condition.distinct_by} absent`))
    }
    const records = progress.count_records
    records.push({
      event_id: event.event_id,
      at_ms: eventMs,
      period_key: periodKey,
      distinct_key: rawKey === undefined ? null : JSON.stringify(rawKey),
      is_reset: isReset,
    })
    records.sort((a, b) => a.at_ms - b.at_ms || a.event_id.localeCompare(b.event_id))
    if (records.length > MAX_COUNT_RECORDS) records.shift()
    const index = records.findIndex(r => r.event_id === event.event_id)
    if (index < 0) return noAction('complete', makeOutcome(listener, 'no_match', 'Event predates retained count history'))
    const latestMs = records[records.length - 1]!.at_ms

    if (distinct) {
      const active = recomputeDistinctKeys(records, condition, latestMs)
      progress.count_distinct_keys = active.keys
      if (isReset) return noAction('complete', makeOutcome(listener, 'reset', 'Distinct counter reset by reset_on event'))
      const interval = index === records.length - 1 ? active : recomputeDistinctKeys(records, condition, eventMs, index)
      const count = interval.keys.length
      if (count >= condition.target_count) {
        if (isRecurring(lifetime)) {
          records.splice(interval.start, interval.end - interval.start)
          progress.count_distinct_keys = recomputeDistinctKeys(records, condition, latestMs).keys
        }
        return finalizeMatch(event.event_id, `Distinct count reached ${count}/${condition.target_count}`, ['count'])
      }
      return noAction('complete', makeOutcome(listener, 'partial', `Distinct count ${count}/${condition.target_count}`))
    }

    const recomputed = recomputeCountStreak(records, condition, latestMs)
    progress.count_streak = recomputed.streak
    progress.count_last_period_key = recomputed.lastPeriodKey

    if (isReset) {
      return noAction('complete', makeOutcome(listener, 'reset', 'Consecutive streak reset by reset_on event'))
    }
    if (recomputed.peak >= condition.target_count) {
      const achieved = recomputed.peak
      if (isRecurring(lifetime)) {
        records.splice(recomputed.peakStart, recomputed.peakEnd - recomputed.peakStart)
        const active = recomputeCountStreak(records, condition, latestMs)
        progress.count_streak = active.streak
        progress.count_last_period_key = active.lastPeriodKey
      }
      return finalizeMatch(event.event_id, `Consecutive count reached ${achieved}/${condition.target_count}`, ['count'])
    }
    return noAction('complete', makeOutcome(listener, 'partial', `Consecutive count ${recomputed.streak}/${condition.target_count}`))
  }

  return noAction('complete', makeOutcome(listener, 'no_match', 'Watch evaluates state or timers, not facts'))
}
