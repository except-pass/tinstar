import { afterEach, describe, expect, it, vi } from 'vitest'
import { tinsnipsSelectionRequestSchema } from '../../src/shared/tinsnipsApi'
import { UnknownOutcome } from '../../src/tinsnips/review/client'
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

it('says there is no connection when a queue read never arrives, and nothing about an action', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => {
    throw new TypeError('Failed to fetch')
  }))
  await expect(new LiveTinSnipsClient().loadQueue()).rejects.toThrow('No connection. The review page could not be read. Try again.')
}, 15_000)

it('reports a lost skip without resending when its operation is unknown', async () => {
  let writes = 0
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/operation/')) {
      return new Response(JSON.stringify({ ok: false, error: { message: 'Operation not found' } }), { status: 404 })
    }
    writes++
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
  })).rejects.toThrow('No answer. It may have been saved. Check the card before trying again.')
  expect(writes).toBe(1)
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

/** A server that accepts one card every eight seconds. `offline` cuts the connection in between. */
function slowServer(count: number, lost: { answer: boolean; from?: number; to?: number; known?: boolean; restartAt?: number; msPerCard?: number }) {
  const keys = Array.from({ length: count }, (_, index) => `DEMO-${301 + index}`)
  const posts: string[] = []
  let begun = 0
  const started = Date.now()
  const operation = (done: number) => ({ ...TINSNIPS_API_FIXTURE_V1.operation, operation_id: 'op-long', approval: null, reconciled: done === count,
    items: keys.map((key, index) => ({ card_key: key, card_title: 'Sample ' + key, result: index < done ? 'accepted' : 'uncertain',
      reason: null, receipt: null, destination: 'Done', read_back_at: null })) })
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const at = Date.now() - started
    if (url.includes('/selection')) return Response.json({ ok: true, data: { ...TINSNIPS_API_FIXTURE_V1.selection, scope: 'isolated', snapshot_id: 'snap',
      items: keys.map(key => ({ ...TINSNIPS_API_FIXTURE_V1.selection.items[0], card_key: key, packet_version: 'v', verdict_at: null, question: null, destination: 'Done' })),
      destinations: keys.map(key => ({ card_key: key, verb: 'Accept Final', destination: 'Done' })) } })
    if (url.includes('/approve') || url.includes('/skip')) {
      posts.push(String(init?.body))
      begun = Date.now()
      if (lost.answer) throw new TypeError('Failed to fetch')
      return new Promise<Response>(() => {})
    }
    if (at >= (lost.from ?? Infinity) && at < (lost.to ?? Infinity)) throw new TypeError('Failed to fetch')
    if (lost.known === false) return Response.json({ ok: false, error: { message: 'Operation not found' } }, { status: 404 })
    const restarted = at >= (lost.restartAt ?? Infinity)
    const done = Math.min(count, Math.floor(((restarted ? started + lost.restartAt! : Date.now()) - begun) / (lost.msPerCard ?? 8000)))
    return Response.json({ ok: true, data: { ...operation(done), ...(restarted || done === count ? {} : { working: true }) } })
  }))
  const items = keys.map(id => ({ id, destination: 'Done', packetVersion: 'v', verdictAt: null, ownerQuestion: null }))
  return { items, posts, intent: { selectionOperationId: 'op-long-select-' + Math.random(), approveOperationId: 'op-long' } }
}

describe('a long acceptance', () => {
  afterEach(() => { vi.useRealTimers() })

  it.each([
    ['the answer is lost', { answer: true }],
    ['the answer never comes', { answer: false }],
    ['the connection is gone for 20 seconds', { answer: true, from: 30_000, to: 50_000 }],
  ])('follows 11 cards for 90 seconds and sends one request when %s', async (_name, lost) => {
    vi.useFakeTimers()
    const { items, posts, intent } = slowServer(11, lost)
    const seen: Array<{ done: number; lost: boolean }> = []
    const result = new LiveTinSnipsClient('isolated').approve(items, 'snap', intent, 'topic', progress => seen.push(progress))
    await vi.advanceTimersByTimeAsync(95_000)
    expect((await result).map(item => item.result)).toEqual(Array(11).fill('accepted'))
    expect(posts).toHaveLength(1)
    expect(seen.map(item => item.done)).toEqual([...seen.map(item => item.done)].sort((a, b) => a - b))
    // While the connection is gone some steps are not seen.
    expect(new Set(seen.map(item => item.done)).size).toBeGreaterThanOrEqual('from' in lost ? 8 : 11)
    expect(seen.some(item => item.lost)).toBe('from' in lost)
  })

  it.each([
    ['the server needs five minutes for one card', { answer: true, msPerCard: 300_000 }, 610_000],
    ['the phone had no connection for ten minutes', { answer: true, from: 2_000, to: 600_000 }, 605_000],
  ])('keeps following when %s', async (_name, lost, after) => {
    vi.useFakeTimers()
    const { items, posts, intent } = slowServer(2, lost)
    const result = new LiveTinSnipsClient('isolated').approve(items, 'snap', intent, 'topic', () => {})
    await vi.advanceTimersByTimeAsync(after)
    expect((await result).map(item => item.result)).toEqual(['accepted', 'accepted'])
    expect(posts).toHaveLength(1)
  })

  it('ends and names the open cards when the server does not work on it any more', async () => {
    vi.useFakeTimers()
    const items = slowServer(3, { answer: true, restartAt: 9_000 })
    const result = new LiveTinSnipsClient('isolated').approve(items.items, 'snap', items.intent, 'topic', () => {})
    await vi.advanceTimersByTimeAsync(12_000)
    expect((await result).map(item => item.result)).toEqual(['accepted', 'uncertain', 'uncertain'])
    expect(items.posts).toHaveLength(1)
  })

  it('follows a skip and a stored acceptance in the same way', async () => {
    vi.useFakeTimers()
    const { posts } = slowServer(1, { answer: true, from: 0, to: 120_000, msPerCard: 1 })
    const lost: boolean[] = []
    const skip = new LiveTinSnipsClient('isolated').skip({ cardId: 'DEMO-301', reviewCycleId: 'rc', packetVersion: 'v', path: 'later', note: null, operationId: 'op-long' },
      progress => lost.push(progress.lost))
    const follow = new LiveTinSnipsClient('isolated').followOperation('op-long', () => {})
    await vi.advanceTimersByTimeAsync(122_000)
    expect((await skip).id).toBe('DEMO-301')
    expect((await follow)!.map(item => item.result)).toEqual(['accepted'])
    expect(lost.length).toBeGreaterThan(100)
    expect(posts).toHaveLength(1)
  })

  it('answers null when the server does not know the stored acceptance', async () => {
    slowServer(2, { answer: true, known: false })
    expect(await new LiveTinSnipsClient('isolated').followOperation('op-long', () => {})).toBeNull()
  })
})

it('says that nothing was changed only when the action was never sent', async () => {
  const line = { online: false }
  vi.stubGlobal('navigator', { get onLine() { return line.online } })
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    if (String(input).includes('/operation/')) return Response.json({ ok: false, error: { message: 'Operation not found' } }, { status: 404 })
    throw new TypeError('Failed to fetch')
  }))
  const input = { cardId: 'DEMO-201', reviewCycleId: 'rc', packetVersion: 'pkt', path: 'later' as const, note: null, operationId: 'op-never-sent' }
  const client = new LiveTinSnipsClient('isolated')
  await expect(client.skip(input)).rejects.toThrow('Nothing was changed.')
  line.online = true
  await expect(client.skip(input)).rejects.toThrow('It may have been saved.')
  line.online = false
  await expect(client.skip(input)).rejects.toThrow('It may have been saved.')
})

it.each([
  [403, 'Owner access changed.'],
  [400, 'The request is not valid'],
])('ends the wait when the server answers %i, and says that the change may have arrived', async (status, message) => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ok: false, error: { message } }, { status })))
  await expect(new LiveTinSnipsClient('isolated').followOperation('op-refused', () => {}))
    .rejects.toThrow(`${message} It may have been saved. Check the card before trying again.`)
})

it('looks again after a temporary server error', async () => {
  vi.useFakeTimers()
  try {
    let looks = 0
    vi.stubGlobal('fetch', vi.fn(async () => ++looks < 3
      ? Response.json({ ok: false, error: { message: 'Busy' } }, { status: 503 })
      : Response.json({ ok: true, data: TINSNIPS_API_FIXTURE_V1.operation })))
    const lost: boolean[] = []
    const found = new LiveTinSnipsClient('isolated').followOperation('op-busy', progress => lost.push(progress.lost))
    await vi.advanceTimersByTimeAsync(2_100)
    expect(await found).not.toBeNull()
    expect(lost).toEqual([true, true])
  } finally { vi.useRealTimers() }
})

describe('a lost answer to "Show it again"', () => {
  const restore = (change: Record<string, unknown> | null, rest: Record<string, unknown> = {}) => {
    const queue = structuredClone(TINSNIPS_API_FIXTURE_V1.queue)
    const card = queue.cards[0]!
    if (change) Object.assign(card, change)
    else queue.cards = queue.cards.slice(1)
    const counted = (bucket: string) => queue.cards.filter(item => item.bucket === bucket).length
    queue.counts = { needs_input: counted('needs_input'), recommended: counted('recommended'), gathering: counted('gathering') }
    Object.assign(queue, { scope: 'isolated' }, rest)
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('/restore-skip')) throw new TypeError('Failed to fetch')
      return Response.json({ ok: true, data: queue })
    }))
    return new LiveTinSnipsClient('isolated').restoreSkip(card.card_key, 'skip-1')
  }
  const key = TINSNIPS_API_FIXTURE_V1.queue.cards[0]!.card_key

  it('propagates a login refusal during lost Skip restoration', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('/restore-skip')) throw new TypeError('Failed to fetch')
      return Response.json({ ok: false, error: { code: 'OWNER_AUTH_REQUIRED', message: 'Login refused' } }, { status: 403 })
    }))
    await expect(new LiveTinSnipsClient().restoreSkip(key, 'skip-1')).rejects.toMatchObject({ status: 403, code: 'OWNER_AUTH_REQUIRED' })
  })

  it('counts as done when the card was read and has no skip mark', async () => {
    await expect(restore({ packet_version: 'v' })).resolves.toBeUndefined()
  })

  it.each([
    ['still has the mark', { packet_version: 'v', skip_id: 'skip-1' }, {}],
    ['is not read yet', { packet_version: null }, {}],
    ['could not be read', { packet_version: 'v' }, { topic_unread: [{ card_key: key, title: 'Sample' }] }],
    ['is being read again', { packet_version: 'v', topic: 'Checkout' }, { topics: [{ name: 'Checkout', cards: [], reading: { left: 1, total: 1 } }] }],
    ['is not on the list', null, {}],
  ])('is not known when the card %s', async (_name, change, rest) => {
    await expect(restore(change, rest)).rejects.toThrow('It may have been saved.')
  })
})

it('settles a timed-out approval by operation id before retrying or reporting uncertain', async () => {
  const calls: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    calls.push(url)
    if (url.includes('/selection')) {
      return Response.json({
        ok: true,
        data: {
          ...TINSNIPS_API_FIXTURE_V1.selection,
          items: TINSNIPS_API_FIXTURE_V1.selection.items.slice(0, 1),
          destinations: TINSNIPS_API_FIXTURE_V1.selection.destinations.slice(0, 1),
        },
      })
    }
    if (url.includes('/approve')) {
      return Response.json({ ok: false, error: { message: 'Gateway timeout' } }, { status: 504 })
    }
    if (url.includes('/operation/op-approve-timeout')) {
      return Response.json({ ok: true, data: { ...TINSNIPS_API_FIXTURE_V1.operation, operation_id: 'op-approve-timeout' } })
    }
    throw new Error(`unexpected ${url}`)
  }))
  const receipts = await new LiveTinSnipsClient('isolated').approve(
    [{ id: 'DEMO-202', destination: 'Done', packetVersion: 'pkt-demo-202-1', verdictAt: '2026-12-22T14:50:00Z', ownerQuestion: null }],
    'snap-demo-1',
    { selectionOperationId: 'op-select-timeout', approveOperationId: 'op-approve-timeout' },
    'single',
  )
  expect(calls.filter(c => c.includes('/approve'))).toHaveLength(1)
  expect(calls.some(c => c.includes('/operation/op-approve-timeout'))).toBe(true)
  expect(receipts[0]?.result).toBe('accepted')
})

it('reports may-have-arrived when an approve AbortError cannot be settled by operation id', async () => {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/selection')) {
      return Response.json({
        ok: true,
        data: {
          ...TINSNIPS_API_FIXTURE_V1.selection,
          items: TINSNIPS_API_FIXTURE_V1.selection.items.slice(0, 1),
          destinations: TINSNIPS_API_FIXTURE_V1.selection.destinations.slice(0, 1),
        },
      })
    }
    if (url.includes('/approve')) throw new DOMException('Aborted', 'TimeoutError')
    if (url.includes('/operation/')) return Response.json({ ok: false, error: { message: 'Operation not found' } }, { status: 404 })
    throw new Error(`unexpected ${url}`)
  }))
  await expect(new LiveTinSnipsClient('isolated').approve(
    [{ id: 'DEMO-202', destination: 'Done', packetVersion: 'pkt-demo-202-1', verdictAt: '2026-12-22T14:50:00Z', ownerQuestion: null }],
    'snap-demo-1',
    { selectionOperationId: 'op-select-abort', approveOperationId: 'op-approve-abort' },
    'single',
  )).rejects.toBeInstanceOf(UnknownOutcome)
})

it('does not wait for a slow HEAD count lookup before fetching the queue', async () => {
  const onCount = vi.fn()
  vi.stubGlobal('fetch', vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === 'HEAD') return new Promise<Response>(() => {})
    return Response.json({ ok: true, data: TINSNIPS_API_FIXTURE_V1.queue })
  }))
  const started = Date.now()
  const queue = await new LiveTinSnipsClient('isolated').loadQueue(onCount)
  expect(Date.now() - started).toBeLessThan(200)
  expect(queue.cards.length).toBeGreaterThan(0)
  expect(onCount).not.toHaveBeenCalled()
})

it('keeps valid batch items and returns refused cards by name when part of a batch changed', async () => {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/selection')) {
      return Response.json({
        ok: true,
        data: {
          ...TINSNIPS_API_FIXTURE_V1.selection,
          purpose: 'batch',
          refused: [{ card_key: 'DEMO-203', card_title: 'Second card', reason: 'DEMO-203: Changed' }],
          items: TINSNIPS_API_FIXTURE_V1.selection.items.slice(0, 1),
          destinations: TINSNIPS_API_FIXTURE_V1.selection.destinations.slice(0, 1),
        },
      })
    }
    if (url.includes('/approve')) {
      return Response.json({
        ok: true,
        data: {
          ...TINSNIPS_API_FIXTURE_V1.operation,
          items: TINSNIPS_API_FIXTURE_V1.operation.items.slice(0, 1),
        },
      })
    }
    throw new Error(`unexpected ${url}`)
  }))
  const receipts = await new LiveTinSnipsClient('isolated').approve(
    [
      { id: 'DEMO-202', destination: 'Done', packetVersion: 'pkt-demo-202-1', verdictAt: '2026-12-22T14:50:00Z', ownerQuestion: null },
      { id: 'DEMO-203', destination: 'Waiting for Prod Release', packetVersion: 'pkt-demo-203-1', verdictAt: '2026-12-22T14:55:00Z', ownerQuestion: null },
    ],
    'snap-demo-1',
    { selectionOperationId: 'op-sel-batch', approveOperationId: 'op-app-batch' },
    'batch',
  )
  expect(receipts.map(item => [item.id, item.result])).toEqual([['DEMO-202', 'accepted']])
})
