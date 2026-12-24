import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it, onTestFinished, vi } from 'vitest'
import { TINSNIPS_API_FIXTURE_V1 as fixture } from '../../../shared/tinsnipsApi.fixture'
import { tinsnipsCardOkSchema, tinsnipsOperationOkSchema, tinsnipsQueueOkSchema, tinsnipsSelectionOkSchema } from '../../../shared/tinsnipsApi'
import { TinsnipsApi } from '../api'
import { IsolatedSource } from '../isolated'
import { TinsnipsStore } from '../store'
import { readTopics, type TopicEntry } from '../topics'
import { LiveTinSnipsClient } from '../../../tinsnips/review/liveClient'
import { liveApi } from './liveApi'

const keys = ['DEMO-241', 'DEMO-242', 'DEMO-243'] as const

const phoneOnly = async () => ({ Node: { ComputedName: 'demo-phone', Name: 'sample.example.' } })

function topicPackets() {
  return keys.map((key, index) => {
    const packet = structuredClone(fixture.cards[1]!.packet)
    packet.card_key = key
    packet.card_title = `Sample finished card ${index + 1}`
    packet.review_cycle_id = 'review-' + key
    packet.packet_version = 'version-' + key
    packet.comment_marks = []
    packet.recommendation.remaining_question = null
    return packet
  })
}

function topicFile(packets: ReturnType<typeof topicPackets>, line = 'The sample result is complete.'): Record<string, TopicEntry> {
  return Object.fromEntries(packets.map((packet, index) => [packet.card_key, {
    topic: index < 2 ? 'Checkout' : 'Export',
    line,
    destination: index < 2 ? 'Done' : 'Waiting for Prod Release',
    text_version: packet.card_title,
    comment_marks: [],
  }]))
}

async function isolatedTopics(packets = topicPackets()) {
  const root = await mkdtemp(join(tmpdir(), 'review-topics-'))
  await writeFile(join(root, 'config.json'), JSON.stringify({ ask: { ownerLogins: ['demo'], bridgeToken: 'x'.repeat(32) } }))
  const live = new TinsnipsStore(join(root, 'live.sqlite'))
  const store = new TinsnipsStore(join(root, 'isolated.sqlite'))
  const source = new IsolatedSource(root, store, packets)
  source.sampleTopics = topicFile(packets)
  const other = new IsolatedSource(join(root, 'control'), live, packets)
  const api = new TinsnipsApi({ kind: 'live', label: null, jiraTarget: other.jiraTarget,
    listReviewCards: () => other.listReviewCards(), readPacket: target => other.readPacket(target) }, source, live, root, store)
  const server = createServer((req, res) => void api.handle(req, res))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  onTestFinished(async () => {
    expect(other.writes).toEqual([])
    server.closeAllConnections()
    server.close()
    store.close()
    live.close()
    await rm(root, { recursive: true, force: true })
  })
  const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/api/tinsnips/'
  const call = async (route: string, body?: unknown) => {
    const response = await fetch(base + route, { method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined,
      headers: { 'Tailscale-User-Login': 'demo', 'X-Tinstar-UI': '1', 'Content-Type': 'application/json' } })
    return response.json()
  }
  const queue = async () => tinsnipsQueueOkSchema.parse(await call('queue?scope=isolated&wait=1')).data
  return { root, base, call, source, packets, queue, store }
}

function selectionBody(queue: Awaited<ReturnType<typeof tinsnipsQueueOkSchema.parse>>['data'], cardKeys: string[], operation_id: string) {
  const cards = queue.topics!.flatMap(group => group.cards).filter(card => cardKeys.includes(card.card_key))
  return {
    operation_id, scope: 'isolated', snapshot_id: queue.snapshot_id, purpose: 'topic',
    items: cards.map(card => ({ card_key: card.card_key, packet_version: card.packet_version, text_version: card.text_version,
      comment_marks: card.comment_marks, result_version: card.result_version, verdict_at: card.verdict_at ?? null, question: card.owner_question ?? null })),
    filter: { purpose: 'topic' },
  }
}

it('lists matching cards by topic and leaves ordinary cards as they are', async () => {
  const { queue, call } = await isolatedTopics()
  const answer = await queue()
  expect(answer.topics?.map(group => [group.name, group.cards.map(card => card.card_key)])).toEqual([
    ['Checkout', ['DEMO-241', 'DEMO-242']],
    ['Export', ['DEMO-243']],
  ])
  expect(answer.counts.gathering).toBe(0)
  expect(answer.cards.filter(card => card.topic).map(card => card.card_key)).toEqual([...keys])
  const card = tinsnipsCardOkSchema.parse(await call('card/DEMO-241?scope=isolated')).data
  expect(card.text_version).toBe('Sample finished card 1')
  expect(card.comment_marks).toEqual([])
})

it('accepts every ticked card from the list', async () => {
  const { call, queue, source } = await isolatedTopics()
  const answer = await queue()
  const selection = tinsnipsSelectionOkSchema.parse(await call('selection', selectionBody(answer, [...keys], 'sel-all'))).data
  const approved = tinsnipsOperationOkSchema.parse(await call('approve', { operation_id: 'apr-all', selection_id: selection.selection_id, confirmed: true })).data
  expect(approved.items.map(item => item.result)).toEqual(['accepted', 'accepted', 'accepted'])
  expect(approved.recommended_by).toBeNull()
  expect(source.writes).toEqual([...keys])
  expect((await queue()).topics ?? []).toEqual([])
})

it('leaves an unticked card on the list', async () => {
  const { call, queue, source } = await isolatedTopics()
  const answer = await queue()
  const selection = tinsnipsSelectionOkSchema.parse(await call('selection', selectionBody(answer, ['DEMO-241', 'DEMO-243'], 'sel-some'))).data
  tinsnipsOperationOkSchema.parse(await call('approve', { operation_id: 'apr-some', selection_id: selection.selection_id, confirmed: true }))
  expect(source.writes).toEqual(['DEMO-241', 'DEMO-243'])
  expect((await queue()).topics?.flatMap(group => group.cards.map(card => card.card_key))).toEqual(['DEMO-242'])
})

it('refuses only the changed card when the confirm tap finds a newer comment', async () => {
  const { call, queue, source, packets } = await isolatedTopics()
  const answer = await queue()
  packets[1]!.comment_marks = [{ id: '9', at: '2026-12-24T00:00:00Z', hash: 'later' }]
  const selection = tinsnipsSelectionOkSchema.parse(await call('selection', selectionBody(answer, [...keys], 'sel-before'))).data
  const approved = tinsnipsOperationOkSchema.parse(await call('approve', { operation_id: 'apr-before', selection_id: selection.selection_id, confirmed: true })).data
  expect(approved.items.map(item => item.result)).toEqual(['accepted', 'skipped', 'accepted'])
  expect(approved.items[1]?.reason).toMatch(/changed|list/)
  expect(source.writes).toEqual(['DEMO-241', 'DEMO-243'])
})

it('leaves a card whose comment arrived after the list was shown', async () => {
  const { call, queue, source, packets } = await isolatedTopics()
  const answer = await queue()
  const selection = tinsnipsSelectionOkSchema.parse(await call('selection', selectionBody(answer, [...keys], 'sel-comment'))).data
  packets[1]!.comment_marks = [{ id: '9', at: '2026-12-24T00:00:00Z', hash: 'later' }]
  const approved = tinsnipsOperationOkSchema.parse(await call('approve', { operation_id: 'apr-comment', selection_id: selection.selection_id, confirmed: true })).data
  expect(approved.items.map(item => item.result)).toEqual(['accepted', 'skipped', 'accepted'])
  expect(approved.items[1]?.reason).toMatch(/changed|list/)
  expect(source.writes).toEqual(['DEMO-241', 'DEMO-243'])
})

it('leaves a card whose line changed in the file after the list was shown', async () => {
  const { call, queue, source, packets } = await isolatedTopics()
  const answer = await queue()
  const selection = tinsnipsSelectionOkSchema.parse(await call('selection', selectionBody(answer, [...keys], 'sel-line'))).data
  source.sampleTopics = topicFile(packets, 'A later sample line.')
  const approved = tinsnipsOperationOkSchema.parse(await call('approve', { operation_id: 'apr-line', selection_id: selection.selection_id, confirmed: true })).data
  expect(approved.items.every(item => item.result === 'skipped')).toBe(true)
  expect(source.writes).toEqual([])
})

it('refuses and names a card that is gone or changed, and accepts the others', async () => {
  const { call, queue, source } = await isolatedTopics()
  const answer = await queue()
  const body = selectionBody(answer, [...keys], 'sel-out')
  body.items[0]!.card_key = 'DEMO-999'
  body.items[1]!.text_version = 'An older sample text'
  const selection = tinsnipsSelectionOkSchema.parse(await call('selection', body)).data
  expect(selection.items.map(item => item.card_key)).toEqual(['DEMO-243'])
  expect(selection.refused?.map(item => item.card_key)).toEqual(['DEMO-999', 'DEMO-242'])
  const approved = tinsnipsOperationOkSchema.parse(await call('approve', { operation_id: 'apr-out', selection_id: selection.selection_id, confirmed: true })).data
  expect(approved.items.map(item => [item.card_key, item.result, item.reason])).toEqual([
    ['DEMO-243', 'accepted', null],
    ['DEMO-999', 'skipped', 'This card is not on the list.'],
    ['DEMO-242', 'skipped', 'The card changed. It stays on the list.'],
  ])
  expect(source.writes).toEqual(['DEMO-243'])
  expect(await call('selection', { ...body, operation_id: 'sel-gone', snapshot_id: 'snap-gone' })).toMatchObject({ error: { code: 'CONFLICT' } })
})

it('never shows the topics of the live page on the isolated page', async () => {
  const { root, queue, source, packets } = await isolatedTopics()
  await writeFile(join(root, 'topics.json'), JSON.stringify(topicFile(packets, 'A line of the live page.')))
  source.sampleTopics = undefined
  expect((await queue()).topics ?? []).toEqual([])
})

it('writes once when the same tap is sent twice', async () => {
  const { call, queue, source } = await isolatedTopics()
  const answer = await queue()
  const selection = tinsnipsSelectionOkSchema.parse(await call('selection', selectionBody(answer, ['DEMO-241'], 'sel-twice'))).data
  const request = { operation_id: 'apr-twice', selection_id: selection.selection_id, confirmed: true }
  const [first, second] = await Promise.all([call('approve', request), call('approve', request)])
  expect(first).toEqual(second)
  expect(source.writes).toEqual(['DEMO-241'])
})

it('reads the result back after the connection is cut', async () => {
  const { call, queue, source } = await isolatedTopics()
  source.loseReadback.add('DEMO-241')
  const answer = await queue()
  const selection = tinsnipsSelectionOkSchema.parse(await call('selection', selectionBody(answer, ['DEMO-241'], 'sel-cut'))).data
  const approved = tinsnipsOperationOkSchema.parse(await call('approve', { operation_id: 'apr-cut', selection_id: selection.selection_id, confirmed: true })).data
  expect(approved.items[0]?.result).toBe('uncertain')
  const read = tinsnipsOperationOkSchema.parse(await call('operation/apr-cut')).data
  expect(read.items[0]?.result).toBe('accepted')
  expect(source.writes).toEqual(['DEMO-241'])
})

it('keeps going after a failed write and never shows that card as accepted', async () => {
  const { call, queue, source } = await isolatedTopics()
  source.failures.add('DEMO-242')
  const answer = await queue()
  const selection = tinsnipsSelectionOkSchema.parse(await call('selection', selectionBody(answer, [...keys], 'sel-fail'))).data
  const approved = tinsnipsOperationOkSchema.parse(await call('approve', { operation_id: 'apr-fail', selection_id: selection.selection_id, confirmed: true })).data
  expect(approved.items.map(item => item.result)).toEqual(['accepted', 'failed', 'accepted'])
  expect(source.writes).toEqual(['DEMO-241', 'DEMO-243'])
})

it('leaves the page as today when topics.json is missing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'review-no-topics-'))
  await writeFile(join(root, 'config.json'), JSON.stringify({ ask: { ownerLogins: ['demo'], bridgeToken: 'x'.repeat(32) } }))
  const live = new TinsnipsStore(join(root, 'live.sqlite'))
  const store = new TinsnipsStore(join(root, 'isolated.sqlite'))
  const packets = structuredClone(fixture.cards.map(row => row.packet))
  const source = new IsolatedSource(root, store, packets)
  for (const row of fixture.cards) if (row.verdict) store.saveVerdict(row.packet.card_key, row.verdict)
  const other = new IsolatedSource(join(root, 'control'), live, packets)
  const api = new TinsnipsApi({ kind: 'live', label: null, jiraTarget: other.jiraTarget,
    listReviewCards: () => other.listReviewCards(), readPacket: target => other.readPacket(target) }, source, live, root, store)
  const server = createServer((req, res) => void api.handle(req, res))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  onTestFinished(async () => {
    server.closeAllConnections(); server.close(); store.close(); live.close()
    await rm(root, { recursive: true, force: true })
  })
  const queue = tinsnipsQueueOkSchema.parse(await (await fetch(
    'http://127.0.0.1:' + (server.address() as { port: number }).port + '/api/tinsnips/queue?scope=isolated&wait=1',
    { headers: { 'Tailscale-User-Login': 'demo', 'X-Tinstar-UI': '1' } },
  )).json()).data
  expect(queue.topics ?? []).toEqual([])
  expect(queue.cards.find(card => card.card_key === 'DEMO-202')?.bucket).toBe('recommended')
})

it('leaves out only the broken entry of topics.json', async () => {
  const root = await mkdtemp(join(tmpdir(), 'review-topics-file-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  await writeFile(join(root, 'topics.json'), JSON.stringify({
    'DEMO-1': { topic: 'Checkout', line: 'Ready.', destination: 'Done', text_version: 'A', comment_marks: [] },
    'DEMO-2': { topic: 'Checkout' },
  }))
  expect(Object.keys(readTopics(root))).toEqual(['DEMO-1'])
})

it('keeps a live card with a released result out of the topic and still names both versions on an unprepared card', async () => {
  const { root, queue, cards, call } = await liveApi()
  const packet = (await cards.readPacket({ id: 'DEMO-202', key: 'DEMO-202', title: 'x' }))
  await writeFile(join(root, 'topics.json'), JSON.stringify({
    'DEMO-202': { topic: 'Checkout', line: 'Ready.', destination: 'Done', text_version: packet.card_title, comment_marks: packet.comment_marks ?? [] },
  }))
  const listed = await queue('192.0.2.10')
  expect(listed.topics ?? []).toEqual([])
  expect(listed.cards.find(card => card.card_key === 'DEMO-202')?.topic ?? null).toBeNull()
  await writeFile(join(root, 'released.json'), '{}')
  const hidden = tinsnipsCardOkSchema.parse(await call('192.0.2.10', 'card/DEMO-204?scope=live')).data
  expect(hidden.text_version).toBeTruthy()
  expect(hidden.comment_marks).toEqual(hidden.packet.comment_marks ?? [])
})

it('does not delay the list while a topic card is still being read', async () => {
  const { root, cards, call, queue } = await liveApi()
  const packet = structuredClone(fixture.cards[1]!.packet)
  packet.card_key = 'DEMO-241'
  packet.card_title = 'Sample finished card 1'
  packet.comment_marks = []
  packet.packet_version = 'version-DEMO-241'
  packet.review_cycle_id = 'review-DEMO-241'
  const other = structuredClone(fixture.cards[0]!.packet)
  cards.replace([packet, other])
  await writeFile(join(root, 'released.json'), '{}')
  await writeFile(join(root, 'topics.json'), JSON.stringify({
    'DEMO-241': { topic: 'Checkout', line: 'The sample result is complete.', destination: 'Done', text_version: packet.card_title, comment_marks: [] },
  }))
  const reads: string[] = []
  const read = cards.readPacket.bind(cards)
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  cards.readPacket = async target => {
    reads.push(target.key)
    if (target.key === 'DEMO-241') await pending
    return read(target)
  }
  try {
    const started = Date.now()
    const first = tinsnipsQueueOkSchema.parse(await call('192.0.2.10', 'queue?scope=live')).data
    expect(Date.now() - started).toBeLessThan(1000)
    expect(first.topics).toEqual([{ name: 'Checkout', cards: [], reading: { left: 1, total: 1 } }])
    expect(first.topics_reading).toEqual({ done: 0, total: 1 })
    expect(first.cards.find(card => card.card_key === 'DEMO-241')?.topic ?? null).toBeNull()
    release()
    const listed = await queue('192.0.2.10')
    expect(listed.topics?.[0]?.cards[0]?.card_key).toBe('DEMO-241')
    expect(listed.topics_reading).toBeUndefined()
    // Reading the other cards ahead does not read this one a second time.
    expect(reads.filter(key => key === 'DEMO-241')).toHaveLength(1)
  } finally { release() }
})

it('names a topic card that could not be read', async () => {
  const { root, cards, call, queue } = await liveApi()
  const packet = structuredClone(fixture.cards[1]!.packet)
  packet.card_key = 'DEMO-241'
  packet.card_title = 'Sample finished card 1'
  packet.comment_marks = []
  packet.packet_version = 'version-DEMO-241'
  packet.review_cycle_id = 'review-DEMO-241'
  cards.replace([packet])
  await writeFile(join(root, 'released.json'), '{}')
  await writeFile(join(root, 'topics.json'), JSON.stringify({
    'DEMO-241': { topic: 'Checkout', line: 'The sample result is complete.', destination: 'Done', text_version: packet.card_title, comment_marks: [] },
  }))
  cards.readPacket = async () => { throw new Error('unreadable') }
  tinsnipsQueueOkSchema.parse(await call('192.0.2.10', 'queue?scope=live'))
  const listed = await queue('192.0.2.10')
  expect(listed.topics ?? []).toEqual([])
  expect(listed.topic_unread).toEqual([{ card_key: 'DEMO-241', title: 'Sample finished card 1' }])
})

it('keeps one topic fill while the page polls, and wait does not hold the list', async () => {
  const { root, cards, call } = await liveApi()
  const packet = structuredClone(fixture.cards[1]!.packet)
  packet.card_key = 'DEMO-241'
  packet.card_title = 'Sample finished card 1'
  packet.comment_marks = []
  packet.packet_version = 'version-DEMO-241'
  packet.review_cycle_id = 'review-DEMO-241'
  cards.replace([packet])
  await writeFile(join(root, 'released.json'), '{}')
  await writeFile(join(root, 'topics.json'), JSON.stringify({
    'DEMO-241': { topic: 'Checkout', line: 'The sample result is complete.', destination: 'Done', text_version: packet.card_title, comment_marks: [] },
  }))
  let reads = 0
  const read = cards.readPacket.bind(cards)
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  cards.readPacket = async target => {
    reads += 1
    if (target.key === 'DEMO-241') await pending
    return read(target)
  }
  try {
    const first = tinsnipsQueueOkSchema.parse(await call('192.0.2.10', 'queue?scope=live')).data
    expect(first.topics_reading).toEqual({ done: 0, total: 1 })
    const polled = tinsnipsQueueOkSchema.parse(await call('192.0.2.10', 'queue?scope=live')).data
    expect(polled.snapshot_id).toBe(first.snapshot_id)
    expect(polled.topics_reading).toEqual({ done: 0, total: 1 })
    const started = Date.now()
    const waited = tinsnipsQueueOkSchema.parse(await call('192.0.2.10', 'queue?scope=live&wait=1')).data
    expect(Date.now() - started).toBeLessThan(1000)
    expect(waited.topics_reading).toEqual({ done: 0, total: 1 })
    expect(reads).toBe(1)
    release()
    for (let attempt = 0; attempt < 40; attempt++) {
      const listed = tinsnipsQueueOkSchema.parse(await call('192.0.2.10', 'queue?scope=live&wait=1')).data
      if (!listed.topics_reading) break
      await new Promise(resolve => setTimeout(resolve, 50))
    }
  } finally { release() }
})

it('writes nothing when this device may not decide', async () => {
  const phone = '192.0.2.10'
  const computer = '192.0.2.20'
  const { root, cards, call, queue } = await liveApi({
    whois: async address => ({ Node: { ComputedName: address === computer ? 'demo-computer' : 'demo-phone', Name: 'sample.example.' } }),
    tinsnips: { liveActions: true, live_action_cards: ['DEMO-241'], no_write_hosts: ['demo-computer'] },
  })
  const packet = structuredClone(fixture.cards[1]!.packet)
  packet.card_key = 'DEMO-241'
  packet.card_title = 'Sample finished card 1'
  packet.comment_marks = []
  packet.packet_version = 'version-DEMO-241'
  packet.review_cycle_id = 'review-DEMO-241'
  cards.replace([packet])
  await writeFile(join(root, 'released.json'), '{}')
  await writeFile(join(root, 'topics.json'), JSON.stringify({
    'DEMO-241': { topic: 'Checkout', line: 'The sample result is complete.', destination: 'Done', text_version: packet.card_title, comment_marks: [] },
  }))
  const listed = await queue(phone)
  expect(listed.topics?.[0]?.cards[0]?.card_key).toBe('DEMO-241')
  const refused = await queue(computer)
  expect(refused.live_actions_enabled).toBe(false)
  const body = {
    operation_id: 'sel-device', scope: 'live', snapshot_id: listed.snapshot_id, purpose: 'topic',
    items: [{ card_key: 'DEMO-241', packet_version: listed.topics![0]!.cards[0]!.packet_version, verdict_at: null, question: null,
      text_version: listed.topics![0]!.cards[0]!.text_version, comment_marks: listed.topics![0]!.cards[0]!.comment_marks }],
    filter: null,
  }
  expect(await call(computer, 'selection', body)).toMatchObject({ error: { code: 'FORBIDDEN' } })
  expect(cards.writes).toEqual([])
})

it('sends a topic card without a released result back with the topic check, and refuses a changed card', async () => {
  const { call, queue, source, packets } = await isolatedTopics()
  const answer = await queue()
  const card = tinsnipsCardOkSchema.parse(await call('card/DEMO-242?scope=isolated')).data
  const reason = 'Keep the pay button fully visible.'
  const sent = tinsnipsOperationOkSchema.parse(await call('skip', {
    operation_id: 'skip-topic', scope: 'isolated', card_key: 'DEMO-242', review_cycle_id: card.packet.review_cycle_id,
    packet_version: card.packet.packet_version, path: 'request_changes', reason,
    text_version: card.text_version, comment_marks: card.comment_marks,
  })).data
  expect(sent.skip?.result).toBe('skipped')
  expect(JSON.stringify((source as unknown as { notes: Map<string, unknown> }).notes.get('DEMO-242'))).toContain(reason)
  expect((await queue()).topics?.flatMap(group => group.cards.map(item => item.card_key))).toEqual(['DEMO-241', 'DEMO-243'])

  const again = await isolatedTopics()
  const listed = await again.queue()
  const fresh = tinsnipsCardOkSchema.parse(await again.call('card/DEMO-241?scope=isolated')).data
  again.packets[0]!.card_title = 'A later sample title'
  expect(await again.call('skip', {
    operation_id: 'skip-text', scope: 'isolated', card_key: 'DEMO-241', review_cycle_id: fresh.packet.review_cycle_id,
    packet_version: fresh.packet.packet_version, path: 'request_changes', reason,
    text_version: fresh.text_version, comment_marks: fresh.comment_marks,
  })).toMatchObject({ error: { message: expect.stringMatching(/changed|list/) } })
  expect(again.source.writes).toEqual([])

  const comments = await isolatedTopics()
  await comments.queue()
  const before = tinsnipsCardOkSchema.parse(await comments.call('card/DEMO-241?scope=isolated')).data
  comments.packets[0]!.comment_marks = [{ id: '9', at: '2026-12-24T00:00:00Z', hash: 'later' }]
  expect(await comments.call('skip', {
    operation_id: 'skip-comment', scope: 'isolated', card_key: 'DEMO-241', review_cycle_id: before.packet.review_cycle_id,
    packet_version: before.packet.packet_version, path: 'request_changes', reason,
    text_version: before.text_version, comment_marks: before.comment_marks,
  })).toMatchObject({ error: { message: expect.stringMatching(/changed|list/) } })
  expect(comments.source.writes).toEqual([])
  expect(listed.topics?.[0]?.cards.map(item => item.card_key)).toEqual(['DEMO-241', 'DEMO-242'])
  expect(answer.cards.find(item => item.card_key === 'DEMO-242')?.topic).toBe('Checkout')
  expect(packets[1]!.card_key).toBe('DEMO-242')
})

it('keeps a later skip on a topic card and refuses more evidence for that card', async () => {
  const { call, queue } = await isolatedTopics()
  await queue()
  const card = tinsnipsCardOkSchema.parse(await call('card/DEMO-241?scope=isolated')).data
  const later = tinsnipsOperationOkSchema.parse(await call('skip', {
    operation_id: 'skip-later-topic', scope: 'isolated', card_key: 'DEMO-241', review_cycle_id: card.packet.review_cycle_id,
    packet_version: card.packet.packet_version, path: 'later', text_version: card.text_version,
  })).data
  expect(later.skip?.receipt).toContain('Show it again')
  const other = tinsnipsCardOkSchema.parse(await call('card/DEMO-242?scope=isolated')).data
  expect(await call('skip', {
    operation_id: 'skip-more-topic', scope: 'isolated', card_key: 'DEMO-242', review_cycle_id: other.packet.review_cycle_id,
    packet_version: other.packet.packet_version, path: 'more_evidence', request_text: 'Show the pay button.',
    text_version: other.text_version,
  })).toMatchObject({ error: { message: 'This card is on a finished list.' } })
})

it('still needs the Inspector result to send back a live card that has a released result', async () => {
  const phone = '192.0.2.10'
  const { root, cards, call, queue } = await liveApi({ whois: phoneOnly, tinsnips: { no_write_hosts: ['demo-computer'] } })
  const packet = await cards.readPacket({ id: 'DEMO-202', key: 'DEMO-202', title: 'x' })
  await writeFile(join(root, 'topics.json'), JSON.stringify({
    'DEMO-202': { topic: 'Checkout', line: 'Ready.', destination: 'Done', text_version: packet.card_title, comment_marks: packet.comment_marks ?? [] },
  }))
  await queue(phone)
  expect(await call(phone, 'skip', {
    operation_id: 'skip-released', scope: 'live', card_key: 'DEMO-202', review_cycle_id: packet.review_cycle_id,
    packet_version: packet.packet_version, path: 'request_changes', reason: 'Keep the third row.',
    text_version: packet.card_title, comment_marks: packet.comment_marks ?? [],
  })).toMatchObject({ error: { message: expect.stringMatching(/changed|eligible/) } })
  expect(cards.writes).toEqual([])
})

it('accepts a taken-out topic card alone with the topic check', async () => {
  const { call, queue, source } = await isolatedTopics()
  const answer = await queue()
  const selection = tinsnipsSelectionOkSchema.parse(await call('selection', selectionBody(answer, ['DEMO-242'], 'sel-alone'))).data
  const approved = tinsnipsOperationOkSchema.parse(await call('approve', { operation_id: 'apr-alone', selection_id: selection.selection_id, confirmed: true })).data
  expect(approved.items.map(item => item.result)).toEqual(['accepted'])
  expect(source.writes).toEqual(['DEMO-242'])
})

it('accepts 11 cards one after the other while a second acceptance waits its turn', async () => {
  const template = topicPackets()[0]!
  const packets = Array.from({ length: 13 }, (_, index) => {
    const key = `DEMO-${241 + index}`
    return { ...structuredClone(template), card_key: key, card_title: `Sample finished card ${index + 1}`,
      review_cycle_id: 'review-' + key, packet_version: 'version-' + key }
  })
  const { call, queue, source } = await isolatedTopics(packets)
  const names = packets.map(packet => packet.card_key)
  const first = names.slice(0, 11)
  const second = names.slice(11)
  source.failures.add('DEMO-246')
  // The board gives up on a second move at once here. The real one does so after five seconds.
  let moving = 0
  const move = source.jiraTarget.transition.bind(source.jiraTarget)
  source.jiraTarget.transition = (async (...input: Parameters<typeof move>) => {
    if (moving) throw new Error('The write lock is taken')
    moving += 1
    try {
      await new Promise(resolve => setTimeout(resolve, 20))
      return await move(...input)
    } finally { moving -= 1 }
  }) as typeof move
  const answer = await queue()
  const select = async (cards: string[], id: string) =>
    tinsnipsSelectionOkSchema.parse(await call('selection', selectionBody(answer, cards, id))).data.selection_id
  const request = { operation_id: 'apr-many', selection_id: await select(first, 'sel-many'), confirmed: true }
  const other = { operation_id: 'apr-other', selection_id: await select(second, 'sel-other'), confirmed: true }
  const running = call('approve', request)
  while (!source.writes.length) await new Promise(resolve => setTimeout(resolve, 5))
  const seen = tinsnipsOperationOkSchema.parse(await call('operation/apr-many')).data
  expect(seen.items.filter(item => item.result === 'accepted').length).toBeLessThan(10)
  expect(seen.working).toBe(true)
  const [many, few] = (await Promise.all([running, call('approve', other)])).map(value => tinsnipsOperationOkSchema.parse(value).data)
  expect(many!.items.map(item => item.card_key)).toEqual(first)
  expect(tinsnipsOperationOkSchema.parse(await call('operation/apr-many')).data.working).toBeUndefined()
  expect(many!.items.map(item => item.result)).toEqual(first.map(key => key === 'DEMO-246' ? 'failed' : 'accepted'))
  expect(few!.items.map(item => item.result)).toEqual(['accepted', 'accepted'])
  expect(source.writes).toHaveLength(12)
  const again = tinsnipsOperationOkSchema.parse(await call('approve', request)).data
  expect(again.items.map(item => item.result)).toEqual(many!.items.map(item => item.result))
  expect(source.writes).toHaveLength(12)
  expect((await queue()).topics!.flatMap(group => group.cards.map(card => card.card_key))).toEqual(['DEMO-246'])
})

it('sends a finished live card back with a reason, and shows a skipped one again', async () => {
  const phone = '192.0.2.10'
  const { root, cards, call, queue, notes } = await liveApi({ whois: phoneOnly, tinsnips: { no_write_hosts: ['demo-computer'], live_action_cards: ['DEMO-241', 'DEMO-242'] } })
  const packets = topicPackets().slice(0, 2)
  cards.replace(packets)
  await writeFile(join(root, 'released.json'), '{}')
  await writeFile(join(root, 'topics.json'), JSON.stringify(topicFile(packets)))
  await queue(phone)
  const skip = async (key: string, extra: object) => {
    const card = tinsnipsCardOkSchema.parse(await call(phone, `card/${key}?scope=live`)).data
    expect(card).toMatchObject({ destination: 'Done', verdict: null })
    return call(phone, 'skip', { operation_id: 'skip-' + key, scope: 'live', card_key: key, review_cycle_id: card.packet.review_cycle_id,
      packet_version: card.packet.packet_version, text_version: card.text_version, comment_marks: card.comment_marks, ...extra })
  }
  const back = tinsnipsOperationOkSchema.parse(await skip('DEMO-241', { path: 'request_changes', reason: 'Keep the pay button visible.' })).data
  expect(back.skip?.result).toBe('skipped')
  expect(notes('DEMO-241')).toContain('Keep the pay button visible.')
  tinsnipsOperationOkSchema.parse(await skip('DEMO-242', { path: 'later' }))
  const later = (await queue(phone)).cards.find(card => card.card_key === 'DEMO-242')
  expect(later).toMatchObject({ bucket: 'skipped', skip_id: 'skip-DEMO-242', topic: null })
  await call(phone, 'restore-skip', { scope: 'live', card_key: 'DEMO-242', skip_id: 'skip-DEMO-242' })
  expect((await queue(phone)).topics?.flatMap(group => group.cards.map(card => card.card_key))).toEqual(['DEMO-242'])
})

it('takes the real requests of the page for a card without an Inspector result', async () => {
  const { base, source } = await isolatedTopics()
  const send = globalThis.fetch
  onTestFinished(() => { vi.unstubAllGlobals() })
  vi.stubGlobal('fetch', (path: string, init: RequestInit = {}) => send(new URL(path, base), {
    ...init, headers: { ...init.headers as Record<string, string>, 'Tailscale-User-Login': 'demo' } }))
  const page = new LiveTinSnipsClient('isolated')
  const skip = async (cardId: string, path: 'later' | 'request_changes', note: string | null) => {
    const { card } = await page.loadCard(cardId)
    expect(card.verdictAt).toBeNull()
    return page.skip({ cardId, path, note, operationId: `real-${cardId}-${path}`, reviewCycleId: card.reviewCycleId, packetVersion: card.packetVersion,
      textVersion: card.textVersion, resultVersion: card.resultVersion, verdictAt: card.verdictAt, commentMarks: card.commentMarks })
  }
  const listed = async () => (await page.loadQueue(undefined, true)).topics.flatMap(group => group.cards.map(card => card.id))

  // Skip for later, and show it again.
  expect((await skip('DEMO-241', 'later', null)).result).toBe('skipped')
  const later = (await page.loadQueue(undefined, true)).cards.find(card => card.id === 'DEMO-241')!
  expect(later.group).toBe('skipped')
  await page.restoreSkip('DEMO-241', later.skipId!)
  expect(await listed()).toContain('DEMO-241')

  // Send back, and get more evidence. The page sends both with the words of the owner.
  const notes = () => JSON.stringify([...(source as unknown as { notes: Map<string, unknown> }).notes])
  expect((await skip('DEMO-242', 'request_changes', 'Keep the pay button visible.')).result).toBe('skipped')
  expect(notes()).toContain('Keep the pay button visible.')
  expect((await skip('DEMO-243', 'request_changes', 'Proof missing: show the export clock.')).result).toBe('skipped')
  expect(notes()).toContain('Proof missing: show the export clock.')

  // Approve the one that is left.
  const queue = await page.loadQueue(undefined, true)
  const card = queue.topics[0]!.cards[0]!
  const receipts = await page.approve([{ id: card.id, packetVersion: card.packetVersion!, textVersion: card.textVersion, resultVersion: card.resultVersion,
    commentMarks: card.commentMarks, verdictAt: null, ownerQuestion: null, destination: card.destination }],
  queue.snapshotId, { selectionOperationId: 'real-select', approveOperationId: 'real-approve' }, 'topic')
  expect(receipts.map(item => [item.id, item.result])).toEqual([['DEMO-241', 'accepted']])
  expect(await listed()).toEqual([])
})

it.each([
  ['its comments came only in part', (packet: ReturnType<typeof topicPackets>[number]) => { Object.assign(packet, { coverage_notes: { comments_complete: false } }) }],
  ['the read failed', (packet: ReturnType<typeof topicPackets>[number]) => { packet.read_failed = true }],
])('leaves a card on the list and does not call it changed when %s', async (_name, fault) => {
  const { call, queue, source, packets } = await isolatedTopics()
  const answer = await queue()
  const selection = tinsnipsSelectionOkSchema.parse(await call('selection', selectionBody(answer, ['DEMO-241', 'DEMO-242'], 'sel-unread'))).data
  fault(packets[0]!)
  const approved = tinsnipsOperationOkSchema.parse(await call('approve', { operation_id: 'apr-unread', selection_id: selection.selection_id, confirmed: true })).data
  expect(approved.items.map(item => [item.result, item.reason])).toEqual([
    ['skipped', 'The card could not be read. It stays on the list.'], ['accepted', null]])
  expect(source.writes).toEqual(['DEMO-242'])
  expect((await queue()).topics?.flatMap(group => group.cards.map(card => card.card_key))).toEqual(['DEMO-243'])
})
