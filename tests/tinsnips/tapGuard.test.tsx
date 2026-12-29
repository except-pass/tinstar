import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TINSNIPS_API_FIXTURE_V1 } from '../../src/shared/tinsnipsApi.fixture'
import type { ApproveIntent, ApproveItem, ApproveProgress, SkipInput, TinSnipsClient } from '../../src/tinsnips/review/client'
import { mapCardAnswer } from '../../src/tinsnips/review/mapAnswer'
import { NOT_READ } from '../../src/tinsnips/review/operationId'
import { TinSnipsApp } from '../../src/tinsnips/review/TinSnipsApp'
import type { CardAnswer, CardDetail, CardReceipt, QueueAnswer, QueueCard } from '../../src/tinsnips/review/types'
import { SAMPLE_QUEUE } from './sampleClient'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  sessionStorage.clear()
  localStorage.clear()
})

function makeCard(id: string, title: string, group: QueueCard['group'] = 'recommended'): { row: QueueCard; detail: CardDetail } {
  const base = TINSNIPS_API_FIXTURE_V1.cards.find(card => card.packet.card_key === 'DEMO-202')!
  const cloned = structuredClone(base)
  cloned.packet.card_key = id
  cloned.packet.card_title = title
  cloned.packet.packet_version = `pkt-${id}-1`
  cloned.packet.review_cycle_id = `rc-${id}`
  cloned.text_version = `txt-${id}-1`
  cloned.result_version = `res-${id}-1`
  cloned.comment_marks = [{ id: 'c1', at: '2026-12-22T14:50:00Z', hash: `h-${id}` }]
  const detail = mapCardAnswer(cloned).card
  detail.destination = 'Done'
  detail.batchEligible = group === 'recommended'
  const row: QueueCard = {
    id,
    area: 'Sample storefront',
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
  }
  return { row, detail }
}

function makeQueue(cards: QueueCard[], overrides: Partial<QueueAnswer> = {}): QueueAnswer {
  return {
    ...SAMPLE_QUEUE,
    snapshotId: 'snap-1',
    takenAt: '2026-12-27T10:02:00Z',
    sample: false,
    liveActionsEnabled: true,
    liveActionsNotice: null,
    topics: [],
    cards,
    counts: {
      needs: cards.filter(c => c.group === 'needs_input').length,
      recommended: cards.filter(c => c.group === 'recommended').length,
      gathering: cards.filter(c => c.group === 'gathering').length,
    },
    ...overrides,
  }
}

function receipt(id: string, result: CardReceipt['result'], reason: string | null = null): CardReceipt {
  return { id, title: id, destination: 'Done', result, reason, receipt: null }
}

class StubClient implements TinSnipsClient {
  readonly sample = false
  queue: QueueAnswer
  details: Record<string, CardDetail>
  approveCalls: Array<{
    items: ApproveItem[]
    intent: ApproveIntent
    purpose: 'single' | 'batch' | 'topic'
    resolve: (receipts: CardReceipt[]) => void
    reject: (err: unknown) => void
  }> = []
  followCalls: Array<{
    operationId: string
    resolve: (receipts: CardReceipt[] | null) => void
  }> = []
  loadQueueImpl: (onCount?: (count: number) => void, wait?: boolean) => Promise<QueueAnswer>

  constructor(queue: QueueAnswer, details: Record<string, CardDetail>) {
    this.queue = queue
    this.details = details
    this.loadQueueImpl = async () => this.queue
  }

  loadQueue(onCount?: (count: number) => void, wait?: boolean): Promise<QueueAnswer> {
    return this.loadQueueImpl(onCount, wait)
  }

  async loadCard(cardId: string): Promise<CardAnswer> {
    return {
      snapshotId: this.queue.snapshotId,
      sample: this.queue.sample,
      liveActionsEnabled: this.queue.liveActionsEnabled,
      card: this.details[cardId]!,
    }
  }

  async skip(input: SkipInput): Promise<CardReceipt> {
    return receipt(input.cardId, 'skipped')
  }

  async restoreSkip(): Promise<void> {}

  approve(
    items: ApproveItem[],
    _snapshotId: string,
    intent: ApproveIntent,
    purpose: 'single' | 'batch' | 'topic',
  ): Promise<CardReceipt[]> {
    return new Promise((resolve, reject) => {
      this.approveCalls.push({ items, intent, purpose, resolve, reject })
    })
  }

  followOperation(operationId: string, _onProgress: (progress: ApproveProgress) => void): Promise<CardReceipt[] | null> {
    return new Promise(resolve => {
      this.followCalls.push({ operationId, resolve })
    })
  }
}

describe('tap guard and connection recovery', () => {
  it('accepts at once at another spot or by keyboard, while dropping double taps at 60, 150 and 300 ms', async () => {
    vi.useFakeTimers()
    const cards = Array.from({ length: 6 }, (_, i) => makeCard(`DEMO-60${i + 1}`, `Sample card ${i + 1}`))
    const client = new StubClient(
      makeQueue(cards.map(c => c.row)),
      Object.fromEntries(cards.map(c => [c.row.id, c.detail])),
    )
    render(<TinSnipsApp client={client} />)
    await act(async () => { await vi.advanceTimersByTimeAsync(20) })

    fireEvent.click(screen.getByRole('button', { name: /^Individual/ }))
    const rowTap = { clientX: 270, clientY: 790, detail: 1 }
    fireEvent.click(screen.getByRole('button', { name: /Sample card 1/ }), rowTap)
    await act(async () => { await vi.advanceTimersByTimeAsync(20) })
    expect(fireEvent.click(screen.getByRole('button', { name: 'Accept card' }), rowTap)).toBe(false)
    expect(client.approveCalls).toHaveLength(0)
    await act(async () => { await vi.advanceTimersByTimeAsync(400) })

    // Tap 1 at (270, 790) accepts card 1 and renders card 2 enabled at once.
    fireEvent.click(screen.getByRole('button', { name: 'Accept card' }), { clientX: 270, clientY: 790, detail: 1 })
    expect(client.approveCalls).toHaveLength(1)
    expect(screen.getByRole('dialog', { name: 'Sample card 2' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Accept card' })).toBeEnabled()

    // Double taps at the same place at 60, 150 and 300 ms are dropped.
    for (const delta of [60, 90, 150]) {
      await act(async () => { await vi.advanceTimersByTimeAsync(delta) })
      fireEvent.click(screen.getByRole('button', { name: 'Accept card' }), { clientX: 318, clientY: 790, detail: 1 })
      expect(client.approveCalls).toHaveLength(1)
    }

    // Deliberate tap at another place (> 48 px) counts immediately even 10 ms later.
    await act(async () => { await vi.advanceTimersByTimeAsync(10) })
    fireEvent.click(screen.getByRole('button', { name: 'Accept card' }), { clientX: 370, clientY: 790, detail: 1 })
    expect(client.approveCalls).toHaveLength(2)
    expect(screen.getByRole('dialog', { name: 'Sample card 3' })).toBeVisible()

    // Keyboard press (detail 0 at 0,0) counts immediately 10 ms after a pointer tap.
    await act(async () => { await vi.advanceTimersByTimeAsync(10) })
    fireEvent.click(screen.getByRole('button', { name: 'Accept card' }), { clientX: 0, clientY: 0, detail: 0 })
    expect(client.approveCalls).toHaveLength(3)
    expect(screen.getByRole('dialog', { name: 'Sample card 4' })).toBeVisible()

    // Another deliberate tap at another place right after keyboard counts immediately.
    await act(async () => { await vi.advanceTimersByTimeAsync(10) })
    fireEvent.click(screen.getByRole('button', { name: 'Accept card' }), { clientX: 270, clientY: 790, detail: 1 })
    expect(client.approveCalls).toHaveLength(4)
    expect(screen.getByRole('dialog', { name: 'Sample card 5' })).toBeVisible()
  })

  it('uses event.timeStamp so two taps 150 ms apart handled 600 ms later accept only one card', async () => {
    vi.useFakeTimers()
    const cards = Array.from({ length: 3 }, (_, i) => makeCard(`DEMO-61${i + 1}`, `Busy card ${i + 1}`))
    const client = new StubClient(
      makeQueue(cards.map(c => c.row)),
      Object.fromEntries(cards.map(c => [c.row.id, c.detail])),
    )
    render(<TinSnipsApp client={client} />)
    await act(async () => { await vi.advanceTimersByTimeAsync(20) })

    fireEvent.click(screen.getByRole('button', { name: /^Individual/ }))
    fireEvent.click(screen.getByRole('button', { name: /Busy card 1/ }))
    await act(async () => { await vi.advanceTimersByTimeAsync(20) })

    const clickWithEventTime = (el: HTMLElement, ts: number) => {
      const ev = new MouseEvent('click', { bubbles: true, cancelable: true, clientX: 300, clientY: 790, detail: 1 })
      Object.defineProperty(ev, 'timeStamp', { value: ts })
      fireEvent(el, ev)
    }

    clickWithEventTime(screen.getByRole('button', { name: 'Accept card' }), 1000)
    expect(client.approveCalls).toHaveLength(1)
    expect(screen.getByRole('dialog', { name: 'Busy card 2' })).toBeVisible()

    // Page stalls 600 ms before the second click handler runs, but its event.timeStamp is 1150 (150 ms after tap 1).
    await act(async () => { await vi.advanceTimersByTimeAsync(600) })
    clickWithEventTime(screen.getByRole('button', { name: 'Accept card' }), 1150)
    expect(client.approveCalls).toHaveLength(1)
    expect(screen.getByRole('dialog', { name: 'Busy card 2' })).toBeVisible()
    clickWithEventTime(screen.getByRole('button', { name: 'Accept card' }), 1550)
    expect(client.approveCalls.map(call => call.items[0]!.id)).toEqual(['DEMO-611', 'DEMO-612'])
    expect(screen.getByRole('dialog', { name: 'Busy card 3' })).toBeVisible()
  })

  it('ignores repeated key presses while separate key presses count at once on Accept single, Accept topic, and Skip', async () => {
    vi.useFakeTimers()
    const c1 = makeCard('DEMO-621', 'Key card 1')
    const c2 = makeCard('DEMO-622', 'Key card 2')
    const t1 = makeCard('DEMO-623', 'Topic key 1')
    const t2 = makeCard('DEMO-624', 'Topic key 2')
    const queue = makeQueue([c1.row, c2.row], {
      topics: [
        { name: 'Checkout', cards: [{ ...t1.row, line: 'Topic key line 1', destination: 'Done' }] },
        { name: 'Export', cards: [{ ...t2.row, line: 'Topic key line 2', destination: 'Done' }] },
      ],
    })
    const client = new StubClient(queue, {
      'DEMO-621': c1.detail, 'DEMO-622': c2.detail, 'DEMO-623': t1.detail, 'DEMO-624': t2.detail,
    })
    const skipSpy = vi.spyOn(client, 'skip')
    render(<TinSnipsApp client={client} />)
    await act(async () => { await vi.advanceTimersByTimeAsync(20) })

    // Topic Accept ignores repeated Enter, then separate Enter counts at once.
    const topicAccept = screen.getByRole('button', { name: 'Accept 1 card' })
    const repeatDown = new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true })
    expect(topicAccept.dispatchEvent(repeatDown)).toBe(false)
    expect(client.approveCalls).toHaveLength(0)

    fireEvent.keyDown(window, { key: 'a', repeat: true })
    fireEvent.click(topicAccept, { clientX: 0, clientY: 0, detail: 0 })
    expect(client.approveCalls).toHaveLength(1)
    expect(screen.getByText('Topic key line 2')).toBeVisible()

    // Single Accept and Skip ignore repeated Enter, then separate Enter counts at once.
    fireEvent.click(screen.getByRole('button', { name: /^Individual/ }))
    fireEvent.click(screen.getByRole('button', { name: /Key card 1/ }))
    await act(async () => { await vi.advanceTimersByTimeAsync(20) })

    const acceptBtn = screen.getByRole('button', { name: 'Accept card' })
    expect(acceptBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true }))).toBe(false)
    expect(client.approveCalls).toHaveLength(1)

    fireEvent.keyDown(acceptBtn, { key: 'Enter', repeat: false })
    fireEvent.click(acceptBtn, { clientX: 0, clientY: 0, detail: 0 })
    expect(client.approveCalls).toHaveLength(2)
    expect(screen.getByRole('dialog', { name: 'Key card 2' })).toBeVisible()

    const skipBtn = screen.getByRole('button', { name: 'Skip' })
    expect(skipBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true }))).toBe(false)
    expect(skipSpy).toHaveBeenCalledTimes(0)

    fireEvent.keyDown(skipBtn, { key: 'Enter', repeat: false })
    fireEvent.click(skipBtn, { clientX: 0, clientY: 0, detail: 0 })
    expect(skipSpy).toHaveBeenCalledTimes(1)
  })

  it('keeps topic Accept enabled at once, accepts deliberate taps, and drops double taps', async () => {
    vi.useFakeTimers()
    const c1 = makeCard('DEMO-701', 'Topic card 1')
    const c2 = makeCard('DEMO-702', 'Topic card 2')
    const c3 = makeCard('DEMO-703', 'Topic card 3')
    const queue = makeQueue([], {
      topics: [
        { name: 'Checkout', cards: [{ ...c1.row, line: 'Topic line 1', destination: 'Done' }] },
        { name: 'Export', cards: [{ ...c2.row, line: 'Topic line 2', destination: 'Done' }] },
        { name: 'Settings', cards: [{ ...c3.row, line: 'Topic line 3', destination: 'Done' }] },
      ],
    })
    const client = new StubClient(queue, { 'DEMO-701': c1.detail, 'DEMO-702': c2.detail, 'DEMO-703': c3.detail })
    render(<TinSnipsApp client={client} />)
    await act(async () => { await vi.advanceTimersByTimeAsync(20) })

    const tick = screen.getByRole('checkbox', { name: 'Topic line 1' })
    const tickTap = { clientX: 40, clientY: 300, detail: 1 }
    fireEvent.click(tick, tickTap)
    expect(tick).not.toBeChecked()
    fireEvent.click(tick, tickTap)
    expect(tick).toBeChecked()
    fireEvent.click(screen.getByRole('button', { name: 'Accept 1 card' }), { clientX: 260, clientY: 420, detail: 1 })
    expect(client.approveCalls).toHaveLength(1)
    expect(screen.getByText('Topic line 2')).toBeVisible()
    const secondBtn = screen.getByRole('button', { name: 'Accept 1 card' })
    expect(secondBtn).toBeEnabled()

    // Same-spot double tap within 350ms is dropped.
    await act(async () => { await vi.advanceTimersByTimeAsync(150) })
    const repeat = { clientX: 262, clientY: 420, detail: 1 }
    expect(fireEvent.click(screen.getByText('Settings'), repeat)).toBe(false)
    expect(fireEvent.click(screen.getByRole('checkbox', { name: 'Topic line 2' }), repeat)).toBe(false)
    expect(fireEvent.click(screen.getByRole('button', { name: /^Individual/ }), repeat)).toBe(false)
    expect(secondBtn).toBeEnabled()
    fireEvent.click(secondBtn, repeat)
    expect(client.approveCalls).toHaveLength(1)

    // Different-place deliberate tap counts immediately without waiting 650ms.
    await act(async () => { await vi.advanceTimersByTimeAsync(10) })
    fireEvent.click(secondBtn, { clientX: 320, clientY: 420, detail: 1 })
    expect(client.approveCalls).toHaveLength(2)
    expect(screen.getByText('Topic line 3')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Accept 1 card' })).toBeEnabled()
  })

  it('guards the list behind a closed card from double taps while allowing deliberate taps at once', async () => {
    vi.useFakeTimers()
    const t1 = makeCard('DEMO-801', 'Topic card 1', 'needs_input')
    const skipped = makeCard('DEMO-802', 'Skipped remaining card', 'skipped')
    localStorage.setItem('tinsnips.takenOut', JSON.stringify({
      'DEMO-801': { textVersion: 'txt-DEMO-801-1', line: 'Taken out line 1', destination: 'Done' },
    }))
    const queue = makeQueue([{ ...skipped.row, skipId: 'skip-802' }], {
      topics: [{
        name: 'Checkout',
        cards: [{ ...t1.row, line: 'Taken out line 1', destination: 'Done', textVersion: 'txt-DEMO-801-1' }],
      }],
    })
    const client = new StubClient(queue, { 'DEMO-801': t1.detail, 'DEMO-802': skipped.detail })
    render(<TinSnipsApp client={client} />)
    await act(async () => { await vi.advanceTimersByTimeAsync(20) })

    fireEvent.click(screen.getByRole('button', { name: /^Individual/ }))
    fireEvent.click(screen.getByText('Taken out line 1'))
    await act(async () => { await vi.advanceTimersByTimeAsync(20) })

    // Skip the last card at (200, 790), closing the dialog directly onto the list behind.
    fireEvent.click(screen.getByRole('button', { name: 'Skip' }), { clientX: 200, clientY: 790, detail: 1 })
    expect(screen.queryByRole('dialog')).toBeNull()
    const behindRow = screen.getByRole('button', { name: /Skipped remaining card/ })

    // Same-spot tap within 350ms does not open the card behind the closed dialog.
    await act(async () => { await vi.advanceTimersByTimeAsync(150) })
    fireEvent.click(behindRow, { clientX: 200, clientY: 790, detail: 1 })
    expect(screen.queryByRole('dialog')).toBeNull()

    // Deliberate tap at a different spot opens the card behind immediately.
    await act(async () => { await vi.advanceTimersByTimeAsync(10) })
    fireEvent.click(behindRow, { clientX: 160, clientY: 300, detail: 1 })
    const dialog = screen.getByRole('dialog')
    expect(dialog).toBeVisible()
    expect(within(dialog).getByRole('heading', { name: 'Skipped remaining card' })).toBeVisible()
  })

  it('disables retries and shows plain no-connection notice when server becomes unreachable on retry, while preserving in-flight recovery (R8/R9)', async () => {
    vi.stubGlobal('navigator', { onLine: true })
    const a = makeCard('DEMO-901', 'Failing card')
    const b = makeCard('DEMO-902', 'In-flight card')
    const client = new StubClient(makeQueue([a.row, b.row]), { 'DEMO-901': a.detail, 'DEMO-902': b.detail })
    render(<TinSnipsApp client={client} />)

    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(screen.getByRole('button', { name: /Failing card/ }))
    await screen.findByRole('dialog', { name: 'Failing card' })
    fireEvent.click(screen.getByRole('button', { name: 'Accept card' }), { clientX: 260, clientY: 790, detail: 1 })

    // Second card is sent and stays in-flight.
    await screen.findByRole('dialog', { name: 'In-flight card' })
    fireEvent.click(screen.getByRole('button', { name: 'Accept card' }), { clientX: 330, clientY: 790, detail: 1 })

    // First card returns retryable failure.
    await act(async () => {
      client.approveCalls[0]!.resolve([receipt('DEMO-901', 'failed', 'Temporary failure')])
    })

    // Server becomes unreachable while browser reports online.
    client.loadQueueImpl = async () => { throw new Error(NOT_READ) }
    const tryAgain = await screen.findByRole('button', { name: 'Try again' })
    expect(tryAgain).toBeEnabled()
    await act(async () => { fireEvent.click(tryAgain) })
    await act(async () => { client.followCalls[0]!.resolve([receipt('DEMO-901', 'failed', 'Approval refused by reviewer')]) })

    // R8 + R9: Try again is disabled until a fresh list arrives, and page plainly states no connection.
    expect(await screen.findByRole('button', { name: 'Try again' })).toBeDisabled()
    expect(screen.getAllByText(NOT_READ).length).toBeGreaterThan(0)
    expect(screen.queryByText('Could not refresh the list.')).toBeNull()

    // In-flight card B settles on its already-sent approval without being dropped.
    await act(async () => {
      client.approveCalls[1]!.resolve([receipt('DEMO-902', 'accepted')])
    })
    expect(screen.getByText(/Saved 1\. 1 card could not be saved\./)).toBeVisible()

    client.loadQueueImpl = async () => makeQueue([a.row], { refreshing: true })
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(screen.getByRole('button', { name: 'Try again' })).toBeDisabled()
    expect(screen.getByText(NOT_READ)).toBeVisible()

    // Fresh list arrives via polling / visibility recovery -> Try again becomes enabled again and the connection alert clears.
    client.loadQueueImpl = async () => makeQueue([a.row])
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(await screen.findByRole('button', { name: 'Try again' })).toBeEnabled()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByText(NOT_READ)).toBeNull()
    expect(screen.getByText('Approval refused by reviewer')).toBeVisible()
    expect(screen.queryByText('Temporary failure')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Back to queue' }))
    expect(screen.getByText(/1 of 2 accepted/)).toBeVisible()
  })

  it.each([
    { action: 'Skip', reason: 'Confirmed refusal' },
    { action: 'Send Back', reason: 'Confirmed refusal' },
    { action: 'Skip', reason: null },
  ])('keeps the latest $action failure when the lookup reason is $reason', async ({ action, reason }) => {
    const card = makeCard('DEMO-920', 'Retry card')
    const client = new StubClient(makeQueue([card.row]), { 'DEMO-920': card.detail })
    vi.spyOn(client, 'skip').mockResolvedValueOnce(receipt(card.row.id, 'failed', 'Original refusal'))
    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: /Retry card/ }))
    fireEvent.click(await screen.findByRole('button', { name: action }))
    if (action === 'Send Back') {
      const sheet = screen.getByRole('dialog', { name: 'What should the team change?' })
      fireEvent.change(within(sheet).getByLabelText('Review note'), { target: { value: 'Check spacing' } })
      fireEvent.click(within(sheet).getByRole('button', { name: 'Send Back' }))
    }
    expect(await screen.findByText('Original refusal')).toBeVisible()
    client.queue = { ...client.queue, refreshing: true }
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await act(async () => { client.followCalls[0]!.resolve([receipt(card.row.id, 'failed', reason)]) })
    expect(screen.getByText(reason ?? 'Original refusal')).toBeVisible()
    expect(client.skip).toHaveBeenCalledTimes(1)
  })

  it('resumes polling after access returns with a refreshing list', async () => {
    vi.useFakeTimers()
    const card = makeCard('DEMO-930', 'Restored card')
    const client = new StubClient(makeQueue([card.row]), { 'DEMO-930': card.detail })
    const read = vi.spyOn(client, 'loadQueue')
      .mockRejectedValueOnce(new Error(NOT_READ))
      .mockRejectedValueOnce(Object.assign(new Error('Access refused'), { status: 401 }))
      .mockResolvedValueOnce({ ...client.queue, refreshing: true })
    await act(async () => { render(<TinSnipsApp client={client} />) })
    expect(screen.getByText(NOT_READ)).toBeVisible()
    await act(async () => { await vi.advanceTimersByTimeAsync(3000) })
    expect(screen.getByText('Access refused')).toBeVisible()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })) })
    expect(read).toHaveBeenCalledTimes(3)
    expect(screen.queryByText('Access refused')).toBeNull()
    expect(screen.queryByRole('button', { name: /Restored card/ })).toBeNull()
    await act(async () => { await vi.advanceTimersByTimeAsync(3000) })
    expect(read).toHaveBeenCalledTimes(4)
    fireEvent.click(screen.getByRole('button', { name: /Restored card/ }))
    await act(async () => { await vi.advanceTimersByTimeAsync(20) })
    expect(screen.getByRole('button', { name: 'Accept card' })).toBeEnabled()
  })

  it('keeps generic message on ordinary server 503 failure while preserving no-connection notice on unreachable polling (R9)', async () => {
    vi.stubGlobal('navigator', { onLine: true })
    const a = makeCard('DEMO-911', 'Sample poll card')
    const client = new StubClient(makeQueue([a.row], { refreshing: true }), { 'DEMO-911': a.detail })
    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(screen.getByRole('button', { name: /Sample poll card/ }))
    expect(await screen.findByRole('button', { name: 'Accept card' })).toBeEnabled()
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(screen.getByRole('button', { name: 'Accept card' })).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))

    client.loadQueueImpl = async () => { throw new Error(NOT_READ) }
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(await screen.findByText(NOT_READ)).toBeVisible()

    client.loadQueueImpl = async () => { throw Object.assign(new Error('Unavailable'), { status: 503 }) }
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    const msg = await screen.findByText('Could not refresh the list.')
    expect(msg).toBeVisible()
    expect(within(document.body).queryByText(NOT_READ)).toBeNull()
  })
})
