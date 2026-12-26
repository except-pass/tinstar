import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TINSNIPS_API_FIXTURE_V1 } from '../../src/shared/tinsnipsApi.fixture'
import { SelectionChanged, UnknownOutcome, type ApproveIntent, type ApproveItem, type ApproveProgress, type SkipInput, type TinSnipsClient } from '../../src/tinsnips/review/client'
import { mapCardAnswer } from '../../src/tinsnips/review/mapAnswer'
import { MISSING_OPERATION_GRACE_MS, TinSnipsApp } from '../../src/tinsnips/review/TinSnipsApp'
import { readCachedQueue } from '../../src/tinsnips/review/queueCache'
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
  async refreshEvidence(cardId: string): Promise<CardAnswer> { return this.loadCard(cardId) }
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
  it('renders a cached queue on device immediately while refreshing in the background, and drops mismatched versions', async () => {
    const t1 = makeTopicCard('DEMO-401', 'First', 'Sample topic line one.')
    const initial = makeQueue([{ name: 'Fleet portal', cards: [t1] }])
    localStorage.setItem('tinsnips.queueCache.v1', JSON.stringify({ version: 1, queue: initial }))

    let releaseRefresh!: (q: QueueAnswer) => void
    const client = new FaultClient(initial)
    client.loadQueueImpl = () => new Promise(resolve => { releaseRefresh = resolve })

    const first = render(<TinSnipsApp client={client} />)
    // Usable immediately from frame 1 even before server responds.
    expect(screen.getByRole('button', { name: 'Accept 1 card' })).toBeEnabled()
    await act(async () => { releaseRefresh(initial) })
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
    fireEvent.click(acceptBtn)
    // Immediate double-tap on the next topic button inside 650ms does not fire a second batch.
    fireEvent.click(screen.getByRole('button', { name: 'Accept 1 card' }))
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
    expect(screen.getByText('DEMO-402 didn’t save')).toBeInTheDocument()
    expect(screen.getByText('1 of 5 accepted · 0 saving')).toBeInTheDocument()

    // Retry reads receipts via followOperation first, then sends ONLY unresolved c2.
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(reloadedClient.followCalls).toHaveLength(2))
    await act(async () => {
      reloadedClient.followCalls[1]!.resolve(null)
    })
    await waitFor(() => expect(reloadedClient.approveCalls).toHaveLength(1))
    expect(reloadedClient.approveCalls[0]!.ids).toEqual(['DEMO-402'])

    // Changed card on c3 names c3 and reloads fresh on Retry without auto-accepting.
    fireEvent.click(screen.getByRole('button', { name: 'Accept 1 card' }))
    await act(async () => {
      reloadedClient.approveCalls[1]!.reject(new SelectionChanged('DEMO-403: Changed'))
    })
    expect(await screen.findByText('DEMO-403 didn’t save')).toBeInTheDocument()
  })

  it('keeps typed Send Back reason and pending state across failure and reload while advancing at once', async () => {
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
    fireEvent.click(await screen.findByRole('button', { name: 'Send Back' }))
    const sheet = screen.getByRole('dialog', { name: 'What should the team change?' })
    fireEvent.change(within(sheet).getByLabelText('Review note'), { target: { value: 'Fix summary row alignment.' } })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Send Back' }))

    // Next card opens immediately while Skip/Send Back saves in background.
    expect(screen.getByRole('dialog', { name: 'Wait for a blocked sample lab capture' })).toBeInTheDocument()
    const sendBackOp = client.skipCalls[0]!.operationId
    await act(async () => { rejectSkip(new Error('Network down')) })
    expect(screen.getByText('Network down')).toBeInTheDocument()
    first.unmount()

    // Reload: Retry checks followOperation with the saved Send Back operation id and preserves typed note.
    const secondClient = new FaultClient(queue, details)
    render(<TinSnipsApp client={secondClient} />)
    const notice = await screen.findByText('DEMO-201 didn’t save')
    fireEvent.click(within(notice.closest('.notice') as HTMLElement).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(secondClient.followCalls).toHaveLength(1))
    expect(secondClient.followCalls[0]!.opId).toBe(sendBackOp)
    await act(async () => { secondClient.followCalls[0]!.resolve(null) })
    await waitFor(() => expect(secondClient.skipCalls).toHaveLength(1))
    expect(secondClient.skipCalls[0]!.note).toBe('Fix summary row alignment.')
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
    await act(async () => { await vi.advanceTimersByTimeAsync(500) })
    expect(screen.getByText('Second door line')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Accept 2 cards' })).toBeInTheDocument()

    // Touch inside topic (untick DEMO-402): freezes selection at [c1, c2]
    fireEvent.click(screen.getByRole('checkbox', { name: 'Second door line' }))
    expect(screen.getByRole('button', { name: 'Accept 1 card' })).toBeInTheDocument()

    // Later arrival (c3, c4) must NOT join the touched open topic selection
    step = 3
    await act(async () => { await vi.advanceTimersByTimeAsync(500) })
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

  it('Findings 4, 6 & 7: keeps reloaded in-flight topic accept in saving on 404, settles & counts once without Jira receipt toast, and only fails after 30s + second look', async () => {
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
      return serverAccepted ? [receipt('DEMO-757', 'accepted'), receipt('DEMO-758', 'accepted')] : null
    }
    const second = render(<TinSnipsApp client={client2} />)
    await act(async () => { await Promise.resolve() })
    await act(async () => { await vi.advanceTimersByTimeAsync(1600) })

    // Still under 30s: must stay saving, NEVER say "didn’t save"
    expect(screen.queryByText(/didn’t save/)).toBeNull()
    expect(screen.getByText('0 of 6 accepted · 2 saving')).toBeInTheDocument()

    // Server finishes accepting both a few seconds later
    serverAccepted = true
    await act(async () => { await vi.advanceTimersByTimeAsync(2000) })
    expect(screen.getByText('2 of 6 accepted · 0 saving')).toBeInTheDocument()
    expect(screen.queryByText(/didn’t save/)).toBeNull()
    // Finding 7: never show "moved to Done in Jira. If this was a mistake..." for own accept
    expect(screen.queryByText(/moved to Done in Jira/)).toBeNull()
    expect(screen.queryByText(/If this was a mistake/)).toBeNull()
    second.unmount()

    // Verify 30 s + second look STILL open -> finally transitions to didn't save, and never double counts if later accepted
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
    // Advance 25s -> still saving
    await act(async () => { await vi.advanceTimersByTimeAsync(25_000) })
    expect(screen.queryByText('DEMO-757 didn’t save')).toBeNull()
    expect(screen.getByText('0 of 2 accepted · 1 saving')).toBeInTheDocument()

    // Advance past 30s + second look -> now shows didn't save, total still 2
    await act(async () => { await vi.advanceTimersByTimeAsync(MISSING_OPERATION_GRACE_MS + 3500) })
    expect(screen.getByText('DEMO-757 didn’t save')).toBeInTheDocument()
    expect(screen.getByText('0 of 2 accepted · 0 saving')).toBeInTheDocument()

    // Card subsequently turns out accepted on queue refresh -> error disappears, count is exact 1 of 2 (never 1 of 3)
    cardOpenOnBoard = false
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await act(async () => { await Promise.resolve() })
    expect(screen.queryByText('DEMO-757 didn’t save')).toBeNull()
    expect(screen.getByText('1 of 2 accepted · 0 saving')).toBeInTheDocument()
    expect(screen.queryByText(/moved to Done in Jira/)).toBeNull()
  })

  it('Finding 5: Retry checks receipt and queue first; clears if done, or uses a brand-new selection id for open card', async () => {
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
        state: 'failed',
        failureKind: 'missing',
        error: 'Not saved yet.',
      },
    ]))

    let boardDropped757 = false
    const client = new FaultClient(queue, {})
    client.loadQueue = async () => boardDropped757
      ? makeQueue([{ name: 'Batch A', cards: [c2] }], [])
      : queue
    client.followOperation = async () => null
    const baseApprove = client.approve.bind(client)
    client.approve = async (items, snapshotId, intent, purpose, onProgress) => {
      if (intent.selectionOperationId === 'old-sel-pair') throw new Error('409 old selection id reused')
      const promise = baseApprove(items, snapshotId, intent, purpose, onProgress)
      client.approveCalls.at(-1)!.resolve(items.map(item => receipt(item.id, 'accepted')))
      return promise
    }

    render(<TinSnipsApp client={client} />)

    // Retry on DEMO-757 (now absent on fresh queue check): resolves & counts without sending old selection
    const notice757 = await screen.findByText('DEMO-757 didn’t save')
    boardDropped757 = true
    fireEvent.click(within(notice757.closest('.notice') as HTMLElement).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.queryByText('DEMO-757 didn’t save')).toBeNull())
    expect(client.approveCalls).toHaveLength(0)
    expect(screen.getByText('1 of 2 accepted · 0 saving')).toBeInTheDocument()

    // Retry on DEMO-758 (still open on board): sends a single-item selection with brand-new operation IDs
    const notice758 = screen.getByText('DEMO-758 didn’t save')
    fireEvent.click(within(notice758.closest('.notice') as HTMLElement).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(client.approveCalls).toHaveLength(1))
    const call = client.approveCalls[0]!
    expect(call.ids).toEqual(['DEMO-758'])
    expect(call.intent.selectionOperationId).not.toBe('old-sel-pair')
    expect(call.intent.approveOperationId).not.toBe('old-op-pair')
    expect(await screen.findByText('2 of 2 accepted · 0 saving')).toBeInTheDocument()
    expect(screen.queryByText(/moved to Done in Jira/)).toBeNull()
    void queue
  })
})
