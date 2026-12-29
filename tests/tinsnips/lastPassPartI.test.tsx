import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SequenceView } from '../../src/tinsnips/player/formats/SequenceView'
import type { SequenceBlock } from '../../src/tinsnips/presentation'
import { topicVisual } from '../../src/tinsnips/review/queue'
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

function makeTopicCard(id: string, title: string): TopicCard {
  return {
    id,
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

function makeQueue(topics: QueueAnswer['topics'], cards: QueueCard[]): QueueAnswer {
  return {
    snapshotId: 'snap-j',
    sample: false,
    liveActionsEnabled: true,
    liveActionsNotice: null,
    counts: {
      needs: cards.filter(card => card.group === 'needs_input').length,
      recommended: cards.filter(card => card.group === 'recommended').length,
      gathering: cards.filter(card => card.group === 'gathering').length,
    },
    cards,
    topics,
  }
}

class PartIClient implements TinSnipsClient {
  readonly sample = false
  queueAnswer: QueueAnswer
  details: Record<string, CardDetail>
  approveCalls: Array<{ items: ApproveItem[]; purpose: 'single' | 'batch' | 'topic'; opId: string }> = []
  makeSnipCalls: MakeSnipInput[] = []
  onLoadQueue?: () => Promise<QueueAnswer>
  onMakeSnip?: (input: MakeSnipInput) => Promise<{ state: 'preparing' | 'ready' | 'fallback' }>
  onApprove?: (items: ApproveItem[], purpose: 'single' | 'batch' | 'topic', intent: ApproveIntent, onProgress?: (progress: ApproveProgress) => void) => Promise<CardReceipt[]>

  constructor(queueAnswer: QueueAnswer, details: Record<string, CardDetail> = {}) {
    this.queueAnswer = queueAnswer
    this.details = details
  }

  async loadQueue(): Promise<QueueAnswer> {
    if (this.onLoadQueue) return this.onLoadQueue()
    return structuredClone(this.queueAnswer)
  }

  async loadCard(cardId: string): Promise<CardAnswer> {
    const custom = this.details[cardId]
    const { snapshotId, sample, liveActionsEnabled } = this.queueAnswer
    const card = custom ? structuredClone(custom) : makeDetail(cardId, `Detail for ${cardId}`)
    return { snapshotId, sample, liveActionsEnabled, card }
  }

  async skip(_input: SkipInput): Promise<CardReceipt> {
    return { id: _input.cardId, title: _input.cardId, destination: 'To Do', result: 'skipped', receipt: null, reason: null }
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
    return items.map(item => ({ id: item.id, title: item.id, destination: item.destination, result: 'accepted', receipt: 'ok', reason: null }))
  }
}

describe('Part I UI repairs', () => {
  it('R2: keeps unticked cards in Individual after topic accept and across reload/refresh when server topics omit them', async () => {
    const initialQueue: QueueAnswer = {
      snapshotId: 'snap-r2-1',
      liveActionsNotice: null,
      liveActionsEnabled: true,
      sample: false,
      refreshing: false,
      complete: true,
      takenAt: '2026-12-27T01:00:00Z',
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
      return items.map(item => ({ id: item.id, title: item.id, destination: item.destination, result: 'accepted', receipt: 'ok', reason: null }))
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
      liveActionsNotice: null,
      liveActionsEnabled: true,
      sample: false,
      refreshing: false,
      complete: true,
      takenAt: '2026-12-27T01:00:00Z',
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
      liveActionsNotice: null,
      liveActionsEnabled: true,
      sample: false,
      refreshing: false,
      complete: true,
      takenAt: '2026-12-27T01:00:00Z',
      counts: { needs: 0, recommended: 1, gathering: 0 },
      topics: [{ name: 'Checkout', cards: [makeTopicCard('DEMO-921', 'Failed topic save')] }],
      cards: [makeRow('DEMO-921', 'Failed topic save')],
    }
    const client = new PartIClient(queue)
    let attempt = 0
    client.onApprove = async (items, purpose) => {
      attempt++
      if (attempt === 1) {
        return items.map(item => ({ id: item.id, title: item.id, destination: item.destination, result: 'failed', receipt: null, reason: 'Temporary error' }))
      }
      expect(purpose).toBe('topic')
      client.queueAnswer = { ...queue, snapshotId: 'snap-r6-2', counts: { needs: 0, recommended: 0, gathering: 0 }, topics: [], cards: [] }
      return items.map(item => ({ id: item.id, title: item.id, destination: item.destination, result: 'accepted', receipt: 'ok', reason: null }))
    }

    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Accept 1 card' }))
    const retryBtn = await screen.findByRole('button', { name: 'Try again' })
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
      title: item.id,
      destination: item.destination,
      result: 'failed',
      receipt: null,
      reason: 'Temporary error',
    }))
    render(<TinSnipsApp client={clientSnipped} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Accept 1 card' }))
    const retrySnipped = await screen.findByRole('button', { name: 'Try again' })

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
      liveActionsNotice: null,
      liveActionsEnabled: true,
      sample: false,
      refreshing: false,
      complete: true,
      takenAt: '2026-12-27T01:00:00Z',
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
    const stepMedia = { source_evidence_id: null, media_url: null, poster_url: null, media_caption: null }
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
        { ...stepMedia, decisive: false, step_id: 's1', order: 1, timestamp_s: 0, timestamp_label: '0:00', actor: 'Reviewer', action: 'Open export', observation: 'Button is responsive' },
        { ...stepMedia, step_id: 's2', order: 2, timestamp_s: 4.5, timestamp_label: '0:04', actor: 'Proof', action: 'Save once', observation: 'Second save ignored', decisive: true },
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

  it('J1: keeps the plain result sentence in lead and puts fallbackLine in subtitle below it', async () => {
    const plainTitle = 'Export downloads keep the header row intact.'
    const row = makeRow('DEMO-941', 'Raw Jira title J1', {
      topic: null,
      topicName: 'Checkout',
      group: 'needs_input',
      line: plainTitle,
      hasClip: false,
      snipState: 'fallback',
      fallbackLine: 'A clip could not be made for this change.',
    })
    const detail = makeDetail('DEMO-941', 'Raw Jira title J1')
    detail.topicName = 'Checkout'
    detail.line = plainTitle
    detail.snipState = 'fallback'
    detail.fallbackLine = 'A clip could not be made for this change.'
    detail.ownerNote = null
    detail.finding = {
      ...detail.finding,
      form: 'recommend',
      observation: 'All downloaded CSV headers stay unchanged across locales.',
    }

    const client = new PartIClient(makeQueue([], [row]), { 'DEMO-941': detail })
    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(screen.getByRole('button', { name: new RegExp(plainTitle) }))

    const dialog = await screen.findByRole('dialog', { name: plainTitle })
    expect(dialog.querySelector('.lead')?.textContent).toBe('All downloaded CSV headers stay unchanged across locales.')
    expect(dialog.querySelector('.subtitle.fallback-line')?.textContent).toBe('A clip could not be made for this change.')
  })

  it('J2: keeps the card plain sentence consistently across Bulk, Make Snip, clip ready, unticking, open detail, and reload', async () => {
    const snipLine = 'Saved filter resets only when Clear is tapped.'
    const untickedLine = 'Search box keeps focus after submitting a query.'
    const bulkSnip = makeTopicCard('DEMO-942', 'Jira summary for snip card')
    bulkSnip.line = snipLine
    const bulkTicked = makeTopicCard('DEMO-943', 'Jira summary for ticked card')
    bulkTicked.line = 'Pagination keeps page size after filter change.'
    const bulkUnticked = makeTopicCard('DEMO-944', 'Jira summary for unticked card')
    bulkUnticked.line = untickedLine

    const snipDetail = makeDetail('DEMO-942', 'Jira summary for snip card')
    snipDetail.line = snipLine
    snipDetail.preparedTitle = 'Jira summary clip name'
    snipDetail.topicName = 'Checkout'
    snipDetail.ownerNote = { askedFor: 'Filter reset', got: snipLine, notPerfect: null, question: '', more: '' }
    snipDetail.finding = { ...snipDetail.finding, form: 'recommend', observation: snipLine }

    const untickedDetail = makeDetail('DEMO-944', 'Jira summary for unticked card')
    untickedDetail.line = untickedLine
    untickedDetail.topicName = 'Checkout'

    let currentQueue = makeQueue([{ name: 'Checkout', cards: [bulkSnip, bulkTicked, bulkUnticked] }], [])
    const client1 = new PartIClient(currentQueue, { 'DEMO-942': snipDetail, 'DEMO-944': untickedDetail })
    client1.onLoadQueue = async () => structuredClone(currentQueue)

    const first = render(<TinSnipsApp client={client1} />)
    const rowSnip = await screen.findByText(snipLine)
    expect(screen.queryByText('Jira summary for snip card')).toBeNull()

    // Make Snip -> Preparing uses the same plain sentence
    fireEvent.click(within(rowSnip.closest('.row')! as HTMLElement).getByRole('button', { name: 'Make Snip' }))
    fireEvent.click(screen.getByRole('button', { name: /^Preparing/ }))
    expect(screen.getByText(snipLine)).toBeInTheDocument()
    expect(screen.queryByText('Jira summary for snip card')).toBeNull()

    // Untick DEMO-944 and accept DEMO-943 -> DEMO-944 moves to Individual with the plain sentence
    fireEvent.click(screen.getByRole('button', { name: /^Bulk/ }))
    const untickedCheckbox = screen.getByRole('checkbox', { name: new RegExp(untickedLine) })
    fireEvent.click(untickedCheckbox)
    fireEvent.click(screen.getByRole('button', { name: 'Accept 1 card' }))

    // Server later delivers ready clip for DEMO-942 + DEMO-944 remaining; reload tab
    const readyRow = makeRow('DEMO-942', 'Jira summary for snip card', {
      topic: null,
      group: 'needs_input',
      line: snipLine,
      preparedTitle: 'Jira summary clip name',
      hasClip: true,
      snipState: 'ready',
      topicName: 'Checkout',
    })
    const untickedRow = makeRow('DEMO-944', 'Jira summary for unticked card', {
      topic: null,
      group: 'needs_input',
      line: untickedLine,
      topicName: 'Checkout',
    })
    currentQueue = makeQueue([], [readyRow, untickedRow])
    first.unmount()

    const client2 = new PartIClient(currentQueue, { 'DEMO-942': snipDetail, 'DEMO-944': untickedDetail })
    render(<TinSnipsApp client={client2} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    expect(screen.getByText(snipLine)).toBeInTheDocument()
    expect(screen.getByText(untickedLine)).toBeInTheDocument()
    expect(screen.queryByText('Jira summary for snip card')).toBeNull()
    expect(screen.queryByText('Jira summary for unticked card')).toBeNull()

    // Open DEMO-942: crumb shows <ID> · <Topic>, title shows plain sentence, identical sentence is shown only once
    fireEvent.click(screen.getByRole('button', { name: new RegExp(snipLine) }))
    const dialog = await screen.findByRole('dialog', { name: snipLine })
    expect(within(dialog).getByText('DEMO-942 · Checkout')).toBeInTheDocument()
    expect(within(dialog).getByRole('heading', { name: snipLine })).toBeInTheDocument()
    expect(within(dialog).getAllByText(snipLine)).toHaveLength(1)
  })

  it('J3: keeps session N of M accepted in sessionStorage across reload while a new tab starts fresh', async () => {
    const bulkCards = [1, 2].map(n => makeTopicCard(`DEMO-95${n}`, `Card 95${n}`))
    const indivCards = [3, 4, 5, 6].map(n => makeRow(`DEMO-95${n}`, `Individual line 95${n}`, { topic: null, group: 'needs_input', line: `Individual line 95${n}` }))
    let serverQueue = makeQueue([{ name: 'Checkout', cards: bulkCards }], indivCards)

    const client1 = new PartIClient(serverQueue)
    client1.onLoadQueue = async () => structuredClone(serverQueue)
    const first = render(<TinSnipsApp client={client1} />)

    expect(await screen.findByText('0 of 6 accepted · 0 saving')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Accept 2 cards' }))
    await waitFor(() => expect(screen.getByText('2 of 6 accepted · 0 saving')).toBeInTheDocument())
    expect(localStorage.getItem('tinsnips.acceptedToday')).toBeNull()

    // Simulate server returning only the remaining 4 cards (or 3 if one left); reload in SAME tab keeps 2 of 6
    serverQueue = makeQueue([], indivCards.slice(0, 3))
    first.unmount()

    const client2 = new PartIClient(serverQueue)
    render(<TinSnipsApp client={client2} />)
    expect(await screen.findByText('2 of 6 accepted · 0 saving')).toBeInTheDocument()
    cleanup()

    // New tab has clean sessionStorage -> starts at 0 of remaining queue total
    sessionStorage.clear()
    const client3 = new PartIClient(serverQueue)
    render(<TinSnipsApp client={client3} />)
    expect(await screen.findByText('0 of 3 accepted · 0 saving')).toBeInTheDocument()
  })

  it('J4: never renders "No destination recorded." and explains plainly why Accept card is off', async () => {
    const row = makeRow('DEMO-961', 'Missing next Jira step card', {
      topic: null,
      group: 'needs_input',
      line: 'Checks finished without a next Jira column.',
      destination: null,
    })
    const detail = makeDetail('DEMO-961', 'Missing next Jira step card')
    detail.line = 'Checks finished without a next Jira column.'
    detail.destination = null
    detail.approvalBlocker = null

    const client = new PartIClient(makeQueue([], [row]), { 'DEMO-961': detail })
    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(screen.getByRole('button', { name: /Checks finished without a next Jira column/ }))

    expect(await screen.findByRole('dialog', { name: detail.line })).toBeInTheDocument()
    expect(screen.queryByText(/No destination recorded/i)).toBeNull()
    expect(screen.getByText('Accept card is off because the next Jira step is missing.')).toBeInTheDocument()
  })

  it('J5: assigns deterministic non-grey prototype icon+colour pairs to unmatched topic names', () => {
    const prototypePairs = new Set(['cloud:#87c4ff', 'bolt:#ffd180', 'phone:#bba5ff'])
    const names = ['Billing ledger', 'Onboarding tour', 'Audit trail', 'Dispatch rules', 'Support notes', 'Shift handoff']
    const assigned = names.map(name => topicVisual(name))

    for (let i = 0; i < names.length; i += 1) {
      const pair = assigned[i]!
      expect(pair.color).not.toBe('#abb4c2')
      expect(prototypePairs.has(`${pair.icon}:${pair.color}`)).toBe(true)
      expect(topicVisual(names[i]!)).toEqual(pair)
    }
    expect(new Set(assigned.map(p => `${p.icon}:${p.color}`)).size).toBeGreaterThan(1)
  })

  it('polls again within a few seconds while refreshing stays true after a failed refresh', async () => {
    vi.useFakeTimers()
    const card = makeTopicCard('DEMO-990', 'Fast refresh topic card')
    const refreshingQueue = { ...makeQueue([{ name: 'Checkout', cards: [card] }], []), refreshing: true }
    const completeQueue = { ...makeQueue([{ name: 'Checkout', cards: [card] }], []), refreshing: false }
    let calls = 0
    const client = new PartIClient(refreshingQueue)
    client.onLoadQueue = async () => {
      calls += 1
      if (calls === 1) return structuredClone(refreshingQueue)
      if (calls === 2) throw new Error('temporary network drop')
      return structuredClone(completeQueue)
    }

    render(<TinSnipsApp client={client} />)
    await act(async () => { await Promise.resolve(); await Promise.resolve() })
    expect(calls).toBe(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(2000) })
    expect(calls).toBe(2)

    const accept = screen.getByRole('button', { name: 'Accept 1 card' })
    expect(accept).toBeDisabled()
    await act(async () => { await vi.advanceTimersByTimeAsync(2999) })
    expect(calls).toBe(2)
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(calls).toBe(3)
    expect(accept).toBeEnabled()
    expect(screen.getByText('Fast refresh topic card')).toBeInTheDocument()
  })

  it('reserves video aspect ratio immediately (known picture size or 16 / 10 default) so play controls never overlap caption', async () => {
    const baseDetail = makeDetail('DEMO-991', 'Clip frame reserved')
    baseDetail.media = {
      kind: 'video',
      originalSrc: '/api/tinsnips/media/DEMO-991/orig',
      clipSrc: '/api/tinsnips/media/DEMO-991/clip',
      label: 'clip.mp4',
      caption: 'Caption line below video.',
      sourceState: 'available',
      sourceNote: null,
      chapterUnavailable: false,
    }
    baseDetail.chapters = [{
      id: 'ch-1',
      title: 'Step 1',
      startS: 0,
      originalStartS: 0,
      originalEndS: 5,
      originalOffsetS: 0,
      durationS: 5,
      originalSrc: '/api/tinsnips/media/DEMO-991/orig',
      clipSrc: '/api/tinsnips/media/DEMO-991/clip',
      poster: '/api/tinsnips/media/DEMO-991/prepared-poster',
      decisiveMoment: null,
      fallbackText: null,
      narrated: true,
      criterionIds: [],
      captions: [{ startS: 0, endS: 5, text: 'Caption line below video.' }],
      narrationCues: [],
      silentStretches: [],
      blocks: [],
    }]
    const row = makeRow('DEMO-991', 'Clip frame reserved', {
      topic: null,
      group: 'needs_input',
      line: 'Clip keeps its height while poster loads.',
      hasClip: true,
      snipState: 'ready',
    })

    const detailSized = structuredClone(baseDetail)
    detailSized.id = 'DEMO-992'
    detailSized.chapters[0]!.width = 720
    detailSized.chapters[0]!.height = 1280
    const rowSized = makeRow('DEMO-992', 'Sized clip frame', {
      topic: null,
      group: 'needs_input',
      line: 'Sized clip uses known picture dimensions.',
      hasClip: true,
      snipState: 'ready',
    })

    const client = new PartIClient(makeQueue([], [row, rowSized]), {
      'DEMO-991': baseDetail,
      'DEMO-992': detailSized,
    })
    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(screen.getByRole('button', { name: /Clip keeps its height while poster loads/ }))

    const dialog1 = await screen.findByRole('dialog', { name: row.line! })
    const video1 = dialog1.querySelector('video')!
    expect(video1.style.aspectRatio).toBe('16 / 10')

    fireEvent.click(within(dialog1).getByRole('button', { name: 'Close' }))
    fireEvent.click(screen.getByRole('button', { name: /Sized clip uses known picture dimensions/ }))
    const dialog2 = await screen.findByRole('dialog', { name: rowSized.line! })
    await waitFor(() => expect(dialog2.querySelector('video')).not.toBeNull())
    const video2 = dialog2.querySelector('video')!
    expect(video2.style.aspectRatio).toBe('720 / 1280')
  })
})
