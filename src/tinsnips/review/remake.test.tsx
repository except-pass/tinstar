// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { automaticTranscript, emptyFeedback, type FeedbackSubject } from '../../shared/snipFeedback'
import { Feedback, FeedbackContext } from './Feedback'
import { FeedbackQueue } from './feedbackQueue'

afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear() })

it('waits for explicit consent and leaves the next version usable during a slow write', () => {
  const queue = new FeedbackQueue(false)
  vi.stubGlobal('fetch', () => new Promise(resolve => setTimeout(resolve, 5000)))
  const first = { type: 'summary', version: { card_key: 'DEMO', review_cycle_id: 'one', packet_version: null,
    result_version: 'one', text: 'First', clip_sha256: null } } as const
  queue.voice.jobs = [{ subject: first, id: 'one' }]
  const view = (subject: FeedbackSubject) =>
    <FeedbackContext.Provider value={queue}><Feedback subject={subject} /></FeedbackContext.Provider>
  const ui = render(view(first))
  const tap = (text: string) => fireEvent.click(screen.getByText(text))
  fireEvent.click(screen.getByLabelText('Thumbs down'))
  tap('Remake Snip')
  tap('Wait')
  expect(queue.view(first).remake).toBeUndefined()
  tap('Remake Snip')
  tap('Use current feedback')
  expect(screen.getByText('Remake pending')).toBeTruthy()
  ui.rerender(view({ ...first, version: { ...first.version, card_key: 'OTHER', result_version: 'two', text: 'Second' } }))
  expect(screen.queryByText('Remake pending')).toBeNull()
  expect(new FeedbackQueue(false).view(first).remake?.state).toBe('requested')
})

it('keeps recording through Wait and saves the final audio after continuing without it', async () => {
  const queue = new FeedbackQueue(false)
  queue.voice.enabled = true
  const record = vi.spyOn(queue.voice, 'record').mockImplementation(() => {})
  vi.stubGlobal('fetch', () => new Promise(() => {}))
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [] }) } })
  let finish!: () => void
  vi.stubGlobal('MediaRecorder', class {
    static isTypeSupported() { return true }
    state = 'recording'
    ondataavailable!: (event: { data: Blob }) => void
    onstop!: () => void
    start() {}
    stop() {
      this.state = 'inactive'
      finish = () => {
        this.ondataavailable({ data: new Blob(['spoken']) })
        this.onstop()
      }
    }
  })
  const subject = { type: 'summary', version: { card_key: 'DEMO', review_cycle_id: 'one', packet_version: null,
    result_version: 'one', text: 'First', clip_sha256: null } } as const
  const ui = render(<FeedbackContext.Provider value={queue}><Feedback subject={subject} /></FeedbackContext.Provider>)
  const tap = (text: string) => fireEvent.click(screen.getByText(text))
  fireEvent.click(screen.getByLabelText('Thumbs down'))
  tap('Speak feedback')
  await screen.findByText('Stop recording')
  tap('Remake Snip')
  tap('Wait')
  expect(queue.view(subject).remake).toBeUndefined()
  tap('Stop recording')
  tap('Remake Snip')
  tap('Use current feedback')
  expect(queue.view(subject).remake?.state).toBe('requested')
  ui.unmount()
  act(() => finish())
  expect(record).toHaveBeenCalledWith(subject, expect.any(Blob), expect.any(Number))
})

it('uses saved automatic text without waiting for the next recording poll', async () => {
  const queue = new FeedbackQueue(false)
  const subject = { type: 'summary', version: { card_key: 'sample', review_cycle_id: 'cycle', packet_version: null,
    result_version: 'one', text: 'Example', clip_sha256: null } } as const
  const transcript = automaticTranscript('recording', 'Example').payload
  vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => {}))
    .mockResolvedValueOnce(Response.json({ data: { ...emptyFeedback, seq: 1, transcript } })))
  queue.voice.jobs = [{ id: 'recording', subject }]
  render(<FeedbackContext.Provider value={queue}><Feedback subject={subject} /></FeedbackContext.Provider>)
  fireEvent.click(screen.getByLabelText('Thumbs down'))
  await screen.findByLabelText('Transcript')
  fireEvent.click(screen.getByText('Remake Snip'))
  expect(screen.queryByText('Wait')).toBeNull()
  expect(queue.view(subject).remake?.state).toBe('requested')
})
