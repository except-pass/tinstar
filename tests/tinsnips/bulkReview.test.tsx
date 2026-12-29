import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TINSNIPS_API_FIXTURE_V1 } from '../../src/shared/tinsnipsApi.fixture'
import { SelectionChanged, UnknownOutcome, type ApproveIntent, type ApproveItem, type ApproveProgress, type MakeSnipInput, type SkipInput, type TinSnipsClient } from '../../src/tinsnips/review/client'
import { mapCardAnswer } from '../../src/tinsnips/review/mapAnswer'
import { TinSnipsApp } from '../../src/tinsnips/review/TinSnipsApp'
import type { CardAnswer, CardDetail, CardReceipt, QueueAnswer, QueueCard, TopicCard } from '../../src/tinsnips/review/types'
import { SAMPLE_QUEUE } from './sampleClient'

afterEach(() => {
  vi.useRealTimers()
  sessionStorage.clear()
  localStorage.clear()
})

function makeDetail(id: string, title: string, hasClip = false): CardDetail {
  const base = structuredClone(TINSNIPS_API_FIXTURE_V1.cards.find(card => card.packet.card_key === 'DEMO-202')!)
  base.packet.card_key = id
  base.packet.card_title = title
  base.packet.packet_version = `pkt-${id}-1`
  base.packet.review_cycle_id = `rc-${id}`
  base.text_version = `txt-${id}-1`
  base.result_version = `res-${id}-1`
  if (!hasClip) {
    base.chapters = []
    base.media = []
  }
  const detail = mapCardAnswer(base).card
  detail.destination = 'Done'
  return detail
}

function topicCard(id: string, line: string): TopicCard {
  return {
    id,
    title: line,
    line,
    destination: 'Done',
    cardUrl: `https://example.test/browse/${id}`,
    liveActionAllowed: true,
    reviewCycleId: `rc-${id}`,
    packetVersion: `pkt-${id}-1`,
    textVersion: `txt-${id}-1`,
    resultVersion: `res-${id}-1`,
    commentMarks: [],
    verdictAt: null,
    ownerQuestion: null,
  }
}

function queueRowFromTopic(card: TopicCard, topic: string): QueueCard {
  return {
    id: card.id,
    area: '',
    title: card.title,
    preparedTitle: null,
    group: 'gathering',
    cardUrl: card.cardUrl,
    readReason: null,
    held: false,
    commentMarks: [],
    evidenceRequested: false,
    destination: card.destination,
    batchEligible: false,
    poster: null,
    textVersion: card.textVersion,
    resultVersion: card.resultVersion,
    verdictAt: null,
    ownerQuestion: null,
    reviewCycleId: card.reviewCycleId,
    packetVersion: card.packetVersion,
    liveActionAllowed: true,
    topic,
    hasClip: false,
  }
}

class BulkTestClient implements TinSnipsClient {
  readonly sample = false
  queue: QueueAnswer
  details: Record<string, CardDetail>
  approveCalls: Array<{
    items: ApproveItem[]
    snapshotId: string
    intent: ApproveIntent
    purpose: 'single' | 'batch' | 'topic'
    resolve: (receipts: CardReceipt[]) => void
    reject: (err: unknown) => void
  }> = []
  followCalls: Array<{
    operationId: string
    resolve: (receipts: CardReceipt[] | null) => void
    reject: (err: unknown) => void
  }> = []
  snipCalls: Array<{
    input: MakeSnipInput
    resolve: (res: { state: 'preparing' | 'ready' }) => void
    reject: (err: unknown) => void
  }> = []
  autoMakeSnip = true

  constructor(queue: QueueAnswer, details: Record<string, CardDetail>) {
    this.queue = queue
    this.details = details
  }

  async loadQueue(): Promise<QueueAnswer> {
    return this.queue
  }

  async loadCard(cardId: string): Promise<CardAnswer> {
    return {
      snapshotId: this.queue.snapshotId,
      sample: false,
      liveActionsEnabled: true,
      card: this.details[cardId]!,
    }
  }

  async skip(input: SkipInput): Promise<CardReceipt> {
    return { id: input.cardId, title: input.cardId, destination: null, result: 'skipped', reason: input.note, receipt: 'ok' }
  }

  async restoreSkip(): Promise<void> {}

  makeSnip(input: MakeSnipInput): Promise<{ state: 'preparing' | 'ready' }> {
    if (this.autoMakeSnip) return Promise.resolve({ state: 'preparing' })
    return new Promise((resolve, reject) => {
      this.snipCalls.push({ input, resolve, reject })
    })
  }

  approve(
    items: ApproveItem[],
    snapshotId: string,
    intent: ApproveIntent,
    purpose: 'single' | 'batch' | 'topic',
    _onProgress?: (progress: ApproveProgress) => void,
  ): Promise<CardReceipt[]> {
    return new Promise((resolve, reject) => {
      this.approveCalls.push({ items, snapshotId, intent, purpose, resolve, reject })
    })
  }

  followOperation(operationId: string): Promise<CardReceipt[] | null> {
    return new Promise((resolve, reject) => {
      this.followCalls.push({ operationId, resolve, reject })
    })
  }
}

function receipt(id: string, result: CardReceipt['result'], reason: string | null = null): CardReceipt {
  return { id, title: id, destination: 'Done', result, reason, receipt: result === 'accepted' ? `${id} moved to Done in Jira.` : null }
}

describe('Bulk review queue (Part A points 3-6)', () => {
  it('keeps a taken-out card in Individual when a refresh omits it before an Accept timeout', async () => {
    const card = topicCard('DEMO-500', 'Taken-out card')
    const sibling = topicCard('DEMO-501', 'Sibling')
    const queue = (cards: TopicCard[]): QueueAnswer => ({
      ...SAMPLE_QUEUE, sample: false, liveActionsEnabled: true, ageMs: 0,
      cards: cards.map(item => queueRowFromTopic(item, 'Fleet')), topics: cards.length ? [{ name: 'Fleet', cards }] : [],
    })
    const detail = { ...makeDetail(card.id, card.line), verdictAt: null, ownerQuestion: null, commentMarks: [] }
    const client = new BulkTestClient(queue([card, sibling]), { [card.id]: detail })
    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('checkbox', { name: card.line }))
    fireEvent.click(screen.getByRole('button', { name: 'Accept 1 card' }))
    client.queue = queue([card])
    await act(async () => client.approveCalls[0]!.resolve([receipt(sibling.id, 'accepted')]))
    fireEvent.click(screen.getByRole('button', { name: /Individual 1/ }))
    fireEvent.click(screen.getByRole('button', { name: /Taken-out card/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Accept card' }))
    client.queue = queue([])
    await act(async () => { fireEvent(window, new Event('online')) })
    client.queue = queue([card])
    const reason = 'Not saved. Jira was busy. The card is still in your list, please accept it again.'
    await act(async () => client.approveCalls[1]!.resolve([receipt(card.id, 'failed', reason)]))
    await act(async () => { fireEvent(window, new Event('online')) })
    expect(await screen.findByText(reason)).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Back to queue' }))
    expect(screen.getByRole('button', { name: /Individual 1/ })).toBeVisible()
    expect(screen.getByRole('button', { name: /Taken-out card/ })).toBeVisible()
  })

  it('keeps only the timed-out card in its topic and shows why it was not saved', async () => {
    const cards = [topicCard('DEMO-111', 'Saved card'), topicCard('DEMO-112', 'Timed-out card')]
    const client = new BulkTestClient({ ...SAMPLE_QUEUE, sample: false, liveActionsEnabled: true,
      cards: cards.map(card => queueRowFromTopic(card, 'Fleet')), topics: [{ name: 'Fleet', cards }] }, {})
    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Accept 2 cards' }))
    const reason = 'Not saved. Jira was busy. The card is still in your list, please accept it again.'
    await act(async () => client.approveCalls[0]!.resolve([
      receipt('DEMO-111', 'accepted'), receipt('DEMO-112', 'failed', reason),
    ]))
    expect(await screen.findByText(reason)).toBeVisible()
    const topic = screen.getByRole('button', { name: /Fleet.*1 card/ })
    if (topic.getAttribute('aria-expanded') === 'false') fireEvent.click(topic)
    expect(screen.getByRole('checkbox', { name: 'Timed-out card' })).toBeVisible()
    expect(screen.queryByRole('checkbox', { name: 'Saved card' })).toBeNull()
  })

  it('replays the complete frozen topic only when no receipt exists and counts accepted siblings once', async () => {
    const cards = [topicCard('DEMO-111', 'One'), topicCard('DEMO-112', 'Two')]
    const client = new BulkTestClient({ ...SAMPLE_QUEUE, sample: false, liveActionsEnabled: true,
      cards: cards.map(card => queueRowFromTopic(card, 'Fleet')), topics: [{ name: 'Fleet', cards }] }, {})
    const first = render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Accept 2 cards' }))
    const sent = client.approveCalls[0]!
    await act(async () => sent.reject(new Error('No receipt')))
    const decisions = JSON.parse(localStorage.getItem('tinsnips.pendingDecisions')!)
    expect(decisions).toMatchObject(sent.items.map(item => ({ item, intent: sent.intent, runId: sent.intent.approveOperationId })))
    first.unmount()
    render(<TinSnipsApp client={client} />)
    fireEvent.click((await screen.findAllByRole('button', { name: 'Try again' }))[1]!)
    await act(async () => client.followCalls[0]!.resolve(null))
    expect(client.approveCalls[1]).toMatchObject({ items: sent.items, snapshotId: sent.snapshotId, intent: sent.intent })
    const partial = [receipt('DEMO-111', 'accepted'), receipt('DEMO-112', 'failed')]
    await act(async () => client.approveCalls[1]!.resolve(partial))
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await act(async () => client.followCalls[1]!.resolve(partial))
    expect(client.approveCalls[2]!.items).toMatchObject([sent.items[1]!])
    expect(client.approveCalls[2]!.intent.approveOperationId).not.toBe(sent.intent.approveOperationId)
    expect(screen.getByText(/1 of 2 accepted/)).toBeInTheDocument()
    expect(JSON.parse(localStorage.getItem('tinsnips.pendingDecisions')!)).toMatchObject([{ cardId: 'DEMO-112', intent: client.approveCalls[2]!.intent }])
  })

  it('keeps the original operation when writing its settled decisions fails', async () => {
    const card = topicCard('DEMO-114', 'Fleet')
    const client = new BulkTestClient({ ...SAMPLE_QUEUE, sample: false, liveActionsEnabled: true,
      cards: [queueRowFromTopic(card, 'Fleet')], topics: [{ name: 'Fleet', cards: [card] }] }, {})
    const first = render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Accept 1 card' }))
    const sent = client.approveCalls[0]!
    const remove = Storage.prototype.removeItem
    const spy = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(function (this: Storage, key) {
      if (this === localStorage && key === 'tinsnips.pendingDecisions') throw new Error('Storage unavailable')
      remove.call(this, key)
    })
    try {
      await act(async () => sent.resolve([receipt(card.id, 'accepted')]))
      expect(JSON.parse(localStorage.getItem('tinsnips.pendingDecisions')!)).toMatchObject([{ intent: sent.intent }])
    } finally {
      spy.mockRestore()
      first.unmount()
    }
    render(<TinSnipsApp client={client} />)
    await waitFor(() => expect(client.followCalls).toHaveLength(1))
    await act(async () => client.followCalls[0]!.resolve([receipt(card.id, 'accepted')]))
    expect(client.approveCalls).toHaveLength(1)
    expect(localStorage.getItem('tinsnips.pendingDecisions')).toBeNull()
  })

  it('keeps a refused Snip hidden through reload and incomplete reads', async () => {
    const card = topicCard('DEMO-113', 'Old fleet line')
    const client = new BulkTestClient({ ...SAMPLE_QUEUE, sample: false, liveActionsEnabled: true,
      takenAt: '2026-12-27T10:00:00Z', cards: [queueRowFromTopic(card, 'Fleet')], topics: [{ name: 'Fleet', cards: [card] }] }, {})
    client.autoMakeSnip = false
    const first = render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Make Snip' }))
    await act(async () => client.snipCalls[0]!.reject(new SelectionChanged('Changed', '2026-12-27T10:01:00Z')))
    expect(screen.queryByText(card.line)).toBeNull()
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
    first.unmount()
    client.queue = { ...client.queue, complete: false, takenAt: '2026-12-27T10:03:00Z' }
    render(<TinSnipsApp client={client} />)
    await screen.findByText('Review queue')
    expect(screen.getByRole('button', { name: /Bulk 0/ })).toBeInTheDocument()
  })

  it('handles two topics, one unticked, one Make Snip, one-tap accept, double-tap lock, failure/Retry via followOperation, reload while saving, and late arrivals', async () => {
    const c1 = topicCard('DEMO-101', 'First fleet fix')
    const c2 = topicCard('DEMO-102', 'Unticked fleet fix')
    const c3 = topicCard('DEMO-103', 'Make snip fleet fix')
    const g1 = topicCard('DEMO-104', 'First firmware fix')
    const g2 = topicCard('DEMO-105', 'Second firmware fix')
    const late = topicCard('DEMO-106', 'Late fleet fix')

    const queue: QueueAnswer = {
      ...SAMPLE_QUEUE,
      snapshotId: 'snap-bulk-1',
      sample: false,
      liveActionsEnabled: true,
      liveActionsNotice: null,
      counts: { needs: 0, recommended: 0, gathering: 5 },
      cards: [
        queueRowFromTopic(c1, 'Fleet portal'),
        queueRowFromTopic(c2, 'Fleet portal'),
        queueRowFromTopic(c3, 'Fleet portal'),
        queueRowFromTopic(g1, 'Guardian firmware'),
        queueRowFromTopic(g2, 'Guardian firmware'),
      ],
      topics: [
        { name: 'Fleet portal', cards: [c1, c2, c3] },
        { name: 'Guardian firmware', cards: [g1, g2] },
      ],
    }
    const details = {
      'DEMO-101': makeDetail('DEMO-101', c1.line),
      'DEMO-102': makeDetail('DEMO-102', c2.line),
      'DEMO-103': makeDetail('DEMO-103', c3.line),
      'DEMO-104': makeDetail('DEMO-104', g1.line),
      'DEMO-105': makeDetail('DEMO-105', g2.line),
      'DEMO-106': makeDetail('DEMO-106', late.line),
    }

    const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(() => {})
    const client = new BulkTestClient(queue, details)
    const first = render(<TinSnipsApp client={client} />)

    expect(await screen.findByText('Review queue')).toBeInTheDocument()
    expect(screen.getByText('0 of 5 accepted · 0 saving')).toBeInTheDocument()
    expect(screen.getByText('Inspector recommends 5 for bulk approval.')).toBeInTheDocument()
    expect(screen.getByText('First fleet fix')).toBeInTheDocument()
    expect(screen.queryByText('First firmware fix')).toBeNull()

    // Untick DEMO-102 -> count updates at once.
    fireEvent.click(screen.getByRole('checkbox', { name: 'Unticked fleet fix' }))
    expect(screen.getByText('2 of 3 selected')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Accept 2 cards' })).toBeEnabled()

    // Make Snip on DEMO-103 -> removes from Bulk at once, shows under Preparing, notice appears on Bulk.
    const row103 = screen.getByText('Make snip fleet fix').closest('.row') as HTMLElement
    fireEvent.click(within(row103).getByRole('button', { name: 'Make Snip' }))
    expect(screen.queryByText('Make snip fleet fix')).toBeNull()
    expect(screen.getByText('Making 1 Snip…')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Bulk 4/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Preparing 1/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Accept 1 card' })).toBeEnabled()

    // Tap Accept 1 card once -> topic closes, saving goes in background, unticked moves to Individual, next topic opens immediately, page scrolls to top.
    vi.useFakeTimers()
    fireEvent.click(screen.getByRole('button', { name: 'Accept 1 card' }), { clientX: 280, clientY: 420, detail: 1 })
    expect(client.approveCalls).toHaveLength(1)
    expect(client.approveCalls[0]!.items.map(i => i.id)).toEqual(['DEMO-101'])
    expect(scrollTo).toHaveBeenCalledWith(0, 0)
    expect(screen.getByText('0 of 5 accepted · 1 saving')).toBeInTheDocument()
    expect(screen.getByText('First firmware fix')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Bulk 2/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Individual 1/ })).toBeInTheDocument()

    // Next topic's Accept button stays enabled, while a double tap at the same spot within 350ms does NOT fire it.
    const nextAccept = screen.getByRole('button', { name: 'Accept 2 cards' })
    expect(nextAccept).toBeEnabled()
    fireEvent.click(nextAccept, { clientX: 280, clientY: 420, detail: 1 })
    expect(client.approveCalls).toHaveLength(1)

    // After the double-tap window, Accept still works normally.
    await act(async () => { await vi.advanceTimersByTimeAsync(400) })
    expect(screen.getByRole('button', { name: 'Accept 2 cards' })).toBeEnabled()

    // Late arrival joins Fleet portal without joining the already-accepted selection.
    client.queue = {
      ...queue,
      snapshotId: 'snap-bulk-2',
      cards: [...queue.cards, queueRowFromTopic(late, 'Fleet portal')],
      topics: [
        { name: 'Fleet portal', cards: [c1, c2, c3, late] },
        { name: 'Guardian firmware', cards: [g1, g2] },
      ],
    }

    // First topic fails with UnknownOutcome (lost reply) -> shows DEMO-101 with Try again without interrupting Guardian firmware!
    await act(async () => { client.approveCalls[0]!.reject(new UnknownOutcome('Lost reply')) })
    expect(screen.getByText('DEMO-101')).toBeInTheDocument()
    expect(screen.getByText('Lost reply')).toBeVisible()
    expect(screen.getByText('0 of 5 accepted · 0 saving')).toBeInTheDocument()
    expect(screen.getByText('First firmware fix')).toBeInTheDocument()

    // Retry follows operation ID first and settles without sending approve twice!
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(client.followCalls).toHaveLength(1)
    expect(client.followCalls[0]!.operationId).toBe(client.approveCalls[0]!.intent.approveOperationId)
    expect(client.approveCalls).toHaveLength(1)
    await act(async () => { client.followCalls[0]!.resolve([receipt('DEMO-101', 'accepted')]) })
    expect(screen.queryByText('DEMO-101')).toBeNull()
    expect(screen.getByText('1 of 6 accepted · 0 saving')).toBeInTheDocument()
    expect(screen.getByText('Fleet portal')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Bulk 3/ })).toBeInTheDocument()

    // Accept Guardian firmware and reload while it is saving.
    fireEvent.click(screen.getByRole('button', { name: 'Accept 2 cards' }))
    expect(client.approveCalls).toHaveLength(2)
    expect(screen.getByText('1 of 6 accepted · 2 saving')).toBeInTheDocument()
    first.unmount()

    vi.useRealTimers()
    const reloadedQueue = {
      ...client.queue,
      cards: client.queue.cards.filter(c => !['DEMO-101', 'DEMO-104', 'DEMO-105'].includes(c.id)),
      topics: [
        { name: 'Fleet portal', cards: [c2, c3, late] },
      ],
    }
    const reloaded = new BulkTestClient(reloadedQueue, details)
    render(<TinSnipsApp client={reloaded} />)
    expect(await screen.findByText('1 of 6 accepted · 2 saving')).toBeInTheDocument()
    expect(reloaded.followCalls).toHaveLength(1)
    expect(reloaded.followCalls[0]!.operationId).toBe(client.approveCalls[1]!.intent.approveOperationId)
    // Make Snip card survived reload in Preparing.
    expect(screen.getByRole('button', { name: /Preparing 1/ })).toBeInTheDocument()
    // Late card is in Fleet portal, never joined the earlier selection.
    expect(screen.getByText('Late fleet fix')).toBeInTheDocument()

    await act(async () => { reloaded.followCalls[0]!.resolve([receipt('DEMO-104', 'accepted'), receipt('DEMO-105', 'accepted')]) })
    expect(screen.getByText('3 of 6 accepted · 0 saving')).toBeInTheDocument()

    // When clip arrives for DEMO-103, it moves to Individual automatically as Narrated Snip.
    reloaded.queue = {
      ...reloaded.queue,
      cards: reloaded.queue.cards.map(c => c.id === 'DEMO-103' ? { ...c, hasClip: true, snipState: 'ready', topic: null } : c),
    }
    fireEvent.click(screen.getByRole('button', { name: /Preparing/ }))
    await waitFor(() => expect(screen.getByText('Make snip fleet fix')).toBeInTheDocument())
    expect(screen.getByRole('button', { name: /Make snip fleet fix/ })).toBeDisabled()

    scrollTo.mockRestore()
  })

  it('opens Preparing when only a Snip in progress is available', async () => {
    const row: QueueCard = { ...SAMPLE_QUEUE.cards[0]!, group: 'gathering', snipState: 'preparing', topic: null }
    const client = new BulkTestClient({ ...SAMPLE_QUEUE, sample: false, cards: [row], topics: [] }, {})
    render(<TinSnipsApp client={client} />)
    expect(await screen.findByText(row.id + ' · Preparing…')).toBeVisible()
  })

  it('shows Make Snip in the written single view and all three empty states', async () => {
    const written = makeDetail('DEMO-201', 'Written card', false)
    const row: QueueCard = {
      ...SAMPLE_QUEUE.cards[0]!,
      id: 'DEMO-201',
      title: 'Written card',
      group: 'needs_input',
      hasClip: false,
      topic: null,
      reviewCycleId: written.reviewCycleId,
      resultVersion: written.resultVersion,
      packetVersion: written.packetVersion,
    }
    const queue: QueueAnswer = {
      ...SAMPLE_QUEUE,
      sample: false,
      liveActionsEnabled: true,
      liveActionsNotice: null,
      topics: [],
      cards: [row],
      counts: { needs: 1, recommended: 0, gathering: 0 },
    }
    const client = new BulkTestClient(queue, { 'DEMO-201': written })
    const { unmount } = render(<TinSnipsApp client={client} />)

    expect(await screen.findByText('DEMO-201 · Written review')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: /^Bulk/ }))
    // Empty Bulk state offers Review individual cards without saying Bulk review complete before accepting.
    expect(await screen.findByText('Nothing to accept right now')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Review individual cards' }))

    // Written card in Individual shows Written review and Make Snip inside detail view.
    expect(screen.getByText('DEMO-201 · Written review')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Written card/ }))
    const dialog = await screen.findByRole('dialog', { name: 'Written card' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Make Snip' }))
    expect(screen.queryByRole('dialog')).toBeNull()

    // Individual is now empty, Preparing has 1 card.
    expect(screen.getByText('No individual reviews waiting')).toBeInTheDocument()
    expect(screen.getByText('Making 1 Snip…')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'View' }))
    expect(screen.getByRole('button', { name: /Written card/ })).toBeDisabled()
    expect(screen.getByText('DEMO-201 · Preparing…')).toBeInTheDocument()

    // Empty Preparing state when cleared.
    unmount()
    localStorage.clear()
    const emptyClient = new BulkTestClient({ ...queue, cards: [], counts: { needs: 0, recommended: 0, gathering: 0 } }, {})
    render(<TinSnipsApp client={emptyClient} />)
    fireEvent.click(await screen.findByRole('button', { name: /Preparing 0/ }))
    expect(screen.getByText('No Snips in progress')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Back to bulk' })).toBeInTheDocument()
  })

  it('shows Preparing immediately on Make Snip and reverts with notice and Retry if saving fails (Part B)', async () => {
    const c1 = topicCard('DEMO-301', 'Reverted snip card')
    const queue: QueueAnswer = {
      ...SAMPLE_QUEUE,
      snapshotId: 'snap-snip-fail',
      sample: false,
      liveActionsEnabled: true,
      liveActionsNotice: null,
      counts: { needs: 0, recommended: 0, gathering: 1 },
      cards: [queueRowFromTopic(c1, 'Fleet portal')],
      topics: [{ name: 'Fleet portal', cards: [c1] }],
    }
    const client = new BulkTestClient(queue, { 'DEMO-301': makeDetail('DEMO-301', c1.line) })
    client.autoMakeSnip = false
    render(<TinSnipsApp client={client} />)

    expect(await screen.findByText('Reverted snip card')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Make Snip' }))

    // Immediately moves to Preparing before server responds.
    expect(client.snipCalls).toHaveLength(1)
    expect(screen.queryByText('Reverted snip card')).toBeNull()
    expect(screen.getByRole('button', { name: /Preparing 1/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Bulk 0/ })).toBeInTheDocument()

    // Failing to save sends the card back to its topic with a notice and Retry.
    await act(async () => { client.snipCalls[0]!.reject(new Error('Network error')) })
    expect(screen.getByText('DEMO-301 didn’t save')).toBeInTheDocument()
    expect(screen.getByText('Reverted snip card')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Preparing 0/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Bulk 1/ })).toBeInTheDocument()

    // Retry reuses the same operation ID and moves it cleanly to Preparing on success.
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(client.snipCalls).toHaveLength(2)
    expect(client.snipCalls[1]!.input.operationId).toBe(client.snipCalls[0]!.input.operationId)
    await act(async () => { client.snipCalls[1]!.resolve({ state: 'preparing' }) })
    expect(screen.queryByText('DEMO-301 didn’t save')).toBeNull()
    expect(screen.getByRole('button', { name: /Preparing 1/ })).toBeInTheDocument()
  })
})
