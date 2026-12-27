import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { TINSNIPS_API_FIXTURE_V1 } from '../../src/shared/tinsnipsApi.fixture'
import { mapCardAnswer } from '../../src/tinsnips/review/mapAnswer'
import { TinSnipsApp } from '../../src/tinsnips/review/TinSnipsApp'
import type { ApproveIntent, ApproveItem, ApproveProgress, MakeSnipInput, SkipInput, TinSnipsClient } from '../../src/tinsnips/review/client'
import type { CardAnswer, CardDetail, CardReceipt, QueueAnswer, QueueCard, TopicCard } from '../../src/tinsnips/review/types'

afterEach(() => {
  sessionStorage.clear()
  localStorage.clear()
})

function makeDetail(id: string, title: string): CardDetail {
  const base = structuredClone(TINSNIPS_API_FIXTURE_V1.cards.find(card => card.packet.card_key === 'DEMO-202')!)
  base.packet.card_key = id
  base.packet.card_title = title
  base.packet.packet_version = `pkt-${id}`
  base.packet.review_cycle_id = `rc-${id}`
  base.text_version = `txt-${id}`
  base.result_version = `res-${id}`
  base.chapters = []
  base.media = []
  const detail = mapCardAnswer(base).card
  detail.destination = 'Done'
  return detail
}

function makeTopicCard(id: string, title: string): TopicCard {
  return {
    id,
    topic: 'Checkout',
    line: title,
    title,
    destination: 'Done',
    reviewCycleId: `rc-${id}`,
    packetVersion: `pkt-${id}`,
    textVersion: `txt-${id}`,
    resultVersion: `res-${id}`,
    commentMarks: [],
    verdictAt: null,
    ownerQuestion: null,
    liveActionAllowed: true,
    purpose: 'topic',
  }
}

function makeRow(id: string, title: string): QueueCard {
  return {
    id,
    area: 'Checkout',
    title,
    preparedTitle: null,
    group: 'recommended',
    cardUrl: `https://example.test/browse/${id}`,
    readReason: null,
    held: false,
    evidenceRequested: false,
    destination: 'Done',
    batchEligible: true,
    poster: null,
    topic: 'Checkout',
    reviewCycleId: `rc-${id}`,
    packetVersion: `pkt-${id}`,
    textVersion: `txt-${id}`,
    resultVersion: `res-${id}`,
    commentMarks: [],
    liveActionAllowed: true,
  }
}

class UnreadRetryClient implements TinSnipsClient {
  readonly sample = false
  approveCalls: Array<{ ids: string[]; opId: string }> = []
  writes: string[] = []
  private unreadOnce = true
  private queue: QueueAnswer

  constructor(private readonly failWith: string) {
    this.queue = {
      snapshotId: 'snap-g-1',
      label: null,
      liveActionsEnabled: true,
      sample: false,
      refreshing: false,
      complete: true,
      pending: 0,
      refreshedAt: '2026-01-01T10:00:00Z',
      counts: { needs_input: 0, gathering: 0, blocked: 0, recommended: 3 },
      topics: [{
        name: 'Checkout',
        cards: [
          makeTopicCard('DEMO-801', 'First checkout line'),
          makeTopicCard('DEMO-802', 'Second checkout line'),
          makeTopicCard('DEMO-803', 'Third checkout line'),
        ],
      }],
      cards: [
        makeRow('DEMO-801', 'First checkout line'),
        makeRow('DEMO-802', 'Second checkout line'),
        makeRow('DEMO-803', 'Third checkout line'),
      ],
    }
  }

  async loadQueue(): Promise<QueueAnswer> {
    return structuredClone(this.queue)
  }

  async loadCard(cardId: string): Promise<CardAnswer> {
    return { card: makeDetail(cardId, cardId) }
  }

  async refreshEvidence(cardId: string): Promise<CardAnswer> {
    return this.loadCard(cardId)
  }

  async skip(input: SkipInput): Promise<CardReceipt> {
    return { id: input.cardId, title: input.cardId, destination: null, result: 'skipped', reason: null, receipt: 'skip' }
  }

  async restoreSkip(): Promise<void> {}

  async makeSnip(input: MakeSnipInput): Promise<{ state: 'preparing' | 'ready' }> {
    return { state: input.cardId ? 'preparing' : 'preparing' }
  }

  async followOperation(): Promise<CardReceipt[] | null> {
    return null
  }

  async approve(
    items: ApproveItem[],
    _snapshotId: string,
    intent: ApproveIntent,
    _purpose: 'single' | 'batch' | 'topic',
    _onProgress?: (progress: ApproveProgress) => void,
  ): Promise<CardReceipt[]> {
    this.approveCalls.push({ ids: items.map(i => i.id), opId: intent.approveOperationId })
    return items.map(item => {
      if (item.id === 'DEMO-803' && this.unreadOnce) {
        this.unreadOnce = false
        return {
          id: item.id,
          title: item.id,
          destination: null,
          result: 'skipped',
          reason: this.failWith,
          receipt: null,
        }
      }
      this.writes.push(item.id)
      this.queue = {
        ...this.queue,
        topics: this.queue.topics.map(g => ({ ...g, cards: g.cards.filter(c => c.id !== item.id) })).filter(g => g.cards.length > 0),
        cards: this.queue.cards.filter(c => c.id !== item.id),
      }
      return {
        id: item.id,
        title: item.id,
        destination: item.destination,
        result: 'accepted',
        reason: null,
        receipt: `ok-${item.id}`,
      }
    })
  }
}

describe('Part G unread failure notice and Retry', () => {
  it('shows didn’t save with Retry for an unreadable read receipt, then Retry saves once cleanly', async () => {
    const client = new UnreadRetryClient('The card could not be read. It stays on the list.')
    render(<TinSnipsApp client={client} />)

    const acceptBtn = await screen.findByRole('button', { name: /Accept 3 cards/i })
    await act(async () => {
      fireEvent.click(acceptBtn)
    })

    expect(await screen.findByText(/DEMO-803 didn’t save/i)).toBeInTheDocument()
    expect(screen.queryByText(/DEMO-803 changed/i)).not.toBeInTheDocument()
    const retryBtn = screen.getByRole('button', { name: /Retry/i })
    expect(client.writes).toEqual(['DEMO-801', 'DEMO-802'])

    await act(async () => {
      fireEvent.click(retryBtn)
    })

    expect(await screen.findByText(/2 of 3 accepted|3 of 3 accepted/i)).toBeInTheDocument()
    expect(screen.queryByText(/DEMO-803 didn’t save/i)).not.toBeInTheDocument()
    expect(client.writes).toEqual(['DEMO-801', 'DEMO-802', 'DEMO-803'])
    expect(client.approveCalls).toHaveLength(2)
  })

  it('still shows changed without Retry when the card genuinely changed', async () => {
    const client = new UnreadRetryClient('The card changed. It stays on the list.')
    render(<TinSnipsApp client={client} />)

    const acceptBtn = await screen.findByRole('button', { name: /Accept 3 cards/i })
    await act(async () => {
      fireEvent.click(acceptBtn)
    })

    expect(await screen.findByText(/DEMO-803 changed/i)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Retry/i })).not.toBeInTheDocument()
    expect(client.writes).toEqual(['DEMO-801', 'DEMO-802'])
  })
})
