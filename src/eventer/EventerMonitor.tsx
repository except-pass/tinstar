import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  hasIncompleteCoverage,
  type EventerCardWait,
  type EventerDelivery,
  type EventerHistoryEntry,
  type EventerListener,
  type EventerRecipientTarget,
} from '../shared/eventer'
import { useEventerFeed, type EventerFeedHook } from './client'
import './eventerMonitor.css'
import {
  cardFreshness,
  cardNodeKey,
  deliveryCardRef,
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
  formatSourceName,
  formatTimeZoneLabel,
  isAlarmHealthSource,
  isCardOld,
  isListenerFinished,
  isSilentHealthSource,
  listenerNodeKey,
  LOG_PAGE_SIZE,
  entryDeliveriesFor,
  partitionGroupItems,
  resolveOutcome,
  MAX_EVENT_GROUP_ITEMS,
  MAX_GROUP_VISIBLE_ITEMS,
  resolveCardByKeyOrId,
  targetNodeKey,
  TOPIC_GROUPS,
  topicGroupForFamily,
  type EventerMonitorState,
  type StoredCard,
  type StoredListener,
  type WiringEdge,
} from './store'

interface EndpointBox {
  l: number
  r: number
  y: number
}

interface MeasuredEdge {
  edge: WiringEdge
  x: number
  y: number
  x2: number
  y2: number
  w: number
  d: string
}

interface MeasuredMiss {
  x: number
  y: number
  x2: number
  y2: number
  w: number
  d: string
}

function computeStageHiddenCounts(fieldEl: HTMLElement): { above: number; below: number } {
  if (fieldEl.clientHeight <= 0 || fieldEl.scrollHeight <= fieldEl.clientHeight + 2) {
    return { above: 0, below: 0 }
  }
  const fieldRect = fieldEl.getBoundingClientRect()
  if (fieldRect.height <= 0) return { above: 0, below: 0 }
  let above = 0
  let below = 0
  for (const item of fieldEl.querySelectorAll<HTMLElement>('.ev-item')) {
    const box = item.getBoundingClientRect()
    if (box.height <= 0) continue
    if (box.top < fieldRect.top - 3) above++
    else if (box.bottom > fieldRect.bottom + 3) below++
  }
  return { above, below }
}

function safeHttpUrl(value: string | null | undefined): string | null {
  if (!value) return null
  try {
    const parsed = new URL(value)
    if ((parsed.protocol === 'https:' || parsed.protocol === 'http:') && !parsed.username && !parsed.password) {
      return parsed.href
    }
  } catch {
    return null
  }
  return null
}

function shortCardNumber(cardKey: string): string {
  const match = /^[A-Z][A-Z0-9_]*-(\d+)$/.exec(cardKey)
  return match ? match[1]! : cardKey
}

function shortLabelText(text: string, maxLen = 18): string {
  return text.length > maxLen ? `${text.slice(0, maxLen - 1)}…` : text
}

function formatWorkerState(target: Extract<EventerRecipientTarget, { kind: 'worker' }>): string {
  if (target.link_status === 'finished' || target.liveness === 'finished') return 'Finished'
  if (target.link_status === 'stale') return 'Stale'
  if (target.liveness === 'waiting') return 'Waiting'
  if (target.liveness === 'running') return 'Running'
  if (target.liveness === 'absent') return 'Absent'
  return 'Unknown'
}

function describeCondition(listener: EventerListener): string {
  const cond = listener.condition
  switch (cond.type) {
    case 'next_occurrence':
      return `next_occurrence (${cond.event_type ?? cond.family ?? 'any event'})`
    case 'current_state':
      return `current_state (${cond.topic})`
    case 'all_of':
      return `all_of (${cond.parts.length} gates)`
    case 'any_of':
      return `any_of (${cond.parts.length} gates)`
    case 'date_time':
      return `date_time (${cond.mode} ${cond.at} ${cond.timezone})`
    case 'missing_expected_event':
      return `missing_expected_event (before ${cond.deadline_at})`
    case 'count':
      return `count (${cond.mode} ${cond.target_count})`
  }
}

function describeLifetime(listener: EventerListener, referenceNowMs: number): string {
  const lt = listener.lifetime
  switch (lt.kind) {
    case 'once':
      return 'once'
    case 'once_with_deadline':
      return `once with deadline (${formatMonitorTime(lt.deadline_at, referenceNowMs)})`
    case 'until_date':
      return `until ${formatMonitorTime(lt.expires_at, referenceNowMs)}`
    case 'until_cancelled':
      return 'until cancelled'
  }
}

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
      : false,
  )
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)')
    const onChange = () => setReduced(mq.matches)
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])
  return reduced
}

function statusBadgeInfo(state: EventerMonitorState): { text: string; cls: string } {
  if (state.status === 'unavailable') return { text: 'Feed unavailable', cls: 'is-err' }
  if (state.status === 'offline') return { text: 'Offline', cls: 'is-err' }
  if (state.status === 'stale') return { text: 'Stale', cls: 'is-warn' }
  if (state.status === 'connecting') return { text: 'Connecting…', cls: '' }
  if (state.coverage?.status === 'coverage_gap' || state.gaps.length > 0) {
    return { text: 'Live · coverage gap', cls: 'is-warn' }
  }
  if (state.coverage?.status === 'partial') {
    return { text: 'Live · partial coverage', cls: 'is-warn' }
  }
  if (state.coverage?.status === 'unknown') {
    const allSourcesOkOrSilent =
      state.sources.length > 0 &&
      state.sources.every(s => s.health === 'ok' || isSilentHealthSource(s))
    if (!allSourcesOkOrSilent) {
      return { text: 'Live · coverage unknown', cls: 'is-warn' }
    }
  }
  return { text: 'Live', cls: 'is-live' }
}

function DeliveryFacts({ delivery, referenceNowMs }: { delivery: EventerDelivery; referenceNowMs: number }) {
  const recipientDetail = (() => {
    const r = delivery.recipient
    switch (r.kind) {
      case 'mate':
        return `${r.display_name} (mate · home ${r.home})`
      case 'worker':
        return `${r.display_name} (worker · task ${r.task_id} · gen ${r.spawn_gen} · ${r.link_status} · ${r.liveness})`
      case 'bot':
        return `${r.display_name} (bot · ${r.bot_id} · route ${r.route})`
      case 'endpoint':
        return `${r.display_name} (endpoint · ${r.endpoint_id})`
    }
  })()

  const acceptanceText = delivery.acceptance.accepted
    ? `Accepted at ${formatMonitorTime(delivery.acceptance.accepted_at, referenceNowMs)}${delivery.acceptance.receipt_id ? ` · receipt ${delivery.acceptance.receipt_id}` : ''}${delivery.acceptance.via ? ` via ${delivery.acceptance.via}` : ''}`
    : `Not accepted (${delivery.status}${delivery.parked_reason ? `: ${delivery.parked_reason}` : ''})`

  const executionText = (() => {
    const ex = delivery.execution
    const label = ex.status.replaceAll('_', ' ')
    const bits = [label]
    if (ex.observed_at) bits.push(`observed ${formatMonitorTime(ex.observed_at, referenceNowMs)}`)
    if (ex.evidence_pointer) bits.push(ex.evidence_pointer)
    if (ex.summary) bits.push(ex.summary)
    return bits.join(' · ')
  })()

  return (
    <dl className="ev-facts" aria-label={`Delivery ${delivery.delivery_id} facts`}>
      <div>
        <dt>Card owner</dt>
        <dd>{delivery.owner ?? '—'}</dd>
      </div>
      <div>
        <dt>Waiting on</dt>
        <dd>
          {delivery.waiting_on
            ? `${delivery.waiting_on.label} (${delivery.waiting_on.kind}${delivery.waiting_on.id ? ` · ${delivery.waiting_on.id}` : ''})`
            : '—'}
        </dd>
      </div>
      <div>
        <dt>Actual recipient</dt>
        <dd>{recipientDetail}</dd>
      </div>
      <div>
        <dt>Accepted by receiver</dt>
        <dd>{acceptanceText}</dd>
      </div>
      <div>
        <dt>Carried out</dt>
        <dd>{executionText}</dd>
      </div>
      <div>
        <dt>Attempts ({delivery.attempts.length})</dt>
        <dd>
          {delivery.attempts.length === 0
            ? 'No attempt yet'
            : delivery.attempts
                .map(
                  a =>
                    `#${a.attempt} ${a.outcome}${a.http_status ? ` HTTP ${a.http_status}` : ''}${a.error ? ` (${a.error})` : ''}`,
                )
                .join(' → ')}
        </dd>
      </div>
    </dl>
  )
}

function CardDetailBlock({
  card,
  listeners,
  deliveries,
  referenceNowMs,
  onOpenCard,
}: {
  card: EventerCardWait
  listeners: readonly EventerListener[]
  deliveries: readonly EventerDelivery[]
  referenceNowMs: number
  onOpenCard?: (cardId: string) => void
}) {
  const sourceUrl = safeHttpUrl(card.url)
  const freshness = cardFreshness(card)
  const old = isCardOld(card)
  return (
    <div className="ev-case">
      <div className="ev-casehead">
        <b>{card.card_key} · {card.title}</b>
        <span>
          {card.wait_type} wait · {card.wiring_status}{old ? ' · old' : ''} · owner {card.owner ?? 'unassigned'} · waiting on{' '}
          {card.waiting_on.label}
        </span>
      </div>
      <div className="ev-condition">{card.wait_text}</div>
      <dl className="ev-facts">
        <div>
          <dt>Owner</dt>
          <dd>{card.owner ?? 'Unassigned'}</dd>
        </div>
        <div>
          <dt>Waiting on</dt>
          <dd>
            {card.waiting_on.label} ({card.waiting_on.kind}
            {card.waiting_on.id ? ` · ${card.waiting_on.id}` : ''})
          </dd>
        </div>
        <div>
          <dt>Wiring status</dt>
          <dd>
            {card.wiring_status === 'unwired'
              ? 'Not wired (no verified listener)'
              : `${card.wiring_status} (${listeners.length} listener${listeners.length === 1 ? '' : 's'})`}
          </dd>
        </div>
        <div>
          <dt>Wait generation &amp; check-in</dt>
          <dd>
            {card.wait_generation ?? 'none'} · next check-in {formatMonitorTime(card.next_check_in, referenceNowMs)}
          </dd>
        </div>
        <div>
          <dt>Board freshness</dt>
          <dd>{old ? `Old (${freshness})` : freshness}</dd>
        </div>
      </dl>
      {listeners.map(listener => (
        <div key={listener.listener_id} className="ev-explain">
          Listener <code>{listener.listener_id}</code> (rev {listener.revision}, {listener.status}):{' '}
          {describeCondition(listener)} · lifetime {describeLifetime(listener, referenceNowMs)} · caller {listener.caller.id} (
          {listener.caller.verification})
          {listener.partial_state &&
            ` · partial: satisfied [${listener.partial_state.satisfied_parts.join(', ') || 'none'}], pending [${listener.partial_state.pending_parts.join(', ') || 'none'}]`}
        </div>
      ))}
      {deliveries.map(delivery => (
        <DeliveryFacts key={delivery.delivery_id} delivery={delivery} referenceNowMs={referenceNowMs} />
      ))}
      <div className="ev-detail-actions">
        {onOpenCard && (
          <button type="button" className="ev-detail-btn" onClick={() => onOpenCard(card.card_id)}>
            Open card details in Overview
          </button>
        )}
        {sourceUrl && (
          <a href={sourceUrl} target="_blank" rel="noreferrer">
            Open source card ↗
          </a>
        )}
      </div>
    </div>
  )
}

export function EventerMonitor({
  onOpenCard,
  feed: injectedFeed,
}: {
  onOpenCard?: (cardId: string) => void
  feed?: EventerFeedHook
}) {
  const internalFeed = useEventerFeed(undefined, !injectedFeed)
  const { state, retryNow, setFollowing, select, showMoreLocal } = injectedFeed ?? internalFeed
  const prefersReducedMotion = usePrefersReducedMotion()

  const fieldRef = useRef<HTMLDivElement>(null)
  const fieldInnerRef = useRef<HTMLDivElement>(null)
  const logRef = useRef<HTMLDivElement>(null)
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({})
  const [expandedFinishedGroups, setExpandedFinishedGroups] = useState<Record<string, boolean>>({})
  const [gapDetailsOpen, setGapDetailsOpen] = useState(false)
  const [stageHidden, setStageHidden] = useState<{ above: number; below: number }>({ above: 0, below: 0 })

  const activePath = useMemo(() => deriveActivePath(state), [state])
  const backgroundEdges = useMemo(() => deriveBackgroundEdges(state), [state])
  const counts = useMemo(() => deriveSummaryCounts(state), [state])
  const badge = useMemo(() => statusBadgeInfo(state), [state])

  // SVG layout measurement & animation clock
  const [measured, setMeasured] = useState<{
    width: number
    height: number
    bg: MeasuredEdge[]
    active: MeasuredEdge[]
    miss: MeasuredMiss | null
  }>({ width: 0, height: 0, bg: [], active: [], miss: null })

  const canAnimate = !prefersReducedMotion && state.status === 'live' && !activePath.isStaticInspection
  const [animClock, setAnimClock] = useState(4)
  const animTriggerKey = `${activePath.entry?.cursor ?? 'none'}:${state.selection.kind}:${
    state.selection.kind === 'event'
      ? state.selection.cursor
      : state.selection.kind === 'listener'
        ? state.selection.listenerId
        : state.selection.kind === 'card'
          ? state.selection.cardId
          : state.selection.kind === 'target'
            ? state.selection.targetId
            : 'latest'
  }`

  useEffect(() => {
    if (!canAnimate) {
      setAnimClock(4)
      return
    }
    if (activePath.activeEdges.length === 0 && !activePath.missGroupId) {
      setAnimClock(4)
      return
    }
    let rafId = 0
    let startMs = 0
    setAnimClock(0)
    const tick = (now: number) => {
      if (!startMs) startMs = now
      const elapsed = (now - startMs) / 1000
      if (elapsed >= 3.4) {
        setAnimClock(4)
      } else {
        setAnimClock(elapsed)
        rafId = requestAnimationFrame(tick)
      }
    }
    rafId = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(rafId)
  }, [animTriggerKey, canAnimate, activePath.activeEdges.length, activePath.missGroupId])

  const effectiveClock = canAnimate ? animClock : 4
  const progressivePath = useMemo(
    () => deriveActivePathAtProgress(activePath, effectiveClock),
    [activePath, effectiveClock],
  )
  const referenceNowMs = state.lastReceivedAtMs ?? Date.now()
  const timeZoneLabel = useMemo(
    () => formatTimeZoneLabel(state.lastReliableAt ?? state.serverTime, referenceNowMs),
    [state.lastReliableAt, state.serverTime, referenceNowMs],
  )

  // Node visual state lookup — lights each downstream stage only when the line reaches it
  const nodeStates = useMemo(() => {
    const map = new Map<string, 'focus' | 'hit' | 'half' | 'err'>()
    for (const k of progressivePath.focusedKeys) map.set(k, 'focus')
    for (const k of progressivePath.hitKeys) map.set(k, 'hit')
    for (const k of progressivePath.halfKeys) map.set(k, 'half')
    for (const k of progressivePath.errKeys) map.set(k, 'err')
    return map
  }, [progressivePath])

  const activePathKeys = useMemo(() => {
    const keys = new Set<string>()
    for (const k of activePath.focusedKeys) keys.add(k)
    for (const k of activePath.hitKeys) keys.add(k)
    for (const k of activePath.halfKeys) keys.add(k)
    for (const k of activePath.errKeys) keys.add(k)
    return keys
  }, [activePath])

  // Group events, listeners, cards, and targets while keeping positions stable
  const eventsByGroup = useMemo(() => {
    const byGroup = new Map<string, EventerHistoryEntry[]>()
    for (const group of TOPIC_GROUPS) byGroup.set(group.id, [])
    for (const entry of state.history) {
      if (!entry.event) continue
      const g = topicGroupForFamily(entry.event.family)
      byGroup.get(g.id)?.push(entry)
    }
    return byGroup
  }, [state.history])

  const listenersByGroup = useMemo(() => {
    const byGroup = new Map<string, StoredListener[]>()
    for (const group of TOPIC_GROUPS) byGroup.set(group.id, [])
    for (const item of state.listeners) {
      const g = topicGroupForFamily(item.listener.family)
      byGroup.get(g.id)?.push(item)
    }
    return byGroup
  }, [state.listeners])

  const cardGroups = useMemo(() => {
    const order: string[] = []
    const byProject = new Map<string, StoredCard[]>()
    for (const item of state.cards) {
      const proj = item.card.project
      if (!byProject.has(proj)) {
        order.push(proj)
        byProject.set(proj, [])
      }
      byProject.get(proj)!.push(item)
    }
    return order.map(project => ({ project, items: byProject.get(project)! }))
  }, [state.cards])

  const targetGroups = useMemo(() => {
    const mates: EventerRecipientTarget[] = []
    const workers: EventerRecipientTarget[] = []
    const bots: EventerRecipientTarget[] = []
    const endpoints: EventerRecipientTarget[] = []
    for (const t of state.targets) {
      if (t.kind === 'mate') mates.push(t)
      else if (t.kind === 'worker') workers.push(t)
      else if (t.kind === 'bot') bots.push(t)
      else endpoints.push(t)
    }
    return { mates, workers, bots, endpoints }
  }, [state.targets])

  const mateOwnedCounts = useMemo(() => {
    const countsByMate = new Map<string, number>()
    for (const { card } of state.cards) {
      if (card.owner) countsByMate.set(card.owner, (countsByMate.get(card.owner) ?? 0) + 1)
    }
    return countsByMate
  }, [state.cards])

  const [layoutVersion, setLayoutVersion] = useState(0)
  useEffect(() => {
    const fieldEl = fieldRef.current
    if (!fieldEl || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => setLayoutVersion(v => v + 1))
    observer.observe(fieldEl)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    let active = true
    void document.fonts?.ready.then(() => {
      if (active) setLayoutVersion(v => v + 1)
    })
    return () => {
      active = false
    }
  }, [])

  useLayoutEffect(() => {
    const fieldEl = fieldRef.current
    const fieldInnerEl = fieldInnerRef.current
    if (!fieldEl || !fieldInnerEl) return

    // Compute one shared --ev-fit value [0..1] when stages have a definite viewport height.
    // Clear min-height: 100% during measurement so scrollHeight reflects natural content height.
    const availH = fieldEl.clientHeight
    if (getComputedStyle(fieldEl).overflowY === 'visible') {
      fieldInnerEl.style.removeProperty('--ev-fit')
    } else if (availH > 0) {
      fieldInnerEl.style.minHeight = '0'
      try {
        fieldInnerEl.style.setProperty('--ev-fit', '1')
        if (fieldInnerEl.scrollHeight > availH) {
          let fit = 0
          fieldInnerEl.style.setProperty('--ev-fit', '0')
          if (fieldInnerEl.scrollHeight < availH) {
            let upper = 1
            for (let i = 0; i < 6; i++) {
              const candidate = (fit + upper) / 2
              fieldInnerEl.style.setProperty('--ev-fit', String(candidate))
              if (fieldInnerEl.scrollHeight <= availH) fit = candidate
              else upper = candidate
            }
          }
          fieldInnerEl.style.setProperty('--ev-fit', String(fit))
        }
      } finally {
        fieldInnerEl.style.minHeight = ''
      }
    }

    const nextHidden = computeStageHiddenCounts(fieldEl)
    setStageHidden(prev => (prev.above === nextHidden.above && prev.below === nextHidden.below ? prev : nextHidden))

    const rect = fieldInnerEl.getBoundingClientRect()
    if (!rect.width) return

    const endpoints = new Map<string, EndpointBox>()
    for (const el of fieldInnerEl.querySelectorAll<HTMLElement>('[data-node-key]')) {
      const key = el.dataset.nodeKey
      if (!key) continue
      const box = el.getBoundingClientRect()
      endpoints.set(key, {
        l: box.left - rect.left,
        r: box.right - rect.left,
        y: box.top - rect.top + box.height / 2,
      })
    }

    const measureEdges = (edges: readonly WiringEdge[]): MeasuredEdge[] => {
      const list: MeasuredEdge[] = []
      for (const edge of edges) {
        const from = endpoints.get(edge.fromKey)
        const to = endpoints.get(edge.toKey)
        if (!from || !to) continue
        const x = from.r
        const y = from.y
        const x2 = to.l
        const y2 = to.y
        const w = x2 - x
        const d = `M${x} ${y} C${x + w * 0.53} ${y} ${x2 - w * 0.53} ${y2} ${x2} ${y2}`
        list.push({ edge, x, y, x2, y2, w, d })
      }
      return list
    }

    let miss: MeasuredMiss | null = null
    if (activePath.missGroupId && activePath.focusedKeys[0]) {
      const from = endpoints.get(activePath.focusedKeys[0])
      const groupEl = fieldInnerEl.querySelector<HTMLElement>(`[data-group-key="li:${activePath.missGroupId}"]`)
      if (from && groupEl) {
        const gBox = groupEl.getBoundingClientRect()
        const x = from.r
        const y = from.y
        const x2 = gBox.left - rect.left
        const y2 = gBox.top - rect.top + 9
        const w = x2 - x
        miss = {
          x,
          y,
          x2,
          y2,
          w,
          d: `M${x} ${y} C${x + w * 0.53} ${y} ${x2 - w * 0.53} ${y2} ${x2} ${y2}`,
        }
      }
    }

    setMeasured({
      width: rect.width,
      height: rect.height,
      bg: measureEdges(backgroundEdges),
      active: measureEdges(activePath.activeEdges),
      miss,
    })
  }, [backgroundEdges, activePath, layoutVersion, state.hasSnapshot, state.listeners, state.cards, state.targets, state.history, expandedGroups, expandedFinishedGroups])

  // Auto-follow scroll management
  const visibleLogEntries = useMemo(
    () => state.history.slice(counts.visibleLogStart),
    [state.history, counts.visibleLogStart],
  )

  useLayoutEffect(() => {
    const logEl = logRef.current
    if (!logEl || !state.followingLatest) return
    logEl.scrollTop = logEl.scrollHeight
  }, [state.followingLatest, visibleLogEntries.length, state.deliveries])

  useEffect(() => {
    const logEl = logRef.current
    if (!logEl || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      if (!state.followingLatest) return
      logEl.scrollTop = logEl.scrollHeight
    })
    observer.observe(logEl)
    return () => observer.disconnect()
  }, [state.followingLatest])

  const handleLogScroll = () => {
    const logEl = logRef.current
    if (!logEl) return
    const dist = logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight
    if (state.followingLatest && dist > 12) {
      setFollowing(false)
    }
  }

  const handleFieldScroll = () => {
    const fieldEl = fieldRef.current
    if (!fieldEl) return
    const next = computeStageHiddenCounts(fieldEl)
    setStageHidden(prev => (prev.above === next.above && prev.below === next.below ? prev : next))
  }

  const handleStageHiddenClick = () => {
    const fieldEl = fieldRef.current
    if (!fieldEl) return
    const nextTop =
      stageHidden.below > 0
        ? Math.min(Math.max(0, fieldEl.scrollHeight - fieldEl.clientHeight), fieldEl.scrollTop + fieldEl.clientHeight * 0.8)
        : 0
    if (typeof fieldEl.scrollTo === 'function') {
      fieldEl.scrollTo({ top: nextTop, behavior: prefersReducedMotion ? 'auto' : 'smooth' })
    } else {
      fieldEl.scrollTop = nextTop
    }
  }

  const stageHiddenTotal = stageHidden.above + stageHidden.below
  const stageHiddenLabel =
    stageHidden.above > 0 && stageHidden.below > 0
      ? `${stageHiddenTotal} hidden (↑${stageHidden.above} · ↓${stageHidden.below})`
      : stageHidden.below > 0
        ? `${stageHidden.below} hidden below`
        : `${stageHidden.above} hidden above`

  const toggleGroupExpand = (key: string) => {
    setExpandedGroups(prev => ({ ...prev, [key]: !prev[key] }))
  }

  const toggleFinishedGroupExpand = (key: string) => {
    setExpandedFinishedGroups(prev => ({ ...prev, [key]: !prev[key] }))
  }

  function renderGroupWithFinished<T>(
    items: readonly T[],
    options: {
      expandKey: string
      finishedKey: string
      isFinished: (item: T) => boolean
      isPinned: (item: T) => boolean
      renderRow: (item: T) => React.ReactNode
    },
  ) {
    const isExpanded = !!expandedGroups[options.expandKey]
    const isFinishedExpanded = !!expandedFinishedGroups[options.finishedKey]
    const {
      visibleActive,
      hiddenActiveCount,
      visibleFinished,
      collapsibleFinishedCount,
      totalFinishedCount,
    } = partitionGroupItems(items, {
      isFinished: options.isFinished,
      isPinned: options.isPinned,
      activeExpanded: isExpanded,
      finishedExpanded: isFinishedExpanded,
    })
    const showFinishedButton = totalFinishedCount > 0 && (isFinishedExpanded || collapsibleFinishedCount > 0)
    return (
      <>
        {visibleActive.map(options.renderRow)}
        {hiddenActiveCount > 0 && (
          <button
            type="button"
            className="ev-more"
            onClick={() => toggleGroupExpand(options.expandKey)}
          >
            {isExpanded ? 'Show fewer' : `+${hiddenActiveCount} more`}
          </button>
        )}
        {visibleFinished.map(options.renderRow)}
        {showFinishedButton && (
          <button
            type="button"
            className="ev-finished-toggle"
            aria-expanded={isFinishedExpanded}
            onClick={() => toggleFinishedGroupExpand(options.finishedKey)}
          >
            {isFinishedExpanded ? 'Hide finished' : `${collapsibleFinishedCount} finished`}
          </button>
        )}
      </>
    )
  }

  const latestBurstPulse = state.pulses[state.pulses.length - 1]

  // Counts for headers
  const armedCount = state.listeners.filter(l => l.listener.status === 'armed').length
  const eventWaitCount = state.cards.filter(c => c.card.wait_type === 'Event').length
  const actorWaitCount = state.cards.filter(c => c.card.wait_type === 'Actor').length
  const workWaitCount = state.cards.filter(c => c.card.wait_type === 'Work').length
  const alarmSources = state.sources.filter(isAlarmHealthSource)
  const nonReportingSources = state.sources.filter(isSilentHealthSource)
  const okWithoutAccountingSources = state.sources.filter(s => s.health === 'ok' && hasIncompleteCoverage(s))
  const nonReportingNames = nonReportingSources.map(formatSourceName).join(', ')
  const nonReportingLabel = `${nonReportingSources.length} ${
    nonReportingSources.length === 1 ? 'source does' : 'sources do'
  } not report health`
  const uncountedText = okWithoutAccountingSources.length > 0
    ? `Missing events cannot be counted yet for: ${okWithoutAccountingSources.map(formatSourceName).join(', ')}`
    : ''
  const quietHealthLabel = nonReportingSources.length > 0 ? nonReportingLabel : 'Missing events cannot be counted yet'
  const quietHealthTitle = [nonReportingNames, uncountedText].filter(Boolean).join('. ')
  const quietHealthAriaLabel = [
    nonReportingSources.length > 0 ? `${nonReportingLabel}: ${nonReportingNames}` : '',
    uncountedText,
  ].filter(Boolean).join('. ')

  const showDetailPanel = state.selection.kind !== 'none'
  const selectedCursor = state.selection.kind === 'event' ? state.selection.cursor : null
  const selectedCardId = state.selection.kind === 'card'
    ? resolveCardByKeyOrId(state.cards, state.selection.cardId)?.card_id ?? null
    : null

  const statusLiveSummary = useMemo(() => {
    if (state.status === 'unavailable') return 'Event feed not available'
    if (state.status === 'offline') return `Feed offline. Last reliable ${formatMonitorTime(state.lastReliableAt, referenceNowMs)}`
    if (state.status === 'stale') return `Feed stale. Last reliable ${formatMonitorTime(state.lastReliableAt, referenceNowMs)}`
    if (state.selection.kind === 'event' && state.selection.replay) return 'Replaying historical event locally'
    if (!state.hasSnapshot) return badge.text
    return `${badge.text}. ${counts.totalRetained} events retained, ${counts.unmatchedRetained} unmatched.`
  }, [state.status, state.hasSnapshot, state.lastReliableAt, state.selection, badge.text, counts.totalRetained, counts.unmatchedRetained, referenceNowMs])

  function renderTargets(group: keyof typeof targetGroups, renderTarget: (target: EventerRecipientTarget) => React.ReactNode) {
    const items = targetGroups[group]
    const key = `wo:${group}`
    const expanded = expandedGroups[key]
    const hidden = items.length - MAX_GROUP_VISIBLE_ITEMS
    return (
      <>
        {(expanded ? items : items.slice(0, MAX_GROUP_VISIBLE_ITEMS)).map(renderTarget)}
        {hidden > 0 && (
          <button type="button" className="ev-more" onClick={() => toggleGroupExpand(key)}>
            {expanded ? 'Show fewer' : `+${hidden} more`}
          </button>
        )}
      </>
    )
  }

  return (
    <section className="ev-viewport" aria-label="Eventer monitor">
      <div className="eventer-monitor">
      <div className="ev-sr-only" aria-live="polite" aria-atomic="true">
        {statusLiveSummary}
      </div>
      <div className="ev-wm">
        <header className="ev-top">
          <div className="ev-brand">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <rect width="18" height="18" x="3" y="3" rx="2" />
              <path d="M11 9h4a2 2 0 0 0 2-2V3" />
              <circle cx="9" cy="9" r="2" />
              <path d="M7 21v-4a2 2 0 0 1 2-2h4" />
              <circle cx="15" cy="15" r="2" />
            </svg>
            Eventer <span>Waiting For · {state.hasSnapshot ? state.cards.length : '—'}</span>
          </div>
          <div className="ev-controls">
            <span className={`ev-status-pill ${badge.cls}`}>{badge.text}</span>
            {state.hasSnapshot && (nonReportingSources.length > 0 || okWithoutAccountingSources.length > 0) && (
              <span
                className="ev-stamp"
                title={quietHealthTitle}
                aria-label={quietHealthAriaLabel}
              >
                {quietHealthLabel}
              </span>
            )}
            <span className="ev-stamp">
              {state.lastReliableAt
                ? `Last reliable ${formatMonitorTime(state.lastReliableAt, referenceNowMs)} ${timeZoneLabel}`
                : 'No reliable feed sync'}
            </span>
            {state.selection.kind !== 'none' && (
              <button
                type="button"
                className="ev-btn-primary"
                onClick={() => select({ kind: 'none' })}
              >
                {state.selection.kind === 'event' && state.selection.replay ? 'Exit replay' : 'Clear selection'}
              </button>
            )}
            {(state.status === 'stale' || state.status === 'offline' || state.status === 'unavailable') && (
              <button type="button" onClick={retryNow}>
                Reconnect
              </button>
            )}
          </div>
        </header>

        {(state.status === 'stale' || state.status === 'offline') && (
          <div className={`ev-banner ${state.status === 'offline' ? 'is-err' : 'is-warn'}`} role="status">
            <span>
              <strong>{state.status === 'offline' ? 'Feed offline' : 'Feed stale'}</strong> ·{' '}
              {state.statusDetail ?? 'Connection interrupted; reconnecting automatically.'} Last reliable time:{' '}
              {formatMonitorTime(state.lastReliableAt, referenceNowMs)}. Animations paused.
            </span>
          </div>
        )}

        {(state.gaps.length > 0 || state.retentionNotice) && (
          <div className="ev-banner is-warn" role="status">
            <div className="ev-banner-row">
              <span>
                {state.retentionNotice && (
                  <>
                    <strong>Retention boundary: </strong>
                    {state.retentionNotice}{' '}
                  </>
                )}
                {state.gaps.length > 0 && (
                  <>
                    <strong>Missing events: </strong>
                    {formatCoverageGapsSummary(state.gaps, referenceNowMs)}
                  </>
                )}
              </span>
              {state.gaps.length > 0 && (
                <button
                  type="button"
                  aria-expanded={gapDetailsOpen}
                  onClick={() => setGapDetailsOpen(open => !open)}
                >
                  {gapDetailsOpen ? 'Hide details' : 'Technical details'}
                </button>
              )}
            </div>
            {gapDetailsOpen && state.gaps.length > 0 && (
              <div className="ev-banner-details">
                {state.gaps.map(gap => (
                  <div key={gap.gap_id} className="ev-gap-detail">
                    <code>{gap.reason}</code>
                    {gap.source_id && <> · <code>{gap.source_id}</code></>}
                    {gap.missing_count !== null && <> · missing {gap.missing_count}</>}
                    {(gap.from_cursor || gap.to_cursor) && <> · {gap.from_cursor ?? '?'}..{gap.to_cursor ?? '?'}</>}
                    <> · {formatMonitorTime(gap.detected_at, referenceNowMs)}</>
                    <> — {gap.detail}</>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {state.hasSnapshot && alarmSources.length > 0 && (
          <div className="ev-banner is-warn" role="status">
            <span>
              <strong>Board or source coverage {alarmSources.some(s => s.health === 'unavailable') ? 'unavailable' : 'degraded'}:</strong>{' '}
              {alarmSources.map((s, index) => (
                <span key={s.source_id} title={s.reason ?? undefined}>
                  {index > 0 ? ' · ' : ''}
                  {formatAlarmSourceSummary(s, referenceNowMs)}
                </span>
              ))}
            </span>
          </div>
        )}

        {state.parseWarnings.length > 0 && (
          <div className="ev-banner is-info" role="status">
            <span>
              Retained last good state ({state.parseWarnings.length} malformed update
              {state.parseWarnings.length === 1 ? '' : 's'} ignored):{' '}
              {state.parseWarnings[state.parseWarnings.length - 1]}
            </span>
          </div>
        )}

        <div className="ev-ticker">
          <div className="ev-live">
            {activePath.isReplay && activePath.entry && (
              <span className="ev-replay-badge">
                Replay · {formatMonitorTime(entryDisplayTime(activePath.entry), referenceNowMs)}
              </span>
            )}
            {(() => {
              const headlineText = state.status === 'unavailable' && !state.hasSnapshot
                ? 'Event feed not available'
                : activePath.headline
              return activePath.entry ? (
                <button
                  type="button"
                  className="ev-headline-btn"
                  onClick={() => select({ kind: 'event', cursor: activePath.entry!.cursor, replay: true })}
                >
                  <span className="ev-headline-text" title={headlineText}>{headlineText}</span>
                </button>
              ) : (
                <span className="ev-headline-text" title={headlineText}>
                  {headlineText}
                </span>
              )
            })()}
            {!activePath.isReplay && latestBurstPulse && latestBurstPulse.coalescedCount > 1 && (
              <span className="ev-stamp">({latestBurstPulse.coalescedCount} events in burst)</span>
            )}
          </div>
          <div
            className={`ev-out tone-${
              progressivePath.stageStatusText === activePath.outcomeLabel ? activePath.outcomeTone : 'blue'
            }`}
          >
            {state.status === 'unavailable' && !state.hasSnapshot ? 'Unavailable' : progressivePath.stageStatusText}
          </div>
        </div>

        <div className="ev-stage">
          <div
            ref={fieldRef}
            className="ev-field"
            role={stageHiddenTotal > 0 ? 'region' : undefined}
            tabIndex={stageHiddenTotal > 0 ? 0 : undefined}
            aria-label={stageHiddenTotal > 0 ? 'Pipeline stages' : undefined}
            onScroll={handleFieldScroll}
          >
            <div ref={fieldInnerRef} className="ev-field-inner">
              <svg
                className="ev-wiring"
                aria-hidden="true"
                viewBox={measured.width > 0 ? `0 0 ${measured.width} ${measured.height}` : undefined}
              >
            {measured.bg.map(({ edge, d }) => (
              <path
                key={edge.id}
                d={d}
                fill="none"
                stroke="var(--cold)"
                strokeWidth={1.15}
                opacity={0.43}
                strokeDasharray={edge.tone === 'job' ? '3 4' : undefined}
              />
            ))}
            {measured.active.map(({ edge, x, y, y2, w, d }) => {
              const spanStart = edge.stageSpan === 'ev-li' ? 0 : edge.stageSpan === 'li-ca' ? 1 : edge.stageSpan === 'li-wo' ? 1 : 2
              const spanEnd = spanStart + 1.02
              const dt = (effectiveClock - spanStart) / (spanEnd - spanStart)
              const a = Math.max(0, Math.min(1, dt))
              const b = 1 - a
              const colVar = `var(--${edge.tone})`
              const cx = x + w * (3 * b * b * a * 0.53 + 3 * b * a * a * 0.47 + a * a * a)
              const cy = y + (y2 - y) * a * a * (3 - 2 * a)
              return (
                <g key={edge.id} opacity={dt < 0 ? 0 : 1}>
                  <path
                    d={d}
                    fill="none"
                    pathLength={1}
                    strokeLinecap="round"
                    strokeDasharray="1 1"
                    strokeDashoffset={1 - a}
                    stroke="var(--paper)"
                    strokeWidth={6}
                  />
                  <path
                    d={d}
                    fill="none"
                    pathLength={1}
                    strokeLinecap="round"
                    strokeDasharray="1 1"
                    strokeDashoffset={1 - a}
                    stroke={colVar}
                    strokeWidth={2.7}
                  />
                  {a < 1 && (
                    <circle
                      cx={cx}
                      cy={cy}
                      r={measured.width < 540 ? 3 : 4.4}
                      fill={colVar}
                      stroke="var(--face)"
                      strokeWidth={1}
                    />
                  )}
                </g>
              )
            })}
            {measured.miss && (() => {
              const { x, y, x2, y2, w, d } = measured.miss
              const dt = effectiveClock / 1.1
              const a = Math.max(0, Math.min(1, dt))
              const b = 1 - a
              const colVar = activePath.missUncertain ? 'var(--blue)' : 'var(--mid)'
              const fadeOpacity = dt > 1 ? Math.max(0.25, 1 - (dt - 1) * 0.8) : 1
              const z = Math.max(0, Math.min(1, (dt - 1) * 1.25))
              return (
                <g opacity={fadeOpacity}>
                  <path
                    d={d}
                    fill="none"
                    pathLength={1}
                    strokeLinecap="round"
                    strokeDasharray="1 1"
                    strokeDashoffset={1 - a}
                    stroke="var(--paper)"
                    strokeWidth={6}
                  />
                  <path
                    d={d}
                    fill="none"
                    pathLength={1}
                    strokeLinecap="round"
                    strokeDasharray="1 1"
                    strokeDashoffset={1 - a}
                    stroke={colVar}
                    strokeWidth={2.7}
                  />
                  {a < 1 && (
                    <circle
                      cx={x + w * (3 * b * b * a * 0.53 + 3 * b * a * a * 0.47 + a * a * a)}
                      cy={y + (y2 - y) * a * a * (3 - 2 * a)}
                      r={measured.width < 540 ? 3 : 4.4}
                      fill={colVar}
                      stroke="var(--face)"
                      strokeWidth={1}
                    />
                  )}
                  {dt > 1 &&
                    Array.from({ length: 9 }, (_, k) => {
                      const angle = 1.6 + k * 0.38
                      const len = Math.min(23, Math.abs(w) * 0.93) * Math.sqrt(z) * (k % 2 ? 0.7 : 1)
                      return (
                        <circle
                          key={k}
                          r={k % 2 ? 1.7 : 2.3}
                          cx={x2 + len * Math.cos(angle)}
                          cy={y2 + len * Math.sin(angle)}
                          fill={colVar}
                          opacity={canAnimate ? 1 - z : 0.55}
                        />
                      )
                    })}
                </g>
              )
            })()}
          </svg>

          {!state.hasSnapshot ? (
            <div className="ev-empty-frame" role="status">
              <strong>{state.status === 'unavailable' ? 'Event feed not available' : 'Connecting to event feed…'}</strong>
              <span>
                {state.status === 'unavailable'
                  ? 'No feed service is answering yet. Reading only; nothing is simulated or sent.'
                  : 'Waiting for the initial read-only snapshot from the Eventer service.'}
              </span>
            </div>
          ) : (
            <>
              <div className="ev-lane ev-ev">
                <div className="ev-head">
                  Events
                  <small>
                    {state.sources.length || '—'} source{state.sources.length === 1 ? '' : 's'} · {counts.totalRetained} logged
                  </small>
                </div>
                {TOPIC_GROUPS.map(group => {
                  const entries = eventsByGroup.get(group.id) ?? []
                  const expandKey = `ev:${group.id}`
                  const isExpanded = !!expandedGroups[expandKey]
                  const hiddenCount = Math.max(0, entries.length - MAX_EVENT_GROUP_ITEMS)
                  let visibleEntries = isExpanded ? entries : entries.slice(-MAX_EVENT_GROUP_ITEMS)
                  if (!isExpanded && activePath.entry && activePath.entry.event && topicGroupForFamily(activePath.entry.event.family).id === group.id) {
                    if (!visibleEntries.some(e => e.cursor === activePath.entry!.cursor)) {
                      visibleEntries = [activePath.entry, ...visibleEntries.slice(1)]
                    }
                  }
                  return (
                    <div key={group.id} className="ev-group" data-group-key={`ev:${group.id}`}>
                      <div className="ev-groupname">
                        <span className="ev-long">{group.label}</span>
                        <span className="ev-short">{group.shortLabel}</span>
                      </div>
                      {visibleEntries.map(entry => {
                        const key = eventNodeKey(entry.cursor)
                        const nodeState = nodeStates.get(key)
                        const evt = entry.event!
                        const verdict = formatEntryVerdict(entry, state)
                        return (
                          <button
                            key={entry.cursor}
                            type="button"
                            className="ev-item"
                            data-node-key={key}
                            data-state={nodeState}
                            title={`${evt.summary} · ${verdict.text}`}
                            aria-label={`Replay event ${evt.summary}`}
                            onClick={() => select({ kind: 'event', cursor: entry.cursor, replay: true })}
                          >
                            <span>
                              <span className="ev-ev-title">{evt.summary}</span>
                              <small>
                                <span className="ev-ev-route">{verdict.routePart}</span>
                                {verdict.statusPart && <span className="ev-ev-status"> {verdict.statusPart}</span>}
                              </small>
                            </span>
                          </button>
                        )
                      })}
                      {hiddenCount > 0 && (
                        <button
                          type="button"
                          className="ev-more"
                          onClick={() => toggleGroupExpand(expandKey)}
                        >
                          {isExpanded ? 'Show fewer' : `+${hiddenCount} more`}
                        </button>
                      )}
                    </div>
                  )
                })}
              </div>

              <div className="ev-lane ev-li">
                <div className="ev-head">
                  Listeners
                  <small>
                    {armedCount} armed · {state.listeners.length} total
                  </small>
                </div>
                {TOPIC_GROUPS.map(group => {
                  const items = listenersByGroup.get(group.id) ?? []
                  return (
                    <div key={group.id} className="ev-group" data-group-key={`li:${group.id}`}>
                      <div className="ev-groupname">
                        <span className="ev-long">{group.label}</span>
                        <span className="ev-short">{group.shortLabel}</span>
                      </div>
                      {renderGroupWithFinished(items, {
                        expandKey: `li:${group.id}`,
                        finishedKey: `li:finished:${group.id}`,
                        isFinished: item => isListenerFinished(item.listener.status),
                        isPinned: item => {
                          const key = listenerNodeKey(item.listener.listener_id)
                          return (
                            nodeStates.has(key) ||
                            activePathKeys.has(key) ||
                            (state.selection.kind === 'listener' && state.selection.listenerId === item.listener.listener_id)
                          )
                        },
                        renderRow: ({ listener }) => {
                          const key = listenerNodeKey(listener.listener_id)
                          const finished = isListenerFinished(listener.status)
                          const nodeState = nodeStates.get(key) ?? (listener.partial_state !== null && listener.status === 'armed' ? 'half' : undefined)
                          const progress = listener.partial_state
                          const parts = progress && progress.satisfied_parts.length + progress.pending_parts.length
                          const partialText = !progress ? null
                            : progress.target_count !== undefined || progress.count !== undefined || !parts
                              ? `${progress.count ?? '?'}/${progress.target_count ?? '?'}`
                              : `${progress.satisfied_parts.length}/${parts}`
                          return (
                            <button
                              key={listener.listener_id}
                              type="button"
                              className={`ev-item${finished ? ' is-ended' : ''}`}
                              data-node-key={key}
                              data-state={nodeState}
                              title={`${listener.label} · ${listener.status} · ${describeCondition(listener)}`}
                              aria-label={`Inspect listener ${listener.label} (${listener.status})`}
                              onClick={() => select({ kind: 'listener', listenerId: listener.listener_id })}
                            >
                              <span className="ev-row-label">
                                <span className="ev-long">{listener.label}</span>
                                <span className="ev-short">{shortLabelText(listener.label, 14)}</span>
                              </span>
                              {listener.status === 'failed_to_arm' && <span className="ev-tag ev-tag-err">failed</span>}
                              {partialText && <span className="ev-tag ev-tag-warn">{partialText}</span>}
                              {!listener.card_binding && <span className="ev-tag ev-tag-blue">direct</span>}
                            </button>
                          )
                        },
                      })}
                    </div>
                  )
                })}
              </div>

              <div className="ev-lane ev-ca">
                <div className="ev-head">
                  Cards
                  <small>
                    {eventWaitCount} event · {actorWaitCount} actor
                    {workWaitCount > 0 ? ` · ${workWaitCount} work` : ''}
                  </small>
                </div>
                {cardGroups.map(group => (
                  <div key={group.project} className="ev-group" data-group-key={`ca:${group.project}`}>
                    <div className="ev-groupname">
                      <span className="ev-long">{group.project}</span>
                      <span className="ev-short">{shortLabelText(group.project, 12)}</span>
                    </div>
                    {renderGroupWithFinished(group.items, {
                      expandKey: `ca:${group.project}`,
                      finishedKey: `ca:finished:${group.project}`,
                      isFinished: item => item.ended,
                      isPinned: item => {
                        const key = cardNodeKey(item.card.card_id)
                        return nodeStates.has(key) || activePathKeys.has(key) || selectedCardId === item.card.card_id
                      },
                      renderRow: ({ card, ended }) => {
                        const key = cardNodeKey(card.card_id)
                        const nodeState = nodeStates.get(key)
                        const old = isCardOld(card)
                        return (
                          <button
                            key={card.card_id}
                            type="button"
                            className={`ev-item${ended ? ' is-ended' : ''}`}
                            data-node-key={key}
                            data-state={nodeState}
                            title={`${card.card_key} · ${card.title} (${card.wiring_status}${old ? ', old' : ''})`}
                            aria-label={`${card.card_key} ${card.title} (${card.wiring_status}${old ? ', old' : ''})`}
                            onClick={() => select({ kind: 'card', cardId: card.card_id })}
                          >
                            <span className="ev-id">{shortCardNumber(card.card_key)}</span>
                            <span className="ev-row-label">
                              <span className="ev-long">{card.title}</span>
                              <span className="ev-short">{shortLabelText(card.title, 12)}</span>
                            </span>
                            {old && <span className="ev-tag ev-tag-warn">Old</span>}
                            {card.wiring_status === 'unwired' && <span className="ev-tag ev-tag-warn">Not wired</span>}
                            {card.wiring_status === 'manual' && <span className="ev-tag">Manual</span>}
                            {card.wiring_status === 'exception' && <span className="ev-tag ev-tag-warn">Exception</span>}
                            {card.wiring_status === 'unknown' && <span className="ev-tag">Wiring ?</span>}
                          </button>
                        )
                      },
                    })}
                  </div>
                ))}
              </div>

              <div className="ev-lane ev-wo">
                <div className="ev-head">
                  Workers
                  <small>
                    {targetGroups.mates.length} mates · {targetGroups.workers.length} links
                    {targetGroups.endpoints.length > 0 ? ` · ${targetGroups.endpoints.length} endpoints` : ''}
                  </small>
                </div>

                <div className="ev-group" data-group-key="wo:mates">
                  <div className="ev-groupname">
                    <span className="ev-long">First Mates</span>
                    <span className="ev-short">Mates</span>
                  </div>
                  {renderTargets('mates', target => {
                    if (target.kind !== 'mate') return null
                    const key = targetNodeKey(target.target_id)
                    const ownedCount = mateOwnedCounts.get(target.mate) ?? 0
                    return (
                      <button
                        key={target.target_id}
                        type="button"
                        className="ev-item"
                        data-node-key={key}
                        data-state={nodeStates.get(key)}
                        aria-label={`Inspect Mate ${target.mate}`}
                        onClick={() => select({ kind: 'target', targetId: target.target_id })}
                      >
                        <span>{target.mate}</span>
                        <span className="ev-num">{ownedCount}</span>
                      </button>
                    )
                  })}
                </div>

                <div className="ev-group" data-group-key="wo:workers">
                  <div className="ev-groupname">
                    <span className="ev-long">Linked workers</span>
                    <span className="ev-short">Workers</span>
                  </div>
                  {renderTargets('workers', target => {
                    if (target.kind !== 'worker') return null
                    const key = targetNodeKey(target.target_id)
                    const linkedCardKey = findLinkedCardKeyForWorker(state, target.target_id)
                    const workerPrefix = linkedCardKey ? shortCardNumber(linkedCardKey) : target.task_id
                    return (
                      <button
                        key={target.target_id}
                        type="button"
                        className={`ev-item ev-job${target.link_status === 'finished' || target.link_status === 'stale' ? ' is-ended' : ''}`}
                        data-node-key={key}
                        data-state={nodeStates.get(key)}
                        aria-label={`Inspect worker ${target.display_name}`}
                        onClick={() => select({ kind: 'target', targetId: target.target_id })}
                      >
                        <span>{target.display_name}</span>
                        <small>{workerPrefix} · {formatWorkerState(target)}</small>
                      </button>
                    )
                  })}
                </div>

                <div className="ev-group" data-group-key="wo:bots">
                  <div className="ev-groupname">
                    <span className="ev-long">Bots</span>
                    <span className="ev-short">Bots</span>
                  </div>
                  {targetGroups.bots.length === 0 ? (
                    <div className="ev-explain">No bot recipient in this snapshot.</div>
                  ) : (
                    renderTargets('bots', target => {
                      if (target.kind !== 'bot') return null
                      const key = targetNodeKey(target.target_id)
                      return (
                        <button
                          key={target.target_id}
                          type="button"
                          className="ev-item ev-job"
                          data-node-key={key}
                          data-state={nodeStates.get(key)}
                          aria-label={`Inspect bot ${target.display_name}`}
                          onClick={() => select({ kind: 'target', targetId: target.target_id })}
                        >
                          <span>{target.display_name}</span>
                          <small>{target.route}</small>
                        </button>
                      )
                    })
                  )}
                </div>

                {targetGroups.endpoints.length > 0 && (
                  <div className="ev-group" data-group-key="wo:endpoints">
                    <div className="ev-groupname">
                      <span className="ev-long">External destinations</span>
                      <span className="ev-short">Endpoints</span>
                    </div>
                    {renderTargets('endpoints', target => {
                      if (target.kind !== 'endpoint') return null
                      const key = targetNodeKey(target.target_id)
                      return (
                        <button
                          key={target.target_id}
                          type="button"
                          className="ev-item ev-job"
                          data-node-key={key}
                          data-state={nodeStates.get(key)}
                          aria-label={`Inspect endpoint ${target.display_name}`}
                          onClick={() => select({ kind: 'target', targetId: target.target_id })}
                        >
                          <span>{target.display_name}</span>
                          <small>{target.endpoint_id}</small>
                        </button>
                      )
                    })}
                  </div>
                )}
              </div>
            </>
          )}
            </div>
          </div>
          {stageHiddenTotal > 0 && (
            <button
              type="button"
              className="ev-stage-hidden"
              aria-label={`${stageHiddenLabel}. Scroll stages to view hidden rows.`}
              onClick={handleStageHiddenClick}
            >
              {stageHiddenLabel}
            </button>
          )}
        </div>

        <div className="ev-stream">
          <div className="ev-logbar">
            <div className="ev-logtitle">
              Event log
              <span className="ev-totals">
                {state.hasSnapshot
                  ? `${counts.totalRetained} events · ${counts.unmatchedRetained} unmatched${
                      counts.notEvaluatedRetained > 0 ? ` · ${counts.notEvaluatedRetained} not evaluated` : ''
                    }`
                  : '—'}
              </span>
            </div>
            <button
              type="button"
              className="ev-follow"
              aria-pressed={state.followingLatest}
              onClick={() => setFollowing(!state.followingLatest)}
            >
              {state.followingLatest
                ? 'Following latest'
                : counts.newSincePause > 0
                  ? `Latest ↓ · ${counts.newSincePause} new`
                  : 'Jump to latest ↓'}
            </button>
          </div>
          <div
            ref={logRef}
            className="ev-log"
            role="region"
            aria-label="Event log, oldest first"
            onScroll={handleLogScroll}
          >
            {(counts.hiddenOlderRetained > 0 || counts.isRetentionBounded) && (
              <div className="ev-log-boundary">
                <span>
                  {counts.isRetentionBounded
                    ? 'Older entries were removed'
                    : `Showing latest ${visibleLogEntries.length} of ${state.history.length} retained rows`}
                </span>
                <div>
                  {counts.hiddenOlderRetained > 0 && (
                    <button type="button" onClick={showMoreLocal}>
                      Show {Math.min(LOG_PAGE_SIZE, counts.hiddenOlderRetained)} older retained
                    </button>
                  )}
                </div>
              </div>
            )}
            {visibleLogEntries.map(entry => {
              const verdict = formatEntryVerdict(entry, state)
              const familyText = entry.event ? topicGroupForFamily(entry.event.family).logLabel : 'Missing events'
              const whatText = entry.event?.summary ?? formatCoverageGapEntrySummary(entry.gap, referenceNowMs)
              return (
                <button
                  key={entry.cursor}
                  type="button"
                  className="ev-entry"
                  title={`${whatText} · ${verdict.text}`}
                  aria-pressed={selectedCursor === entry.cursor}
                  onClick={() => select({ kind: 'event', cursor: entry.cursor, replay: true })}
                >
                  <span className="ev-when">{formatMonitorTime(entryDisplayTime(entry), referenceNowMs)}</span>
                  <span className="ev-family">{familyText}</span>
                  <span className="ev-what">{whatText}</span>
                  <span className={`ev-verdict ${verdict.tone}`}>{verdict.text}</span>
                </button>
              )
            })}
          </div>
        </div>

        {showDetailPanel && (
          <section className="ev-detail" tabIndex={0} aria-label="Selected item details">
            {state.selection.kind === 'event' && activePath.entry && (() => {
              const entry = activePath.entry
              const entryDeliveries = entryDeliveriesFor(state, entry)
              const routes = entry.outcomes.map(outcome => resolveOutcome(state, entry, outcome))
              const matchedCards = new Map<string, EventerCardWait>()
              for (const { card } of routes) if (card) matchedCards.set(card.card_id, card)
              const deliveries = entryDeliveries.map(delivery => {
                const route = routes.find(item => item.delivery === delivery)
                const cardKey = route?.cardKey ?? deliveryCardRef(state, delivery)
                const card = route ? route.card : resolveCardByKeyOrId(state.cards, delivery.card_id ?? cardKey)
                if (card) matchedCards.set(card.card_id, card)
                return { delivery, card, cardKey }
              })
              return (
                <>
                  <div className="ev-detail-head">
                    <div>
                      <span className="ev-replay-badge">Replay · {formatMonitorTime(entryDisplayTime(entry), referenceNowMs)}</span>{' '}
                      <strong>{entry.event?.summary ?? formatCoverageGapEntrySummary(entry.gap, referenceNowMs)}</strong>
                    </div>
                    <button type="button" className="ev-detail-btn" onClick={() => select({ kind: 'none' })}>
                      Close details
                    </button>
                  </div>
                  {entry.kind === 'coverage_gap' && entry.gap && (
                    <dl className="ev-facts">
                      <div>
                        <dt>Summary</dt>
                        <dd>{formatCoverageGapEntrySummary(entry.gap, referenceNowMs)}</dd>
                      </div>
                      <div>
                        <dt>Reason &amp; source</dt>
                        <dd>
                          {entry.gap.reason}
                          {entry.gap.source_id ? ` · ${entry.gap.source_id}` : ''}
                        </dd>
                      </div>
                      <div>
                        <dt>Missing count</dt>
                        <dd>
                          {entry.gap.missing_count ?? 'unknown'}
                          {entry.gap.expected_count !== null
                            ? ` (expected ${entry.gap.expected_count}, accounted ${entry.gap.accounted_count ?? '?'})`
                            : ''}
                        </dd>
                      </div>
                      <div>
                        <dt>Technical detail</dt>
                        <dd>
                          {entry.gap.detail}
                          {(entry.gap.from_cursor || entry.gap.to_cursor)
                            ? ` · cursors ${entry.gap.from_cursor ?? '?'}..${entry.gap.to_cursor ?? '?'}`
                            : ''}
                        </dd>
                      </div>
                    </dl>
                  )}
                  {entry.event && (
                    <dl className="ev-facts">
                      <div>
                        <dt>Event ID &amp; type</dt>
                        <dd>
                          {entry.event.event_id} · {entry.event.kind === 'fact' ? entry.event.event_type : entry.event.topic}
                        </dd>
                      </div>
                      <div>
                        <dt>Source &amp; environment</dt>
                        <dd>
                          {entry.event.source_id} ({entry.event.environment})
                        </dd>
                      </div>
                      <div>
                        <dt>Evaluation</dt>
                        <dd>
                          {entry.evaluation_status} · {entry.outcome_summary}
                        </dd>
                      </div>
                      <div>
                        <dt>Timing</dt>
                        <dd>
                          observed {formatMonitorTime(entry.event.observed_at, referenceNowMs)}
                          {entry.kind === 'fact' && entry.event.kind === 'fact' && entry.event.occurred_at
                            ? ` · occurred ${formatMonitorTime(entry.event.occurred_at, referenceNowMs)} (${entry.event.timing_honesty})`
                            : ''}
                        </dd>
                      </div>
                    </dl>
                  )}
                  {entry.outcomes.length === 0 && !deliveries.length && (
                    <p className="ev-explain">
                      {entry.evaluation_status !== 'complete'
                        ? `Evaluation status is ${entry.evaluation_status}; absence of a match is not confirmed.`
                        : 'Evaluated completely with no matching listener. The signal faded at the listener stage.'}
                    </p>
                  )}
                  {[...matchedCards.values()].map(card => {
                    const cardListeners = routes
                      .filter(route => route.card?.card_id === card.card_id)
                      .map(route => route.listener)
                      .filter((l): l is EventerListener => !!l)
                    const cardDeliveries = deliveries.filter(item => item.card === card).map(item => item.delivery)
                    return (
                      <CardDetailBlock
                        key={card.card_id}
                        card={card}
                        listeners={cardListeners}
                        deliveries={cardDeliveries}
                        referenceNowMs={referenceNowMs}
                        onOpenCard={onOpenCard}
                      />
                    )
                  })}
                  {routes.map(({ outcome, listener, card, cardKey }) => {
                    if (card && listener) return null
                    return (
                      <div key={`${outcome.listener_id}@${outcome.listener_revision}`} className="ev-case">
                        <div className="ev-casehead">
                          <b>{cardKey ?? 'Listener'} · {outcome.result}</b>
                          <span>Listener <code>{outcome.listener_id}</code> (rev {outcome.listener_revision})</span>
                        </div>
                        {listener && <div className="ev-condition">{listener.label} · {describeCondition(listener)}</div>}
                        {outcome.reason && <div className="ev-explain">{outcome.reason}</div>}
                        {outcome.satisfied_parts.length > 0 && <div className="ev-explain">Satisfied · {outcome.satisfied_parts.join(', ')}</div>}
                        {outcome.pending_parts.length > 0 && <div className="ev-explain">Pending · {outcome.pending_parts.join(', ')}</div>}
                      </div>
                    )
                  })}
                  {deliveries.filter(item => !item.card).map(({ delivery, cardKey }) => (
                    <div key={delivery.delivery_id} className="ev-case">
                      <div className="ev-casehead">
                        <b>{cardKey ?? 'Direct delivery'} · {delivery.recipient.display_name}</b>
                        <span>Listener {delivery.listener_id} (rev {delivery.listener_revision})</span>
                      </div>
                      <DeliveryFacts delivery={delivery} referenceNowMs={referenceNowMs} />
                    </div>
                  ))}
                </>
              )
            })()}

            {state.selection.kind === 'card' && (() => {
              const card = resolveCardByKeyOrId(state.cards, state.selection.cardId)
              if (!card) return null
              const cardListeners = card.listener_ids
                .map(id => state.listeners.find(l => l.listener.listener_id === id)?.listener)
                .filter((l): l is EventerListener => !!l)
              const cardDeliveries = Object.values(state.deliveries).filter(
                d => d.card_id === card.card_id || d.card_key === card.card_key,
              )
              return (
                <>
                  <div className="ev-detail-head">
                    <strong>Card inspection</strong>
                    <button type="button" className="ev-detail-btn" onClick={() => select({ kind: 'none' })}>
                      Close details
                    </button>
                  </div>
                  <CardDetailBlock
                    card={card}
                    listeners={cardListeners}
                    deliveries={cardDeliveries}
                    referenceNowMs={referenceNowMs}
                    onOpenCard={onOpenCard}
                  />
                </>
              )
            })()}

            {state.selection.kind === 'listener' && (() => {
              const listenerId = state.selection.kind === 'listener' ? state.selection.listenerId : ''
              const listener = state.listeners.find(l => l.listener.listener_id === listenerId)?.listener
              if (!listener) return null
              const boundCard = listener.card_binding
                ? resolveCardByKeyOrId(state.cards, listener.card_binding.card_id) ??
                  resolveCardByKeyOrId(state.cards, listener.card_binding.card_key)
                : null
              const listenerDeliveries = Object.values(state.deliveries).filter(
                d => d.listener_id === listener.listener_id,
              )
              return (
                <>
                  <div className="ev-detail-head">
                    <strong>Listener {listener.listener_id} · rev {listener.revision}</strong>
                    <button type="button" className="ev-detail-btn" onClick={() => select({ kind: 'none' })}>
                      Close details
                    </button>
                  </div>
                  <dl className="ev-facts">
                    <div>
                      <dt>Label &amp; family</dt>
                      <dd>{listener.label} ({listener.family})</dd>
                    </div>
                    <div>
                      <dt>Status</dt>
                      <dd>{listener.status}{listener.status_reason ? ` · ${listener.status_reason}` : ''}</dd>
                    </div>
                    <div>
                      <dt>Condition</dt>
                      <dd>{describeCondition(listener)}</dd>
                    </div>
                    <div>
                      <dt>Lifetime</dt>
                      <dd>{describeLifetime(listener, referenceNowMs)}</dd>
                    </div>
                    <div>
                      <dt>Caller &amp; verification</dt>
                      <dd>{listener.caller.id} ({listener.caller.kind} · {listener.caller.verification})</dd>
                    </div>
                    <div>
                      <dt>Action</dt>
                      <dd>{listener.action.kind} → {listener.action.target_id}</dd>
                    </div>
                  </dl>
                  {listener.partial_state && (
                    <p className="ev-explain">
                      Partial gate progress: satisfied [{listener.partial_state.satisfied_parts.join(', ') || 'none'}],
                      pending [{listener.partial_state.pending_parts.join(', ') || 'none'}]
                      {listener.partial_state.window_expires_at
                        ? ` · window expires ${formatMonitorTime(listener.partial_state.window_expires_at, referenceNowMs)}`
                        : ''}
                    </p>
                  )}
                  {boundCard && (
                    <CardDetailBlock
                      card={boundCard}
                      listeners={[listener]}
                      deliveries={listenerDeliveries}
                      referenceNowMs={referenceNowMs}
                      onOpenCard={onOpenCard}
                    />
                  )}
                  {!boundCard && listenerDeliveries.map(d => <DeliveryFacts key={d.delivery_id} delivery={d} referenceNowMs={referenceNowMs} />)}
                </>
              )
            })()}

            {state.selection.kind === 'target' && (() => {
              const targetId = state.selection.kind === 'target' ? state.selection.targetId : ''
              const target = state.targets.find(t => t.target_id === targetId)
              if (!target) return null
              const targetDeliveries = Object.values(state.deliveries).filter(
                d => d.recipient.target_id === target.target_id,
              )
              return (
                <>
                  <div className="ev-detail-head">
                    <strong>Recipient: {target.display_name}</strong>
                    <button type="button" className="ev-detail-btn" onClick={() => select({ kind: 'none' })}>
                      Close details
                    </button>
                  </div>
                  <dl className="ev-facts">
                    <div>
                      <dt>Target ID &amp; kind</dt>
                      <dd>{target.target_id} ({target.kind})</dd>
                    </div>
                    {target.kind === 'worker' && (
                      <>
                        <div>
                          <dt>Home &amp; task</dt>
                          <dd>{target.home} · {target.task_id}</dd>
                        </div>
                        <div>
                          <dt>Spawn generation</dt>
                          <dd>{target.spawn_gen}</dd>
                        </div>
                        <div>
                          <dt>Liveness &amp; link</dt>
                          <dd>{target.link_status} · {target.liveness}</dd>
                        </div>
                      </>
                    )}
                    {target.kind === 'mate' && (
                      <div>
                        <dt>Home</dt>
                        <dd>{target.home}</dd>
                      </div>
                    )}
                    {target.kind === 'bot' && (
                      <div>
                        <dt>Bot route</dt>
                        <dd>{target.bot_id} · {target.route}</dd>
                      </div>
                    )}
                    {target.kind === 'endpoint' && (
                      <div>
                        <dt>Endpoint URL</dt>
                        <dd>{target.url}</dd>
                      </div>
                    )}
                  </dl>
                  {targetDeliveries.length === 0 ? (
                    <p className="ev-explain">No deliveries recorded for this recipient in the current window.</p>
                  ) : (
                    targetDeliveries.map(d => <DeliveryFacts key={d.delivery_id} delivery={d} referenceNowMs={referenceNowMs} />)
                  )}
                </>
              )
            })()}
          </section>
        )}
      </div>
      </div>
    </section>
  )
}
