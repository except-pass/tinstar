import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TINSNIPS_API_FIXTURE_V1 } from '../../src/shared/tinsnipsApi.fixture'
import { SelectionChanged, type ApproveIntent, type ApproveItem, type ApproveProgress, type MakeSnipInput, type SkipInput, type TinSnipsClient } from '../../src/tinsnips/review/client'
import { mapCardAnswer } from '../../src/tinsnips/review/mapAnswer'
import { TinSnipsApp } from '../../src/tinsnips/review/TinSnipsApp'
import type { CardAnswer, CardDetail, CardReceipt, QueueAnswer, QueueCard, TopicCard } from '../../src/tinsnips/review/types'
import { SAMPLE_QUEUE } from './sampleClient'

afterEach(() => {
  vi.useRealTimers()
  sessionStorage.clear()
  localStorage.clear()
})

function makeDetail(id: string, title: string, overrides: Partial<CardDetail> = {}): CardDetail {
  const base = structuredClone(TINSNIPS_API_FIXTURE_V1.cards.find(card => card.packet.card_key === 'DEMO-202')!)
  base.packet.card_key = id
  base.packet.card_title = title
  base.packet.packet_version = `pkt-${id}-1`
  base.packet.review_cycle_id = `rc-${id}`
  base.text_version = `txt-${id}-1`
  base.result_version = `res-${id}-1`
  base.chapters = []
  base.media = []
  const detail = mapCardAnswer(base).card
  detail.destination = 'Done'
  return { ...detail, ...overrides }
}

function makeRow(id: string, title: string, overrides: Partial<QueueCard> = {}): QueueCard {
  return {
    id,
    area: 'Portal',
    title,
    preparedTitle: null,
    group: 'needs_input',
    cardUrl: `https://example.test/browse/${id}`,
    readReason: null,
    held: false,
    evidenceRequested: false,
    destination: 'Done',
    batchEligible: false,
    poster: null,
    reviewCycleId: `rc-${id}`,
    resultVersion: `res-${id}-1`,
    packetVersion: `pkt-${id}-1`,
    liveActionAllowed: true,
    topic: null,
    snipState: null,
    hasClip: false,
    ...overrides,
  }
}

class PartCTestClient implements TinSnipsClient {
  sample = false
  queue: QueueAnswer
  details: Record<string, CardDetail>
  loadedCards: string[] = []
  skips: SkipInput[] = []
  pendingApprove?: { resolve: (r: CardReceipt[]) => void; reject: (e: unknown) => void }
  holdCardLoad?: { cardId: string; promise: Promise<CardAnswer> }

  constructor(queue: QueueAnswer, details: Record<string, CardDetail>) {
    this.queue = queue
    this.details = details
  }

  async loadQueue(): Promise<QueueAnswer> {
    return this.queue
  }

  async loadCard(id: string): Promise<CardAnswer> {
    this.loadedCards.push(id)
    if (this.holdCardLoad?.cardId === id) return this.holdCardLoad.promise
    return { snapshotId: this.queue.snapshotId, card: this.details[id]! }
  }

  async approve(items: ApproveItem[], _snapshotId: string, _intent: ApproveIntent, _purpose: 'single' | 'batch' | 'topic', _onProgress?: (p: ApproveProgress) => void): Promise<CardReceipt[]> {
    if (this.pendingApprove) {
      return new Promise<CardReceipt[]>((resolve, reject) => {
        this.pendingApprove = { resolve, reject }
      })
    }
    return items.map(item => ({ id: item.id, result: 'accepted', destination: 'Done', reason: null, receiptId: `r-${item.id}`, readBackAt: '2026-12-26T12:00:00Z' }))
  }

  async skip(input: SkipInput): Promise<CardReceipt> {
    this.skips.push(input)
    return { id: input.cardId, result: 'skipped', destination: input.path === 'request_changes' ? 'Queued' : null, reason: input.note, receiptId: `rs-${input.cardId}`, readBackAt: '2026-12-26T12:00:00Z' }
  }

  async makeSnip(input: MakeSnipInput) {
    return { cardId: input.cardId, state: 'preparing' as const }
  }

  async refreshEvidence() {
    throw new Error('not used')
  }
}

describe('Last pass Part C UI guarantees (Points 8-11)', () => {
  it('Point 8: keeps next two Individual cards prefetched and opens prepared cards immediately even while a topic save is in flight', async () => {
    const r1 = makeRow('DEMO-931', 'Individual card 1')
    const r2 = makeRow('DEMO-932', 'Individual card 2')
    const r3 = makeRow('DEMO-933', 'Individual card 3')
    const tCard: TopicCard = {
      id: 'DEMO-930', title: 'Bulk card 0', line: 'Bulk card 0', destination: 'Done',
      cardUrl: 'https://example.test/browse/DEMO-930', liveActionAllowed: true,
      reviewCycleId: 'rc-930', packetVersion: 'pkt-930', textVersion: 'txt-930', resultVersion: 'res-930', commentMarks: [],
    }
    const queue: QueueAnswer = {
      ...SAMPLE_QUEUE,
      snapshotId: 'snap-c8',
      sample: false,
      liveActionsEnabled: true,
      liveActionsNotice: null,
      topics: [{ name: 'Portal', cards: [tCard] }],
      cards: [r1, r2, r3],
      counts: { needs: 3, recommended: 0, gathering: 0 },
    }
    const client = new PartCTestClient(queue, {
      'DEMO-931': makeDetail('DEMO-931', 'Individual card 1'),
      'DEMO-932': makeDetail('DEMO-932', 'Individual card 2'),
      'DEMO-933': makeDetail('DEMO-933', 'Individual card 3'),
    })
    let finishTopicSave!: (r: CardReceipt[]) => void
    client.approve = () => new Promise(resolve => { finishTopicSave = resolve })

    render(<TinSnipsApp client={client} />)
    // First 2 Individual cards are prefetched right after queue loads
    await waitFor(() => expect(client.loadedCards).toEqual(expect.arrayContaining(['DEMO-931', 'DEMO-932'])))

    // Start slow Bulk topic save (never resolves yet), switch to Individual, open DEMO-931 -> opens immediately!
    fireEvent.click(await screen.findByRole('button', { name: 'Accept 1 card' }))
    fireEvent.click(screen.getByRole('button', { name: /^Individual/ }))
    const started = performance.now()
    fireEvent.click(screen.getByRole('button', { name: /Individual card 1/ }))
    const dialog1 = await screen.findByRole('dialog', { name: 'Individual card 1' })
    expect(performance.now() - started).toBeLessThan(150)
    expect(within(dialog1).getByRole('button', { name: 'Accept card' })).toBeEnabled()

    // While viewing DEMO-931, DEMO-933 (the 2nd ahead card) is prefetched automatically
    await waitFor(() => expect(client.loadedCards).toContain('DEMO-933'))

    await act(async () => { finishTopicSave([{ id: 'DEMO-930', result: 'accepted', destination: 'Done', reason: null, receiptId: 'r-930', readBackAt: '2026-12-26T12:00:00Z' }]) })
  })

  it('Point 9: changed written-fallback card never says still being prepared; Skip, Send Back, Close work while Accept stays off', async () => {
    const detail = makeDetail('DEMO-940', 'Plain fallback line.', {
      gathering: false,
      stale: true,
      destination: null,
      fallbackLine: 'There is no recording of this change.',
      liveActionsEnabled: true,
      approvalBlocker: null,
    })
    const row = makeRow('DEMO-940', 'Plain fallback line.', {
      destination: null,
      fallbackLine: 'There is no recording of this change.',
      textVersion: detail.textVersion,
      verdictAt: detail.verdictAt,
      ownerQuestion: detail.ownerQuestion,
    })
    const queue: QueueAnswer = {
      ...SAMPLE_QUEUE,
      snapshotId: 'snap-c9',
      sample: false,
      liveActionsEnabled: true,
      liveActionsNotice: null,
      topics: [],
      cards: [row],
      counts: { needs: 1, recommended: 0, gathering: 0 },
    }
    const client = new PartCTestClient(queue, { 'DEMO-940': detail })
    render(<TinSnipsApp client={client} />)

    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(await screen.findByRole('button', { name: /Plain fallback line\./ }))
    const dialog = await screen.findByRole('dialog', { name: 'Plain fallback line.' })
    expect(within(dialog).queryByText('This card is still being prepared.')).toBeNull()
    expect(within(dialog).queryByRole('button', { name: 'Accept card' })).toBeNull()
    expect(within(dialog).getByRole('button', { name: 'Close' })).toBeEnabled()
    expect(within(dialog).getByRole('button', { name: 'Skip' })).toBeEnabled()
    const sendBack = within(dialog).getByRole('button', { name: 'Send Back' })
    expect(sendBack).toBeEnabled()

    // Send Back works cleanly without being blocked by stale!
    fireEvent.click(sendBack)
    const sheet = await screen.findByRole('dialog', { name: 'What should the team change?' })
    fireEvent.change(within(sheet).getByRole('textbox'), { target: { value: 'Needs updated check.' } })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Send Back' }))
    await waitFor(() => expect(client.skips).toHaveLength(1))
    expect(client.skips[0]!.path).toBe('request_changes')
  })

  it('Point 10: keeps Bulk changed-card failure notices on the queue page instead of inside DetailView', async () => {
    const bulkCard: TopicCard = {
      id: 'DEMO-950', title: 'Changed bulk card', line: 'Changed bulk card', destination: 'Done',
      cardUrl: 'https://example.test/browse/DEMO-950', liveActionAllowed: true,
      reviewCycleId: 'rc-950', packetVersion: 'pkt-950', textVersion: 'txt-950', resultVersion: 'res-950', commentMarks: [],
    }
    const indRow = makeRow('DEMO-951', 'Single card open in detail')
    const queue: QueueAnswer = {
      ...SAMPLE_QUEUE,
      snapshotId: 'snap-c10',
      sample: false,
      liveActionsEnabled: true,
      liveActionsNotice: null,
      topics: [{ name: 'Portal', cards: [bulkCard] }],
      cards: [indRow],
      counts: { needs: 1, recommended: 0, gathering: 0 },
    }
    const client = new PartCTestClient(queue, { 'DEMO-951': makeDetail('DEMO-951', 'Single card open in detail') })
    let rejectBulk!: (e: unknown) => void
    client.approve = () => new Promise((_, reject) => { rejectBulk = reject })

    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Accept 1 card' }))
    fireEvent.click(screen.getByRole('button', { name: /^Individual/ }))
    fireEvent.click(screen.getByRole('button', { name: /Single card open in detail/ }))
    const dialog = await screen.findByRole('dialog', { name: 'Single card open in detail' })

    // While viewing DEMO-951 in DetailView, the background topic card fails as changed!
    await act(async () => { rejectBulk(new SelectionChanged('DEMO-950 changed')) })
    // Notice for OTHER card DEMO-950 must NOT appear inside DetailView
    expect(within(dialog).queryByText(/DEMO-950/)).toBeNull()
    expect(within(dialog).queryByText(/Changed bulk card/)).toBeNull()

    // Closing back to Queue shows the changed-card notice on the queue page
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
    expect(await screen.findByText('DEMO-950 changed')).toBeInTheDocument()
  })

  it('Point 11: shows Nothing to accept right now initially (never Back to bulk on Bulk) and Bulk review complete after accepting in this visit', async () => {
    const emptyQueue: QueueAnswer = {
      ...SAMPLE_QUEUE,
      snapshotId: 'snap-c11-empty',
      sample: false,
      liveActionsEnabled: true,
      liveActionsNotice: null,
      topics: [],
      cards: [],
      counts: { needs: 0, recommended: 0, gathering: 0 },
    }
    const firstRender = render(<TinSnipsApp client={new PartCTestClient(emptyQueue, {})} />)
    expect(await screen.findByText('Nothing to accept right now')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Back to bulk' })).toBeNull()
    firstRender.unmount()

    const tCard: TopicCard = {
      id: 'DEMO-960', title: 'Accept me in Bulk', line: 'Accept me in Bulk', destination: 'Done',
      cardUrl: 'https://example.test/browse/DEMO-960', liveActionAllowed: true,
      reviewCycleId: 'rc-960', packetVersion: 'pkt-960', textVersion: 'txt-960', resultVersion: 'res-960', commentMarks: [],
    }
    const topicQueue: QueueAnswer = {
      ...emptyQueue,
      snapshotId: 'snap-c11-topic',
      topics: [{ name: 'Portal', cards: [tCard] }],
    }
    const client = new PartCTestClient(topicQueue, {})
    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Accept 1 card' }))
    expect(await screen.findByText('Bulk review complete')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Back to bulk' })).toBeNull()
  })
})
