import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TINSNIPS_API_FIXTURE_V1 } from '../../src/shared/tinsnipsApi.fixture'
import { SelectionChanged, UnknownOutcome, type ApproveIntent, type ApproveItem, type ApproveProgress, type SkipInput, type TinSnipsClient } from '../../src/tinsnips/review/client'
import { mapCardAnswer } from '../../src/tinsnips/review/mapAnswer'
import { readPendingDecisions } from '../../src/tinsnips/review/pendingDecisions'
import { refreshFlow } from '../../src/tinsnips/review/queue'
import { loadReturnState, saveReturnState } from '../../src/tinsnips/review/returnState'
import { TinSnipsApp } from '../../src/tinsnips/review/TinSnipsApp'
import type { CardAnswer, CardDetail, CardReceipt, QueueAnswer, QueueCard } from '../../src/tinsnips/review/types'
import { SAMPLE_QUEUE } from './sampleClient'
import { afterDoubleTap } from './taps'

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
  return {
    id,
    title: id,
    destination: 'Done',
    result,
    reason,
    receipt: result === 'accepted' ? `${id} moved to Done in Jira. If this was a mistake, move it back to Ready for Review in Jira.` : null,
  }
}

interface RecordedApprove {
  items: ApproveItem[]
  snapshotId: string
  intent: ApproveIntent
  purpose: 'single' | 'batch' | 'topic'
  onProgress?: (progress: ApproveProgress) => void
  resolve: (receipts: CardReceipt[]) => void
  reject: (err: unknown) => void
}

class ControlledClient implements TinSnipsClient {
  readonly sample = false
  queue: QueueAnswer
  details: Record<string, CardDetail>
  approveCalls: RecordedApprove[] = []
  followCalls: Array<{
    operationId: string
    onProgress: (progress: ApproveProgress) => void
    resolve: (receipts: CardReceipt[] | null) => void
    reject: (err: unknown) => void
  }> = []
  skipCalls: SkipInput[] = []
  skipImpl: (input: SkipInput) => Promise<CardReceipt> = async input => receipt(input.cardId, 'skipped')
  loadQueueImpl: (onCount?: (count: number) => void, wait?: boolean) => Promise<QueueAnswer>
  loadCardImpl: (cardId: string) => Promise<CardAnswer>

  constructor(queue: QueueAnswer, details: Record<string, CardDetail>) {
    this.queue = queue
    this.details = details
    this.loadQueueImpl = async () => this.queue
    this.loadCardImpl = async cardId => ({
      snapshotId: this.queue.snapshotId,
      sample: this.queue.sample,
      liveActionsEnabled: this.queue.liveActionsEnabled,
      card: this.details[cardId]!,
    })
  }

  loadQueue(onCount?: (count: number) => void, wait?: boolean): Promise<QueueAnswer> {
    return this.loadQueueImpl(onCount, wait)
  }

  loadCard(cardId: string, _fresh?: boolean): Promise<CardAnswer> {
    return this.loadCardImpl(cardId)
  }

  skip(input: SkipInput): Promise<CardReceipt> {
    this.skipCalls.push(input)
    return this.skipImpl(input)
  }

  async restoreSkip(): Promise<void> {}

  approve(
    items: ApproveItem[],
    snapshotId: string,
    intent: ApproveIntent,
    purpose: 'single' | 'batch' | 'topic',
    onProgress?: (progress: ApproveProgress) => void,
  ): Promise<CardReceipt[]> {
    return new Promise<CardReceipt[]>((resolve, reject) => {
      this.approveCalls.push({ items, snapshotId, intent, purpose, onProgress, resolve, reject })
    })
  }

  followOperation(operationId: string, onProgress: (progress: ApproveProgress) => void): Promise<CardReceipt[] | null> {
    return new Promise<CardReceipt[] | null>((resolve, reject) => {
      this.followCalls.push({ operationId, onProgress, resolve, reject })
    })
  }
}

function threeCards() {
  const a = makeCard('DEMO-301', 'Sample card A')
  const b = makeCard('DEMO-302', 'Sample card B')
  const c = makeCard('DEMO-303', 'Sample card C')
  return {
    a,
    b,
    c,
    queue: makeQueue([a.row, b.row, c.row]),
    details: { [a.row.id]: a.detail, [b.row.id]: b.detail, [c.row.id]: c.detail },
  }
}

describe('review connection and badge', () => {
  const notice = 'No connection. Decisions are paused.'

  it('shows the offline notice while loading and after a failed initial read', async () => {
    vi.stubGlobal('navigator', { onLine: false })
    const { queue, details } = threeCards()
    const client = new ControlledClient(queue, details)
    let fail!: () => void
    client.loadQueueImpl = () => new Promise((_, reject) => { fail = () => reject(new Error('Read failed')) })
    render(<TinSnipsApp client={client} />)
    expect(screen.getByText(notice)).toBeVisible()
    await act(async () => fail())
    expect(screen.getByRole('button', { name: 'Try again' })).toBeEnabled()
    expect(screen.getByText(notice)).toBeVisible()
  })

  it('shows the connection loss inside the loading card', async () => {
    const network = { onLine: true }
    vi.stubGlobal('navigator', network)
    const { a, queue, details } = threeCards()
    const client = new ControlledClient(queue, details)
    client.loadCardImpl = () => new Promise(() => {})
    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: new RegExp(a.row.title) }))
    const dialog = within(await screen.findByRole('dialog', { name: 'Loading card' }))
    network.onLine = false
    fireEvent(window, new Event('offline'))
    expect(dialog.getByText(notice)).toBeVisible()
    expect(dialog.queryByRole('button', { name: 'Skip' })).toBeNull()
  })

  it('keeps a failed decision paused on the finished screen until reconnect confirms the list', async () => {
    const network = { onLine: true }
    vi.stubGlobal('navigator', network)
    const { a, details } = threeCards()
    const client = new ControlledClient(makeQueue([a.row]), details)
    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: new RegExp(a.row.title) }))
    fireEvent.click(await screen.findByRole('button', { name: 'Accept card' }))
    await act(async () => client.approveCalls[0]!.resolve([receipt(a.row.id, 'failed')]))
    const retry = await screen.findByRole('button', { name: 'Try again' })
    expect(screen.getByRole('button', { name: 'Back to queue' })).toBeVisible()
    network.onLine = false
    fireEvent(window, new Event('offline'))
    expect(screen.getByText(notice)).toBeVisible()
    expect(retry).toBeDisabled()
    fireEvent.click(retry)
    let confirm!: () => void
    client.loadQueueImpl = () => new Promise(resolve => { confirm = () => resolve(client.queue) })
    network.onLine = true
    fireEvent(window, new Event('online'))
    expect(retry).toBeDisabled()
    expect(client.followCalls).toHaveLength(0)
    expect(client.approveCalls).toHaveLength(1)
    await act(async () => confirm())
    expect(retry).toBeEnabled()
  })

  it.each([false, true])('clears only a live badge on initial refusal (sample %s)', async sample => {
    const clearAppBadge = vi.fn()
    vi.stubGlobal('navigator', { onLine: true, clearAppBadge })
    const { queue, details } = threeCards()
    const client = new ControlledClient(queue, details)
    Object.defineProperty(client, 'sample', { value: sample })
    client.loadQueueImpl = async () => { throw Object.assign(new Error('Access refused'), { status: 401 }) }
    render(<TinSnipsApp client={client} />)
    await screen.findByText('Access refused')
    expect(clearAppBadge).toHaveBeenCalledTimes(sample ? 0 : 1)
  })

  it.each([401, 403])('leaves an absent total alone and clears the owner badge on %i', async status => {
    const setAppBadge = vi.fn()
    const clearAppBadge = vi.fn()
    vi.stubGlobal('navigator', { onLine: true, setAppBadge, clearAppBadge })
    const { queue, details } = threeCards()
    const client = new ControlledClient(queue, details)
    render(<TinSnipsApp client={client} />)
    await screen.findByRole('button', { name: /^Individual/ })
    expect(setAppBadge).not.toHaveBeenCalled()
    expect(clearAppBadge).not.toHaveBeenCalled()
    client.queue = { ...queue, counts: { ...queue.counts, waiting: 2 } }
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(setAppBadge).toHaveBeenCalledWith(2)
    client.loadQueueImpl = async () => { throw Object.assign(new Error('Access refused'), { status, code: 'OWNER_AUTH_REQUIRED' }) }
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(clearAppBadge).toHaveBeenCalledOnce()
  })
})

describe('accept and immediate advance', () => {
  it('advances synchronously to a card loaded while the first card was open', async () => {
    const { a, b, details } = threeCards()
    const client = new ControlledClient(makeQueue([a.row]), details)
    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(screen.getByRole('button', { name: /Sample card A/ }))
    await screen.findByRole('dialog', { name: a.row.title })
    client.queue = makeQueue([a.row, b.row])
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    fireEvent.click(screen.getByRole('button', { name: 'Accept card' }))
    expect(screen.getByRole('dialog', { name: b.row.title })).toBeVisible()
    expect(client.approveCalls).toHaveLength(1)
  })

  it('uses the restored snapshot and current detail before accepting a revised skipped card', async () => {
    const { a, b, details } = threeCards()
    const client = new ControlledClient(makeQueue([b.row, { ...a.row, group: 'skipped', skipId: 'skip-a' }]), details)
    let release!: () => void
    const restoring = new Promise<void>(resolve => { release = resolve })
    client.restoreSkip = async () => {
      await restoring
      client.queue = makeQueue([{ ...a.row, resultVersion: 'rechecked' }, b.row], { snapshotId: 'restored' })
      client.details[a.row.id] = { ...a.detail, resultVersion: 'rechecked' }
    }
    const loads = vi.spyOn(client, 'loadCard')
    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(screen.getByRole('button', { name: /Sample card A/ }))
    const loading = within(await screen.findByRole('dialog', { name: 'Loading card' }))
    expect(loading.queryByRole('button', { name: /^(Skip|Send Back|Accept card)$/ })).not.toBeInTheDocument()
    await act(async () => release())
    const button = await screen.findByRole('button', { name: 'Accept card' })
    await waitFor(() => expect(button).toBeEnabled())
    expect(loads).toHaveBeenCalledWith(a.row.id, true)
    fireEvent.click(button)
    expect(client.approveCalls[0]).toMatchObject({ snapshotId: 'restored', items: [{ id: a.row.id, resultVersion: 'rechecked' }] })
    expect(screen.getByRole('dialog', { name: b.row.title })).toBeVisible()
  })

  it('advances at once to preloaded cards while approvals stay pending and distinguishes saving from saved on the last card', async () => {
    const { a, b, details } = threeCards()
    const client = new ControlledClient(makeQueue([a.row, b.row]), details)
    render(<TinSnipsApp client={client} />)

    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(screen.getByRole('button', { name: /Sample card A/ }))
    await screen.findByRole('dialog', { name: 'Sample card A' })
    // Wait until B is preloaded.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Accept card' })).toBeEnabled())
    await new Promise(resolve => setTimeout(resolve, 20))

    // Tap Accept card on A: B opens synchronously without waiting for A's server receipt.
    fireEvent.click(screen.getByRole('button', { name: 'Accept card' }))
    const dialogB = screen.getByRole('dialog', { name: 'Sample card B' })
    expect(within(dialogB).getByRole('button', { name: 'Accept card' })).toBeEnabled()
    expect(within(dialogB).getByRole('button', { name: 'Skip' })).toBeEnabled()
    expect(within(dialogB).getByText('Saving 1 card…')).toBeInTheDocument()
    expect(client.approveCalls).toHaveLength(1)

    // Verify B's pending strip sits outside footer so review controls are not moved/covered.
    const footer = dialogB.querySelector('footer')!
    expect(footer.textContent).not.toContain('Saving 1 card')

    // Accept card B (the last card): finished view immediately shows Saving 2 cards…, never Saved.
    afterDoubleTap()
    fireEvent.click(within(dialogB).getByRole('button', { name: 'Accept card' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByRole('status')).toHaveTextContent('Saving 2 cards…')
    expect(screen.queryByText(/Saved/)).toBeNull()
    expect(screen.queryByText(/moved to Done in Jira/)).toBeNull()
  })

  it('freezes intent on tap and handles out-of-order receipts without bringing old cards back', async () => {
    const { a, b, c, queue, details } = threeCards()
    const client = new ControlledClient(queue, details)
    render(<TinSnipsApp client={client} />)

    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(screen.getByRole('button', { name: /Sample card A/ }))
    await screen.findByRole('dialog', { name: 'Sample card A' })
    // Mutate queue snapshot AFTER A is shown? No, tap Accept card on A, then mutate queue before anything else.
    fireEvent.click(screen.getByRole('button', { name: 'Accept card' }))
    expect(client.approveCalls).toHaveLength(1)
    const callA = client.approveCalls[0]!
    expect(callA.snapshotId).toBe('snap-1')
    expect(callA.items[0]).toMatchObject({
      id: 'DEMO-301',
      packetVersion: 'pkt-DEMO-301-1',
      textVersion: 'txt-DEMO-301-1',
      resultVersion: 'res-DEMO-301-1',
      commentMarks: [{ id: 'c1', at: '2026-12-22T14:50:00Z', hash: 'h-DEMO-301' }],
    })

    // Accept B while A is still pending.
    await screen.findByRole('dialog', { name: 'Sample card B' })
    afterDoubleTap()
    fireEvent.click(screen.getByRole('button', { name: 'Accept card' }))
    expect(client.approveCalls).toHaveLength(2)
    const callB = client.approveCalls[1]!

    // Now C is open. Return B's receipt BEFORE A's receipt (out of order), with an older queue snapshot containing A and B!
    await screen.findByRole('dialog', { name: 'Sample card C' })
    client.queue = makeQueue([a.row, b.row, c.row], { snapshotId: 'snap-older', refreshing: true })
    await act(async () => {
      callB.resolve([receipt('DEMO-302', 'accepted')])
    })
    // Navigation does not jump off C; A is still pending; A and B stay out of the queue.
    expect(screen.getByRole('dialog', { name: 'Sample card C' })).toBeInTheDocument()
    expect(screen.getByText('Saving 1 card…')).toBeInTheDocument()

    // Accept C as well, then finish C before A.
    afterDoubleTap()
    fireEvent.click(screen.getByRole('button', { name: 'Accept card' }))
    expect(screen.getByRole('status')).toHaveTextContent('Saving 2 cards…')
    await act(async () => {
      client.approveCalls[2]!.resolve([receipt('DEMO-303', 'accepted')])
    })
    // Still saving A: finished state must NOT say Saved yet.
    expect(screen.getByRole('status')).toHaveTextContent('Saving 1 card…')
    expect(screen.queryByText(/Saved/)).toBeNull()

    // Resolve A last; now finished state says Saved.
    client.queue = makeQueue([])
    await act(async () => {
      callA.resolve([receipt('DEMO-301', 'accepted')])
    })
    expect(screen.getByRole('status')).toHaveTextContent('Saved 3 cards.')
  })

  it('persists pending decisions before sending and settles by operation id after reload before resending', async () => {
    const { a, b, details } = threeCards()
    const client = new ControlledClient(makeQueue([a.row, b.row]), details)
    const first = render(<TinSnipsApp client={client} />)

    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(screen.getByRole('button', { name: /Sample card A/ }))
    await screen.findByRole('dialog', { name: 'Sample card A' })
    fireEvent.click(screen.getByRole('button', { name: 'Accept card' }))

    const stored = readPendingDecisions(false)
    expect(stored).toHaveLength(1)
    expect(stored[0]!.cardId).toBe('DEMO-301')
    const savedIntent = stored[0]!.intent
    expect(savedIntent).toEqual(client.approveCalls[0]!.intent)

    // Simulate reload mid-flight: unmount and mount a fresh TinSnipsApp with an older queue still listing A.
    first.unmount()
    const reloaded = new ControlledClient(makeQueue([a.row, b.row]), details)
    const second = render(<TinSnipsApp client={reloaded} />)

    // A stays out of the list; followOperation is called FIRST with the saved operationId (and approve is NOT called yet).
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    expect(await screen.findByText('Sample card B')).toBeInTheDocument()
    expect(screen.queryByText('Sample card A')).toBeNull()
    expect(screen.getByText('0 of 2 accepted · 1 saving')).toBeInTheDocument()
    expect(reloaded.followCalls).toHaveLength(1)
    expect(reloaded.followCalls[0]!.operationId).toBe(savedIntent.approveOperationId)
    expect(reloaded.approveCalls).toHaveLength(0)

    await act(async () => {
      reloaded.followCalls[0]!.resolve(null)
    })
    expect(reloaded.approveCalls).toHaveLength(1)
    expect(reloaded.approveCalls[0]!.intent).toEqual(savedIntent)
    expect(reloaded.approveCalls[0]!.snapshotId).toBe('snap-1')
    second.unmount()

    // Case 2: Reload again while pending, and this time server KNOWS the operation -> no resend!
    const thirdClient = new ControlledClient(makeQueue([a.row, b.row]), details)
    render(<TinSnipsApp client={thirdClient} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    await screen.findByText('Sample card B')
    expect(thirdClient.followCalls).toHaveLength(1)
    expect(thirdClient.followCalls[0]!.operationId).toBe(savedIntent.approveOperationId)
    thirdClient.queue = makeQueue([b.row])
    await act(async () => {
      thirdClient.followCalls[0]!.resolve([receipt('DEMO-301', 'accepted')])
    })
    expect(thirdClient.approveCalls).toHaveLength(0)
    expect(readPendingDecisions(false)).toEqual([])
  })

  it('never accepts the next card on a double tap within the tap guard', async () => {
    const { queue, details } = threeCards()
    const client = new ControlledClient(queue, details)
    render(<TinSnipsApp client={client} />)

    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(screen.getByRole('button', { name: /Sample card A/ }))
    await screen.findByRole('dialog', { name: 'Sample card A' })
    const approveA = screen.getByRole('button', { name: 'Accept card' })
    // Rapid double tap at the same place: second tap lands immediately on B's Accept card button.
    fireEvent.click(approveA, { clientX: 300, clientY: 790, detail: 1 })
    const approveB = screen.getByRole('button', { name: 'Accept card' })
    expect(screen.getByRole('dialog', { name: 'Sample card B' })).toBeInTheDocument()
    fireEvent.click(approveB, { clientX: 300, clientY: 790, detail: 1 })
    expect(client.approveCalls).toHaveLength(1)
    expect(client.approveCalls[0]!.items[0]!.id).toBe('DEMO-301')
    expect(screen.getByRole('dialog', { name: 'Sample card B' })).toBeInTheDocument()

    // After the tap guard window, tapping B's Accept card works normally.
    afterDoubleTap()
    fireEvent.click(screen.getByRole('button', { name: 'Accept card' }), { clientX: 300, clientY: 790, detail: 1 })
    expect(client.approveCalls).toHaveLength(2)
    expect(client.approveCalls[1]!.items[0]!.id).toBe('DEMO-302')
  })

  it('recovers from rejection, changed selection, and timeout while reviewing the next card continues', async () => {
    const { a, c, queue, details } = threeCards()
    const client = new ControlledClient(queue, details)
    render(<TinSnipsApp client={client} />)

    // Accept card A (will get SelectionChanged), B (will get timeout), then stay on C.
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(screen.getByRole('button', { name: /Sample card A/ }))
    await screen.findByRole('dialog', { name: 'Sample card A' })
    fireEvent.click(screen.getByRole('button', { name: 'Accept card' }))

    await screen.findByRole('dialog', { name: 'Sample card B' })
    afterDoubleTap()
    fireEvent.click(screen.getByRole('button', { name: 'Accept card' }))

    await screen.findByRole('dialog', { name: 'Sample card C' })
    const [callA, callB] = client.approveCalls

    // A fails with SelectionChanged; B fails with TimeoutError. Reviewing C stays uninterrupted.
    await act(async () => {
      callA!.reject(new SelectionChanged(undefined, '2026-12-27T10:01:00Z'))
      callB!.reject(new UnknownOutcome('Timed out'))
    })
    const dialogC = screen.getByRole('dialog', { name: 'Sample card C' })
    expect(within(dialogC).getByRole('button', { name: 'Accept card' })).toBeEnabled()
    expect(within(dialogC).getByText('Sample card A')).toBeInTheDocument()
    expect(within(dialogC).getByText('This card changed. Take a fresh look before you decide.')).toBeInTheDocument()
    expect(within(dialogC).getByRole('button', { name: 'Look again' })).toBeInTheDocument()
    expect(within(dialogC).getByText('Sample card B')).toBeInTheDocument()
    expect(within(dialogC).getByRole('button', { name: 'Try again' })).toBeInTheDocument()

    // Try again on timed-out B settles by operation ID first before resending.
    fireEvent.click(within(dialogC).getByRole('button', { name: 'Try again' }))
    expect(client.followCalls).toHaveLength(1)
    expect(client.followCalls[0]!.operationId).toBe(callB!.intent.approveOperationId)
    expect(client.approveCalls).toHaveLength(2)
    await act(async () => {
      client.followCalls[0]!.resolve([receipt('DEMO-302', 'accepted')])
    })
    expect(within(dialogC).queryByText('Sample card B')).toBeNull()

    // Look again on changed A reloads and opens A for fresh review without accepting it automatically.
    client.details['DEMO-301'] = { ...a.detail, packetVersion: 'pkt-DEMO-301-2' }
    client.queue = makeQueue([{ ...a.row, packetVersion: 'pkt-DEMO-301-2' }, c.row], { snapshotId: 'snap-2' })
    fireEvent.click(within(dialogC).getByRole('button', { name: 'Look again' }))
    expect(await screen.findByRole('dialog', { name: 'Sample card A' })).toBeInTheDocument()
    expect(client.approveCalls).toHaveLength(2)
  })

  it('allows skip, send back, batch, and topic-list acceptance while single acceptances are pending', async () => {
    const { a, b, c, details } = threeCards()
    const topicCard = {
      id: 'DEMO-401',
      title: 'Sample topic card',
      line: 'The topic line stays clear.',
      destination: 'Done' as const,
      cardUrl: 'https://example.test/browse/DEMO-401',
      liveActionAllowed: true,
      packetVersion: 'pkt-401',
      textVersion: 'txt-401',
      commentMarks: [],
      verdictAt: null,
      ownerQuestion: null,
    }
    const exportCard = {
      id: 'DEMO-303',
      title: c.row.title,
      line: 'The export line stays clear.',
      destination: 'Done' as const,
      cardUrl: c.row.cardUrl,
      liveActionAllowed: true,
      packetVersion: c.row.packetVersion,
      textVersion: c.row.textVersion,
      commentMarks: [],
      verdictAt: c.row.verdictAt ?? null,
      ownerQuestion: null,
    }
    const queue = makeQueue([a.row, b.row, { ...c.row, topic: 'Export' }], {
      topics: [{ name: 'Checkout', cards: [topicCard] }, { name: 'Export', cards: [exportCard] }],
    })
    const client = new ControlledClient(queue, details)
    render(<TinSnipsApp client={client} />)

    // Accept A (stays pending).
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(screen.getByRole('button', { name: /Sample card A/ }))
    await screen.findByRole('dialog', { name: 'Sample card A' })
    fireEvent.click(screen.getByRole('button', { name: 'Accept card' }))
    await screen.findByRole('dialog', { name: 'Sample card B' })

    // Send back B while A is still pending.
    client.skipImpl = async input => {
      client.queue = makeQueue([a.row, { ...c.row, topic: 'Export' }], {
        topics: [{ name: 'Checkout', cards: [topicCard] }, { name: 'Export', cards: [exportCard] }],
      })
      return receipt(input.cardId, 'skipped')
    }
    fireEvent.click(screen.getByRole('button', { name: 'Send Back' }))
    const sheet = screen.getByRole('dialog', { name: 'What should the team change?' })
    fireEvent.change(within(sheet).getByLabelText('Review note'), { target: { value: 'Needs clearer label.' } })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Send Back' }))
    await waitFor(() => expect(client.skipCalls).toHaveLength(1))

    // Send Back closes and returns to the queue while A is still pending; switch to Bulk without blocking.
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /What should the team change/ })).toBeNull())
    fireEvent.click(await screen.findByRole('button', { name: /^Bulk/ }))
    vi.useFakeTimers()
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
      fireEvent.click(screen.getByRole('button', { name: 'Accept 1 card' }))
      const topicCalls = client.approveCalls.filter(call => call.purpose === 'topic')
      expect(topicCalls[0]!.items.map(item => item.id)).toEqual(['DEMO-401'])
      await act(async () => {
        topicCalls[0]!.resolve([receipt('DEMO-401', 'accepted')])
      })

      // Next topic (Export, purpose 'topic') opens and accepts after the 650ms double-tap lock.
      await act(async () => { await vi.advanceTimersByTimeAsync(700) })
      fireEvent.click(screen.getByRole('button', { name: 'Accept 1 card' }))
      const secondTopicCall = client.approveCalls.filter(call => call.purpose === 'topic')[1]!
      expect(secondTopicCall.items.map(item => item.id)).toEqual(['DEMO-303'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('advances across multiple taken-out topic cards immediately without false changed-card closes', async () => {
    const t1 = makeCard('DEMO-401', 'Topic card 1', 'needs_input')
    const t2 = makeCard('DEMO-402', 'Topic card 2', 'needs_input')
    for (const detail of [t1.detail, t2.detail]) {
      Object.assign(detail, { resultVersion: undefined, verdictAt: null, ownerQuestion: null, commentMarks: [] })
    }
    localStorage.setItem('tinsnips.takenOut', JSON.stringify({
      'DEMO-401': { textVersion: 'txt-DEMO-401-1', line: 'Topic line 1', destination: 'Done' },
      'DEMO-402': { textVersion: 'txt-DEMO-402-1', line: 'Topic line 2', destination: 'Done' },
    }))
    const queue = makeQueue([], {
      topics: [{
        name: 'Checkout',
        cards: [
          { id: 'DEMO-401', title: 'Topic card 1', line: 'Topic line 1', destination: 'Done', cardUrl: null,
            liveActionAllowed: true, packetVersion: 'pkt-DEMO-401-1', textVersion: 'txt-DEMO-401-1', commentMarks: [] },
          { id: 'DEMO-402', title: 'Topic card 2', line: 'Topic line 2', destination: 'Done', cardUrl: null,
            liveActionAllowed: true, packetVersion: 'pkt-DEMO-402-1', textVersion: 'txt-DEMO-402-1', commentMarks: [] },
        ],
      }],
    })
    const client = new ControlledClient(queue, { 'DEMO-401': t1.detail, 'DEMO-402': t2.detail })
    render(<TinSnipsApp client={client} />)

    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(await screen.findByText('Topic line 1'))
    await screen.findByRole('dialog', { name: 'Topic line 1' })
    fireEvent.click(screen.getByRole('button', { name: 'Accept card' }))

    expect(screen.getByRole('dialog', { name: 'Topic line 2' })).toBeInTheDocument()
    expect(screen.queryByText('This card changed.')).toBeNull()
    expect(client.approveCalls[0]!.purpose).toBe('topic')
    client.loadQueueImpl = async () => {
      client.loadQueueImpl = () => new Promise(() => {})
      return makeQueue([], { refreshing: true })
    }
    await act(async () => client.approveCalls[0]!.resolve([receipt(t1.row.id, 'accepted')]))
    expect(screen.getByRole('dialog', { name: 'Topic line 2' })).toBeVisible()
    expect(screen.queryByText(/This card changed/)).toBeNull()
  })

  it('shows list-row title, area, and destination without an empty screen when the next card detail is still loading', async () => {
    const { a, b, queue, details } = threeCards()
    let releaseB!: () => void
    const client = new ControlledClient(makeQueue([a.row, b.row]), details)
    client.loadCardImpl = async id => {
      if (id === 'DEMO-302') await new Promise<void>(resolve => { releaseB = resolve })
      return { snapshotId: queue.snapshotId, sample: false, liveActionsEnabled: true, card: details[id]! }
    }
    render(<TinSnipsApp client={client} />)

    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(screen.getByRole('button', { name: /Sample card A/ }))
    await screen.findByRole('dialog', { name: 'Sample card A' })
    fireEvent.click(screen.getByRole('button', { name: 'Accept card' }))

    const loading = screen.getByRole('dialog')
    expect(within(loading).getByRole('heading', { name: 'Sample card B' })).toBeInTheDocument()
    expect(within(loading).getByText(/Sample storefront · DEMO-302/)).toBeInTheDocument()
    expect(within(loading).getByText(/Accepting moves this card to/)).toBeInTheDocument()
    expect(within(loading).getByText('The details are still loading.')).toBeVisible()
    expect(within(loading).getByRole('button', { name: 'Close' })).toBeEnabled()
    expect(within(loading).queryByRole('button', { name: 'Accept card' })).toBeNull()
    expect(client.approveCalls).toHaveLength(1)

    afterDoubleTap(1000)
    releaseB()
    const loadedB = await screen.findByRole('dialog', { name: 'Sample card B' })
    fireEvent.click(within(loadedB).getByRole('button', { name: 'Accept card' }))
    expect(client.approveCalls).toHaveLength(2)
  })

  it('keeps saved revisions through a refreshing display response and reload until the review cycle changes', async () => {
    const { a, b, queue, details } = threeCards()
    const client = new ControlledClient(queue, details)
    const first = render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(screen.getByRole('button', { name: new RegExp(a.row.title) }))
    fireEvent.click(await screen.findByRole('button', { name: 'Accept card' }))
    const reads: boolean[] = []
    client.loadQueueImpl = async (_, wait) => {
      reads.push(Boolean(wait))
      return reads.length === 1 ? makeQueue([b.row], { refreshing: true }) : queue
    }
    await act(async () => client.approveCalls[0]!.resolve([receipt(a.row.id, 'accepted')]))
    expect(reads).toEqual([false])
    expect(readPendingDecisions(false)[0]).toMatchObject({ state: 'saved', item: { reviewCycleId: a.detail.reviewCycleId } })
    first.unmount()
    const second = render(<TinSnipsApp client={new ControlledClient(queue, details)} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    await screen.findByText(b.row.title)
    expect(screen.queryByText(a.row.title)).toBeNull()
    second.unmount()
    const changed = makeQueue([{ ...a.row, reviewCycleId: 'rc-next' }])
    render(<TinSnipsApp client={new ControlledClient(changed, details)} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    expect(await screen.findByText(a.row.title)).toBeVisible()
    expect(readPendingDecisions(false)).toEqual([])
  })

  it('keeps uncertain cards out of single, topic and batch selection', async () => {
    const { a, b, details } = threeCards()
    const exportTopic = { name: 'Export', cards: [{ ...b.row, line: b.row.title, destination: 'Done' as const }] }
    const client = new ControlledClient(makeQueue([a.row, { ...b.row, topic: 'Export' }], { topics: [exportTopic] }), details)
    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(screen.getByRole('button', { name: new RegExp(a.row.title) }))
    fireEvent.click(await screen.findByRole('button', { name: 'Accept card' }))
    client.queue = makeQueue([a.row, { ...b.row, topic: 'Export' }], {
      topics: [
        { name: 'Checkout', cards: [{ ...a.row, line: 'Unsettled topic card', destination: 'Done' }] },
        { name: 'Export', cards: [{ ...b.row, line: b.row.title, destination: 'Done' }] },
      ],
    })
    await act(async () => client.approveCalls[0]!.resolve([receipt(a.row.id, 'uncertain')]))
    fireEvent.click(await screen.findByRole('button', { name: 'Back to queue' }))
    expect(screen.queryByRole('button', { name: new RegExp(a.row.title) })).toBeNull()
    expect(screen.getByRole('button', { name: 'Try again' })).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: /^Bulk/ }))
    expect(screen.queryByText('Checkout')).toBeNull()
    expect(screen.getByRole('button', { name: 'Accept 1 card' })).toBeEnabled()
  })

  it('keeps Look again pending if the reviewer moves on during its read', async () => {
    const { a, c, queue, details } = threeCards()
    const client = new ControlledClient(queue, details)
    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(screen.getByRole('button', { name: new RegExp(a.row.title) }))
    fireEvent.click(await screen.findByRole('button', { name: 'Accept card' }))
    await act(async () => client.approveCalls[0]!.reject(new SelectionChanged(undefined, '2026-12-27T10:01:00Z')))
    let finish!: (queue: QueueAnswer) => void
    client.loadQueueImpl = () => new Promise(resolve => { finish = resolve })
    fireEvent.click(await screen.findByRole('button', { name: 'Look again' }))
    afterDoubleTap()
    fireEvent.click(screen.getByRole('button', { name: 'Accept card' }))
    await act(async () => finish(queue))
    expect(await screen.findByRole('dialog', { name: c.row.title })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Look again' })).toBeEnabled()
    expect(readPendingDecisions(false).map(entry => entry.intent)).toEqual(client.approveCalls.map(call => call.intent))
  })

  it('opens, sends and advances in memory when browser storage is denied', async () => {
    const { a, b, queue, details } = threeCards()
    const client = new ControlledClient(queue, details)
    const denied = () => { throw new DOMException('Unavailable', 'SecurityError') }
    const storage = (['getItem', 'setItem', 'removeItem', 'clear', 'key'] as const)
      .map(method => vi.spyOn(Storage.prototype, method).mockImplementation(denied))
    try {
      render(<TinSnipsApp client={client} />)
      fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
      fireEvent.click(screen.getByRole('button', { name: new RegExp(a.row.title) }))
      fireEvent.click(await screen.findByRole('button', { name: 'Accept card' }))
      const next = await screen.findByRole('dialog', { name: b.row.title })
      expect(within(next).getByText(/Keep this page open until this is saved/)).toBeVisible()
      expect(client.approveCalls).toHaveLength(1)
      expect(client.approveCalls[0]!.items[0]!.id).toBe(a.row.id)
    } finally {
      storage.forEach(mock => mock.mockRestore())
    }
  })

  it('shows the unsaved reason on the next card and restores the failed card in place', async () => {
    const { a, b, c, queue, details } = threeCards()
    const client = new ControlledClient(queue, details)
    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(screen.getByRole('button', { name: new RegExp(b.row.title) }))
    fireEvent.click(await screen.findByRole('button', { name: 'Accept card' }))
    const next = await screen.findByRole('dialog', { name: c.row.title })
    const reason = 'Not saved. Jira was busy. The card is still in your list, please accept it again.'
    await act(async () => client.approveCalls[0]!.resolve([receipt(b.row.id, 'failed', reason)]))
    expect(within(next).getByText(reason)).toBeVisible()
    fireEvent.click(within(next).getByRole('button', { name: 'Close' }))
    const rows = screen.getAllByRole('button', { name: /Sample card [ABC]/ })
    expect(rows.map(row => row.textContent)).toEqual([a, b, c].map(card => expect.stringContaining(card.row.title)))
    expect(client.approveCalls).toHaveLength(1)
  })

  it('drops a retried card ahead when a complete list confirms it has gone', async () => {
    const { a, b, c, queue, details } = threeCards()
    const client = new ControlledClient(queue, details)
    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(screen.getByRole('button', { name: new RegExp(b.row.title) }))
    fireEvent.click(await screen.findByRole('button', { name: 'Accept card' }))
    await act(async () => client.approveCalls[0]!.resolve([receipt(b.row.id, 'failed')]))
    fireEvent.click(await screen.findByRole('button', { name: 'Close' }))
    fireEvent.click(screen.getByRole('button', { name: new RegExp(a.row.title) }))
    const dialog = await screen.findByRole('dialog', { name: a.row.title })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Try again' }))
    await act(async () => client.followCalls[0]!.resolve([receipt(b.row.id, 'failed')]))
    client.queue = makeQueue([c.row, a.row])
    await act(async () => client.approveCalls[1]!.resolve([receipt(b.row.id, 'accepted')]))
    expect(within(dialog).queryByText('1 of 2')).toBeNull()
    afterDoubleTap()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Accept card' }))
    expect(await screen.findByRole('dialog', { name: c.row.title })).toBeVisible()
  })

  it('takes a changed card out of its new topic before opening it for review', async () => {
    const { a, b, queue, details } = threeCards()
    const client = new ControlledClient(queue, details)
    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(screen.getByRole('button', { name: new RegExp(a.row.title) }))
    fireEvent.click(await screen.findByRole('button', { name: 'Accept card' }))
    await act(async () => client.approveCalls[0]!.reject(new SelectionChanged(undefined, '2026-12-27T10:01:00Z')))
    const row = { ...a.row, topic: 'Checkout', group: 'gathering' as const, textVersion: 'new-text' }
    client.details[row.id] = { ...a.detail, gathering: true, textVersion: row.textVersion }
    client.queue = makeQueue([row, b.row], {
      topics: [{ name: 'Checkout', cards: [{ ...row, destination: 'Done', line: 'Updated checkout line' }] }],
    })
    fireEvent.click(await screen.findByRole('button', { name: 'Look again' }))
    const dialog = await screen.findByRole('dialog', { name: 'Updated checkout line' })
    expect(readPendingDecisions(false)).toEqual([])
    afterDoubleTap()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Accept card' }))
    expect(client.approveCalls[1]).toMatchObject({ purpose: 'topic', items: [{ id: row.id, textVersion: row.textVersion }] })
  })

  it('does not reopen B from a refreshing list while A is open and B has left review', async () => {
    const { a, b, details } = threeCards()
    const queue = makeQueue([b.row, a.row])
    const client = new ControlledClient(queue, details)
    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: new RegExp(b.row.title) }))
    fireEvent.click(await screen.findByRole('button', { name: 'Accept card' }))
    await act(async () => client.approveCalls[0]!.reject(new SelectionChanged()))
    client.queue = { ...queue, refreshing: true }
    fireEvent.click(await screen.findByRole('button', { name: 'Look again' }))
    expect(await screen.findByText(/Could not open Sample card B/)).toBeVisible()
    expect(screen.getByRole('dialog', { name: a.row.title })).toBeVisible()
    expect(readPendingDecisions(false)).toHaveLength(1)
    client.queue = makeQueue([a.row])
    fireEvent.click(screen.getByRole('button', { name: 'Look again' }))
    expect(await screen.findByText(/Sample card B is no longer in the review queue/)).toBeVisible()
    expect(screen.getByRole('dialog', { name: a.row.title })).toBeVisible()
    expect(readPendingDecisions(false)).toEqual([])
  })

  it('keeps a failed approval retryable until the queue is checked', async () => {
    const { a, queue, details } = threeCards()
    const client = new ControlledClient(queue, details)
    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: new RegExp(a.row.title) }))
    fireEvent.click(await screen.findByRole('button', { name: 'Accept card' }))
    await act(async () => client.approveCalls[0]!.resolve([receipt(a.row.id, 'failed')]))
    client.queue = { ...queue, refreshing: true }
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }))
    await act(async () => client.followCalls[0]!.resolve([receipt(a.row.id, 'failed')]))
    expect(client.approveCalls).toHaveLength(1)
    expect(screen.getByRole('button', { name: 'Try again' })).toBeEnabled()
    client.queue = queue
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await act(async () => client.followCalls[1]!.resolve([receipt(a.row.id, 'failed')]))
    expect(client.approveCalls).toHaveLength(2)
  })

  it('retains a missing recovery target until a complete list confirms its absence', async () => {
    const { a, b, queue, details } = threeCards()
    const client = new ControlledClient(queue, details)
    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(screen.getByRole('button', { name: new RegExp(a.row.title) }))
    fireEvent.click(await screen.findByRole('button', { name: 'Accept card' }))
    await act(async () => client.approveCalls[0]!.reject(new SelectionChanged(undefined, '2026-12-27T10:01:00Z')))
    client.queue = makeQueue([b.row], { coverageReason: 'Incomplete sample list' })
    fireEvent.click(await screen.findByRole('button', { name: 'Look again' }))
    expect(await screen.findByText(/Could not open Sample card A/)).toBeVisible()
    expect(readPendingDecisions(false)).toHaveLength(1)
    client.queue = makeQueue([b.row])
    fireEvent.click(screen.getByRole('button', { name: 'Look again' }))
    expect(await screen.findByText(/Sample card A is no longer in the review queue/)).toBeVisible()
    expect(readPendingDecisions(false)).toEqual([])
    expect(screen.getByRole('dialog', { name: b.row.title })).toBeVisible()
  })

  it('names a failed Look again read on the open card and keeps the decision', async () => {
    const { a, b, queue, details } = threeCards()
    const client = new ControlledClient(queue, details)
    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(screen.getByRole('button', { name: new RegExp(a.row.title) }))
    fireEvent.click(await screen.findByRole('button', { name: 'Accept card' }))
    await act(async () => client.approveCalls[0]!.reject(new SelectionChanged(undefined, '2026-12-27T10:01:00Z')))
    client.loadQueueImpl = async () => { throw new Error('List unavailable') }
    const card = within(await screen.findByRole('dialog', { name: b.row.title }))
    fireEvent.click(card.getByRole('button', { name: 'Look again' }))
    expect(await card.findByText(/Could not open Sample card A. List unavailable/)).toBeVisible()
    expect(card.getByRole('button', { name: 'Look again' })).toBeEnabled()
    expect(readPendingDecisions(false)).toHaveLength(1)
  })

  it.each(['current', 'next', 'manual'])('waits for missing saved rows before restoring the flow (%s)', async scenario => {
    const { a, b, c, queue, details } = threeCards()
    saveReturnState({
      cardId: a.row.id, flowIds: queue.cards.map(row => row.id), revision: a.detail.revision ?? a.detail.packetVersion,
      chapterId: null, timeS: 0, playing: false, selectedIds: [],
    })
    const partial = makeQueue([scenario === 'current' ? b.row : a.row, c.row], { refreshing: true })
    const client = new ControlledClient(partial, details)
    let finish!: (answer: QueueAnswer) => void
    let reads = 0
    client.loadQueueImpl = async (_, wait) => {
      expect(wait).toBeFalsy()
      if (++reads === 1) return partial
      return new Promise<QueueAnswer>(resolve => { finish = resolve })
    }
    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    const row = await screen.findByRole('button', { name: new RegExp(c.row.title) })
    expect(screen.queryByText(/no longer in the queue/)).toBeNull()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(loadReturnState()?.cardId).toBe(a.row.id)
    if (scenario === 'manual') {
      fireEvent.click(row)
      await screen.findByRole('dialog', { name: c.row.title })
    }
    expect(reads).toBe(1)
    fireEvent(document, new Event('visibilitychange'))
    await act(async () => finish(queue))
    expect(loadReturnState()).toBeNull()
    if (scenario !== 'manual') {
      for (const item of [a, b]) {
        const dialog = await screen.findByRole('dialog', { name: item.row.title })
        afterDoubleTap()
        fireEvent.click(within(dialog).getByRole('button', { name: 'Accept card' }))
      }
    }
    expect(await screen.findByRole('dialog', { name: c.row.title })).toBeVisible()
  })

  it('skips a future row moved to gathering on reload', async () => {
    const { a, b, c, queue, details } = threeCards()
    const client = new ControlledClient(queue, details)
    const first = render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(screen.getByRole('button', { name: new RegExp(a.row.title) }))
    await screen.findByRole('dialog', { name: a.row.title })
    window.dispatchEvent(new Event('pagehide'))
    first.unmount()
    client.queue = makeQueue([a.row, { ...b.row, group: 'gathering' }, c.row])
    render(<TinSnipsApp client={client} />)
    await screen.findByRole('dialog', { name: a.row.title })
    fireEvent.click(screen.getByRole('button', { name: 'Accept card' }))
    expect(await screen.findByRole('dialog', { name: c.row.title })).toBeVisible()
  })

  it('keeps both eligible cards ahead when the current group changes twice', () => {
    const { a, b, c, queue } = threeCards()
    const first = refreshFlow(queue.cards, a.row, makeQueue([{ ...a.row, group: 'needs_input' }, b.row, c.row]), true)
    const second = refreshFlow(first, first[0]!, makeQueue([c.row, { ...b.row, group: 'needs_input' }, a.row]), true)
    expect(second.map(card => card.id)).toEqual([a.row.id, b.row.id, c.row.id])
  })

  it.each(['Close', 'Back', 'immediate close'])('closes with %s without waiting for a receipt', async action => {
    const { a, b, queue, details } = threeCards()
    const client = new ControlledClient(queue, details)
    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(screen.getByRole('button', { name: new RegExp(a.row.title) }))
    if (action !== 'immediate close') {
      fireEvent.click(await screen.findByRole('button', { name: 'Accept card' }))
      await screen.findByRole('dialog', { name: b.row.title })
    }
    if (action === 'Back') {
      history.replaceState({}, '')
      fireEvent(window, new PopStateEvent('popstate'))
    } else fireEvent.click(await screen.findByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    if (action === 'immediate close') return
    await act(async () => client.approveCalls[0]!.resolve([receipt(a.row.id, 'accepted')]))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByText(/moved to Done in Jira/)).toBeNull()
    expect(screen.getByText(/1 of 3 accepted/)).toBeVisible()
  })

  it.each(['failed', 'uncertain', 'two saved'] as const)('keeps background results behind a send-back sheet (%s)', async outcome => {
    const { a, b, c, queue, details } = threeCards()
    const client = new ControlledClient(queue, details)
    const finish: Array<(result: CardReceipt) => void> = []
    client.skipImpl = () => new Promise(resolve => { finish.push(resolve) })
    render(<TinSnipsApp client={client} />)
    const two = outcome === 'two saved'
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(screen.getByRole('button', { name: new RegExp(a.row.title) }))
    for (const _item of two ? [a, b] : [a]) {
      fireEvent.click(await screen.findByRole('button', { name: 'Send Back' }))
      const sheet = screen.getByRole('dialog', { name: 'What should the team change?' })
      fireEvent.change(within(sheet).getByLabelText('Review note'), { target: { value: 'Fix spacing' } })
      fireEvent.click(within(sheet).getByRole('button', { name: 'Send Back' }))
    }
    const open = two ? c : b
    await screen.findByRole('dialog', { name: open.row.title })
    fireEvent.click(await screen.findByRole('button', { name: 'Send Back' }))
    vi.useFakeTimers()
    await act(async () => {
      if (outcome === 'two saved') {
        client.queue = makeQueue([c.row])
        finish[0]!(receipt(a.row.id, 'skipped'))
        finish[1]!(receipt(b.row.id, 'skipped'))
      } else finish[0]!(receipt(a.row.id, outcome, 'No answer'))
    })
    await act(async () => { await vi.advanceTimersByTimeAsync(10000) })
    history.replaceState({ tinsnips: open.row.id }, '')
    fireEvent(window, new PopStateEvent('popstate'))
    if (two) {
      expect(screen.getByText('DEMO-301 sent back.')).toBeVisible()
      expect(screen.getByText('DEMO-302 sent back.')).toBeVisible()
      await act(async () => { await vi.advanceTimersByTimeAsync(4500) })
      expect(screen.queryByText(/sent back\./)).toBeNull()
    } else {
      const dialog = screen.getByRole('dialog')
      expect(screen.getByText(/No answer/)).toBeVisible()
      fireEvent.click(within(dialog.querySelector('nav')!).getByRole('button', { name: 'Close' }))
      await act(async () => { await vi.advanceTimersByTimeAsync(10000) })
      expect(screen.getByText('DEMO-301')).toBeVisible()
      expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument()
    }
    expect(client.skipCalls).toHaveLength(two ? 2 : 1)
  })

  it.each(['close', 'Back', 'failure', 'unknown'])('leaves a slow send back independent of the active card on %s', async action => {
    const { a, b, c, queue, details } = threeCards()
    const client = new ControlledClient(queue, details)
    let finish!: (result: CardReceipt) => void
    client.skipImpl = () => new Promise(resolve => { finish = resolve })
    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(screen.getByRole('button', { name: new RegExp(a.row.title) }))
    fireEvent.click(await screen.findByRole('button', { name: 'Send Back' }))
    const sheet = screen.getByRole('dialog', { name: 'What should the team change?' })
    fireEvent.change(within(sheet).getByLabelText('Review note'), { target: { value: 'Fix spacing' } })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Send Back' }))
    // Send Back closes the sheet and opens the next card immediately.
    expect(screen.queryByRole('dialog', { name: 'What should the team change?' })).toBeNull()
    await screen.findByRole('dialog', { name: b.row.title })
    if (action === 'Back') {
      afterDoubleTap()
      fireEvent.click(screen.getByRole('button', { name: 'Accept card' }))
      expect(client.approveCalls[0]!.items[0]!.id).toBe(b.row.id)
    }
    const title = action === 'Back' ? c.row.title : b.row.title
    await screen.findByRole('dialog', { name: title })
    const result = action === 'failure' ? 'failed' : action === 'unknown' ? 'uncertain' : 'skipped'
    if (result === 'skipped') client.queue = makeQueue([b.row, c.row])
    await act(async () => finish(receipt(a.row.id, result, result === 'skipped' ? 'Fix spacing' : 'No answer')))
    const card = within(screen.getByRole('dialog', { name: title }))
    expect(card.getByText(result === 'skipped' ? 'DEMO-301 sent back.' : /No answer/)).toBeVisible()
    expect(card.queryByText(/This card changed/)).toBeNull()
    expect(client.skipCalls).toHaveLength(1)
  })

  it.each([false, true])('shows a changed revision only without an own save (saving %s)', async saving => {
    const { a, b, details } = threeCards()
    const client = new ControlledClient(makeQueue([a.row, b.row]), details)
    client.skipImpl = () => new Promise(() => {})
    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(screen.getByRole('button', { name: new RegExp(a.row.title) }))
    await screen.findByRole('dialog', { name: a.row.title })
    const answer = await client.loadCard(a.row.id)
    const readCard = client.loadCardImpl.bind(client)
    let finish!: (answer: CardAnswer) => void
    client.loadCardImpl = id => id === a.row.id ? new Promise(resolve => { finish = resolve }) : readCard(id)
    fireEvent(document, new Event('visibilitychange'))
    if (saving) {
      fireEvent.click(screen.getByRole('button', { name: 'Send Back' }))
      const sheet = screen.getByRole('dialog', { name: 'What should the team change?' })
      fireEvent.change(within(sheet).getByLabelText('Review note'), { target: { value: 'Fix spacing' } })
      fireEvent.click(within(sheet).getByRole('button', { name: 'Send Back' }))
      expect(client.skipCalls).toHaveLength(1)
      await act(async () => finish({ ...answer, card: { ...a.detail, revision: 'updated', title: 'Updated sample' } }))
      expect(screen.getByRole('dialog', { name: b.row.title })).toBeVisible()
      expect(screen.queryByText(/This card changed. Take a fresh look/)).toBeNull()
      return
    }
    await act(async () => finish({ ...answer, card: { ...a.detail, revision: 'updated', title: 'Updated sample' } }))
    expect(screen.getByRole('dialog', { name: 'Updated sample' })).toBeVisible()
    expect(screen.queryByText(/This card changed. Take a fresh look/)).toBeVisible()
  })

  it('hands playback to native controls through pause and refusal and resets for another recording', async () => {
    const { a, queue, details } = threeCards()
    a.detail.chapters = []
    a.detail.recordings = [{ src: '/one.mp4', label: 'First sample' }, { src: '/two.mp4', label: 'Second sample' }]
    Object.assign(a.detail.media, { kind: 'video', sourceState: 'available', originalSrc: '/one.mp4', clipSrc: null })
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('Blocked'))
    try {
      render(<TinSnipsApp client={new ControlledClient(queue, details)} />)
      fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(screen.getByRole('button', { name: new RegExp(a.row.title) }))
      const dialog = await screen.findByRole('dialog', { name: a.row.title })
      const video = dialog.querySelector('video')!
      const button = () => within(dialog).queryByRole('button', { name: 'Play clip with sound' })
      expect(video.controls).toBe(false)
      fireEvent.click(button()!)
      fireEvent.play(video)
      fireEvent.pause(video)
      expect(button()).toBeNull()
      expect(video.controls).toBe(true)
      fireEvent.click(within(dialog).getByRole('button', { name: 'Second sample' }))
      expect(video.controls).toBe(false)
      expect(video.currentTime).toBe(0)
      await act(async () => { fireEvent.click(button()!) })
      expect(button()).toBeNull()
      expect(video.controls).toBe(true)
      expect(play).toHaveBeenCalledTimes(2)
    } finally {
      play.mockRestore()
    }
  })

  it.each([false, true])('returns only after the last receipt unless interrupted (tap %s)', async tap => {
    const { a, details } = threeCards()
    const client = new ControlledClient(makeQueue([a.row]), details)
    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(screen.getByRole('button', { name: new RegExp(a.row.title) }))
    const approve = await screen.findByRole('button', { name: 'Accept card' })
    vi.useFakeTimers()
    fireEvent.click(approve)
    await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
    expect(screen.getByRole('status')).toHaveTextContent('Saving 1 card')
    if (tap) fireEvent.click(screen.getByRole('status'))
    client.queue = makeQueue([])
    await act(async () => client.approveCalls[0]!.resolve([receipt(a.row.id, 'accepted')]))
    expect(screen.getByRole('status')).toHaveTextContent('Saved')
    await act(async () => { await vi.advanceTimersByTimeAsync(1499) })
    expect(screen.getByRole('button', { name: 'Back to queue' })).toBeEnabled()
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    if (tap) fireEvent.click(screen.getByRole('button', { name: 'Back to queue' }))
    else expect(screen.getByText(/1 of 1 accepted/)).toBeVisible()
    expect(screen.queryByText(/moved to Done in Jira/)).toBeNull()
    expect(screen.queryByRole('button', { name: 'Back to queue' })).toBeNull()
  })

  it('keeps evidence open when Look again finishes after More opens', async () => {
    const { a, b, queue, details } = threeCards()
    const client = new ControlledClient(queue, details)
    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(screen.getByRole('button', { name: new RegExp(a.row.title) }))
    fireEvent.click(await screen.findByRole('button', { name: 'Accept card' }))
    await act(async () => client.approveCalls[0]!.reject(new SelectionChanged(undefined, '2026-12-27T10:01:00Z')))
    let finish!: (answer: QueueAnswer) => void
    client.loadQueueImpl = () => new Promise(resolve => { finish = resolve })
    const dialog = await screen.findByRole('dialog', { name: b.row.title })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Look again' }))
    fireEvent.click(within(dialog).getByText('more'))
    await act(async () => finish(queue))
    expect(within(dialog).getByText(/Checks and evidence/)).toBeVisible()
    expect(within(dialog).getByRole('button', { name: 'Look again' })).toBeVisible()
  })

  it('shows the final send-back reason alongside the saved approval', async () => {
    const { a, b, details } = threeCards()
    const client = new ControlledClient(makeQueue([a.row, b.row]), details)
    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(screen.getByRole('button', { name: new RegExp(a.row.title) }))
    fireEvent.click(await screen.findByRole('button', { name: 'Accept card' }))
    await act(async () => client.approveCalls[0]!.resolve([receipt(a.row.id, 'accepted')]))
    fireEvent.click(await screen.findByRole('button', { name: 'Send Back' }))
    const sheet = screen.getByRole('dialog', { name: 'What should the team change?' })
    fireEvent.change(within(sheet).getByLabelText('Review note'), { target: { value: 'Fix checkout spacing' } })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Send Back' }))
    expect(await screen.findByText('DEMO-302 sent back.')).toBeVisible()
    expect(screen.queryByText(/moved to Queued in Jira/)).toBeNull()
    expect(screen.getByText(/DEMO-301 accepted/)).toBeVisible()
    expect(screen.queryByText(/moved to Done in Jira/)).toBeNull()
  })

  it('moves past a loading detail without approving it', async () => {
    const { a, b, c, queue, details } = threeCards()
    const client = new ControlledClient(queue, details)
    const read = client.loadCardImpl
    client.loadCardImpl = id => id === b.row.id ? new Promise(() => {}) : read(id)
    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(screen.getByRole('button', { name: new RegExp(a.row.title) }))
    fireEvent.click(await screen.findByRole('button', { name: 'Accept card' }))
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    expect(await screen.findByRole('dialog', { name: c.row.title })).toBeVisible()
    expect(client.approveCalls).toHaveLength(1)
  })

  it('preloads three successive details independently and allows leaving a slow card', async () => {
    const cards = Array.from({ length: 5 }, (_, i) => makeCard(`DEMO-${501 + i}`, `Sample ${i + 1}`))
    const client = new ControlledClient(makeQueue(cards.map(c => c.row)), Object.fromEntries(cards.map(c => [c.row.id, c.detail])))
    const read = client.loadCardImpl
    const reads: string[] = []
    client.loadCardImpl = async id => {
      if (id !== 'DEMO-501') {
        reads.push(id)
        await new Promise(resolve => setTimeout(resolve, 1000))
      }
      return read(id)
    }
    vi.useFakeTimers()
    try {
      render(<TinSnipsApp client={client} />)
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
      fireEvent.click(screen.getByRole('button', { name: /^Individual/ }))
      fireEvent.click(screen.getByRole('button', { name: /Sample 1/ }))
      await act(async () => { await vi.advanceTimersByTimeAsync(999) })
      expect(reads).toEqual(['DEMO-502', 'DEMO-503', 'DEMO-504'])
      await act(async () => { await vi.advanceTimersByTimeAsync(1) })
      expect(reads).toEqual(['DEMO-502', 'DEMO-503', 'DEMO-504'])
      for (const title of ['Sample 2', 'Sample 3', 'Sample 4']) {
        fireEvent.click(screen.getByRole('button', { name: 'Accept card' }))
        expect(screen.getByRole('dialog', { name: title })).toBeVisible()
        afterDoubleTap()
      }
      fireEvent.click(screen.getByRole('button', { name: 'Accept card' }))
      expect(screen.getByText('The details are still loading.')).toBeVisible()
      fireEvent.click(screen.getByRole('button', { name: 'Close' }))
      expect(screen.queryByRole('dialog')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })
})

it('saves spoken feedback on the original version after immediate acceptance and React unmount', async () => {
  const { liveApi } = await import('../../src/server/tinsnips/__tests__/liveApi')
  const { mkdir, writeFile, readdir } = await import('node:fs/promises')
  const { existsSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { Blob } = await import('node:buffer')
  const { root, base, live } = await liveApi({
    whois: async () => ({ Node: { ComputedName: 'sample', Name: 'sample' } }),
    tinsnips: { owner_devices: ['sample'] },
  })
  const jobs = join(root, 'tinsnips-voice', 'jobs')
  await mkdir(jobs, { recursive: true })
  await writeFile(join(jobs, '..', 'installed'), '')
  const { a, b, details } = threeCards()
  a.detail.snipVersion = 'original'
  const client = new ControlledClient(makeQueue([a.row, b.row]), details)
  const send = globalThis.fetch
  vi.stubGlobal('Blob', Blob)
  vi.stubGlobal('fetch', (path: string, init: RequestInit) => {
    const headers = new Headers(init.headers)
    headers.set('Tailscale-User-Login', 'demo')
    headers.set('X-Forwarded-For', '192.0.2.1')
    // Bridge jsdom requests to the fixture server without passing a DOM AbortSignal to Node.
    return send(base + path.split('/api/tinsnips/')[1], { method: init.method, body: init.body, headers })
  })
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [] }) } })
  vi.stubGlobal('MediaRecorder', class {
    static isTypeSupported() { return true }
    ondataavailable!: (event: { data: InstanceType<typeof Blob> }) => void
    onstop!: () => void
    start() {}
    stop() {
      this.ondataavailable({ data: new Blob(['sample']) })
      this.onstop()
    }
  })
  const page = render(<TinSnipsApp client={client} />)
  try {
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(screen.getByRole('button', { name: /Sample card A/ }))
    const dialog = within(await screen.findByRole('dialog', { name: a.row.title }))
    fireEvent.click(await dialog.findByLabelText('Thumbs down'))
    fireEvent.click(await dialog.findByText('Speak feedback'))
    fireEvent.click(await dialog.findByText('Stop recording'))
    fireEvent.click(dialog.getByRole('button', { name: 'Accept card' }))
    expect(client.approveCalls[0]?.items[0]?.id).toBe(a.row.id)
    await act(async () => client.approveCalls[0]!.resolve([receipt(a.row.id, 'accepted')]))
    page.unmount()
    // Node continues the upload after React unmounts. Then simulate the speech worker.
    const id = await waitFor(async () => {
      const job = (await readdir(jobs)).find(name => /^\d/.test(name))
      if (!job || !existsSync(join(jobs, job, 'audio'))) throw new Error('Waiting for upload')
      return job
    })
    await writeFile(join(jobs, id, 'ready'), 'Example')
    await vi.waitFor(() => expect(existsSync(join(jobs, id))).toBe(false), { timeout: 5000 })
    const rows = live.db.prepare("SELECT card_key, subject_id, payload FROM snip_feedback_events WHERE kind='transcript'").all()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ card_key: a.row.id, subject_id: 'original' })
    expect(JSON.parse(String(rows[0]?.payload))).toMatchObject({ job_id: id, state: 'automatic', text: 'Example' })
  } finally {
    page.unmount()
    vi.unstubAllGlobals()
  }
}, 15000)
