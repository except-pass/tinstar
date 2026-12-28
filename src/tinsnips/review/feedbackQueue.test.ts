// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { emptyFeedback, type FeedbackSubject } from '../../shared/snipFeedback'
import { FeedbackQueue } from './feedbackQueue'

const subject: FeedbackSubject = {
  type: 'summary',
  version: {
    card_key: 'DEMO-1', review_cycle_id: 'cycle', packet_version: 'one',
    result_version: 'result', text: 'Keep a draft', clip_sha256: null,
  },
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
})

it('retries an offline draft on startup, including the last keystroke before leaving', async () => {
  const offline = vi.fn().mockRejectedValue(new TypeError('Offline'))
  vi.stubGlobal('fetch', offline)
  const queue = new FeedbackQueue(false)
  const stop = queue.start()
  queue.add(subject, { kind: 'text', payload: { text: 'one' } })
  queue.add(subject, { kind: 'text', payload: { text: 'one more' } })
  queue.flush()
  await vi.waitFor(() => expect(queue.view(subject).status).toBe('Error'))
  stop()
  const retry = vi.fn().mockResolvedValue(Response.json({ data: { ...emptyFeedback, seq: 1, text: 'one more' } }))
  vi.stubGlobal('fetch', retry)
  const reloaded = new FeedbackQueue(false)
  expect(reloaded.view(subject).text).toBe('one more')
  const finish = reloaded.start()
  await vi.waitFor(() => expect(localStorage.length).toBe(0))
  expect(JSON.parse(retry.mock.calls[0]![1].body)).toEqual(JSON.parse(offline.mock.calls[0]![1].body))
  expect(reloaded.view(subject)).toMatchObject({ text: 'one more', status: '' })
  finish()
})

it('still sends when storage is denied and ignores a late read of the previous state', async () => {
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('Storage unavailable') })
  let reply!: (response: Response) => void
  const slow = new Promise<Response>(resolve => { reply = resolve })
  const fetch = vi.fn().mockReturnValueOnce(slow)
    .mockResolvedValueOnce(Response.json({ data: { ...emptyFeedback, rating: 'up', seq: 2 } }))
  vi.stubGlobal('fetch', fetch)
  const queue = new FeedbackQueue(false)
  const notify = vi.fn()
  const leave = queue.watch(subject, notify)
  queue.add(subject, { kind: 'rating', payload: { value: 'up' } })
  await vi.waitFor(() => expect(queue.view(subject).seq).toBe(2))
  notify.mockClear()
  reply(Response.json({ data: { ...emptyFeedback, rating: 'down', seq: 1 } }))
  await vi.waitFor(() => expect(notify).toHaveBeenCalled())
  expect(queue.view(subject)).toMatchObject({ rating: 'up', status: '' })
  leave()
})
