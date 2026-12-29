import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TINSNIPS_API_FIXTURE_V1 } from '../../src/shared/tinsnipsApi.fixture'
import { SelectionChanged, UnknownOutcome, type ApproveIntent, type ApproveItem, type ApproveProgress, type SkipInput, type TinSnipsClient } from '../../src/tinsnips/review/client'
import { mapCardAnswer } from '../../src/tinsnips/review/mapAnswer'
import { TinSnipsApp } from '../../src/tinsnips/review/TinSnipsApp'
import { readCachedQueue, writeCachedQueue } from '../../src/tinsnips/review/queueCache'
import type { CardAnswer, CardDetail, CardReceipt, QueueAnswer, QueueCard, TopicCard, TopicGroup } from '../../src/tinsnips/review/types'
import { SAMPLE_QUEUE } from './sampleClient'

function detailFor(id: string): CardDetail {
  const answer = TINSNIPS_API_FIXTURE_V1.cards.find(card => card.packet.card_key === id) ?? TINSNIPS_API_FIXTURE_V1.cards[0]!
  return { ...mapCardAnswer(answer).card, id }
}

function receipt(id: string, result: CardReceipt['result'], reason: string | null = null): CardReceipt {
  return { id, title: id, destination: 'Done', result, reason, receipt: null }
}

afterEach(() => {
  localStorage.clear()
  sessionStorage.clear()
  vi.useRealTimers()
})

function makeTopicCard(id: string, title: string, line: string, purpose: 'topic' | 'batch' = 'topic'): TopicCard {
  return {
    id,
    title,
    line,
    destination: 'Done',
    cardUrl: `https://example.test/browse/${id}`,
    liveActionAllowed: true,
    reviewCycleId: `rc-${id}`,
    packetVersion: `pkt-${id}-1`,
    textVersion: line,
    resultVersion: `res-${id}-1`,
    commentMarks: [],
    verdictAt: '2026-12-26T12:00:00Z',
    ownerQuestion: null,
    purpose,
  }
}

function makeQueue(topics: TopicGroup[], cards: QueueCard[] = SAMPLE_QUEUE.cards.slice(0, 2)): QueueAnswer {
  const cloned = structuredClone(cards)
  return {
    ...structuredClone(SAMPLE_QUEUE),
    sample: false,
    liveActionsEnabled: true,
    liveActionsNotice: null,
    snapshotId: 'snap-pass2-1',
    refreshing: false,
    topics,
    cards: cloned,
    counts: {
      needs: cloned.filter(c => !c.topic && c.group === 'needs_input').length,
      recommended: cloned.filter(c => !c.topic && c.group === 'recommended').length,
      gathering: cloned.filter(c => !c.topic && c.group === 'gathering').length,
    },
  }
}

class FaultClient implements TinSnipsClient {
  readonly sample = false
  queue: QueueAnswer
  details: Record<string, CardDetail>
  approveCalls: Array<{ ids: string[]; intent: ApproveIntent; purpose: string; resolve: (r: CardReceipt[]) => void; reject: (e: unknown) => void }> = []
  followCalls: Array<{ opId: string; resolve: (r: CardReceipt[] | null) => void; reject: (e: unknown) => void }> = []
  skipCalls: SkipInput[] = []
  loadQueueImpl: () => Promise<QueueAnswer>
  skipImpl: (input: SkipInput) => Promise<CardReceipt> = async input => receipt(input.cardId, 'skipped')

  constructor(queue: QueueAnswer, details: Record<string, CardDetail> = {}) {
    this.queue = queue
    this.details = details
    this.loadQueueImpl = async () => this.queue
  }

  loadQueue() { return this.loadQueueImpl() }
  async loadCard(cardId: string): Promise<CardAnswer> {
    return {
      snapshotId: this.queue.snapshotId,
      sample: false,
      liveActionsEnabled: true,
      card: this.details[cardId] ?? detailFor(cardId),
    }
  }
  skip(input: SkipInput) {
    this.skipCalls.push(input)
    return this.skipImpl(input)
  }
  async restoreSkip() {}
  approve(items: ApproveItem[], _snap: string, intent: ApproveIntent, purpose: 'single' | 'batch' | 'topic', _p?: (p: ApproveProgress) => void) {
    return new Promise<CardReceipt[]>((resolve, reject) => {
      this.approveCalls.push({ ids: items.map(i => i.id), intent, purpose, resolve, reject })
    })
  }
  followOperation(opId: string) {
    return new Promise<CardReceipt[] | null>((resolve, reject) => {
      this.followCalls.push({ opId, resolve, reject })
    })
  }
}

describe('Pass 2 startup, refresh stability, and AC-06 fault handling', () => {
  it('restores unticked cards in stable order and releases pointer focus after collapsing', async () => {
    const a = makeTopicCard('DEMO-401', 'One', 'First line.')
    const b = makeTopicCard('DEMO-402', 'Two', 'Second line.')
    const client = new FaultClient(makeQueue([{ name: 'Fleet', cards: [b, a] }]))
    const first = render(<TinSnipsApp client={client} />)
    const labels = () => screen.getAllByRole('checkbox').map(box => box.getAttribute('aria-label'))
    fireEvent.click(await screen.findByRole('checkbox', { name: b.line }))
    expect(labels()).toEqual([a.line, b.line])
    first.unmount()
    client.queue = makeQueue([{ name: 'Fleet', cards: [a, b] }])
    render(<TinSnipsApp client={client} />)
    expect(await screen.findByRole('checkbox', { name: b.line })).not.toBeChecked()
    expect(labels()).toEqual([a.line, b.line])
    const topic = screen.getByRole('button', { name: /Fleet/ })
    topic.focus()
    fireEvent.click(topic, { detail: 1 })
    expect(topic).toHaveAttribute('aria-expanded', 'false')
    expect(topic).not.toHaveFocus()
    topic.focus()
    fireEvent.click(topic, { detail: 0 })
    expect(topic).toHaveFocus()
    fireEvent.click(screen.getByRole('button', { name: 'Accept 1 card' }))
    expect(client.approveCalls[0]!.ids).toEqual([a.id])
  })

  it('polls quickly through gathering placeholders and slows down at the first usable card', async () => {
    vi.useFakeTimers()
    const card = { ...SAMPLE_QUEUE.cards[0]!, group: 'needs_input' as const, topic: null }
    const placeholder = { ...card, group: 'gathering' as const, packetVersion: null, snipState: undefined }
    const partial = { ...makeQueue([], [placeholder]), refreshing: true, topicsReading: { done: 0, total: 2 } }
    const client = new FaultClient(partial)
    const reads = vi.spyOn(client, 'loadQueue')
    render(<TinSnipsApp client={client} />)
    await act(async () => { await Promise.resolve() })
    expect(screen.getByText('Reading the review queue')).toBeVisible()
    expect(screen.queryByText('Nothing to accept right now')).toBeNull()
    client.queue = { ...partial, cards: [card], topicsReading: { done: 1, total: 2 } }
    await act(async () => { await vi.advanceTimersByTimeAsync(400) })
    expect(screen.getByRole('button', { name: 'Individual 1' })).toHaveClass('on')
    await act(async () => { await vi.advanceTimersByTimeAsync(1500) })
    expect(reads).toHaveBeenCalledTimes(2)
    await act(async () => { await vi.advanceTimersByTimeAsync(500) })
    expect(reads).toHaveBeenCalledTimes(3)
  })

  it('keeps Bulk selected when accepting the last server-confirmed topic during refresh', async () => {
    const topic = makeTopicCard('DEMO-401', 'One', 'First line.')
    const queue = makeQueue([{ name: 'Fleet', cards: [topic] }])
    writeCachedQueue(queue)
    const client = new FaultClient(queue)
    client.loadQueueImpl = async () => ({ ...queue, refreshing: true })
    render(<TinSnipsApp client={client} />)
    expect(screen.getByRole('button', { name: /^Individual [1-9]/ })).toBeVisible()
    const accept = screen.getByRole('button', { name: 'Accept 1 card' })
    expect(accept).toBeDisabled()
    await waitFor(() => expect(accept).toBeEnabled())
    fireEvent.click(accept)
    expect(screen.getByRole('button', { name: 'Bulk 0' })).toHaveClass('on')
  })

  it('shows reading while results are pending and picks up new results within seconds', async () => {
    vi.useFakeTimers()
    const client = new FaultClient({ ...makeQueue([], []), refreshing: true, topicsReading: { done: 0, total: 1 } })
    render(<TinSnipsApp client={client} />)
    await act(async () => { await Promise.resolve() })
    expect(screen.getByText('Reading the review queue')).toBeVisible()
    expect(screen.queryByText('Nothing to accept right now')).toBeNull()
    const a = makeTopicCard('DEMO-401', 'One', 'First line.')
    const b = makeTopicCard('DEMO-402', 'Two', 'Second line.')
    client.queue = makeQueue([{ name: 'Fleet', cards: [a] }], [])
    await act(async () => { await vi.advanceTimersByTimeAsync(500) })
    expect(screen.getByText(a.line)).toBeVisible()
    client.queue = makeQueue([{ name: 'Fleet', cards: [a, b] }], [])
    await act(async () => { await vi.advanceTimersByTimeAsync(3000) })
    expect(screen.getByText(b.line)).toBeVisible()
  })

  it('automatically replays a lost reply with the original IDs after a missing lookup', async () => {
    const a = makeTopicCard('DEMO-401', 'One', 'First line.')
    const client = new FaultClient(makeQueue([{ name: 'Fleet', cards: [a] }]))
    const first = render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Accept 1 card' }))
    const sent = client.approveCalls[0]!
    await act(async () => sent.reject(new UnknownOutcome('Lost reply')))
    first.unmount()
    render(<TinSnipsApp client={client} />)
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
    await act(async () => client.followCalls[0]!.resolve(null))
    expect(client.approveCalls[1]).toMatchObject({ ids: [a.id], intent: sent.intent })
  })

  it('renders a cached queue on device immediately while refreshing in the background, and drops mismatched versions', async () => {
    const t1 = makeTopicCard('DEMO-401', 'First', 'Sample topic line one.')
    const initial = makeQueue([{ name: 'Fleet portal', cards: [t1] }])
    initial.cards[0]!.ownerNote = { askedFor: 'Private request', got: 'Private result', more: '', question: '', notPerfect: null }
    localStorage.setItem('tinsnips.queueCache.v1', JSON.stringify({ version: 1, queue: initial }))
    expect(readCachedQueue(false)?.cards[0]?.ownerNote).toBeUndefined()

    let releaseRefresh!: (q: QueueAnswer) => void
    const client = new FaultClient(initial)
    client.loadQueueImpl = () => new Promise(resolve => { releaseRefresh = resolve })

    const first = render(<TinSnipsApp client={client} />)
    // Show the cached list immediately, but only decide after a server answer.
    const accept = screen.getByRole('button', { name: 'Accept 1 card' })
    expect(accept).toBeDisabled()
    await act(async () => { releaseRefresh(initial) })
    expect(accept).toBeEnabled()
    expect(localStorage.getItem('tinsnips.queueCache.v1')).not.toContain('Private result')
    first.unmount()

    // Mismatched cache version or shape is dropped cleanly.
    localStorage.setItem('tinsnips.queueCache.v1', JSON.stringify({ version: 99, bad: true }))
    expect(readCachedQueue(false)).toBeNull()
    expect(localStorage.getItem('tinsnips.queueCache.v1')).toBeNull()
  })

  it('never adds arriving cards to an open topic or re-ticks unticked cards during background refresh', async () => {
    const c1 = makeTopicCard('DEMO-401', 'Card one', 'First line stays in view.')
    const c2 = makeTopicCard('DEMO-402', 'Card two', 'Second line stays unticked.')
    const c3 = makeTopicCard('DEMO-403', 'Card three', 'Late arrival joins only after closing.')
    const q1 = { ...makeQueue([{ name: 'Fleet portal', cards: [c1, c2] }]), refreshing: true }
    const q2 = makeQueue([
      { name: 'Guardian firmware', cards: [makeTopicCard('DEMO-404', 'Card four', 'Earlier alphabetically.')] },
      { name: 'Fleet portal', cards: [c1, c2, c3] },
    ])

    let finishRefresh!: (q: QueueAnswer) => void
    const client = new FaultClient(q1)
    let reads = 0
    client.loadQueueImpl = () => {
      reads += 1
      if (reads === 1) return Promise.resolve(q1)
      return new Promise(resolve => { finishRefresh = resolve })
    }

    render(<TinSnipsApp client={client} />)
    const box2 = await screen.findByRole('checkbox', { name: 'Second line stays unticked.' })
    fireEvent.click(box2)
    expect(box2).toHaveAttribute('aria-checked', 'false')

    expect(reads).toBe(1)
    fireEvent(document, new Event('visibilitychange'))
    await act(async () => { finishRefresh(q2) })
    // Late card stays out of open topic; unticked box stays unticked; existing topic order does not jump.
    expect(screen.queryByText('Late arrival joins only after closing.')).toBeNull()
    expect(screen.getByRole('checkbox', { name: 'Second line stays unticked.' })).toHaveAttribute('aria-checked', 'false')
    expect(screen.getByRole('button', { name: 'Accept 1 card' })).toBeEnabled()

    // Collapse and reopen Fleet portal to reveal the late arrival.
    fireEvent.click(screen.getByRole('button', { name: /Fleet portal/ }))
    fireEvent.click(screen.getByRole('button', { name: /Fleet portal/ }))
    expect(screen.getByText('Late arrival joins only after closing.')).toBeInTheDocument()
  })

  it('guards against double-tap on Accept N cards and disables Accept when everything is unticked', async () => {
    vi.useFakeTimers()
    const c1 = makeTopicCard('DEMO-401', 'Card one', 'First topic item.')
    const c2 = makeTopicCard('DEMO-402', 'Card two', 'Second topic item.')
    const c3 = makeTopicCard('DEMO-403', 'Card three', 'Next topic item.')
    const queue = makeQueue([
      { name: 'Fleet portal', cards: [c1, c2] },
      { name: 'Installer app', cards: [c3] },
    ])
    const client = new FaultClient(queue)
    render(<TinSnipsApp client={client} />)
    await act(async () => { await vi.advanceTimersByTimeAsync(10) })

    fireEvent.click(screen.getByRole('checkbox', { name: 'First topic item.' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Second topic item.' }))
    const disabledBtn = screen.getByRole('button', { name: 'Accept 0 cards' })
    expect(disabledBtn).toBeDisabled()

    fireEvent.click(screen.getByRole('checkbox', { name: 'First topic item.' }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Second topic item.' }))
    const acceptBtn = screen.getByRole('button', { name: 'Accept 2 cards' })
    fireEvent.click(acceptBtn, { clientX: 280, clientY: 420, detail: 1 })
    // Immediate double-tap at the same spot does not fire a second batch.
    fireEvent.click(screen.getByRole('button', { name: 'Accept 1 card' }), { clientX: 280, clientY: 420, detail: 1 })
    expect(client.approveCalls).toHaveLength(1)
  })

  it('handles changed card, partial failure, lost reply, and reload with followOperation before resending', async () => {
    const c1 = makeTopicCard('DEMO-401', 'Card one', 'First line.')
    const c2 = makeTopicCard('DEMO-402', 'Card two', 'Second line.')
    const c3 = makeTopicCard('DEMO-403', 'Card three', 'Third line.')
    const queue = makeQueue([
      { name: 'Fleet portal', cards: [c1, c2] },
      { name: 'Installer app', cards: [c3] },
    ])
    const client = new FaultClient(queue, { 'DEMO-401': detailFor('DEMO-401') })
    const first = render(<TinSnipsApp client={client} />)
    await screen.findByText('First line.')
    fireEvent.click(screen.getByRole('button', { name: 'Accept 2 cards' }))
    expect(client.approveCalls).toHaveLength(1)
    const firstOpId = client.approveCalls[0]!.intent.approveOperationId

    // Lost reply before unmount / reload.
    await act(async () => {
      client.approveCalls[0]!.reject(new UnknownOutcome('Lost reply'))
    })
    first.unmount()

    // Reload: followOperation runs FIRST with the exact saved operation ID before any resend.
    const reloadedClient = new FaultClient(queue)
    render(<TinSnipsApp client={reloadedClient} />)
    await waitFor(() => expect(reloadedClient.followCalls).toHaveLength(1))
    expect(reloadedClient.followCalls[0]!.opId).toBe(firstOpId)
    expect(reloadedClient.approveCalls).toHaveLength(0)

    // Partial settlement: c1 accepted on server, c2 failed.
    await act(async () => {
      reloadedClient.followCalls[0]!.resolve([
        receipt('DEMO-401', 'accepted'),
        receipt('DEMO-402', 'failed', 'DEMO-402 failed'),
      ])
    })
    expect(screen.getByText('DEMO-402 failed')).toBeInTheDocument()
    expect(screen.getByText('1 of 5 accepted · 0 saving')).toBeInTheDocument()

    // Retry reads receipts via followOperation first, then sends ONLY unresolved c2.
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(reloadedClient.followCalls).toHaveLength(2))
    await act(async () => {
      reloadedClient.followCalls[1]!.resolve(null)
    })
    await waitFor(() => expect(reloadedClient.approveCalls).toHaveLength(1))
    expect(reloadedClient.approveCalls[0]!.ids).toEqual(['DEMO-402'])

    // Changed card on c3 names c3 without a retry button, and returns card to list.
    fireEvent.click(screen.getByRole('button', { name: 'Accept 1 card' }))
    await act(async () => {
      reloadedClient.approveCalls[1]!.reject(new SelectionChanged('DEMO-403: Changed'))
    })
    expect(await screen.findByText('DEMO-403: Changed')).toBeInTheDocument()
  })

  it.each(['Skip', 'Send Back'])('replays %s unchanged across failure and reload while advancing at once', async action => {
    const queue = makeQueue([], SAMPLE_QUEUE.cards.filter(c => c.group === 'needs_input'))
    const details = {
      'DEMO-201': detailFor('DEMO-201'),
      'DEMO-207': detailFor('DEMO-207'),
    }
    const client = new FaultClient(queue, details)
    let rejectSkip!: (err: Error) => void
    client.skipImpl = () => new Promise((_, reject) => { rejectSkip = reject })

    const first = render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(await screen.findByRole('button', { name: /Confirm sample cart footer spacing/ }))
    fireEvent.click(await screen.findByRole('button', { name: action }))
    if (action === 'Send Back') {
      const sheet = screen.getByRole('dialog', { name: 'What should the team change?' })
      fireEvent.change(within(sheet).getByLabelText('Review note'), { target: { value: 'Fix summary row alignment.' } })
      fireEvent.click(within(sheet).getByRole('button', { name: 'Send Back' }))
    }

    // Next card opens immediately while Skip/Send Back saves in background.
    expect(screen.getByRole('dialog', { name: 'Wait for a blocked sample lab capture' })).toBeInTheDocument()
    const sendBackOp = client.skipCalls[0]!.operationId
    await act(async () => { rejectSkip(new Error('Network down')) })
    expect(screen.getByText('Network down')).toBeInTheDocument()
    first.unmount()

    // Reload: Retry checks followOperation with the saved Send Back operation id and preserves typed note.
    const secondClient = new FaultClient(queue, details)
    render(<TinSnipsApp client={secondClient} />)
    const notice = await screen.findByText('DEMO-201')
    fireEvent.click(within(notice.closest('.pending-fail') as HTMLElement).getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(secondClient.followCalls).toHaveLength(1))
    expect(secondClient.followCalls[0]!.opId).toBe(sendBackOp)
    await act(async () => { secondClient.followCalls[0]!.resolve(null) })
    await waitFor(() => expect(secondClient.skipCalls).toHaveLength(1))
    expect(secondClient.skipCalls[0]).toEqual(client.skipCalls[0])
  })

  it('Findings 1-3: hides 0-card topics and Reading line, shows cards arriving one by one, and freezes on complete or first touch', async () => {
    vi.useFakeTimers()
    const c1 = makeTopicCard('DEMO-401', 'Door one', 'First door line')
    const c2 = makeTopicCard('DEMO-402', 'Door two', 'Second door line')
    const c3 = makeTopicCard('DEMO-403', 'Door three', 'Third door line')
    const c4 = makeTopicCard('DEMO-404', 'Door four', 'Fourth door line')
    const c5 = makeTopicCard('DEMO-405', 'Door five', 'Fifth door line')

    let step = 0
    const buildAnswer = (): QueueAnswer => {
      if (step === 0) {
        return {
          ...makeQueue([{ name: 'Garage doors', cards: [], reading: { left: 4, total: 4 } }], []),
          topicsReading: { done: 0, total: 4 },
          refreshing: true,
        }
      }
      if (step === 1) {
        return {
          ...makeQueue([{ name: 'Garage doors', cards: [c1], reading: { left: 3, total: 4 } }], []),
          topicsReading: { done: 1, total: 4 },
          refreshing: true,
        }
      }
      if (step === 2) {
        return {
          ...makeQueue([{ name: 'Garage doors', cards: [c1, c2], reading: { left: 2, total: 4 } }], []),
          topicsReading: { done: 2, total: 4 },
          refreshing: true,
        }
      }
      if (step === 3) {
        return {
          ...makeQueue([{ name: 'Garage doors', cards: [c1, c2, c3], reading: { left: 1, total: 4 } }], []),
          topicsReading: { done: 3, total: 4 },
          refreshing: true,
        }
      }
      return makeQueue([{ name: 'Garage doors', cards: [c1, c2, c3, c4] }], [])
    }

    const client = new FaultClient(buildAnswer(), {})
    client.loadQueue = async () => buildAnswer()
    const first = render(<TinSnipsApp client={client} />)
    await act(async () => { await Promise.resolve() })

    // Step 0: topic with 0 cards and Reading line must not be shown
    expect(screen.queryByText('0 cards')).toBeNull()
    expect(screen.queryByText(/Reading finished cards/)).toBeNull()
    expect(screen.queryByText('Garage doors')).toBeNull()

    // Cards arrive 1 -> 2 -> 3 progressively while topic is open & reading
    step = 1
    await act(async () => { await vi.advanceTimersByTimeAsync(500) })
    expect(screen.getByText('First door line')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Accept 1 card' })).toBeInTheDocument()

    step = 2
    await act(async () => { await vi.advanceTimersByTimeAsync(2000) })
    expect(screen.getByText('Second door line')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Accept 2 cards' })).toBeInTheDocument()

    // Touch inside topic (untick DEMO-402): freezes selection at [c1, c2]
    fireEvent.click(screen.getByRole('checkbox', { name: 'Second door line' }))
    expect(screen.getByRole('button', { name: 'Accept 1 card' })).toBeInTheDocument()

    // Later arrival (c3, c4) must NOT join the touched open topic selection
    step = 3
    await act(async () => { await vi.advanceTimersByTimeAsync(2000) })
    expect(screen.queryByText('Third door line')).toBeNull()
    expect(screen.getByRole('button', { name: 'Accept 1 card' })).toBeInTheDocument()
    first.unmount()

    // Untouched open topic freezes automatically only once reading finishes (step = 4)
    localStorage.clear()
    sessionStorage.clear()
    step = 4
    const completeQueue = buildAnswer()
    let refreshedAfterComplete = false
    const client2 = new FaultClient(completeQueue, {})
    client2.loadQueue = async () => refreshedAfterComplete
      ? makeQueue([{ name: 'Garage doors', cards: [c1, c2, c3, c4, c5] }], [])
      : completeQueue
    render(<TinSnipsApp client={client2} />)
    await act(async () => { await Promise.resolve() })
    expect(screen.getByRole('button', { name: 'Accept 4 cards' })).toBeInTheDocument()

    refreshedAfterComplete = true
    fireEvent.click(screen.getByRole('button', { name: /Individual/ }))
    fireEvent.click(screen.getByRole('button', { name: /Bulk/ }))
    // Because the queue became complete when first loaded & opened, fifth arrival waits until reopen
    expect(screen.queryByText('Fifth door line')).toBeNull()
  })

  it('Findings 4, 6 & 7: keeps reloaded in-flight topic accept in saving on 404, settles & counts once without Jira receipt toast, and reports replay failure', async () => {
    vi.useFakeTimers()
    const c1 = makeTopicCard('DEMO-757', 'First card', 'First line')
    const c2 = makeTopicCard('DEMO-758', 'Second card', 'Second line')
    const rest = [
      makeTopicCard('DEMO-759', 'Third card', 'Third line'),
      makeTopicCard('DEMO-760', 'Fourth card', 'Fourth line'),
    ]
    const indiv = SAMPLE_QUEUE.cards.filter(c => c.group === 'needs_input').slice(0, 2)
    const queue = makeQueue([
      { name: 'Batch A', cards: [c1, c2] },
      { name: 'Batch B', cards: rest },
    ], indiv)

    const client1 = new FaultClient(queue, {})
    const first = render(<TinSnipsApp client={client1} />)
    await act(async () => { await Promise.resolve() })
    expect(screen.getByText('0 of 6 accepted · 0 saving')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Accept 2 cards' }))
    expect(screen.getByText('0 of 6 accepted · 2 saving')).toBeInTheDocument()
    const savedOpId = client1.approveCalls[0]!.intent.approveOperationId

    // Simulate reload 2 s later while save is still in flight on the server
    await act(async () => { await vi.advanceTimersByTimeAsync(2000) })
    first.unmount()

    let serverAccepted = false
    const client2 = new FaultClient(queue, {})
    client2.loadQueue = async () => serverAccepted
      ? makeQueue([{ name: 'Batch B', cards: rest }], indiv)
      : queue
    client2.followOperation = async (opId) => {
      expect(opId).toBe(savedOpId)
      return null
    }
    const second = render(<TinSnipsApp client={client2} />)
    await act(async () => { await Promise.resolve() })
    await act(async () => { await vi.advanceTimersByTimeAsync(1600) })

    expect(client2.approveCalls).toMatchObject([{ ids: [c1.id, c2.id], intent: client1.approveCalls[0]!.intent }])
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
    expect(screen.getByText('0 of 6 accepted · 2 saving')).toBeInTheDocument()

    // Server finishes accepting both a few seconds later
    serverAccepted = true
    await act(async () => client2.approveCalls[0]!.resolve([receipt(c1.id, 'accepted'), receipt(c2.id, 'accepted')]))
    expect(screen.getByText('2 of 6 accepted · 0 saving')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
    // Finding 7: never show "moved to Done in Jira. If this was a mistake..." for own accept
    expect(screen.queryByText(/moved to Done in Jira/)).toBeNull()
    expect(screen.queryByText(/If this was a mistake/)).toBeNull()
    second.unmount()

    // A failed replay stays actionable until the receipt is confirmed.
    localStorage.clear()
    sessionStorage.clear()
    const queue3 = makeQueue([{ name: 'Batch A', cards: [c1] }], [indiv[0]!])
    const client3 = new FaultClient(queue3, {})
    const third = render(<TinSnipsApp client={client3} />)
    await act(async () => { await Promise.resolve() })
    fireEvent.click(screen.getByRole('button', { name: 'Accept 1 card' }))
    third.unmount()

    const client4 = new FaultClient(queue3, {})
    let cardOpenOnBoard = true
    client4.loadQueue = async () => cardOpenOnBoard ? queue3 : makeQueue([], [indiv[0]!])
    client4.followOperation = async () => null
    render(<TinSnipsApp client={client4} />)
    await act(async () => { await Promise.resolve() })
    expect(client4.approveCalls[0]!.intent).toEqual(client3.approveCalls[0]!.intent)
    await act(async () => client4.approveCalls[0]!.reject(new UnknownOutcome('Lost reply')))
    expect(screen.getByText('Lost reply')).toBeInTheDocument()
    expect(screen.getByText('0 of 2 accepted · 0 saving')).toBeInTheDocument()

    // Card subsequently resolves accepted by receipt on Retry -> error disappears, count is exact 1 of 2 (never 1 of 3)
    cardOpenOnBoard = false
    client4.followOperation = async () => [receipt('DEMO-757', 'accepted')]
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await act(async () => { await Promise.resolve() })
    expect(screen.queryByText('DEMO-757')).toBeNull()
    expect(screen.getByText('1 of 2 accepted · 0 saving')).toBeInTheDocument()
    expect(screen.queryByText(/moved to Done in Jira/)).toBeNull()
  })

  it('retries only the failed decision after the accepted sibling has been pruned', async () => {
    const c1 = makeTopicCard('DEMO-757', 'Done on server card', 'First line')
    const c2 = makeTopicCard('DEMO-758', 'Still open card', 'Second line')
    const queue = makeQueue([{ name: 'Batch A', cards: [c1, c2] }], [])

    const oldPairIntent = { selectionOperationId: 'old-sel-pair', approveOperationId: 'old-op-pair' }
    sessionStorage.setItem('tinsnips.pendingDecisions', JSON.stringify([
      {
        cardId: 'DEMO-757',
        cardTitle: 'First line',
        destination: 'Done',
        sample: false,
        snapshotId: 'snap-1',
        purpose: 'topic',
        item: { id: 'DEMO-757', title: 'Done on server card', destination: 'Done', reviewCycleId: 'rc-DEMO-757', packetVersion: 'pkt-DEMO-757-1', textVersion: 'First line', resultVersion: 'res-DEMO-757-1', commentMarks: [], verdictAt: '2026-12-26T12:00:00Z', ownerQuestion: null },
        intent: oldPairIntent,
        runId: oldPairIntent.approveOperationId,
        state: 'failed',
        failureKind: 'missing',
        error: 'Not saved yet.',
      },
      {
        cardId: 'DEMO-758',
        cardTitle: 'Second line',
        destination: 'Done',
        sample: false,
        snapshotId: 'snap-1',
        purpose: 'topic',
        item: { id: 'DEMO-758', title: 'Still open card', destination: 'Done', reviewCycleId: 'rc-DEMO-758', packetVersion: 'pkt-DEMO-758-1', textVersion: 'Second line', resultVersion: 'res-DEMO-758-1', commentMarks: [], verdictAt: '2026-12-26T12:00:00Z', ownerQuestion: null },
        intent: oldPairIntent,
        runId: oldPairIntent.approveOperationId,
        state: 'failed',
        failureKind: 'missing',
        error: 'Not saved yet.',
      },
    ]))

    sessionStorage.setItem('tinsnips.topicRuns', JSON.stringify([{
      id: oldPairIntent.approveOperationId, selectionOperationId: oldPairIntent.selectionOperationId,
      topic: 'Batch A', snapshotId: 'snap-1', purpose: 'topic', cards: [c1, c2],
    }]))
    const client = new FaultClient(queue, {})
    client.loadQueue = async () => makeQueue([{ name: 'Batch A', cards: [c2] }], [])
    client.followOperation = async () => [receipt('DEMO-757', 'accepted'), receipt('DEMO-758', 'failed')]
    const baseApprove = client.approve.bind(client)
    client.approve = async (items, snapshotId, intent, purpose, onProgress) => {
      if (intent.selectionOperationId === 'old-sel-pair') throw new Error('409 old selection id reused')
      const promise = baseApprove(items, snapshotId, intent, purpose, onProgress)
      client.approveCalls.at(-1)!.resolve(items.map(item => receipt(item.id, 'accepted')))
      return promise
    }

    render(<TinSnipsApp client={client} />)

    // Retry on DEMO-757: settled by followOperation receipt -> clears & counts without resending selection
    const notice757 = await screen.findByText('DEMO-757', { selector: '.pending-fail .card-key' })
    fireEvent.click(within(notice757.closest('.pending-fail') as HTMLElement).getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(screen.queryByText('DEMO-757')).toBeNull())
    expect(client.approveCalls).toHaveLength(0)
    expect(screen.getByText('1 of 2 accepted · 0 saving')).toBeInTheDocument()

    // Retry on DEMO-758 (still open on board): sends a single-item selection with brand-new operation IDs
    expect(JSON.parse(localStorage.getItem('tinsnips.pendingDecisions')!)).toHaveLength(1)
    const notice758 = screen.getByText('DEMO-758', { selector: '.pending-fail .card-key' })
    fireEvent.click(within(notice758.closest('.pending-fail') as HTMLElement).getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(client.approveCalls).toHaveLength(1))
    const call = client.approveCalls[0]!
    expect(call.ids).toEqual(['DEMO-758'])
    expect(call.intent.selectionOperationId).not.toBe('old-sel-pair')
    expect(call.intent.approveOperationId).not.toBe('old-op-pair')
    expect(await screen.findByText('2 of 2 accepted · 0 saving')).toBeInTheDocument()
    expect(screen.queryByText(/moved to Done in Jira/)).toBeNull()
  })

  it('0c508bf2 (1): saving when somebody else moves card to Queued with no receipt is never counted as accepted and shows no longer in review', async () => {
    vi.useFakeTimers()
    const c1 = makeTopicCard('DEMO-801', 'Moved externally card', 'Will be moved to Queued externally')
    const indiv = SAMPLE_QUEUE.cards.filter(c => c.group === 'needs_input').slice(0, 1)
    const initialQueue = makeQueue([{ name: 'Batch A', cards: [c1] }], indiv)

    const client1 = new FaultClient(initialQueue, {})
    const first = render(<TinSnipsApp client={client1} />)
    await act(async () => { await Promise.resolve() })

    fireEvent.click(screen.getByRole('button', { name: 'Accept 1 card' }))
    expect(screen.getByText('0 of 2 accepted · 1 saving')).toBeInTheDocument()
    await act(async () => { await vi.advanceTimersByTimeAsync(2000) })
    first.unmount()

    // Somebody else moved DEMO-801 to Queued; server has no operation receipt (404 -> null).
    const externalMoveQueue = makeQueue([], indiv)
    const client2 = new FaultClient(externalMoveQueue, {})
    client2.followOperation = async () => null
    render(<TinSnipsApp client={client2} />)
    await act(async () => { await Promise.resolve() })

    expect(client2.approveCalls[0]!.intent).toEqual(client1.approveCalls[0]!.intent)
    await act(async () => client2.approveCalls[0]!.resolve([receipt(c1.id, 'failed')]))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })) })
    expect(client2.approveCalls).toHaveLength(1)
    expect(screen.getByText('DEMO-801 is no longer in review')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Look again' })).toBeEnabled()
    expect(screen.getByText('0 of 1 accepted · 0 saving')).toBeInTheDocument()
    expect(JSON.parse(sessionStorage.getItem('tinsnips.acceptedToday')!)).toMatchObject({ keys: [], goneIds: [c1.id] })
  })

  it('0c508bf2 (2): Retry sends original tapped version, refuses changed card by name, accepts nothing, and returns card to queue list', async () => {
    const oldCard = makeTopicCard('DEMO-802', 'Edited card', 'Original line v1')
    const newCard = { ...makeTopicCard('DEMO-802', 'Edited card', 'Changed line v2'), packetVersion: 'pkt-DEMO-802-2', textVersion: 'Changed line v2' }
    const oldQueue = makeQueue([{ name: 'Batch A', cards: [oldCard] }], [])
    const updatedQueue = makeQueue([{ name: 'Batch A', cards: [newCard] }], [])

    const client = new FaultClient(oldQueue, {})
    client.followOperation = async () => null
    const sentVersions: Array<{ packetVersion: string; opId: string; snapshotId: string }> = []
    let failFirst = true
    const baseApprove = client.approve.bind(client)
    client.approve = async (items, snapshotId, intent, purpose, onProgress) => {
      sentVersions.push({ packetVersion: items[0]!.packetVersion, opId: intent.approveOperationId, snapshotId })
      const promise = baseApprove(items, snapshotId, intent, purpose, onProgress)
      if (failFirst) {
        client.approveCalls.at(-1)!.reject(new Error('Network error'))
      } else {
        // Server refuses because DEMO-802 packetVersion changed on server (pkt-DEMO-802-1 !== pkt-DEMO-802-2)
        client.queue = { ...client.queue, takenAt: '2026-12-22T15:02:00Z' }
        client.approveCalls.at(-1)!.reject(new SelectionChanged('DEMO-802 changed since your review.', '2026-12-22T15:01:30Z'))
      }
      return promise
    }

    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Accept 1 card' }))
    expect(await screen.findByText('Network error')).toBeInTheDocument()

    // Card text changes on the server while DEMO-802 is in failed state.
    failFirst = false
    client.queue = { ...updatedQueue, snapshotId: 'snap-pass2-updated', takenAt: '2026-12-22T15:01:00Z' }

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(sentVersions).toHaveLength(2))
    expect(sentVersions[1]).toEqual(sentVersions[0])

    // Refused by name; nothing accepted; updated card goes back onto the list to be looked at again!
    expect(await screen.findByText('DEMO-802 changed since your review.')).toBeInTheDocument()
    expect(screen.getByText('0 of 1 accepted · 0 saving')).toBeInTheDocument()
    fireEvent.click(await screen.findByRole('button', { name: /Batch A/ }))
    expect(await screen.findByText('Changed line v2')).toBeInTheDocument()

    // Same version preservation for Skip / Send Back Retry when card changes
    localStorage.clear()
    sessionStorage.clear()
    const sendBackOp = { selectionOperationId: 'op-sb-1', approveOperationId: 'op-sb-1' }
    sessionStorage.setItem('tinsnips.pendingDecisions', JSON.stringify([{
      cardId: 'DEMO-201',
      cardTitle: 'Original card line',
      destination: 'Queued',
      action: 'send_back',
      skipNote: 'Keep exact version.',
      sample: false,
      snapshotId: 'snap-old',
      purpose: 'single',
      item: { id: 'DEMO-201', title: 'Original card line', destination: 'Done', reviewCycleId: 'rc-201', packetVersion: 'pkt-201-old', textVersion: 'tv-old', resultVersion: 'rv-old', commentMarks: [], verdictAt: '2026-12-26T12:00:00Z', ownerQuestion: null },
      intent: sendBackOp,
      state: 'failed',
      failureKind: 'missing',
    }]))
    const changedIndiv = [{ ...SAMPLE_QUEUE.cards.find(c => c.id === 'DEMO-201')!, packetVersion: 'pkt-201-new', textVersion: 'tv-new' }]
    const clientSb = new FaultClient(makeQueue([], changedIndiv), {})
    clientSb.followOperation = async () => null
    clientSb.skipImpl = async input => {
      if (input.packetVersion !== 'pkt-201-new') throw new SelectionChanged('DEMO-201 changed.')
      return receipt(input.cardId, 'skipped')
    }
    render(<TinSnipsApp client={clientSb} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(clientSb.skipCalls).toHaveLength(1))
    expect(clientSb.skipCalls[0]!.packetVersion).toBe('pkt-201-old')
    expect(clientSb.skipCalls[0]!.operationId).toBe('op-sb-1')
    expect(await screen.findByText('DEMO-201 changed.')).toBeInTheDocument()
  })

  it('0c508bf2 (3): reload while server still works shows saving from operation route, then counts accepted once', async () => {
    const c1 = makeTopicCard('DEMO-803', 'Slow server save', 'In-flight line')
    const queue = makeQueue([{ name: 'Batch A', cards: [c1] }], [])
    const client1 = new FaultClient(queue, {})
    const first = render(<TinSnipsApp client={client1} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Accept 1 card' }))
    const opId = client1.approveCalls[0]!.intent.approveOperationId
    expect(screen.getByText('0 of 1 accepted · 1 saving')).toBeInTheDocument()
    first.unmount()

    // Reload while server is still running -> operation route stays running (followOperation holds open with progress), then resolves accepted
    const client2 = new FaultClient(queue, {})
    const second = render(<TinSnipsApp client={client2} />)
    expect(await screen.findByText('0 of 1 accepted · 1 saving')).toBeInTheDocument()
    await waitFor(() => expect(client2.followCalls).toHaveLength(1))
    expect(client2.followCalls[0]!.opId).toBe(opId)

    client2.queue = makeQueue([], [])
    await act(async () => {
      client2.followCalls[0]!.resolve([receipt('DEMO-803', 'accepted')])
    })
    expect(await screen.findByText('1 of 1 accepted · 0 saving')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
    expect(screen.queryByText(/moved to Done in Jira/)).toBeNull()
    second.unmount()
  })

  it('findings-2b C: enables Accept N cards as soon as ticked cards appear while slow 4th card is reading, and 4th arrives in its own group', async () => {
    vi.useFakeTimers()
    const c1 = makeTopicCard('DEMO-811', 'Card one', 'First slow topic line')
    const c2 = makeTopicCard('DEMO-812', 'Card two', 'Second slow topic line')
    const c3 = makeTopicCard('DEMO-813', 'Card three', 'Third slow topic line')
    const c4 = makeTopicCard('DEMO-814', 'Card four', 'Fourth slow card arriving late')

    const partial: QueueAnswer = {
      ...makeQueue([{ name: 'Fleet portal', cards: [c1, c2, c3], reading: { left: 1, total: 4 } }], []),
      topicsReading: { done: 3, total: 4 },
      refreshing: true,
    }
    const complete: QueueAnswer = makeQueue([{ name: 'Fleet portal', cards: [c1, c2, c3, c4] }], [])
    let fourthReady = false

    const client = new FaultClient(partial, {})
    client.loadQueue = async () => (fourthReady ? complete : partial)

    render(<TinSnipsApp client={client} />)
    await act(async () => { await Promise.resolve() })

    const acceptBtn = screen.getByRole('button', { name: 'Accept 3 cards' })
    expect(acceptBtn).not.toBeDisabled()
    fireEvent.click(acceptBtn)

    expect(client.approveCalls).toHaveLength(1)
    expect(client.approveCalls[0]!.ids).toEqual(['DEMO-811', 'DEMO-812', 'DEMO-813'])
    expect(screen.getByText('0 of 3 accepted · 3 saving')).toBeInTheDocument()

    await act(async () => {
      client.approveCalls[0]!.resolve([
        receipt('DEMO-811', 'accepted'),
        receipt('DEMO-812', 'accepted'),
        receipt('DEMO-813', 'accepted'),
      ])
      await Promise.resolve()
    })
    expect(screen.getByText('3 of 3 accepted · 0 saving')).toBeInTheDocument()

    fourthReady = true
    await act(async () => { await vi.advanceTimersByTimeAsync(2000) })

    expect(screen.getByText('3 of 4 accepted · 0 saving')).toBeInTheDocument()
    const topicHeader = screen.getByRole('button', { name: /Fleet portal/ })
    expect(topicHeader).toHaveTextContent('1 card')
    fireEvent.click(topicHeader)
    expect(screen.getByText('Fourth slow card arriving late')).toBeInTheDocument()
    expect(screen.queryByText('First slow topic line')).toBeNull()
    expect(screen.getByRole('button', { name: 'Accept 1 card' })).not.toBeDisabled()
  })

  it('findings-2b D: shows <ID> changed without Retry when 1 of 3 topic cards changed mid-save, and returns new text to list', async () => {
    const c1 = makeTopicCard('DEMO-651', 'Card one', 'First intact line')
    const c2 = makeTopicCard('DEMO-652', 'Card two', 'Second intact line')
    const c3 = makeTopicCard('DEMO-653', 'Card three', 'Original card line')
    const c3Updated = { ...makeTopicCard('DEMO-653', 'Card three', 'Updated card line from worker'), packetVersion: 'pkt-DEMO-653-2', textVersion: 'Updated card line from worker' }

    const client = new FaultClient(makeQueue([{ name: 'Fleet portal', cards: [c1, c2, c3] }], []), {})
    render(<TinSnipsApp client={client} />)

    fireEvent.click(await screen.findByRole('button', { name: 'Accept 3 cards' }))
    expect(client.approveCalls).toHaveLength(1)

    client.queue = { ...makeQueue([{ name: 'Fleet portal', cards: [c3Updated] }], []), takenAt: '2026-12-22T15:01:00Z' }
    await act(async () => {
      client.approveCalls[0]!.resolve([
        receipt('DEMO-651', 'accepted'),
        receipt('DEMO-652', 'accepted'),
        { id: 'DEMO-653', title: 'DEMO-653', destination: 'Done', result: 'skipped', reason: 'The card changed or is no longer eligible.', receipt: null },
      ])
    })

    expect(await screen.findByText('2 of 3 accepted · 0 saving')).toBeInTheDocument()
    expect(screen.getByText('DEMO-653')).toBeInTheDocument()
    expect(screen.getByText('The card changed or is no longer eligible.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
    const topicHeader = screen.getByRole('button', { name: /Fleet portal/ })
    expect(topicHeader).toHaveTextContent('1 card')
    fireEvent.click(topicHeader)
    expect(await screen.findByText('Updated card line from worker')).toBeInTheDocument()
  })

  it('findings-2b E: prefetches first two Individual cards in parallel ahead of topic cards, and allows continuing without a decision while loading', async () => {
    const t1 = makeTopicCard('DEMO-821', 'Bulk topic card', 'Topic line')
    const i1 = { ...SAMPLE_QUEUE.cards.find(c => c.id === 'DEMO-202')!, id: 'DEMO-822', title: 'First individual card', preparedTitle: 'Summary sentence from the queue.' }
    const i2 = { ...SAMPLE_QUEUE.cards.find(c => c.id === 'DEMO-202')!, id: 'DEMO-823', title: 'Second individual card', preparedTitle: 'Second sentence.' }
    const client = new FaultClient(makeQueue([{ name: 'Fleet portal', cards: [t1] }], [i1, i2]), {})
    const fetched: string[] = []
    let releaseFirst!: () => void
    const firstPending = new Promise<CardAnswer>(resolve => {
      releaseFirst = () => resolve({
        snapshotId: 'snap-1',
        sample: false,
        liveActionsEnabled: true,
        card: { ...detailFor(i1.id), title: i1.title, preparedTitle: i1.preparedTitle, packetVersion: i1.packetVersion! },
      })
    })
    client.loadCard = async id => {
      fetched.push(id)
      if (id === 'DEMO-822') return firstPending
      return {
        snapshotId: 'snap-1',
        sample: false,
        liveActionsEnabled: true,
        card: { ...detailFor(id), title: i2.title, preparedTitle: i2.preparedTitle, packetVersion: i2.packetVersion! },
      }
    }

    render(<TinSnipsApp client={client} />)
    await waitFor(() => expect(fetched).toEqual(expect.arrayContaining(['DEMO-822', 'DEMO-823'])))
    expect(fetched).not.toContain('DEMO-821')

    fireEvent.click(screen.getByRole('button', { name: /^Individual/ }))
    fireEvent.click(screen.getByRole('button', { name: /Summary sentence from the queue/ }))

    const dialog = await screen.findByRole('dialog', { name: 'Loading card' })
    expect(within(dialog).getByRole('heading', { name: 'Summary sentence from the queue.' })).toBeInTheDocument()
    expect(within(dialog).getAllByText('Summary sentence from the queue.')).toHaveLength(1)
    expect(within(dialog).queryByRole('button', { name: 'Next card' })).toBeNull()

    expect(within(dialog).queryByRole('button', { name: 'Skip' })).toBeNull()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Continue' }))
    expect(client.skipCalls).toHaveLength(0)
    expect(await screen.findByRole('dialog', { name: 'Second sentence.' })).toBeInTheDocument()
    releaseFirst()
  })
})
