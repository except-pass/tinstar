import { afterEach, describe, expect, it, vi } from 'vitest'
import { LiveTinSnipsClient } from '../../src/tinsnips/review/liveClient'
import { TINSNIPS_API_FIXTURE_V1 } from '../../src/shared/tinsnipsApi.fixture'

describe('TinSnips live client', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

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
})
