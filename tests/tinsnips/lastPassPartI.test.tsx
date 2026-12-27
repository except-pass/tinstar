import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SequenceView } from '../../src/tinsnips/player/formats/SequenceView'
import type { SequenceBlock } from '../../src/tinsnips/presentation'
import { readCachedQueue, writeCachedQueue } from '../../src/tinsnips/review/queueCache'
import { TinSnipsApp } from '../../src/tinsnips/review/TinSnipsApp'
import { readSnipRequests, writeSnipRequests } from '../../src/tinsnips/review/snipRequests'
import type { ApproveIntent, ApproveItem, ApproveProgress, MakeSnipInput, SkipInput, TinSnipsClient } from '../../src/tinsnips/review/client'
import type { CardAnswer, CardDetail, CardReceipt, QueueAnswer, QueueCard, TopicCard } from '../../src/tinsnips/review/types'
import { TINSNIPS_API_FIXTURE_V1 } from '../../src/shared/tinsnipsApi.fixture'
import { mapCardAnswer } from '../../src/tinsnips/review/mapAnswer'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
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
  detail.preparedTitle = null
  detail.destination = 'Done'
  return detail
}

function makeTopicCard(id: string, title: string, topic = 'Checkout'): TopicCard {
  return {
    id,
    topic,
    line: title,
    title,
    destination: 'Done',
    cardUrl: `https://example.test/browse/${id}`,
    reviewCycleId: `rc-${id}`,
    packetVersion: `pkt-${id}`,
    textVersion: `txt-${id}`,
    resultVersion: `res-${id}`,
    commentMarks: [],
    verdictAt: '2026-12-27T01:00:00Z',
    ownerQuestion: null,
    liveActionAllowed: true,
    purpose: 'topic',
  }
}

function makeRow(id: string, title: string, overrides: Partial<QueueCard> = {}): QueueCard {
  return {
    id,
    area: 'Checkout',
    title,
    line: title,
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
    verdictAt: '2026-12-27T01:00:00Z',
    liveActionAllowed: true,
    ...overrides,
  }
}

class PartIClient implements TinSnipsClient {
  readonly sample = false
  queueAnswer: QueueAnswer
  approveCalls: Array<{ items: ApproveItem[]; purpose: 'single' | 'batch' | 'topic'; opId: string }> = []
  makeSnipCalls: MakeSnipInput[] = []
  onLoadQueue?: () => Promise<QueueAnswer>
  onMakeSnip?: (input: MakeSnipInput) => Promise<{ state: 'preparing' | 'ready' | 'fallback' }>
  onApprove?: (items: ApproveItem[], purpose: 'single' | 'batch' | 'topic', intent: ApproveIntent, onProgress?: (progress: ApproveProgress) => void) => Promise<CardReceipt[]>

  constructor(queueAnswer: QueueAnswer) {
    this.queueAnswer = queueAnswer
  }

  async loadQueue(): Promise<QueueAnswer> {
    if (this.onLoadQueue) return this.onLoadQueue()
    return structuredClone(this.queueAnswer)
  }

  async loadCard(cardId: string): Promise<CardAnswer> {
    return { card: makeDetail(cardId, `Detail for ${cardId}`) }
  }

  async refreshEvidence(cardId: string): Promise<CardAnswer> {
    return this.loadCard(cardId)
  }

  async skip(_input: SkipInput): Promise<CardReceipt> {
    return { id: _input.cardId, destination: 'To Do', result: 'skipped', receipt: null, reason: null }
  }

  async restoreSkip(): Promise<void> {}

  async makeSnip(input: MakeSnipInput): Promise<{ state: 'preparing' | 'ready' | 'fallback' }> {
    this.makeSnipCalls.push(input)
    if (this.onMakeSnip) return this.onMakeSnip(input)
    return { state: 'preparing' }
  }

  async followOperation(): Promise<CardReceipt[] | null> {
    return null
  }

  async approve(
    items: ApproveItem[],
    _snapshotId: string,
    intent: ApproveIntent,
    purpose: 'single' | 'batch' | 'topic',
    onProgress?: (progress: ApproveProgress) => void,
  ): Promise<CardReceipt[]> {
    this.approveCalls.push({ items, purpose, opId: intent.approveOperationId })
    if (this.onApprove) return this.onApprove(items, purpose, intent, onProgress)
    return items.map(item => ({ id: item.id, destination: item.destination, result: 'accepted', receipt: 'ok', reason: null }))
  }
}

describe('Part I UI repairs', () => {
  it('R2: keeps unticked cards in Individual after topic accept and across reload/refresh when server topics omit them', async () => {
    const initialQueue: QueueAnswer = {
      snapshotId: 'snap-r2-1',
      label: null,
      liveActionsEnabled: true,
      sample: false,
      refreshing: false,
      complete: true,
      pending: 0,
      refreshedAt: '2026-12-27T01:00:00Z',
      counts: { needs: 0, recommended: 2, gathering: 0 },
      topics: [{
        name: 'Checkout',
        cards: [makeTopicCard('DEMO-911', 'First topic card'), makeTopicCard('DEMO-912', 'Unticked card stays individual')],
      }],
      cards: [
        makeRow('DEMO-911', 'First topic card'),
        makeRow('DEMO-912', 'Unticked card stays individual'),
      ],
    }
    const client = new PartIClient(initialQueue)
    client.onApprove = async items => {
      // Server accepted DEMO-911, while DEMO-912 still carries stale topic metadata on cards[] without topics[].
      client.queueAnswer = {
        ...initialQueue,
        snapshotId: 'snap-r2-2',
        counts: { needs: 1, recommended: 0, gathering: 0 },
        topics: [],
        cards: [makeRow('DEMO-912', 'Unticked card stays individual', { topic: 'Checkout', group: 'recommended', batchEligible: true })],
      }
      return items.map(item => ({ id: item.id, destination: item.destination, result: 'accepted', receipt: 'ok', reason: null }))
    }

    render(<TinSnipsApp client={client} />)
    const checkbox912 = await screen.findByRole('checkbox', { name: /Unticked card stays individual/i })
    fireEvent.click(checkbox912)
    fireEvent.click(screen.getByRole('button', { name: 'Accept 1 card' }))

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Individual\s+1/i })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: /Bulk\s+0/i })).toBeInTheDocument()
    })

    // Simulate reload: fresh TinSnipsApp mount with server returning stale topic on cards[] only.
    cleanup()
    render(<TinSnipsApp client={client} />)
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Bulk\s+0/i })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: /Individual\s+1/i })).toBeInTheDocument()
    })
    fireEvent.click(screen.getByRole('button', { name: /Individual\s+1/i }))
    expect(screen.getByText('Unticked card stays individual')).toBeInTheDocument()
  })

  it('R4: resumes pre-reload unconfirmed Make Snip with the same operationId once, and reverts to Retry if refused', async () => {
    const queue: QueueAnswer = {
      snapshotId: 'snap-r4',
      label: null,
      liveActionsEnabled: true,
      sample: false,
      refreshing: false,
      complete: true,
      pending: 0,
      refreshedAt: '2026-12-27T01:00:00Z',
      counts: { needs: 0, recommended: 1, gathering: 0 },
      topics: [{ name: 'Checkout', cards: [makeTopicCard('DEMO-915', 'Needs resumed snip')] }],
      cards: [makeRow('DEMO-915', 'Needs resumed snip')],
    }
    writeSnipRequests(false, {
      'DEMO-915': {
        cardId: 'DEMO-915',
        title: 'Needs resumed snip',
        cardUrl: null,
        destination: 'Done',
        reviewCycleId: 'rc-DEMO-915',
        resultVersion: 'res-DEMO-915',
        packetVersion: 'pkt-DEMO-915',
        operationId: 'op-snip-reload-once',
        state: 'preparing',
        liveActionAllowed: true,
        area: 'Checkout',
        topic: 'Checkout',
        confirmed: false,
      },
    })

    const client = new PartIClient(queue)
    render(<TinSnipsApp client={client} />)

    await waitFor(() => {
      expect(client.makeSnipCalls).toHaveLength(1)
    })
    expect(client.makeSnipCalls[0]?.operationId).toBe('op-snip-reload-once')
    await waitFor(() => {
      expect(readSnipRequests(false)['DEMO-915']?.confirmed).toBe(true)
    })
    expect(screen.getByRole('button', { name: /Preparing\s+1/i })).toBeInTheDocument()

    // Second scenario: server refuses resumed Make Snip -> removed from Preparing and shows Retry.
    cleanup()
    localStorage.clear()
    writeSnipRequests(false, {
      'DEMO-915': {
        cardId: 'DEMO-915',
        title: 'Needs resumed snip',
        cardUrl: null,
        destination: 'Done',
        reviewCycleId: 'rc-DEMO-915',
        resultVersion: 'res-DEMO-915',
        packetVersion: 'pkt-DEMO-915',
        operationId: 'op-snip-reload-fail',
        state: 'preparing',
        liveActionAllowed: true,
        area: 'Checkout',
        topic: 'Checkout',
        confirmed: false,
      },
    })
    const failClient = new PartIClient(queue)
    failClient.onMakeSnip = async () => { throw new Error('Snip refused') }
    render(<TinSnipsApp client={failClient} />)

    await waitFor(() => {
      expect(failClient.makeSnipCalls).toHaveLength(1)
      expect(readSnipRequests(false)['DEMO-915']).toBeUndefined()
    })
    await waitFor(() => {
      expect(screen.getByText(/DEMO-915 didn’t save/)).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
    })
    expect(screen.getByRole('button', { name: /Preparing\s+0/i })).toBeInTheDocument()
  })

  it('R6: keeps topic purpose on Retry and marks a card as changed without accepting if Make Snip or topic removal arrived', async () => {
    const queue: QueueAnswer = {
      snapshotId: 'snap-r6-1',
      label: null,
      liveActionsEnabled: true,
      sample: false,
      refreshing: false,
      complete: true,
      pending: 0,
      refreshedAt: '2026-12-27T01:00:00Z',
      counts: { needs: 0, recommended: 1, gathering: 0 },
      topics: [{ name: 'Checkout', cards: [makeTopicCard('DEMO-921', 'Failed topic save')] }],
      cards: [makeRow('DEMO-921', 'Failed topic save')],
    }
    const client = new PartIClient(queue)
    let attempt = 0
    client.onApprove = async (items, purpose) => {
      attempt++
      if (attempt === 1) {
        return items.map(item => ({ id: item.id, destination: item.destination, result: 'failed', receipt: null, reason: 'Temporary error' }))
      }
      expect(purpose).toBe('topic')
      client.queueAnswer = { ...queue, snapshotId: 'snap-r6-2', counts: { needs: 0, recommended: 0, gathering: 0 }, topics: [], cards: [] }
      return items.map(item => ({ id: item.id, destination: item.destination, result: 'accepted', receipt: 'ok', reason: null }))
    }

    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Accept 1 card' }))
    const retryBtn = await screen.findByRole('button', { name: 'Retry' })
    fireEvent.click(retryBtn)

    await waitFor(() => {
      expect(client.approveCalls).toHaveLength(2)
    })
    expect(client.approveCalls[1]?.purpose).toBe('topic')

    // Now test Retry when the card got a Make Snip on the server before Retry is pressed: must not accept!
    cleanup()
    localStorage.clear()
    const clientSnipped = new PartIClient(queue)
    clientSnipped.onApprove = async items => items.map(item => ({
      id: item.id,
      destination: item.destination,
      result: 'failed',
      receipt: null,
      reason: 'Temporary error',
    }))
    render(<TinSnipsApp client={clientSnipped} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Accept 1 card' }))
    const retrySnipped = await screen.findByRole('button', { name: 'Retry' })

    clientSnipped.queueAnswer = {
      ...queue,
      snapshotId: 'snap-r6-3',
      counts: { needs: 0, recommended: 0, gathering: 1 },
      topics: [],
      cards: [makeRow('DEMO-921', 'Failed topic save', { group: 'gathering', topic: null, batchEligible: false, snipState: 'preparing' })],
    }
    fireEvent.click(retrySnipped)
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Preparing\s+1/i })).toBeInTheDocument()
    })
    expect(clientSnipped.approveCalls).toHaveLength(1)
  })

  it('R9: clears cached queue and screen content when load/refresh gets 401 or 403', async () => {
    const queue: QueueAnswer = {
      snapshotId: 'snap-r9',
      label: null,
      liveActionsEnabled: true,
      sample: false,
      refreshing: false,
      complete: true,
      pending: 0,
      refreshedAt: '2026-12-27T01:00:00Z',
      counts: { needs: 0, recommended: 1, gathering: 0 },
      topics: [{ name: 'Checkout', cards: [makeTopicCard('DEMO-931', 'Sensitive queued card')] }],
      cards: [makeRow('DEMO-931', 'Sensitive queued card')],
    }
    writeCachedQueue(queue)
    expect(readCachedQueue(false)?.cards).toHaveLength(1)

    const client = new PartIClient(queue)
    client.onLoadQueue = async () => {
      throw Object.assign(new Error('Forbidden'), { status: 403 })
    }

    render(<TinSnipsApp client={client} />)
    await waitFor(() => {
      expect(readCachedQueue(false)).toBeNull()
      expect(screen.queryByText('Sensitive queued card')).toBeNull()
    })
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument()
  })

  it('R17: SequenceView renders timestamps, step actor, and Decisive moment badge', () => {
    const seqBlock: SequenceBlock = {
      block_id: 'blk-seq-r17',
      format: 'sequence',
      title: 'Step order check',
      summary: 'Steps run in expected order.',
      source_evidence_ids: ['ev-202'],
      criterion_ids: ['AC-01'],
      original_time_range: null,
      timed_captions: [],
      narration_cues: [],
      silent_stretches: [],
      evidence_categories: ['functional'],
      steps: [
        { step_id: 's1', order: 1, timestamp_s: 0, timestamp_label: '0:00', actor: 'Reviewer', action: 'Open export', observation: 'Button is responsive' },
        { step_id: 's2', order: 2, timestamp_s: 4.5, timestamp_label: '0:04', actor: 'Proof', action: 'Save once', observation: 'Second save ignored', decisive: true },
      ],
      media_url: null,
      poster_url: null,
      flow_diagram: false,
      jump_to_original_url: null,
    }
    const onSeek = vi.fn()
    render(<SequenceView block={seqBlock} currentTime={0} onSeek={onSeek} onOpenOriginal={() => {}} />)
    expect(screen.getByTestId('sequence-decisive-badge')).toHaveTextContent('Decisive moment')
    expect(screen.getByText('Reviewer')).toBeInTheDocument()
    expect(screen.getByText('Proof')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '0:04' }))
    expect(onSeek).toHaveBeenCalledWith(4.5)
  })
})
