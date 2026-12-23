// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import App from '../../App'
import { workflowSaved } from '../../reconciliation/workflowSaved'

vi.mock('../../eventer/EventerMonitor', () => ({
  EventerMonitor: ({ onOpenCard }: { onOpenCard: (id: string) => void }) =>
    <button onClick={() => onOpenCard('a'.repeat(32))}>Open card</button>,
}))
vi.mock('../../reconciliation/Overview', () => ({ Overview: () => null }))

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  window.history.replaceState(null, '', '/')
})

function mount(refreshing = true, pending?: Promise<void>) {
  vi.useFakeTimers()
  window.history.replaceState(null, '', '/?view=eventer')
  const reads = { reviews: 0, releases: 0, fleet: 0, messages: 0 }
  const signals: AbortSignal[] = []
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    let data
    if (url.startsWith('/api/reconciliation/queue?view=reviews')) {
      reads.reviews++
      data = { refreshing, reviews: { items: [], complete: true } }
    } else if (url === '/api/releases') {
      reads.releases++
      data = { refreshing, pulls: [], associationsComplete: true }
    } else if (url === '/api/fleet') {
      reads.fleet++
      data = { ready: true, workers: [], attention: [], errors: [] }
    } else if (url === '/api/fleet/messages') {
      reads.messages++
      data = []
    } else return new Response(null, { status: 404 })
    if (init?.signal) signals.push(init.signal)
    await pending
    return Response.json({ ok: true, data })
  })
  vi.stubGlobal('fetch', fetch)
  render(<App />)
  return { reads, signals, fetch }
}

async function advance(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms) })
}

it('reads each background list every five minutes on Eventer even while refreshing', async () => {
  const { reads } = mount()
  expect(Object.values(reads)).toEqual([1, 1, 1, 1])
  await advance(30 * 60_000)
  expect(Object.values(reads)).toEqual([7, 7, 7, 7])
  fireEvent.click(screen.getByText('Open card'))
  expect(Object.values(reads)).toEqual([8, 8, 8, 8])
  await advance(5000)
  expect(reads).toEqual({ reviews: 13, releases: 13, fleet: 9, messages: 9 })
  fireEvent.click(screen.getByTitle('Eventer'))
  await advance(299_999)
  expect(reads).toEqual({ reviews: 13, releases: 13, fleet: 9, messages: 9 })
})

it('resumes ordinary polling while the review panel is open', async () => {
  const { reads } = mount(false)
  await advance(0)
  fireEvent.click(screen.getByTitle('Review Ready'))
  expect(Object.values(reads)).toEqual([2, 2, 2, 2])
  await advance(19_999)
  expect(reads).toEqual({ reviews: 2, releases: 2, fleet: 5, messages: 5 })
  await advance(1)
  expect(reads).toEqual({ reviews: 3, releases: 3, fleet: 6, messages: 6 })
})

it('forces a review read immediately after workflow save', async () => {
  const { fetch, reads } = mount()
  await advance(100)
  workflowSaved()
  expect(fetch).toHaveBeenCalledWith('/api/reconciliation/queue?view=reviews&refresh=1', expect.anything())
  await advance(5000)
  expect(reads.reviews).toBe(2)
})

it('keeps running reads across navigation and schedules their successors at the new pace', async () => {
  let finish!: () => void
  const { reads, signals } = mount(true, new Promise<void>(resolve => { finish = resolve }))
  fireEvent.click(screen.getByTitle('Overview'))
  expect(Object.values(reads)).toEqual([1, 1, 1, 1])
  expect(signals.map(signal => signal.aborted)).toEqual([false, false])
  finish()
  await advance(1000)
  expect(reads).toEqual({ reviews: 2, releases: 2, fleet: 1, messages: 1 })
})
