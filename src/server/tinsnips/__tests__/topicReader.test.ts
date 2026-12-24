import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { TINSNIPS_API_FIXTURE_V1 as fixture } from '../../../shared/tinsnipsApi.fixture'
import { SnapshotKeeper } from '../snapshot'
import { MemoryCardSource, type CardListResult } from '../source'
import { TinsnipsStore } from '../store'
import { TopicReader } from '../topicReader'

const tick = (ms = 5) => new Promise(resolve => setTimeout(resolve, ms))

/** Finished cards on a live board. A read waits until the test lets it go, unless `hold` is off. */
async function board(count: number, options: { hold?: boolean; edited?: string | null } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'topic-reader-'))
  const store = new TinsnipsStore(':memory:')
  onTestFinished(async () => {
    vi.useRealTimers()
    releaseAll()
    await tick()
    store.close()
    await rm(root, { recursive: true, force: true })
  })
  const keys = Array.from({ length: count }, (_, index) => `DEMO-${301 + index}`)
  const packets = keys.map(key => Object.assign(structuredClone(fixture.cards[1]!.packet), { card_key: key, card_title: `Sample ${key}`,
    review_cycle_id: `review-${key}`, packet_version: `version-${key}`, comment_marks: [] }))
  for (const packet of packets) packet.recommendation.remaining_question = null
  // In one step: a background refresh must not see half a file.
  const save = async (entries: unknown) => {
    await writeFile(join(root, 'topics.new'), JSON.stringify(entries))
    await rename(join(root, 'topics.new'), join(root, 'topics.json'))
  }
  const topics = (names = keys, line = 'The sample result is complete.') => save(
    Object.fromEntries(names.map(key => [key, { topic: 'Checkout', line, destination: 'Done', text_version: `Sample ${key}`, comment_marks: [] }])))
  const topicsFile = async (change: (entries: Record<string, { comment_marks: unknown[] }>) => void) => {
    const entries = JSON.parse(await readFile(join(root, 'topics.json'), 'utf8'))
    change(entries)
    await save(entries)
  }
  await topics()
  await writeFile(join(root, 'released.json'), '{}')
  await writeFile(join(root, 'config.json'), '{}')

  const source = new MemoryCardSource('live', packets)
  const edited = options.edited === undefined ? 'first' : options.edited
  const targets: CardListResult['targets'] = keys.map(key => ({ id: key, key, title: `Sample ${key}`, lastEdited: edited }))
  const listing: { answer: () => CardListResult; count: number } = { count: 0,
    answer: () => ({ targets: [...targets], expected: targets.length, complete: true, reason: null }) }
  source.listReviewCards = async () => { listing.count++; return listing.answer() }
  const reads: string[] = []
  const active: string[] = []
  const most = { value: 0 }
  const waiting: Array<() => void> = []
  const gate = { hold: options.hold ?? true }
  const releaseAll = () => { gate.hold = false; for (const go of waiting.splice(0)) go() }
  const read = source.readPacket.bind(source)
  source.readPacket = async target => {
    expect(active).not.toContain(target.key)
    reads.push(target.key)
    active.push(target.key)
    most.value = Math.max(most.value, active.length)
    try {
      if (gate.hold) await new Promise<void>(resolve => waiting.push(resolve))
      return await read(target)
    } finally { active.splice(active.indexOf(target.key), 1) }
  }
  const newKeeper = () => new SnapshotKeeper(store, () => false, undefined, root)
  const keeper = newKeeper()
  const shown = async (wait = false, from = keeper) => {
    const { answer } = await from.queue(source, { wait })
    return { answer, reading: answer.topics_reading, unread: answer.topic_unread?.map(card => card.card_key),
      cards: (answer.topics ?? []).flatMap(group => group.cards.map(card => card.card_key)) }
  }
  const finished = async () => {
    for (let attempt = 0; attempt < 200; attempt++) {
      const now = await shown()
      if (!now.reading) return now
      await tick()
    }
    throw new Error('The reading did not end')
  }
  const holdAgain = () => { gate.hold = true }
  return { store, packets, source, keys, targets, listing, topics, topicsFile, reads, most, waiting, releaseAll, holdAgain, newKeeper, keeper, shown, finished }
}

const sorted = (keys: string[]) => [...keys].sort()

it('reads each card once, three at a time, while the page asks every 100 ms', async () => {
  const { keys, waiting, listing, reads, most, shown } = await board(8)
  expect((await shown()).reading).toEqual({ done: 0, total: 8 })
  const seen: number[] = []
  for (let poll = 0; poll < 12; poll++) {
    waiting.shift()?.()
    await tick(100)
    const now = await shown()
    // Each finished card is on the page at once, and the count agrees with it.
    expect(now.cards).toHaveLength(now.reading?.done ?? 8)
    seen.push(now.cards.length)
    if (!now.reading) break
  }
  expect(seen).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
  expect(reads).toEqual(keys)
  expect(most.value).toBe(3)
  // The first list, and the refresh behind the last answer.
  await tick(50)
  expect(listing.count).toBe(2)
})

it('keeps one reading over five decisions and repeats only the named cards', async () => {
  const { keys, waiting, reads, most, releaseAll, keeper, shown, finished } = await board(9)
  await shown()
  waiting.shift()!()
  await tick()
  expect((await shown()).cards).toEqual([keys[0]])
  // The first card is finished, the second is being read, the others have not started or are not on a topic.
  for (const named of [[keys[0]!], [keys[1]!], ['DEMO-999'], ['DEMO-998'], []]) {
    keeper.invalidate('live', named)
    await shown(true)
  }
  releaseAll()
  const end = await finished()
  expect(sorted(end.cards)).toEqual(keys)
  expect(sorted(reads)).toEqual(sorted([...keys, keys[0]!, keys[1]!]))
  expect(most.value).toBe(3)
})

it('does not read an accepted card again', async () => {
  const { keys, targets, reads, releaseAll, keeper, shown, finished } = await board(4)
  await shown()
  keeper.invalidate('live', [keys[0]!])
  targets.shift()
  releaseAll()
  await tick()
  expect((await finished()).cards).toEqual(keys.slice(1))
  expect(reads).toEqual(keys)
})

it.each(['throws', 'read_failed', 'unreadable hold', 'part of the comments'])('names a card that could not be read (%s), tries again after 30 seconds and shows it', async fault => {
  const { source, keys, reads, shown, finished } = await board(2, { hold: false })
  const bad = { on: true }
  const read = source.readPacket.bind(source)
  source.readPacket = async target => {
    const packet = await read(target)
    if (!bad.on || target.key !== keys[0]) return packet
    if (fault === 'throws') throw new Error('Sample fault')
    if (fault === 'part of the comments') return { ...packet, coverage_notes: { comments_complete: false } }
    return fault === 'read_failed' ? { ...packet, read_failed: true } : packet
  }
  source.readHold = async target => bad.on && fault === 'unreadable hold' && target.key === keys[0] ? { kind: 'unreadable', text: 'Sample' } : null
  await shown()
  const failed = await finished()
  expect(failed.unread).toEqual([keys[0]])
  expect(failed.cards).toEqual([keys[1]])
  bad.on = false
  await shown(true)
  await tick()
  expect((await shown()).unread).toEqual([keys[0]])
  expect(reads).toEqual(keys)
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(Date.now() + 30_000)
  // Still named while it is tried again, and not counted as reading.
  expect(await shown()).toMatchObject({ unread: [keys[0]], reading: undefined })
  await tick(20)
  const end = await finished()
  expect(end.unread).toBeUndefined()
  expect(end.cards).toEqual(keys)
  expect(reads).toEqual([...keys, keys[0]])
})

it('answers wait=1 with a fresh list while the reading goes on', async () => {
  const { targets, reads, releaseAll, shown, finished } = await board(5)
  const first = await shown()
  targets.push({ id: 'DEMO-400', key: 'DEMO-400', title: 'New sample', lastEdited: 'first' })
  expect((await shown()).answer.snapshot_id).toBe(first.answer.snapshot_id)
  const fresh = await shown(true)
  expect(fresh.answer.snapshot_id).not.toBe(first.answer.snapshot_id)
  expect(fresh.answer.cards.map(card => card.card_key)).toContain('DEMO-400')
  expect(fresh.reading).toEqual({ done: 0, total: 5 })
  expect(reads).toHaveLength(3)
  releaseAll()
  expect((await finished()).cards).toHaveLength(5)
  expect(reads).toHaveLength(5)
})

it('reads the topics after a restart, also when the restored list has none', async () => {
  const { keys, releaseAll, holdAgain, newKeeper, shown } = await board(2)
  await shown()
  // The first server ends here. Its reads finish, but no answer has shown them.
  releaseAll()
  await tick()
  holdAgain()
  const restarted = newKeeper()
  const old = await shown(false, restarted)
  expect(old).toMatchObject({ cards: [], reading: undefined, answer: { refreshing: true } })
  expect((await shown(true, restarted)).reading).toEqual({ done: 0, total: 2 })
  releaseAll()
  await tick(20)
  const end = await shown(false, restarted)
  expect(end.cards).toEqual(keys)
  // The list with the topics is the one that a further restart restores.
  expect((await shown(false, newKeeper())).cards).toEqual(keys)
})

it('follows a changed topic file and reads only the new card', async () => {
  const { keys, topics, reads, shown, finished } = await board(3, { hold: false })
  await topics(keys.slice(0, 2))
  await shown()
  expect((await finished()).cards).toEqual(keys.slice(0, 2))
  await topics(keys.slice(1), 'A later sample line.')
  await shown()
  const end = await finished()
  expect(end.cards).toEqual(keys.slice(1))
  expect(end.answer.topics![0]!.cards[0]!.line).toBe('A later sample line.')
  expect(reads).toEqual(keys)
})

it('keeps showing an edited card until its new copy is there', async () => {
  const { keys, targets, reads, waiting, releaseAll, shown, finished } = await board(2)
  await shown()
  for (const go of waiting.splice(0)) go()
  await tick()
  await finished()
  await tick()
  targets[0]!.lastEdited = 'second'
  const during = await shown(true)
  expect(during).toMatchObject({ cards: keys, reading: { done: 1, total: 2 } })
  await shown()
  await shown(true)
  releaseAll()
  expect((await finished()).cards).toEqual(keys)
  expect(reads).toEqual([...keys, keys[0]])
})

it('reads a card without an edit time again after five minutes, but not during a reading', async () => {
  const { keys, reads, waiting, releaseAll, shown, finished } = await board(4, { edited: null })
  await shown()
  waiting.shift()!()
  await tick()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(Date.now() + 6 * 60_000)
  await shown()
  await shown(true)
  releaseAll()
  await tick()
  expect(reads).toEqual(keys)
  expect((await finished()).cards).toEqual(keys)
  await tick()
  await finished()
  expect(reads).toEqual([...keys, keys[0]])
})

it('keeps the topics when the board could not be listed completely', async () => {
  const { keys, listing, reads, source, keeper, shown, finished } = await board(3, { hold: false })
  await shown()
  await finished()
  await tick()
  listing.answer = () => { throw new Error('Sample fault') }
  expect(await shown(true)).toMatchObject({ cards: keys, reading: undefined, answer: { coverage: { complete: false, reason: 'Queue search failed' } } })
  expect(reads).toEqual(keys)
  source.readHold = async () => ({ kind: 'other', text: 'Card left review' })
  keeper.invalidate('live', [keys[0]!])
  await shown(true)
  const { cards, answer } = await finished()
  expect(cards).toEqual(keys.slice(1))
  expect(answer.cards.find(card => card.card_key === keys[0])).toMatchObject({ eligible: false, destination: null, topic: null })
})

it('leaves out a test card that is not allowed without naming it', async () => {
  const { keys, targets, reads, shown, finished } = await board(2, { hold: false })
  targets[0]!.title = 'TEST CARD sample'
  await shown()
  const end = await finished()
  expect(end.cards).toEqual([keys[1]])
  expect(end.unread).toBeUndefined()
  expect(reads).toEqual([keys[1]])
})

const newMark = { id: '9', at: '2026-12-24T00:00:00Z', hash: 'later' }

it('shows a card by itself that was first read with its old comments', async () => {
  const { packets, keys, reads, topicsFile, shown, finished } = await board(2, { hold: false })
  await topicsFile(entries => { entries[keys[0]!]!.comment_marks = [newMark] })
  await shown()
  expect((await finished()).cards).toEqual([keys[1]])
  Object.assign(packets[0]!, { comment_marks: [newMark] })
  await shown(true)
  expect(reads).toEqual(keys)
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(Date.now() + 30_000)
  // Nothing on the page says that the card is read again.
  const during = await shown()
  expect(during).toMatchObject({ reading: undefined, unread: undefined, cards: [keys[1]] })
  await tick(20)
  expect(await shown()).toMatchObject({ reading: undefined, cards: keys })
  expect(reads).toEqual([...keys, keys[0]])
})

it('looks ten times every 30 seconds, then every five minutes, and never delays another card', async () => {
  vi.useFakeTimers()
  onTestFinished(() => { vi.useRealTimers() })
  const packet = (key: string) => Object.assign(structuredClone(fixture.cards[1]!.packet), { card_key: key, card_title: key, comment_marks: [] as typeof newMark[] })
  const names = ['DEMO-301', 'DEMO-302', 'DEMO-303', 'DEMO-304']
  const source = new MemoryCardSource('live', names.map(packet))
  const reads: string[] = []
  let release: (() => void) | undefined
  let hold = false
  const read = source.readPacket.bind(source)
  source.readPacket = async target => {
    reads.push(target.key)
    if (hold) await new Promise<void>(resolve => { release = resolve })
    return read(target)
  }
  const entry = (key: string) => ({ topic: 'Checkout', line: 'Ready.', destination: 'Done' as const, text_version: key, comment_marks: [] as typeof newMark[] })
  const topics = { ...Object.fromEntries(names.map(key => [key, entry(key)])), 'DEMO-301': { ...entry('DEMO-301'), comment_marks: [newMark] } }
  const target = (key: string) => ({ id: key, key, title: key, lastEdited: 'first' })
  const reader = new TopicReader()
  reader.ensure(source, [target('DEMO-301')], topics)
  // Nobody asks for a queue in this time.
  await vi.advanceTimersByTimeAsync(10 * 60_000)
  expect(reads).toHaveLength(11)
  hold = true
  reader.ensure(source)
  await vi.advanceTimersByTimeAsync(0)
  expect(reads).toHaveLength(12)
  expect(reader.progress()).toBeUndefined()
  const quiet = release!
  hold = false
  reader.ensure(source, names.map(target))
  expect(reader.progress()).toEqual({ done: 1, total: 4 })
  await vi.advanceTimersByTimeAsync(0)
  expect(reads.slice(12)).toEqual(names.slice(1))
  expect(reader.progress()).toBeUndefined()
  quiet()
  await vi.advanceTimersByTimeAsync(4 * 60_000)
  reader.ensure(source)
  expect(reads).toHaveLength(15)
})

it('tries a failed card again by itself, ten times every 30 seconds and then every five minutes', async () => {
  vi.useFakeTimers()
  onTestFinished(() => { vi.useRealTimers() })
  const packet = Object.assign(structuredClone(fixture.cards[1]!.packet), { card_key: 'DEMO-301', card_title: 'DEMO-301', comment_marks: [] })
  const source = new MemoryCardSource('live', [packet])
  const bad = { on: true }
  let reads = 0
  const read = source.readPacket.bind(source)
  source.readPacket = async target => {
    reads += 1
    if (bad.on) throw new Error('Sample fault')
    return read(target)
  }
  const reader = new TopicReader()
  const target = { id: 'DEMO-301', key: 'DEMO-301', title: 'DEMO-301', lastEdited: 'first' }
  // Asked once. No other request comes.
  reader.ensure(source, [target], { 'DEMO-301': { topic: 'Checkout', line: 'Ready.', destination: 'Done', text_version: 'DEMO-301', comment_marks: [] } })
  await vi.advanceTimersByTimeAsync(29_000)
  expect(reads).toBe(1)
  await vi.advanceTimersByTimeAsync(1_000)
  expect(reads).toBe(2)
  await vi.advanceTimersByTimeAsync(270_000)
  expect(reads).toBe(11)
  await vi.advanceTimersByTimeAsync(299_000)
  expect(reads).toBe(11)
  expect([reader.progress(), reader.topicsReading(0).size, reader.unread().length]).toEqual([undefined, 0, 1])
  bad.on = false
  await vi.advanceTimersByTimeAsync(1_000)
  expect(reads).toBe(12)
  expect(reader.unread()).toEqual([])
  expect(reader.copy(target)).toBeDefined()
  await vi.advanceTimersByTimeAsync(20 * 60_000)
  expect(reads).toBe(12)
})

it('says per topic how many cards are still to be read, without the failed one', async () => {
  const { source, keys, waiting, releaseAll, shown, finished } = await board(5)
  const read = source.readPacket
  source.readPacket = async target => {
    const packet = await read(target)
    if (target.key === keys[4]) throw new Error('Sample fault')
    return packet
  }
  const topic = async () => (await shown()).answer.topics![0]!
  expect(await topic()).toMatchObject({ name: 'Checkout', cards: [], reading: { left: 5, total: 5 } })
  waiting.shift()!()
  waiting.shift()!()
  await tick()
  const partly = await topic()
  expect(partly.cards).toHaveLength(2)
  expect(partly.reading).toEqual({ left: 3, total: 5 })
  releaseAll()
  const end = await finished()
  expect(end.unread).toEqual([keys[4]])
  expect(end.answer.topics![0]!.cards).toHaveLength(4)
  expect(end.answer.topics![0]!.reading).toBeUndefined()
})

it('keeps the number of a half-read topic in the list that is restored after a restart', async () => {
  const { waiting, shown, newKeeper } = await board(3)
  await shown()
  waiting.shift()!()
  await tick()
  await shown()
  const restored = await shown(false, newKeeper())
  expect(restored.answer.topics![0]!.reading).toEqual({ left: 2, total: 3 })
})

it('removes an old stored list a day after a newer one took its place, but not one of an unfinished acceptance', async () => {
  const { keeper, source, store } = await board(1, { hold: false })
  const take = async () => (await keeper.queue(source, { wait: true })).answer.snapshot_id
  const [old, started, finished, last] = [await take(), await take(), await take(), await take()]
  store.saveSelection('selection-1', { snapshot_id: started })
  store.saveSelection('selection-2', { snapshot_id: finished })
  store.claim('selection-2', 'operation-2')
  store.saveOperation('operation-2', { answer: { items: [] } } as unknown as Parameters<typeof store.saveOperation>[1])
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 25 * 60 * 60 * 1000 })
  // The last one was the current list until now, so a page may still show it.
  const now = await take()
  expect([old, started, finished, last, now].map(id => Boolean(store.snapshot(id)))).toEqual([false, true, false, true, true])
})

it('still says that the list is incomplete after one more finished card arrives', async () => {
  const { keys, listing, waiting, releaseAll, shown, finished } = await board(3)
  await shown()
  waiting.splice(0, 2).forEach(go => go())
  await tick()
  listing.answer = () => { throw new Error('Sample fault') }
  const gap = { coverage: { complete: false, reason: 'Queue search failed' } }
  expect(await shown(true)).toMatchObject({ cards: keys.slice(0, 2), answer: gap })
  releaseAll()
  const end = await finished()
  expect(end).toMatchObject({ cards: keys, answer: gap })
  expect(end.answer.cards).toHaveLength(3)
})
