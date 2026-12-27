import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TINSNIPS_API_FIXTURE_V1 } from '../../src/shared/tinsnipsApi.fixture'
import { tinsnipsQueueOkSchema } from '../../src/shared/tinsnipsApi'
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

  it('K4: hides changed-refused cards from Bulk, Individual, and counts until a complete post-refusal server list arrives', async () => {
    const t0 = '2026-12-27T10:00:00.000Z'
    const tRefuse = '2026-12-27T10:00:05.000Z'
    const tFresh = '2026-12-27T10:00:06.000Z'
    const makeApiTopicQueue = (
      takenAt: string,
      opts: {
        refreshing?: boolean
        complete?: boolean
        cards: Array<{ key: string; title: string; topic: string | null; bucket: 'recommended' | 'needs_input'; pv?: string }>
      },
    ) => {
      const base = structuredClone(TINSNIPS_API_FIXTURE_V1.queue)
      const template = base.cards.find(c => c.card_key === 'DEMO-202')!
      const rows = opts.cards.map(c => ({
        ...structuredClone(template),
        card_key: c.key,
        card_title: c.title,
        line: c.title,
        topic: c.topic,
        topic_label: c.topic ?? undefined,
        bucket: c.bucket,
        eligible: c.bucket === 'recommended',
        destination: 'Done' as const,
        packet_version: c.pv ?? `pkt-${c.key}-1`,
        review_cycle_id: `rc-${c.key}`,
        text_version: `txt-${c.key}-1`,
        result_version: `res-${c.key}-1`,
        build_revision: 'rev-1',
        record_kind: 'live' as const,
        record_label: null,
        live_action_allowed: true,
        hold: null,
        owner_question: null,
        comment_marks: [],
      }))
      const byTopic = new Map<string, typeof rows>()
      for (const r of rows) {
        if (!r.topic || r.bucket !== 'recommended') continue
        const list = byTopic.get(r.topic) ?? []
        list.push(r)
        byTopic.set(r.topic, list)
      }
      const single = rows.filter(r => !r.topic)
      return {
        ...base,
        scope: 'live' as const,
        snapshot_id: `snap-${takenAt}`,
        taken_at: takenAt,
        refreshing: opts.refreshing ?? false,
        coverage: { complete: opts.complete ?? true, expected: rows.length, read: rows.length, reason: (opts.complete ?? true) ? null : 'Reading' },
        live_actions_enabled: true,
        live_actions_notice: null,
        counts: {
          needs_input: single.filter(r => r.bucket === 'needs_input').length,
          recommended: single.filter(r => r.bucket === 'recommended').length,
          gathering: 0,
        },
        topics: [...byTopic.entries()].map(([name, group]) => ({
          name,
          cards: group.map(r => ({
            card_key: r.card_key,
            title: r.card_title,
            line: r.line,
            destination: 'Done' as const,
            live_action_allowed: true,
            card_url: r.card_url,
            packet_version: r.packet_version,
            text_version: r.text_version,
            result_version: r.result_version,
            comment_marks: r.comment_marks,
            verdict_at: r.verdict_at,
            owner_question: null,
            review_cycle_id: r.review_cycle_id,
            contract_version: null,
            build_revision: r.build_revision,
            target_id: r.target_id,
          })),
        })),
        cards: rows,
      }
    }

    const qInitial = makeApiTopicQueue(t0, {
      cards: [
        { key: 'DEMO-K401', title: 'Topic card 1', topic: 'Checkout', bucket: 'recommended' },
        { key: 'DEMO-K402', title: 'Topic card 2', topic: 'Checkout', bucket: 'recommended' },
        { key: 'DEMO-K403', title: 'Topic card 3 changed', topic: 'Checkout', bucket: 'recommended' },
        { key: 'DEMO-K404', title: 'Topic card 4 gone', topic: 'Checkout', bucket: 'recommended' },
      ],
    })
    const qStaleRefreshing = makeApiTopicQueue(tRefuse, {
      refreshing: true,
      complete: false,
      cards: [
        { key: 'DEMO-K403', title: 'Topic card 3 changed', topic: 'Checkout', bucket: 'recommended' },
        { key: 'DEMO-K404', title: 'Topic card 4 gone', topic: 'Checkout', bucket: 'recommended' },
      ],
    })
    const qFreshComplete = makeApiTopicQueue(tFresh, {
      refreshing: false,
      complete: true,
      cards: [
        { key: 'DEMO-K403', title: 'Topic card 3 individual', topic: null, bucket: 'needs_input', pv: 'pkt-DEMO-K403-2' },
      ],
    })
    tinsnipsQueueOkSchema.parse({ ok: true, data: qInitial })
    tinsnipsQueueOkSchema.parse({ ok: true, data: qStaleRefreshing })
    tinsnipsQueueOkSchema.parse({ ok: true, data: qFreshComplete })

    let currentQueue = qInitial
    const { LiveTinSnipsClient } = await import('../../src/tinsnips/review/liveClient')
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/api/tinsnips/queue')) {
        return Response.json({ ok: true, data: currentQueue })
      }
      if (url.includes('/api/tinsnips/selection')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          operation_id: string
          snapshot_id: string
          items: Array<{ card_key: string; packet_version: string; result_version?: string; text_version?: string; verdict_at?: string | null; question?: string | null }>
        }
        return Response.json({
          ok: true,
          data: {
            selection_id: 'sel-k4',
            snapshot_id: body.snapshot_id,
            scope: 'live',
            filter: { purpose: 'topic' },
            items: body.items.map(item => ({
              card_key: item.card_key,
              review_cycle_id: `rc-${item.card_key}`,
              contract_version: null,
              packet_version: item.packet_version,
              result_version: item.result_version,
              text_version: item.text_version,
              verdict_at: item.verdict_at ?? null,
              question: item.question ?? null,
              build_revision: 'rev-1',
              verb: 'Accept Final',
              destination: 'Done',
            })),
            destinations: body.items.map(item => ({ card_key: item.card_key, verb: 'Accept Final', destination: 'Done' })),
          },
        })
      }
      if (url.includes('/api/tinsnips/approve')) {
        return Response.json({
          ok: true,
          data: {
            ...TINSNIPS_API_FIXTURE_V1.operation,
            operation_id: 'op-approve-k4',
            recorded_at: tRefuse,
            reconciled: true,
            items: [
              { card_key: 'DEMO-K401', card_title: 'Topic card 1', result: 'accepted', reason: null, receipt: 'ok', destination: 'Done', read_back_at: tRefuse },
              { card_key: 'DEMO-K402', card_title: 'Topic card 2', result: 'accepted', reason: null, receipt: 'ok', destination: 'Done', read_back_at: tRefuse },
              { card_key: 'DEMO-K403', card_title: 'Topic card 3 changed', result: 'skipped', reason: 'DEMO-K403 changed', receipt: null, destination: 'Done', read_back_at: null },
              { card_key: 'DEMO-K404', card_title: 'Topic card 4 gone', result: 'skipped', reason: 'DEMO-K404 changed', receipt: null, destination: 'Done', read_back_at: null },
            ],
          },
        })
      }
      return Response.json({ ok: false, error: { code: 'NOT_FOUND', message: 'missing' } }, { status: 404 })
    }))
    try {
      const client = new LiveTinSnipsClient('live')
      render(<TinSnipsApp client={client} />)

      fireEvent.click(await screen.findByRole('button', { name: 'Accept 4 cards' }))
      currentQueue = qStaleRefreshing
      expect(await screen.findByText('DEMO-K403 changed')).toBeInTheDocument()
      expect(screen.getByText('DEMO-K404 changed')).toBeInTheDocument()
      // Even though server temporarily returned pre-refusal refreshing snapshot containing K403 & K404,
      // both stay excluded from Bulk, Individual, and all counts:
      expect(screen.queryByText('Topic card 3 changed')).toBeNull()
      expect(screen.queryByText('Topic card 4 gone')).toBeNull()
      expect(screen.getByRole('button', { name: /^Bulk 0$/ })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: /^Individual 0$/ })).toBeInTheDocument()

      // Once a complete non-refreshing list with taken_at > refusal arrives, that list alone decides:
      currentQueue = qFreshComplete
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'))
      })
      expect(await screen.findByRole('button', { name: /^Individual 1$/ })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: /^Bulk 0$/ })).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: /^Individual 1$/ }))
      expect(await screen.findByText('Topic card 3 individual')).toBeInTheDocument()
      expect(screen.queryByText('Topic card 4 gone')).toBeNull()
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
