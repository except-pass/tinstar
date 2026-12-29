import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TINSNIPS_API_FIXTURE_V1 } from '../../src/shared/tinsnipsApi.fixture'
import { type ApproveIntent, type ApproveItem, type ApproveProgress, type MakeSnipInput, type TinSnipsClient } from '../../src/tinsnips/review/client'
import { mapCardAnswer } from '../../src/tinsnips/review/mapAnswer'
import { TinSnipsApp } from '../../src/tinsnips/review/TinSnipsApp'
import type { CardAnswer, CardDetail, CardReceipt, QueueAnswer, QueueCard, TopicCard, TopicGroup } from '../../src/tinsnips/review/types'
import { SAMPLE_QUEUE } from './sampleClient'
import { afterDoubleTap } from './taps'

afterEach(() => {
  vi.restoreAllMocks()
  localStorage.clear()
  sessionStorage.clear()
})

function makeClipCard(id: string, title: string, preparedTitle: string | null = title): { row: QueueCard; detail: CardDetail } {
  const base = TINSNIPS_API_FIXTURE_V1.cards.find(c => c.packet.card_key === 'DEMO-202')!
  const cloned = structuredClone(base)
  cloned.packet.card_key = id
  cloned.packet.card_title = title
  cloned.packet.packet_version = `pkt-${id}-1`
  cloned.packet.review_cycle_id = `rc-${id}`
  const detail = {
    ...mapCardAnswer(cloned).card,
    id,
    title,
    preparedTitle,
    destination: 'Done',
    batchEligible: false,
    packetVersion: `pkt-${id}-1`,
    reviewCycleId: `rc-${id}`,
  }
  const row: QueueCard = {
    id,
    area: 'Queue',
    title,
    preparedTitle,
    group: 'needs_input',
    cardUrl: `https://example.test/browse/${id}`,
    readReason: null,
    held: false,
    commentMarks: detail.commentMarks,
    evidenceRequested: false,
    destination: 'Done',
    batchEligible: false,
    poster: null,
    textVersion: detail.textVersion,
    resultVersion: detail.resultVersion,
    verdictAt: detail.verdictAt ?? null,
    ownerQuestion: null,
    reviewCycleId: detail.reviewCycleId,
    packetVersion: detail.packetVersion,
    liveActionAllowed: true,
    hasClip: true,
    snipState: 'ready',
  }
  return { row, detail }
}

function makeTopicCard(id: string, line: string): TopicCard {
  return {
    id,
    title: line,
    line,
    destination: 'Done',
    cardUrl: `https://example.test/browse/${id}`,
    liveActionAllowed: true,
    reviewCycleId: `rc-${id}`,
    packetVersion: `pkt-${id}-1`,
    textVersion: line,
    resultVersion: `res-${id}-1`,
    commentMarks: [{ id: 'c1', at: '2026-12-26T10:00:00Z', hash: `h-${id}` }],
    verdictAt: '2026-12-26T10:05:00Z',
    ownerQuestion: null,
    purpose: 'topic',
  }
}

class Pass4Client implements TinSnipsClient {
  readonly sample = false
  queue: QueueAnswer
  details: Record<string, CardDetail>
  approvals: Array<{ items: ApproveItem[]; resolve: (r: CardReceipt[]) => void }> = []
  snips: MakeSnipInput[] = []
  snipFailNext = false

  constructor(queue: QueueAnswer, details: Record<string, CardDetail>) {
    this.queue = queue
    this.details = details
  }

  async loadQueue(): Promise<QueueAnswer> {
    return this.queue
  }

  async loadCard(cardId: string): Promise<CardAnswer> {
    const card = this.details[cardId]
    if (!card) throw new Error(`Missing card ${cardId}`)
    return { snapshotId: this.queue.snapshotId, sample: false, liveActionsEnabled: true, card }
  }

  async reviewCard(): Promise<CardAnswer> {
    throw new Error('not used')
  }

  async restoreSkip(): Promise<void> {}

  async approve(
    items: ApproveItem[],
    _snapshotId: string,
    _intent: ApproveIntent,
    _purpose: 'single' | 'batch' | 'topic',
    _onProgress?: (progress: ApproveProgress) => void,
  ): Promise<CardReceipt[]> {
    return new Promise(resolve => {
      this.approvals.push({ items, resolve })
    })
  }

  async skip(input: { cardId: string }): Promise<CardReceipt> {
    return { id: input.cardId, title: input.cardId, destination: 'Skipped', result: 'skipped', reason: null, receipt: null }
  }

  async makeSnip(input: MakeSnipInput) {
    if (this.snipFailNext) {
      this.snipFailNext = false
      throw new Error('Save failed')
    }
    this.snips.push(input)
    return { cardKey: input.cardId, state: 'preparing' as const }
  }

  async followOperation() {
    return null
  }
}

describe('Pass 4 playback autoplay, sound memory, and AC-05 flow', () => {
  it.each(['Accept card', 'Skip'])('autoplays subsequent clips after %s with the remembered sound choice', async action => {
    const c1 = makeClipCard('DEMO-901', 'First clip card')
    const c2 = makeClipCard('DEMO-902', 'Second clip card')
    const c3 = makeClipCard('DEMO-903', 'Third clip card')
    const queue: QueueAnswer = {
      ...SAMPLE_QUEUE,
      snapshotId: 'snap-play',
      sample: false,
      liveActionsEnabled: true,
      liveActionsNotice: null,
      topics: [],
      cards: [c1.row, c2.row, c3.row],
      counts: { needs: 3, recommended: 0, gathering: 0 },
    }
    const client = new Pass4Client(queue, { 'DEMO-901': c1.detail, 'DEMO-902': c2.detail, 'DEMO-903': c3.detail })
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (this: HTMLMediaElement) {
      this.dispatchEvent(new Event('play'))
      return Promise.resolve()
    })

    const first = render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(screen.getByRole('button', { name: /First clip card/ }))

    // Card 1 opens paused without calling video.play() until owner taps Play
    await screen.findByRole('dialog', { name: 'First clip card' })
    expect(playSpy).not.toHaveBeenCalled()

    const playBtn = screen.getByRole('button', { name: 'Play clip with sound' })
    fireEvent.click(playBtn)
    expect(playSpy).toHaveBeenCalledTimes(1)

    // User toggles mute on video -> stored on device
    const video1 = document.querySelector('video')!
    video1.muted = true
    fireEvent(video1, new Event('volumechange'))
    expect(localStorage.getItem('tinsnips.soundMuted')).toBe('1')

    // Advancing to Card 2 autoplays automatically with remembered muted=true
    fireEvent.click(screen.getByRole('button', { name: action }))
    expect(screen.getByRole('dialog', { name: 'Second clip card' })).toBeVisible()
    if (action === 'Accept card') expect(client.approvals).toHaveLength(1)
    await waitFor(() => expect(playSpy).toHaveBeenCalledTimes(2))
    const video2 = document.querySelector('video')!
    expect(video2.muted).toBe(true)
    const caption = document.querySelector('.caption-room')!.textContent
    expect(caption).toBeTruthy()
    video2.currentTime = 1000
    fireEvent.timeUpdate(video2)
    fireEvent.ended(video2)
    expect(document.querySelector('.caption-room')!.textContent).toBe(caption)
    fireEvent.click(screen.getByRole('button', { name: 'Play clip with sound' }))
    expect(playSpy).toHaveBeenCalledTimes(3)

    // Closing back to Queue resets session autoplay, while keeping persisted muted choice across reload
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    first.unmount()

    playSpy.mockClear()
    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(screen.getByRole('button', { name: /Third clip card/ }))
    await screen.findByRole('dialog', { name: 'Third clip card' })
    expect(playSpy).not.toHaveBeenCalled()
    expect((document.querySelector('video')!).muted).toBe(true)
  })

  it('waits for the server estimate and keeps the step visible when overdue', async () => {
    const now = new Date(2026, 11, 27, 14, 15).getTime()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    const topic = makeTopicCard('DEMO-918', 'Reserve shows percent')
    const client = new Pass4Client({
      ...SAMPLE_QUEUE, sample: false, manualSnips: true, liveActionsEnabled: true, liveActionsNotice: null,
      cards: [], topics: [{ name: 'Reserve', cards: [topic] }],
    }, {})
    vi.spyOn(client, 'makeSnip').mockImplementation(() => new Promise(() => {}))
    const view = render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Make Snip' }))
    expect(screen.getByText('Making 1 Snip: Waiting to start.')).toBeVisible()
    view.unmount()
    localStorage.clear()
    client.queue = {
      ...client.queue, topics: [], cards: [{
        ...makeClipCard(topic.id, topic.line, null).row, group: 'gathering', hasClip: false,
        snipState: 'preparing', snipStep: 'Writing and filming', snipReadyAt: new Date(now + 31 * 60_000).toISOString(),
      }],
    }
    const reload = render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Preparing\s*1$/ }))
    const time = new Date(now + 31 * 60_000).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
    expect(screen.getByText(`${topic.id} · Writing and filming. Ready about ${time}.`)).toBeVisible()
    clock.mockReturnValue(now + 32 * 60_000)
    reload.rerender(<TinSnipsApp client={client} />)
    expect(screen.getByText(`${topic.id} · Writing and filming. Taking longer than usual.`)).toBeVisible()
  })

  it('shows only the time for automatic makes alongside a remake with only a step', async () => {
    const client = new Pass4Client({
      ...SAMPLE_QUEUE, sample: false, manualSnips: false, topics: [],
      cards: [{
        ...makeClipCard('DEMO-919', 'Automatic', null).row, group: 'gathering', hasClip: false,
        snipState: 'preparing', snipReadyAt: new Date(Date.now() + 240_000).toISOString(),
      }],
      pendingRemakes: [{ id: 'DEMO-920', requestId: 'request', snipStep: 'Last check' }],
    }, {})
    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Bulk\s*0$/ }))
    expect(await screen.findByText(/Making 2 Snips: DEMO-919 · Ready about .* DEMO-920 · Last check\.$/)).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: /^Preparing\s*2$/ }))
    expect(screen.getByText(/^DEMO-919 · Ready about/)).toBeVisible()
    expect(screen.getByText('DEMO-920 · Last check.')).toBeVisible()
  })

  it('refreshes a remake step in the notice and Preparing after the card leaves review', async () => {
    const remake = { id: 'card', requestId: 'request', snipReadyAt: new Date(Date.now() + 240_000).toISOString() }
    const client = new Pass4Client({
      ...SAMPLE_QUEUE, sample: false, cards: [], topics: [], pendingRemakes: [remake],
    }, {})
    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Bulk\s*0$/ }))
    expect(await screen.findByText(/Making 1 Snip: Waiting to start. Ready about/)).toBeVisible()
    client.queue = { ...client.queue, pendingRemakes: [{ ...remake, snipStep: 'Last check' }] }
    fireEvent(document, new Event('visibilitychange'))
    expect(await screen.findByText(/Making 1 Snip: Last check. Ready about/)).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: /^Preparing\s*1$/ }))
    expect(screen.getByText(/card · Last check. Ready about/)).toBeVisible()
  })

  it('AC-05: 3 topics, 4 checked -> uncheck 1, Make Snip 1, Accept 2 once -> next topic opens -> unchecked/Preparing/Narrated/fallback', async () => {
    const t1Cards = [
      makeTopicCard('DEMO-911', 'Filter order stays saved.'),
      makeTopicCard('DEMO-912', 'Empty banner aligns with list.'),
      makeTopicCard('DEMO-913', 'Unchecked card goes to single look.'),
      makeTopicCard('DEMO-914', 'Make Snip leaves every topic batch.'),
    ]
    const topics: TopicGroup[] = [
      { name: 'Fleet portal', cards: t1Cards },
      { name: 'Guardian firmware', cards: [makeTopicCard('DEMO-915', 'Relay threshold keeps value.')] },
      { name: 'Installer app', cards: [makeTopicCard('DEMO-916', 'Pairing sheet closes cleanly.')] },
    ]
    const detail913 = makeClipCard('DEMO-913', 'Unchecked card goes to single look.', null).detail
    detail913.media.clipSrc = null
    detail913.chapters = []
    const detail914 = makeClipCard('DEMO-914', 'Make Snip leaves every topic batch.').detail
    const client = new Pass4Client(
      { ...SAMPLE_QUEUE, snapshotId: 'snap-ac05', sample: false, liveActionsEnabled: true, liveActionsNotice: null, topics, cards: [], counts: { needs: 0, recommended: 0, gathering: 0 } },
      { 'DEMO-913': detail913, 'DEMO-914': detail914 },
    )

    const view = render(<TinSnipsApp client={client} />)
    expect(await screen.findByRole('button', { name: 'Accept 4 cards' })).toBeEnabled()

    // Uncheck 1 card -> Accept 3 cards
    fireEvent.click(screen.getByRole('checkbox', { name: 'Unchecked card goes to single look.' }))
    expect(screen.getByRole('button', { name: 'Accept 3 cards' })).toBeEnabled()

    // Make Snip failure & Retry (and duplicate guard -> only 1 Make Snip sent)
    client.snipFailNext = true
    const snipButtons = screen.getAllByRole('button', { name: 'Make Snip' })
    fireEvent.click(snipButtons[3]!)
    expect(await screen.findByText('DEMO-914 didn’t save')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Accept 3 cards' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(client.snips).toHaveLength(1))
    expect(screen.getByRole('button', { name: 'Accept 2 cards' })).toBeInTheDocument()
    expect(screen.getByText('Making 1 Snip…')).toBeInTheDocument()

    // Accept remaining 2 checked cards -> Guardian firmware opens immediately; only DEMO-911 and DEMO-912 are sent
    fireEvent.click(screen.getByRole('button', { name: 'Accept 2 cards' }))
    expect(client.approvals).toHaveLength(1)
    expect(client.approvals[0]!.items.map(i => i.id)).toEqual(['DEMO-911', 'DEMO-912'])
    expect(screen.getByRole('button', { name: /Guardian firmware/ })).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('button', { name: 'Accept 1 card' })).toBeInTheDocument()

    // Individual has DEMO-913 (Written review), Preparing has DEMO-914 (survives reload)
    fireEvent.click(screen.getByRole('button', { name: /^Individual/ }))
    expect(screen.getByText('Unchecked card goes to single look.')).toBeInTheDocument()
    expect(screen.getByText(/DEMO-913 · Written review/)).toBeInTheDocument()

    view.unmount()
    // Clip finishes on server for DEMO-914 -> moves from Preparing to Individual Narrated Snip automatically
    afterDoubleTap()
    client.queue = {
      ...client.queue,
      topics: topics.map(g => g.name === 'Fleet portal' ? { ...g, cards: [t1Cards[2]!, t1Cards[3]!] } : g),
      cards: [{
        ...makeClipCard('DEMO-914', 'Make Snip leaves every topic batch.').row,
        snipState: 'ready',
        hasClip: true,
      }],
    }
    await act(async () => {
      render(<TinSnipsApp client={client} />)
      await Promise.resolve()
    })
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    expect(await screen.findByText(/DEMO-914 · Narrated Snip/)).toBeInTheDocument()
  })

  it('repairs 7, a, b, c: preserves title with fallbackLine, persists active tab across reload, shows sent-back once, and prefetches ahead on load and Skip', async () => {
    const base920 = makeClipCard('DEMO-920', 'Card with written fallback')
    const c1: CardDetail = {
      ...base920.detail,
      preparedTitle: null,
      fallbackLine: 'There is no recording of this change.',
      media: { ...base920.detail.media, kind: 'none', sourceState: 'missing', clipSrc: null, originalSrc: null },
      chapters: [],
    }
    const r1 = {
      ...base920.row,
      preparedTitle: null,
      fallbackLine: 'There is no recording of this change.',
      hasClip: false,
      snipState: 'fallback' as const,
    }
    const c2 = makeClipCard('DEMO-921', 'Second waiting card')
    const c3 = makeClipCard('DEMO-922', 'Third prefetched on Skip')
    const queue: QueueAnswer = {
      ...SAMPLE_QUEUE,
      snapshotId: 'snap-ab7',
      sample: false,
      liveActionsEnabled: true,
      liveActionsNotice: null,
      topics: [],
      cards: [r1, c2.row, c3.row],
      counts: { needs: 3, recommended: 0, gathering: 0 },
    }
    const cardFetches: string[] = []
    class TrackingClient extends Pass4Client {
      override async loadCard(id: string) {
        cardFetches.push(id)
        return super.loadCard(id)
      }
    }
    const client = new TrackingClient(queue, { 'DEMO-920': c1, 'DEMO-921': c2.detail, 'DEMO-922': c3.detail })
    const view1 = render(<TinSnipsApp client={client} />)

    // c: First two Individual cards are prefetched while Bulk tab is on screen
    await waitFor(() => {
      expect(cardFetches).toContain('DEMO-920')
      expect(cardFetches).toContain('DEMO-921')
    })

    // a & Point 7: Open Individual -> title AND fallbackLine shown cleanly -> reload stays on Individual
    fireEvent.click(screen.getByRole('button', { name: /^Individual/ }))
    expect(screen.getByText('Card with written fallback')).toBeInTheDocument()
    expect(screen.getByText('There is no recording of this change.')).toBeInTheDocument()

    view1.unmount()
    const view2 = render(<TinSnipsApp client={client} />)
    expect(await screen.findByText('Card with written fallback')).toBeInTheDocument()
    expect(screen.getByText('There is no recording of this change.')).toBeInTheDocument()

    // c: Open card 1 & click Skip -> starts prefetching card #3 immediately
    fireEvent.click(screen.getByRole('button', { name: /Card with written fallback/ }))
    await screen.findByRole('dialog', { name: 'Card with written fallback' })
    fireEvent.click(screen.getByRole('button', { name: 'Skip' }))
    await waitFor(() => expect(cardFetches).toContain('DEMO-922'))

    // b: Send back DEMO-921 shows receipt once, and a reload does not show it again
    await screen.findByRole('dialog', { name: 'Second waiting card' })
    fireEvent.click(screen.getAllByRole('button', { name: 'Send Back' }).at(-1)!)
    const box = await screen.findByRole('textbox')
    fireEvent.change(box, { target: { value: 'Needs clearer reproduction.' } })
    fireEvent.click(screen.getAllByRole('button', { name: 'Send Back' }).at(-1)!)
    expect(await screen.findByText('DEMO-921 sent back.')).toBeInTheDocument()

    view2.unmount()
    render(<TinSnipsApp client={client} />)
    await screen.findByRole('heading', { name: 'Review queue' })
    expect(screen.queryByText('DEMO-921 sent back.')).not.toBeInTheDocument()
  })
})
