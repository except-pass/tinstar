// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { saveFeedback } from '../../server/tinsnips/feedback'
import { TinsnipsStore } from '../../server/tinsnips/store'
import { emptyFeedback, feedbackRequest, type FeedbackSubject } from '../../shared/snipFeedback'
import { voiceDay } from '../../shared/snipVoice'
import { FeedbackQueue } from './feedbackQueue'
import { VoiceFeedback, VoiceInbox } from './VoiceFeedback'
import type { VoiceJob } from './voiceQueue'

const first: FeedbackSubject = { type: 'summary', version: {
  card_key: 'sample', review_cycle_id: 'cycle', packet_version: null,
  result_version: 'one', text: 'First', clip_sha256: null,
} }
const second: FeedbackSubject = { ...first, version: { ...first.version, result_version: 'two' } }

function memory(full = () => false) {
  const rows = new Map<string, VoiceJob>()
  return {
    all: async () => Array.from(rows.values()),
    put: async (job: VoiceJob) => { rows.set(job.id, job); return job.id },
    change: async (id: string, update: (current?: VoiceJob) => VoiceJob | undefined) => {
      const current = rows.get(id)
      const stored = current && { ...current }
      const next = update(stored)
      if (next !== stored && full()) throw new DOMException('Full', 'QuotaExceededError')
      if (next) rows.set(id, { ...next })
      else rows.delete(id)
      return next
    },
  }
}
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
})

it('records on tap, survives offline reload and confirms only the corrected draft for its original version', async () => {
  const store = memory()
  const queue = new FeedbackQueue(false)
  const release = vi.fn()
  const getUserMedia = vi.fn().mockResolvedValue({ getTracks: () => [{ stop: release }] })
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } })
  const recorderOptions = vi.fn()
  vi.stubGlobal('MediaRecorder', class {
    static isTypeSupported() { return true }
    constructor(_stream: MediaStream, options: MediaRecorderOptions) { recorderOptions(options) }
    ondataavailable!: (event: { data: Blob }) => void
    onstop!: () => void
    start() {}
    stop() {
      this.ondataavailable({ data: new Blob(['sample']) })
      this.onstop()
    }
  })
  let offline = true
  let ready = false
  const writes: unknown[] = []
  const uploads: string[] = []
  const subjects: string[] = []
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    if (path.endsWith('/voice')) return Response.json({ data: { enabled: true } })
    if (path.endsWith('/feedback')) {
      writes.push(JSON.parse(String(init.body)))
      return Response.json({ data: emptyFeedback })
    }
    expect(init.mode).toBe('same-origin')
    expect(init.redirect).toBe('error')
    if (init.body) {
      const size = Number(new Headers(init.headers).get('X-Voice-Subject-Bytes'))
      const reader = new FileReader()
      const prefix = await new Promise<string>(resolve => {
        reader.onload = () => resolve(String(reader.result))
        reader.readAsText((init.body as Blob).slice(0, size))
      })
      subjects.push(prefix)
      uploads.push(path)
    }
    if (offline) throw new TypeError('Offline')
    const data = path.endsWith('/cancel') || path.endsWith('/ack') ? { state: 'expired' } : ready ? { state: 'ready', text: 'Draft' } : { state: 'waiting' }
    return Response.json({ data })
  })
  const stop = queue.voice.start('live', store)
  const ui = render(<VoiceFeedback queue={queue} subject={first} />)
  const speak = await screen.findByText('Speak feedback')
  expect(getUserMedia).not.toHaveBeenCalled()
  fireEvent.click(speak)
  fireEvent.click(await screen.findByText('Stop recording'))
  expect(recorderOptions).toHaveBeenCalledWith(expect.objectContaining({ audioBitsPerSecond: 24000 }))
  expect(release).toHaveBeenCalled()
  await waitFor(() => expect(uploads).toHaveLength(1))
  stop()
  ui.unmount()
  offline = false
  const next = new FeedbackQueue(false)
  const finish = next.voice.start('live', store)
  const view = render(<VoiceFeedback queue={next} subject={second} />)
  await waitFor(() => expect(uploads).toHaveLength(2))
  expect(uploads[1]).toBe(uploads[0])
  expect(subjects).toEqual([JSON.stringify(first), JSON.stringify(first)])
  await waitFor(() => expect(next.voice.jobs[0]?.audio).toBeUndefined())
  next.add(first, { kind: 'text', payload: { text: 'Typed' } })
  ready = true
  act(() => window.dispatchEvent(new Event('online')))
  await waitFor(() => expect(next.voice.jobs[0]?.draft).toBe('Draft'))
  expect(screen.queryByText('Transcript draft')).toBeNull()
  view.rerender(<VoiceInbox queue={next} />)
  expect(writes).toEqual([])
  fireEvent.change(screen.getByLabelText('Transcript draft'), { target: { value: 'Corrected' } })
  fireEvent.click(screen.getByText('Confirm transcript'))
  await waitFor(() => expect(writes).toHaveLength(1))
  expect(writes[0]).toMatchObject({ subject: first, events: [
    { kind: 'text', payload: { text: 'Typed' } },
    { kind: 'transcript', payload: { state: 'confirmed', text: 'Corrected' } },
  ] })
  finish()
})

it('removes expired offline audio before any retry', async () => {
  const store = memory()
  await store.put({ id: Date.now() - voiceDay + '-' + crypto.randomUUID(), subject: first, audio: new Blob(['expired']) })
  const fetch = vi.fn().mockRejectedValue(new Error('offline'))
  vi.stubGlobal('fetch', fetch)
  const queue = new FeedbackQueue(false)
  const stop = queue.voice.start('live', store)
  await waitFor(async () => expect((await store.all())[0]).toMatchObject({ action: 'cancel' }))
  expect((await store.all())[0]?.audio).toBeUndefined()
  expect(fetch.mock.calls.every(([, init]) => !init.body)).toBe(true)
  stop()
})

it('retries a failed transcription, keeps silence empty and discards without a feedback event', async () => {
  const store = memory()
  const id = Date.now() + '-' + crypto.randomUUID()
  await store.put({ id, subject: first, failed: true })
  const paths: string[] = []
  vi.stubGlobal('fetch', async (path: string) => {
    paths.push(path)
    if (path.endsWith('/voice')) return Response.json({ data: { enabled: true } })
    return Response.json({ data: path.endsWith('/retry') ? { state: 'ready', text: '' } : { state: 'expired' } })
  })
  const queue = new FeedbackQueue(false)
  const stop = queue.voice.start('live', store)
  render(<VoiceFeedback queue={queue} subject={first} />)
  fireEvent.click(await screen.findByText('Retry'))
  await screen.findByText('No speech detected')
  expect((screen.getByText('Confirm transcript') as HTMLButtonElement).disabled).toBe(true)
  fireEvent.click(screen.getByText('Cancel'))
  await waitFor(async () => expect(await store.all()).toHaveLength(0))
  expect(paths.some(path => path.endsWith('/feedback'))).toBe(false)
  stop()
})

it.each(['card', 'inbox'])('preserves the corrected %s draft across offline reload when storage is full', async surface => {
  const store = memory()
  const id = Date.now() + '-' + crypto.randomUUID()
  await store.put({ id, subject: first, draft: 'Original' })
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('Full', 'QuotaExceededError') })
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Offline')))
  const queue = new FeedbackQueue(false)
  const stop = queue.voice.start('live', store)
  const view = render(surface === 'card' ? <VoiceFeedback queue={queue} subject={first} /> : <VoiceInbox queue={queue} />)
  fireEvent.change(await screen.findByLabelText('Transcript draft'), { target: { value: 'Keep this edit' } })
  fireEvent.click(screen.getByText('Confirm transcript'))
  await waitFor(() => expect(queue.view(first).status).toBe('Error'))
  expect(await store.all()).toMatchObject([{ id, draft: 'Keep this edit' }])
  view.unmount()
  stop()

  const reloaded = new FeedbackQueue(false)
  const finish = reloaded.voice.start('live', store)
  render(<VoiceFeedback queue={reloaded} subject={first} />)
  expect(await screen.findByLabelText('Transcript draft')).toHaveValue('Keep this edit')
  let acknowledge!: () => void
  vi.stubGlobal('fetch', async (url: string) => {
    if (!url.endsWith('/feedback')) return Response.json({ data: { state: 'expired' } })
    await new Promise<void>(resolve => { acknowledge = resolve })
    return Response.json({ data: { ...emptyFeedback, seq: 1 } })
  })
  fireEvent.click(screen.getByText('Confirm transcript'))
  expect(await store.all()).toMatchObject([{ id, draft: 'Keep this edit' }])
  await waitFor(() => expect(acknowledge).toBeDefined())
  await act(async () => acknowledge())
  await waitFor(async () => expect(await store.all()).toEqual([]))
  finish()
})

it.each(['expired', 'ready'])('keeps a newer draft when a stale tab receives %s', async state => {
  const store = memory()
  const id = Date.now() + '-' + crypto.randomUUID()
  await store.put({ id, subject: first })
  const replies: Array<(response: Response) => void> = []
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/voice')) return Response.json({ data: { enabled: true } })
    if (url.endsWith('/ack')) return Response.json({ data: { state: 'expired' } })
    return new Promise<Response>(resolve => replies.push(resolve))
  })
  const a = new FeedbackQueue(false).voice
  const b = new FeedbackQueue(false).voice
  const stopA = a.start('live', store)
  await waitFor(() => expect(replies).toHaveLength(1))
  const stopB = b.start('live', store)
  await waitFor(() => expect(replies).toHaveLength(2))
  replies[0]!(Response.json({ data: { state: 'ready', text: 'Original' } }))
  await waitFor(() => {
    expect(a.jobs[0]?.draft).toBe('Original')
    expect(a.jobs[0]?.action).toBeUndefined()
  })
  a.edit(a.jobs[0]!, 'Newer edit')
  replies[1]!(Response.json({ data: { state, text: 'Stale' } }))
  await waitFor(() => expect(b.jobs[0]?.draft).toBe('Newer edit'))
  expect(await store.all()).toMatchObject([{ id, draft: 'Newer edit' }])
  stopA()
  stopB()
})

it('rejects an obsolete acknowledgement, edit and cancellation after another tab edits', async () => {
  const store = memory()
  const id = Date.now() + '-' + crypto.randomUUID()
  await store.put({ id, subject: first, draft: 'Original', action: 'ack' })
  const fetch = vi.fn().mockRejectedValue(new TypeError('Offline'))
  vi.stubGlobal('fetch', fetch)
  const a = new FeedbackQueue(false).voice
  const b = new FeedbackQueue(false).voice
  const stopA = a.start('live', store)
  const stopB = b.start('live', store)
  await waitFor(() => expect(fetch.mock.calls.filter(([url]) => url.endsWith('/ack'))).toHaveLength(2))
  a.edit(a.jobs[0]!, 'Corrected')
  fetch.mockClear()
  window.dispatchEvent(new Event('online'))
  await waitFor(() => expect(b.jobs[0]?.draft).toBe('Corrected'))
  expect(fetch.mock.calls.filter(([url]) => url.endsWith('/ack'))).toHaveLength(1)
  a.edit(a.jobs[0]!, 'Later')
  b.edit(b.jobs[0]!, 'Stale')
  await waitFor(() => expect(b.jobs[0]?.draft).toBe('Later'))
  a.edit(a.jobs[0]!, 'Final')
  b.cancel(b.jobs[0]!)
  await waitFor(() => expect(b.jobs[0]?.draft).toBe('Final'))
  expect(await store.all()).toMatchObject([{ id, draft: 'Final' }])
  expect(fetch.mock.calls.some(([url]) => url.endsWith('/cancel'))).toBe(false)
  stopA()
  stopB()
})

it('collects the transcript when the initial audio write exceeds IndexedDB quota', async () => {
  const store = memory(() => true)
  const queue = new FeedbackQueue(false)
  const paths: string[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    paths.push(url)
    if (url.endsWith('/voice')) return Response.json({ data: { enabled: true } })
    return Response.json({ data: init.body ? { state: 'waiting' } : { state: 'ready', text: 'Recovered' } })
  })
  const stop = queue.voice.start('live', store)
  queue.voice.record(first, new Blob(['audio']), Date.now())
  await waitFor(() => {
    expect(queue.voice.storageError).toBe(true)
    expect(queue.voice.jobs).toHaveLength(1)
    expect(queue.voice.jobs[0]?.audio).toBeUndefined()
  })
  window.dispatchEvent(new Event('online'))
  await waitFor(() => expect(queue.voice.jobs[0]?.draft).toBe('Recovered'))
  expect(paths.some(path => path.endsWith('/ack'))).toBe(false)
  stop()
})

it('keeps a corrected draft usable when IndexedDB rejects edits and acknowledgement writes', async () => {
  const store = memory(() => true)
  const id = Date.now() + '-' + crypto.randomUUID()
  await store.put({ id, subject: first, draft: 'Original', action: 'ack' })
  const queue = new FeedbackQueue(false)
  const writes: string[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/voice')) return Response.json({ data: { enabled: true } })
    if (url.endsWith('/feedback')) {
      writes.push(JSON.parse(String(init.body)).events[0].payload.text)
      return Response.json({ data: emptyFeedback })
    }
    throw new Error('Offline')
  })
  const stop = queue.voice.start('live', store)
  render(<VoiceFeedback queue={queue} subject={first} />)
  const field = await screen.findByLabelText('Transcript draft')
  fireEvent.change(field, { target: { value: 'Correct' } })
  await screen.findByRole('alert')
  fireEvent.change(field, { target: { value: 'Corrected' } })
  await act(async () => { window.dispatchEvent(new Event('online')) })
  expect(field).toHaveValue('Corrected')
  fireEvent.click(screen.getByText('Confirm transcript'))
  await waitFor(() => expect(writes).toEqual(['Corrected']))
  stop()
})

it.each(['card', 'inbox'])('rejects stale %s confirmation after another tab confirms an edit', async surface => {
  const store = memory()
  const id = Date.now() + '-' + crypto.randomUUID()
  await store.put({ id, subject: first, draft: 'Obsolete' })
  const a = new FeedbackQueue(false)
  const b = new FeedbackQueue(false)
  const writes: string[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/feedback')) {
      writes.push(JSON.parse(String(init.body)).events[0].payload.text)
      return Response.json({ data: emptyFeedback })
    }
    return Response.json({ data: { state: 'expired' } })
  })
  const stopA = a.voice.start('live', store)
  const stopB = b.voice.start('live', store)
  const view = render(<VoiceFeedback queue={a} subject={first} />)
  const field = await screen.findByLabelText('Transcript draft')
  await waitFor(() => expect(b.voice.jobs[0]?.draft).toBe('Obsolete'))
  fireEvent.change(field, { target: { value: 'Corrected' } })
  fireEvent.click(screen.getByText('Confirm transcript'))
  await waitFor(async () => expect(await store.all()).toEqual([]))
  view.rerender(surface === 'card' ? <VoiceFeedback queue={b} subject={first} /> : <VoiceInbox queue={b} />)
  fireEvent.click(screen.getByText('Confirm transcript'))
  await waitFor(() => expect(b.voice.jobs).toHaveLength(0))
  expect(writes).toEqual(['Corrected'])
  expect(b.view(first).transcript).toBeUndefined()
  stopA()
  stopB()
})

it.each(['card', 'inbox'])('keeps a corrected confirmation when the %s replays a stale draft after quota failure', async surface => {
  const store = memory(() => true)
  const id = Date.now() + '-' + crypto.randomUUID()
  await store.put({ id, subject: first, draft: 'Original' })
  const server = new TinsnipsStore(':memory:')
  const author = new FeedbackQueue(false)
  let stop: (() => void) | undefined
  let finish: (() => void) | undefined
  try {
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (!url.endsWith('/feedback')) return Response.json({ data: { enabled: true } })
      const { subject, events } = feedbackRequest.parse(JSON.parse(String(init.body)))
      return Response.json({ data: saveFeedback(server.db, subject, events) })
    })
    stop = author.voice.start('live', store)
    const view = render(<VoiceFeedback queue={author} subject={first} />)
    fireEvent.change(await screen.findByLabelText('Transcript draft'), { target: { value: 'Correction' } })
    await screen.findByRole('alert')
    fireEvent.click(screen.getByText('Confirm transcript'))
    await waitFor(() => expect(author.view(first).seq).toBe(1))
    expect(await store.all()).toMatchObject([{ draft: 'Original' }])
    const reloaded = new FeedbackQueue(false)
    finish = reloaded.voice.start('live', store)
    view.rerender(surface === 'card' ? <VoiceFeedback queue={reloaded} subject={first} /> : <VoiceInbox queue={reloaded} />)
    expect(await screen.findByLabelText('Transcript draft')).toHaveValue('Original')
    fireEvent.click(screen.getByText('Confirm transcript'))
    await waitFor(() => expect(reloaded.view(first).transcript?.text).toBe('Correction'))
    const state = saveFeedback(server.db, first, [{ event_id: 'remake', kind: 'remake', payload: { state: 'requested' } }])
    expect(state.transcript?.text).toBe('Correction')
    expect(server.db.prepare("SELECT count(*) AS n FROM snip_feedback_events WHERE kind='transcript'").get()?.n).toBe(1)
  } finally {
    stop?.()
    finish?.()
    server.close()
  }
})

it.each(['card', 'inbox'])('confirms a memory-only recording from the %s without IndexedDB', async surface => {
  vi.stubGlobal('indexedDB', { open() { throw new DOMException('Denied', 'SecurityError') } })
  const queue = new FeedbackQueue(false)
  const writes: string[] = []
  const paths: string[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    paths.push(url)
    if (url.endsWith('/voice')) return Response.json({ data: { enabled: true } })
    if (url.endsWith('/feedback')) {
      writes.push(JSON.parse(String(init.body)).events[0].payload.text)
      return Response.json({ data: emptyFeedback })
    }
    if (url.endsWith('/cancel')) return Response.json({ data: { state: 'expired' } })
    return Response.json({ data: init.body ? { state: 'waiting' } : { state: 'ready', text: 'Recovered' } })
  })
  const stop = queue.start()
  try {
    await waitFor(() => expect(queue.voice.enabled).toBe(true))
    queue.voice.record(first, new Blob(['audio']), Date.now())
    await waitFor(() => {
      expect(queue.voice.jobs).toHaveLength(1)
      expect(queue.voice.jobs[0]?.audio).toBeUndefined()
    })
    window.dispatchEvent(new Event('online'))
    render(surface === 'card' ? <VoiceFeedback queue={queue} subject={first} /> : <VoiceInbox queue={queue} />)
    const field = await screen.findByLabelText('Transcript draft')
    expect(field).toHaveValue('Recovered')
    fireEvent.change(field, { target: { value: 'Confirmed correction' } })
    fireEvent.click(screen.getByText('Confirm transcript'))
    await waitFor(() => expect(writes).toEqual(['Confirmed correction']))
    await waitFor(() => expect(queue.voice.jobs).toHaveLength(0))
    expect(paths.some(path => path.endsWith('/ack'))).toBe(false)
  } finally { stop() }
})

it('does not treat a persisted draft as memory-only when reads fail', async () => {
  const store = memory()
  await store.put({ id: Date.now() + '-' + crypto.randomUUID(), subject: first, draft: 'Stored' })
  vi.spyOn(store, 'change').mockRejectedValue(new Error('Unreadable'))
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Offline')))
  const queue = new FeedbackQueue(false)
  const stop = queue.voice.start('live', store)
  try {
    render(<VoiceFeedback queue={queue} subject={first} />)
    fireEvent.click(await screen.findByText('Confirm transcript'))
    await screen.findByRole('alert')
    expect(queue.view(first).transcript).toBeUndefined()
    expect(screen.getByLabelText('Transcript draft')).toHaveValue('Stored')
  } finally { stop() }
})

it.each([true, false])('uses the last confirmation for a remake (storage still full: %s)', async staysFull => {
  let full = true
  const store = memory(() => full)
  const now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  await store.put({ id: Date.now() + '-' + crypto.randomUUID(), subject: first, draft: 'Original' })
  const server = new TinsnipsStore(':memory:')
  const a = new FeedbackQueue(false)
  const b = new FeedbackQueue(false)
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (!url.endsWith('/feedback')) return Response.json({ data: { enabled: true } })
    const { subject, events } = feedbackRequest.parse(JSON.parse(String(init.body)))
    return Response.json({ data: saveFeedback(server.db, subject, events) })
  })
  const stopA = a.voice.start('live', store)
  const stopB = b.voice.start('live', store)
  try {
    const view = render(<VoiceInbox queue={a} />)
    const change = (value: string) => fireEvent.change(screen.getByLabelText('Transcript draft'), { target: { value } })
    await screen.findByLabelText('Transcript draft')
    change('Partial')
    change('First correction')
    fireEvent.click(screen.getByText('Confirm transcript'))
    await waitFor(() => expect(a.view(first).seq).toBe(1))
    view.rerender(<VoiceInbox queue={b} />)
    full = staysFull
    clock.mockReturnValue(now + 1)
    change('Last correction')
    fireEvent.click(screen.getByText('Confirm transcript'))
    await waitFor(() => expect(b.view(first).seq).toBe(2))
    const state = saveFeedback(server.db, first, [{ event_id: 'remake', kind: 'remake', payload: { state: 'requested' } }])
    expect(state.transcript?.text).toBe('Last correction')
  } finally {
    stopA()
    stopB()
    server.close()
  }
})
