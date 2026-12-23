// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { useAskControls } from '../../ask/Ask'
import { deskPreferencesKey } from '../../ask/deskPreferences'
import App from '../../App'
import { workflowSaved } from '../../reconciliation/workflowSaved'

vi.mock('../../eventer/EventerMonitor', () => ({
  EventerMonitor: function Monitor({ onOpenCard }: { onOpenCard: (id: string) => void }) {
    const ask = useAskControls()
    return <><button onClick={() => ask?.submit({ question: 'Ready?' })}>Send question</button>
      <button onClick={() => onOpenCard('a'.repeat(32))}>Open card</button></>
  },
}))
vi.mock('../../reconciliation/Overview', () => ({ Overview: () => null }))

afterEach(() => {
  cleanup()
  localStorage.removeItem(deskPreferencesKey)
  vi.useRealTimers()
  vi.unstubAllGlobals()
  window.history.replaceState(null, '', '/')
})

function mount(refreshing = true, pending?: Promise<void>) {
  vi.useFakeTimers()
  localStorage.setItem(deskPreferencesKey, JSON.stringify({ collapsed: true }))
  window.history.replaceState(null, '', '/?view=eventer')
  const reads: Record<string, number> = {}
  const signals: AbortSignal[] = []
  const question = {
    request_id: crypto.randomUUID(), conversation_id: crypto.randomUUID(), question: 'Ready?', input_mode: 'text',
    context: { anchor: { kind: 'work', page_id: 'sample', label: 'Sample', url: null, observed_at: null }, view: { scene: 'overview' } },
    created_at: new Date().toISOString(), updated_at: new Date().toISOString(), status: 'sent',
    reply: null, error: null, read_at: null, dismissed_at: null,
  }
  const questions: unknown[] = []
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/ask/requests' && init?.method === 'POST') {
      questions.push(question)
      return Response.json({ ok: true, data: question })
    }
    reads[url] = (reads[url] ?? 0) + 1
    let data
    if (url.startsWith('/api/reconciliation/queue?view=reviews')) {
      data = { refreshing, reviews: { items: [], complete: true } }
    } else if (url === '/api/reconciliation/queue' || url === '/api/reconciliation/queue?refresh=1') {
      data = { refreshing, items: [] }
    } else if (url === '/api/releases') {
      data = { refreshing, pulls: [], associationsComplete: true }
    } else if (url === '/api/quota') {
      await pending
      return Response.json({ checkedAt: null, fetchedAt: null, commandError: null, providers: [] })
    } else if (url === '/api/fleet') {
      data = { ready: true, workers: [], attention: [], errors: [] }
    } else if (url === '/api/ask/requests') {
      data = questions
    } else if (url === '/api/fleet/messages') {
      data = []
    } else return new Response(null, { status: 404 })
    if (init?.signal) signals.push(init.signal)
    await pending
    return Response.json({ ok: true, data })
  })
  vi.stubGlobal('fetch', fetch)
  render(<App />)
  function expectBackground(queue: number, fleet = queue) {
    expect(reads).toMatchObject({
      '/api/reconciliation/queue': queue,
      '/api/reconciliation/queue?view=reviews': queue,
      '/api/releases': queue,
      '/api/quota': fleet,
      '/api/fleet': fleet,
      '/api/ask/requests': fleet,
      '/api/fleet/messages': fleet,
    })
  }
  return { reads, signals, expectBackground, questions, question }
}

async function advance(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms) })
}

it('reads each background list every five minutes on Eventer even while refreshing', async () => {
  const { reads, expectBackground } = mount()
  expectBackground(1)
  await advance(30 * 60_000)
  expectBackground(7)
  for (const [url, count] of Object.entries(reads)) {
    expect(count, url).toBeLessThanOrEqual(7)
  }
  fireEvent.click(screen.getByText('Open card'))
  expectBackground(8)
  await advance(5000)
  expectBackground(13, 9)
  fireEvent.click(screen.getByTitle('Eventer'))
  await advance(299_999)
  expectBackground(13, 9)
})

it('resumes ordinary polling while the review panel is open', async () => {
  const { expectBackground } = mount(false)
  await advance(0)
  fireEvent.click(screen.getByTitle('Review Ready'))
  expectBackground(2)
  await advance(19_999)
  expectBackground(2, 5)
  await advance(1)
  expectBackground(3, 6)
})

it('forces both queue reads immediately after workflow save', async () => {
  const { reads, expectBackground } = mount()
  await advance(100)
  workflowSaved()
  expect(reads['/api/reconciliation/queue?view=reviews&refresh=1']).toBe(1)
  expect(reads['/api/reconciliation/queue?refresh=1']).toBe(1)
  await advance(5000)
  expectBackground(1)
})

it('keeps running reads across navigation and schedules their successors at the new pace', async () => {
  let finish!: () => void
  const { expectBackground, signals } = mount(true, new Promise<void>(resolve => { finish = resolve }))
  fireEvent.click(screen.getByTitle('Overview'))
  expectBackground(1)
  expect(signals.map(signal => signal.aborted)).toEqual([false, false, false])
  finish()
  await advance(1000)
  expectBackground(2, 1)
})

it('polls a question sent from Eventer every five seconds until answered', async () => {
  const { reads, questions, question } = mount()
  await advance(0)
  fireEvent.click(screen.getByText('Send question'))
  await advance(0)
  expect(reads['/api/ask/requests']).toBe(2)
  await advance(4999)
  expect(reads['/api/ask/requests']).toBe(2)
  await advance(1)
  expect(reads['/api/ask/requests']).toBe(3)
  questions[0] = { ...question, status: 'answered', reply: { summary: 'Ready', detail: 'Complete', references: [], suggested_actions: [] } }
  await advance(5000)
  await advance(299_999)
  expect(reads['/api/ask/requests']).toBe(4)
})

it('refreshes Discuss immediately when opened and slows again when closed', async () => {
  const { reads } = mount()
  await advance(0)
  fireEvent.click(screen.getByLabelText(/^Open Discuss/))
  expect(reads['/api/ask/requests']).toBe(2)
  await advance(5000)
  expect(reads['/api/ask/requests']).toBe(3)
  fireEvent.click(screen.getByLabelText('Collapse Discuss'))
  await advance(299_999)
  expect(reads['/api/ask/requests']).toBe(3)
})
