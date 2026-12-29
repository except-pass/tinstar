import { afterDoubleTap } from './taps'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SelectionChanged, UnknownOutcome, type ApproveIntent, type ApproveItem, type SkipInput, type TinSnipsClient } from '../../src/tinsnips/review/client'
import { mapCardAnswer } from '../../src/tinsnips/review/mapAnswer'
import { SAMPLE_QUEUE } from './sampleClient'
import { TinSnipsApp } from '../../src/tinsnips/review/TinSnipsApp'
import type { CardAnswer, CardDetail, CardReceipt, QueueAnswer, QueueCard } from '../../src/tinsnips/review/types'
import { TINSNIPS_API_FIXTURE_V1 } from '../../src/shared/tinsnipsApi.fixture'

function toTopicCard(card: QueueCard): QueueAnswer['topics'][number]['cards'][number] {
  return {
    id: card.id,
    title: card.title,
    line: card.line ?? card.title,
    destination: (card.destination === 'Waiting for Prod Release' ? 'Waiting for Prod Release' : 'Done'),
    cardUrl: card.cardUrl,
    liveActionAllowed: card.liveActionAllowed,
    reviewCycleId: card.reviewCycleId,
    packetVersion: card.packetVersion,
    textVersion: card.textVersion,
    resultVersion: card.resultVersion,
    commentMarks: card.commentMarks,
    verdictAt: card.verdictAt ?? null,
    ownerQuestion: card.ownerQuestion ?? null,
    purpose: 'topic',
  }
}

function liveQueue(overrides: Partial<QueueAnswer> = {}): QueueAnswer {
  const cards = overrides.cards ?? SAMPLE_QUEUE.cards.map((card) => ({ ...card }))
  let topics = overrides.topics
  if (!topics) {
    const byName = new Map<string, QueueAnswer['topics'][number]['cards']>()
    for (const card of cards) {
      if (!card.topic || !card.batchEligible || card.group !== 'recommended') continue
      const list = byName.get(card.topic) ?? []
      list.push(toTopicCard(card))
      byName.set(card.topic, list)
    }
    topics = [...byName.entries()].map(([name, groupCards]) => ({ name, cards: groupCards }))
  }
  return {
    ...SAMPLE_QUEUE,
    sample: false,
    liveActionsEnabled: true,
    liveActionsNotice: null,
    ...overrides,
    cards,
    topics,
  }
}

function detailFor(id: string, patch: Partial<CardDetail> = {}): CardDetail {
  const answer = TINSNIPS_API_FIXTURE_V1.cards.find((card) => card.packet.card_key === id)
  const mapped = mapCardAnswer(answer!).card
  return { ...mapped, ...patch }
}

function receipt(id: string, result: CardReceipt['result'], reason: string | null = null): CardReceipt {
  const card = SAMPLE_QUEUE.cards.find((item) => item.id === id)
  return {
    id,
    title: id,
    destination: card?.destination ?? null,
    result,
    reason,
    receipt: result === 'accepted' ? `rcpt-${id}` : null,
  }
}

class FakeClient implements TinSnipsClient {
  readonly sample = false
  queue: QueueAnswer
  details: Record<string, CardDetail>
  approveImpl: TinSnipsClient['approve']
  skipImpl: TinSnipsClient['skip']
  loadCardImpl: TinSnipsClient['loadCard']
  approveCalls: ApproveIntent[] = []
  skipCalls: SkipInput[] = []

  constructor(queue: QueueAnswer, details: Record<string, CardDetail>) {
    this.queue = queue
    this.details = details
    this.approveImpl = async (items) => items.map((item) => receipt(item.id, 'accepted'))
    this.skipImpl = async (input) => receipt(input.cardId, 'skipped')
    this.loadCardImpl = async (cardId) => this.cardAnswer(cardId)
  }

  cardAnswer(cardId: string): CardAnswer {
    const card = this.details[cardId]
    if (!card) throw new Error(`Missing card ${cardId}`)
    return {
      snapshotId: this.queue.snapshotId,
      sample: this.queue.sample,
      liveActionsEnabled: this.queue.liveActionsEnabled,
      card,
    }
  }

  async loadQueue(): Promise<QueueAnswer> {
    return this.queue
  }

  loadCard(cardId: string): Promise<CardAnswer> {
    return this.loadCardImpl(cardId)
  }

  skip(input: SkipInput): Promise<CardReceipt> {
    this.skipCalls.push(input)
    return this.skipImpl(input)
  }

  async restoreSkip(): Promise<void> {}

  async followOperation(): Promise<CardReceipt[] | null> { return null }

  approve(
    items: ApproveItem[],
    snapshotId: string,
    intent: ApproveIntent,
    purpose: 'single' | 'batch',
  ): Promise<CardReceipt[]> {
    this.approveCalls.push(intent)
    return this.approveImpl(items, snapshotId, intent, purpose)
  }
}

function detailsFromQueue(queue: QueueAnswer): Record<string, CardDetail> {
  return Object.fromEntries(queue.cards.map((card) => [card.id, detailFor(card.id, {
    packetVersion: card.packetVersion ?? detailFor(card.id).packetVersion,
    destination: card.destination,
  })]))
}

describe('TinSnips action honesty', () => {
  afterEach(() => {
    sessionStorage.clear()
    localStorage.clear()
  })

  it('shows a refused approval on the recovery entry while advancing to the next card and keeps the queue', async () => {
    const queue = liveQueue()
    const client = new FakeClient(queue, detailsFromQueue(queue))
    client.approveImpl = async () => {
      throw new Error('This card is on hold.')
    }
    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(await screen.findByRole('button', { name: /Keep sample export jobs idempotent/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Accept card' }))
    const nextDialog = await screen.findByRole('dialog', { name: 'Hold sample checkout until production verification' })
    expect(within(nextDialog).getByText('This card is on hold.')).toBeInTheDocument()
    expect(within(nextDialog).getByText('Keep sample export jobs idempotent')).toBeInTheDocument()
    expect(within(nextDialog).getByRole('button', { name: 'Try again' })).toBeInTheDocument()
    expect(screen.getByText('Review queue')).toBeInTheDocument()

    client.skipImpl = async () => {
      throw new Error('A reason is required.')
    }
    fireEvent.click(screen.getByRole('button', { name: 'Send Back' }))
    const sheet = screen.getByRole('dialog', { name: 'What should the team change?' })
    fireEvent.change(within(sheet).getByLabelText('Review note'), { target: { value: 'Need a receipt picture.' } })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Send Back' }))
    // Send Back advances immediately; failure shows on the queue and keeps the draft note.
    expect(await screen.findByText('A reason is required.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /^Individual/ }))
    fireEvent.click(await screen.findByRole('button', { name: /Hold sample checkout until production verification/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Send Back' }))
    expect(within(screen.getByRole('dialog', { name: 'What should the team change?' })).getByLabelText('Review note')).toHaveValue('Need a receipt picture.')
  })

  it('advances immediately on approval, keeps the next card usable, and retries lost answers with the same ids', async () => {
    const queue = liveQueue()
    const client = new FakeClient(queue, detailsFromQueue(queue))
    let release: (() => void) | undefined
    client.approveImpl = () => new Promise((_, reject) => {
      release = () => reject(new UnknownOutcome('The write answer was lost.'))
    })
    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(await screen.findByRole('button', { name: /Keep sample export jobs idempotent/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Accept card' }))
    expect(await screen.findByRole('dialog', { name: 'Hold sample checkout until production verification' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Accept card' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Close' })).toBeEnabled()
    expect(screen.getByText('Saving 1 card…')).toBeInTheDocument()
    expect(client.approveCalls).toHaveLength(1)
    const first = client.approveCalls[0]!
    release?.()
    expect(await screen.findByText('The write answer was lost.')).toBeInTheDocument()
    client.approveImpl = async (items) => items.map((item) => receipt(item.id, 'accepted'))
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(client.approveCalls).toHaveLength(2))
    expect(client.approveCalls[1]).toEqual(first)
  })

  it('moves on from a card before refusal, keeps failed cards out of accepted, and shows Retry per failed topic card', async () => {
    const queue = liveQueue({
      cards: SAMPLE_QUEUE.cards.map(card =>
        card.id === 'DEMO-202' || card.id === 'DEMO-203' ? { ...card, topic: 'Export' } : { ...card },
      ),
    })
    const client = new FakeClient(queue, detailsFromQueue(queue))
    client.approveImpl = async (items) => {
      if (items.length === 1) return [receipt(items[0]!.id, 'failed', 'The review cycle changed.')]
      return [
        receipt('DEMO-202', 'accepted'),
        receipt('DEMO-203', 'skipped', 'Card changed after selection'),
      ]
    }
    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(await screen.findByRole('button', { name: /Confirm sample cart footer spacing/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Accept card' }))
    expect(await screen.findByText('The review cycle changed.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))

    fireEvent.click(screen.getByRole('button', { name: /^Bulk/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Accept 2 cards' }))
    expect(await screen.findByText('1 of 5 accepted · 0 saving')).toBeInTheDocument()
    expect(screen.getByText('Card changed after selection')).toBeInTheDocument()
    expect(screen.queryByText('DEMO-202')).toBeNull()
  })

  it('hides actions until the opened card details finish loading', async () => {
    const queue = liveQueue()
    const client = new FakeClient(queue, detailsFromQueue(queue))
    let releaseSecond: (() => void) | undefined
    client.loadCardImpl = async (cardId) => {
      if (cardId === 'DEMO-203') {
        await new Promise<void>((resolve) => {
          releaseSecond = resolve
        })
      }
      return client.cardAnswer(cardId)
    }
    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(await screen.findByRole('button', { name: /Keep sample export jobs idempotent/ }))
    expect(await screen.findByRole('dialog', { name: 'Keep sample export jobs idempotent' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Accept card' }))
    expect(await screen.findByText('The details are still loading.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Accept card' })).not.toBeInTheDocument()
    expect(screen.queryByRole('dialog', { name: 'Keep sample export jobs idempotent' })).not.toBeInTheDocument()
    expect(client.approveCalls).toHaveLength(1)
    await waitFor(() => expect(releaseSecond).toBeDefined())
    releaseSecond?.()
    expect(await screen.findByRole('dialog', { name: 'Hold sample checkout until production verification' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Accept card' })).toBeEnabled()
  })

  it('clears the changed banner after reload shows the current card', async () => {
    const queue = liveQueue()
    const details = detailsFromQueue(queue)
    const current = details['DEMO-202']!
    const stale = { ...current, packetVersion: 'pkt-demo-202-old' }
    const client = new FakeClient(queue, details)
    let queueReads = 0
    client.loadQueue = async () => {
      queueReads++
      return client.queue
    }
    client.loadCardImpl = async (cardId) => {
      if (cardId === 'DEMO-202' && queueReads < 2) {
        return { ...client.cardAnswer(cardId), card: stale }
      }
      return client.cardAnswer(cardId)
    }
    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(await screen.findByRole('button', { name: /Keep sample export jobs idempotent/ }))
    await waitFor(() => expect(queueReads).toBeGreaterThan(1))
    expect(await screen.findByRole('dialog', { name: 'Keep sample export jobs idempotent' })).toBeInTheDocument()
    expect(screen.queryByText('This card changed. Take a fresh look before you decide.')).toBeNull()
  })

  it.each(['opening', 'return to the tab'])('says that a shown card changed and drops its staged approval after %s', async (moment) => {
    const queue = liveQueue({ refreshing: true })
    const client = new FakeClient(queue, detailsFromQueue(queue))
    const later = { ...queue, refreshing: false, cards: queue.cards.map(card => card.id === 'DEMO-202' ? { ...card, packetVersion: 'pkt-later' } : card) }
    let list = (_next: QueueAnswer) => {}
    let reads = 0
    client.loadQueue = async () => ++reads === 1 ? queue : new Promise<QueueAnswer>(resolve => { list = resolve })
    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    const row = await screen.findByRole('button', { name: /Keep sample export jobs idempotent/ })
    expect(reads).toBe(1)
    fireEvent(document, new Event('visibilitychange'))
    await act(async () => { fireEvent.click(row) })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Close' })) })
    let read = () => {}
    if (moment === 'opening') client.loadCardImpl = async id => { await new Promise<void>(resolve => { read = resolve }); return client.cardAnswer(id) }
    await act(async () => { fireEvent.click(row) })
    fireEvent.pointerDown(screen.getByRole('dialog'), { pointerType: 'touch', clientX: 40, clientY: 200 })
    fireEvent.pointerUp(screen.getByRole('dialog'), { pointerType: 'touch', clientX: 200, clientY: 198 })
    expect(screen.getByText(/Tap Accept card to confirm/)).toBeInTheDocument()
    await act(async () => list(later))
    expect(screen.queryByText(/This card changed/)).toBeNull()
    client.details['DEMO-202'] = detailFor('DEMO-202', { packetVersion: 'pkt-later', revision: 'later' })
    await act(async () => { read(); document.dispatchEvent(new Event('visibilitychange')) })
    expect(await screen.findByText(/This card changed/)).toBeInTheDocument()
    expect(screen.queryByText(/Tap Accept card to confirm/)).toBeNull()
  })

  it('drops a saved card and shows the error when the card is no longer in review', async () => {
    const queue = liveQueue()
    const details = detailsFromQueue(queue)
    const client = new FakeClient(queue, details)
    client.loadCardImpl = async () => {
      throw Object.assign(new Error('Card DEMO-202 is not in the current queue'), { status: 404 })
    }
    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(await screen.findByRole('button', { name: /Keep sample export jobs idempotent/ }))
    expect(await screen.findByText('Card DEMO-202 is not in the current queue')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Accept card' })).toBeNull()
  })

  it('refuses to send when the card version differs from the queue snapshot', async () => {
    const queue = liveQueue()
    const details = detailsFromQueue(queue)
    details['DEMO-202'] = detailFor('DEMO-202', { packetVersion: 'pkt-demo-202-changed' })
    const client = new FakeClient(queue, details)
    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(await screen.findByRole('button', { name: /Keep sample export jobs idempotent/ }))
    expect(await screen.findByText('This card changed. Take a fresh look before you decide.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    fireEvent.click(await screen.findByRole('button', { name: /Keep sample export jobs idempotent/ }))
    expect(await screen.findByText('This card changed. Take a fresh look before you decide.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Accept card' }))
    expect(client.approveCalls).toHaveLength(0)
    expect(screen.queryByText('The selection changed. Check the cards and destinations again before approving.')).toBeNull()
  })

  it('keeps only the changed-card sentence when approval finds a new version', async () => {
    const queue = liveQueue()
    const client = new FakeClient(queue, detailsFromQueue(queue))
    client.approveImpl = async () => { throw new SelectionChanged() }
    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(await screen.findByRole('button', { name: /Keep sample export jobs idempotent/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Accept card' }))
    expect(await screen.findByText('This card changed. Take a fresh look before you decide.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Look again' })).toBeInTheDocument()
    expect(screen.queryByText('The selection changed. Check the cards and destinations again before approving.')).toBeNull()
  })

  it('ends a send-back reason with one full stop', async () => {
    const queue = liveQueue()
    const client = new FakeClient(queue, detailsFromQueue(queue))
    client.skipImpl = async (input) => ({ ...receipt(input.cardId, 'skipped'), reason: 'Make the third row clearer.' })
    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(await screen.findByRole('button', { name: /Keep sample export jobs idempotent/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Send Back' }))
    const sheet = screen.getByRole('dialog', { name: 'What should the team change?' })
    fireEvent.change(within(sheet).getByLabelText('Review note'), { target: { value: 'Make the third row clearer.' } })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Send Back' }))
    await waitFor(() => expect(client.skipCalls).toHaveLength(1))
    expect(await screen.findByText('DEMO-202 sent back.')).toBeInTheDocument()
    expect(screen.queryByText(/moved to Queued in Jira/)).toBeNull()
  })

  it('says when no destination is recorded and disables Accept card', async () => {
    const cards: QueueCard[] = SAMPLE_QUEUE.cards.map((card) =>
      card.id === 'DEMO-202' ? { ...card, destination: null } : { ...card },
    )
    const queue = liveQueue({ cards })
    const details = detailsFromQueue(queue)
    details['DEMO-202'] = detailFor('DEMO-202', { destination: null })
    const client = new FakeClient(queue, details)
    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(await screen.findByRole('button', { name: /Keep sample export jobs idempotent/ }))
    expect(await screen.findByText('Accept card is off because the next Jira step is missing.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Accept card' })).not.toBeInTheDocument()
    expect(screen.queryByText('Done')).not.toBeInTheDocument()
  })

  it('disables Accept card when live actions are off and shows the notice in Bulk', async () => {
    const queue = liveQueue({
      liveActionsEnabled: false,
      liveActionsNotice: 'Live actions are switched off.',
      cards: SAMPLE_QUEUE.cards.map(card =>
        card.id === 'DEMO-202' || card.id === 'DEMO-203' ? { ...card, topic: 'Export' } : { ...card },
      ),
    })
    const client = new FakeClient(queue, detailsFromQueue(queue))
    render(<TinSnipsApp client={client} />)
    expect(await screen.findByText('Live actions are switched off.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Accept 2 cards' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: /^Individual/ }))
    fireEvent.click(await screen.findByRole('button', { name: /Confirm sample cart footer spacing/ }))
    const detail = await screen.findByRole('dialog', { name: 'Confirm sample cart footer spacing' })
    expect(screen.queryByRole('button', { name: 'Accept card' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Skip' })).not.toBeInTheDocument()
    fireEvent.pointerDown(detail, { pointerType: 'touch', clientX: 200, clientY: 100 })
    fireEvent.pointerUp(detail, { pointerType: 'touch', clientX: 10, clientY: 100 })
    expect(screen.getByRole('dialog', { name: 'Confirm sample cart footer spacing' })).toBeInTheDocument()
    expect(within(detail).getByText('Live actions are switched off.')).toBeInTheDocument()
  })

  it.each(['queue', 'detail'])('hides decisions when the %s reports an unplaced card', async source => {
    const queue = liveQueue()
    for (const card of queue.cards) card.liveActionAllowed = source !== 'queue'
    const client = new FakeClient(queue, detailsFromQueue(queue))
    client.loadCardImpl = async id => ({ ...client.cardAnswer(id), liveActionsEnabled: source !== 'detail' })
    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(await screen.findByRole('button', { name: /Confirm sample cart footer spacing/ }))
    const detail = await screen.findByRole('dialog', { name: 'Confirm sample cart footer spacing' })
    expect(within(detail).queryByRole('button', { name: /^(Accept card|Skip|Send Back)$/ })).toBeNull()
    expect(screen.queryByText('Live actions are switched off.')).toBeNull()
  })

  it.each([false, true])('shows only device notices without reviewable cards (preparing %s)', async preparing => {
    const cards: QueueCard[] = preparing ? [{ ...SAMPLE_QUEUE.cards[0]!, snipState: 'preparing' }] : []
    const off = 'Live actions are switched off.'
    const denied = "You can look on this device, but not decide. This device is demo-computer. Decide on one of the owner's devices."
    for (const liveActionsNotice of [off, null, denied]) {
      const queue = liveQueue({ cards, topics: [], liveActionsEnabled: false, liveActionsNotice })
      const view = render(<TinSnipsApp client={new FakeClient(queue, detailsFromQueue(queue))} />)
      await screen.findByRole('button', { name: /^Individual/ })
      expect(screen.queryByText(off)).toBeNull()
      if (liveActionsNotice === denied) expect(await screen.findByText(denied)).toBeInTheDocument()
      view.unmount()
    }
  })

  it.each(['queue', 'card'])('shows the device refusal from the %s in place of the buttons', async source => {
    const notice = "You can look on this device, but not decide. This device is demo-computer. Decide on one of the owner's devices."
    const queue = liveQueue(source === 'queue' ? { liveActionsEnabled: false, liveActionsNotice: notice } : {})
    const details = detailsFromQueue(queue)
    if (source === 'card') for (const card of Object.values(details)) card.liveActionsNotice = notice
    render(<TinSnipsApp client={new FakeClient(queue, details)} />)
    if (source === 'queue') expect(await screen.findByText(notice)).toBeInTheDocument()
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(await screen.findByRole('button', { name: /Keep sample export jobs idempotent/ }))
    const detail = await screen.findByRole('dialog', { name: 'Keep sample export jobs idempotent' })
    expect(within(detail).getByText(notice)).toBeInTheDocument()
    expect(within(detail).queryByText(/Accepting moves this card/)).toBeNull()
    expect(screen.queryByRole('button', { name: 'Accept card' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Skip' })).not.toBeInTheDocument()
  })

  it('uses the eligible recommended list for the topic count and button', async () => {
    const cards = SAMPLE_QUEUE.cards.map((card) =>
      card.id === 'DEMO-202' ? { ...card, topic: 'Export' }
        : card.id === 'DEMO-203' ? { ...card, topic: 'Export', batchEligible: false }
          : { ...card },
    )
    const queue = liveQueue({
      cards,
      counts: { ...SAMPLE_QUEUE.counts, recommended: 5 },
    })
    const client = new FakeClient(queue, detailsFromQueue(queue))
    render(<TinSnipsApp client={client} />)
    expect(await screen.findByRole('button', { name: 'Accept 1 card' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Accept 5 cards' })).not.toBeInTheDocument()
    expect(screen.getByText('Keep sample export jobs idempotent')).toBeInTheDocument()
    expect(screen.queryByText('Hold sample checkout until production verification')).not.toBeInTheDocument()
  })

  it('retries a failed topic card without resending already-accepted cards', async () => {
    const queue = liveQueue({
      cards: SAMPLE_QUEUE.cards.map(card =>
        card.id === 'DEMO-202' || card.id === 'DEMO-203' ? { ...card, topic: 'Export' } : { ...card },
      ),
    })
    const client = new FakeClient(queue, detailsFromQueue(queue))
    client.approveImpl = async () => { throw new Error('Lost answer') }
    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Accept 2 cards' }))
    expect(await screen.findByText('DEMO-202')).toBeInTheDocument()
    expect(screen.getByText('DEMO-203')).toBeInTheDocument()
    client.followOperation = async () => [receipt('DEMO-202', 'accepted'), receipt('DEMO-203', 'failed')]
    client.approveImpl = async (items, _snapshot, _intent, purpose) => {
      expect(items.map(item => item.id)).toEqual(['DEMO-203'])
      expect(purpose).toBe('topic')
      return [receipt('DEMO-203', 'accepted')]
    }
    fireEvent.click(screen.getAllByRole('button', { name: 'Try again' })[1]!)
    await waitFor(() => expect(screen.queryByText('DEMO-203')).toBeNull())
    await waitFor(() => expect(client.approveCalls).toHaveLength(2))
    expect(client.approveCalls[1]).not.toEqual(client.approveCalls[0])
  })

  it('changes operation when a lost send-back gets a different reason', async () => {
    const queue = liveQueue()
    const client = new FakeClient(queue, detailsFromQueue(queue))
    client.skipImpl = async () => { throw new Error('Lost answer') }
    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(await screen.findByRole('button', { name: /Confirm sample cart footer spacing/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Send Back' }))
    const sheet = screen.getByRole('dialog', { name: 'What should the team change?' })
    fireEvent.change(within(sheet).getByLabelText('Review note'), { target: { value: 'First reason' } })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Send Back' }))
    await screen.findByText('Lost answer')
    fireEvent.click(await screen.findByRole('button', { name: 'Close' }))
    fireEvent.click(await screen.findByRole('button', { name: /Confirm sample cart footer spacing/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Send Back' }))
    const sheet2 = screen.getByRole('dialog', { name: 'What should the team change?' })
    fireEvent.change(within(sheet2).getByLabelText('Review note'), { target: { value: 'Fix the button' } })
    fireEvent.click(within(sheet2).getByRole('button', { name: 'Send Back' }))
    await waitFor(() => expect(client.skipCalls).toHaveLength(2))
    expect(client.skipCalls[1]?.note).toBe('Fix the button')
    expect(client.skipCalls[1]?.operationId).not.toBe(client.skipCalls[0]?.operationId)
  })

  it('refreshes the displayed queue without waiting after acceptance', async () => {
    const queue = liveQueue()
    const client = new FakeClient(queue, detailsFromQueue(queue))
    const reads = vi.spyOn(client, 'loadQueue')
    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(await screen.findByRole('button', { name: /Hold sample checkout until production verification/ }))
    await screen.findByRole('button', { name: 'Accept card' })
    client.queue = { ...queue, cards: queue.cards.filter(card => card.id !== 'DEMO-203') }
    fireEvent.click(screen.getByRole('button', { name: 'Accept card' }))
    await waitFor(() => expect(reads).toHaveBeenCalledTimes(2))
    expect(reads).toHaveBeenLastCalledWith(undefined)
    expect(screen.queryByText('Hold sample checkout until production verification')).toBeNull()
  })

  it('leaves the accepted card and shows the receipt even if queue refresh fails', async () => {
    const queue = liveQueue({ cards: SAMPLE_QUEUE.cards.filter(card => !['DEMO-207', 'DEMO-208'].includes(card.id)).map(card => ({ ...card })) })
    const client = new FakeClient(queue, detailsFromQueue(queue))
    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(await screen.findByRole('button', { name: /Hold sample checkout until production verification/ }))
    client.loadQueue = async () => { throw new Error('Queue offline') }
    fireEvent.click(await screen.findByRole('button', { name: 'Accept card' }))
    await screen.findByText(/Could not refresh the list\./)
    expect(screen.getByRole('status')).toHaveTextContent('Saved · DEMO-203 accepted.')
    expect(screen.queryByText(/moved to .* in Jira/)).toBeNull()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })
})

it('moves unticked topic cards to Individual immediately when accepting the topic', async () => {
  const queue = liveQueue({
    cards: SAMPLE_QUEUE.cards.map(card =>
      card.id === 'DEMO-202' || card.id === 'DEMO-203' ? { ...card, topic: 'Export' } : { ...card },
    ),
  })
  const client = new FakeClient(queue, detailsFromQueue(queue))
  client.approveImpl = async items => {
    expect(items.map(item => item.id)).toEqual(['DEMO-203'])
    client.queue = { ...queue, cards: queue.cards.filter(card => card.id !== 'DEMO-203') }
    return [receipt('DEMO-203', 'accepted')]
  }
  render(<TinSnipsApp client={client} />)
  fireEvent.click(await screen.findByRole('checkbox', { name: 'Keep sample export jobs idempotent' }))
  fireEvent.click(screen.getByRole('button', { name: 'Accept 1 card' }))
  expect(await screen.findByText('1 of 5 accepted · 0 saving')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: /^Individual/ }))
  expect(screen.getByRole('button', { name: /Keep sample export jobs idempotent/ })).toBeInTheDocument()
})

it('retries definite refusals with new ids and uncertain approvals and skips with the same ids', async () => {
  sessionStorage.clear()
  const queue = liveQueue()
  const client = new FakeClient(queue, detailsFromQueue(queue))
  render(<TinSnipsApp client={client} />)
  fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
  fireEvent.click(await screen.findByRole('button', { name: /Keep sample export jobs idempotent/ }))
  client.approveImpl = async items => [receipt(items[0]!.id, 'failed', 'Approval failed')]
  fireEvent.click(await screen.findByRole('button', { name: 'Accept card' }))
  await screen.findByText('Approval failed')

  client.approveImpl = async items => {
    client.queue = { ...queue, takenAt: '2026-12-27T10:01:00Z' }
    return [{ ...receipt(items[0]!.id, 'skipped', 'Approval skipped'), recordedAt: '2026-12-27T10:00:00Z' }]
  }
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
  await screen.findByText('Approval skipped')
  fireEvent.click(screen.getByRole('button', { name: 'Look again' }))

  await screen.findByRole('dialog', { name: 'Keep sample export jobs idempotent' })
  afterDoubleTap()
  client.approveImpl = async items => [receipt(items[0]!.id, 'uncertain', 'Approval uncertain')]
  fireEvent.click(await screen.findByRole('button', { name: 'Accept card' }))
  await screen.findByText('Approval uncertain')

  client.approveImpl = async items => [receipt(items[0]!.id, 'failed', 'Approval failed again')]
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
  await screen.findByText('Approval failed again')

  const [first, second, third, fourth] = client.approveCalls
  expect(second).not.toEqual(first)
  expect(third).not.toEqual(second)
  expect(fourth).toEqual(third)

  fireEvent.click(screen.getByRole('button', { name: 'Send Back' }))
  const sheet = screen.getByRole('dialog', { name: 'What should the team change?' })
  fireEvent.change(within(sheet).getByLabelText('Review note'), { target: { value: 'Fix button' } })
  client.skipImpl = async input => receipt(input.cardId, 'failed', 'Skip failed')
  fireEvent.click(within(sheet).getByRole('button', { name: 'Send Back' }))
  await screen.findByText('DEMO-203')
  for (const result of ['uncertain', 'failed'] as const) {
    client.skipImpl = async input => receipt(input.cardId, result, 'Skip ' + result)
    const row = screen.getByText('DEMO-203').closest('.pending-fail')!
    fireEvent.click(within(row as HTMLElement).getByRole('button', { name: 'Try again' }))
    if (result === 'failed') await screen.findByText('DEMO-203')
    else await waitFor(() => expect(client.skipCalls).toHaveLength(2))
  }
  const ids = client.skipCalls.map(input => input.operationId)
  expect(ids[1]).not.toEqual(ids[0])
  expect(ids[2]).toEqual(ids[1])
  sessionStorage.clear()
})

it('confirms the displayed topic selection when a refresh replaces a result with the same timestamp', async () => {
  sessionStorage.clear()
  localStorage.clear()
  const baseCards = SAMPLE_QUEUE.cards.map(card =>
    card.id === 'DEMO-202' || card.id === 'DEMO-203'
      ? { ...card, topic: 'Export', ...(card.id === 'DEMO-202' ? { resultVersion: 'original-result' } : {}) }
      : { ...card },
  )
  const queue = liveQueue({ snapshotId: 'original', refreshing: true, cards: baseCards })
  const card = queue.cards.find(item => item.id === 'DEMO-202')!
  const client = new FakeClient(queue, detailsFromQueue(queue))
  let refresh!: (value: QueueAnswer) => void
  const pending = new Promise<QueueAnswer>(resolve => { refresh = resolve })
  vi.spyOn(client, 'loadQueue').mockResolvedValueOnce(queue).mockReturnValue(pending)
  const approve = vi.spyOn(client, 'approve').mockRejectedValue(new SelectionChanged())
  render(<TinSnipsApp client={client} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Accept 2 cards' }))
  await act(async () => refresh({
    ...queue,
    snapshotId: 'replacement',
    refreshing: false,
    cards: queue.cards.map(row => row === card ? { ...row, resultVersion: 'replacement-result' } : row),
    topics: queue.topics.map(group => ({
      ...group,
      cards: group.cards.map(item => item.id === card.id ? { ...item, resultVersion: 'replacement-result' } : item),
    })),
  }))
  expect(await screen.findByText('DEMO-202')).toBeInTheDocument()
  expect(screen.getAllByRole('button', { name: 'Look again' })).toHaveLength(2)
  expect(approve).toHaveBeenCalledWith(expect.arrayContaining([expect.objectContaining({
    id: card.id, resultVersion: 'original-result',
  })]), 'original', expect.anything(), 'topic', expect.any(Function))
})

it('keeps skipped cards last in Individual and restores the displayed skip on open', async () => {
  sessionStorage.clear()
  localStorage.clear()
  const queue = liveQueue()
  const card = queue.cards.find(item => item.id === 'DEMO-202')!
  Object.assign(card, { group: 'skipped', skipId: 'later-202', batchEligible: false })
  const client = new FakeClient(queue, detailsFromQueue(queue))
  const restore = vi.spyOn(client, 'restoreSkip')
  render(<TinSnipsApp client={client} />)
  fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
  const rows = screen.getAllByRole('button', { name: /Written review|Narrated Snip/ })
  expect(rows.at(-1)).toHaveTextContent(card.title)
  fireEvent.click(rows.at(-1)!)
  await waitFor(() => expect(restore).toHaveBeenCalledWith(card.id, 'later-202'))
})

it('keeps the next topic Accept button usable while dropping a double tap at the same spot', async () => {
  sessionStorage.clear()
  localStorage.clear()
  const cards = SAMPLE_QUEUE.cards.map(card =>
    card.id === 'DEMO-202' ? { ...card, topic: 'Export' }
      : card.id === 'DEMO-203' ? { ...card, topic: 'Checkout' }
        : { ...card },
  )
  const queue = liveQueue({ cards })
  const client = new FakeClient(queue, detailsFromQueue(queue))
  render(<TinSnipsApp client={client} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Accept 1 card' }), { clientX: 280, clientY: 420, detail: 1 })
  const nextAccept = screen.getByRole('button', { name: 'Accept 1 card' })
  expect(nextAccept).toBeEnabled()
  fireEvent.click(nextAccept, { clientX: 280, clientY: 420, detail: 1 })
  expect(client.approveCalls).toHaveLength(1)
})

it('does not accept the next card with an impatient second tap at the same spot', async () => {
  sessionStorage.clear()
  const queue = liveQueue()
  const client = new FakeClient(queue, detailsFromQueue(queue))
  render(<TinSnipsApp client={client} />)
  // Two cards one after the other.
  fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
  fireEvent.click(await screen.findByRole('button', { name: new RegExp(queue.cards.find(card => card.id === 'DEMO-202')!.title) }))
  await screen.findByRole('dialog', { name: 'Keep sample export jobs idempotent' })
  fireEvent.click(await screen.findByRole('button', { name: 'Accept card' }), { clientX: 300, clientY: 790, detail: 1 })
  await screen.findByRole('dialog', { name: 'Hold sample checkout until production verification' })
  const next = await screen.findByRole('button', { name: 'Accept card' })
  fireEvent.click(next, { clientX: 300, clientY: 790, detail: 1 })
  await new Promise(resolve => setTimeout(resolve, 20))
  expect(client.approveCalls).toHaveLength(1)
  afterDoubleTap()
  fireEvent.click(screen.getByRole('button', { name: 'Accept card' }), { clientX: 300, clientY: 790, detail: 1 })
  await waitFor(() => expect(client.approveCalls).toHaveLength(2))
  sessionStorage.clear()
})
