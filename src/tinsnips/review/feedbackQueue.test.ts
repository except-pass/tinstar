// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { emptyFeedback, type FeedbackSubject } from '../../shared/snipFeedback'
import { FeedbackQueue } from './feedbackQueue'

const subject = {
  type: 'summary',
  version: {
    card_key: 'DEMO-1', review_cycle_id: 'cycle', packet_version: 'one',
    result_version: 'result', text: 'Keep a draft', clip_sha256: null,
  },
} satisfies FeedbackSubject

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

it('replays offline displays after leaving an individual and a group', async () => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Offline')))
  const queue = new FeedbackQueue(false)
  const group: FeedbackSubject = { type: 'group', topic: 'Examples', members: [subject.version] }
  queue.watch(subject, vi.fn())()
  queue.watch(group, vi.fn())()
  await vi.waitFor(() => expect(queue.view(subject).status).toBe('Error'))
  const seen: FeedbackSubject[] = []
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    seen.push(JSON.parse(String(init.body)).subject)
    return Response.json({ data: emptyFeedback })
  })
  const stop = new FeedbackQueue(false).start()
  await vi.waitFor(() => expect(localStorage.length).toBe(0))
  expect(seen).toEqual(expect.arrayContaining([subject, group]))
  stop()
})

it('splits by encoded bytes and keeps a remake behind a recoverable oversized comment', async () => {
  const other = { ...subject, version: { ...subject.version, card_key: 'OTHER' } }
  const entries = [
    { subject, kind: 'text', payload: { text: 'x'.repeat(1_000_000) } },
    { subject, kind: 'remake', payload: { state: 'requested' } },
    ...[1, 2].map(() => ({ subject: other, kind: 'text', payload: { text: '\u0001'.repeat(95_000) } })),
  ]
  entries.forEach(({ subject, ...event }, at) => localStorage.setItem('tinsnips.feedback.live.e' + at,
    JSON.stringify({ scope: 'live', subject, at, events: [{ ...event, event_id: 'e' + at }] })))
  const bodies: string[] = []
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    bodies.push(String(init.body))
    return Response.json({ data: emptyFeedback })
  })
  const queue = new FeedbackQueue(false)
  const stop = queue.start()
  await vi.waitFor(() => expect(localStorage.length).toBe(2))
  expect(queue.view(subject).status).toBe('Feedback too large')
  queue.add(subject, { kind: 'text', payload: { text: 'Shorter' } })
  queue.flush()
  await vi.waitFor(() => expect(localStorage.length).toBe(0))
  expect(bodies.every(body => new TextEncoder().encode(body).length <= 1_000_000)).toBe(true)
  expect(bodies.map(body => JSON.parse(body).events.map((e: { event_id: string }) => e.event_id)))
    .toEqual([['e2'], ['e3'], ['e0', 'e1']])
  stop()
})
