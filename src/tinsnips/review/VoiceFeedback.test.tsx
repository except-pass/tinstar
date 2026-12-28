// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { FeedbackSubject } from '../../shared/snipFeedback'
import { FeedbackQueue } from './feedbackQueue'
import { VoiceFeedback, VoiceWarning } from './VoiceFeedback'
import type { VoiceJob } from './voiceQueue'

const first: FeedbackSubject = { type: 'summary', version: {
  card_key: 'sample', review_cycle_id: 'cycle', packet_version: null,
  result_version: 'one', text: 'First', clip_sha256: null,
} }
const second: FeedbackSubject = { ...first, version: { ...first.version, result_version: 'two' } }

function memory() {
  const rows = new Map<string, VoiceJob>()
  return {
    all: async () => Array.from(rows.values()),
    put: async (job: VoiceJob) => { rows.set(job.id, job); return job.id },
    remove: async (id: string) => { rows.delete(id); return undefined },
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
  const uploads: string[] = []
  const subjects: string[] = []
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    if (path.endsWith('/voice')) return Response.json({ data: { enabled: true } })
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
    return Response.json({ data: { state: 'waiting' } })
  })
  const stop = queue.voice.start('live', store)
  const ui = render(<><VoiceWarning queue={queue} /><VoiceFeedback queue={queue} subject={first} /></>)
  const speak = await screen.findByText('Speak feedback')
  expect(getUserMedia).not.toHaveBeenCalled()
  fireEvent.click(speak)
  fireEvent.click(await screen.findByText('Stop recording'))
  expect(recorderOptions).toHaveBeenCalledWith(expect.objectContaining({ audioBitsPerSecond: 24000 }))
  expect(release).toHaveBeenCalled()
  await waitFor(() => expect(uploads).toHaveLength(1))
  await screen.findByRole('alert')
  fireEvent.click(screen.getByText('Speak feedback'))
  fireEvent.click(await screen.findByText('Stop recording'))
  await waitFor(() => expect(uploads).toHaveLength(2))
  expect(new Set(uploads).size).toBe(2)
  expect(screen.queryByText(/^(Saved|Waiting|Transcript|Delete|Retry)/i)).toBeNull()
  stop()
  ui.unmount()
  offline = false
  const next = new FeedbackQueue(false)
  const finish = next.voice.start('live', store)
  render(<><VoiceWarning queue={next} /><VoiceFeedback queue={next} subject={second} /></>)
  try {
    await waitFor(() => expect(uploads).toHaveLength(3))
    act(() => window.dispatchEvent(new Event('online')))
    await waitFor(async () => expect(await store.all()).toHaveLength(0))
    expect(uploads.slice(2).sort()).toEqual(uploads.slice(0, 2).sort())
    expect(subjects.every(value => value === JSON.stringify(first))).toBe(true)
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByText('Speak feedback')).toBeTruthy()
  } finally { finish() }
})

it('shows only a server failure warning after reopening with no local jobs', async () => {
  const queue = new FeedbackQueue(false)
  let failed = 2
  vi.stubGlobal('fetch', async () => Response.json({ data: { enabled: true, failed } }))
  const stop = queue.voice.start('live', memory())
  try {
    render(<VoiceWarning queue={queue} />)
    expect(await screen.findByRole('alert')).toHaveTextContent('A spoken comment is not saved yet. It is kept and tried again.')
    expect(screen.queryByRole('button')).toBeNull()
    failed = 0
    act(() => window.dispatchEvent(new Event('online')))
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
  } finally { stop() }
})

it.each([59999, 60000])('starts a %i byte upload before storage completes', size => {
  const queue = new FeedbackQueue(true)
  const fetch = vi.fn((_url: string, _init: RequestInit) => new Promise<Response>(() => {}))
  vi.stubGlobal('fetch', fetch)
  const stop = queue.voice.start('isolated', { ...memory(), put: () => new Promise<string>(() => {}) })
  try {
    const bytes = size - new Blob([JSON.stringify(first)]).size
    queue.voice.record(first, new Blob([new Uint8Array(bytes)]), Date.now())
    const init = fetch.mock.calls.at(-1)![1]
    expect((init.body as Blob).size).toBe(size)
    expect(init.keepalive).toBe(size < 60000)
    expect(new Headers(init.headers).get('X-Voice-Scope')).toBe('isolated')
  } finally { stop() }
})

it.each(['voice', 'feedback'])('recovers the old %s queue only after a successful retry', async source => {
  const store = memory()
  const key = 'tinsnips.feedback.live.old'
  const draft = 'Sample'
  if (source === 'voice') await store.put({ id: 'job', subject: first, draft })
  else localStorage.setItem(key, JSON.stringify({ scope: 'live', subject: first, events: [
    { kind: 'transcript', event_id: 'old', payload: { state: 'confirmed', job_id: 'job', text: draft } },
  ] }))
  const pending = async () => source === 'voice' ? (await store.all()).length : Number(localStorage.getItem(key) !== null)
  let attempts = 0
  let saved = 0
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    if (path.endsWith('/voice')) return Response.json({ data: { enabled: false, failed: 0 } })
    const reader = new FileReader()
    const body = await new Promise<string>(resolve => {
      reader.onload = () => resolve(String(reader.result))
      reader.readAsText(init.body as Blob)
    })
    const { subject, scope, events } = JSON.parse(body)
    const event = events[0]
    if (!path.endsWith('/feedback') || scope !== 'live' || subject.version.result_version !== first.version.result_version ||
        event.kind !== 'transcript' || event.payload.job_id !== 'job' || event.payload.text !== draft) return Response.error()
    if (++attempts === 1) return new Response(null, { status: 503 })
    saved++
    return Response.json({ ok: true, data: {} })
  })
  const queue = new FeedbackQueue(false)
  const stop = queue.voice.start('live', store)
  try {
    render(<VoiceWarning queue={queue} />)
    await screen.findByRole('alert')
    expect(await pending()).toBe(1)
    act(() => window.dispatchEvent(new Event('online')))
    await waitFor(async () => expect(await pending()).toBe(0))
    expect(screen.queryByRole('alert')).toBeNull()
    expect(saved).toBe(1)
  } finally { stop() }
})

it('warns about failed storage while upload is still pending', async () => {
  vi.stubGlobal('fetch', () => new Promise(() => {}))
  const queue = new FeedbackQueue(false)
  const stop = queue.voice.start('live', { ...memory(), put: async () => { throw new Error('Full') } })
  try {
    render(<VoiceWarning queue={queue} />)
    expect(screen.queryByRole('alert')).toBeNull()
    act(() => queue.voice.record(first, new Blob(['sample']), Date.now()))
    await screen.findByRole('alert')
  } finally { stop() }
})

it('honors a legacy deletion across both browser stores', async () => {
  const store = memory()
  await store.put({ id: 'job', subject: first, draft: 'Sample' })
  for (const state of ['confirmed', 'deleted', 'automatic']) {
    localStorage.setItem('tinsnips.feedback.live.' + state, JSON.stringify({
      scope: 'live', subject: first, events: [
        { kind: 'transcript', payload: { state, job_id: 'job', text: 'Sample' } },
      ],
    }))
  }
  const fetch = vi.fn(async () => Response.json({ data: { enabled: true } }))
  vi.stubGlobal('fetch', fetch)
  const queue = new FeedbackQueue(false)
  const stop = queue.voice.start('live', store)
  try {
    await waitFor(async () => expect(await store.all()).toHaveLength(0))
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(queue.voice.hasJobs).toBe(false)
    expect(new FeedbackQueue(false).voice.hasJobs).toBe(false)
  } finally { stop() }
})
