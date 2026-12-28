import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TINSNIPS_API_FIXTURE_V1 } from '../../src/shared/tinsnipsApi.fixture'
import type { ApproveIntent, ApproveItem, ApproveProgress, MakeSnipInput, SkipInput, TinSnipsClient } from '../../src/tinsnips/review/client'
import { mapCardAnswer } from '../../src/tinsnips/review/mapAnswer'
import { TinSnipsApp } from '../../src/tinsnips/review/TinSnipsApp'
import type { CardAnswer, CardDetail, CardReceipt, QueueAnswer, QueueCard, TopicCard } from '../../src/tinsnips/review/types'
import { SAMPLE_QUEUE } from './sampleClient'

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  sessionStorage.clear()
  localStorage.clear()
})

function makeDetail(id: string, title: string): CardDetail {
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
  return detail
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
    packetVersion: `pkt-${id}-1`,
    textVersion: `txt-${id}-1`,
    resultVersion: `res-${id}-1`,
    commentMarks: [],
    liveActionAllowed: true,
    ...overrides,
  }
}

class PartETestClient implements TinSnipsClient {
  readonly sample = false
  constructor(private queue: QueueAnswer, private readonly details: Record<string, CardDetail> = {}) {}

  setQueue(next: QueueAnswer) {
    this.queue = next
  }

  async loadQueue(): Promise<QueueAnswer> {
    return structuredClone(this.queue)
  }

  async loadCard(cardId: string): Promise<CardAnswer> {
    const { snapshotId, sample, liveActionsEnabled } = this.queue
    return { snapshotId, sample, liveActionsEnabled, card: structuredClone(this.details[cardId] ?? makeDetail(cardId, cardId)) }
  }

  async skip(input: SkipInput): Promise<CardReceipt> {
    return { id: input.cardId, title: input.cardId, destination: null, result: 'skipped', reason: null, receipt: `skip-${input.operationId}` }
  }

  async restoreSkip(): Promise<void> {}

  async approve(items: ApproveItem[], _snapshotId: string, intent: ApproveIntent, _purpose: 'single' | 'batch' | 'topic', _onProgress?: (progress: ApproveProgress) => void): Promise<CardReceipt[]> {
    const ids = new Set(items.map(i => i.id))
    this.queue = {
      ...this.queue,
      topics: this.queue.topics.map(g => ({ ...g, cards: g.cards.filter(c => !ids.has(c.id)) })).filter(g => g.cards.length > 0),
      cards: this.queue.cards.filter(c => !ids.has(c.id)),
    }
    return items.map(item => ({ id: item.id, title: item.id, destination: item.destination, result: 'accepted', reason: null, receipt: `op-${intent.approveOperationId}-${item.id}` }))
  }

  async makeSnip(input: MakeSnipInput): Promise<{ state: 'preparing' | 'ready'; operationId: string }> {
    return { state: 'preparing', operationId: input.operationId }
  }
}

describe('Last pass Part E start-page layout and completion state (E3-E4)', () => {
  it('E3: renders fallback Retry in the bottom footer row inside the card with dedicated retry class (never negative-margin snip class)', async () => {
    const fallbackCard = makeRow('DEMO-970', 'Sample bell on card', {
      snipState: 'fallback',
      fallbackLine: 'A clip could not be made for this change.',
    })
    const queue: QueueAnswer = {
      ...SAMPLE_QUEUE,
      snapshotId: 'snap-e3',
      sample: false,
      liveActionsEnabled: true,
      liveActionsNotice: null,
      topics: [],
      cards: [fallbackCard],
      counts: { needs: 1, recommended: 0, gathering: 0 },
    }
    render(<TinSnipsApp client={new PartETestClient(queue)} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    const fallbackMsg = await screen.findByText('A clip could not be made for this change.')
    const article = fallbackMsg.closest('article')!
    const retryBar = fallbackMsg.closest('.base.retry-bar')!
    expect(retryBar).toBeTruthy()
    const retryBtn = within(retryBar as HTMLElement).getByRole('button', { name: 'Retry' })
    expect(retryBtn).toHaveClass('retry')
    expect(retryBtn).not.toHaveClass('snip')
    expect(article.contains(retryBtn)).toBe(true)
    // Open button does not swallow the Retry bar
    const topBtn = article.querySelector('button.top')!
    expect(topBtn.contains(retryBtn)).toBe(false)
  })

  it('E4: keeps Bulk review complete across post-accept refreshes and reloads, resets when a new bulk card arrives or when reopened', async () => {
    const tCard: TopicCard = {
      id: 'DEMO-971',
      title: 'Accept final bulk item',
      line: 'Accept final bulk item',
      destination: 'Done',
      cardUrl: 'https://example.test/browse/DEMO-971',
      liveActionAllowed: true,
      reviewCycleId: 'rc-971',
      packetVersion: 'pkt-971',
      textVersion: 'txt-971',
      resultVersion: 'res-971',
      commentMarks: [],
    }
    const emptyQueue: QueueAnswer = {
      ...SAMPLE_QUEUE,
      snapshotId: 'snap-e4-empty',
      sample: false,
      liveActionsEnabled: true,
      liveActionsNotice: null,
      topics: [],
      cards: [],
      counts: { needs: 0, recommended: 0, gathering: 0 },
    }
    const topicQueue: QueueAnswer = {
      ...emptyQueue,
      snapshotId: 'snap-e4-topic',
      topics: [{ name: 'Sample lamps', cards: [tCard] }],
    }
    const client = new PartETestClient(topicQueue)
    const { unmount } = render(<TinSnipsApp client={client} />)

    fireEvent.click(await screen.findByRole('button', { name: 'Accept 1 card' }))
    expect(await screen.findByText('Bulk review complete')).toBeInTheDocument()

    // Even after a subsequent empty queue refresh seconds later, Bulk review complete remains
    await act(async () => {
      client.setQueue({ ...emptyQueue, snapshotId: 'snap-e4-later', refreshing: false })
      fireEvent.click(screen.getByRole('button', { name: /^Individual/ }))
      fireEvent.click(screen.getByRole('button', { name: /^Bulk/ }))
    })
    expect(screen.getByText('Bulk review complete')).toBeInTheDocument()

    // Same-tab reload preserves Bulk review complete
    unmount()
    vi.spyOn(performance, 'getEntriesByType').mockReturnValue([{ type: 'reload' } as unknown as PerformanceEntry])
    const reloadView = render(<TinSnipsApp client={client} />)
    expect(await screen.findByText('Bulk review complete')).toBeInTheDocument()
    reloadView.unmount()

    // Opening the page fresh (navigate, not reload) clears back to Nothing to accept right now
    vi.restoreAllMocks()
    const freshView = render(<TinSnipsApp client={client} />)
    expect(await screen.findByText('Nothing to accept right now')).toBeInTheDocument()
    freshView.unmount()

    // New arrival after Bulk review complete clears completion state so later empty shows Nothing to accept right now
    const tCard2: TopicCard = { ...tCard, id: 'DEMO-972', line: 'Newly arrived bulk card', title: 'Newly arrived bulk card' }
    let refreshStep = 0
    const arrivalClient = new PartETestClient(topicQueue)
    arrivalClient.loadQueue = async () => {
      refreshStep++
      if (refreshStep === 1) return structuredClone(topicQueue)
      if (refreshStep === 2) return { ...emptyQueue, snapshotId: 'snap-empty-while-failed', refreshing: false }
      return { ...emptyQueue, snapshotId: 'snap-arrived', refreshing: false, topics: [{ name: 'Sample lamps', cards: [tCard2] }] }
    }
    arrivalClient.approve = async () => {
      throw new Error('temporary network drop')
    }
    render(<TinSnipsApp client={arrivalClient} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Accept 1 card' }))
    expect(await screen.findByText('Bulk review complete')).toBeInTheDocument()
    const retrySaveBtn = await screen.findByRole('button', { name: 'Try again' })
    arrivalClient.approve = async (items, _s, intent) =>
      items.map(i => ({ id: i.id, title: i.id, destination: 'Done', result: 'accepted', reason: null, receipt: intent.approveOperationId }))
    fireEvent.click(retrySaveBtn)
    // Refresh brings in DEMO-972; expand topic, Make Snip removes DEMO-972 without accepting it -> Bulk shows Nothing to accept right now
    const topicToggle = await screen.findByRole('button', { name: /Sample lamps/ })
    if (topicToggle.getAttribute('aria-expanded') === 'false') fireEvent.click(topicToggle)
    expect(await screen.findByText('Newly arrived bulk card')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Make Snip' }))
    expect(await screen.findByText('Nothing to accept right now')).toBeInTheDocument()
  })

  it('E5: visual card without clip shows mint Verified result, hides missing-narration/numbers/filename behind more, and shows short review line under title; fallback Retry stays', async () => {
    const baseDetail = makeDetail('DEMO-980', 'Sample lamp follows the door')
    const shortLine = 'The indicator light turns green when the switch opens and off when it closes.'
    const visualNoClip: CardDetail = {
      ...baseDetail,
      line: shortLine,
      topicName: 'Sample lamps',
      ownerNote: null,
      voiceNotice: 'Spoken narration is unavailable. Captions remain.',
      recordings: [
        { src: '/api/tinsnips/media/DEMO-980/m-cur', label: 'door-cur.mp4' },
        { src: '/api/tinsnips/media/DEMO-980/m-old-1', label: 'door-old-1.mp4' },
        { src: '/api/tinsnips/media/DEMO-980/m-old-2', label: 'door-old-2.mp4' },
      ],
      media: {
        kind: 'video',
        originalSrc: '/api/tinsnips/media/DEMO-980/m-cur',
        clipSrc: null,
        label: 'door-cur.mp4',
        caption: null,
        sourceState: 'available',
        sourceNote: null,
        chapterUnavailable: false,
      },
      chapters: [],
      finding: {
        ...baseDetail.finding,
        form: 'recommend',
        observation: 'The recording for rev-cur independently confirms the long finding.',
      },
    }
    const visualRow = makeRow('DEMO-980', 'Sample lamp follows the door', {
      topicName: 'Sample lamps',
      line: shortLine,
      hasClip: false,
      snipState: null,
    })

    const fallbackCardLine = 'Fallback check verified the earlier capture.'
    const fallbackRow = makeRow('DEMO-981', 'Sample fallback visual card', {
      topicName: 'Sample lamps',
      line: fallbackCardLine,
      hasClip: false,
      snipState: 'fallback',
      fallbackLine: 'A clip could not be made for this change.',
    })
    const fallbackDetail: CardDetail = {
      ...visualNoClip,
      id: 'DEMO-981',
      title: 'Sample fallback visual card',
      line: fallbackCardLine,
      snipState: 'fallback',
      fallbackLine: 'A clip could not be made for this change.',
    }

    const twoRecLine = 'Two recordings match the updated switch state.'
    const visualTwoRecs: CardDetail = {
      ...visualNoClip,
      id: 'DEMO-982',
      title: 'Sample two-recording visual card',
      line: twoRecLine,
      recordings: [
        { src: '/api/tinsnips/media/DEMO-982/m-cur', label: 'door-cur.mp4' },
        { src: '/api/tinsnips/media/DEMO-982/m-old', label: 'door-old.mp4' },
      ],
      media: {
        ...visualNoClip.media,
        originalSrc: '/api/tinsnips/media/DEMO-982/m-cur',
      },
    }
    const visualTwoRow = makeRow('DEMO-982', 'Sample two-recording visual card', {
      topicName: 'Sample lamps',
      line: twoRecLine,
      hasClip: false,
      snipState: null,
    })

    const queue: QueueAnswer = {
      ...SAMPLE_QUEUE,
      snapshotId: 'snap-e5',
      sample: false,
      liveActionsEnabled: true,
      liveActionsNotice: null,
      topics: [],
      cards: [visualRow, visualTwoRow, fallbackRow],
      counts: { needs: 3, recommended: 0, gathering: 0 },
    }
    render(<TinSnipsApp client={new PartETestClient(queue, { 'DEMO-980': visualNoClip, 'DEMO-981': fallbackDetail, 'DEMO-982': visualTwoRecs })} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))

    // Fallback row in Individual keeps known line + Retry inside bottom bar
    const fallbackMsg = await screen.findByText('A clip could not be made for this change.')
    expect(within(fallbackMsg.closest('article')!).getByRole('button', { name: 'Retry' })).toBeInTheDocument()

    // Open visual card with no clip yet -> uses card.line consistently as title and keeps finding sentence below
    fireEvent.click(screen.getByRole('button', { name: new RegExp(shortLine) }))
    const dialog = await screen.findByRole('dialog', { name: shortLine })
    const visual = dialog.querySelector('#visual') as HTMLElement

    expect(dialog.querySelector('video')).toHaveAttribute('src', '/api/tinsnips/media/DEMO-980/m-cur')
    const badge = within(visual).getByText('Verified result')
    expect(badge).toHaveClass('mint')
    expect(within(visual).queryByText('Recording')).toBeNull()
    expect(dialog).not.toHaveTextContent('Spoken narration is unavailable. Captions remain.')
    expect(within(visual).queryByRole('button', { name: '1 of 3' })).toBeNull()
    expect(within(dialog).queryByText('door-cur.mp4')).toBeNull()

    expect(within(dialog).getByRole('heading', { name: shortLine })).toBeVisible()
    expect(dialog.querySelector('.lead')?.textContent).toBe('The recording for rev-cur independently confirms the long finding.')

    // Original files (switcher + filename) live behind "more"
    fireEvent.click(within(dialog).getByText('more'))
    expect(within(dialog).getByRole('button', { name: '1 of 3' })).toBeVisible()
    expect(within(dialog).getByText('door-cur.mp4')).toBeVisible()

    // Open two-recording visual card -> door-cur.mp4 & door-old.mp4 hidden behind "more"
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
    fireEvent.click(screen.getByRole('button', { name: new RegExp(twoRecLine) }))
    const twoDialog = await screen.findByRole('dialog', { name: twoRecLine })
    expect(twoDialog.querySelector('video')).toHaveAttribute('src', '/api/tinsnips/media/DEMO-982/m-cur')
    expect(within(twoDialog).queryByRole('button', { name: 'door-old.mp4' })).toBeNull()
    fireEvent.click(within(twoDialog).getByText('more'))
    expect(within(twoDialog).getByRole('button', { name: 'door-old.mp4' })).toBeVisible()

    // Open fallback visual card -> keeps plain result sentence in lead and puts clip note below
    fireEvent.click(within(twoDialog).getByRole('button', { name: 'Close' }))
    fireEvent.click(screen.getByRole('button', { name: new RegExp(fallbackCardLine) }))
    const fallbackDialog = await screen.findByRole('dialog', { name: fallbackCardLine })
    expect(fallbackDialog.querySelector('.lead')?.textContent).toBe('The recording for rev-cur independently confirms the long finding.')
    expect(fallbackDialog.querySelector('.subtitle.fallback-line')?.textContent).toBe('A clip could not be made for this change.')
  })
})
