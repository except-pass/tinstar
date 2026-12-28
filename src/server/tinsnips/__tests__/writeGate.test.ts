import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { IncomingMessage } from 'node:http'
import { afterEach, expect, it, vi } from 'vitest'
import { LIVE_ACTIONS_OFF_MESSAGE, tinsnipsCardOkSchema, tinsnipsOperationOkSchema } from '../../../shared/tinsnipsApi'
import { log } from '../../logger'
import { DEVICE_UNKNOWN_MESSAGE, WriteGate, type Whois } from '../writeGate'
import { liveApi } from './liveApi'

const phone = '192.0.2.10'
const computer = '192.0.2.20'
const devices: Record<string, unknown> = {
  [phone]: { Node: { Name: 'demo-phone.sample.example.' } },
  [computer]: { Node: { ComputedName: 'demo-phone', Name: 'demo-phone-1.sample.example.', Hostinfo: { Hostname: 'demo-phone' } } },
}
const whois: Whois = async address => {
  if (!devices[address]) throw new Error('peer not found')
  return devices[address]
}
const from = (address?: string | string[]) => ({ headers: { 'x-forwarded-for': address } }) as unknown as IncomingMessage
const listed = { owner_devices: ['demo-phone'] }
const empty = 'No device is named for decisions yet.'
const denied = "You can look on this device, but not decide. This device is demo-phone-1. Decide on one of the owner's devices."
const refused = (message: string) => ({ ok: false, error: { message } })
afterEach(() => vi.restoreAllMocks())

it('ignores both self-reported names and requires the entire network label', async () => {
  expect(await new WriteGate(whois).refusal(from(computer), ['demo-phone', 'demo'])).toBe(denied)
})

it('accepts the network label alone without case or self-reported names', async () => {
  expect(await new WriteGate(whois).refusal(from(phone), ['DEMO-PHONE'])).toBeNull()
})

it.each([
  ['no address', undefined], ['an empty address', ''], ['two addresses', `${phone}, ${computer}`], ['a repeated header', [phone, phone]],
  ['a name', 'demo-phone'], ['an option', '--help'], ['an address with a port', phone + ':80'], ['an unknown address', '192.0.2.99'],
])('refuses %s', async (_name, address) => {
  expect(await new WriteGate(whois).refusal(from(address), ['demo-phone'])).toBe(DEVICE_UNKNOWN_MESSAGE)
})

it('refuses an answer without a network name', async () => {
  for (const answer of [null, {}, { Node: { ComputedName: 'demo-phone' } }, { Node: { Name: '.example' } }])
    expect(await new WriteGate(async () => answer).refusal(from(phone), ['demo-phone'])).toBe(DEVICE_UNKNOWN_MESSAGE)
})

it('refuses every device while no computer is listed, and tells the maintainer once', async () => {
  const warn = vi.spyOn(log, 'warn').mockImplementation(() => {})
  const gate = new WriteGate(whois)
  for (const list of [[], [' ']]) expect(await gate.refusal(from(phone), list)).toBe(empty)
  expect(warn).toHaveBeenCalledOnce()
  expect(warn.mock.calls[0]![1]).toContain('owner_devices')
})

it('keeps a name for at most a minute and never keeps a failed lookup', async () => {
  let time = 0
  const lookup = vi.fn(whois)
  const gate = new WriteGate(lookup, () => time)
  await gate.refusal(from(phone), ['demo-phone'])
  time = 59_999
  await gate.refusal(from(phone), ['demo-phone'])
  expect(lookup).toHaveBeenCalledTimes(1)
  time = 60_000
  await gate.refusal(from(phone), ['demo-phone'])
  expect(lookup).toHaveBeenCalledTimes(2)
  lookup.mockRejectedValueOnce(new Error('timed out'))
  expect(await gate.refusal(from(computer), ['demo-phone'])).toBe(DEVICE_UNKNOWN_MESSAGE)
  expect(await gate.refusal(from(computer), ['demo-phone'])).toBe(denied)
})

it('changes a live card only from an allowed device, and lets every device read', async () => {
  const { queue, select, approve, skip, call, cards } = await liveApi({ whois, tinsnips: listed })
  const selection = await select(phone, 'DEMO-202') as { data: { selection_id: string } }
  for (const [address, message] of [[computer, denied], [null, DEVICE_UNKNOWN_MESSAGE],
    [`${phone}, ${computer}`, DEVICE_UNKNOWN_MESSAGE], ['192.0.2.99', DEVICE_UNKNOWN_MESSAGE]] as const) {
    const answer = await queue(address)
    expect(answer).toMatchObject({ live_actions_enabled: false, live_actions_notice: message })
    expect(answer.cards.length).toBeGreaterThan(0)
    expect(tinsnipsCardOkSchema.parse(await call(address, 'card/DEMO-202?scope=live')).data).toMatchObject({
      live_actions_enabled: false, live_actions_notice: message,
    })
    expect(await call(address, 'restore-skip', { scope: 'live', card_key: 'DEMO-201', skip_id: 'skip' })).toMatchObject(refused(message))
    expect(await select(address, 'DEMO-203')).toMatchObject(refused(message))
    expect(await approve(address, selection.data.selection_id)).toMatchObject(refused(message))
    expect(await skip(address, 'DEMO-201')).toMatchObject(refused(message))
    expect(await skip(address, 'DEMO-201', 'later')).toMatchObject(refused(message))
  }
  expect(cards.writes).toEqual([])

  expect(await queue(phone)).toMatchObject({ live_actions_enabled: true, live_actions_notice: null })
  expect(tinsnipsCardOkSchema.parse(await call(phone, 'card/DEMO-202?scope=live')).data.live_actions_enabled).toBe(true)
  // A refused attempt leaves nothing behind: the same operations work from the phone.
  expect(tinsnipsOperationOkSchema.parse(await skip(phone, 'DEMO-201')).data.items[0]?.result).toBe('skipped')
  expect(tinsnipsOperationOkSchema.parse(await approve(phone, selection.data.selection_id)).data.items[0]?.result).toBe('accepted')
  expect(cards.writes).toEqual(['DEMO-201', 'DEMO-202'])
})

it('asks again right before the change', async () => {
  let calls = 0
  let now = 0
  vi.spyOn(Date, 'now').mockImplementation(() => now += 60_000)
  const { select, approve, cards } = await liveApi({ tinsnips: listed, whois: async () => devices[calls++ < 3 ? phone : computer] })
  const selection = await select(phone, 'DEMO-202') as { data: { selection_id: string } }
  const answer = tinsnipsOperationOkSchema.parse(await approve(phone, selection.data.selection_id)).data
  expect(answer.items[0]).toMatchObject({ result: 'skipped', reason: denied })
  expect(cards.writes).toEqual([])
})

it('reports the main switch when it is off', async () => {
  const { queue, skip, call } = await liveApi({ whois, tinsnips: { liveActions: false } })
  expect(await queue(computer)).toMatchObject({ live_actions_notice: LIVE_ACTIONS_OFF_MESSAGE })
  expect(await call(computer, 'card/DEMO-202?scope=live')).toMatchObject({ data: { live_actions_notice: LIVE_ACTIONS_OFF_MESSAGE } })
  expect(await skip(computer, 'DEMO-201')).toMatchObject(refused(LIVE_ACTIONS_OFF_MESSAGE))
})

it('denies decisions without an owner device list', { timeout: 15000 }, async () => {
  vi.spyOn(log, 'warn').mockImplementation(() => {})
  for (const tinsnips of [{}, { owner_devices: [] }, { owner_devices: 'demo-phone' },
    { no_write_hosts: ['demo-computer'], reviews_per_hour: 'old', snips_per_day: -1 }]) {
    const { queue, select, skip, cards, call } = await liveApi({ whois, tinsnips })
    expect(await queue(phone)).toMatchObject({ live_actions_enabled: false, live_actions_notice: empty })
    expect(await call(phone, 'card/DEMO-202?scope=live')).toMatchObject({ data: { live_actions_notice: empty } })
    expect(await select(phone, 'DEMO-202')).toMatchObject(refused(empty))
    expect(await skip(phone, 'DEMO-201')).toMatchObject(refused(empty))
    expect(cards.writes).toEqual([])
  }
})

it('does not repair a missing Jira reason after removing just that card', async () => {
  const { root, skip, cards, call, notes } = await liveApi({ whois, tinsnips: listed })
  const saved = (cards as unknown as { notes: Map<string, unknown[]> }).notes
  const set = saved.set.bind(saved)
  saved.set = () => { throw new Error('Comment unavailable') }
  await skip(phone, 'DEMO-201')
  expect(cards.status('DEMO-201')).toBe('Queued')
  saved.set = set
  await writeFile(join(root, 'config.json'), JSON.stringify({ ask: { ownerLogins: ['demo'] },
    tinsnips: { ...listed, liveActions: true, live_action_cards: ['DEMO-202'] } }))
  await call(phone, 'operation/skip-request_changes-DEMO-201')
  await skip(phone, 'DEMO-201')
  expect(notes('DEMO-201')).toBe('[]')
  expect(cards.writes).toEqual(['DEMO-201'])
})
