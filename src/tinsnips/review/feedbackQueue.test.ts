// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { saveFeedback } from '../../server/tinsnips/feedback'
import { TinsnipsStore } from '../../server/tinsnips/store'
import { emptyFeedback, feedbackRequest, type FeedbackSubject } from '../../shared/snipFeedback'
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
  const notify = vi.fn()
  const leave = queue.watch(subject, notify)
  queue.watch(group, vi.fn())()
  await vi.waitFor(() => expect(notify).toHaveBeenCalled())
  expect(queue.view(subject).status).toBe('')
  expect(queue.view(group).status).toBe('')
  leave()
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
    .toEqual([['e2'], ['e3'], [expect.not.stringMatching(/^e0$/), 'e1']])
  stop()
})

it('keeps the completed comment through another tab’s partial acknowledgement and offline remake replay', async () => {
  const original = new FeedbackQueue(false)
  original.add(subject, { kind: 'text', payload: { text: 'Part' } })
  let acknowledge!: () => void
  const seen = new Set<string>()
  let text = ''
  let remakeText = ''
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    for (const event of JSON.parse(String(init.body)).events) {
      if (seen.has(event.event_id)) continue
      seen.add(event.event_id)
      if (event.kind === 'text') text = event.payload.text
      if (event.kind === 'remake') remakeText = text
    }
    if (text === 'Part') await new Promise<void>(resolve => { acknowledge = resolve })
    return Response.json({ data: { ...emptyFeedback, text, seq: seen.size } })
  })
  const second = new FeedbackQueue(false)
  second.flush()
  expect(text).toBe('Part')
  original.add(subject, { kind: 'text', payload: { text: 'Part two' } })
  acknowledge()
  await vi.waitFor(() => expect(second.view(subject).status).toBe(''))
  expect(localStorage.length).toBe(1)
  const online = fetch
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Offline')))
  original.add(subject, { kind: 'remake', payload: { state: 'requested' } })
  await vi.waitFor(() => expect(original.view(subject).status).toBe('Error'))
  const reloaded = new FeedbackQueue(false)
  expect(reloaded.view(subject).text).toBe('Part two')
  vi.stubGlobal('fetch', online)
  reloaded.flush()
  await vi.waitFor(() => expect(localStorage.length).toBe(0))
  expect(remakeText).toBe('Part two')
  expect(seen.size).toBe(3)
})

it.each(['offline', 'in flight'])('keeps a completed comment at the remake cutoff when earlier edits arrive late (%s)', async mode => {
  const store = new TinsnipsStore(':memory:')
  try {
    let release!: () => void
    const delayed = new Promise<void>(resolve => { release = resolve })
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      const { subject, events } = feedbackRequest.parse(JSON.parse(String(init.body)))
      const first = events[0]
      if (first?.kind === 'text' && first.payload.text !== 'Complete') await delayed
      return Response.json({ data: saveFeedback(store.db, subject, events) })
    })
    const author = new FeedbackQueue(false)
    author.add(subject, { kind: 'text', payload: { text: 'C' } })
    const early = new FeedbackQueue(false)
    author.add(subject, { kind: 'text', payload: { text: 'Comp' } })
    const middle = new FeedbackQueue(false)
    if (mode === 'in flight') {
      early.flush()
      middle.flush()
    }
    author.add(subject, { kind: 'text', payload: { text: 'Complete' } })
    author.flush()
    await vi.waitFor(() => expect(author.view(subject).status).toBe(''))
    release()
    early.flush()
    middle.flush()
    await vi.waitFor(() => {
      expect(early.view(subject).status).toBe('')
      expect(middle.view(subject).status).toBe('')
    })
    expect(saveFeedback(store.db, subject, []).text).toBe('Complete')
    author.add(subject, { kind: 'remake', payload: { state: 'requested' } })
    await vi.waitFor(() => expect(author.view(subject).status).toBe(''))
    const row = store.db.prepare(`SELECT json_extract(payload,'$.text') AS text FROM snip_feedback_events
      WHERE kind='text' AND seq <= (SELECT json_extract(payload,'$.feedback_seq') FROM snip_feedback_events
        WHERE kind='remake') ORDER BY seq DESC LIMIT 1`).get()
    expect(row?.text).toBe('Complete')
  } finally { store.close() }
})

it('rejects oversized typed text without blocking a rating', async () => {
  const queue = new FeedbackQueue(false)
  const send = vi.fn().mockResolvedValue(Response.json({ data: { ...emptyFeedback, rating: 'up', seq: 1 } }))
  vi.stubGlobal('fetch', send)
  queue.add(subject, { kind: 'text', payload: { text: 'x'.repeat(100_001) } })
  expect(queue.view(subject).text).toBe('')
  queue.add(subject, { kind: 'rating', payload: { value: 'up' } })
  await vi.waitFor(() => expect(queue.view(subject).seq).toBe(1))
  expect(JSON.parse(send.mock.calls[0]![1].body).events).toMatchObject([{ kind: 'rating' }])
})
