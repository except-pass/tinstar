import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { TINSNIPS_API_FIXTURE_V1 as fixture } from '../../../shared/tinsnipsApi.fixture'
import * as locks from '../../infra/lock'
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

it('keeps the Jira refusal when a transition was actually rejected', async () => {
  const { cards, accept } = await ready()
  cards.failures.add(key)
  expect((await accept()).data.items[0]).toMatchObject({ result: 'failed', reason: 'Jira returned HTTP 400' })
  expect(cards.writes).toEqual([])
})

it('reads back a restart snapshot taken while queued without dispatching the abandoned Accept', async () => {
  const { live, accept, dir, id, cards } = await ready()
  const restarted = await liveApi(device)
  const release = await locks.acquireLock(join(dir, 'jira-work-writes.lock'))
  const acquire = vi.spyOn(locks, 'acquireOrderedLock')
  const pending = accept()
  await vi.waitFor(() => expect(acquire).toHaveBeenCalled())
  restarted.live.saveOperation(id, live.operation(id) as Parameters<typeof live.saveOperation>[1])
  // Drain the original process without letting it dispatch after taking the snapshot.
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000)
  await pending
  clock.mockRestore()
  await release()
  expect(cards.writes).toEqual([])
  const read = await restarted.call(phone, 'operation/' + id)
  expect(read.data.items[0]).toMatchObject({ result: 'failed', reason: 'Not saved. The change was not sent. Review the card again.' })
  expect(restarted.cards.writes).toEqual([])
  expect(restarted.cards.status(key)).toBe('Ready for Review')
})

it('serves five Accepts once each among competing writers in arrival order', async () => {
  const rows = Array.from({ length: 5 }, (_, i) => {
    const row = structuredClone(sample)
    row.packet.card_key = 'DEMO-' + (500 + i)
    return row
  })
  const { root, cards, select, approve } = await liveApi({ ...device, rows })
  const ids = []
  for (const row of rows) ids.push((await select(phone, row.packet.card_key)).data.selection_id)
  const path = join(root, 'live', 'tinsnips', 'isolated', 'jira-work-writes.lock')
  const release = await locks.acquireOrderedLock(path)
  const acquire = vi.spyOn(locks, 'acquireOrderedLock')
  const jobs = []
  const order: number[] = []
  for (const [i, id] of ids.entries()) {
    jobs.push(approve(phone, id))
    await vi.waitFor(() => expect(acquire).toHaveBeenCalledTimes(i * 2 + 1))
    jobs.push(locks.acquireOrderedLock(path).then(async unlock => {
      order.push(cards.writes.length)
      await unlock()
    }))
  }
  await release()
  await Promise.all(jobs)
  expect(order).toEqual([1, 2, 3, 4, 5])
  expect(cards.writes).toEqual(rows.map(row => row.packet.card_key))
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
