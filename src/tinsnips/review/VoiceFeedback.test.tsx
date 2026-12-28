// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { emptyFeedback, type FeedbackSubject } from '../../shared/snipFeedback'
import { voiceDay } from '../../shared/snipVoice'
import { FeedbackQueue } from './feedbackQueue'
import { VoiceFeedback, VoiceInbox } from './VoiceFeedback'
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
    remove: async (id: string) => { rows.delete(id) },
  }
}
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  localStorage.clear()
})

it('records on tap, survives offline reload and confirms only the corrected draft for its original version', async () => {
  const store = memory()
  const queue = new FeedbackQueue(false)
  const release = vi.fn()
  const getUserMedia = vi.fn().mockResolvedValue({ getTracks: () => [{ stop: release }] })
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } })
  vi.stubGlobal('MediaRecorder', class {
    static isTypeSupported() { return true }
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
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    if (path.endsWith('/voice')) return Response.json({ data: { enabled: true } })
    if (path.endsWith('/feedback')) {
      writes.push(JSON.parse(String(init.body)))
      return Response.json({ data: emptyFeedback })
    }
    expect(init.mode).toBe('same-origin')
    expect(init.redirect).toBe('error')
    if (init.body) uploads.push(path)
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
