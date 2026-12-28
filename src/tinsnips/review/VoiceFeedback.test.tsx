// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { recentTranscripts, saveFeedback } from '../../server/tinsnips/feedback'
import { TinsnipsStore } from '../../server/tinsnips/store'
import { automaticTranscript, emptyFeedback, feedbackRequest, type FeedbackSubject } from '../../shared/snipFeedback'
import { voiceDay, voiceModel } from '../../shared/snipVoice'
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

it('records on tap, survives offline reload and automatically saves feedback for its original version', async () => {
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
      const body = JSON.parse(String(init.body))
      writes.push(body)
      return Response.json({ data: { ...emptyFeedback, transcript: body.events.at(-1).payload } })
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
  act(() => next.add(first, { kind: 'text', payload: { text: 'Typed' } }))
  ready = true
  act(() => window.dispatchEvent(new Event('online')))
  await waitFor(() => expect(writes).toHaveLength(1))
  expect(screen.queryByLabelText('Transcript')).toBeNull()
  view.rerender(<VoiceInbox queue={next} />)
  expect(await screen.findByLabelText('Transcript')).toHaveValue('Draft')
  expect(writes[0]).toMatchObject({ subject: first, events: [
    { kind: 'text', payload: { text: 'Typed' } },
    { kind: 'transcript', payload: { state: 'automatic', text: 'Draft' } },
  ] })
  finish()
})

it('retries a failed transcription, keeps silence empty and discards without a feedback event', async () => {
  const store = memory()
  const id = Date.now() - voiceDay - 3600000 + '-' + crypto.randomUUID()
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
  fireEvent.click(screen.getByText('Dismiss'))
  await waitFor(async () => expect(await store.all()).toHaveLength(0))
  expect(paths.some(path => path.endsWith('/feedback'))).toBe(false)
  stop()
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

it.each(['card', 'inbox'])('migrates a browser draft, corrects and deletes it from the %s', async surface => {
  const store = memory()
  const id = Date.now() + '-' + crypto.randomUUID()
  await store.put({ id, subject: first, draft: 'Original', action: 'ack' })
  const server = new TinsnipsStore(':memory:')
  const queue = new FeedbackQueue(false)
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (!url.endsWith('/feedback')) return Response.json({ data: { state: 'expired' } })
    const { subject, events } = feedbackRequest.parse(JSON.parse(String(init.body)))
    return Response.json({ data: saveFeedback(server.db, subject, events) })
  })
  const stop = queue.voice.start('live', store)
  try {
    render(surface === 'card' ? <VoiceFeedback queue={queue} subject={first} /> : <VoiceInbox queue={queue} />)
    const field = await screen.findByLabelText('Transcript')
    await waitFor(async () => expect(await store.all()).toEqual([]))
    expect(screen.getByText('Saved')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /save|confirm/i })).toBeNull()
    expect(queue.view(first).transcript).toMatchObject({ state: 'automatic', text: 'Original' })
    fireEvent.change(field, { target: { value: 'Correction' } })
    fireEvent.blur(field)
    await waitFor(() => expect(queue.view(first).seq).toBe(2))
    expect(queue.view(first).transcript).toMatchObject({ state: 'confirmed', text: 'Correction' })
    fireEvent.click(screen.getByText('Delete transcript'))
    await waitFor(() => expect(queue.view(first).seq).toBe(3))
    expect(queue.view(first).transcript).toMatchObject({ state: 'deleted', text: '' })
    expect(server.db.prepare('SELECT event_id FROM snip_feedback_events ORDER BY seq').all()).toEqual([
      { event_id: 'voice:' + id }, { event_id: expect.any(String) }, { event_id: expect.any(String) },
    ])
  } finally { stop(); server.close() }
})

function savedTranscript() {
  const server = new TinsnipsStore(':memory:')
  saveFeedback(server.db, first, [automaticTranscript('one', 'Original')])
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.includes('/transcripts?')) return Response.json({ data: recentTranscripts(server.db) })
    const { subject, events } = feedbackRequest.parse(JSON.parse(String(init.body)))
    return Response.json({ data: saveFeedback(server.db, subject, events) })
  })
  return server
}

it('refuses an oversized transcript edit and still saves a rating', async () => {
  const queue = new FeedbackQueue(false)
  const server = savedTranscript()
  try {
    render(<VoiceInbox queue={queue} />)
    const field = await screen.findByLabelText('Transcript')
    fireEvent.change(field, { target: { value: 'x'.repeat(1_000_001) } })
    expect(field).toHaveValue('Original')
    expect(localStorage.length).toBe(0)
    act(() => queue.add(first, { kind: 'rating', payload: { value: 'up' } }))
    await waitFor(() => expect(saveFeedback(server.db, first, [], true).rating).toBe('up'))
  } finally { server.close() }
})

it('refreshes server-saved feedback in the inbox without sending the transcript back', async () => {
  const store = memory()
  const id = Date.now() + '-' + crypto.randomUUID()
  await store.put({ id, subject: first })
  const queue = new FeedbackQueue(false)
  const reads: unknown[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (!url.endsWith('/feedback')) return Response.json({ data: { state: 'saved' } })
    reads.push(JSON.parse(String(init.body)))
    return Response.json({ data: { ...emptyFeedback, seq: 1, transcript: {
      state: 'automatic', text: 'Example', job_id: id, model: voiceModel,
    } } })
  })
  const stop = queue.voice.start('live', store)
  try {
    render(<VoiceInbox queue={queue} />)
    expect(await screen.findByLabelText('Transcript')).toHaveValue('Example')
    expect(reads).toEqual([{ scope: 'live', subject: first, events: [] }])
    expect(await store.all()).toEqual([])
  } finally { stop() }
})

it('replays a correction after an offline reload even when the original browser draft remains', async () => {
  const store = memory()
  const id = Date.now() + '-' + crypto.randomUUID()
  await store.put({ id, subject: first, draft: 'Original' })
  const offline = new FeedbackQueue(false)
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Offline')))
  const stop = offline.voice.start('live', store)
  const view = render(<VoiceInbox queue={offline} />)
  const field = await screen.findByLabelText('Transcript')
  fireEvent.change(field, { target: { value: 'Revised' } })
  fireEvent.blur(field)
  await waitFor(() => expect(offline.view(first).status).toBe('Error'))
  stop()
  view.unmount()
  const server = new TinsnipsStore(':memory:')
  const next = new FeedbackQueue(false)
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (!url.endsWith('/feedback')) return Response.json({ data: { state: 'expired' } })
    const { subject, events } = feedbackRequest.parse(JSON.parse(String(init.body)))
    return Response.json({ data: saveFeedback(server.db, subject, events) })
  })
  const finish = next.voice.start('live', store)
  try {
    next.flush()
    await waitFor(async () => expect(await store.all()).toEqual([]))
    expect(next.view(first).transcript).toMatchObject({ text: 'Revised', state: 'confirmed' })
    expect(server.db.prepare('SELECT seq FROM snip_feedback_events').all()).toHaveLength(2)
  } finally { finish(); server.close() }
})

it('restores a saved transcript without local jobs and keeps it during another cancellation', async () => {
  const server = new TinsnipsStore(':memory:')
  saveFeedback(server.db, first, [automaticTranscript('original', 'Original')])
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/transcripts?scope=isolated')) return Response.json({ data: recentTranscripts(server.db) })
    throw new Error('Offline')
  })
  const queue = new FeedbackQueue(true)
  try {
    render(<VoiceInbox queue={queue} />)
    const field = await screen.findByLabelText('Transcript')
    act(() => queue.add(first, { kind: 'transcript', payload: {
      job_id: 'other', text: '', state: 'deleted', model: voiceModel, revision: 1,
    } }))
    await waitFor(() => expect(queue.view(first).status).toBe('Error'))
    expect(field).toHaveValue('Original')
  } finally { server.close() }
})

it.each([59999, 60000])('starts a %i byte upload before storage completes', size => {
  const queue = new FeedbackQueue(true)
  const fetch = vi.fn((_url: string, _init: RequestInit) => new Promise<Response>(() => {}))
  vi.stubGlobal('fetch', fetch)
  const stop = queue.voice.start('isolated', { ...memory(), change: () => new Promise<VoiceJob | undefined>(() => {}) })
  try {
    const bytes = size - new Blob([JSON.stringify(first)]).size
    queue.voice.record(first, new Blob([new Uint8Array(bytes)]), Date.now())
    const init = fetch.mock.calls.at(-1)![1]
    expect((init.body as Blob).size).toBe(size)
    expect(init.keepalive).toBe(size < 60000)
    expect(new Headers(init.headers).get('X-Voice-Scope')).toBe('isolated')
  } finally { stop() }
})

it('keeps a cleared transcript editable after autosave', async () => {
  const server = savedTranscript()
  try {
    render(<VoiceInbox queue={new FeedbackQueue(false)} />)
    const field = await screen.findByLabelText('Transcript')
    fireEvent.change(field, { target: { value: '' } })
    await waitFor(() => expect(saveFeedback(server.db, first, [], true).transcript).toMatchObject({ state: 'confirmed', text: '' }))
    expect(recentTranscripts(server.db)).toEqual([])
    expect(screen.getByLabelText('Transcript')).toBe(field)
    fireEvent.change(field, { target: { value: 'Replacement' } })
    fireEvent.blur(field)
    await waitFor(() => expect(saveFeedback(server.db, first, [], true).transcript?.text).toBe('Replacement'))
  } finally { server.close() }
})

it('ignores deletion from a stale failed recording', async () => {
  const store = memory()
  const job = { id: 'sample', subject: first, failed: true, revision: 'old' }
  await store.put(job)
  const send = vi.fn().mockResolvedValue(Response.json({ data: { enabled: true } }))
  vi.stubGlobal('fetch', send)
  const queue = new FeedbackQueue(false)
  const stop = queue.voice.start('live', store)
  try {
    render(<VoiceFeedback queue={queue} subject={first} />)
    const button = await screen.findByText('Delete')
    await store.change(job.id, () => undefined)
    fireEvent.click(button)
    await waitFor(() => expect(queue.voice.jobs).toHaveLength(0))
    expect(send).toHaveBeenCalledTimes(1)
    expect(localStorage.length).toBe(0)
  } finally { stop() }
})

it('replaces the server inbox on reconnect while retaining a local edit', async () => {
  const server = new TinsnipsStore(':memory:')
  saveFeedback(server.db, first, [automaticTranscript('one', 'Original')])
  saveFeedback(server.db, second, [automaticTranscript('two', 'Other')])
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(Response.json({ data: recentTranscripts(server.db) }))
    .mockResolvedValueOnce(Response.json({ data: [] }))
    .mockRejectedValue(new Error('Offline')))
  try {
    render(<VoiceInbox queue={new FeedbackQueue(false)} />)
    fireEvent.change(await screen.findByDisplayValue('Original'), { target: { value: 'Local' } })
    expect(screen.getByDisplayValue('Other')).toBeTruthy()
    act(() => window.dispatchEvent(new Event('online')))
    await waitFor(() => expect(screen.queryByDisplayValue('Other')).toBeNull())
    expect(screen.getByDisplayValue('Local')).toBeTruthy()
  } finally { server.close() }
})
