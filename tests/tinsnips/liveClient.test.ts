import { afterEach, describe, expect, it, vi } from 'vitest'
import { tinsnipsSelectionRequestSchema } from '../../src/shared/tinsnipsApi'
import { LiveTinSnipsClient } from '../../src/tinsnips/review/liveClient'
import { TINSNIPS_API_FIXTURE_V1 } from '../../src/shared/tinsnipsApi.fixture'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('TinSnips live client', () => {

  it('loads the queue from the same origin with the UI header', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toContain('/api/tinsnips/queue?scope=live')
      expect((init?.headers as Record<string, string>)['X-Tinstar-UI']).toBe('1')
      return new Response(JSON.stringify({ ok: true, data: { ...TINSNIPS_API_FIXTURE_V1.queue, scope: 'live', cards: TINSNIPS_API_FIXTURE_V1.queue.cards.map((card) => ({ ...card, record_kind: 'live', record_label: null })) } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    const queue = await new LiveTinSnipsClient().loadQueue()
    expect(queue.sample).toBe(false)
    expect(queue.counts.recommended).toBe(TINSNIPS_API_FIXTURE_V1.queue.counts.recommended)
  })

  it('replays approval after a lost approval answer and reuses the same ids', async () => {
    const calls: string[] = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      calls.push(`${init?.method ?? 'GET'} ${url}`)
      if (url.includes('/selection')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { purpose?: string; items?: Array<{ card_key: string; packet_version: string }> }
        expect(tinsnipsSelectionRequestSchema.parse(body).scope).toBe('isolated')
        expect(body.purpose).toBe('single')
        expect(body.items).toEqual([{ card_key: 'DEMO-202', packet_version: 'pkt-demo-202-1', verdict_at: '2026-12-22T14:50:00Z', question: null }])
        return new Response(JSON.stringify({ ok: true, data: { ...TINSNIPS_API_FIXTURE_V1.selection, items: TINSNIPS_API_FIXTURE_V1.selection.items.slice(0, 1), destinations: TINSNIPS_API_FIXTURE_V1.selection.destinations.slice(0, 1) } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (url.includes('/approve')) {
        expect(JSON.parse(String(init?.body)).operation_id).toBe('op-approve-1')
        if (calls.filter(call => call.includes('/approve')).length === 1) return Response.json({ ok: true, data: {} })
        return new Response(JSON.stringify({ ok: true, data: TINSNIPS_API_FIXTURE_V1.operation }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (url.includes('/operation/op-approve-1')) {
        return new Response(JSON.stringify({ ok: false, error: { message: 'Operation not found' } }), { status: 404 })
      }
      throw new Error(`unexpected ${url}`)
    })
    vi.stubGlobal('fetch', fetchMock)
    const receipts = await new LiveTinSnipsClient('isolated').approve(
      [{ id: 'DEMO-202', destination: 'Done', packetVersion: 'pkt-demo-202-1', verdictAt: '2026-12-22T14:50:00Z', ownerQuestion: null }],
      'snap-demo-1',
      {
        selectionOperationId: 'op-select-1',
        approveOperationId: 'op-approve-1',
      },
      'single',
    )
    expect(calls).toHaveLength(4)
    expect(calls.filter((call) => call.includes('/approve')).length).toBe(2)
    expect(calls.some((call) => call.includes('/operation/op-approve-1'))).toBe(true)
    expect(receipts[0]?.result).toBe('accepted')
    expect(receipts[0]?.destination).toBe('Done')
  })

  it('never confirms a frozen selection with extra cards', async () => {
    const request = vi.fn(async () => Response.json({ ok: true, data: TINSNIPS_API_FIXTURE_V1.selection }))
    vi.stubGlobal('fetch', request)
    await expect(new LiveTinSnipsClient('isolated').approve(
      [{ id: 'DEMO-202', destination: 'Done', packetVersion: 'pkt-demo-202-1', verdictAt: '2026-12-22T14:50:00Z', ownerQuestion: null }],
      'snap-demo-1', { selectionOperationId: 'select-demo', approveOperationId: 'approve-demo' }, 'batch',
    )).rejects.toThrow('selection changed')
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('reads the count once before the initial scoped queue and skips HEAD on reload', async () => {
    const count = vi.fn()
    const request = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => init?.method === 'HEAD'
      ? new Response(null, { headers: { 'X-TinSnips-Count': '12' } })
      : Response.json({ ok: true, data: TINSNIPS_API_FIXTURE_V1.queue }))
    vi.stubGlobal('fetch', request)
    const client = new LiveTinSnipsClient('isolated')
    await client.loadQueue(count)
    await client.loadQueue()
    expect(count).toHaveBeenCalledWith(12)
    expect(request.mock.calls.map(([url, init]) => [url, init?.method ?? 'GET'])).toEqual([
      ['/api/tinsnips/queue?scope=isolated&progress=1', 'HEAD'],
      ['/api/tinsnips/queue?scope=isolated', 'GET'],
      ['/api/tinsnips/queue?scope=isolated', 'GET'],
    ])
  })

  it('refuses isolated answers on a plain live page', async () => {
    const client = new LiveTinSnipsClient()
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(Response.json({ ok: true, data: TINSNIPS_API_FIXTURE_V1.queue }))
      .mockResolvedValueOnce(Response.json({ ok: true, data: TINSNIPS_API_FIXTURE_V1.cards[0] })))
    await expect(client.loadQueue()).rejects.toThrow('wrong record set')
    await expect(client.loadCard('DEMO-201')).rejects.toThrow('different record set')
    expect(client.sample).toBe(false)
  })
})

it('retries a lost queue read and never says the server answer was lost', async () => {
  let calls = 0
  vi.stubGlobal('fetch', vi.fn(async () => {
    calls++
    if (calls < 3) throw new TypeError('Failed to fetch')
    return Response.json({ ok: true, data: { ...TINSNIPS_API_FIXTURE_V1.queue, scope: 'live',
      cards: TINSNIPS_API_FIXTURE_V1.queue.cards.map(card => ({ ...card, record_kind: 'live', record_label: null })) } })
  }))
  const queue = await new LiveTinSnipsClient().loadQueue()
  expect(queue.cards.length).toBeGreaterThan(0)
  expect(calls).toBe(3)
})

it('says there is no connection when a queue read never arrives', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => {
    throw new TypeError('Failed to fetch')
  }))
  await expect(new LiveTinSnipsClient().loadQueue()).rejects.toThrow('No connection. Nothing was changed. Try again.')
}, 15_000)

it('says it is checking a write that may have arrived', async () => {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/operation/')) {
      return new Response(JSON.stringify({ ok: false, error: { message: 'Operation not found' } }), { status: 404 })
    }
    throw new TypeError('Failed to fetch')
  }))
  await expect(new LiveTinSnipsClient('isolated').skip({
    cardId: 'DEMO-201',
    reviewCycleId: 'rc-demo-201',
    textVersion: 'text-1',
    resultVersion: 'result-1',
    verdictAt: '2026-12-22T14:50:00Z',
    commentMarks: [],
    packetVersion: 'pkt-demo-201-1',
    path: 'later',
    note: null,
    operationId: 'op-skip-lost',
  })).rejects.toThrow('No answer. Checking whether it was saved.')
})

it('treats a selection conflict as a changed card without confirming', async () => {
  const request = vi.fn(async () => new Response(null, { status: 409 }))
  vi.stubGlobal('fetch', request)
  await expect(new LiveTinSnipsClient('isolated').approve(
    [{ id: 'DEMO-202', destination: 'Done', packetVersion: 'pkt-demo-202-1', verdictAt: '2026-12-22T14:50:00Z', ownerQuestion: null }],
    'snap-demo-1', { selectionOperationId: 'select-demo', approveOperationId: 'approve-demo' }, 'single',
  )).rejects.toThrow('selection changed')
  expect(request).toHaveBeenCalledTimes(1)
})
