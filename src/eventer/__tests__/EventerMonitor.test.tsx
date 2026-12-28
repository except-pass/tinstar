import { readFileSync } from 'node:fs'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fixtureBundle from '../../shared/eventer.fixture.json'
import {
  eventerReplayFixtureBundleSchema,
  reconcileJournalAccounting,
  type EventerCardWait,
  type EventerDelta,
  type EventerSnapshot,
} from '../../shared/eventer'
import { apiFetch } from '../../apiClient'
import { EventerMonitor } from '../EventerMonitor'
import { EventerFeedController, parseSseBuffer, useEventerFeed } from '../client'
import {
  applyDelta,
  applyHistoryResume,
  formatMonitorTime,
  applySnapshot,
  createInitialMonitorState,
  type EventerMonitorState,
  LOG_PAGE_SIZE,
  MAX_GROUP_VISIBLE_ITEMS,
  MAX_RETAINED_EVENTS,
  STALE_FEED_TIMEOUT_MS,
} from '../store'

function StaticEventerMonitor({ snapshot }: { snapshot: EventerSnapshot }) {
  return <MonitorFromState state={applySnapshot(createInitialMonitorState(), snapshot, Date.now()).state} />
}

function MonitorFromState({ state }: { state: EventerMonitorState }) {
  const feed = useEventerFeed(state, false)
  return <EventerMonitor feed={feed} />
}

vi.mock('../../apiClient', () => ({
  apiFetch: vi.fn(),
  apiUrl: (path: string) => path,
}))

const bundle = eventerReplayFixtureBundleSchema.parse(fixtureBundle)

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify({ ok: status >= 200 && status < 300, data }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function sseResponse(chunks: string[], keepOpen = false): Response {
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk))
      }
      if (!keepOpen) controller.close()
    },
  })
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  })
}

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i++) {
    await act(async () => {
      await Promise.resolve()
    })
  }
}

describe('EventerMonitor UI and feed lifecycle', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(Date.parse('2026-10-15T14:05:00Z'))
    vi.mocked(apiFetch).mockReset()
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('reconnects immediately while waiting after an unavailable snapshot', async () => {
    vi.mocked(apiFetch)
      .mockResolvedValueOnce(jsonResponse(null, 404))
      .mockResolvedValueOnce(jsonResponse(bundle.snapshot))
      .mockResolvedValueOnce(sseResponse([], true))
    render(<EventerMonitor />)
    await flushMicrotasks()
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }))
    await flushMicrotasks()
    expect(screen.getByText('6 events · 2 unmatched')).toBeInTheDocument()
    expect(apiFetch).toHaveBeenCalledTimes(3)
  })

  it('ignores a stopped run rejecting after an immediate restart', async () => {
    let rejectOld!: (error: Error) => void
    vi.mocked(apiFetch)
      .mockReturnValueOnce(new Promise<Response>((_, reject) => { rejectOld = reject }))
      .mockResolvedValueOnce(jsonResponse(bundle.snapshot))
      .mockResolvedValueOnce(sseResponse([], true))
    const feed = new EventerFeedController()
    feed.start()
    feed.stop()
    feed.start()
    await flushMicrotasks()
    rejectOld(new Error('old request aborted'))
    await vi.advanceTimersByTimeAsync(5000)
    expect(feed.getState().status).toBe('live')
    expect(apiFetch).toHaveBeenCalledTimes(3)
    feed.stop()
  })

  it.each([
    { chunks: [] },
    { chunks: [': keepalive\n\n'] },
  ])('backs off progressively when streams close at once after $chunks', async ({ chunks }) => {
    vi.mocked(apiFetch)
      .mockResolvedValueOnce(jsonResponse(bundle.snapshot))
      .mockResolvedValueOnce(sseResponse(chunks))
      .mockResolvedValueOnce(sseResponse(chunks))
    const feed = new EventerFeedController()
    feed.start()
    await vi.advanceTimersByTimeAsync(1999)
    expect(feed.getState().status).toBe('offline')
    expect(apiFetch).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(4000)
    expect(apiFetch).toHaveBeenCalledTimes(3)
    feed.stop()
    await vi.advanceTimersByTimeAsync(30000)
    expect(apiFetch).toHaveBeenCalledTimes(3)
  })

  it.each([
    ['heartbeat', ': keepalive\n\n'],
    ['delta', `event: delta\ndata: ${JSON.stringify(bundle.deltas[0])}\n\n`],
  ])('resets backoff after a sustained stream with only an initial %s', async (_, frame) => {
    let close!: () => void
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(frame))
        close = () => controller.close()
      },
    })
    vi.mocked(apiFetch)
      .mockResolvedValueOnce(jsonResponse(bundle.snapshot))
      .mockResolvedValueOnce(sseResponse([]))
      .mockResolvedValueOnce(new Response(stream))
      .mockResolvedValueOnce(sseResponse([], true))
    const feed = new EventerFeedController()
    feed.start()
    await vi.advanceTimersByTimeAsync(2000)
    expect(feed.getState().status).toBe('live')
    await vi.advanceTimersByTimeAsync(2000)
    close()
    await vi.advanceTimersByTimeAsync(1999)
    expect(apiFetch).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(1)
    expect(apiFetch).toHaveBeenCalledTimes(4)
    feed.stop()
  })

  it('keeps a stopped stream from resetting backoff on restart', async () => {
    vi.mocked(apiFetch)
      .mockResolvedValueOnce(jsonResponse(bundle.snapshot))
      .mockResolvedValueOnce(sseResponse([]))
      .mockResolvedValueOnce(sseResponse([': keepalive\n\n'], true))
      .mockResolvedValueOnce(sseResponse([]))
      .mockResolvedValueOnce(sseResponse([], true))
    const feed = new EventerFeedController()
    feed.start()
    await vi.advanceTimersByTimeAsync(4000)
    feed.stop()
    feed.start()
    await vi.advanceTimersByTimeAsync(3999)
    expect(apiFetch).toHaveBeenCalledTimes(4)
    await vi.advanceTimersByTimeAsync(1)
    expect(apiFetch).toHaveBeenCalledTimes(5)
    feed.stop()
  })

  it('applies the full delta even when a resume frame includes its event row', async () => {
    const delta = { ...bundle.deltas[0]!, changes: [...bundle.deltas[0]!.changes, {
      kind: 'card_removed', card_id: bundle.snapshot.cards[0]!.card_id,
    }] }
    vi.mocked(apiFetch)
      .mockResolvedValueOnce(jsonResponse(bundle.snapshot))
      .mockResolvedValueOnce(sseResponse([
        `event: resume\ndata: ${JSON.stringify(bundle.resume_examples[0])}\n\n`,
        `event: delta\ndata: ${JSON.stringify(delta)}\n\n`,
      ], true))
    const feed = new EventerFeedController()
    feed.start()
    await flushMicrotasks()
    expect(feed.getState().cursor).toBe('ev:seq:7')
    expect(feed.getState().cards).toHaveLength(bundle.snapshot.cards.length - 1)
    expect(apiFetch).toHaveBeenCalledTimes(2)
    feed.stop()
  })

  it('consumes single-line keepalives and bounds an unterminated frame', () => {
    const result = parseSseBuffer(': ping\n'.repeat(5000) + 'event: delta\n')
    expect(result.rest).toBe('event: delta\n')
    expect(result.frames[0]?.isCommentOnly).toBe(true)
    expect(() => parseSseBuffer('data: ' + 'a'.repeat(5 * 1024 * 1024))).toThrow()
  })

  it('distinguishes missing progress from an observed zero', () => {
    const listeners = [ { target_count: 4 }, {}, { target_count: 4, count: 0 } ].map((counts, i) => ({
      ...bundle.snapshot.listeners[i]!,
      status: 'armed' as const,
      partial_state: { satisfied_parts: [], pending_parts: [], ...counts },
    }))
    render(<StaticEventerMonitor snapshot={{ ...bundle.snapshot, listeners }} />)
    for (const label of ['?/4', '?/?', '0/4']) expect(screen.getByText(label)).toBeInTheDocument()
  })

  it('expands each recipient group independently', () => {
    const targets = bundle.snapshot.targets.filter((target, i, all) => all.findIndex(t => t.kind === target.kind) === i)
      .flatMap(target => Array.from({ length: MAX_GROUP_VISIBLE_ITEMS + 1 }, (_, i) => ({
        ...target, target_id: `${target.target_id}-${i}`,
      })))
    const { container } = render(<StaticEventerMonitor snapshot={{ ...bundle.snapshot, targets, deliveries: [] }} />)
    for (const name of ['mates', 'workers', 'bots', 'endpoints']) {
      const group = container.querySelector(`[data-group-key="wo:${name}"]`) as HTMLElement
      expect(group.querySelectorAll('.ev-item')).toHaveLength(MAX_GROUP_VISIBLE_ITEMS)
      fireEvent.click(within(group).getByText('+1 more'))
      expect(group.querySelectorAll('.ev-item')).toHaveLength(MAX_GROUP_VISIBLE_ITEMS + 1)
    }
  })

  it('draws every measured wire when inspecting a mate with ten cards', () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 100, 40))
    const cards = Array.from({ length: 10 }, (_, i) => ({
      ...bundle.snapshot.cards[0]!, card_id: `card-${i}`, card_key: `DEMO-${i}`, owner: 'mate-alpha', listener_ids: [],
    }))
    const { container } = render(<StaticEventerMonitor snapshot={{ ...bundle.snapshot, cards, listeners: [] }} />)
    fireEvent.click(screen.getByRole('button', { name: 'Inspect Mate mate-alpha' }))
    expect(container.querySelectorAll('.ev-wiring > g')).toHaveLength(10)
  })

  it('shows historical listeners on replay when only the delivery identifies the card', () => {
    const hit = bundle.snapshot.recent_history[1]!
    const entry = { ...hit, outcomes: hit.outcomes.map(o => ({ ...o, card_key: null, delivery_id: null })) }
    const { container } = render(<StaticEventerMonitor snapshot={{ ...bundle.snapshot, recent_history: [entry] }} />)
    fireEvent.click(container.querySelector('.ev-entry')!)
    expect(within(container.querySelector<HTMLElement>('.ev-detail')!).getByText('sub-demo-101')).toBeInTheDocument()
  })

  it.each(['no_match', 'reset', 'not_evaluated', 'unknown'] as const)(
    'shows the explicit %s result and reason without presenting a live card as matched',
    result => {
      const miss = bundle.snapshot.recent_history[0]!
      const registration = bundle.snapshot.recent_history[1]!.outcomes[0]!
      const incomplete = result === 'not_evaluated' || result === 'unknown'
      const reason = `Recorded reason for ${result}`
      const snapshot: EventerSnapshot = {
        ...bundle.snapshot,
        recent_history: [{
          ...miss,
          evaluation_status: incomplete ? 'not_evaluated' : 'complete',
          outcome_summary: incomplete ? 'not_evaluated' : 'no_match',
          outcomes: [{ ...registration, result, reason, delivery_id: null, satisfied_parts: [] }],
        }],
      }
      const { container } = render(<StaticEventerMonitor snapshot={snapshot} />)
      fireEvent.click(container.querySelector('.ev-entry')!)
      const detail = within(screen.getByRole('region', { name: 'Selected item details' }))
      expect(detail.getByText(`DEMO-101 · ${result}`)).toBeInTheDocument()
      expect(detail.getByText(reason)).toBeInTheDocument()
      expect(detail.queryByText('Wiring status')).not.toBeInTheDocument()
    },
  )

  it('keeps a reset separate from a match on the same card', () => {
    const hit = bundle.snapshot.recent_history[1]!
    const listener = { ...bundle.snapshot.listeners[0]!, listener_id: 'second-listener' }
    const snapshot: EventerSnapshot = {
      ...bundle.snapshot,
      listeners: [...bundle.snapshot.listeners, listener],
      recent_history: [{
        ...hit,
        outcomes: [...hit.outcomes, {
          ...hit.outcomes[0]!, listener_id: listener.listener_id, result: 'reset',
          delivery_id: null, reason: 'Count window expired', satisfied_parts: [],
        }],
      }],
    }
    const { container } = render(<StaticEventerMonitor snapshot={snapshot} />)
    fireEvent.click(container.querySelector('.ev-entry')!)
    const detail = within(screen.getByRole('region', { name: 'Selected item details' }))
    expect(detail.getByText('wired (1 listener)')).toBeInTheDocument()
    expect(detail.getByText('DEMO-101 · reset')).toBeInTheDocument()
    expect(detail.getByText('Count window expired')).toBeInTheDocument()
  })

  it('replays delivery facts after a resolved card and its listener leave the snapshot', () => {
    const snapshot = { ...bundle.snapshot, cards: [], listeners: [] }
    const { container } = render(<StaticEventerMonitor snapshot={snapshot} />)
    const log = within(container.querySelector<HTMLElement>('.ev-log')!)
    fireEvent.click(log.getByRole('button', { name: /PR #412 merged into main/i }))
    const detail = within(screen.getByRole('region', { name: 'Selected item details' }))
    expect(detail.getByText('sub-demo-101')).toBeInTheDocument()
    expect(detail.getByText('DEMO-101 · matched')).toBeInTheDocument()
    expect(detail.queryByText(/Direct delivery/)).not.toBeInTheDocument()
    const facts = within(detail.getByLabelText('Delivery del-demo-101 facts'))
    for (const label of [/^mate-alpha$/, /GitHub PR merge/, /^demo-task-401 \(mate-alpha\)/, /Accepted at/, /carried out/]) {
      expect(facts.getByText(label)).toBeInTheDocument()
    }
  })

  it('shows matched and partial outcomes awaiting delivery without live cards', () => {
    const hit = bundle.snapshot.recent_history[3]!
    const snapshot = { ...bundle.snapshot, cards: [], deliveries: [], recent_history: [hit] }
    const { container } = render(<StaticEventerMonitor snapshot={snapshot} />)
    fireEvent.click(container.querySelector('.ev-entry')!)
    const detail = within(screen.getByRole('region', { name: 'Selected item details' }))
    expect(detail.getByText('DEMO-103 · matched')).toBeInTheDocument()
    expect(detail.getByText('DEMO-104 · partial')).toBeInTheDocument()
    expect(detail.getByText('sub-demo-104')).toBeInTheDocument()
    expect(detail.getByText(/Pending · staging-approved/)).toBeInTheDocument()
  })

  it('shows "Event feed not available" and an empty frame on 404 without inventing data', async () => {
    vi.mocked(apiFetch).mockResolvedValue(new Response(JSON.stringify({ ok: false }), { status: 404 }))
    render(<EventerMonitor />)
    await flushMicrotasks()

    expect(screen.getAllByText('Event feed not available').length).toBeGreaterThanOrEqual(1)
    expect(screen.queryByText('DEMO-101')).not.toBeInTheDocument()
    for (const [, init] of vi.mocked(apiFetch).mock.calls) {
      expect(init?.method ?? 'GET').toBe('GET')
    }
  })

  it('renders all 4 stages, distinguishes owner/waiting_on/recipient/accepted/carried_out, and preserves GET-only replay', async () => {
    const onOpenCard = vi.fn()
    vi.mocked(apiFetch)
      .mockResolvedValueOnce(jsonResponse(bundle.snapshot))
      .mockResolvedValueOnce(sseResponse([': keepalive\n\n'], true))

    const { container } = render(<EventerMonitor onOpenCard={onOpenCard} />)
    await flushMicrotasks()

    // Four stage headers in order
    const headings = [...container.querySelectorAll('.ev-head')].map(el => el.childNodes[0]?.textContent?.trim())
    expect(headings).toEqual(['Events', 'Listeners', 'Cards', 'Workers'])

    // Unwired/manual card appears marked Manual with no listener invented
    expect(screen.getByText('Manual')).toBeInTheDocument()

    // Event card bold line shows short summary (not technical event_type) and linked worker shows card number + single state
    const eventTitleEl = container.querySelector('.ev-ev .ev-ev-title')
    expect(eventTitleEl?.textContent).toBe('PR #412 head updated on acme-iot/field-controller')
    expect(screen.getByText('101 · Waiting')).toBeInTheDocument()

    // Event log counts: 6 events, 2 unmatched
    expect(screen.getByText('6 events · 2 unmatched')).toBeInTheDocument()
    const logRegion = container.querySelector('.ev-log') as HTMLElement

    // Replay a miss (PR #412 head updated)
    const missRow = within(logRegion).getByRole('button', { name: /PR #412 head updated/i })
    fireEvent.click(missRow)
    expect(screen.getAllByText(/Replay ·/i).length).toBeGreaterThanOrEqual(1)
    expect(screen.getByText(/Evaluated completely with no matching listener/i)).toBeInTheDocument()

    // Replay a match (PR #412 merged into main) -> shows all 5 distinct facts
    const matchRow = within(logRegion).getByRole('button', { name: /PR #412 merged into main/i })
    fireEvent.click(matchRow)
    const detail = container.querySelector('.ev-detail') as HTMLElement
    expect(within(detail).getAllByText('mate-alpha').length).toBeGreaterThanOrEqual(1)
    expect(within(detail).getAllByText(/GitHub PR merge/).length).toBeGreaterThanOrEqual(1)
    expect(within(detail).getAllByText(/demo-task-401 \(mate-alpha\)/).length).toBeGreaterThanOrEqual(1)
    expect(within(detail).getAllByText(/Accepted at/i).length).toBeGreaterThanOrEqual(1)
    expect(within(detail).getAllByText(/carried out/i).length).toBeGreaterThanOrEqual(1)

    // Selecting Open card details in Overview invokes onOpenCard
    fireEvent.click(within(detail).getByRole('button', { name: /Open card details in Overview/i }))
    expect(onOpenCard).toHaveBeenCalledWith('jira:demo.atlassian.invalid:10001:90101')

    // Replay direct delivery (bulletin) -> shows endpoint without invented card, accepted vs execution not started
    const directRow = within(logRegion).getByRole('button', { name: /Published release-updates bulletin/i })
    fireEvent.click(directRow)
    expect(within(detail).getByText(/Direct delivery · Demo Webhook Sink/i)).toBeInTheDocument()
    expect(within(detail).getAllByText(/not started/i).length).toBeGreaterThanOrEqual(1)
    expect(within(detail).getAllByText(/HTTP 503/i).length).toBeGreaterThanOrEqual(1)

    // Spy check: zero non-GET requests left the page
    expect(vi.mocked(apiFetch).mock.calls.length).toBeGreaterThanOrEqual(2)
    for (const [, init] of vi.mocked(apiFetch).mock.calls) {
      expect(init?.method ?? 'GET').toBe('GET')
    }
  })

  it('shows an unknown start and a coverage gap under one heading', () => {
    const now = Date.now()
    const gap = applyHistoryResume(createInitialMonitorState(), bundle.resume_examples[1], now).state
    const state = applyHistoryResume({ ...gap, lastReliableAt: null }, bundle.resume_examples[2], now).state
    render(<MonitorFromState state={state} />)
    const notice = screen.getByTitle(/retention floor/)
    const to = formatMonitorTime(bundle.resume_examples[2]!.server_time, now)
    expect(notice).toHaveTextContent(`Missing events: before ${to} events may be missing. They are no longer stored.`)
    expect(notice.parentElement).toHaveTextContent(/stored\. .*missing since/)
    expect(screen.getAllByText('Missing events:')).toHaveLength(1)
  })

  it('retries the stream on delta cursor mismatch, rebuilds on expired_cursor, and recovers from stale 45s timeout', async () => {
    const rebuilt = { ...bundle.snapshot, server_time: '2026-10-25T14:07:00Z' }
    const outOfOrderDelta: EventerDelta = {
      ...bundle.deltas[0]!,
      previous_cursor: 'ev:seq:999',
      cursor: 'ev:seq:1000',
      sequence: 1000,
    }
    vi.mocked(apiFetch)
      .mockResolvedValueOnce(jsonResponse(bundle.snapshot))
      .mockResolvedValueOnce(sseResponse([`event: delta\ndata: ${JSON.stringify(outOfOrderDelta)}\n\n`]))
      .mockResolvedValueOnce(sseResponse([`event: resume\ndata: ${JSON.stringify(bundle.resume_examples[2])}\n\n`]))
      .mockResolvedValueOnce(jsonResponse(rebuilt))
      .mockResolvedValueOnce(sseResponse([], true))
      .mockResolvedValueOnce(sseResponse([`event: delta\ndata: ${JSON.stringify(bundle.deltas[0])}\n\n`], true))

    render(<EventerMonitor />)
    await flushMicrotasks()
    await act(async () => { await vi.advanceTimersByTimeAsync(2000) })
    expect(vi.mocked(apiFetch).mock.calls[2]![0]).toBe(vi.mocked(apiFetch).mock.calls[1]![0])

    // Expired cursor retention notice was applied and fresh snapshot rebuilt
    expect(screen.getByText('6 events · 2 unmatched')).toBeInTheDocument()

    const from = formatMonitorTime(bundle.snapshot.server_time, Date.now())
    const to = formatMonitorTime(rebuilt.server_time, Date.now())
    expect(screen.getByTitle(/retention floor/)).toHaveTextContent(
      `Missing events: between ${from} and ${to} events may be missing. They are no longer stored.`,
    )
    expect(screen.queryByText(/retention floor/)).not.toBeInTheDocument()

    // Advance 45s without heartbeat -> feed marks itself stale and stops animating
    await act(async () => {
      await vi.advanceTimersByTimeAsync(STALE_FEED_TIMEOUT_MS + 100)
    })
    await flushMicrotasks(6)
    expect(screen.getByText('Feed stale')).toBeInTheDocument()
    expect(screen.getByText(/Animations paused/i)).toBeInTheDocument()

    // Reconnect backoff runs and catches up ev:seq:7 without duplicates
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000)
    })
    await flushMicrotasks(10)

    expect(screen.getByText(/7 events · 2 unmatched · 1 not evaluated/i)).toBeInTheDocument()
    for (const [, init] of vi.mocked(apiFetch).mock.calls) {
      expect(init?.method ?? 'GET').toBe('GET')
    }
  })

  it('holds the scroll position through reconnect and jumps to latest on click', async () => {
    vi.mocked(apiFetch)
      .mockResolvedValueOnce(jsonResponse(bundle.snapshot))
      .mockResolvedValueOnce(sseResponse([]))
      .mockResolvedValueOnce(sseResponse([`event: delta\ndata: ${JSON.stringify(bundle.deltas[0])}\n\n`], true))

    const mounted = render(<EventerMonitor />)
    await flushMicrotasks()

    const liveLog = mounted.container.querySelector('.ev-log') as HTMLDivElement
    let currentTop = 400
    Object.defineProperty(liveLog, 'scrollHeight', { value: 600, configurable: true })
    Object.defineProperty(liveLog, 'clientHeight', { value: 174, configurable: true })
    Object.defineProperty(liveLog, 'scrollTop', {
      get: () => currentTop,
      set: v => { currentTop = v },
      configurable: true,
    })

    currentTop = 120
    fireEvent.scroll(liveLog)
    expect(screen.getByRole('button', { name: /Jump to latest/i })).toBeInTheDocument()

    await act(async () => { await vi.advanceTimersByTimeAsync(2000) })

    // Scroll position held at 120 while new entry counter updated
    expect(currentTop).toBe(120)
    expect(screen.getByRole('button', { name: /Latest ↓ · 1 new/i })).toBeInTheDocument()

    // Clicking jump resumes following latest and scrolls to bottom
    fireEvent.click(screen.getByRole('button', { name: /Latest ↓ · 1 new/i }))
    expect(currentTop).toBe(600)
    expect(screen.getByRole('button', { name: /Following latest/i })).toHaveAttribute('aria-pressed', 'true')
  })

  it('reveals overflow items past the per-group limit without silent drops and bounds log DOM rows', () => {
    const manyCards: EventerCardWait[] = Array.from({ length: MAX_GROUP_VISIBLE_ITEMS + 4 }, (_, idx) => ({
      ...bundle.snapshot.cards[0]!,
      card_id: `jira:demo.atlassian.invalid:10001:990${idx}`,
      card_key: `DEMO-${200 + idx}`,
      title: `Overflow card ${idx + 1}`,
      project: 'Overflow Project',
    }))

    const manyHistory = Array.from({ length: MAX_RETAINED_EVENTS }, (_, idx) => ({
      ...bundle.snapshot.recent_history[0]!,
      cursor: `ev:seq:${idx + 1}`,
      sequence: idx + 1,
      event: {
        ...bundle.snapshot.recent_history[0]!.event!,
        event_id: `evt-dom-${idx + 1}`,
        summary: `Event row #${idx + 1}`,
      },
    }))

    const largeSnapshot: EventerSnapshot = {
      ...bundle.snapshot,
      snapshot_watermark: { cursor: `ev:seq:${MAX_RETAINED_EVENTS}`, sequence: MAX_RETAINED_EVENTS, captured_at: '2026-10-15T14:05:00Z' },
      cards: manyCards,
      recent_history: manyHistory,
    }

    const { container } = render(<StaticEventerMonitor snapshot={largeSnapshot} />)

    // DOM renders at most LOG_PAGE_SIZE (100) rows initially while reporting all 1000 retained
    expect(container.querySelectorAll('.ev-entry')).toHaveLength(LOG_PAGE_SIZE)
    expect(screen.getByText(/1000 events · 1000 unmatched/i)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Show 100 older retained' }))
    expect(container.querySelectorAll('.ev-entry')).toHaveLength(2 * LOG_PAGE_SIZE)
    expect(apiFetch).not.toHaveBeenCalled()

    // Overflow project shows +4 more and expands all 16 on click
    expect(screen.queryByText('Overflow card 16')).not.toBeInTheDocument()
    const moreButtons = screen.getAllByRole('button', { name: '+4 more' })
    fireEvent.click(moreButtons[0]!)
    expect(screen.getByText('Overflow card 16')).toBeInTheDocument()
  })

  it('parses SSE comment heartbeats and multiline data frames', () => {
    const parsed = parseSseBuffer(': keepalive\n\nevent: delta\nid: ev:seq:7\ndata: {"a":1}\n\npartial')
    expect(parsed.frames).toEqual([
      { event: 'heartbeat', id: null, data: '', isCommentOnly: true },
      { event: 'delta', id: 'ev:seq:7', data: '{"a":1}', isCommentOnly: false },
    ])
    expect(parsed.rest).toBe('partial')
  })

  it('keeps wires and lanes inside the scrollable stage inner container and keeps the log present with detail or unavailable states', async () => {
    const { container } = render(<StaticEventerMonitor snapshot={bundle.snapshot} />)
    const wm = container.querySelector('.ev-wm')!
    const stage = wm.querySelector(':scope > .ev-stage')!
    const field = stage.querySelector(':scope > .ev-field')!
    const inner = field.querySelector(':scope > .ev-field-inner')!

    expect(inner.querySelector(':scope > svg.ev-wiring')).toBeInTheDocument()
    expect(inner.querySelectorAll(':scope > .ev-lane')).toHaveLength(4)
    expect(wm.querySelector(':scope > .ev-stream .ev-log')).toBeInTheDocument()

    // Detail panel + coverage gap banner keep stage and log rendered
    cleanup()
    const gapResume = bundle.resume_examples[1]!
    if (gapResume.status !== 'history_gap') throw new Error('Expected gap fixture')
    const withGap: EventerSnapshot = {
      ...bundle.snapshot,
      coverage: { ...bundle.snapshot.coverage, status: 'coverage_gap', gaps: [gapResume.gap] },
    }
    const gapped = render(<StaticEventerMonitor snapshot={withGap} />)
    const gappedWm = gapped.container.querySelector('.ev-wm')!
    fireEvent.click(gapped.container.querySelector('.ev-entry')!)
    expect(gappedWm.querySelector('.ev-banner')).toBeInTheDocument()
    const details = screen.getByRole('region', { name: 'Selected item details' })
    expect(details).toHaveAttribute('tabindex', '0')
    details.focus()
    expect(details).toHaveFocus()
    expect(gappedWm.querySelector('.ev-stage')).toBeInTheDocument()
    expect(gappedWm.querySelector('.ev-stream .ev-log')).toBeInTheDocument()

    // Unavailable empty frame keeps logbar + log present
    cleanup()
    vi.mocked(apiFetch).mockResolvedValue(new Response(JSON.stringify({ ok: false }), { status: 404 }))
    const unavailable = render(<EventerMonitor />)
    await flushMicrotasks()
    expect(unavailable.container.querySelector('.ev-field-inner .ev-empty-frame')).toBeInTheDocument()
    expect(unavailable.container.querySelector('.ev-stream .ev-logbar')).toBeInTheDocument()
    expect(unavailable.container.querySelector('.ev-stream .ev-log')).toBeInTheDocument()
  })

  it('computes --ev-fit from stage height and tracks hidden overflow rows on scroll', () => {
    const clientHeightDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight')
    const scrollHeightDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight')
    const wallStyle = document.createElement('style')
    wallStyle.textContent = '.ev-field { overflow-y: auto }'
    document.head.append(wallStyle)
    let availH = 736
    const maxH = 965
    let minH = 524
    let scrollOffset = 0

    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      get(this: HTMLElement) {
        return this.classList.contains('ev-field') ? availH : 0
      },
    })
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get(this: HTMLElement) {
        if (this.classList.contains('ev-field-inner')) {
          const fit = Number(this.style.getPropertyValue('--ev-fit') || 1)
          const natural = Math.round(minH + (maxH - minH - 60) * fit) + (fit >= 0.43 ? 60 : 0)
          // Mimic min-height: 100% clamping scrollHeight to availH unless min-height is cleared during measurement.
          const clearedMin = this.style.minHeight === '0px' || this.style.minHeight === '0'
          return clearedMin ? natural : Math.max(natural, availH)
        }
        if (this.classList.contains('ev-field')) {
          return this.querySelector('.ev-field-inner')!.scrollHeight
        }
        return 0
      },
    })

    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains('ev-field')) return new DOMRect(0, 100, 800, availH)
      if (this.classList.contains('ev-field-inner')) return new DOMRect(0, 100 - scrollOffset, 800, Math.max(availH, minH))
      if (this.classList.contains('ev-item')) {
        const items = [...(this.closest('.ev-field')?.querySelectorAll('.ev-item') ?? [])]
        const idx = items.indexOf(this)
        const top = 110 + idx * 40 - scrollOffset
        return new DOMRect(0, top, 180, 20)
      }
      return new DOMRect(0, 0, 100, 20)
    })

    try {
      const { container } = render(<StaticEventerMonitor snapshot={bundle.snapshot} />)
      const field = container.querySelector('.ev-field') as HTMLDivElement
      const inner = container.querySelector('.ev-field-inner') as HTMLDivElement

      const fit = Number(inner.style.getPropertyValue('--ev-fit'))
      expect(fit).toBeGreaterThan(0.4)
      expect(fit).toBeLessThan(0.43)
      expect(inner.scrollHeight).toBeLessThanOrEqual(availH)
      expect(field).not.toHaveAttribute('role')
      expect(container.querySelector('.ev-stage-hidden')).not.toBeInTheDocument()

      // When even minH overflows availH, --ev-fit clamps to 0 and hidden below count appears
      availH = 200
      minH = 700
      const scrollToSpy = vi.fn((opts?: ScrollToOptions | number) => {
        if (typeof opts === 'object' && opts?.top !== undefined) scrollOffset = opts.top
      })
      field.scrollTo = scrollToSpy as typeof field.scrollTo

      // Trigger re-layout by expanding a group or resizing via selection toggle
      fireEvent.click(container.querySelector('.ev-entry')!)
      expect(inner.style.getPropertyValue('--ev-fit')).toBe('0')

      const totalItems = field.querySelectorAll('.ev-item').length
      // Items at indices 0,1,2,3,4 have tops 110,150,190,230,270 -> bottoms 130,170,210,250,290; field bottom is 300.
      // Indices 5..totalItems-1 are below 300.
      const hiddenBtn = screen.getByRole('button', { name: new RegExp(`${totalItems - 5} hidden below`, 'i') })
      expect(hiddenBtn).toBeInTheDocument()
      expect(screen.getByRole('region', { name: 'Pipeline stages' })).toBe(field)
      expect(field).toHaveAttribute('tabindex', '0')

      // Clicking hidden count scrolls stages down and updates above/below counts on scroll
      fireEvent.click(hiddenBtn)
      expect(scrollToSpy).toHaveBeenCalledTimes(1)
      fireEvent.scroll(field)
      expect(screen.getByRole('button', { name: /hidden \(↑\d+ · ↓\d+\)/i })).toBeInTheDocument()
    } finally {
      rectSpy.mockRestore()
      wallStyle.remove()
      if (clientHeightDesc) Object.defineProperty(HTMLElement.prototype, 'clientHeight', clientHeightDesc)
      else delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight
      if (scrollHeightDesc) Object.defineProperty(HTMLElement.prototype, 'scrollHeight', scrollHeightDesc)
      else delete (HTMLElement.prototype as { scrollHeight?: number }).scrollHeight
    }
  })

  it('keeps a long list of technical details in a scrollable panel', () => {
    const resume = bundle.resume_examples[1]!
    if (resume.status !== 'history_gap') throw new Error('Expected gap fixture')
    const gaps = Array.from({ length: 100 }, (_, i) => ({ ...resume.gap, gap_id: `gap-${i}`, detail: `Gap number ${i}` }))
    const snapshot: EventerSnapshot = {
      ...bundle.snapshot,
      coverage: { ...bundle.snapshot.coverage, status: 'coverage_gap', gaps },
    }
    const monitorStyles = readFileSync('src/eventer/eventerMonitor.css', 'utf8')
    const { container } = render(<><style>{monitorStyles}</style><StaticEventerMonitor snapshot={snapshot} /></>)
    fireEvent.click(screen.getByRole('button', { name: 'Technical details' }))
    const panel = container.querySelector('.ev-banner-details')!
    expect(panel).toHaveTextContent('Gap number 99')
    const style = getComputedStyle(panel)
    expect(style.maxHeight).toBe('25vh')
    expect(style.overflowY).toBe('auto')
  })

  it('shows event happened time in arrival order, clamps long texts with on-demand full text, and shows plain missing-event notices with on-demand technical detail', () => {
    const todayMorning = new Date(2026, 9, 15, 9, 15, 0).toISOString()
    const yesterday = new Date(2026, 9, 14, 18, 45, 30).toISOString()
    const receivedNow = new Date(2026, 9, 15, 14, 5, 0).toISOString()
    const longSummary = 'Very long event description ' + 'token_'.repeat(30) + 'end'

    const baseFactEntry = bundle.snapshot.recent_history[0]!
    const baseStateEntry = bundle.snapshot.recent_history[2]!
    const gapResume = bundle.resume_examples[1]!
    if (gapResume.status !== 'history_gap') throw new Error('Expected gap fixture')

    const customGap = {
      ...gapResume.gap,
      gap_id: 'gap:test:1',
      missing_count: 3,
      detected_at: yesterday,
      detail: 'Rejected unnormalizable event on stream TINSTAR_STATES sequence 9001',
    }

    const snapshot: EventerSnapshot = {
      ...bundle.snapshot,
      server_time: receivedNow,
      coverage: {
        ...bundle.snapshot.coverage,
        status: 'coverage_gap',
        gaps: [customGap],
      },
      recent_history: [
        {
          ...baseFactEntry,
          cursor: 'ev:seq:1',
          sequence: 1,
          recorded_at: receivedNow,
          event: {
            ...baseFactEntry.event!,
            kind: 'fact',
            event_id: 'evt-today-morning',
            observed_at: todayMorning,
            occurred_at: todayMorning,
            timing_honesty: 'source_occurred',
            summary: 'Morning event',
          } as EventerSnapshot['recent_history'][number]['event'],
        },
        {
          ...baseStateEntry,
          cursor: 'ev:seq:2',
          sequence: 2,
          recorded_at: receivedNow,
          event: {
            ...baseStateEntry.event!,
            kind: 'state',
            event_id: 'evt-yesterday-state',
            observed_at: yesterday,
            summary: longSummary,
          } as EventerSnapshot['recent_history'][number]['event'],
        },
        {
          cursor: 'ev:seq:3',
          sequence: 3,
          recorded_at: receivedNow,
          kind: 'coverage_gap',
          event: null,
          evaluation_status: 'partial_coverage',
          outcome_summary: 'coverage_gap',
          outcomes: [],
          affected_card_keys: [],
          delivery_ids: [],
          gap: customGap,
        },
      ],
    }

    const { container } = render(<StaticEventerMonitor snapshot={snapshot} />)

    // Criterion 4: Log shows happened time (with day when not today) and keeps arrival order
    const logRows = [...container.querySelectorAll<HTMLElement>('.ev-log .ev-entry')]
    expect(logRows).toHaveLength(3)
    expect(logRows[0]!.querySelector('.ev-when')?.textContent).toBe('09:15:00')
    expect(logRows[1]!.querySelector('.ev-when')?.textContent).toBe('Oct 14 18:45:30')
    expect(logRows[2]!.querySelector('.ev-when')?.textContent).toBe('Oct 14 18:45:30')

    // Criterion 6: Gap banner says how many and since when in plain words; technical detail is on demand
    const banner = container.querySelector('.ev-banner') as HTMLElement
    expect(banner.textContent).toContain('3 events missing since Oct 14 18:45:30')
    expect(banner.textContent).not.toContain('TINSTAR_STATES sequence 9001')
    expect(logRows[2]!.querySelector('.ev-what')?.textContent).toBe('3 events missing since Oct 14 18:45:30')

    const detailsToggle = within(banner).getByRole('button', { name: 'Technical details' })
    fireEvent.click(detailsToggle)
    expect(banner.textContent).toContain('Rejected unnormalizable event on stream TINSTAR_STATES sequence 9001')
    fireEvent.click(within(banner).getByRole('button', { name: 'Hide details' }))
    expect(banner.textContent).not.toContain('TINSTAR_STATES sequence 9001')

    // Clicking the gap log row reveals technical detail in detail panel
    fireEvent.click(logRows[2]!)
    const gapDetail = screen.getByRole('region', { name: 'Selected item details' })
    expect(gapDetail.textContent).toContain('Rejected unnormalizable event on stream TINSTAR_STATES sequence 9001')

    // Criterion 5: Headline, event box, and log row expose full text on demand via title and detail panel
    fireEvent.click(logRows[1]!)
    const headlineSpan = container.querySelector('.ev-ticker .ev-headline-text') as HTMLElement
    expect(headlineSpan).toHaveAttribute('title', longSummary)
    const eventBoxTitle = [...container.querySelectorAll('.ev-ev .ev-ev-title')].find(el => el.textContent === longSummary)
    expect(eventBoxTitle).toBeTruthy()
    expect(logRows[1]).toHaveAttribute('title', expect.stringContaining(longSummary))
    expect(screen.getByRole('region', { name: 'Selected item details' }).textContent).toContain(longSummary)
  })

  it('shows the Old mark for cards from an old board reading, omits it for fresh cards, and renders Not wired', async () => {
    const freshCard: EventerCardWait = {
      ...bundle.snapshot.cards[0]!,
      card_id: 'jira:demo.atlassian.invalid:10001:90501',
      card_key: 'DEMO-501',
      title: 'Fresh unwired card',
      wiring_status: 'unwired',
      listener_ids: [],
      freshness: 'fresh',
    }
    const oldCard: EventerCardWait = {
      ...bundle.snapshot.cards[1]!,
      card_id: 'jira:demo.atlassian.invalid:10001:90502',
      card_key: 'DEMO-502',
      title: 'Old unwired card',
      wiring_status: 'unwired',
      listener_ids: [],
      freshness: 'stale',
    }

    const { container } = render(
      <StaticEventerMonitor
        snapshot={{
          ...bundle.snapshot,
          coverage: {
            ...bundle.snapshot.coverage,
            status: 'partial',
            sources: [
              ...bundle.snapshot.coverage.sources,
              {
                source_id: 'board:jira',
                provider: 'jira',
                family: 'jira',
                health: 'stale',
                reason: 'Board data is stale',
                last_observed_at: '2026-10-15T14:00:00Z',
                last_success_at: '2026-10-15T14:00:00Z',
                fresh_until: '2026-10-15T14:02:00Z',
                journal_accounting: null,
              },
            ],
          },
          cards: [freshCard, oldCard],
        }}
      />,
    )

    const freshBtn = container.querySelector('[data-node-key="card:jira:demo.atlassian.invalid:10001:90501"]') as HTMLElement
    const oldBtn = container.querySelector('[data-node-key="card:jira:demo.atlassian.invalid:10001:90502"]') as HTMLElement
    expect(within(freshBtn).getByText('Not wired')).toBeInTheDocument()
    expect(within(freshBtn).queryByText('Old')).not.toBeInTheDocument()
    expect(within(oldBtn).getByText('Not wired')).toBeInTheDocument()
    expect(within(oldBtn).getByText('Old')).toBeInTheDocument()
    expect(screen.getByText(/Board or source coverage degraded/i)).toBeInTheDocument()
  })

  it('updates an unwired card from waiting to stopped via live delta without reload', async () => {
    const unwiredCard: EventerCardWait = {
      ...bundle.snapshot.cards[0]!,
      card_id: 'jira:demo.atlassian.invalid:10001:90601',
      card_key: 'DEMO-601',
      title: 'Live delta card',
      wiring_status: 'unwired',
      listener_ids: [],
      freshness: 'fresh',
    }
    const stopDelta: EventerDelta = {
      ...bundle.deltas[0]!,
      previous_cursor: bundle.snapshot.snapshot_watermark.cursor,
      cursor: 'ev:seq:7',
      sequence: 7,
      changes: [{ kind: 'card_wait_changed', card: { ...unwiredCard, status: 'Done' } }],
    }

    vi.mocked(apiFetch)
      .mockResolvedValueOnce(jsonResponse({ ...bundle.snapshot, cards: [unwiredCard] }))
      .mockResolvedValueOnce(sseResponse([`event: delta\nid: ev:seq:7\ndata: ${JSON.stringify(stopDelta)}\n\n`], true))

    const { container } = render(<EventerMonitor />)
    await flushMicrotasks()

    expect(container.querySelector('[data-node-key="card:jira:demo.atlassian.invalid:10001:90601"]')).toBeNull()
    const finishedBtn = screen.getByRole('button', { name: '1 finished' })
    fireEvent.click(finishedBtn)
    const btn = container.querySelector('[data-node-key="card:jira:demo.atlassian.invalid:10001:90601"]') as HTMLElement
    expect(btn).toHaveClass('is-ended')
    expect(within(btn).getByText('Not wired')).toBeInTheDocument()
  })

  it('shows active, paused, and failed_to_arm listeners first, collapses 25 finished behind a toggle button, and keeps active +12 overflow separate', () => {
    const baseArmed = bundle.snapshot.listeners.find(l => l.listener_id === 'sub-demo-104')!
    const finishedStatuses = ['matched', 'expired', 'cancelled', 'timed_out'] as const
    const finishedListeners = Array.from({ length: 25 }, (_, i) => ({
      ...baseArmed,
      listener_id: `sub-fin-${i + 1}`,
      label: `Finished listener ${i + 1}`,
      status: finishedStatuses[i % finishedStatuses.length]!,
      partial_state: null,
    }))
    const activeListeners = [
      { ...baseArmed, listener_id: 'sub-act-1', label: 'Armed A', status: 'armed' as const, partial_state: null },
      { ...baseArmed, listener_id: 'sub-act-2', label: 'Paused B', status: 'paused' as const, partial_state: null },
      {
        ...baseArmed,
        listener_id: 'sub-act-3',
        label: 'Broken C',
        status: 'failed_to_arm' as const,
        status_reason: 'Missing caller proof',
        partial_state: null,
      },
      { ...baseArmed, listener_id: 'sub-act-4', label: 'Armed D', status: 'armed' as const, partial_state: null },
      { ...baseArmed, listener_id: 'sub-act-5', label: 'Armed E', status: 'armed' as const, partial_state: null },
      { ...baseArmed, listener_id: 'sub-act-6', label: 'Armed F', status: 'armed' as const, partial_state: null },
    ]
    const mixedListeners = [
      ...finishedListeners.slice(0, 12),
      activeListeners[0]!,
      activeListeners[1]!,
      ...finishedListeners.slice(12, 20),
      activeListeners[2]!,
      activeListeners[3]!,
      ...finishedListeners.slice(20),
      activeListeners[4]!,
      activeListeners[5]!,
    ]

    const { container } = render(
      <StaticEventerMonitor
        snapshot={{
          ...bundle.snapshot,
          listeners: mixedListeners,
          recent_history: [bundle.snapshot.recent_history[0]!],
        }}
      />,
    )

    const codeGroup = container.querySelector('[data-group-key="li:code_ci"]') as HTMLElement
    const emptyReviewsGroup = container.querySelector('[data-group-key="li:reviews"]') as HTMLElement
    expect(within(emptyReviewsGroup).queryByRole('button', { name: /finished/i })).not.toBeInTheDocument()

    const visibleLabels = [...codeGroup.querySelectorAll('.ev-item .ev-long')].map(el => el.textContent)
    expect(visibleLabels).toEqual(['Armed A', 'Paused B', 'Broken C', 'Armed D', 'Armed E', 'Armed F'])
    expect(within(codeGroup).getByText('failed')).toBeInTheDocument()
    expect(screen.getByText('4 armed · 31 total')).toBeInTheDocument()

    const toggle = within(codeGroup).getByRole('button', { name: '25 finished' })
    expect(toggle.tagName).toBe('BUTTON')
    expect(toggle).toHaveAttribute('aria-expanded', 'false')

    // Opening reveals all 25 finished after the 6 active rows, and closing hides them again
    toggle.focus()
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(toggle).toHaveTextContent('Hide finished')
    const expandedLabels = [...codeGroup.querySelectorAll('.ev-item .ev-long')].map(el => el.textContent)
    expect(expandedLabels.slice(0, 6)).toEqual(['Armed A', 'Paused B', 'Broken C', 'Armed D', 'Armed E', 'Armed F'])
    expect(expandedLabels).toHaveLength(31)

    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(toggle).toHaveTextContent('25 finished')
    expect(codeGroup.querySelectorAll('.ev-item')).toHaveLength(6)

    // 15 active + 25 finished keeps the 12-row "+3 more" cap separate from "25 finished"
    cleanup()
    const manyActive = Array.from({ length: 15 }, (_, i) => ({
      ...baseArmed,
      listener_id: `sub-many-${i + 1}`,
      label: `Many armed ${i + 1}`,
      status: 'armed' as const,
      partial_state: null,
    }))
    const overRendered = render(
      <StaticEventerMonitor
        snapshot={{
          ...bundle.snapshot,
          listeners: [...finishedListeners, ...manyActive],
          recent_history: [bundle.snapshot.recent_history[0]!],
        }}
      />,
    )
    const overGroup = overRendered.container.querySelector('[data-group-key="li:code_ci"]') as HTMLElement
    expect(overGroup.querySelectorAll('.ev-item')).toHaveLength(12)
    expect(within(overGroup).getByRole('button', { name: '+3 more' })).toBeInTheDocument()
    expect(within(overGroup).getByRole('button', { name: '25 finished' })).toBeInTheDocument()
  })

  it('keeps a fired listener and ended card visible while lit or selected, preserves expanded state across deltas, and hides wires from hidden rows', async () => {
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 100, 40))
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(
      cb => window.setTimeout(() => cb(Date.now()), 16),
    )
    const cancelRafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(
      id => window.clearTimeout(id),
    )
    const armedListener = {
      ...bundle.snapshot.listeners[0]!,
      listener_id: 'sub-live-1',
      label: 'Live PR watcher',
      status: 'armed' as const,
    }
    const hiddenFinishedListener = {
      ...bundle.snapshot.listeners[2]!,
      listener_id: 'sub-old-1',
      label: 'Old nightly watcher',
      status: 'matched' as const,
    }
    const activeCard = {
      ...bundle.snapshot.cards[0]!,
      card_id: 'jira:demo.atlassian.invalid:10001:91001',
      card_key: 'DEMO-901',
      title: 'Waiting controller card',
      project: 'Demo Wall',
      status: 'Waiting For',
      listener_ids: ['sub-live-1'],
    }
    const hiddenEndedCard = {
      ...bundle.snapshot.cards[2]!,
      card_id: 'jira:demo.atlassian.invalid:10001:91002',
      card_key: 'DEMO-902',
      title: 'Already done card',
      project: 'Demo Wall',
      status: 'Done',
      listener_ids: ['sub-old-1'],
    }
    const initialSnapshot: EventerSnapshot = {
      ...bundle.snapshot,
      listeners: [
        { ...armedListener, card_binding: { card_id: activeCard.card_id, card_key: activeCard.card_key, wait_generation: 'gen-901' } },
        { ...hiddenFinishedListener, card_binding: { card_id: hiddenEndedCard.card_id, card_key: hiddenEndedCard.card_key, wait_generation: 'gen-902' } },
      ],
      cards: [activeCard, hiddenEndedCard],
      recent_history: [bundle.snapshot.recent_history[0]!],
    }

    const hitEntry = {
      ...bundle.snapshot.recent_history[1]!,
      cursor: 'ev:seq:7',
      sequence: 7,
      affected_card_keys: ['DEMO-901'],
      delivery_ids: ['del-live-1'],
      outcomes: [
        {
          ...bundle.snapshot.recent_history[1]!.outcomes[0]!,
          listener_id: 'sub-live-1',
          card_key: 'DEMO-901',
          delivery_id: 'del-live-1',
        },
      ],
    }
    const fireDelta: EventerDelta = {
      ...bundle.deltas[0]!,
      previous_cursor: bundle.snapshot.snapshot_watermark.cursor,
      cursor: 'ev:seq:7',
      sequence: 7,
      changes: [
        { kind: 'event_evaluated', entry: hitEntry },
        {
          kind: 'delivery_updated',
          delivery: {
            ...bundle.snapshot.deliveries[0]!,
            delivery_id: 'del-live-1',
            listener_id: 'sub-live-1',
            match_event_id: hitEntry.event!.event_id,
            card_id: activeCard.card_id,
            card_key: activeCard.card_key,
          },
        },
        {
          kind: 'listener_changed',
          listener: {
            ...armedListener,
            card_binding: { card_id: activeCard.card_id, card_key: activeCard.card_key, wait_generation: 'gen-901' },
            status: 'matched',
          },
        },
        { kind: 'card_wait_changed', card: { ...activeCard, status: 'Done' } },
      ],
    }
    const missDelta: EventerDelta = {
      ...bundle.deltas[0]!,
      previous_cursor: 'ev:seq:7',
      cursor: 'ev:seq:8',
      sequence: 8,
      changes: [
        {
          kind: 'event_evaluated',
          entry: {
            ...bundle.snapshot.recent_history[0]!,
            cursor: 'ev:seq:8',
            sequence: 8,
            event: { ...bundle.snapshot.recent_history[0]!.event!, event_id: 'evt-seq-8', summary: 'Unrelated PR push' },
          },
        },
      ],
    }

    let pushDelta!: (chunk: string) => void
    const encoder = new TextEncoder()
    const stream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        pushDelta = text => ctrl.enqueue(encoder.encode(text))
      },
    })
    vi.mocked(apiFetch)
      .mockResolvedValueOnce(jsonResponse(initialSnapshot))
      .mockResolvedValueOnce(new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }))

    const { container } = render(<EventerMonitor />)
    await flushMicrotasks()

    // Hidden finished listener/card have no DOM nodes and therefore only the visible active wires (li-ca, ca-wo, ca-owner) are drawn
    expect(container.querySelector('[data-node-key="listener:sub-old-1"]')).toBeNull()
    expect(container.querySelector(`[data-node-key="card:${hiddenEndedCard.card_id}"]`)).toBeNull()
    expect(container.querySelectorAll('svg.ev-wiring > path')).toHaveLength(3)

    // Firing listener + ending card keep them visible while their path is lit (both during and after animation)
    pushDelta(`event: delta\ndata: ${JSON.stringify(fireDelta)}\n\n`)
    await flushMicrotasks()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4000)
    })

    const litListener = container.querySelector('[data-node-key="listener:sub-live-1"]') as HTMLElement
    const litCard = container.querySelector(`[data-node-key="card:${activeCard.card_id}"]`) as HTMLElement
    expect(screen.getByText('0 armed · 2 total')).toBeInTheDocument()
    expect(litListener).toHaveAttribute('data-state', 'hit')
    expect(litCard).toHaveAttribute('data-state', 'hit')

    // When the next unrelated event arrives, both move behind "2 finished" and leave 0 background wires
    pushDelta(`event: delta\ndata: ${JSON.stringify(missDelta)}\n\n`)
    await flushMicrotasks()
    expect(container.querySelector('[data-node-key="listener:sub-live-1"]')).toBeNull()
    expect(container.querySelector(`[data-node-key="card:${activeCard.card_id}"]`)).toBeNull()
    expect(container.querySelectorAll('svg.ev-wiring > path')).toHaveLength(0)

    const liGroup = container.querySelector('[data-group-key="li:code_ci"]') as HTMLElement
    const caGroup = container.querySelector('[data-group-key="ca:Demo Wall"]') as HTMLElement
    expect(within(liGroup).getByRole('button', { name: '2 finished' })).toBeInTheDocument()
    expect(within(caGroup).getByRole('button', { name: '2 finished' })).toBeInTheDocument()

    // Selecting the replay event in the log reveals the finished listener and ended card while selected
    const log = container.querySelector('.ev-log') as HTMLElement
    fireEvent.click(within(log).getByRole('button', { name: /PR #412 merged into main/i }))
    expect(container.querySelector('[data-node-key="listener:sub-live-1"]')).toBeInTheDocument()
    expect(container.querySelector(`[data-node-key="card:${activeCard.card_id}"]`)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Exit replay' }))
    expect(container.querySelector('[data-node-key="listener:sub-live-1"]')).toBeNull()
    expect(container.querySelector(`[data-node-key="card:${activeCard.card_id}"]`)).toBeNull()

    // Opening finished groups draws their wires and keeps open state as another event arrives
    fireEvent.click(within(liGroup).getByRole('button', { name: '2 finished' }))
    fireEvent.click(within(caGroup).getByRole('button', { name: '2 finished' }))
    expect(container.querySelectorAll('svg.ev-wiring > path')).toHaveLength(5)

    pushDelta(`event: delta\ndata: ${JSON.stringify({
      ...missDelta,
      previous_cursor: 'ev:seq:8',
      cursor: 'ev:seq:9',
      sequence: 9,
      changes: [
        {
          kind: 'event_evaluated',
          entry: {
            ...bundle.snapshot.recent_history[0]!,
            cursor: 'ev:seq:9',
            sequence: 9,
            event: { ...bundle.snapshot.recent_history[0]!.event!, event_id: 'evt-seq-9', summary: 'Another push' },
          },
        },
      ],
    })}\n\n`)
    await flushMicrotasks()
    expect(within(liGroup).getByRole('button', { name: 'Hide finished' })).toHaveAttribute('aria-expanded', 'true')
    expect(within(caGroup).getByRole('button', { name: 'Hide finished' })).toHaveAttribute('aria-expanded', 'true')
    expect(container.querySelector('[data-node-key="listener:sub-live-1"]')).toBeInTheDocument()

    // Closing finished groups hides them and removes their wires
    fireEvent.click(within(liGroup).getByRole('button', { name: 'Hide finished' }))
    fireEvent.click(within(caGroup).getByRole('button', { name: 'Hide finished' }))
    expect(container.querySelectorAll('svg.ev-wiring > path')).toHaveLength(0)

    // Selecting a finished item directly keeps it visible while selected
    fireEvent.click(within(liGroup).getByRole('button', { name: '2 finished' }))
    fireEvent.click(within(liGroup).getByRole('button', { name: /Inspect listener Old nightly watcher/i }))
    fireEvent.click(within(liGroup).getByRole('button', { name: 'Hide finished' }))
    expect(container.querySelector('[data-node-key="listener:sub-old-1"]')).toBeInTheDocument()
    expect(container.querySelector('[data-node-key="listener:sub-live-1"]')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Clear selection' }))
    expect(container.querySelector('[data-node-key="listener:sub-old-1"]')).toBeNull()

    fireEvent.click(within(caGroup).getByRole('button', { name: '2 finished' }))
    fireEvent.click(within(caGroup).getByRole('button', { name: /DEMO-902 Already done card/i }))
    fireEvent.click(within(caGroup).getByRole('button', { name: 'Hide finished' }))
    expect(container.querySelector(`[data-node-key="card:${hiddenEndedCard.card_id}"]`)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Clear selection' }))
    expect(container.querySelector(`[data-node-key="card:${hiddenEndedCard.card_id}"]`)).toBeNull()

    rectSpy.mockRestore()
    rafSpy.mockRestore()
    cancelRafSpy.mockRestore()
  })

  it('orders waiting cards first and keeps the 12-row +N more cap separate from the finished button', () => {
    const baseCard = bundle.snapshot.cards[0]!
    const endedCards = Array.from({ length: 4 }, (_, i) => ({
      ...baseCard,
      card_id: `jira:demo.atlassian.invalid:10001:9200${i}`,
      card_key: `DEMO-70${i}`,
      title: `Done card ${i + 1}`,
      project: 'Mixed Cards',
      status: 'Done',
      listener_ids: [],
    }))
    const waitingCards = Array.from({ length: 14 }, (_, i) => ({
      ...baseCard,
      card_id: `jira:demo.atlassian.invalid:10001:9210${i}`,
      card_key: `DEMO-80${i}`,
      title: `Waiting card ${i + 1}`,
      project: 'Mixed Cards',
      status: 'Waiting For',
      listener_ids: [],
    }))

    const { container } = render(
      <StaticEventerMonitor
        snapshot={{
          ...bundle.snapshot,
          cards: [...endedCards, ...waitingCards],
          listeners: [],
          recent_history: [bundle.snapshot.recent_history[0]!],
        }}
      />,
    )

    const cardGroup = container.querySelector('[data-group-key="ca:Mixed Cards"]') as HTMLElement
    const titles = [...cardGroup.querySelectorAll('.ev-item .ev-long')].map(el => el.textContent)
    expect(titles).toHaveLength(12)
    expect(titles[0]).toBe('Waiting card 1')
    expect(titles[11]).toBe('Waiting card 12')
    expect(within(cardGroup).getByRole('button', { name: '+2 more' })).toBeInTheDocument()
    expect(within(cardGroup).getByRole('button', { name: '4 finished' })).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByText('18 event · 0 actor')).toBeInTheDocument()
  })

  it('shows a plain-language log boundary without sequence numbers when older entries were removed', () => {
    const boundedSnapshot: EventerSnapshot = {
      ...bundle.snapshot,
      retention: {
        ...bundle.snapshot.retention,
        oldest_cursor: 'ev:seq:50',
        oldest_sequence: 50,
        newest_cursor: 'ev:seq:55',
        newest_sequence: 55,
      },
      recent_history: bundle.snapshot.recent_history.map((entry, index) => ({
        ...entry,
        cursor: `ev:seq:${50 + index}`,
        sequence: 50 + index,
      })),
    }
    const { container } = render(<StaticEventerMonitor snapshot={boundedSnapshot} />)
    const boundary = container.querySelector('.ev-log-boundary') as HTMLElement
    expect(boundary).toHaveTextContent('Older entries were removed')
    expect(boundary.textContent).not.toMatch(/sequence|50|Retention limit/i)
  })

  it('clamps listener labels and card titles to two lines while keeping full text in title and details', () => {
    const longListenerLabel = 'Wait for very long listener condition ' + 'segment '.repeat(12) + 'final'
    const longCardTitle = 'Long card title awaiting verification ' + 'detail '.repeat(12) + 'done'
    const listener = {
      ...bundle.snapshot.listeners[1]!,
      listener_id: 'sub-clamp-1',
      label: longListenerLabel,
      status: 'armed' as const,
      card_binding: {
        card_id: 'jira:demo.atlassian.invalid:10001:93001',
        card_key: 'DEMO-931',
        wait_generation: 'gen-931',
      },
    }
    const card = {
      ...bundle.snapshot.cards[0]!,
      card_id: 'jira:demo.atlassian.invalid:10001:93001',
      card_key: 'DEMO-931',
      title: longCardTitle,
      listener_ids: ['sub-clamp-1'],
    }
    const monitorStyles = readFileSync('src/eventer/eventerMonitor.css', 'utf8')
    const { container } = render(
      <>
        <style>{monitorStyles}</style>
        <StaticEventerMonitor snapshot={{ ...bundle.snapshot, listeners: [listener], cards: [card] }} />
      </>,
    )

    const liBtn = container.querySelector('[data-node-key="listener:sub-clamp-1"]') as HTMLElement
    const caBtn = container.querySelector(`[data-node-key="card:${card.card_id}"]`) as HTMLElement
    const liLabelEl = liBtn.querySelector('.ev-row-label') as HTMLElement
    const caLabelEl = caBtn.querySelector('.ev-row-label') as HTMLElement

    expect(getComputedStyle(liLabelEl).webkitLineClamp).toBe('2')
    expect(getComputedStyle(caLabelEl).webkitLineClamp).toBe('2')
    expect(getComputedStyle(liLabelEl).overflow).toBe('hidden')
    expect(getComputedStyle(caLabelEl).overflow).toBe('hidden')
    expect(liBtn.getAttribute('title')).toContain(longListenerLabel)
    expect(caBtn.getAttribute('title')).toContain(longCardTitle)

    fireEvent.click(liBtn)
    const detail = screen.getByRole('region', { name: 'Selected item details' })
    expect(detail).toHaveTextContent(longListenerLabel)
    expect(detail).toHaveTextContent(longCardTitle)
  })

  it('shows publisher health and last success on the existing feed badge', () => {
    const source = { ...bundle.snapshot.coverage.sources[0]!, source_id: 'publish:mate.demo.sample.v1:fixture',
      family: 'team' as const, health: 'ok' as const, last_success_at: bundle.snapshot.server_time }
    const snapshot = { ...bundle.snapshot, coverage: { ...bundle.snapshot.coverage, sources: [source] } }
    const { state } = applySnapshot(createInitialMonitorState(), snapshot, Date.now())
    render(<MonitorFromState state={state} />)
    expect(screen.getByTitle(`mate.demo.sample.v1 · fixture · ok · last success ${snapshot.server_time}`)).toBeInTheDocument()
  })

  it('keeps healthy and quiet sources green after the first delta', () => {
    const sources = bundle.snapshot.coverage.sources.slice(0, 2).map((source, index) => ({
      ...source, health: index ? 'unknown' as const : 'ok' as const, last_success_at: null, journal_accounting: null,
    }))
    const snapshot = { ...bundle.snapshot, coverage: { ...bundle.snapshot.coverage, status: 'unknown' as const, sources } }
    const initial = applySnapshot(createInitialMonitorState(), snapshot, Date.now()).state
    const { state } = applyDelta(initial, bundle.deltas[0], Date.now())
    expect(state.sequence).toBe(7)
    const { container, rerender } = render(<MonitorFromState state={initial} />)
    expect(screen.getByText('Live')).toHaveClass('is-live')
    rerender(<MonitorFromState key="updated" state={state} />)
    expect(screen.getByText('Live')).toHaveClass('is-live')
    expect(screen.getByText('1 source does not report health')).toBeInTheDocument()
    expect(container.querySelector('.ev-banner')).toBeNull()
  })

  it.each([
    ['stale', 'Release status is stale'],
    ['partial', 'Release status is partial'],
    ['unavailable', 'Release status is not available'],
    ['unconnected', 'Release status is not connected'],
    ['unknown', 'Release status has unknown coverage'],
    ['unknown', 'Tin Star board has unknown coverage'],
  ] as const)('names alarm sources and warns for %s (%s)', (health, message) => {
    const board = message.startsWith('Tin Star')
    const source = {
      ...bundle.snapshot.coverage.sources[0]!, health,
      source_id: board ? 'board:jira' : 'github:demo-release-state',
      last_success_at: board ? null : bundle.snapshot.server_time,
    }
    const { container } = render(<StaticEventerMonitor snapshot={{
      ...bundle.snapshot, coverage: { ...bundle.snapshot.coverage, status: 'unknown', sources: [source] },
    }} />)
    expect(container.querySelector('.ev-status-pill')).toHaveClass('is-warn')
    expect(container.querySelector('.ev-banner')).toHaveTextContent(message)
    expect(screen.queryByText(/does not report health/)).toBeNull()
  })

  it('shows plain source coverage banners with raw reasons only in title and keeps silent unknown sources quiet in the header', () => {
    const alarmSource = {
      source_id: 'github:demo-release-state',
      provider: 'github',
      family: 'release' as const,
      health: 'unavailable' as const,
      reason: 'ECONNREFUSED release host',
      last_observed_at: '2026-10-15T14:04:00Z',
      last_success_at: '2026-10-15T14:01:00Z',
      fresh_until: null,
      journal_accounting: null,
    }
    const silentSources = [
      {
        source_id: 'github:workflow-deployment',
        provider: 'github',
        family: 'deployment' as const,
        health: 'unknown' as const,
        reason: null,
        last_observed_at: null,
        last_success_at: null,
        fresh_until: null,
        journal_accounting: null,
      },
      {
        source_id: 'github:demo-tags',
        provider: 'github',
        family: 'github' as const,
        health: 'unknown' as const,
        reason: null,
        last_observed_at: null,
        last_success_at: null,
        fresh_until: null,
        journal_accounting: null,
      },
      {
        source_id: 'github:workflow-completion',
        provider: 'github',
        family: 'github' as const,
        health: 'unknown' as const,
        reason: 'Reports only when a CI run finishes',
        last_observed_at: '2026-10-15T13:55:00Z',
        last_success_at: '2026-10-15T13:55:00Z',
        fresh_until: '2026-10-15T13:58:00Z',
        journal_accounting: null,
      },
    ]

    // 1. Only silent non-reporting sources: green Live badge, quiet header count with plain names on hover/SR, no banner
    const first = render(
      <StaticEventerMonitor
        snapshot={{
          ...bundle.snapshot,
          coverage: {
            ...bundle.snapshot.coverage,
            status: 'unknown',
            sources: [...bundle.snapshot.coverage.sources, ...silentSources],
          },
        }}
      />,
    )
    expect(screen.getByText('Live')).toHaveClass('is-live')
    expect(screen.queryByText(/coverage unknown/i)).not.toBeInTheDocument()
    const quietNote = screen.getByText('3 sources do not report health')
    expect(quietNote).toHaveAttribute('title', 'Deployments, Version tags, CI runs')
    expect(quietNote).toHaveAttribute('aria-label', '3 sources do not report health: Deployments, Version tags, CI runs')
    expect(first.container.querySelector('.ev-banner')).not.toBeInTheDocument()

    // 2. Coverage unknown for another reason (no silent sources) still shows "Live · coverage unknown"
    cleanup()
    render(
      <StaticEventerMonitor
        snapshot={{
          ...bundle.snapshot,
          coverage: {
            ...bundle.snapshot.coverage,
            status: 'unknown',
            sources: [],
          },
        }}
      />,
    )
    expect(screen.getByText('Live · coverage unknown')).toHaveClass('is-warn')

    // 3. Stale/partial/unavailable source shows plain banner text with raw source id omitted and raw reason only in title
    cleanup()
    const third = render(
      <StaticEventerMonitor
        snapshot={{
          ...bundle.snapshot,
          coverage: {
            ...bundle.snapshot.coverage,
            status: 'partial',
            sources: [...bundle.snapshot.coverage.sources, alarmSource],
          },
        }}
      />,
    )
    const banner = third.container.querySelector('.ev-banner') as HTMLElement
    const localTime = new Date(alarmSource.last_success_at).toLocaleTimeString('en-US', {
      hourCycle: 'h23',
      timeZoneName: 'short',
    })
    const expectedSummary = `Release status is not available since ${localTime}`
    expect(banner).toHaveTextContent(expectedSummary)
    expect(banner.textContent).not.toContain('github:demo-release-state')
    expect(banner.textContent).not.toContain('ECONNREFUSED release host')
    expect(within(banner).getByText(expectedSummary)).toHaveAttribute(
      'title',
      'ECONNREFUSED release host',
    )

    cleanup()
    const okWithoutAccounting = bundle.snapshot.coverage.sources.slice(0, 2).map(s => ({
      ...s,
      health: 'ok' as const,
      journal_accounting: null,
    }))
    const sources = [...okWithoutAccounting, ...silentSources]
    const { gaps } = reconcileJournalAccounting(sources, 0, bundle.snapshot.server_time)
    const mixed = render(
      <StaticEventerMonitor
        snapshot={{
          ...bundle.snapshot,
          coverage: {
            ...bundle.snapshot.coverage,
            status: 'coverage_gap', gaps, sources,
          },
        }}
      />,
    )
    expect(screen.getByText('Live')).toHaveClass('is-live')
    expect(screen.queryByText(/coverage unknown/i)).not.toBeInTheDocument()
    expect(screen.getByText('3 sources do not report health')).toHaveAttribute('title', 'Deployments, Version tags, CI runs')
    expect(mixed.container.querySelector('.ev-banner')).toBeNull()

    // 5. One source unknown with an earlier success still shows yellow "Live · coverage unknown"
    cleanup()
    render(
      <StaticEventerMonitor
        snapshot={{
          ...bundle.snapshot,
          coverage: {
            ...bundle.snapshot.coverage,
            status: 'unknown',
            sources: [
              ...okWithoutAccounting,
              {
                ...silentSources[0]!,
                last_success_at: '2026-10-15T13:55:00Z',
              },
            ],
          },
        }}
      />,
    )
    expect(screen.getByText('Live · coverage unknown')).toHaveClass('is-warn')
  })

  it('shows a readable published event name with a space in the sender', () => {
    const rawType = 'mate.Some%20Mate.work-milestone.v1'
    const readable = 'Some Mate: work milestone'
    const base = bundle.snapshot.recent_history.find(entry => entry.event?.kind === 'fact')!
    if (base.event?.kind !== 'fact') throw new Error('Expected a fact fixture')
    const snapshot: EventerSnapshot = {
      ...bundle.snapshot,
      recent_history: [{
        ...base,
        event: {
          ...base.event,
          event_id: 'evt-published-space',
          source_id: 'publish:mate.Some%20Mate.work-milestone.v1:fixture:facts',
          family: 'team',
          event_type: rawType,
          subject: { type: 'publisher', id: `${rawType}:fixture` },
          summary: rawType,
        },
      }],
    }
    const { container } = render(<StaticEventerMonitor snapshot={snapshot} />)
    expect(container.querySelector('.ev-ev-title')?.textContent).toBe(readable)
    expect(container.querySelector('.ev-what')?.textContent).toBe(readable)
    fireEvent.click(screen.getByRole('button', { name: `Replay event ${readable}` }))
    expect(container.querySelector('.ev-headline-text')?.textContent).toBe(readable)
    const detail = container.querySelector('.ev-detail') as HTMLElement
    expect(within(detail).getByText(readable)).toBeInTheDocument()
    expect(within(detail).getByText(`evt-published-space · ${rawType}`)).toBeInTheDocument()
  })

  it('shows a readable name for a published state whose summary is still the raw type', () => {
    const rawType = 'mate.Some%20Mate.work-milestone.v1'
    const readable = 'Some Mate: work milestone'
    const base = bundle.snapshot.recent_history.find(entry => entry.event?.kind === 'state')!
    if (base.event?.kind !== 'state') throw new Error('Expected a state fixture')
    const snapshot: EventerSnapshot = {
      ...bundle.snapshot,
      recent_history: [{ ...base, event: { ...base.event, event_id: 'evt-published-state', family: 'team', topic: `${rawType}:fixture`, summary: rawType } }],
    }
    const { container } = render(<StaticEventerMonitor snapshot={snapshot} />)
    expect(container.querySelector('.ev-ev-title')?.textContent).toBe(readable)
    expect(container.querySelector('.ev-what')?.textContent).toBe(readable)
    fireEvent.click(screen.getByRole('button', { name: `Replay event ${readable}` }))
    expect(container.querySelector('.ev-headline-text')?.textContent).toBe(readable)
    expect(within(container.querySelector('.ev-detail') as HTMLElement).getByText(`evt-published-state · ${rawType}:fixture`)).toBeInTheDocument()
  })

  it.each(['no_match', 'unknown'] as const)('shows the receiver for a %s timeout in the picture and log', result => {
    const base = bundle.snapshot.recent_history[1]!
    if (base.event?.kind !== 'fact') throw new Error('Expected a fact in the replay fixture')
    const delivery = { ...bundle.snapshot.deliveries[0]!, cause: 'timeout' as const, match_event_id: null }
    const snapshot: EventerSnapshot = {
      ...bundle.snapshot,
      deliveries: [delivery],
      recent_history: [{
        ...base,
        event: { ...base.event, source_id: 'eventer:timer', family: 'timer', event_type: 'timer.deadline_missed', summary: 'Deploy deadline' },
        evaluation_status: result === 'unknown' ? 'partial_coverage' : 'complete',
        outcome_summary: result,
        outcomes: [{ ...base.outcomes[0]!, result, reason: 'Deadline passed', satisfied_parts: [] }],
      }],
    }
    const { container } = render(<StaticEventerMonitor snapshot={snapshot} />)
    for (const selector of ['.ev-ev-route', '.ev-verdict']) {
      const label = container.querySelector(selector)?.textContent
      expect(label).toContain('time ran out')
      expect(label).toContain(delivery.recipient.display_name)
      expect(label).not.toMatch(/match/i)
    }
  })

  it('shows a due reminder in the picture (event, listener, card, receiver) and in the log with time, label and receiver', () => {
    const dueAt = '2026-10-15T14:04:30.000Z'
    const observedAt = '2026-10-15T14:04:31.000Z'
    const baseCard = bundle.snapshot.cards[0]!
    const baseTarget = bundle.snapshot.targets[0]!
    const reminderListener = {
      ...bundle.snapshot.listeners[0]!,
      listener_id: 'sub-reminder-ui',
      revision: 1,
      family: 'timer' as const,
      label: 'Check reminder UI',
      condition: { type: 'date_time' as const, at: dueAt, timezone: 'UTC', mode: 'at' as const },
      lifetime: { kind: 'once' as const },
      status: 'matched' as const,
      status_reason: `Timer fired: Scheduled time ${dueAt} (UTC) reached`,
      action: { kind: 'wake_me' as const, target_id: baseTarget.target_id, message: 'Check reminder UI' },
      card_binding: { card_id: baseCard.card_id, card_key: baseCard.card_key, wait_generation: 'wg-rem' },
      partial_state: null,
    }
    const reminderDelivery = {
      ...bundle.snapshot.deliveries[0]!,
      delivery_id: 'del-reminder-ui',
      listener_id: reminderListener.listener_id,
      listener_revision: 1,
      cause: 'match' as const,
      match_event_id: `timer:${reminderListener.listener_id}:1:${dueAt}`,
      card_id: baseCard.card_id,
      card_key: baseCard.card_key,
      recipient: baseTarget,
    }
    const reminderEntry = {
      cursor: 'ev:seq:50',
      sequence: 50,
      recorded_at: observedAt,
      kind: 'fact' as const,
      event: {
        kind: 'fact' as const,
        event_id: reminderDelivery.match_event_id,
        source_id: 'eventer:timer',
        environment: 'prod' as const,
        family: 'timer' as const,
        event_type: 'timer.fired',
        subject: { type: 'listener', id: reminderListener.listener_id },
        observed_at: observedAt,
        occurred_at: dueAt,
        timing_honesty: 'source_occurred' as const,
        summary: reminderListener.label,
        evidence_pointer: null,
      },
      evaluation_status: 'complete' as const,
      outcome_summary: 'matched' as const,
      outcomes: [{
        listener_id: reminderListener.listener_id,
        listener_revision: 1,
        result: 'matched' as const,
        reason: reminderListener.status_reason,
        satisfied_parts: ['date_time'],
        pending_parts: [],
        card_key: baseCard.card_key,
        delivery_id: reminderDelivery.delivery_id,
      }],
      affected_card_keys: [baseCard.card_key],
      delivery_ids: [reminderDelivery.delivery_id],
      gap: null,
    }
    const snapshot: EventerSnapshot = {
      ...bundle.snapshot,
      snapshot_watermark: { ...bundle.snapshot.snapshot_watermark, cursor: 'ev:seq:50', sequence: 50 },
      listeners: [reminderListener],
      cards: [{ ...baseCard, listener_ids: [reminderListener.listener_id] }],
      targets: [baseTarget],
      deliveries: [reminderDelivery],
      recent_history: [reminderEntry],
    }

    const { container } = render(<StaticEventerMonitor snapshot={snapshot} />)
    expect(container.querySelector('[data-node-key="event:ev:seq:50"]')).toBeInTheDocument()
    expect(container.querySelector(`[data-node-key="listener:${reminderListener.listener_id}"]`)).toBeInTheDocument()
    expect(container.querySelector(`[data-node-key="card:${baseCard.card_id}"]`)).toBeInTheDocument()
    expect(container.querySelector(`[data-node-key="target:${baseTarget.target_id}"]`)).toBeInTheDocument()

    const logRow = container.querySelector('.ev-entry') as HTMLElement
    expect(logRow.querySelector('.ev-when')?.textContent).toBe(formatMonitorTime(dueAt, Date.now()))
    expect(logRow.querySelector('.ev-family')?.textContent).toBe('Timer')
    expect(logRow.querySelector('.ev-what')?.textContent).toBe('Check reminder UI')
    expect(logRow.querySelector('.ev-verdict')?.textContent).toContain(`${baseCard.card_key} → ${baseTarget.display_name}`)
  })
})
