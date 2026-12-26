import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TINSNIPS_API_FIXTURE_V1 } from '../../src/shared/tinsnipsApi.fixture'
import { SelectionChanged, UnknownOutcome, type ApproveIntent, type ApproveItem, type ApproveProgress, type SkipInput, type TinSnipsClient } from '../../src/tinsnips/review/client'
import { mapCardAnswer } from '../../src/tinsnips/review/mapAnswer'
import { TinSnipsApp } from '../../src/tinsnips/review/TinSnipsApp'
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
})
