import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TINSNIPS_API_FIXTURE_V1 } from '../../src/shared/tinsnipsApi.fixture'
import { mapCardAnswer } from '../../src/tinsnips/review/mapAnswer'
import { TinSnipsApp } from '../../src/tinsnips/review/TinSnipsApp'
import type { ApproveIntent, ApproveItem, ApproveProgress, MakeSnipInput, SkipInput, TinSnipsClient } from '../../src/tinsnips/review/client'
import type { CardAnswer, CardDetail, CardReceipt, QueueAnswer, QueueCard, TopicCard } from '../../src/tinsnips/review/types'

afterEach(() => {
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
    cardUrl: null,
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

function makeRow(id: string, title: string, overrides: Partial<QueueCard> = {}): QueueCard {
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
    ...overrides,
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
      liveActionsNotice: null,
      liveActionsEnabled: true,
      sample: false,
      refreshing: false,
      complete: true,
      takenAt: '2026-01-01T10:00:00Z',
      counts: { needs: 0, gathering: 0, recommended: 3 },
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
    const { snapshotId, sample, liveActionsEnabled } = this.queue
    return { snapshotId, sample, liveActionsEnabled, card: makeDetail(cardId, cardId) }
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
  it('offers Try again for an unreadable read receipt, then Retry saves once cleanly', async () => {
    const client = new UnreadRetryClient('The card could not be read. It stays on the list.')
    render(<TinSnipsApp client={client} />)

    const acceptBtn = await screen.findByRole('button', { name: /Accept 3 cards/i })
    await act(async () => {
      fireEvent.click(acceptBtn)
    })

    expect(await screen.findByText(/DEMO-803/i)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Look again' })).not.toBeInTheDocument()
    const retryBtn = screen.getByRole('button', { name: /Try again/i })
    expect(client.writes).toEqual(['DEMO-801', 'DEMO-802'])

    await act(async () => {
      fireEvent.click(retryBtn)
    })

    expect(await screen.findByText(/2 of 3 accepted|3 of 3 accepted/i)).toBeInTheDocument()
    expect(screen.queryByText(/DEMO-803/i)).not.toBeInTheDocument()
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

    expect(await screen.findByText('The card changed. It stays on the list.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Try again/i })).not.toBeInTheDocument()
    expect(client.writes).toEqual(['DEMO-801', 'DEMO-802'])
  })
})

describe('Part G4 background polling, visibility, and stale-clip single-card view', () => {
  it.each(['ready', 'fallback'] as const)(
    'moves Preparing card to Individual automatically every 5s when server answers %s without a tap',
    async finalState => {
      vi.useFakeTimers()
      let step = 0
      const prepRow: QueueCard = {
        ...makeRow('DEMO-810', 'Preparing clip card'),
        group: 'gathering',
        batchEligible: false,
        topic: null,
        snipState: 'preparing',
        hasClip: false,
      }
      const client = new UnreadRetryClient('')
      vi.spyOn(client, 'loadQueue').mockImplementation(async () => {
        step++
        const row: QueueCard = step === 1
          ? prepRow
          : {
            ...prepRow,
            group: 'needs_input',
            snipState: finalState,
            hasClip: finalState === 'ready',
            fallbackLine: finalState === 'fallback' ? 'Written fallback proof summary.' : null,
          }
        return {
          snapshotId: `snap-prep-${step}`,
          liveActionsNotice: null,
          liveActionsEnabled: true,
          sample: false,
          refreshing: false,
          complete: true,
          takenAt: '2026-01-01T10:00:00Z',
          counts: { needs: step === 1 ? 0 : 1, recommended: 0, gathering: step === 1 ? 1 : 0 },
          topics: [],
          cards: [row],
        }
      })

      render(<TinSnipsApp client={client} />)
      await act(async () => { await Promise.resolve() })
      expect(screen.getByRole('button', { name: /^Preparing\s*1$/i })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: /^Individual\s*0$/i })).toBeInTheDocument()

      await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
      expect(step).toBe(2)
      expect(screen.getByRole('button', { name: /^Preparing\s*0$/i })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: /^Individual\s*1$/i })).toBeInTheDocument()
    },
  )

  it.each([true, false])('pauses hidden reads and resumes without overlap (partial=%s)', async partial => {
    vi.useFakeTimers()
    let visible = 'hidden'
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visible as DocumentVisibilityState)

    let releaseSlowRead!: (value: QueueAnswer) => void
    let callNum = 0
    const baseQueue: QueueAnswer = {
      snapshotId: 'snap-vis-1',
      liveActionsNotice: null,
      liveActionsEnabled: true,
      sample: false,
      refreshing: false,
      complete: true,
      takenAt: '2026-01-01T10:00:00Z',
      counts: { needs: 0, recommended: 0, gathering: 0 },
      topics: [],
      cards: [],
    }
    const client = new UnreadRetryClient('')
    const loadSpy = vi.spyOn(client, 'loadQueue').mockImplementation(async () => {
      callNum++
      if (callNum === 1) return { ...baseQueue, snapshotId: 'snap-1', complete: !partial, topicsReading: partial ? { done: 0, total: 2 } : undefined }
      if (callNum === 2) return await new Promise<QueueAnswer>(resolve => { releaseSlowRead = resolve })
      if (callNum === 3) throw new Error('Transient background failure')
      return {
        ...baseQueue,
        snapshotId: 'snap-4',
        counts: { needs: 1, recommended: 0, gathering: 0 },
        cards: [makeRow('DEMO-812', 'Arrived quietly', { group: 'needs_input', topic: null, batchEligible: false })],
      }
    })

    render(<TinSnipsApp client={client} />)
    await act(async () => { await Promise.resolve() })
    expect(loadSpy).toHaveBeenCalledTimes(1)

    // Hidden: advancing well past 60s triggers no background read.
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000) })
    expect(loadSpy).toHaveBeenCalledTimes(1)

    // Become visible: triggers one slow read, and advancing another 65s does not start a concurrent second read.
    visible = 'visible'
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
      await Promise.resolve()
    })
    expect(loadSpy).toHaveBeenCalledTimes(2)

    await act(async () => { await vi.advanceTimersByTimeAsync(65_000) })
    expect(loadSpy).toHaveBeenCalledTimes(2)

    await act(async () => {
      releaseSlowRead({ ...baseQueue, snapshotId: 'snap-2' })
      await Promise.resolve()
    })
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000) })
    expect(loadSpy).toHaveBeenCalledTimes(3)
    expect(screen.getByText(/Could not refresh the list\./i)).toBeVisible()

    await act(async () => { await vi.advanceTimersByTimeAsync(3_000) })
    expect(loadSpy).toHaveBeenCalledTimes(4)
    expect(screen.queryByText(/Could not refresh the list\./i)).toBeNull()
    expect(screen.getByRole('button', { name: /^Individual\s*1$/i })).toBeInTheDocument()
  })

  it('preserves unticked cards, frozen open topic selection, and half-written Send Back reason across a background read', async () => {
    vi.useFakeTimers()
    let readCount = 0
    const prepCard: QueueCard = { ...makeRow('DEMO-820', 'Preparing sibling'), group: 'gathering', batchEligible: false, topic: null, snipState: 'preparing', hasClip: false }
    const indCard: QueueCard = { ...makeRow('DEMO-821', 'Open individual card'), group: 'needs_input', batchEligible: false, topic: null }
    const topic1 = makeTopicCard('DEMO-822', 'Topic card one')
    const topic2 = makeTopicCard('DEMO-823', 'Topic card two')
    const topicLate = makeTopicCard('DEMO-824', 'Late arriving topic card')

    const client = new UnreadRetryClient('')
    const detail821 = makeDetail('DEMO-821', 'Open individual card')
    detail821.packetVersion = indCard.packetVersion!
    detail821.textVersion = indCard.textVersion!
    detail821.resultVersion = indCard.resultVersion!
    detail821.reviewCycleId = indCard.reviewCycleId!
    detail821.verdictAt = indCard.verdictAt ?? null
    detail821.ownerQuestion = indCard.ownerQuestion ?? null
    vi.spyOn(client, 'loadCard').mockResolvedValue({ snapshotId: 'snap-bg-1', sample: false, liveActionsEnabled: true, card: detail821 })
    vi.spyOn(client, 'loadQueue').mockImplementation(async () => {
      readCount++
      return {
        snapshotId: `snap-bg-${readCount}`,
        liveActionsNotice: null,
        liveActionsEnabled: true,
        sample: false,
        refreshing: false,
        complete: true,
        takenAt: '2026-01-01T10:00:00Z',
        counts: { needs: 1, recommended: readCount === 1 ? 2 : 3, gathering: 1 },
        topics: [{
          name: 'Checkout',
          cards: readCount === 1 ? [topic1, topic2] : [topic1, topic2, topicLate],
        }],
        cards: [prepCard, indCard, makeRow('DEMO-822', 'Topic card one'), makeRow('DEMO-823', 'Topic card two'),
          ...(readCount > 1 ? [makeRow('DEMO-824', 'Late arriving topic card')] : [])],
      }
    })

    render(<TinSnipsApp client={client} />)
    await act(async () => { await Promise.resolve() })

    // Untick DEMO-823 -> count drops from 2 to 1.
    const secondCheckbox = screen.getByRole('checkbox', { name: /Topic card two/i })
    await act(async () => { fireEvent.click(secondCheckbox) })
    expect(screen.getByRole('button', { name: /Accept 1 card/i })).toBeInTheDocument()

    // Background 5s read brings DEMO-824 in Checkout, but open selection stays at 2 cards with 1 ticked.
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
    expect(readCount).toBe(2)
    expect(screen.getByRole('checkbox', { name: /Topic card two/i })).not.toBeChecked()
    expect(screen.getByRole('button', { name: /Accept 1 card/i })).toBeInTheDocument()
    expect(screen.queryByText('Late arriving topic card')).toBeNull()

    // Open Individual card and type a half-written Send Back note -> survives next background read.
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Individual/i })) })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Open individual card/i })) })
    await act(async () => { await Promise.resolve() })
    const detailDialog = screen.getByRole('dialog', { name: 'Open individual card' })
    await act(async () => { fireEvent.click(within(detailDialog).getByRole('button', { name: 'Send Back' })) })
    const sheet = screen.getByRole('dialog', { name: 'What should the team change?' })
    const textarea = within(sheet).getByRole('textbox')
    await act(async () => { fireEvent.change(textarea, { target: { value: 'Keep half-written draft' } }) })

    await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
    expect(readCount).toBe(3)
    expect(within(screen.getByRole('dialog', { name: 'What should the team change?' })).getByRole('textbox')).toHaveValue('Keep half-written draft')
  })

  it('never shows "This card is still being prepared." twice and renders stale-clip current card as written review with Make Snip and Accept', async () => {
    const client = new UnreadRetryClient('')
    const stillPrepDetail = makeDetail('DEMO-830', 'Still preparing detail')
    stillPrepDetail.preparedTitle = null
    stillPrepDetail.gathering = true
    stillPrepDetail.destination = null
    stillPrepDetail.ownerNote = null
    const prepRow: QueueCard = {
      ...makeRow('DEMO-830', 'Still preparing detail'),
      group: 'gathering',
      topic: null,
      destination: null,
      batchEligible: false,
      snipState: 'preparing',
      hasClip: false,
    }
    const currentAfterStaleClipRow: QueueCard = {
      ...makeRow('DEMO-831', 'Current check after old clip'),
      group: 'needs_input',
      topic: null,
      batchEligible: false,
      destination: 'Done',
      snipState: null,
      hasClip: false,
      fallbackLine: null,
    }
    const currentAfterStaleClipDetail = makeDetail('DEMO-831', 'Current check after old clip')
    currentAfterStaleClipDetail.preparedTitle = null
    currentAfterStaleClipDetail.stale = false
    currentAfterStaleClipDetail.gathering = false
    currentAfterStaleClipDetail.chapters = []
    currentAfterStaleClipDetail.fallbackLine = null
    currentAfterStaleClipDetail.destination = 'Done'

    vi.spyOn(client, 'loadQueue').mockResolvedValue({
      snapshotId: 'snap-single-g4',
      liveActionsNotice: null,
      liveActionsEnabled: true,
      sample: false,
      refreshing: false,
      complete: true,
      takenAt: '2026-01-01T10:00:00Z',
      counts: { needs: 1, recommended: 0, gathering: 1 },
      topics: [],
      cards: [prepRow, currentAfterStaleClipRow],
    })
    vi.spyOn(client, 'loadCard').mockImplementation(async id => ({
      snapshotId: 'snap-single-g4', sample: false, liveActionsEnabled: true,
      card: id === 'DEMO-830' ? stillPrepDetail : currentAfterStaleClipDetail,
    }))

    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/i }))
    const rowBtn = screen.getByRole('button', { name: /Current check after old clip/i })
    expect(within(rowBtn).getByText(/DEMO-831 · Written review/)).toBeInTheDocument()
    expect(within(rowBtn).queryByText(/Narrated Snip/)).toBeNull()

    fireEvent.click(rowBtn)
    const dialog = await screen.findByRole('dialog', { name: 'Current check after old clip' })
    expect(within(dialog).queryByText(/This card is still being prepared\./)).toBeNull()
    expect(within(dialog).queryByText(/The card has changed since this clip was made\./)).toBeNull()
    expect(within(dialog).getByRole('button', { name: /Make Snip/i })).toBeEnabled()
    expect(within(dialog).getByRole('button', { name: 'Accept card' })).toBeEnabled()
    expect(within(dialog).getByRole('button', { name: 'Send Back' })).toBeEnabled()
    expect(within(dialog).getByRole('button', { name: 'Skip' })).toBeEnabled()

    // Preparing message, when shown, appears at most once in the view.
    stillPrepDetail.gathering = true
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
    const qAnswer = await client.loadCard('DEMO-830')
    expect(qAnswer.card.gathering).toBe(true)
    // Open DEMO-830 directly by clicking accept-less Individual row with gathering=true
    const prepIndividual: QueueAnswer = {
      snapshotId: 'snap-prep-check',
      liveActionsNotice: null,
      liveActionsEnabled: true,
      sample: false,
      refreshing: false,
      complete: true,
      takenAt: '2026-01-01T10:00:00Z',
      counts: { needs: 1, recommended: 0, gathering: 0 },
      topics: [],
      cards: [{ ...makeRow('DEMO-830', 'Still preparing detail'), group: 'needs_input', topic: null, batchEligible: false, destination: null }],
    }
    cleanup()
    vi.spyOn(client, 'loadQueue').mockResolvedValue(prepIndividual)
    const app2 = render(<TinSnipsApp client={client} />)
    fireEvent.click(await app2.findByRole('button', { name: /^Individual/i }))
    fireEvent.click(app2.getByRole('button', { name: /Still preparing detail/i }))
    const prepDialog = await app2.findByRole('dialog', { name: 'Still preparing detail' })
    expect(within(prepDialog).getAllByText('This card is still being prepared.')).toHaveLength(1)
  })
})
