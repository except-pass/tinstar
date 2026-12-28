import {
  hasIncompleteCoverage,
  isBoardSource,
  sourceHealthGapId,
  eventerDeltaSchema,
  eventerHistoryResumeSchema,
  eventerSnapshotSchema,
  eventDisplaySummary,
  type EventerCardWait,
  type EventerCoverageGap,
  type EventerCoverageSummary,
  type EventerDelivery,
  type EventerFamily,
  type EventerFreshness,
  type EventerHistoryEntry,
  type EventerListener,
  type EventerRecipientTarget,
  type EventerRetention,
  type EventerSourceHealth,
  type EventerListenerOutcome,
} from '../shared/eventer'

/** Maximum history entries kept in memory so long-running wall sessions stay bounded. */
export const MAX_RETAINED_EVENTS = 1000
export const MAX_ENDED_ITEMS = 100

/** Maximum log rows rendered in the DOM at one time; older retained rows load on demand. */
export const LOG_PAGE_SIZE = 100

/** Maximum simultaneous path animations; bursts coalesce visual pulses without dropping log rows. */
export const MAX_ACTIVE_ANIMATIONS = 8

/** Maximum items rendered expanded per group before showing an explicit "+N more" control. */
export const MAX_GROUP_VISIBLE_ITEMS = 12

/** Maximum recent event nodes rendered per topic group in the Events column before "+N more". */
export const MAX_EVENT_GROUP_ITEMS = 5

/** Maximum parse warnings kept in memory. */
export const MAX_PARSE_WARNINGS = 10

/** Maximum coverage gaps kept in memory. */
export const MAX_RETAINED_GAPS = 100

/** Stream silence threshold matching feed-routes.md (heartbeats arrive at least every 15s). */
export const STALE_FEED_TIMEOUT_MS = 45_000

export type FeedConnectionStatus = 'connecting' | 'live' | 'stale' | 'offline' | 'unavailable'

export interface TopicGroupDef {
  id: 'reviews' | 'code_ci' | 'lab_ops' | 'team' | 'timed'
  label: string
  shortLabel: string
  logLabel: string
  families: readonly EventerFamily[]
}

export const TOPIC_GROUPS: readonly TopicGroupDef[] = [
  {
    id: 'reviews',
    label: 'Jira & reviews',
    shortLabel: 'Reviews',
    logLabel: 'Jira',
    families: ['jira', 'firstmate', 'routing'],
  },
  {
    id: 'code_ci',
    label: 'Code & CI',
    shortLabel: 'Code & CI',
    logLabel: 'CI / GitHub',
    families: ['github', 'ci', 'release', 'deployment'],
  },
  {
    id: 'lab_ops',
    label: 'Lab & operations',
    shortLabel: 'Lab & ops',
    logLabel: 'Lab / Ops',
    families: ['guardian', 'resource'],
  },
  {
    id: 'team',
    label: 'Partner & team',
    shortLabel: 'Team',
    logLabel: 'Team',
    families: ['partner', 'team'],
  },
  {
    id: 'timed',
    label: 'Time & evidence',
    shortLabel: 'Timed',
    logLabel: 'Timer',
    families: ['timer'],
  },
] as const

const FAMILY_DISPLAY_NAMES: Record<EventerFamily, string> = {
  jira: 'Jira',
  firstmate: 'First Mate',
  github: 'GitHub',
  ci: 'CI',
  release: 'Release',
  deployment: 'Deployment',
  guardian: 'Gateway',
  resource: 'Resource',
  timer: 'Timer',
  team: 'Team',
  partner: 'Partner',
  routing: 'Routing',
}

const GUARDIAN_ENV_SEGMENTS = new Set(['prod', 'staging', 'dev', 'lab'])

const SOURCE_NAME_RULES: ReadonlyArray<{
  match: (sourceId: string) => boolean
  label: (sourceId: string) => string
}> = [
  { match: id => id.startsWith('publish:'), label: id => id.split(':').slice(1, 3).join(' · ') },
  { match: id => id.startsWith('board:'), label: () => 'Tin Star board' },
  {
    match: id =>
      id.startsWith('jira:ticket:') ||
      (id.startsWith('jira:') && id.endsWith(':state')) ||
      id.startsWith('tinstar.state.jira.ticket.'),
    label: () => 'Jira status',
  },
  { match: id => id.startsWith('jira:'), label: () => 'Jira' },
  {
    match: id =>
      id === 'github:workflow-completion' ||
      id.startsWith('github:workflow:') ||
      id.startsWith('tinstar.state.github.workflow.') ||
      id.startsWith('tinstar.coordinator.workflow.'),
    label: () => 'CI runs',
  },
  {
    match: id =>
      id === 'github:workflow-deployment' ||
      id.startsWith('deployment:') ||
      id.startsWith('tinstar.state.deployment.'),
    label: () => 'Deployments',
  },
  {
    match: id =>
      (id.startsWith('github:') && id.endsWith('-release-state')) ||
      id.startsWith('release:') ||
      id.startsWith('tinstar.state.release.'),
    label: () => 'Release status',
  },
  {
    match: id => id.startsWith('github:') && id.endsWith('-tags'),
    label: () => 'Version tags',
  },
  {
    match: id => id.startsWith('guardian:') || id.startsWith('tinstar.state.guardian.'),
    label: id => {
      const serial = id.startsWith('tinstar.state.guardian.')
        ? id.slice('tinstar.state.guardian.'.length).trim()
        : id.split(':').pop()?.trim()
      return serial &&
        !serial.includes(':') &&
        !GUARDIAN_ENV_SEGMENTS.has(serial) &&
        !/^[a-f0-9]{20,}$/i.test(serial)
        ? `Gateway ${serial}`
        : 'Gateway'
    },
  },
]

/** Maps a source id to a plain wall-friendly name, falling back to the family display name. */
export function formatSourceName(source: Pick<EventerSourceHealth, 'source_id' | 'family'>): string {
  const rule = SOURCE_NAME_RULES.find(entry => entry.match(source.source_id))
  return rule ? rule.label(source.source_id) : FAMILY_DISPLAY_NAMES[source.family]
}

export function classifySourceHealth(sources: readonly EventerSourceHealth[]) {
  const alarmSources: EventerSourceHealth[] = []
  const nonReportingSources: EventerSourceHealth[] = []
  for (const source of sources) {
    if (source.health === 'ok') continue
    if (source.health === 'unknown' && !isBoardSource(source) &&
        (source.last_success_at === null || source.source_id === 'github:workflow-completion')) {
      nonReportingSources.push(source)
    } else {
      alarmSources.push(source)
    }
  }
  return { alarmSources, nonReportingSources }
}

export function formatAlarmSourceSummary(
  source: Pick<EventerSourceHealth, 'source_id' | 'family' | 'health' | 'last_success_at' | 'last_observed_at'>,
  referenceNowMs: number,
): string {
  const name = formatSourceName(source)
  const stateText = {
    ok: 'is healthy',
    unavailable: 'is not available',
    stale: 'is stale',
    partial: 'is partial',
    unconnected: 'is not connected',
    unknown: 'has unknown coverage',
  }[source.health]
  const sinceIso = source.last_success_at ?? source.last_observed_at
  if (!sinceIso) return `${name} ${stateText}`
  return `${name} ${stateText} since ${formatMonitorTime(sinceIso, referenceNowMs)} ${formatTimeZoneLabel(sinceIso, referenceNowMs)}`
}

const FAMILY_TO_GROUP = new Map<EventerFamily, TopicGroupDef>(
  TOPIC_GROUPS.flatMap(group => group.families.map(family => [family, group] as const)),
)

export function topicGroupForFamily(family: EventerFamily): TopicGroupDef {
  return FAMILY_TO_GROUP.get(family) ?? TOPIC_GROUPS[0]!
}

export interface StoredListener {
  listener: EventerListener
  ended: boolean
  endedAt?: number
}

export interface StoredCard {
  card: EventerCardWait
  ended: boolean
  endedAt?: number
}

export interface EventPulse {
  id: string
  cursor: string
  startedAtMs: number
  coalescedCount: number
}

export type MonitorSelection =
  | { kind: 'none' }
  | { kind: 'event'; cursor: string; replay: boolean }
  | { kind: 'listener'; listenerId: string }
  | { kind: 'card'; cardId: string }
  | { kind: 'target'; targetId: string }

export interface EventerMonitorState {
  status: FeedConnectionStatus
  statusDetail: string | null
  hasSnapshot: boolean
  serverTime: string | null
  lastReliableAt: string | null
  lastReceivedAtMs: number | null
  cursor: string | null
  sequence: number | null
  retention: EventerRetention | null
  retentionNotice: {
    from: string | null
    to: string
    reason: string
    // Present only while waiting for a snapshot to replace the provisional refusal time.
    previousTo?: string | null
  } | null
  retentionEvictedCount: number
  coverage: EventerCoverageSummary | null
  gaps: EventerCoverageGap[]
  sources: EventerSourceHealth[]
  listeners: StoredListener[]
  /** Historical listener snapshots keyed by `${listener_id}@${revision}` for accurate replay after reassignment. */
  historicalListeners: Record<string, EventerListener>
  cards: StoredCard[]
  targets: EventerRecipientTarget[]
  deliveries: Record<string, EventerDelivery>
  history: EventerHistoryEntry[]
  parseWarnings: string[]
  pulses: EventPulse[]
  selection: MonitorSelection
  followingLatest: boolean
  newSincePause: number
  visibleLogLimit: number
}

export function createInitialMonitorState(): EventerMonitorState {
  return {
    status: 'connecting',
    statusDetail: null,
    hasSnapshot: false,
    serverTime: null,
    lastReliableAt: null,
    lastReceivedAtMs: null,
    cursor: null,
    sequence: null,
    retention: null,
    retentionNotice: null,
    retentionEvictedCount: 0,
    coverage: null,
    gaps: [],
    sources: [],
    listeners: [],
    historicalListeners: {},
    cards: [],
    targets: [],
    deliveries: {},
    history: [],
    parseWarnings: [],
    pulses: [],
    selection: { kind: 'none' },
    followingLatest: true,
    newSincePause: 0,
    visibleLogLimit: LOG_PAGE_SIZE,
  }
}

export function isListenerEnded(status: EventerListener['status']): boolean {
  return status !== 'armed' && status !== 'paused'
}

/** Display helper: failed_to_arm stays visible as an actionable error rather than a finished listener. */
export function isListenerFinished(status: EventerListener['status']): boolean {
  return isListenerEnded(status) && status !== 'failed_to_arm'
}

export function isCardEnded(status: string): boolean {
  return status !== 'Waiting For'
}

export interface PartitionedGroupItems<T> {
  visibleActive: T[]
  hiddenActiveCount: number
  visibleFinished: T[]
  collapsibleFinishedCount: number
  totalFinishedCount: number
}

/**
 * Splits a group's items into active-first rows (capped at maxActiveVisible unless expanded)
 * and finished rows (collapsed unless expanded or pinned by light/selection).
 */
export function partitionGroupItems<T>(
  items: readonly T[],
  options: {
    isFinished: (item: T) => boolean
    isPinned: (item: T) => boolean
    activeExpanded: boolean
    finishedExpanded: boolean
    maxActiveVisible?: number
  },
): PartitionedGroupItems<T> {
  const maxActive = options.maxActiveVisible ?? MAX_GROUP_VISIBLE_ITEMS
  const active: T[] = []
  const finished: T[] = []
  for (const item of items) {
    if (options.isFinished(item)) finished.push(item)
    else active.push(item)
  }
  const hiddenActiveCount = Math.max(0, active.length - maxActive)
  const visibleActive = options.activeExpanded ? active : active.slice(0, maxActive)
  const collapsibleFinishedCount = finished.reduce(
    (count, item) => (options.isPinned(item) ? count : count + 1),
    0,
  )
  const visibleFinished = options.finishedExpanded ? finished : finished.filter(options.isPinned)
  return {
    visibleActive,
    hiddenActiveCount,
    visibleFinished,
    collapsibleFinishedCount,
    totalFinishedCount: finished.length,
  }
}

export function cardFreshness(card: Pick<EventerCardWait, 'freshness'>): EventerFreshness {
  return card.freshness ?? 'unknown'
}

export function isCardOld(card: Pick<EventerCardWait, 'freshness'>): boolean {
  const freshness = cardFreshness(card)
  return freshness === 'stale' || freshness === 'expired' || freshness === 'missing'
}

function listenerRevisionKey(listenerId: string, revision: number): string {
  return `${listenerId}@${revision}`
}

function appendWarning(warnings: readonly string[], warning: string): string[] {
  const next = [...warnings, warning]
  return next.length > MAX_PARSE_WARNINGS ? next.slice(next.length - MAX_PARSE_WARNINGS) : next
}

function mergeGaps(
  existing: readonly EventerCoverageGap[],
  incoming: readonly EventerCoverageGap[],
): EventerCoverageGap[] {
  const byId = new Map<string, EventerCoverageGap>()
  for (const gap of existing) byId.set(gap.gap_id, gap)
  for (const gap of incoming) byId.set(gap.gap_id, gap)
  const values = [...byId.values()]
  return values.length > MAX_RETAINED_GAPS ? values.slice(values.length - MAX_RETAINED_GAPS) : values
}

function mergeCoverageGaps(existing: EventerCoverageGap[], coverage: EventerCoverageSummary, removedId?: string) {
  const cleared = new Set(coverage.sources.filter(source => !hasIncompleteCoverage(source))
    .map(source => sourceHealthGapId(source.source_id)))
  if (removedId) {
    cleared.add(sourceHealthGapId(removedId))
  } else {
    for (const gap of existing) {
      if (gap.source_id?.startsWith('publish:')) cleared.add(sourceHealthGapId(gap.source_id))
    }
  }
  return mergeGaps(existing.filter(gap => !cleared.has(gap.gap_id)), coverage.gaps)
}

function pruneHistoricalListeners(
  history: readonly EventerHistoryEntry[],
  currentListeners: readonly StoredListener[],
  existingHistorical: Record<string, EventerListener>,
): Record<string, EventerListener> {
  const needed = new Set<string>()
  for (const entry of history) {
    for (const outcome of entry.outcomes) {
      needed.add(listenerRevisionKey(outcome.listener_id, outcome.listener_revision))
    }
  }
  const next: Record<string, EventerListener> = {}
  for (const item of currentListeners) {
    const key = listenerRevisionKey(item.listener.listener_id, item.listener.revision)
    if (needed.has(key)) next[key] = item.listener
  }
  for (const key of needed) {
    if (!next[key] && existingHistorical[key]) {
      next[key] = existingHistorical[key]!
    }
  }
  return next
}

function pruneDeliveries(
  history: readonly EventerHistoryEntry[],
  deliveries: Record<string, EventerDelivery>,
): Record<string, EventerDelivery> {
  const needed = new Set<string>()
  for (const entry of history) {
    for (const id of entry.delivery_ids) needed.add(id)
    for (const outcome of entry.outcomes) {
      if (outcome.delivery_id) needed.add(outcome.delivery_id)
    }
  }
  const timeouts = Object.values(deliveries).filter(d => d.cause === 'timeout')
  for (const delivery of timeouts.slice(-MAX_ENDED_ITEMS)) needed.add(delivery.delivery_id)
  const next: Record<string, EventerDelivery> = {}
  for (const [id, delivery] of Object.entries(deliveries)) {
    if (needed.has(id)) next[id] = delivery
  }
  return next
}

function trimEnded<T extends { ended: boolean; endedAt?: number }>(items: T[]): T[] {
  const ended = items.filter(item => item.ended)
  if (ended.length <= MAX_ENDED_ITEMS) return items
  ended.sort((a, b) => (a.endedAt ?? 0) - (b.endedAt ?? 0))
  const removed = new Set(ended.slice(0, -MAX_ENDED_ITEMS))
  return items.filter(item => !removed.has(item))
}

function retainMonitorItems(state: EventerMonitorState): EventerMonitorState {
  const listeners = trimEnded(state.listeners)
  const cards = trimEnded(state.cards)
  const history = [...state.history]
  const byEvent = new Map<string, number>()
  history.forEach((entry, index) => {
    if (entry.event) byEvent.set(entry.event.event_id, index)
  })
  for (const delivery of Object.values(state.deliveries)) {
    if (!delivery.match_event_id) continue
    const index = byEvent.get(delivery.match_event_id)
    if (index === undefined) continue
    const entry = history[index]!
    if (!entry.delivery_ids.includes(delivery.delivery_id)) {
      history[index] = { ...entry, delivery_ids: [...entry.delivery_ids, delivery.delivery_id] }
    }
  }
  const deliveries = pruneDeliveries(history, state.deliveries)
  const referenced = new Set(listeners.map(item => item.listener.action.target_id))
  for (const delivery of Object.values(deliveries)) referenced.add(delivery.recipient.target_id)
  const unused = state.targets.filter(t => t.kind === 'worker' && !referenced.has(t.target_id))
  const removed = new Set(unused.slice(0, -MAX_ENDED_ITEMS))
  const targets = state.targets.filter(target => !removed.has(target))
  const selected = state.selection
  const missing =
    (selected.kind === 'event' && !state.history.some(entry => entry.cursor === selected.cursor)) ||
    (selected.kind === 'listener' && !listeners.some(item => item.listener.listener_id === selected.listenerId)) ||
    (selected.kind === 'card' && !resolveCardByKeyOrId(cards, selected.cardId)) ||
    (selected.kind === 'target' && !targets.some(target => target.target_id === selected.targetId))
  // Compare server recording times in log order. A late fact can have an earlier occurrence time.
  const notice = state.retentionNotice
  const oldest = notice && state.retentionEvictedCount > 0 && history.find(entry => entry.event)
  const retentionNotice = oldest && Date.parse(oldest.recorded_at) > Date.parse(notice.to) ? null : notice
  return { ...state, retentionNotice, history, listeners, cards, deliveries, targets, selection: missing ? { kind: 'none' } : selected }
}

function upsertHistoryEntries(
  current: readonly EventerHistoryEntry[],
  incoming: readonly EventerHistoryEntry[],
): { history: EventerHistoryEntry[]; evictedDelta: number; addedCount: number; addedRows: number } {
  const entries = [...current]
  const byCursor = new Map<string, number>()
  const byEventId = new Map<string, number>()
  entries.forEach((entry, index) => {
    byCursor.set(entry.cursor, index)
    if (entry.event) byEventId.set(entry.event.event_id, index)
  })

  let addedCount = 0
  let addedRows = 0
  for (const item of incoming) {
    const existingIdx = byCursor.get(item.cursor) ?? (item.event ? byEventId.get(item.event.event_id) : undefined)
    if (existingIdx !== undefined) {
      const prev = entries[existingIdx]!
      const mergedDeliveryIds = Array.from(new Set([...prev.delivery_ids, ...item.delivery_ids]))
      entries[existingIdx] = { ...item, delivery_ids: mergedDeliveryIds }
      byCursor.set(item.cursor, existingIdx)
      if (item.event) byEventId.set(item.event.event_id, existingIdx)
    } else {
      const idx = entries.length
      entries.push(item)
      byCursor.set(item.cursor, idx)
      if (item.event) byEventId.set(item.event.event_id, idx)
      addedRows++
      if (item.kind !== 'coverage_gap') addedCount++
    }
  }

  entries.sort((a, b) => a.sequence - b.sequence || a.cursor.localeCompare(b.cursor))

  let evictedDelta = 0
  let bounded = entries
  if (entries.length > MAX_RETAINED_EVENTS) {
    evictedDelta = entries.length - MAX_RETAINED_EVENTS
    bounded = entries.slice(evictedDelta)
  }

  return {
    history: bounded,
    evictedDelta,
    addedRows,
    addedCount,
  }
}

function recordPulses(
  existing: readonly EventPulse[],
  entries: readonly EventerHistoryEntry[],
  nowMs: number,
): EventPulse[] {
  const newEntries = entries.filter(entry => entry.kind !== 'coverage_gap')
  const active = existing.filter(pulse => nowMs - pulse.startedAtMs < 5_000)
  if (newEntries.length === 0) return active

  const next = [...active]
  if (next.length + newEntries.length <= MAX_ACTIVE_ANIMATIONS) {
    for (const entry of newEntries) {
      next.push({
        id: `pulse:${entry.cursor}:${nowMs}`,
        cursor: entry.cursor,
        startedAtMs: nowMs,
        coalescedCount: 1,
      })
    }
    return next
  }

  // Group visual pulses during bursts while keeping every event in the log.
  const latest = newEntries[newEntries.length - 1]!
  const grouped: EventPulse = {
    id: `pulse:${latest.cursor}:${nowMs}`,
    cursor: latest.cursor,
    startedAtMs: nowMs,
    coalescedCount: newEntries.length,
  }
  const keepSlots = Math.max(0, MAX_ACTIVE_ANIMATIONS - 1)
  return [...next.slice(next.length - keepSlots), grouped]
}

export function applySnapshot(
  state: EventerMonitorState,
  raw: unknown,
  nowMs: number,
): { state: EventerMonitorState; ok: boolean } {
  const parsed = eventerSnapshotSchema.safeParse(raw)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const reason = issue ? `${issue.path.join('.') || 'snapshot'}: ${issue.message}` : 'Invalid snapshot payload'
    return {
      ok: false,
      state: {
        ...state,
        parseWarnings: appendWarning(state.parseWarnings, `Ignored malformed snapshot (${reason})`),
      },
    }
  }

  const snap = parsed.data
  if (state.hasSnapshot && (state.sequence === null || snap.snapshot_watermark.sequence < state.sequence)) {
    state = createInitialMonitorState()
  }
  const notice = state.retentionNotice
  const listeners: StoredListener[] = snap.listeners.map(listener => ({
    listener,
    ended: isListenerEnded(listener.status),
  }))
  const cards: StoredCard[] = snap.cards.map(card => ({
    card,
    ended: isCardEnded(card.status),
  }))
  // A recovery snapshot can cover fewer rows than the reader has open.
  const rebuilding = state.hasSnapshot && state.cursor === null
  const { history, evictedDelta, addedCount, addedRows } = upsertHistoryEntries(
    rebuilding ? state.history : [], snap.recent_history,
  )
  const deliveries: Record<string, EventerDelivery> = {}
  for (const entry of history) {
    for (const delivery of entryDeliveriesFor(state, entry)) deliveries[delivery.delivery_id] = delivery
  }
  for (const delivery of snap.deliveries) deliveries[delivery.delivery_id] = delivery

  const targetById = new Map<string, EventerRecipientTarget>()
  for (const target of snap.targets) targetById.set(target.target_id, target)
  for (const delivery of Object.values(deliveries)) {
    if (!targetById.has(delivery.recipient.target_id)) {
      targetById.set(delivery.recipient.target_id, delivery.recipient)
    }
  }

  const historicalListeners = pruneHistoricalListeners(history, listeners, state.historicalListeners)
  const gaps = mergeCoverageGaps(rebuilding ? state.gaps : [], snap.coverage)
  const latest = history[history.length - 1]

  return {
    ok: true,
    state: retainMonitorItems({
      ...state,
      status: 'live',
      statusDetail: null,
      hasSnapshot: true,
      serverTime: snap.server_time,
      lastReliableAt: snap.server_time,
      lastReceivedAtMs: nowMs,
      cursor: snap.snapshot_watermark.cursor,
      sequence: snap.snapshot_watermark.sequence,
      retention: snap.retention,
      retentionNotice: notice?.previousTo !== undefined
        ? { from: notice.from, to: laterTime(notice.previousTo, snap.server_time), reason: notice.reason }
        : notice,
      retentionEvictedCount: (rebuilding ? state.retentionEvictedCount : 0) + evictedDelta,
      newSincePause: rebuilding && !state.followingLatest ? state.newSincePause + addedCount : state.newSincePause,
      visibleLogLimit: rebuilding && !state.followingLatest
        ? Math.min(MAX_RETAINED_EVENTS, state.visibleLogLimit + addedRows)
        : state.visibleLogLimit,
      coverage: gaps.length ? { ...snap.coverage, status: 'coverage_gap', gaps } : snap.coverage,
      gaps,
      sources: snap.coverage.sources,
      listeners,
      historicalListeners,
      cards,
      targets: [...targetById.values()],
      deliveries,
      history,
      pulses: recordPulses([], latest ? [latest] : [], nowMs),
    }),
  }
}

export type DeltaApplyAction = 'applied' | 'noop' | 'reconnect' | 'warn'

export function applyDelta(
  state: EventerMonitorState,
  raw: unknown,
  nowMs: number,
): { state: EventerMonitorState; action: DeltaApplyAction } {
  const parsed = eventerDeltaSchema.safeParse(raw)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const reason = issue ? `${issue.path.join('.') || 'delta'}: ${issue.message}` : 'Invalid delta payload'
    return {
      action: 'warn',
      state: {
        ...state,
        parseWarnings: appendWarning(state.parseWarnings, `Ignored malformed delta (${reason})`),
      },
    }
  }

  const delta = parsed.data

  if (delta.cursor === state.cursor) {
    return {
      action: 'noop',
      state: {
        ...state,
        status: 'live',
        statusDetail: null,
        serverTime: delta.server_time,
        lastReliableAt: delta.server_time,
        lastReceivedAtMs: nowMs,
      },
    }
  }

  if (state.cursor === null || delta.previous_cursor !== state.cursor) {
    return { action: 'reconnect', state }
  }

  const listeners = [...state.listeners]
  const cards = [...state.cards]
  const targets = [...state.targets]
  const deliveries = { ...state.deliveries }
  let sources = [...state.sources]
  let gaps = [...state.gaps]
  let coverage = state.coverage
  const historicalListeners = { ...state.historicalListeners }
  const incomingEntries: EventerHistoryEntry[] = []

  for (const item of listeners) {
    historicalListeners[listenerRevisionKey(item.listener.listener_id, item.listener.revision)] = item.listener
  }

  for (const change of delta.changes) {
    switch (change.kind) {
      case 'event_evaluated': {
        incomingEntries.push(change.entry)
        break
      }
      case 'listener_changed': {
        const nextListener = change.listener
        historicalListeners[listenerRevisionKey(nextListener.listener_id, nextListener.revision)] = nextListener
        const idx = listeners.findIndex(item => item.listener.listener_id === nextListener.listener_id)
        const ended = isListenerEnded(nextListener.status)
        const previous = listeners[idx]
        const endedAt = ended ? (previous?.ended ? previous.endedAt : delta.sequence) : undefined
        const stored: StoredListener = { listener: nextListener, ended, endedAt }
        if (idx >= 0) listeners[idx] = stored
        else listeners.push(stored)
        break
      }
      case 'card_removed': {
        const idx = cards.findIndex(item => item.card.card_id === change.card_id)
        if (idx >= 0) cards.splice(idx, 1)
        break
      }
      case 'card_wait_changed': {
        const nextCard = change.card
        const idx = cards.findIndex(item => item.card.card_id === nextCard.card_id)
        const ended = isCardEnded(nextCard.status)
        const previous = cards[idx]
        const endedAt = ended ? (previous?.ended ? previous.endedAt : delta.sequence) : undefined
        const stored: StoredCard = { card: nextCard, ended, endedAt }
        if (idx >= 0) cards[idx] = stored
        else cards.push(stored)
        break
      }
      case 'delivery_updated': {
        const nextDelivery = change.delivery
        delete deliveries[nextDelivery.delivery_id]
        deliveries[nextDelivery.delivery_id] = nextDelivery
        const idx = targets.findIndex(t => t.target_id === nextDelivery.recipient.target_id)
        if (idx >= 0) targets[idx] = nextDelivery.recipient
        else targets.push(nextDelivery.recipient)
        break
      }
      case 'source_removed': {
        coverage = change.coverage
        sources = [...coverage.sources]
        gaps = mergeCoverageGaps(gaps, coverage, change.source_id)
        break
      }
      case 'source_health_changed': {
        const idx = sources.findIndex(s => s.source_id === change.source.source_id)
        if (idx >= 0) sources[idx] = change.source
        else sources.push(change.source)
        if (!hasIncompleteCoverage(change.source)) {
          const recovered = sourceHealthGapId(change.source.source_id)
          gaps = gaps.filter(gap => gap.gap_id !== recovered)
        }
        break
      }
      case 'coverage_gap_recorded': {
        gaps = mergeGaps(gaps, [change.gap])
        break
      }
    }
  }

  const { history, evictedDelta, addedCount, addedRows } = upsertHistoryEntries(state.history, incomingEntries)

  if (coverage) {
    const nextStatus = gaps.length > 0
      ? 'coverage_gap'
      : delta.changes.some(change => change.kind === 'source_health_changed')
        ? sources.some(hasIncompleteCoverage) ? 'partial' : 'complete'
        : coverage.status
    coverage = { ...coverage, status: nextStatus, gaps, sources }
  }

  const prunedHistorical = pruneHistoricalListeners(history, listeners, historicalListeners)
  const pulses = recordPulses(state.pulses, incomingEntries, nowMs)

  return {
    action: 'applied',
    state: retainMonitorItems({
      ...state,
      status: 'live',
      statusDetail: null,
      serverTime: delta.server_time,
      lastReliableAt: delta.server_time,
      lastReceivedAtMs: nowMs,
      cursor: delta.cursor,
      sequence: delta.sequence,
      coverage,
      gaps,
      sources,
      listeners,
      historicalListeners: prunedHistorical,
      cards,
      targets,
      deliveries,
      history,
      retentionEvictedCount: state.retentionEvictedCount + evictedDelta,
      pulses,
      newSincePause: state.followingLatest ? 0 : state.newSincePause + addedCount,
      visibleLogLimit: !state.followingLatest && addedRows > 0
        ? Math.min(MAX_RETAINED_EVENTS, state.visibleLogLimit + addedRows)
        : state.visibleLogLimit,
    }),
  }
}

function laterTime(a: string | null, b: string): string {
  return a && Date.parse(a) > Date.parse(b) ? a : b
}

export type HistoryResumeAction = 'connect_stream' | 'rebuild_snapshot' | 'warn'

export function applyHistoryResume(
  state: EventerMonitorState,
  raw: unknown,
  nowMs: number,
): { state: EventerMonitorState; action: HistoryResumeAction } {
  const parsed = eventerHistoryResumeSchema.safeParse(raw)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const reason = issue ? `${issue.path.join('.') || 'history'}: ${issue.message}` : 'Invalid history resume payload'
    return {
      action: 'warn',
      state: {
        ...state,
        parseWarnings: appendWarning(state.parseWarnings, `Ignored malformed history response (${reason})`),
      },
    }
  }

  const resume = parsed.data
  if (resume.status === 'unknown') {
    return {
      action: 'rebuild_snapshot',
      state: {
        ...state,
        status: 'stale',
        statusDetail: resume.reason,
        cursor: null,
        sequence: null,
        serverTime: resume.server_time,
        pulses: [],
      },
    }
  }

  if (resume.status === 'expired_cursor') {
    const notice = state.retentionNotice
    return {
      action: 'rebuild_snapshot',
      state: {
        ...state,
        retention: resume.retention,
        retentionNotice: {
          from: notice ? notice.from : state.lastReliableAt,
          to: laterTime(notice?.to ?? null, resume.server_time),
          reason: resume.reason,
          previousTo: notice?.to ?? null,
        },
        serverTime: resume.server_time,
        cursor: null,
        pulses: [],
      },
    }
  }

  if (resume.status === 'history_gap') {
    const gaps = mergeGaps(state.gaps, [resume.gap])
    const { history, evictedDelta, addedCount, addedRows } = upsertHistoryEntries(state.history, resume.entries)
    const coverage = state.coverage
      ? { ...state.coverage, status: 'coverage_gap' as const, gaps }
      : { status: 'coverage_gap' as const, lag_ms: null, gaps, sources: state.sources }
    return {
      action: 'rebuild_snapshot',
      state: retainMonitorItems({
        ...state,
        status: 'live',
        statusDetail: null,
        serverTime: resume.server_time,
        lastReliableAt: resume.server_time,
        lastReceivedAtMs: nowMs,
        retention: resume.retention,
        gaps,
        coverage,
        history,
        retentionEvictedCount: state.retentionEvictedCount + evictedDelta,
        cursor: null,
        historicalListeners: pruneHistoricalListeners(history, state.listeners, state.historicalListeners),
        newSincePause: state.followingLatest ? 0 : state.newSincePause + addedCount,
        visibleLogLimit: !state.followingLatest && addedRows > 0
          ? Math.min(MAX_RETAINED_EVENTS, state.visibleLogLimit + addedRows)
          : state.visibleLogLimit,
      }),
    }
  }

  // History entries cannot certify that intervening delivery or listener changes were applied.
  return { action: 'connect_stream', state }
}

export function recordHeartbeat(state: EventerMonitorState, nowMs: number): EventerMonitorState {
  return {
    ...state,
    status: state.hasSnapshot ? 'live' : state.status,
    statusDetail: state.hasSnapshot ? null : state.statusDetail,
    lastReceivedAtMs: nowMs,
  }
}

export function checkStaleness(state: EventerMonitorState, nowMs: number): EventerMonitorState {
  if (state.status !== 'live' || state.lastReceivedAtMs === null) return state
  if (nowMs - state.lastReceivedAtMs < STALE_FEED_TIMEOUT_MS) return state
  return {
    ...state,
    status: 'stale',
    statusDetail: 'No feed heartbeat in the last 45s; reconnecting automatically.',
    pulses: [],
  }
}

export function markUnavailable(
  state: EventerMonitorState,
  detail = 'Event feed not available',
): EventerMonitorState {
  return {
    ...state,
    status: 'unavailable',
    statusDetail: detail,
    pulses: [],
  }
}

export function markOffline(
  state: EventerMonitorState,
  detail = 'Feed connection offline; reconnecting automatically.',
): EventerMonitorState {
  return {
    ...state,
    status: 'offline',
    statusDetail: detail,
    pulses: [],
  }
}

export function markConnecting(state: EventerMonitorState): EventerMonitorState {
  return {
    ...state,
    status: 'connecting',
    statusDetail: null,
  }
}

export function setFollowingLatest(state: EventerMonitorState, following: boolean): EventerMonitorState {
  return {
    ...state,
    followingLatest: following,
    newSincePause: following ? 0 : state.newSincePause,
    visibleLogLimit: following ? LOG_PAGE_SIZE : state.visibleLogLimit,
  }
}

export function showOlderLogEntries(state: EventerMonitorState, increment = LOG_PAGE_SIZE): EventerMonitorState {
  return {
    ...state,
    visibleLogLimit: Math.min(state.history.length, state.visibleLogLimit + increment),
  }
}

export function selectMonitorItem(state: EventerMonitorState, selection: MonitorSelection): EventerMonitorState {
  const followingLatest = selection.kind === 'event' && selection.replay ? false : state.followingLatest
  return {
    ...state,
    selection,
    followingLatest,
  }
}

// --- Pure selectors / view-model derivation ---

export interface MonitorSummaryCounts {
  totalRetained: number
  unmatchedRetained: number
  notEvaluatedRetained: number
  newSincePause: number
  visibleLogStart: number
  hiddenOlderRetained: number
  isRetentionBounded: boolean
}

export function deriveSummaryCounts(state: EventerMonitorState): MonitorSummaryCounts {
  let totalRetained = 0
  let unmatchedRetained = 0
  let notEvaluatedRetained = 0
  for (const entry of state.history) {
    if (entry.kind === 'coverage_gap') continue
    totalRetained++
    if (entry.outcome_summary === 'no_match') unmatchedRetained++
    else if (entry.outcome_summary === 'not_evaluated' || entry.outcome_summary === 'unknown') {
      notEvaluatedRetained++
    }
  }
  const visibleLogStart = Math.max(0, state.history.length - state.visibleLogLimit)
  const oldest = state.retention?.oldest_sequence
  const isRetentionBounded = state.retentionEvictedCount > 0 ||
    (oldest != null && (oldest > 1 || (state.history[0]?.sequence ?? oldest) > oldest))
  return {
    totalRetained,
    unmatchedRetained,
    notEvaluatedRetained,
    newSincePause: state.newSincePause,
    visibleLogStart,
    hiddenOlderRetained: visibleLogStart,
    isRetentionBounded,
  }
}

export interface WiringEdge {
  id: string
  fromKey: string
  toKey: string
  tone: 'cold' | 'job' | 'blue' | 'hot' | 'mid' | 'err'
  stageSpan: 'ev-li' | 'li-ca' | 'ca-wo' | 'li-wo'
  active: boolean
  miss?: boolean
}

export interface ActivePathModel {
  entry: EventerHistoryEntry | null
  isReplay: boolean
  isStaticInspection: boolean
  focusedKeys: string[]
  hitKeys: string[]
  halfKeys: string[]
  errKeys: string[]
  activeEdges: WiringEdge[]
  missGroupId: TopicGroupDef['id'] | null
  missUncertain: boolean
  headline: string
  outcomeLabel: string
  timedOut?: boolean
  outcomeTone: 'hot' | 'mid' | 'blue' | 'dim' | 'err'
}

export function cardNodeKey(cardId: string): string {
  return `card:${cardId}`
}

export function listenerNodeKey(listenerId: string): string {
  return `listener:${listenerId}`
}

export function targetNodeKey(targetId: string): string {
  return `target:${targetId}`
}

export function eventNodeKey(cursor: string): string {
  return `event:${cursor}`
}

export function resolveCardByKeyOrId(cards: readonly StoredCard[], idOrKey: string | null): EventerCardWait | null {
  if (!idOrKey) return null
  return cards.find(c => c.card.card_id === idOrKey || c.card.card_key === idOrKey)?.card ?? null
}

export function resolveListenerForOutcome(
  state: EventerMonitorState,
  listenerId: string,
  revision: number,
): EventerListener | null {
  return (
    state.historicalListeners[listenerRevisionKey(listenerId, revision)] ??
    state.listeners.find(l => l.listener.listener_id === listenerId && l.listener.revision === revision)?.listener ??
    null
  )
}

export function entryDeliveriesFor(state: EventerMonitorState, entry: EventerHistoryEntry): EventerDelivery[] {
  const ids = new Set(entry.delivery_ids)
  for (const outcome of entry.outcomes) if (outcome.delivery_id) ids.add(outcome.delivery_id)
  return [...ids].map(id => state.deliveries[id]).filter((d): d is EventerDelivery => !!d)
}

export function deliveryCardRef(state: EventerMonitorState, delivery: EventerDelivery) {
  const binding = resolveListenerForOutcome(state, delivery.listener_id, delivery.listener_revision)?.card_binding
  return delivery.card_key ?? binding?.card_key ?? delivery.card_id
}

const TIME_RAN_OUT = 'time ran out'

function routeLabel(origin: string, destination: string, timedOut: boolean) {
  return `${timedOut ? TIME_RAN_OUT + ' · ' : ''}${origin} → ${destination}`
}

function entryRoutes(state: EventerMonitorState, entry: EventerHistoryEntry) {
  const deliveries = entryDeliveriesFor(state, entry)
  const routes = entry.outcomes.map(outcome => resolveOutcome(state, entry, outcome, deliveries))
    .filter(route => route.routed)
  return { routes, deliveries, timedOut: routes.some(route => route.delivery?.cause === 'timeout') }
}

export function resolveOutcome(
  state: EventerMonitorState,
  entry: EventerHistoryEntry,
  outcome: EventerListenerOutcome,
  deliveries = entryDeliveriesFor(state, entry),
) {
  const listener = resolveListenerForOutcome(state, outcome.listener_id, outcome.listener_revision)
  const binding = listener?.card_binding
  const delivery = outcome.delivery_id ? state.deliveries[outcome.delivery_id] : deliveries
    .find(d => d.listener_id === outcome.listener_id && d.listener_revision === outcome.listener_revision)
  const routed = outcome.result === 'matched' || outcome.result === 'partial' || delivery?.cause === 'timeout'
  if (!routed) {
    return { routed, outcome, listener, cardKey: outcome.card_key ?? binding?.card_key, card: null, delivery: undefined }
  }
  const card = resolveCardByKeyOrId(state.cards, outcome.card_key ?? delivery?.card_id ?? delivery?.card_key ?? binding?.card_id ?? null)
  const cardKey = outcome.card_key ?? delivery?.card_key ?? binding?.card_key ?? card?.card_key ?? delivery?.card_id
  return { routed, outcome, delivery, listener, card, cardKey }
}

function evaluationLabel(entry: EventerHistoryEntry): string {
  return entry.evaluation_status === 'not_evaluated' ? 'Not evaluated' : entry.evaluation_status.replaceAll('_', ' ')
}

export type SelectionTargetSummary =
  | { kind: 'listener'; listener: EventerListener }
  | { kind: 'card'; card: EventerCardWait; partialOnly?: boolean }
  | { kind: 'target'; target: EventerRecipientTarget }

const LISTENER_STATUS_LABELS: Record<EventerListener['status'], string> = {
  armed: 'Armed',
  paused: 'Paused',
  matched: 'Matched',
  timed_out: 'Timed out',
  expired: 'Expired',
  cancelled: 'Cancelled',
  failed_to_arm: 'Failed to arm',
}

const WAITING_ON_LABELS: Record<EventerCardWait['waiting_on']['kind'], string> = {
  person: 'Waiting for a person',
  team: 'Waiting for a team',
  vendor: 'Waiting for a vendor',
  system: 'Waiting for event',
  card: 'Waiting for a card',
  event: 'Waiting for event',
  resource: 'Waiting for a resource',
}

const WIRING_STATUS_LABELS: Record<EventerCardWait['wiring_status'], string> = {
  wired: '',
  manual: 'manual',
  unwired: 'not wired',
  exception: 'exception',
  unknown: 'wiring unknown',
}

const TARGET_KIND_LABELS: Record<EventerRecipientTarget['kind'], string> = {
  mate: 'First Mate',
  worker: 'Linked worker',
  bot: 'Bot',
  endpoint: 'External destination',
}

export function formatSelectionOutcomeLabel(subject: SelectionTargetSummary): string {
  switch (subject.kind) {
    case 'listener': {
      const base = LISTENER_STATUS_LABELS[subject.listener.status]
      if (subject.listener.partial_state && subject.listener.status === 'armed') {
        return `${base} · partial gate`
      }
      return base
    }
    case 'card': {
      const base = WAITING_ON_LABELS[subject.card.waiting_on.kind]
      const wiring = subject.partialOnly ? 'partial gate' : WIRING_STATUS_LABELS[subject.card.wiring_status]
      const parts = [base]
      if (wiring) parts.push(wiring)
      if (isCardOld(subject.card)) parts.push('old')
      return parts.join(' · ')
    }
    case 'target':
      return TARGET_KIND_LABELS[subject.target.kind]
  }
}

export function findLinkedCardKeyForWorker(state: EventerMonitorState, targetId: string): string | null {
  for (const { listener } of state.listeners) {
    if (listener.action.target_id === targetId && listener.card_binding) {
      return listener.card_binding.card_key
    }
  }
  for (const delivery of Object.values(state.deliveries)) {
    if (delivery.recipient.target_id === targetId) {
      if (delivery.card_key) return delivery.card_key
      if (delivery.card_id) {
        const card = resolveCardByKeyOrId(state.cards, delivery.card_id)
        if (card) return card.card_key
      }
    }
  }
  return null
}

const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const

export function formatTimeZoneLabel(referenceIso: string | null, fallbackNowMs = Date.now()): string {
  const date = referenceIso ? new Date(referenceIso) : new Date(fallbackNowMs)
  const target = Number.isNaN(date.getTime()) ? new Date(fallbackNowMs) : date
  try {
    const parts = new Intl.DateTimeFormat('en-US', { timeZoneName: 'short' }).formatToParts(target)
    const tz = parts.find(p => p.type === 'timeZoneName')?.value
    if (tz) return tz
  } catch {
    // Fall back when Intl timezone name formatting is unavailable.
  }
  return 'local'
}

/** Returns the timestamp of when an entry actually happened (`occurred_at` fallback `observed_at` for facts, `observed_at` for states). */
export function entryDisplayTime(entry: EventerHistoryEntry): string {
  if (entry.event) {
    if (entry.event.kind === 'fact') {
      return entry.event.occurred_at ?? entry.event.observed_at
    }
    return entry.event.observed_at
  }
  return entry.gap?.detected_at ?? entry.recorded_at
}

/** Formats one or more coverage gaps into a plain-language missing-events summary with count and start time. */
export function formatCoverageGapsSummary(
  gaps: readonly EventerCoverageGap[],
  referenceNowMs: number,
): string {
  if (gaps.length === 0) return 'No missing events'
  let earliestMs = Infinity
  let earliestIso = gaps[0]!.detected_at
  let knownMissing = 0
  let hasUnknownCount = false

  for (const gap of gaps) {
    const ms = Date.parse(gap.detected_at)
    if (Number.isFinite(ms) && ms < earliestMs) {
      earliestMs = ms
      earliestIso = gap.detected_at
    }
    const missing = gap.missing_count ?? (
      gap.expected_count !== null && gap.accounted_count !== null
        ? gap.expected_count - gap.accounted_count : 0
    )
    if (missing > 0) {
      knownMissing += missing
    } else {
      hasUnknownCount = true
    }
  }

  const since = formatMonitorTime(earliestIso, referenceNowMs)
  if (knownMissing > 0 && !hasUnknownCount) {
    return `${knownMissing} ${knownMissing === 1 ? 'event' : 'events'} missing since ${since}`
  }
  if (knownMissing > 0 && hasUnknownCount) {
    return `At least ${knownMissing} ${knownMissing === 1 ? 'event' : 'events'} missing since ${since}`
  }
  return `Some events may be missing since ${since}`
}

export function formatCoverageGapEntrySummary(
  gap: EventerCoverageGap | null | undefined,
  referenceNowMs: number,
): string {
  if (!gap) return 'Some events may be missing'
  return formatCoverageGapsSummary([gap], referenceNowMs)
}

/** Formats timestamps in 24-hour HH:MM:SS, prefixing `Mon D` only when the local date differs from today. */
export function formatMonitorTime(iso: string | null, referenceNowMs: number): string {
  if (!iso) return '—'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  const ref = new Date(referenceNowMs)
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  const ss = String(date.getSeconds()).padStart(2, '0')
  const timePart = `${hh}:${mm}:${ss}`
  const sameDay =
    date.getFullYear() === ref.getFullYear() &&
    date.getMonth() === ref.getMonth() &&
    date.getDate() === ref.getDate()
  if (sameDay) return timePart
  return `${SHORT_MONTHS[date.getMonth()]!} ${date.getDate()} ${timePart}`
}

export interface ProgressivePathView {
  focusedKeys: string[]
  hitKeys: string[]
  halfKeys: string[]
  errKeys: string[]
  stageStatusText: string
}

export function deriveActivePathAtProgress(activePath: ActivePathModel, progressSeconds: number): ProgressivePathView {
  const complete = {
    focusedKeys: activePath.focusedKeys,
    hitKeys: activePath.hitKeys,
    halfKeys: activePath.halfKeys,
    errKeys: activePath.errKeys,
    stageStatusText: activePath.outcomeLabel,
  }
  if (activePath.isStaticInspection || progressSeconds >= 4) return complete

  const hitKeys = new Set<string>()
  const halfKeys = new Set<string>()
  const errKeys = new Set<string>()
  let doneThreshold = 1.1

  for (const edge of activePath.activeEdges) {
    const finish = edge.stageSpan === 'ev-li' ? 1 : edge.stageSpan === 'li-ca' || edge.stageSpan === 'li-wo' ? 2 : 3.05
    doneThreshold = Math.max(doneThreshold, finish)
    if (progressSeconds >= finish) {
      if (edge.tone === 'mid') halfKeys.add(edge.toKey)
      else if (edge.tone === 'err') errKeys.add(edge.toKey)
      else hitKeys.add(edge.toKey)
    }
  }

  if (progressSeconds >= doneThreshold) return complete
  let stageStatusText: string
  if (progressSeconds < 1 || activePath.activeEdges.length === 0) {
    stageStatusText = 'Incoming'
  } else if (progressSeconds < 2) {
    stageStatusText = activePath.timedOut ? TIME_RAN_OUT : 'Listener matched'
  } else {
    stageStatusText = 'Card reached'
  }

  return {
    focusedKeys: activePath.focusedKeys,
    hitKeys: [...hitKeys],
    halfKeys: [...halfKeys],
    errKeys: [...errKeys],
    stageStatusText,
  }
}

export function deriveBackgroundEdges(state: EventerMonitorState): WiringEdge[] {
  const edges: WiringEdge[] = []
  const listenerMap = new Map(state.listeners.map(l => [l.listener.listener_id, l.listener]))
  const cardByKeyOrId = new Map<string, EventerCardWait>()
  for (const c of state.cards) {
    cardByKeyOrId.set(c.card.card_id, c.card)
    cardByKeyOrId.set(c.card.card_key, c.card)
  }
  const targetIds = new Set(state.targets.map(t => t.target_id))

  // Only verified listeners wire to cards or direct targets. Never invent a wire from card.wait_text.
  for (const { listener } of state.listeners) {
    if (listener.card_binding) {
      const boundCard = cardByKeyOrId.get(listener.card_binding.card_id) ?? cardByKeyOrId.get(listener.card_binding.card_key)
      if (boundCard) {
        edges.push({
          id: `bg:li-ca:${listener.listener_id}:${boundCard.card_id}`,
          fromKey: listenerNodeKey(listener.listener_id),
          toKey: cardNodeKey(boundCard.card_id),
          tone: 'cold',
          stageSpan: 'li-ca',
          active: false,
        })
      }
    } else if (targetIds.has(listener.action.target_id)) {
      // Direct listener -> target route without an intermediate card.
      edges.push({
        id: `bg:li-wo:${listener.listener_id}:${listener.action.target_id}`,
        fromKey: listenerNodeKey(listener.listener_id),
        toKey: targetNodeKey(listener.action.target_id),
        tone: 'job',
        stageSpan: 'li-wo',
        active: false,
      })
    }
  }

  // Card -> owner / linked recipient targets (trace real relations only).
  const seenCardTarget = new Set<string>()
  for (const { card } of state.cards) {
    for (const listenerId of card.listener_ids) {
      const listener = listenerMap.get(listenerId)
      if (listener && targetIds.has(listener.action.target_id)) {
        const target = state.targets.find(t => t.target_id === listener.action.target_id)
        const key = `${card.card_id}->${listener.action.target_id}`
        if (!seenCardTarget.has(key)) {
          seenCardTarget.add(key)
          edges.push({
            id: `bg:ca-wo:${key}`,
            fromKey: cardNodeKey(card.card_id),
            toKey: targetNodeKey(listener.action.target_id),
            tone: target?.kind === 'worker' ? 'job' : 'cold',
            stageSpan: 'ca-wo',
            active: false,
          })
        }
      }
    }
    if (card.owner) {
      const mateTarget = state.targets.find(t => t.kind === 'mate' && t.mate === card.owner)
      if (mateTarget) {
        const key = `${card.card_id}->${mateTarget.target_id}`
        if (!seenCardTarget.has(key)) {
          seenCardTarget.add(key)
          edges.push({
            id: `bg:ca-wo:${key}`,
            fromKey: cardNodeKey(card.card_id),
            toKey: targetNodeKey(mateTarget.target_id),
            tone: 'cold',
            stageSpan: 'ca-wo',
            active: false,
          })
        }
      }
    }
  }

  return edges
}

export function deriveActivePath(state: EventerMonitorState): ActivePathModel {
  const empty: ActivePathModel = {
    entry: null,
    isReplay: false,
    isStaticInspection: false,
    focusedKeys: [],
    hitKeys: [],
    halfKeys: [],
    errKeys: [],
    activeEdges: [],
    missGroupId: null,
    missUncertain: false,
    headline: state.hasSnapshot ? 'Waiting for events' : 'No snapshot loaded',
    outcomeLabel: state.hasSnapshot ? 'Idle' : 'Unavailable',
    outcomeTone: 'dim',
  }

  if (state.selection.kind === 'listener') {
    const selectedListenerId = state.selection.listenerId
    const item = state.listeners.find(l => l.listener.listener_id === selectedListenerId)?.listener
    if (!item) return empty
    const focusedKeys = [listenerNodeKey(item.listener_id)]
    const hitKeys: string[] = []
    const halfKeys: string[] = []
    const activeEdges: WiringEdge[] = []
    if (item.card_binding) {
      const card = resolveCardByKeyOrId(state.cards, item.card_binding.card_id) ?? resolveCardByKeyOrId(state.cards, item.card_binding.card_key)
      if (card) {
        const tone = item.partial_state ? 'mid' : 'hot'
        if (item.partial_state) halfKeys.push(cardNodeKey(card.card_id))
        else hitKeys.push(cardNodeKey(card.card_id))
        activeEdges.push({
          id: `sel:li-ca:${item.listener_id}:${card.card_id}`,
          fromKey: listenerNodeKey(item.listener_id),
          toKey: cardNodeKey(card.card_id),
          tone,
          stageSpan: 'li-ca',
          active: true,
        })
        if (!item.partial_state && state.targets.some(t => t.target_id === item.action.target_id)) {
          hitKeys.push(targetNodeKey(item.action.target_id))
          activeEdges.push({
            id: `sel:ca-wo:${card.card_id}:${item.action.target_id}`,
            fromKey: cardNodeKey(card.card_id),
            toKey: targetNodeKey(item.action.target_id),
            tone: 'hot',
            stageSpan: 'ca-wo',
            active: true,
          })
        }
      }
    } else if (state.targets.some(t => t.target_id === item.action.target_id)) {
      hitKeys.push(targetNodeKey(item.action.target_id))
      activeEdges.push({
        id: `sel:li-wo:${item.listener_id}:${item.action.target_id}`,
        fromKey: listenerNodeKey(item.listener_id),
        toKey: targetNodeKey(item.action.target_id),
        tone: 'hot',
        stageSpan: 'li-wo',
        active: true,
      })
    }
    return {
      entry: null,
      isReplay: false,
      isStaticInspection: true,
      focusedKeys,
      hitKeys,
      halfKeys,
      errKeys: item.status === 'failed_to_arm' ? [listenerNodeKey(item.listener_id)] : [],
      activeEdges,
      missGroupId: null,
      missUncertain: false,
      headline: item.label,
      outcomeLabel: formatSelectionOutcomeLabel({ kind: 'listener', listener: item }),
      outcomeTone: item.status === 'failed_to_arm' ? 'err' : item.partial_state ? 'mid' : 'blue',
    }
  }

  if (state.selection.kind === 'card') {
    const card = resolveCardByKeyOrId(state.cards, state.selection.cardId)
    if (!card) return empty
    const focusedKeys = [cardNodeKey(card.card_id)]
    const hitKeys: string[] = []
    const halfKeys: string[] = []
    const activeEdges: WiringEdge[] = []
    let hasFullWire = false
    let hasPartialWire = false
    for (const lid of card.listener_ids) {
      const listener = state.listeners.find(l => l.listener.listener_id === lid)?.listener
      if (!listener) continue
      const isPartial = !!listener.partial_state
      if (isPartial) {
        hasPartialWire = true
        halfKeys.push(listenerNodeKey(lid))
      } else {
        hasFullWire = true
        hitKeys.push(listenerNodeKey(lid))
      }
      activeEdges.push({
        id: `sel:li-ca:${lid}:${card.card_id}`,
        fromKey: listenerNodeKey(lid),
        toKey: cardNodeKey(card.card_id),
        tone: isPartial ? 'mid' : 'hot',
        stageSpan: 'li-ca',
        active: true,
      })
    }
    // Partial gates stay amber at the card; only non-partial cards highlight downstream worker/mate links.
    const partialOnly = hasPartialWire && !hasFullWire
    if (!partialOnly) {
      const seenTargets = new Set<string>()
      for (const lid of card.listener_ids) {
        const listener = state.listeners.find(l => l.listener.listener_id === lid)?.listener
        if (listener && !listener.partial_state && state.targets.some(t => t.target_id === listener.action.target_id)) {
          seenTargets.add(listener.action.target_id)
          hitKeys.push(targetNodeKey(listener.action.target_id))
          activeEdges.push({
            id: `sel:ca-wo:${card.card_id}:${listener.action.target_id}`,
            fromKey: cardNodeKey(card.card_id),
            toKey: targetNodeKey(listener.action.target_id),
            tone: 'hot',
            stageSpan: 'ca-wo',
            active: true,
          })
        }
      }
      const ownerTarget = card.owner ? state.targets.find(t => t.kind === 'mate' && t.mate === card.owner) : undefined
      if (ownerTarget && !seenTargets.has(ownerTarget.target_id)) {
        hitKeys.push(targetNodeKey(ownerTarget.target_id))
        activeEdges.push({
          id: `sel:ca-wo:${card.card_id}:${ownerTarget.target_id}`,
          fromKey: cardNodeKey(card.card_id),
          toKey: targetNodeKey(ownerTarget.target_id),
          tone: 'hot',
          stageSpan: 'ca-wo',
          active: true,
        })
      }
    }
    return {
      entry: null,
      isReplay: false,
      isStaticInspection: true,
      focusedKeys,
      hitKeys,
      halfKeys,
      errKeys: [],
      activeEdges,
      missGroupId: null,
      missUncertain: false,
      headline: `${card.card_key} · ${card.title}`,
      outcomeLabel: formatSelectionOutcomeLabel({ kind: 'card', card, partialOnly }),
      outcomeTone: partialOnly || card.wiring_status === 'unwired' || card.wiring_status === 'exception' ? 'mid' : 'blue',
    }
  }

  if (state.selection.kind === 'target') {
    const selectedTargetId = state.selection.targetId
    const target = state.targets.find(t => t.target_id === selectedTargetId)
    if (!target) return empty
    const focusedKeys = [targetNodeKey(target.target_id)]
    const hitKeys = new Set<string>()
    const halfKeys = new Set<string>()
    const activeEdges = new Map<string, WiringEdge>()

    if (target.kind === 'mate') {
      for (const { card } of state.cards) {
        if (card.owner !== target.mate) continue
        hitKeys.add(cardNodeKey(card.card_id))
        const edgeId = `sel:ca-wo:${card.card_id}:${target.target_id}`
        activeEdges.set(edgeId, {
          id: edgeId,
          fromKey: cardNodeKey(card.card_id),
          toKey: targetNodeKey(target.target_id),
          tone: 'hot',
          stageSpan: 'ca-wo',
          active: true,
        })
      }
    }

    for (const { listener } of state.listeners) {
      if (listener.action.target_id !== target.target_id) continue
      if (listener.card_binding) {
        const card = resolveCardByKeyOrId(state.cards, listener.card_binding.card_id) ?? resolveCardByKeyOrId(state.cards, listener.card_binding.card_key)
        if (card) {
          if (listener.partial_state) halfKeys.add(cardNodeKey(card.card_id))
          else hitKeys.add(cardNodeKey(card.card_id))
          const edgeId = `sel:ca-wo:${card.card_id}:${target.target_id}`
          if (!activeEdges.has(edgeId)) {
            activeEdges.set(edgeId, {
              id: edgeId,
              fromKey: cardNodeKey(card.card_id),
              toKey: targetNodeKey(target.target_id),
              tone: listener.partial_state ? 'mid' : 'hot',
              stageSpan: 'ca-wo',
              active: true,
            })
          }
        }
      } else {
        hitKeys.add(listenerNodeKey(listener.listener_id))
        const edgeId = `sel:li-wo:${listener.listener_id}:${target.target_id}`
        activeEdges.set(edgeId, {
          id: edgeId,
          fromKey: listenerNodeKey(listener.listener_id),
          toKey: targetNodeKey(target.target_id),
          tone: 'hot',
          stageSpan: 'li-wo',
          active: true,
        })
      }
    }

    for (const delivery of Object.values(state.deliveries)) {
      if (delivery.recipient.target_id !== target.target_id) continue
      const cardRef = delivery.card_id ?? deliveryCardRef(state, delivery)
      if (cardRef) {
        const card = resolveCardByKeyOrId(state.cards, cardRef)
        if (card) {
          hitKeys.add(cardNodeKey(card.card_id))
          const edgeId = `sel:ca-wo:${card.card_id}:${target.target_id}`
          activeEdges.set(edgeId, {
            id: edgeId,
            fromKey: cardNodeKey(card.card_id),
            toKey: targetNodeKey(target.target_id),
            tone: 'hot',
            stageSpan: 'ca-wo',
            active: true,
          })
        }
      } else {
        hitKeys.add(listenerNodeKey(delivery.listener_id))
        const edgeId = `sel:li-wo:${delivery.listener_id}:${target.target_id}`
        activeEdges.set(edgeId, {
          id: edgeId,
          fromKey: listenerNodeKey(delivery.listener_id),
          toKey: targetNodeKey(target.target_id),
          tone: 'hot',
          stageSpan: 'li-wo',
          active: true,
        })
      }
    }

    return {
      entry: null,
      isReplay: false,
      isStaticInspection: true,
      focusedKeys,
      hitKeys: [...hitKeys],
      halfKeys: [...halfKeys],
      errKeys: [],
      activeEdges: [...activeEdges.values()],
      missGroupId: null,
      missUncertain: false,
      headline: target.display_name,
      outcomeLabel: formatSelectionOutcomeLabel({ kind: 'target', target }),
      outcomeTone: 'blue',
    }
  }

  // Default or selected event (replay or latest event)
  const selectedCursor = state.selection.kind === 'event' ? state.selection.cursor : null
  const selectedEvent = selectedCursor !== null
    ? state.history.find(h => h.cursor === selectedCursor) ?? null
    : state.history[state.history.length - 1] ?? null
  if (!selectedEvent) return empty

  const isReplay = state.selection.kind === 'event' && state.selection.replay
  if (selectedEvent.kind === 'coverage_gap') {
    return {
      entry: selectedEvent,
      isReplay,
      isStaticInspection: false,
      focusedKeys: [eventNodeKey(selectedEvent.cursor)],
      hitKeys: [],
      halfKeys: [],
      errKeys: [],
      activeEdges: [],
      missGroupId: null,
      missUncertain: true,
      headline: formatCoverageGapEntrySummary(selectedEvent.gap, state.lastReceivedAtMs ?? Date.now()),
      outcomeLabel: 'Missing events',
      outcomeTone: 'err',
    }
  }

  const evt = selectedEvent.event
  const group = evt ? topicGroupForFamily(evt.family) : TOPIC_GROUPS[0]!
  const evKey = eventNodeKey(selectedEvent.cursor)
  const focusedKeys = [evKey]
  const hitKeys: string[] = []
  const halfKeys: string[] = []
  const errKeys: string[] = []
  const activeEdges: WiringEdge[] = []

  const uncertain = selectedEvent.evaluation_status !== 'complete'

  const { routes, timedOut } = entryRoutes(state, selectedEvent)

  if (routes.length === 0) {
    return {
      entry: selectedEvent,
      isReplay,
      isStaticInspection: false,
      focusedKeys,
      hitKeys,
      halfKeys,
      errKeys,
      activeEdges,
      missGroupId: group.id,
      missUncertain: uncertain,
      headline: eventDisplaySummary(evt),
      outcomeLabel: uncertain ? evaluationLabel(selectedEvent) : 'No match',
      outcomeTone: uncertain ? 'blue' : 'mid',
    }
  }

  const matchedCards = new Set<string>()
  const partialCards = new Set<string>()
  const reachedTargets = new Set<string>()

  for (const { outcome, delivery, card, cardKey } of routes) {
    const isPartial = outcome.result === 'partial'
    const liKey = listenerNodeKey(outcome.listener_id)
    if (isPartial) halfKeys.push(liKey)
    else hitKeys.push(liKey)

    activeEdges.push({
      id: `act:ev-li:${selectedEvent.cursor}:${outcome.listener_id}`,
      fromKey: evKey,
      toKey: liKey,
      tone: isPartial ? 'mid' : 'blue',
      stageSpan: 'ev-li',
      active: true,
    })

    if (cardKey) {
      if (isPartial) partialCards.add(cardKey)
      else matchedCards.add(cardKey)
    }
    if (card) {
      const caKey = cardNodeKey(card.card_id)
      if (isPartial) halfKeys.push(caKey)
      else hitKeys.push(caKey)
      activeEdges.push({
        id: `act:li-ca:${outcome.listener_id}:${card.card_id}`,
        fromKey: liKey,
        toKey: caKey,
        tone: isPartial ? 'mid' : 'hot',
        stageSpan: 'li-ca',
        active: true,
      })
    }
    if (isPartial || !delivery) continue
    const woKey = targetNodeKey(delivery.recipient.target_id)
    if (delivery.status === 'parked') errKeys.push(woKey)
    else hitKeys.push(woKey)
    reachedTargets.add(delivery.recipient.display_name)
    if (cardKey && !card) continue
    activeEdges.push({
      id: `act:${card ? 'ca-wo' : 'li-wo'}:${card?.card_id ?? outcome.listener_id}:${delivery.recipient.target_id}:${delivery.delivery_id}`,
      fromKey: card ? cardNodeKey(card.card_id) : liKey,
      toKey: woKey,
      tone: delivery.status === 'parked' ? 'err' : 'hot',
      stageSpan: card ? 'ca-wo' : 'li-wo',
      active: true,
    })
  }

  let outcomeLabel: string
  let outcomeTone: ActivePathModel['outcomeTone'] = 'hot'
  if (partialCards.size > 0 && matchedCards.size > 0) {
    outcomeLabel = `${[...matchedCards].join(', ')} matched · ${[...partialCards].join(', ')} still waiting`
    outcomeTone = 'mid'
  } else if (partialCards.size > 0) {
    outcomeLabel = `${[...partialCards].join(', ')} partial gate`
    outcomeTone = 'mid'
  } else if (reachedTargets.size > 0) {
    const cardsLabel = matchedCards.size > 0 ? [...matchedCards].join(', ') : 'Direct'
    outcomeLabel = routeLabel(cardsLabel, [...reachedTargets].join(', '), timedOut)
    outcomeTone = 'hot'
  } else {
    outcomeLabel = `${[...matchedCards].join(', ') || 'Listener'} matched`
    outcomeTone = 'hot'
  }

  return {
    entry: selectedEvent,
    isReplay,
    isStaticInspection: false,
    focusedKeys,
    hitKeys,
    halfKeys,
    errKeys,
    activeEdges,
    missGroupId: null,
    missUncertain: false,
    headline: eventDisplaySummary(evt),
    timedOut,
    outcomeLabel: uncertain ? `${outcomeLabel} · ${evaluationLabel(selectedEvent)}` : outcomeLabel,
    outcomeTone: uncertain ? 'blue' : outcomeTone,
  }
}

export function formatEntryVerdict(
  entry: EventerHistoryEntry,
  state: EventerMonitorState,
): EntryVerdict {
  if (entry.kind === 'coverage_gap') {
    const text = entry.gap?.reason.replaceAll('_', ' ') ?? 'Coverage gap'
    return { text, routePart: text, statusPart: null, tone: 'err' }
  }
  const routing = entryRoutes(state, entry)
  if (entry.evaluation_status === 'complete') return routeVerdict(entry, state, routing)
  const label = evaluationLabel(entry)
  if (!routing.routes.length) {
    return { text: label, routePart: label, statusPart: null, tone: 'blue' }
  }
  const route = routeVerdict(entry, state, routing)
  return { ...route, text: `${route.text} · ${label}`, statusPart: `${route.statusPart ?? ''} · ${label}`.trim(), tone: 'blue' }
}

type EntryVerdict = { text: string; routePart: string; statusPart: string | null; tone: 'hot' | 'mid' | 'blue' | 'none' | 'err' }

function routeVerdict(
  entry: EventerHistoryEntry,
  state: EventerMonitorState,
  { routes, deliveries: entryDeliveries, timedOut }: ReturnType<typeof entryRoutes>,
): EntryVerdict {
  if (entry.outcome_summary === 'no_match' && !timedOut) {
    return { text: 'No match', routePart: 'No match', statusPart: null, tone: 'none' }
  }

  const matched = routes.filter(r => r.outcome.result === 'matched')
  const partial = routes.filter(r => r.outcome.result === 'partial')

  if (partial.length > 0 && matched.length > 0) {
    const hitCards = matched.map(o => o.cardKey ?? 'direct').join(', ')
    const heldCards = partial.map(o => o.cardKey ?? 'gate').join(', ')
    const routePart = `${hitCards} matched · ${heldCards}`
    return { text: `${routePart} held`, routePart, statusPart: 'held', tone: 'mid' }
  }
  if (partial.length > 0) {
    const routePart = partial.map(o => o.cardKey ?? 'gate').join(', ')
    return { text: `${routePart} partial`, routePart, statusPart: 'partial', tone: 'mid' }
  }

  const targets = [...new Set(entryDeliveries.map(d => d.recipient.display_name))]
  const cards = [...new Set(routes.map(r => r.cardKey).filter((k): k is string => !!k))]
  if (!cards.length) {
    for (const delivery of entryDeliveries) {
      const key = deliveryCardRef(state, delivery)
      if (key && !cards.includes(key)) cards.push(key)
    }
  }
  const prefix = cards.length > 0 ? cards.join(', ') : 'Direct'
  const dest = targets.length > 0 ? targets.join(', ') : 'matched'
  const routePart = routeLabel(prefix, dest, timedOut)

  if (entryDeliveries.some(d => d.status === 'parked')) {
    return { text: `${routePart} · parked`, routePart, statusPart: '· parked', tone: 'err' }
  }
  if (entryDeliveries.some(d => d.status === 'retrying')) {
    return { text: `${routePart} · retrying`, routePart, statusPart: '· retrying', tone: 'mid' }
  }
  if (entryDeliveries.some(d => d.status === 'pending')) {
    return { text: `${routePart} · pending`, routePart, statusPart: '· pending', tone: 'blue' }
  }
  if (entryDeliveries.length > 0 && entryDeliveries.every(d => d.execution.status === 'carried_out')) {
    return { text: `${routePart} · carried out`, routePart, statusPart: '· carried out', tone: 'hot' }
  }
  if (entryDeliveries.some(d => d.acceptance.accepted)) {
    return { text: `${routePart} · accepted`, routePart, statusPart: '· accepted', tone: 'hot' }
  }
  return { text: routePart, routePart, statusPart: null, tone: 'hot' }
}
