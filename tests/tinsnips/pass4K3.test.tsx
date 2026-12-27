import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TINSNIPS_API_FIXTURE_V1 } from '../../src/shared/tinsnipsApi.fixture'
import { UnknownOutcome, type ApproveIntent, type ApproveItem, type ApproveProgress, type SkipInput, type TinSnipsClient } from '../../src/tinsnips/review/client'
import { DetailView } from '../../src/tinsnips/review/DetailView'
import { mapCardAnswer } from '../../src/tinsnips/review/mapAnswer'
import {
  acceptedVersionKey,
  readAcceptedToday,
  readPendingDecisions,
  recordAcceptedToday,
} from '../../src/tinsnips/review/pendingDecisions'
import { readCachedQueue, writeCachedQueue } from '../../src/tinsnips/review/queueCache'
import { loadReturnState, saveReturnState } from '../../src/tinsnips/review/returnState'
import { readSnipRequests, snipEntryFromCard, writeSnipRequests } from '../../src/tinsnips/review/snipRequests'
import { readTakenOut, takenOutRecord, writeTakenOut } from '../../src/tinsnips/review/takenOut'
import { TinSnipsApp } from '../../src/tinsnips/review/TinSnipsApp'
import { storedRuns, storeRun } from '../../src/tinsnips/review/topicRuns'
import type { CardAnswer, CardDetail, CardReceipt, QueueAnswer, QueueCard, TopicCard } from '../../src/tinsnips/review/types'
import { SAMPLE_QUEUE } from './sampleClient'
import { afterDoubleTap } from './taps'

afterEach(() => {
  vi.useRealTimers()
  sessionStorage.clear()
  localStorage.clear()
})

function makeCard(id: string, title: string, group: QueueCard['group'] = 'needs_input', extra: Partial<QueueCard> = {}): { row: QueueCard; detail: CardDetail } {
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
  detail.batchEligible = group === 'recommended'
  const row: QueueCard = {
    id,
    area: 'Checkout',
    title,
    preparedTitle: null,
    group,
    cardUrl: `https://example.test/browse/${id}`,
    readReason: null,
    held: false,
    commentMarks: detail.commentMarks,
    evidenceRequested: false,
    destination: 'Done',
    batchEligible: group === 'recommended',
    poster: null,
    textVersion: detail.textVersion,
    resultVersion: detail.resultVersion,
    verdictAt: detail.verdictAt ?? null,
    ownerQuestion: detail.ownerQuestion ?? null,
    reviewCycleId: detail.reviewCycleId,
    packetVersion: detail.packetVersion,
    liveActionAllowed: true,
    topic: null,
    hasClip: false,
    ...extra,
  }
  return { row, detail }
}

function makeTopicCard(id: string, line: string, pv = `pkt-${id}-1`): TopicCard {
  return {
    id,
    title: line,
    line,
    destination: 'Done',
    cardUrl: `https://example.test/browse/${id}`,
    liveActionAllowed: true,
    reviewCycleId: `rc-${id}`,
    packetVersion: pv,
    textVersion: line,
    resultVersion: `res-${id}-${pv}`,
    commentMarks: [],
    verdictAt: '2026-12-27T01:00:00Z',
    ownerQuestion: null,
    purpose: 'topic',
  }
}

function queueRowForTopic(card: TopicCard, topic: string): QueueCard {
  return {
    id: card.id,
    area: 'Checkout',
    title: card.title,
    line: card.line,
    preparedTitle: null,
    group: 'recommended',
    cardUrl: card.cardUrl,
    readReason: null,
    held: false,
    commentMarks: card.commentMarks,
    evidenceRequested: false,
    destination: card.destination,
    batchEligible: true,
    poster: null,
    textVersion: card.textVersion,
    resultVersion: card.resultVersion,
    verdictAt: card.verdictAt,
    ownerQuestion: card.ownerQuestion,
    reviewCycleId: card.reviewCycleId,
    packetVersion: card.packetVersion,
    liveActionAllowed: true,
    topic,
    hasClip: false,
  }
}

function makeQueue(topics: QueueAnswer['topics'], cards: QueueCard[], overrides: Partial<QueueAnswer> = {}): QueueAnswer {
  const allCards = [...cards, ...topics.flatMap(g => g.cards.map(c => queueRowForTopic(c, g.name)))]
  const singles = allCards.filter(c => !c.topic)
  return {
    ...SAMPLE_QUEUE,
    snapshotId: 'snap-k3-1',
    sample: false,
    liveActionsEnabled: true,
    liveActionsNotice: null,
    topics,
    cards: allCards,
    counts: {
      needs: singles.filter(c => c.group === 'needs_input').length,
      recommended: singles.filter(c => c.group === 'recommended').length,
      gathering: singles.filter(c => c.group === 'gathering').length,
    },
    ...overrides,
  }
}

function receipt(id: string, result: CardReceipt['result'], reason: string | null = null): CardReceipt {
  return {
    id,
    title: id,
    destination: 'Done',
    result,
    reason,
    receipt: result === 'accepted' ? `rcpt-${id}` : null,
  }
}

class K3Client implements TinSnipsClient {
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
  skipCalls: Array<{ input: SkipInput; resolve: (r: CardReceipt) => void; reject: (e: unknown) => void }> = []
  loadQueueOverride?: (onCount?: (count: number) => void, fresh?: boolean) => Promise<QueueAnswer>

  constructor(queue: QueueAnswer, details: Record<string, CardDetail> = {}) {
    this.queue = queue
    this.details = details
  }

  async loadQueue(onCount?: (count: number) => void, fresh?: boolean): Promise<QueueAnswer> {
    onCount?.(this.queue.cards.length)
    if (this.loadQueueOverride) return this.loadQueueOverride(onCount, fresh)
    return structuredClone(this.queue)
  }

  async loadCard(cardId: string): Promise<CardAnswer> {
    const card = this.details[cardId]
    if (!card) throw new Error(`Missing card ${cardId}`)
    return { snapshotId: this.queue.snapshotId, sample: false, liveActionsEnabled: true, liveActionsNotice: null, card: structuredClone(card) }
  }

  approve(
    items: ApproveItem[],
    snapshotId: string,
    intent: ApproveIntent,
    purpose: 'single' | 'batch' | 'topic' = 'single',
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

  skip(input: SkipInput): Promise<CardReceipt> {
    return new Promise((resolve, reject) => {
      this.skipCalls.push({ input, resolve, reject })
    })
  }

  async restoreSkip() {}
}

describe('Part K3 & K4 client fixes', () => {
  it('R6: uncertain Retry checks followOperation first and never mints a duplicate write unless server confirms failure', async () => {
    const c1 = makeTopicCard('DEMO-K301', 'Uncertain save card')
    const client = new K3Client(makeQueue([{ name: 'Checkout', cards: [c1] }], []))
    render(<TinSnipsApp client={client} />)

    fireEvent.click(await screen.findByRole('button', { name: 'Accept 1 card' }))
    expect(client.approveCalls).toHaveLength(1)
    const origOpId = client.approveCalls[0]!.intent.approveOperationId

    // Answer lost -> card enters failed/uncertain state with Retry
    await act(async () => { client.approveCalls[0]!.reject(new UnknownOutcome('Lost reply')) })
    expect(await screen.findByText('DEMO-K301 didn’t save')).toBeInTheDocument()

    // First Retry: followOperation still returns 'uncertain' -> MUST NOT resend approve
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(client.followCalls).toHaveLength(1)
    expect(client.followCalls[0]!.operationId).toBe(origOpId)
    await act(async () => { client.followCalls[0]!.resolve([receipt('DEMO-K301', 'uncertain', 'Still uncertain')]) })
    expect(client.approveCalls).toHaveLength(1)
    expect(screen.getByText('DEMO-K301 didn’t save')).toBeInTheDocument()

    // Second Retry: followOperation returns explicit 'failed' -> now safe to mint fresh opId and resend
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(client.followCalls).toHaveLength(2)
    expect(client.followCalls[1]!.operationId).toBe(origOpId)
    await act(async () => { client.followCalls[1]!.resolve([receipt('DEMO-K301', 'failed', 'Timed out before write')]) })
    await waitFor(() => expect(client.approveCalls).toHaveLength(2))
    expect(client.approveCalls[1]!.intent.approveOperationId).not.toBe(origOpId)
    await act(async () => { client.approveCalls[1]!.resolve([receipt('DEMO-K301', 'accepted')]) })
    expect(screen.queryByText('DEMO-K301 didn’t save')).toBeNull()
  })

  it('R7: retrying one failed card keeps unresolved sibling cards sharing the same topic operation ID', async () => {
    const c1 = makeTopicCard('DEMO-K311', 'Sibling failure A')
    const c2 = makeTopicCard('DEMO-K312', 'Sibling failure B')
    const client = new K3Client(makeQueue([{ name: 'Checkout', cards: [c1, c2] }], []))
    client.followOperation = async () => null
    render(<TinSnipsApp client={client} />)

    fireEvent.click(await screen.findByRole('button', { name: 'Accept 2 cards' }))
    await act(async () => {
      client.approveCalls[0]!.resolve([
        receipt('DEMO-K311', 'failed', 'Timeout A'),
        receipt('DEMO-K312', 'failed', 'Timeout B'),
      ])
    })
    expect(await screen.findByText('DEMO-K311 didn’t save')).toBeInTheDocument()
    expect(screen.getByText('DEMO-K312 didn’t save')).toBeInTheDocument()

    const retry311 = within(screen.getByText('DEMO-K311 didn’t save').closest('.notice') as HTMLElement).getByRole('button', { name: 'Retry' })
    fireEvent.click(retry311)
    await waitFor(() => expect(client.approveCalls).toHaveLength(2))
    expect(client.approveCalls[1]!.items.map(i => i.id)).toEqual(['DEMO-K311'])
    // Sibling DEMO-K312 failed notice MUST remain intact!
    expect(screen.getByText('DEMO-K312 didn’t save')).toBeInTheDocument()
  })

  it('R10: Individual flow navigates in displayed order (takenOut -> written -> ready Snip) and stops before skipped cards', async () => {
    const topicCardTaken = makeTopicCard('DEMO-T1', 'Taken out from topic')
    const cTakenBase = makeCard('DEMO-T1', 'Taken out from topic')
    const cWritten = makeCard('DEMO-W1', 'Written review card', 'needs_input')
    const cSnip = makeCard('DEMO-S1', 'Ready snip card', 'gathering', { snipState: 'ready', hasClip: true })
    const cSkipped = makeCard('DEMO-K1', 'Previously skipped card', 'skipped', { skipId: 'skip-k1' })
    cSnip.detail = { ...cSnip.detail, gathering: false }

    const client = new K3Client(
      makeQueue([{ name: 'Checkout', cards: [topicCardTaken] }], [cWritten.row, cSnip.row, cSkipped.row]),
      {
        [topicCardTaken.id]: {
          ...cTakenBase.detail,
          destination: 'Done',
          reviewCycleId: topicCardTaken.reviewCycleId!,
          packetVersion: topicCardTaken.packetVersion!,
          textVersion: topicCardTaken.textVersion,
          resultVersion: topicCardTaken.resultVersion,
          commentMarks: topicCardTaken.commentMarks,
          verdictAt: topicCardTaken.verdictAt ?? null,
        },
        [cWritten.row.id]: cWritten.detail,
        [cSnip.row.id]: cSnip.detail,
        [cSkipped.row.id]: cSkipped.detail,
      },
    )
    writeTakenOut(false, { [topicCardTaken.id]: takenOutRecord(topicCardTaken, 'Checkout') })
    render(<TinSnipsApp client={client} />)

    fireEvent.click(await screen.findByRole('button', { name: /^Individual 4/ }))
    fireEvent.click(screen.getByRole('button', { name: /Taken out from topic/ }))
    await screen.findByRole('dialog', { name: 'Taken out from topic' })

    // Skip takenOut card -> advances to Written card (even across different groups)
    fireEvent.click(screen.getByRole('button', { name: 'Skip' }))
    await screen.findByRole('dialog', { name: 'Written review card' })

    // Accept Written card -> advances to Ready Snip card
    afterDoubleTap()
    fireEvent.click(screen.getByRole('button', { name: 'Accept card' }))
    await screen.findByRole('dialog', { name: 'Ready snip card' })

    // Skip Ready Snip card -> ends flow back at queue WITHOUT opening skipped card DEMO-K1!
    fireEvent.click(screen.getByRole('button', { name: 'Skip' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByText('Previously skipped card')).toBeInTheDocument()
  })

  it('R19: 401/403 deletes all persisted device state (queue, unticked, snips, drafts, pending, runs, return, session counts) and clears the screen', async () => {
    const c1 = makeTopicCard('DEMO-K319', 'Cached topic card')
    const cachedQ = makeQueue([{ name: 'Checkout', cards: [c1] }], [])
    writeCachedQueue(cachedQ)
    writeTakenOut(false, { 'DEMO-K319': takenOutRecord(c1, 'Checkout') })
    writeSnipRequests(false, { 'DEMO-K319': snipEntryFromCard(makeCard('DEMO-K319', 'Cached topic card').row, 'op-snip-1') })
    localStorage.setItem('tinsnips.sendBackDraft', JSON.stringify({ 'DEMO-K319': { packetVersion: 'p1', note: 'Fix me' } }))
    sessionStorage.setItem('tinsnips.tab', 'single')
    sessionStorage.setItem('tinsnips.bulkComplete', '1')
    recordAcceptedToday(false, [], [acceptedVersionKey('DEMO-OLD', 'rc-old', 'pkt-old')])
    storeRun(false, { id: 'op-run-1', topic: 'Checkout', cards: [c1] })
    saveReturnState({ cardId: 'DEMO-K319', chapterId: null, timeS: 0, playing: false, selectedIds: [], revision: 'r1' })

    const client = new K3Client(cachedQ)
    client.loadQueueOverride = async () => {
      throw Object.assign(new Error('Sign in required'), { status: 401 })
    }
    render(<TinSnipsApp client={client} />)

    await waitFor(() => expect(screen.getByText('Sign in required')).toBeInTheDocument())
    expect(screen.queryByText('Cached topic card')).toBeNull()
    expect(screen.queryByText(/accepted/)).toBeNull()
    expect(readCachedQueue(false)).toBeNull()
    expect(readTakenOut(false)).toEqual({})
    expect(readSnipRequests(false)).toEqual({})
    expect(localStorage.getItem('tinsnips.sendBackDraft')).toBeNull()
    expect(readAcceptedToday(false)).toEqual([])
    expect(readPendingDecisions(false)).toEqual([])
    expect(storedRuns(false)).toEqual([])
    expect(loadReturnState()).toBeNull()
    expect(sessionStorage.getItem('tinsnips.tab')).toBeNull()
  })

  it('R20: toggling soundMuted in DetailView updates video muted property without resetting playback state', async () => {
    const client = new K3Client(SAMPLE_QUEUE)
    const cardWithClip = (await new (await import('./sampleClient')).SampleTinSnipsClient().loadCard('DEMO-202')).card
    const playMock = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(HTMLMediaElement.prototype, 'play', { configurable: true, value: playMock })

    const onSoundChange = vi.fn()
    const props = {
      card: cardWithClip,
      sample: false,
      gathering: false,
      actionsEnabled: true,
      changedMeanwhile: false,
      stagedApproval: false,
      restore: null,
      busy: false,
      actionError: null,
      receiptMessage: null,
      soundMuted: false,
      onSoundChange,
      onClose: vi.fn(),
      onSkip: vi.fn(),
      onApprove: vi.fn(),
      onStageApproval: vi.fn(),
      onLeaveForEvidence: vi.fn(),
      onRestoreUsed: vi.fn(),
    }
    const { container, rerender } = render(<DetailView {...props} />)
    fireEvent.click(screen.getByRole('button', { name: /Play/i }))
    expect(playMock).toHaveBeenCalledTimes(1)
    const video = container.querySelector('video') as HTMLVideoElement
    expect(video.muted).toBe(false)
    expect(container.querySelector('.video-native, video[controls]')).toBeTruthy()

    // Mute toggle updates muted property cleanly without resetting back to Play poster state
    rerender(<DetailView {...props} soundMuted />)
    expect(video.muted).toBe(true)
    expect(screen.queryByRole('button', { name: /Play clip/i })).toBeNull()
  })

  it('R21: accepted version key keeps accepted count & visibility consistent across reload and stale refresh', async () => {
    const c1 = makeTopicCard('DEMO-K320', 'Consistent version key card', 'pkt-v1')
    const q = makeQueue([{ name: 'Checkout', cards: [c1] }], [])
    const client1 = new K3Client(q)
    const first = render(<TinSnipsApp client={client1} />)

    fireEvent.click(await screen.findByRole('button', { name: 'Accept 1 card' }))
    await act(async () => { client1.approveCalls[0]!.resolve([receipt('DEMO-K320', 'accepted')]) })
    expect(screen.getByText('1 of 1 accepted · 0 saving')).toBeInTheDocument()
    first.unmount()

    // Reload with stale queue still returning pkt-v1 -> accepted count stays 1 of 1 and pkt-v1 stays hidden
    const client2 = new K3Client(q)
    render(<TinSnipsApp client={client2} />)
    expect(await screen.findByText('1 of 1 accepted · 0 saving')).toBeInTheDocument()
    expect(screen.queryByText('Consistent version key card')).toBeNull()
  })

  it('K4: keeps changed-refused topic cards out of Bulk topics and unoffered until a refreshed row with a new version arrives', async () => {
    const k1 = makeTopicCard('DEMO-K401', 'Topic card 1', 'pkt-v1')
    const k2 = makeTopicCard('DEMO-K402', 'Topic card 2', 'pkt-v1')
    const k3 = makeTopicCard('DEMO-K403', 'Topic card 3 changed', 'pkt-v1')
    const k4 = makeTopicCard('DEMO-K404', 'Topic card 4 changed', 'pkt-v1')
    const initialQ = makeQueue([{ name: 'Checkout', cards: [k1, k2, k3, k4] }], [])
    const client = new K3Client(initialQ)
    render(<TinSnipsApp client={client} />)

    fireEvent.click(await screen.findByRole('button', { name: 'Accept 4 cards' }))
    await act(async () => {
      client.approveCalls[0]!.resolve([
        receipt('DEMO-K401', 'accepted'),
        receipt('DEMO-K402', 'accepted'),
        receipt('DEMO-K403', 'skipped', 'Card changed after selection'),
        receipt('DEMO-K404', 'skipped', 'Card changed after selection'),
      ])
    })

    // Refused by name on the page:
    expect(await screen.findByText('DEMO-K403 changed')).toBeInTheDocument()
    expect(screen.getByText('DEMO-K404 changed')).toBeInTheDocument()
    // Even though server hasn't produced a new queue version yet (client.queue still has k3, k4 pkt-v1),
    // neither K403 nor K404 may be offered in the Checkout topic:
    expect(screen.queryByText('Topic card 3 changed')).toBeNull()
    expect(screen.queryByText('Topic card 4 changed')).toBeNull()
    expect(screen.getByRole('button', { name: /^Bulk 0$/ })).toBeInTheDocument()

    // Once server delivers a fresh row with an updated packetVersion for K403 only, K403 becomes offered again while K404 stays hidden:
    const k3Updated = makeTopicCard('DEMO-K403', 'Topic card 3 updated line', 'pkt-v2')
    client.queue = makeQueue([{ name: 'Checkout', cards: [k3Updated, k4] }], [])
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    expect(screen.getByRole('button', { name: /^Bulk 1$/ })).toBeInTheDocument()
    const checkoutHeader = screen.getByRole('button', { name: /Checkout/ })
    if (checkoutHeader.getAttribute('aria-expanded') === 'false') fireEvent.click(checkoutHeader)
    expect(await screen.findByText('Topic card 3 updated line')).toBeInTheDocument()
    expect(screen.queryByText('Topic card 4 changed')).toBeNull()
  })
})
