import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TINSNIPS_API_FIXTURE_V1 } from '../../src/shared/tinsnipsApi.fixture'
import { mapCardAnswer } from '../../src/tinsnips/review/mapAnswer'
import { SelectionChanged, type ApproveProgress, type TinSnipsClient } from '../../src/tinsnips/review/client'
import { afterDoubleTap } from './taps'
import { SampleTinSnipsClient } from './sampleClient'
import { TinSnipsApp } from '../../src/tinsnips/review/TinSnipsApp'
import type { CardReceipt, QueueAnswer } from '../../src/tinsnips/review/types'

function withTopics(client: SampleTinSnipsClient, queue: QueueAnswer) {
  queue.topics = [
    { name: 'Checkout', cards: [
      { id: 'DEMO-241', title: 'Sample finished card 1', line: 'The receipt total stays on screen.', destination: 'Done',
        cardUrl: 'https://example.test/browse/DEMO-241', liveActionAllowed: true, packetVersion: 'version-DEMO-241',
        textVersion: 'Sample finished card 1', commentMarks: [], verdictAt: null, ownerQuestion: null },
      { id: 'DEMO-242', title: 'Sample finished card 2', line: 'The pay button stays reachable.', destination: 'Done',
        cardUrl: 'https://example.test/browse/DEMO-242', liveActionAllowed: true, packetVersion: 'version-DEMO-242',
        textVersion: 'Sample finished card 2', commentMarks: [], verdictAt: null, ownerQuestion: null },
    ] },
    { name: 'Export', cards: [
      { id: 'DEMO-243', title: 'Sample finished card 3', line: 'The export clock keeps running.', destination: 'Waiting for Prod Release',
        cardUrl: 'https://example.test/browse/DEMO-243', liveActionAllowed: true, packetVersion: 'version-DEMO-243',
        textVersion: 'Sample finished card 3', commentMarks: [], verdictAt: null, ownerQuestion: null },
      { id: 'DEMO-244', title: 'Sample finished card 4', line: 'The export summary stays readable.', destination: 'Waiting for Prod Release',
        cardUrl: 'https://example.test/browse/DEMO-244', liveActionAllowed: true, packetVersion: 'version-DEMO-244',
        textVersion: 'Sample finished card 4', commentMarks: [], verdictAt: null, ownerQuestion: null },
    ] },
  ]
  client.loadQueue = async () => queue
  const load = client.loadCard.bind(client)
  client.loadCard = async (cardId) => {
    try { return await load(cardId) } catch {
      const topic = (queue.topics ?? []).flatMap(group => group.cards).find(card => card.id === cardId)
      if (!topic) throw new Error(`Sample card ${cardId} is not in this fixture.`)
      const answer = structuredClone(TINSNIPS_API_FIXTURE_V1.cards[1]!)
      answer.packet.card_key = cardId
      answer.packet.card_title = topic.title
      answer.packet.packet_version = topic.packetVersion ?? answer.packet.packet_version
      answer.text_version = topic.textVersion
      answer.comment_marks = topic.commentMarks ?? []
      answer.destination = topic.destination
      const mapped = mapCardAnswer(answer)
      // A finished card has no Inspector result, on the list and in the card.
      Object.assign(mapped.card, { resultVersion: topic.resultVersion, verdictAt: null, ownerQuestion: null })
      return mapped
    }
  }
}

beforeEach(() => { localStorage.clear(); sessionStorage.clear() })

describe('TinSnips topic lists', () => {
  it('shows topic rows and accepts only the cards that stay ticked', async () => {
    const client = new SampleTinSnipsClient()
    const queue = await client.loadQueue()
    withTopics(client, queue)
    render(<TinSnipsApp client={client} />)
    expect(await screen.findByText('Checkout')).toBeInTheDocument()
    expect(screen.getByText('Export')).toBeInTheDocument()
    fireEvent.click(screen.getAllByRole('button', { name: 'Look' })[0]!)
    const dialog = screen.getByRole('dialog', { name: 'Checkout' })
    expect(within(dialog).getByText('The receipt total stays on screen.')).toBeInTheDocument()
    expect(within(dialog).getByRole('link', { name: 'DEMO-241 in Jira' })).toHaveAttribute('href', 'https://example.test/browse/DEMO-241')
    expect(within(dialog).queryByText('Inspector’s recommendations')).toBeNull()
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /DEMO-242/ }))
    expect(within(dialog).getByRole('button', { name: 'Accept 1 card' })).toBeEnabled()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Accept 1 card' }))
    expect(within(dialog).getByText('DEMO-241 moves to Done.')).toBeInTheDocument()
    afterDoubleTap()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Accept 1 card' }))
    expect(await screen.findByText('1 accepted')).toBeInTheDocument()
  })

  it('opening a card link leaves an unticked card out of the accepted list', async () => {
    const client = new SampleTinSnipsClient()
    const queue = await client.loadQueue()
    withTopics(client, queue)
    const approved: string[][] = []
    const approve = client.approve.bind(client)
    client.approve = async (items, snapshotId, intent, purpose) => {
      approved.push(items.map(item => item.id))
      return approve(items, snapshotId, intent, purpose)
    }
    render(<TinSnipsApp client={client} />)
    fireEvent.click((await screen.findAllByRole('button', { name: 'Look' }))[0]!)
    const dialog = screen.getByRole('dialog', { name: 'Checkout' })
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /DEMO-242/ }))
    expect(within(dialog).getByRole('checkbox', { name: /DEMO-242/ })).toHaveAttribute('aria-checked', 'false')
    const link = within(dialog).getByRole('link', { name: 'DEMO-242 in Jira' })
    fireEvent.click(link)
    fireEvent.keyDown(link, { key: 'Enter' })
    fireEvent.keyDown(link, { key: ' ' })
    expect(within(dialog).getByRole('checkbox', { name: /DEMO-242/ })).toHaveAttribute('aria-checked', 'false')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Accept 1 card' }))
    afterDoubleTap()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Accept 1 card' }))
    expect(await screen.findByText('1 accepted')).toBeInTheDocument()
    expect(approved).toEqual([['DEMO-241']])
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Checkout' })).getByText('Close'))
    expect(await screen.findByRole('heading', { name: 'Taken out of a topic' })).toBeInTheDocument()
    expect(screen.getByText('The pay button stays reachable.')).toBeInTheDocument()
  })

  it('keeps a taken-out card after reload, accepts it alone, and sends it back with a reason', async () => {
    const client = new SampleTinSnipsClient()
    const queue = await client.loadQueue()
    withTopics(client, queue)
    const purposes: string[] = []
    const approve = client.approve.bind(client)
    client.approve = async (items, snapshotId, intent, purpose) => {
      purposes.push(purpose)
      const receipts = await approve(items, snapshotId, intent, purpose)
      queue.topics = (queue.topics ?? []).map(group => ({
        ...group, cards: group.cards.filter(card => !items.some(item => item.id === card.id)),
      })).filter(group => group.cards.length)
      return receipts
    }
    const skip = client.skip.bind(client)
    client.skip = async (input) => {
      const receipt = await skip(input)
      queue.topics = (queue.topics ?? []).map(group => ({
        ...group, cards: group.cards.filter(card => card.id !== input.cardId),
      })).filter(group => group.cards.length)
      return { ...receipt, reason: input.note }
    }
    const first = render(<TinSnipsApp client={client} />)
    fireEvent.click((await screen.findAllByRole('button', { name: 'Look' }))[0]!)
    fireEvent.click(screen.getByRole('checkbox', { name: /DEMO-242/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Accept 1 card' }))
    afterDoubleTap()
    fireEvent.click(screen.getByRole('button', { name: 'Accept 1 card' }))
    expect(await screen.findByText('1 accepted')).toBeInTheDocument()
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Checkout' })).getByText('Close'))
    expect(await screen.findByText('The pay button stays reachable.')).toBeInTheDocument()
    first.unmount()
    render(<TinSnipsApp client={client} />)
    expect(await screen.findByRole('heading', { name: 'Taken out of a topic' })).toBeInTheDocument()
    fireEvent.click(screen.getByText('The pay button stays reachable.'))
    const detail = await screen.findByRole('dialog', { name: 'The pay button stays reachable.' })
    expect(within(detail).queryByText('You got')).toBeNull()
    expect(within(detail).getAllByText('The pay button stays reachable.')).toHaveLength(1)
    expect(within(detail).getByRole('heading', { name: 'The pay button stays reachable.' })).toBeInTheDocument()
    expect(within(detail).queryByText('This card is still being prepared.')).toBeNull()
    expect(within(detail).queryByRole('button', { name: 'Refresh evidence' })).toBeNull()
    expect(within(detail).getByText(/Approval moves this card to/)).toBeInTheDocument()
    fireEvent.click(within(detail).getByRole('button', { name: 'Approve' }))
    expect(await screen.findByText(/DEMO-242 moved to/)).toBeInTheDocument()
    expect(purposes.at(-1)).toBe('topic')
  })

  it('sends a taken-out card back with a reason', async () => {
    const client = new SampleTinSnipsClient()
    const queue = await client.loadQueue()
    withTopics(client, queue)
    const approve = client.approve.bind(client)
    client.approve = async (items, snapshotId, intent, purpose) => {
      const receipts = await approve(items, snapshotId, intent, purpose)
      queue.topics = (queue.topics ?? []).map(group => ({
        ...group, cards: group.cards.filter(card => !items.some(item => item.id === card.id)),
      })).filter(group => group.cards.length)
      return receipts
    }
    let sent: string | null = null
    client.skip = async (input) => {
      sent = input.note
      queue.topics = (queue.topics ?? []).map(group => ({
        ...group, cards: group.cards.filter(card => card.id !== input.cardId),
      })).filter(group => group.cards.length)
      return { id: input.cardId, title: 'Sample finished card 2', destination: 'Queued', result: 'skipped', reason: input.note, receipt: 'queued' }
    }
    render(<TinSnipsApp client={client} />)
    fireEvent.click((await screen.findAllByRole('button', { name: 'Look' }))[0]!)
    fireEvent.click(screen.getByRole('checkbox', { name: /DEMO-242/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Accept 1 card' }))
    afterDoubleTap()
    fireEvent.click(screen.getByRole('button', { name: 'Accept 1 card' }))
    expect(await screen.findByText('1 accepted')).toBeInTheDocument()
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Checkout' })).getByText('Close'))
    fireEvent.click(await screen.findByText('The pay button stays reachable.'))
    fireEvent.click(await screen.findByRole('button', { name: 'Skip' }))
    fireEvent.click(screen.getByRole('button', { name: /Send back/ }))
    fireEvent.change(screen.getByLabelText('Review note'), { target: { value: 'Keep the pay button fully visible.' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send back' }))
    await waitFor(() => expect(sent).toBe('Keep the pay button fully visible.'))
    expect(await screen.findByText(/DEMO-242 moved to Queued in Jira with your reason: Keep the pay button fully visible/)).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Taken out of a topic' })).toBeNull()
  })

  it('keeps the ticks when the list is closed and opened again', async () => {
    const client = new SampleTinSnipsClient()
    const queue = await client.loadQueue()
    withTopics(client, queue)
    render(<TinSnipsApp client={client} />)
    fireEvent.click((await screen.findAllByRole('button', { name: 'Look' }))[0]!)
    fireEvent.click(screen.getByRole('checkbox', { name: /DEMO-241/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    fireEvent.click(screen.getAllByRole('button', { name: 'Look' })[0]!)
    expect(screen.getByRole('checkbox', { name: /DEMO-241/ })).toHaveAttribute('aria-checked', 'false')
    expect(screen.getByRole('button', { name: 'Accept 1 card' })).toBeEnabled()
  })

  it('says when finished cards are still being read, hides accept until they are read, and names a card that could not be read', async () => {
    const client = new SampleTinSnipsClient()
    const queue = await client.loadQueue()
    withTopics(client, queue)
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    let calls = 0
    client.loadQueue = async () => {
      calls += 1
      if (calls === 1) return { ...queue, topics: [], topicsReading: { done: 12, total: 45 } }
      await held
      return { ...queue, topicUnread: [{ id: 'DEMO-245', title: 'Sample unread card' }] }
    }
    render(<TinSnipsApp client={client} />)
    expect(await screen.findByText('Reading the finished cards: 12 of 45')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Look' })).toBeNull()
    expect(screen.queryByRole('button', { name: /Accept/ })).toBeNull()
    release()
    expect(await screen.findByText('Checkout')).toBeInTheDocument()
    expect(screen.getByText('1 card follows later.')).toBeInTheDocument()
  })

  it('keeps the other topic on the page after one list is accepted', async () => {
    const client = new SampleTinSnipsClient()
    const queue = await client.loadQueue()
    withTopics(client, queue)
    const approve = client.approve.bind(client)
    client.approve = async (items, snapshotId, intent, purpose) => {
      const receipts = await approve(items, snapshotId, intent, purpose)
      queue.topics = (queue.topics ?? []).map(group => ({
        ...group, cards: group.cards.filter(card => !items.some(item => item.id === card.id)),
      })).filter(group => group.cards.length)
      return receipts
    }
    render(<TinSnipsApp client={client} />)
    fireEvent.click((await screen.findAllByRole('button', { name: 'Look' }))[0]!)
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Checkout' })).getByRole('button', { name: 'Accept all 2 cards' }))
    afterDoubleTap()
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Checkout' })).getByRole('button', { name: 'Accept 2 cards' }))
    expect(await screen.findByText('2 accepted')).toBeInTheDocument()
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Checkout' })).getByText('Close'))
    await waitFor(() => expect(screen.queryByText('Checkout')).toBeNull())
    expect(screen.getByText('Export')).toBeInTheDocument()
  })

  /** An acceptance that the test ends itself. */
  function heldAcceptance(client: SampleTinSnipsClient, queue: QueueAnswer) {
    const calls: Array<{ ids: string[]; snapshotId: string; id: string; progress: (progress: ApproveProgress) => void
      end: (result?: CardReceipt['result']) => void; fail: (error: Error) => void }> = []
    const approve: TinSnipsClient['approve'] = (items, snapshotId, intent, _purpose, onProgress) => new Promise((resolve, reject) => calls.push({
      ids: items.map(item => item.id), snapshotId, id: intent.approveOperationId, progress: onProgress!, fail: reject,
      end: (result = 'accepted') => {
        queue.topics = queue.topics.map(group => ({ ...group, cards: group.cards.filter(card => !items.some(item => item.id === card.id)) }))
          .filter(group => group.cards.length)
        resolve(items.map(item => ({ id: item.id, title: item.id, destination: item.destination, result, reason: null, receipt: null })))
      },
    }))
    Object.assign(client, { approve })
    return calls
  }
  const look = (index: number) => fireEvent.click(screen.getAllByRole('button', { name: 'Look' })[index]!)
  const accept = (name: string) => {
    const dialog = within(screen.getByRole('dialog', { name }))
    fireEvent.click(dialog.getByRole('button', { name: /^Accept (all )?\d/ }))
    const button = dialog.getByRole('button', { name: /^Accept \d/ })
    afterDoubleTap()
    fireEvent.click(button)
    fireEvent.click(button)
  }
  const close = (name: string) => fireEvent.click(within(screen.getByRole('dialog', { name })).getAllByRole('button', { name: 'Close' })[0]!)
  async function page() {
    const client = new SampleTinSnipsClient()
    const queue = await client.loadQueue()
    withTopics(client, queue)
    return { client, queue }
  }

  it('says how far an acceptance is, and lets another topic be accepted meanwhile', async () => {
    const { client, queue } = await page()
    const calls = heldAcceptance(client, queue)
    render(<TinSnipsApp client={client} />)
    await screen.findByText('Checkout')
    look(0)
    accept('Checkout')
    expect(calls).toHaveLength(1)
    act(() => calls[0]!.progress({ done: 1, total: 2, lost: false }))
    expect(screen.getByText('1 of 2 done.')).toBeInTheDocument()
    act(() => calls[0]!.progress({ done: 1, total: 2, lost: true }))
    expect(screen.getByText('No connection. Still checking what was done.')).toBeInTheDocument()
    close('Checkout')
    act(() => calls[0]!.progress({ done: 1, total: 2, lost: false }))
    expect(screen.getByText('Accepting: 1 of 2 done')).toBeInTheDocument()
    look(1)
    accept('Export')
    expect(calls.map(call => call.ids)).toEqual([['DEMO-241', 'DEMO-242'], ['DEMO-243', 'DEMO-244']])
    // The first one ends while the second list is open. That list stays open and unchanged.
    await act(async () => { calls[0]!.end() })
    expect(screen.queryByRole('dialog', { name: 'Checkout' })).toBeNull()
    expect(screen.getByRole('dialog', { name: 'Export' })).toBeInTheDocument()
    expect(screen.getByText('2 accepted')).toBeInTheDocument()
    await act(async () => { calls[1]!.end() })
    close('Export')
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('takes accepted cards off the page before the next reading is back', async () => {
    const { client, queue } = await page()
    const calls = heldAcceptance(client, queue)
    render(<TinSnipsApp client={client} />)
    await screen.findByText('Checkout')
    look(0)
    accept('Checkout')
    client.loadQueue = () => new Promise(() => {})
    await act(async () => { calls[0]!.end() })
    close('Checkout')
    expect(screen.queryByText('Checkout')).toBeNull()
    expect(screen.getByText('Export')).toBeInTheDocument()
  })

  it('shows an acceptance again after a reload, and forgets it when nothing is open', async () => {
    const { client, queue } = await page()
    const calls = heldAcceptance(client, queue)
    const first = render(<TinSnipsApp client={client} />)
    await screen.findByText('Checkout')
    look(0)
    accept('Checkout')
    first.unmount()
    let progress!: (value: ApproveProgress) => void
    let end!: (value: CardReceipt[] | null) => void
    const follow = vi.fn((_id: string, onProgress: typeof progress) => {
      progress = onProgress
      return new Promise<CardReceipt[] | null>(resolve => { end = resolve })
    })
    Object.assign(client, { followOperation: follow })
    const second = render(<TinSnipsApp client={client} />)
    expect(await screen.findByText('Accepting: 0 of 2 done')).toBeInTheDocument()
    expect(follow.mock.calls[0]![0]).toBe(calls[0]!.id)
    act(() => progress({ done: 1, total: 2, lost: false }))
    expect(screen.getByText('Accepting: 1 of 2 done')).toBeInTheDocument()
    const receipt = (id: string, result: CardReceipt['result']): CardReceipt => ({ id, title: id, destination: 'Done', result, reason: null, receipt: null })
    await act(async () => { end([receipt('DEMO-241', 'accepted'), receipt('DEMO-242', 'uncertain')]) })
    expect(await screen.findByText('1 accepted, 1 uncertain')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(screen.queryByText('1 accepted, 1 uncertain')).toBeNull()
    second.unmount()
    // One card is still open, so the next reload looks once more.
    const third = render(<TinSnipsApp client={client} />)
    await screen.findByText('Accepting: 0 of 2 done')
    await act(async () => { end([receipt('DEMO-241', 'accepted'), receipt('DEMO-242', 'accepted')]) })
    expect(await screen.findByText('2 accepted')).toBeInTheDocument()
    third.unmount()
    render(<TinSnipsApp client={client} />)
    await screen.findByText('Export')
    expect(follow).toHaveBeenCalledTimes(2)
  })

  it('sends the lines and the snapshot that the list was opened with', async () => {
    const { client, queue } = await page()
    const calls = heldAcceptance(client, queue)
    const old = queue.snapshotId
    const later = { ...queue, snapshotId: 'snap-later', topics: [{ ...queue.topics[0]!, cards: [{ ...queue.topics[0]!.cards[0]!, line: 'A later line.' }] }] }
    let answers = 0
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    client.loadQueue = async () => {
      if (++answers === 1) return { ...queue, refreshing: true }
      await held
      return later
    }
    render(<TinSnipsApp client={client} />)
    await screen.findByText('Checkout')
    look(0)
    release()
    await waitFor(() => expect(screen.queryByText('Export')).toBeNull())
    expect(screen.getByText('The receipt total stays on screen.')).toBeInTheDocument()
    accept('Checkout')
    expect(calls[0]).toMatchObject({ ids: ['DEMO-241', 'DEMO-242'], snapshotId: old })
    await act(async () => { calls[0]!.fail(new SelectionChanged()) })
    expect(await screen.findByText('The list is new. Please look again.')).toBeInTheDocument()
    expect(screen.getByText('A later line.')).toBeInTheDocument()
    accept('Checkout')
    expect(calls[1]).toMatchObject({ ids: ['DEMO-241'], snapshotId: 'snap-later' })
  })

  it('clears the count when an acceptance ends in an error, and repeats it with the same id', async () => {
    const { client, queue } = await page()
    const calls = heldAcceptance(client, queue)
    render(<TinSnipsApp client={client} />)
    await screen.findByText('Checkout')
    look(0)
    accept('Checkout')
    act(() => calls[0]!.progress({ done: 1, total: 2, lost: false }))
    await act(async () => { calls[0]!.fail(new Error('Owner access changed.')) })
    expect(screen.getByText('Owner access changed.')).toBeInTheDocument()
    expect(screen.queryByText(/of 2 done/)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Accept 2 cards' }))
    expect(calls[1]!.id).toBe(calls[0]!.id)
  })

  it('follows the reading after every answer with one look at a time, also after a failed look', async () => {
    const { client, queue } = await page()
    let looks = 0
    let open = 0
    let most = 0
    client.loadQueue = async () => {
      looks += 1
      open += 1
      most = Math.max(most, open)
      await new Promise(resolve => setTimeout(resolve, 50))
      open -= 1
      if (looks === 1) return { ...queue, topics: [], refreshing: true }
      if (looks === 3) throw new Error('Sample fault')
      return looks < 5 ? { ...queue, topics: [], topicsReading: { done: looks, total: 45 } } : queue
    }
    vi.useFakeTimers()
    try {
      render(<TinSnipsApp client={client} />)
      await act(async () => { await vi.advanceTimersByTimeAsync(60) })
      await act(async () => { await vi.advanceTimersByTimeAsync(60) })
      expect(screen.getByText('Reading the finished cards: 2 of 45')).toBeInTheDocument()
      await act(async () => { await vi.advanceTimersByTimeAsync(1100) })
      expect(screen.getByText(/Could not refresh the list\./)).toBeInTheDocument()
      for (let step = 0; step < 5; step++) await act(async () => { await vi.advanceTimersByTimeAsync(1100) })
      expect(screen.getByText('Checkout')).toBeInTheDocument()
      expect(screen.queryByText(/Could not refresh/)).toBeNull()
      expect([looks, most]).toEqual([5, 1])
    } finally { vi.useRealTimers() }
  })

  it('puts a taken-out card back into its topic when it changed, and keeps it while cards are read', async () => {
    const { client, queue } = await page()
    localStorage.setItem('tinsnips.takenOut.sample', JSON.stringify({
      'DEMO-241': { textVersion: 'Sample finished card 1', line: 'The receipt total stays on screen.', destination: 'Done' } }))
    const first = render(<TinSnipsApp client={client} />)
    expect(await screen.findByRole('heading', { name: 'Taken out of a topic' })).toBeInTheDocument()
    first.unmount()
    const answer = client.loadQueue.bind(client)
    client.loadQueue = async () => ({ ...queue, topics: [], topicsReading: { done: 0, total: 4 } })
    const reading = render(<TinSnipsApp client={client} />)
    await screen.findByText('Reading the finished cards: 0 of 4')
    reading.unmount()
    client.loadQueue = answer
    const again = render(<TinSnipsApp client={client} />)
    expect(await screen.findByRole('heading', { name: 'Taken out of a topic' })).toBeInTheDocument()
    again.unmount()
    queue.topics[0]!.cards[0]!.textVersion = 'A later sample text'
    render(<TinSnipsApp client={client} />)
    await screen.findByText('Checkout')
    expect(screen.queryByRole('heading', { name: 'Taken out of a topic' })).toBeNull()
  })

  it('uses plain words for an empty queue, a search and a list without a tick', async () => {
    const { client, queue } = await page()
    queue.cards = []
    render(<TinSnipsApp client={client} />)
    expect(await screen.findByText('No single cards. The finished cards are in the topics above.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Search cards' }))
    expect(screen.getByLabelText('Search by title or card ID')).toHaveFocus()
    fireEvent.change(screen.getByLabelText('Search by title or card ID'), { target: { value: 'receipt' } })
    expect(screen.getByText('No matching single card. Search does not look inside the topics.')).toBeInTheDocument()
    look(0)
    expect(screen.getByText('Remove a tick, then tap Take out: the card then shows as a single card, with Approve and Skip.')).toBeInTheDocument()
    for (const box of screen.getAllByRole('checkbox')) fireEvent.click(box)
    expect(screen.getByText('No card is ticked.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Accept/ })).toBeNull()
  })

  const takeOut = (card: Partial<{ textVersion: string; line: string; destination: string }> = {}) =>
    localStorage.setItem('tinsnips.takenOut.sample', JSON.stringify({ 'DEMO-242': {
      textVersion: 'Sample finished card 2', line: 'The pay button stays reachable.', destination: 'Done', ...card } }))
  const withCard = (queue: QueueAnswer, change: Partial<QueueAnswer['topics'][number]['cards'][number]>): QueueAnswer => ({ ...queue,
    topics: queue.topics.map(group => ({ ...group, cards: group.cards.map(card => card.id === 'DEMO-242' ? { ...card, ...change } : card) })) })

  it.each([
    ['line', { line: 'A later line.' }],
    ['destination', { destination: 'Waiting for Prod Release' as const }],
    ['text', { textVersion: 'A later text' }],
  ])('puts an open taken-out card back into its topic when its %s changed, and says so', async (_name, change) => {
    const { client, queue } = await page()
    takeOut()
    const later = withCard(queue, change)
    let now: QueueAnswer = { ...queue, topicUnread: [{ id: 'DEMO-245', title: 'Sample unread card' }] }
    client.loadQueue = async () => now
    vi.useFakeTimers()
    try {
      render(<TinSnipsApp client={client} />)
      await act(async () => { await vi.advanceTimersByTimeAsync(10) })
      fireEvent.click(screen.getByText('The pay button stays reachable.'))
      await act(async () => { await vi.advanceTimersByTimeAsync(10) })
      expect(within(screen.getByRole('dialog', { name: 'The pay button stays reachable.' })).getByRole('heading', { name: 'The pay button stays reachable.' })).toBeInTheDocument()
      now = later
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(screen.getByText('This card changed.')).toBeInTheDocument()
      expect(screen.queryByRole('heading', { name: 'Taken out of a topic' })).toBeNull()
      expect(localStorage.getItem('tinsnips.takenOut.sample')).toBe('{}')
      look(0)
      expect(within(screen.getByRole('dialog', { name: 'Checkout' })).getAllByRole('checkbox')).toHaveLength(2)
    } finally { vi.useRealTimers() }
  })

  it('forgets a taken-out card that is in no topic any more, but not one that is still to be read', async () => {
    const { client, queue } = await page()
    takeOut()
    const without = queue.topics.map(group => ({ ...group, cards: group.cards.filter(card => card.id !== 'DEMO-242') }))
    client.loadQueue = async () => ({ ...queue, topics: [{ ...without[0]!, reading: { left: 1, total: 2 } }, without[1]!] })
    const reading = render(<TinSnipsApp client={client} />)
    await screen.findByText('Still reading 1 of 2')
    expect(localStorage.getItem('tinsnips.takenOut.sample')).toContain('DEMO-242')
    reading.unmount()
    client.loadQueue = async () => ({ ...queue, topics: without })
    render(<TinSnipsApp client={client} />)
    await screen.findByText('Export')
    expect(localStorage.getItem('tinsnips.takenOut.sample')).toBe('{}')
  })

  it('offers a topic only when all its cards are read, also in a list that is already open', async () => {
    const { client, queue } = await page()
    const [checkout, exports] = queue.topics
    const part: QueueAnswer = { ...queue, topicsReading: { done: 3, total: 4 },
      topics: [{ ...checkout!, cards: [checkout!.cards[0]!], reading: { left: 1, total: 2 } }, exports!] }
    let now = part
    client.loadQueue = async () => now
    vi.useFakeTimers()
    try {
      render(<TinSnipsApp client={client} />)
      await act(async () => { await vi.advanceTimersByTimeAsync(10) })
      expect(screen.getByText('Still reading 1 of 2')).toBeInTheDocument()
      look(0)
      const dialog = within(screen.getByRole('dialog', { name: 'Checkout' }))
      expect(dialog.getByText('Still reading 1 of 2.')).toBeInTheDocument()
      expect(dialog.queryByRole('button', { name: /^Accept/ })).toBeNull()
      now = { ...queue, snapshotId: 'snap-whole' }
      await act(async () => { await vi.advanceTimersByTimeAsync(1100) })
      expect(dialog.getAllByRole('checkbox')).toHaveLength(2)
      expect(dialog.getByRole('button', { name: 'Accept all 2 cards' })).toBeInTheDocument()
    } finally { vi.useRealTimers() }
  })

  it('asks again every 30 seconds while a card could not be read and the page is visible', async () => {
    const { client, queue } = await page()
    const unread = [{ id: 'DEMO-245', title: 'Sample unread card' }]
    let looks = 0
    client.loadQueue = async () => ({ ...queue, topicUnread: ++looks < 4 ? unread : [] })
    const visible = vi.spyOn(document, 'visibilityState', 'get')
    vi.useFakeTimers()
    try {
      render(<TinSnipsApp client={client} />)
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
      await act(async () => { await vi.advanceTimersByTimeAsync(29_000) })
      expect(looks).toBe(1)
      await act(async () => { await vi.advanceTimersByTimeAsync(1_100) })
      expect(looks).toBe(2)
      visible.mockReturnValue('hidden')
      await act(async () => { await vi.advanceTimersByTimeAsync(300_000) })
      expect(looks).toBe(2)
      visible.mockReturnValue('visible')
      await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
      expect(looks).toBe(3)
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
      expect(screen.queryByText('1 card follows later.')).toBeNull()
      await act(async () => { await vi.advanceTimersByTimeAsync(300_000) })
      expect(looks).toBe(4)
    } finally { vi.useRealTimers(); visible.mockRestore() }
  })

  it('fetches the fresh list once when the reading ends with an old one', async () => {
    const { client, queue } = await page()
    const asked: boolean[] = []
    const loadQueue: TinSnipsClient['loadQueue'] = async (_onCount, wait = false) => {
      asked.push(wait)
      if (wait) return { ...queue, topics: [queue.topics[0]!] }
      return { ...queue, ageMs: 90_000, refreshing: true, topicsReading: asked.length < 3 ? { done: asked.length, total: 4 } : undefined }
    }
    Object.assign(client, { loadQueue })
    vi.useFakeTimers()
    try {
      render(<TinSnipsApp client={client} />)
      for (let step = 0; step < 8; step++) await act(async () => { await vi.advanceTimersByTimeAsync(1100) })
      expect(asked).toEqual([false, false, false, true])
      expect(screen.queryByText('Export')).toBeNull()
    } finally { vi.useRealTimers() }
  })

  it('keeps asking for an unread card when the fresh list could not be fetched', async () => {
    const { client, queue } = await page()
    let looks = 0
    client.loadQueue = async () => {
      looks += 1
      if (looks === 1) return { ...queue, ageMs: 90_000, refreshing: true, topicUnread: [{ id: 'DEMO-245', title: 'Sample unread card' }] }
      if (looks === 2) throw new Error('Sample fault')
      return queue
    }
    vi.useFakeTimers()
    try {
      render(<TinSnipsApp client={client} />)
      for (let step = 0; step < 3; step++) await act(async () => { await vi.advanceTimersByTimeAsync(10) })
      expect(looks).toBe(2)
      expect(screen.getByText(/Could not refresh the list\./)).toBeInTheDocument()
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
      expect(looks).toBe(3)
      expect(screen.queryByText('1 card follows later.')).toBeNull()
    } finally { vi.useRealTimers() }
  })

  it('stays on the card when Back is pressed during its approval', async () => {
    const { client, queue } = await page()
    takeOut()
    const calls = heldAcceptance(client, queue)
    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByText('The pay button stays reachable.'))
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(calls).toHaveLength(1))
    act(() => {
      history.replaceState({}, '')
      window.dispatchEvent(new PopStateEvent('popstate'))
    })
    expect(screen.getByRole('dialog', { name: 'The pay button stays reachable.' })).toBeInTheDocument()
    expect(history.state).toEqual({ tinsnips: 'DEMO-242' })
    act(() => calls[0]!.progress({ done: 0, total: 1, lost: true }))
    expect(screen.getByText('No connection. Still checking what was done.')).toBeInTheDocument()
    await act(async () => { calls[0]!.end() })
    expect(await screen.findByText(/DEMO-242 moved to Done/)).toBeInTheDocument()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('shows exactly the cards that were sent when the list is opened during an acceptance, also after a reload', async () => {
    const { client, queue } = await page()
    const all = queue.topics
    queue.topics = [{ ...all[0]!, cards: [all[0]!.cards[0]!] }, all[1]!]
    heldAcceptance(client, queue)
    const first = render(<TinSnipsApp client={client} />)
    await screen.findByText('Checkout')
    look(0)
    fireEvent.click(screen.getByRole('button', { name: 'Accept 1 card' }))
    afterDoubleTap()
    fireEvent.click(screen.getByRole('button', { name: 'Accept 1 card' }))
    first.unmount()
    // The topic got another card in the meantime.
    queue.topics = all
    Object.assign(client, { followOperation: () => new Promise(() => {}) })
    render(<TinSnipsApp client={client} />)
    await screen.findByText('Accepting: 0 of 1 done')
    look(0)
    const dialog = within(screen.getByRole('dialog', { name: 'Checkout' }))
    expect(dialog.getByText('DEMO-241 moves to Done.')).toBeInTheDocument()
    expect(dialog.queryByText(/DEMO-242/)).toBeNull()
  })

  it('keeps an acceptance of test records off the live page', async () => {
    const { client, queue } = await page()
    heldAcceptance(client, queue)
    const first = render(<TinSnipsApp client={client} />)
    await screen.findByText('Checkout')
    look(0)
    accept('Checkout')
    first.unmount()
    const follow = vi.fn(() => new Promise<null>(() => {}))
    const live = Object.assign(Object.create(client) as TinSnipsClient, { followOperation: follow })
    Object.defineProperty(live, 'sample', { value: false })
    render(<TinSnipsApp client={live} />)
    await screen.findByText('Checkout')
    expect(follow).not.toHaveBeenCalled()
  })

  it('does not let the second half of a double tap answer the last question', async () => {
    const { client, queue } = await page()
    const calls = heldAcceptance(client, queue)
    render(<TinSnipsApp client={client} />)
    await screen.findByText('Checkout')
    look(0)
    fireEvent.click(screen.getByRole('button', { name: 'Accept all 2 cards' }))
    fireEvent.click(screen.getByRole('button', { name: 'Accept 2 cards' }))
    expect(calls).toHaveLength(0)
    expect(screen.getByText('Only these cards will be accepted.')).toBeInTheDocument()
    afterDoubleTap()
    fireEvent.click(screen.getByRole('button', { name: 'Accept 2 cards' }))
    expect(calls).toHaveLength(1)
  })

  it('names the cards that may not be accepted here, and accepts the others', async () => {
    const { client, queue } = await page()
    Object.assign(client, { sample: false })
    Object.assign(queue, { sample: false, liveActionsEnabled: true, liveActionsNotice: null })
    queue.topics[0]!.cards[1]!.liveActionAllowed = false
    render(<TinSnipsApp client={client} />)
    await screen.findByText('Checkout')
    look(0)
    const dialog = within(screen.getByRole('dialog', { name: 'Checkout' }))
    expect(dialog.getByText('DEMO-242 may not be accepted here. Take this card out of the list.')).toBeInTheDocument()
    expect(dialog.queryByText('Live actions are switched off.')).toBeNull()
    expect(dialog.queryByRole('button', { name: /^Accept/ })).toBeNull()
    fireEvent.click(dialog.getByRole('checkbox', { name: /DEMO-242/ }))
    expect(dialog.getByRole('button', { name: 'Accept 1 card' })).toBeInTheDocument()
  })

  it.each([
    ['is being read again', {}, 'This card is being read again.'],
    ['could not be read', { topicUnread: [{ id: 'DEMO-242', title: 'Sample finished card 2' }] }, 'This card could not be read just now. The page tries again.'],
  ])('says on an open taken-out card that it %s', async (_name, state, words) => {
    const { client, queue } = await page()
    takeOut()
    let now: QueueAnswer = { ...queue, topicsReading: { done: 3, total: 4 } }
    client.loadQueue = async () => now
    vi.useFakeTimers()
    try {
      render(<TinSnipsApp client={client} />)
      await act(async () => { await vi.advanceTimersByTimeAsync(10) })
      fireEvent.click(screen.getByText('The pay button stays reachable.'))
      await act(async () => { await vi.advanceTimersByTimeAsync(10) })
      expect(screen.getByRole('button', { name: 'Approve' })).toBeInTheDocument()
      now = { ...now, ...state, topics: queue.topics.map(group => ({ ...group, cards: group.cards.filter(card => card.id !== 'DEMO-242') })) }
      await act(async () => { await vi.advanceTimersByTimeAsync(1100) })
      const dialog = within(screen.getByRole('dialog', { name: 'The pay button stays reachable.' }))
      expect(dialog.getByText(words)).toBeInTheDocument()
      expect(dialog.queryByText('Live actions are switched off.')).toBeNull()
      expect(dialog.queryByRole('button', { name: 'Approve' })).toBeNull()
    } finally { vi.useRealTimers() }
  })

  it('shows a taken-out card with its line, without a mark and without an empty picture box', async () => {
    const { client } = await page()
    takeOut()
    render(<TinSnipsApp client={client} />)
    const list = await screen.findByRole('region', { name: 'Taken out of a topic' })
    expect(within(list).getByText('The pay button stays reachable.')).toBeInTheDocument()
    expect(within(list).queryByText('Needs input')).toBeNull()
    expect(list.querySelector('.thumb')).toBeNull()
  })

  it('takes the cards without a tick out at once, and closes the list with the last one', async () => {
    const { client, queue } = await page()
    const calls = heldAcceptance(client, queue)
    render(<TinSnipsApp client={client} />)
    await screen.findByText('Checkout')
    look(0)
    expect(screen.queryByRole('button', { name: /^Take out/ })).toBeNull()
    for (const box of screen.getAllByRole('checkbox')) fireEvent.click(box)
    expect(screen.getByRole('button', { name: 'Take out 2 cards' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('checkbox', { name: /DEMO-241/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Take out' }))
    fireEvent.click(screen.getByRole('button', { name: 'Accept 1 card' }))
    expect(screen.queryByText('Only these cards will be accepted.')).toBeNull()
    // The ticked card stays in the open list.
    expect(screen.getAllByRole('checkbox')).toHaveLength(1)
    expect(screen.getByRole('button', { name: 'Accept 1 card' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('checkbox', { name: /DEMO-241/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Take out' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(within(screen.getByRole('region', { name: 'Taken out of a topic' })).getAllByRole('button')).toHaveLength(2)
    expect(calls).toHaveLength(0)
    // The second half of a double click lands on the card behind the list.
    const behind = within(screen.getByRole('region', { name: 'Taken out of a topic' })).getAllByRole('button')[0]!
    fireEvent.click(behind)
    look(0)
    expect(screen.queryByRole('dialog')).toBeNull()
    afterDoubleTap()
    fireEvent.click(behind)
    // A single card is not counted.
    expect(within(screen.getByRole('dialog')).queryByText('1 of 1')).toBeNull()
  })

  it('shows no media box and no words about a clip on a taken-out card that has neither clip nor picture', async () => {
    const { client } = await page()
    takeOut()
    const load = client.loadCard.bind(client)
    const words = 'The card has changed since this clip was made. The clip must be made again.'
    client.loadCard = async id => {
      const answer = await load(id)
      if (id === 'DEMO-242') Object.assign(answer.card, { chapters: [], pictures: [], recordings: [], chapterNotes: [words],
        media: { ...answer.card.media, kind: 'none', clipSrc: null, originalSrc: null, sourceNote: words } })
      return answer
    }
    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByText('The pay button stays reachable.'))
    const detail = await screen.findByRole('dialog', { name: 'The pay button stays reachable.' })
    expect(await within(detail).findByRole('button', { name: 'Approve' })).toBeInTheDocument()
    expect(detail.querySelector('figure')).toBeNull()
    expect(within(detail).queryByText(words)).toBeNull()
  })

  it('does not say that no cards are left while one waits above', async () => {
    const { client, queue } = await page()
    takeOut()
    queue.cards = []
    render(<TinSnipsApp client={client} />)
    await screen.findByRole('region', { name: 'Taken out of a topic' })
    expect(screen.queryByText('No cards left in this view.')).toBeNull()
  })

  it('takes an unticked card out only when another one was accepted', async () => {
    const { client, queue } = await page()
    const calls = heldAcceptance(client, queue)
    render(<TinSnipsApp client={client} />)
    await screen.findByText('Checkout')
    look(0)
    fireEvent.click(screen.getByRole('checkbox', { name: /DEMO-242/ }))
    accept('Checkout')
    await act(async () => { calls[0]!.fail(new Error('No connection. Nothing was changed. Try again.')) })
    expect(localStorage.getItem('tinsnips.takenOut.sample') ?? '{}').toBe('{}')
    fireEvent.click(screen.getByRole('button', { name: 'Accept 1 card' }))
    await act(async () => { calls[1]!.end() })
    close('Checkout')
    expect(screen.getByRole('region', { name: 'Taken out of a topic' })).toBeInTheDocument()
  })

  it('says in one quiet line how many cards follow later', async () => {
    const { client, queue } = await page()
    queue.topics = [queue.topics[0]!]
    queue.topicUnread = ['DEMO-243', 'DEMO-244', 'DEMO-245', 'DEMO-246'].map(id => ({ id, title: 'Sample ' + id }))
    render(<TinSnipsApp client={client} />)
    expect(await screen.findByText('4 cards follow later.')).toBeInTheDocument()
    expect(screen.queryByText(/could not be read|DEMO-24[3-6]/)).toBeNull()
    expect(screen.queryByText('Export')).toBeNull()
    expect(screen.getAllByRole('button', { name: 'Look' })).toHaveLength(1)
  })
})
