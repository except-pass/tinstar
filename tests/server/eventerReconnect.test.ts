import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { apiFetch } from '../../src/apiClient'
import { EventerFeedController } from '../../src/eventer/client'
import { applySnapshot, createInitialMonitorState, formatEntryVerdict } from '../../src/eventer/store'
import fixture from '../../src/shared/eventer.fixture.json'
import { eventerCardWaitSchema } from '../../src/shared/eventer'
import { EventerStore } from '../../src/server/eventer/store'

vi.mock('../../src/apiClient', () => ({ apiFetch: vi.fn() }))

describe('Eventer monitor reconnect against persisted feed changes', () => {
  let dir: string
  let store: EventerStore
  let feed: EventerFeedController

  beforeEach(() => {
    vi.useFakeTimers()
    dir = mkdtempSync(join(tmpdir(), 'eventer-reconnect-'))
    store = new EventerStore({ configRoot: dir })
    const recipient = { kind: 'bot' as const, target_id: 'bot:sink', bot_id: 'sink', route: 'updates', display_name: 'Sink' }
    store.registerWatch({
      operation_id: 'watch', label: 'Job finished',
      condition: { type: 'next_occurrence', family: 'ci', event_type: 'job.done', filters: [] },
      lifetime: { kind: 'until_cancelled' },
      action: { kind: 'notify', target_id: recipient.target_id, message: 'Job finished' },
      caller: { id: 'test', kind: 'mate', verification: 'proven' },
      target: { recipient },
    })
    const time = new Date().toISOString()
    store.upsertSourceHealth({
      source_id: 'ci:jobs', provider: 'ci', family: 'ci', health: 'ok', reason: null,
      last_observed_at: time, last_success_at: time, fresh_until: null, journal_accounting: null,
    })
    feed = new EventerFeedController()
    vi.mocked(apiFetch).mockReset().mockImplementation(async (path, init) => {
      const [route, query] = path.split('?')
      const after = new URLSearchParams(query).get('after')!
      if (route?.endsWith('/snapshot')) return Response.json({ ok: true, data: store.getSnapshot() })
      if (route?.endsWith('/history')) return Response.json({ ok: true, data: store.getHistory({ after }) })
      const cursor = new Headers(init?.headers).get('Last-Event-ID') ?? after
      const batch = store.getDeltasAfter(cursor)
      const frames = batch.ok
        ? batch.deltas.map(delta => `event: delta\ndata: ${JSON.stringify(delta)}\n\n`).join('')
        : `event: resume\ndata: ${JSON.stringify(batch.resume)}\n\n`
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(frames || ': keepalive\n\n'))
        },
      }))
    })
  })

  afterEach(() => {
    feed.stop()
    store.close()
    rmSync(dir, { recursive: true, force: true })
    vi.useRealTimers()
  })

  function ingest(id: string, eventType: string) {
    const time = new Date().toISOString()
    return store.ingestFact({
      kind: 'fact', event_id: id, source_id: 'ci:jobs', environment: 'fixture', family: 'ci',
      event_type: eventType, subject: { type: 'job', id }, observed_at: time, occurred_at: time,
      timing_honesty: 'source_occurred', summary: id, evidence_pointer: null,
    })
  }

  async function disconnect() {
    vi.mocked(apiFetch)
      .mockResolvedValueOnce(Response.json({ ok: true, data: store.getSnapshot() }))
      .mockResolvedValueOnce(new Response(''))
    feed.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(feed.getState().status).toBe('offline')
  }

  function accept(deliveryId: string) {
    store.recordDeliveryAttempt(deliveryId, {
      outcome: 'accepted', http_status: 200, receipt_id: 'receipt', error: null, via: 'notify',
      nextStatus: 'accepted', parked_reason: null, next_attempt_at_ms: null,
    })
  }

  async function expectFreshPage(rebuild = false) {
    const cursor = feed.getState().cursor!
    const snapshot = store.getSnapshot()
    await vi.advanceTimersByTimeAsync(2000)
    const fresh = applySnapshot(createInitialMonitorState(), snapshot, Date.now()).state
    const resumed = feed.getState()
    expect(resumed.status).toBe('live')
    expect(resumed.cursor).toBe(fresh.cursor)
    expect(resumed.history).toEqual(fresh.history)
    expect(resumed.history.map(entry => formatEntryVerdict(entry, resumed)))
      .toEqual(fresh.history.map(entry => formatEntryVerdict(entry, fresh)))
    expect(resumed.deliveries).toEqual(fresh.deliveries)
    expect(resumed.listeners.map(({ listener, ended }) => ({ listener, ended }))).toEqual(fresh.listeners)
    expect(resumed.cards.map(({ card, ended }) => ({ card, ended }))).toEqual(fresh.cards)
    expect(resumed.targets).toEqual(fresh.targets)
    expect(resumed.sources).toEqual(fresh.sources)
    const requests = vi.mocked(apiFetch).mock.calls
    expect(requests.map(([path]) => path.split('?')[0]!.split('/').pop())).toEqual(
      rebuild ? ['snapshot', 'stream', 'stream', 'snapshot', 'stream'] : ['snapshot', 'stream', 'stream'],
    )
    expect(requests[2]![0]).toContain('after=' + encodeURIComponent(cursor))
    expect(new Headers(requests[2]![1]?.headers).get('Last-Event-ID')).toBe(cursor)
    expect(requests.every(([, init]) => init?.method === 'GET')).toBe(true)
    expect(store.getSnapshot().deliveries).toEqual(snapshot.deliveries)
    return resumed
  }

  it.each(['disconnect', 'store restart'])('restores acceptance between a match and a miss after %s', async reason => {
    await disconnect()
    const { deliveries } = ingest('A', 'job.done')
    accept(deliveries[0]!.delivery_id)
    ingest('B', 'job.started')
    if (reason === 'store restart') {
      store.close()
      store = new EventerStore({ configRoot: dir })
    }

    const resumed = await expectFreshPage()
    expect(formatEntryVerdict(resumed.history[0]!, resumed).text).toBe('Direct → Sink · accepted')
    expect(Object.values(resumed.deliveries)).toHaveLength(1)
    expect(Object.values(resumed.deliveries)[0]!.attempts).toHaveLength(1)
  })

  it.each(['retained', 'expired'])('updates an existing row, ended listener and board with a %s cursor', async retention => {
    const { deliveries, entry } = ingest('A', 'job.done')
    await disconnect()
    const selection = { kind: 'event', cursor: entry!.cursor, replay: true } as const
    feed.select(selection)
    if (retention === 'expired') {
      store.close()
      store = new EventerStore({ configRoot: dir, maxDeltas: 1 })
    }
    accept(deliveries[0]!.delivery_id)
    const { listener } = feed.getState().listeners[0]!
    store.cancelListener(listener.listener_id, listener.caller)
    const time = new Date().toISOString()
    store.syncBoardCards([{
      source_id: 'board:fixture', provider: 'fixture', health: 'ok', reason: null,
      last_observed_at: time, last_success_at: time, fresh_until: null, complete: true,
      cards: [eventerCardWaitSchema.parse(fixture.snapshot.cards[0])], nonWaitingStatuses: new Map(),
    }])
    ingest('B', 'job.started')

    const resumed = await expectFreshPage(retention === 'expired')
    expect(resumed.selection).toEqual(selection)
    expect(resumed.newSincePause).toBe(1)
    expect(resumed.listeners[0]!.ended).toBe(true)
    expect(resumed.deliveries[deliveries[0]!.delivery_id]!.status).toBe('accepted')
    if (retention === 'expired') expect(resumed.retentionNotice?.reason).toContain('evicted feed floor')
  })
})
