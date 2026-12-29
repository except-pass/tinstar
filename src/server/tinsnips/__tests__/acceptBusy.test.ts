import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { TINSNIPS_API_FIXTURE_V1 as fixture } from '../../../shared/tinsnipsApi.fixture'
import * as locks from '../../infra/lock'
import { CreationReceipts } from '../../reconciliation/workflowReceipts'
import { liveApi } from './liveApi'

const phone = '192.0.2.10'
const device = { tinsnips: { owner_devices: ['demo-phone'] }, whois: async () => ({ Node: { Name: 'demo-phone.sample.example.' } }) }
const sample = fixture.cards.find(row => row.verdict?.recommendation.eligible)!
const key = sample.packet.card_key

afterEach(() => {
  vi.restoreAllMocks()
})

async function ready() {
  const api = await liveApi(device)
  const selection = await api.select(phone, key)
  const accept = () => api.approve(phone, selection.data.selection_id)
  return { ...api, accept, id: 'approve-' + selection.data.selection_id, dir: join(api.root, 'live', 'tinsnips', 'isolated') }
}

it.each(['jira-work-writes.lock', 'workflow-create-receipts.lock'])(
  'saves once after 20 seconds on %s and reports an unsent timeout after a minute',
  async file => {
    for (const seconds of [20, 61]) {
      const { dir, cards, accept } = await ready()
      const path = join(dir, file)
      const release = await locks.acquireLock(path)
      const acquire = vi.spyOn(locks, 'acquireOrderedLock')
      const start = Date.now()
      const clock = vi.spyOn(Date, 'now').mockReturnValue(start)
      const pending = accept()
      await vi.waitFor(() => expect(acquire).toHaveBeenCalledWith(path, start + 60_000))
      clock.mockReturnValue(start + seconds * 1000)
      if (seconds === 20) await release()
      const answer = await pending
      await release()
      acquire.mockRestore()
      clock.mockRestore()
      if (seconds === 20) {
        expect(answer.data.items[0].result).toBe('accepted')
        expect(cards.writes).toEqual([key])
      } else {
        expect(answer.data.items[0]).toMatchObject({ result: 'failed',
          reason: 'Not saved. Jira was busy. The card is still in your list, please accept it again.' })
        expect(cards.status(key)).toBe('Ready for Review')
        expect(cards.writes).toEqual([])
      }
    }
  }, 15_000,
)

it.each(['accept', 'return'])('reports an unsent %s after five seconds waiting for the dispatch receipt', async action => {
  const { dir, cards, accept, skip, queue } = await ready()
  const start = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(start)
  const path = join(dir, 'workflow-create-receipts.lock')
  const acquire = vi.spyOn(locks, 'acquireOrderedLock')
  const put = CreationReceipts.prototype.putJiraWork
  let release!: locks.ReleaseFn
  vi.spyOn(CreationReceipts.prototype, 'putJiraWork').mockImplementationOnce(async function (this: CreationReceipts, ...args) {
    await put.apply(this, args)
    release = await locks.acquireLock(path)
    clock.mockReturnValue(start + 20_000)
  })
  const pending = action === 'accept' ? accept() : skip(phone, key)
  await vi.waitFor(() => expect(acquire.mock.calls.filter(([file]) => file === path)).toHaveLength(2))
  expect(acquire).toHaveBeenCalledWith(path, start + 25_000)
  clock.mockReturnValue(start + 26_000)
  const answer = await pending
  await release()
  clock.mockRestore()
  expect(answer.data.items[0]).toMatchObject({ result: 'failed',
    reason: `Not saved. Jira was busy. The card is still in your list, please ${action === 'accept' ? 'accept' : 'send'} it again.` })
  expect((await queue(phone)).cards.some(card => card.card_key === key)).toBe(true)
  expect(cards.writes).toEqual([])
  expect(cards.status(key)).toBe('Ready for Review')
  const receipts = await new CreationReceipts(dir).entries('')
  expect(receipts.map(([, value]) => value.jiraWork)).toEqual([{ dispatched: false }])
})

it('dispatches once when checks consume the remaining wait and the receipt lock is free', async () => {
  const { cards, accept } = await ready()
  const start = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(start)
  const put = CreationReceipts.prototype.putJiraWork
  vi.spyOn(CreationReceipts.prototype, 'putJiraWork').mockImplementation(function (this: CreationReceipts, ...args) {
    if (args[2]) clock.mockReturnValue(start + 61_000)
    return put.apply(this, args)
  })
  expect((await accept()).data.items[0].result).toBe('accepted')
  expect(cards.writes).toEqual([key])
})

it('keeps the Jira refusal even if its outcome receipt fails', async () => {
  const { cards, accept } = await ready()
  const put = CreationReceipts.prototype.putJiraWork
  const writer = vi.spyOn(CreationReceipts.prototype, 'putJiraWork').mockImplementation(function (this: CreationReceipts, ...args) {
    if (args[3]?.outcome === 'not-saved') return Promise.reject(new locks.LockTimeoutError())
    return put.apply(this, args)
  })
  cards.failures.add(key)
  expect((await accept()).data.items[0]).toMatchObject({ result: 'failed', reason: 'Jira returned HTTP 400' })
  expect(writer.mock.calls.some(args => args[3]?.outcome === 'not-saved')).toBe(true)
  expect(cards.writes).toEqual([])
})

it('asks the reviewer to send an unsent return again after the same minute wait', async () => {
  const { cards, skip, dir } = await ready()
  const path = join(dir, 'jira-work-writes.lock')
  const release = await locks.acquireLock(path)
  const acquire = vi.spyOn(locks, 'acquireOrderedLock')
  const start = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(start)
  const pending = skip(phone, key)
  await vi.waitFor(() => expect(acquire).toHaveBeenCalledWith(path, start + 60_000))
  clock.mockReturnValue(start + 61_000)
  const answer = await pending
  await release()
  expect(answer.data.items[0]).toMatchObject({ result: 'failed',
    reason: 'Not saved. Jira was busy. The card is still in your list, please send it again.' })
  expect(cards.status(key)).toBe('Ready for Review')
  expect(cards.writes).toEqual([])
})

it('starts the ordinary receipt lock budget at the front of the queue', async () => {
  const { dir } = await ready()
  const release = await locks.acquireOrderedLock(join(dir, 'workflow-create-receipts.lock'))
  const receipts = new CreationReceipts(dir)
  vi.useFakeTimers()
  try {
    const pending = receipts.put('queued', 'create', key)
    vi.advanceTimersByTime(6_000)
    await release()
    await pending
    expect(await receipts.get('queued')).toMatchObject({ cardId: key })
  } finally { vi.useRealTimers() }
})

it('keeps both queued and untouched topic cards visible after restart', async () => {
  const rows = fixture.cards.filter(row => ['DEMO-202', 'DEMO-203'].includes(row.packet.card_key))
  const { live, root, queue, call, approve, cards } = await liveApi({ ...device, rows })
  const restarted = await liveApi({ ...device, rows })
  const listed = await queue(phone)
  const topic = listed.topics![0]!
  const keys = topic.cards.map(card => card.card_key)
  expect(keys).toHaveLength(2)
  const selection = await call(phone, 'selection', {
    operation_id: 'select-topic', scope: 'live', snapshot_id: listed.snapshot_id, purpose: 'topic',
    items: topic.cards.map(({ card_key, packet_version, text_version, comment_marks, verdict_at }) =>
      ({ card_key, packet_version, text_version, comment_marks, verdict_at: verdict_at ?? null, question: null })),
  })
  const id = 'approve-' + selection.data.selection_id
  const release = await locks.acquireLock(join(root, 'live', 'tinsnips', 'isolated', 'jira-work-writes.lock'))
  const acquire = vi.spyOn(locks, 'acquireOrderedLock')
  const pending = approve(phone, selection.data.selection_id)
  await vi.waitFor(() => expect(acquire).toHaveBeenCalled())
  const snapshot = live.operation(id) as Parameters<typeof live.saveOperation>[1]
  expect(Object.keys(snapshot.writes!)).toEqual([keys[0]])
  restarted.live.saveOperation(id, snapshot)
  restarted.live.interruptChecks()
  live.removePlacement(keys[1]!)
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000)
  await pending
  clock.mockRestore()
  await release()
  expect(cards.writes).toEqual([])
  const read = await restarted.call(phone, 'operation/' + id)
  expect(read.data.items).toMatchObject(keys.map(card_key => ({
    card_key, result: 'failed', reason: 'Not saved. The change was not sent. Review the card again.',
  })))
  expect(restarted.cards.writes).toEqual([])
  const visible = await restarted.queue(phone)
  expect(visible.cards.map(card => card.card_key)).toEqual(expect.arrayContaining(keys))
  expect(visible.topics![0]!.cards.map(card => card.card_key)).toEqual(expect.arrayContaining(keys))
})

it('saves eight Accepts and competing returns exactly once in arrival order', async () => {
  const rows = Array.from({ length: 24 }, (_, i) => {
    const row = structuredClone(sample)
    row.packet.card_key = 'DEMO-' + (500 + i)
    row.packet.card_title = 'TEST CARD ' + i
    return row
  })
  const keys = rows.map(row => row.packet.card_key)
  const test = { name: 'busy review', cards: keys }
  const { root, cards, select, approve, skip } = await liveApi({ test, rows })
  const ids = new Map<string, string>()
  for (const [i, card] of keys.entries()) {
    if (i % 3 === 0) ids.set(card, (await select(null, card)).data.selection_id)
  }
  const path = join(root, 'live', 'tinsnips', 'isolated', 'jira-work-writes.lock')
  const release = await locks.acquireOrderedLock(path)
  const acquire = vi.spyOn(locks, 'acquireOrderedLock')
  const jobs = []
  for (const [i, card] of keys.entries()) {
    const id = ids.get(card)
    jobs.push(id ? approve(null, id) : skip(null, card))
    await vi.waitFor(() => expect(acquire).toHaveBeenCalledTimes(i + 1))
  }
  await release()
  const answers = await Promise.all(jobs)
  for (const [i, card] of keys.entries()) {
    const item = answers[i].data.items[0]
    expect(item).toMatchObject({ card_key: card, result: ids.has(card) ? 'accepted' : 'skipped' })
    expect(cards.status(card)).toBe(ids.has(card) ? item.destination : 'Queued')
  }
  expect(cards.writes).toEqual(keys)
}, 15_000)

it('drops an expired local waiter without letting its successor bypass the holder', async () => {
  const { dir } = await ready()
  const path = join(dir, 'jira-work-writes.lock')
  const release = await locks.acquireOrderedLock(path)
  const expired = locks.acquireOrderedLock(path, Date.now() + 25)
  const next = locks.acquireOrderedLock(path)
  await expect(expired).rejects.toBeInstanceOf(locks.LockTimeoutError)
  await release()
  await (await next)()
})
