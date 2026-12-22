import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fixtureBundle from '../../shared/eventer.fixture.json'
import {
  eventerReplayFixtureBundleSchema,
  type EventerCardWait,
  type EventerDelta,
  type EventerSnapshot,
} from '../../shared/eventer'
import { apiFetch } from '../../apiClient'
import { EventerMonitor } from '../EventerMonitor'
import { parseSseBuffer, useEventerFeed } from '../client'
import {
  applySnapshot,
  createInitialMonitorState,
  LOG_PAGE_SIZE,
  MAX_GROUP_VISIBLE_ITEMS,
  MAX_RETAINED_EVENTS,
  STALE_FEED_TIMEOUT_MS,
} from '../store'

function StaticEventerMonitor({ snapshot }: { snapshot: EventerSnapshot }) {
  const feed = useEventerFeed(applySnapshot(createInitialMonitorState(), snapshot, Date.now()).state, false)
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

  it('catches up via history on delta cursor mismatch, rebuilds on expired_cursor, and recovers from stale 45s timeout', async () => {
    const outOfOrderDelta: EventerDelta = {
      ...bundle.deltas[0]!,
      previous_cursor: 'ev:seq:999',
      cursor: 'ev:seq:1000',
      sequence: 1000,
    }
    vi.mocked(apiFetch)
      .mockResolvedValueOnce(jsonResponse(bundle.snapshot))
      // Stream 1 delivers an out-of-order delta -> triggers history catch-up
      .mockResolvedValueOnce(sseResponse([`event: delta\ndata: ${JSON.stringify(outOfOrderDelta)}\n\n`]))
      // History catch-up returns expired_cursor -> triggers fresh snapshot rebuild
      .mockResolvedValueOnce(jsonResponse(bundle.resume_examples[2]))
      // Fresh snapshot rebuild
      .mockResolvedValueOnce(jsonResponse(bundle.snapshot))
      // Stream 2 opens and goes silent -> triggers 45s stale timeout
      .mockResolvedValueOnce(sseResponse([], true))
      // Catch-up after stale -> returns ok resume example (ev:seq:7)
      .mockResolvedValueOnce(jsonResponse(bundle.resume_examples[0]))
      // Stream 3 stays open with comment heartbeat
      .mockResolvedValueOnce(sseResponse([': keepalive\n\n'], true))

    render(<EventerMonitor />)
    await flushMicrotasks(12)

    // Expired cursor retention notice was applied and fresh snapshot rebuilt
    expect(screen.getByText('6 events · 2 unmatched')).toBeInTheDocument()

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

  it('preserves user scroll position when scrolling away and jumps to latest on click', async () => {
    let pushDelta!: (d: string) => void
    const encoder = new TextEncoder()
    const stream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        pushDelta = text => ctrl.enqueue(encoder.encode(text))
      },
    })
    vi.mocked(apiFetch)
      .mockResolvedValueOnce(jsonResponse(bundle.snapshot))
      .mockResolvedValueOnce(new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }))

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

    pushDelta(`event: delta\ndata: ${JSON.stringify(bundle.deltas[0])}\n\n`)
    await flushMicrotasks()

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
})
