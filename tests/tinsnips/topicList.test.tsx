import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TINSNIPS_API_FIXTURE_V1 } from '../../src/shared/tinsnipsApi.fixture'
import { mapCardAnswer } from '../../src/tinsnips/review/mapAnswer'
import { SelectionChanged, type ApproveProgress, type TinSnipsClient } from '../../src/tinsnips/review/client'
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
      Object.assign(mapped.card, { resultVersion: topic.resultVersion, verdictAt: null, ownerQuestion: null })
      return mapped
    }
  }
}

beforeEach(() => { localStorage.clear(); sessionStorage.clear() })

describe('TinSnips inline topic lists', () => {
  it('opens the first topic in place and accepts only the ticked cards in one tap', async () => {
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
    expect(await screen.findByText('Checkout')).toBeInTheDocument()
    expect(screen.getByText('Export')).toBeInTheDocument()
    expect(screen.getByText('The receipt total stays on screen.')).toBeInTheDocument()
    expect(screen.queryByText('The export clock keeps running.')).toBeNull()
    fireEvent.click(screen.getByRole('checkbox', { name: 'The pay button stays reachable.' }))
    expect(screen.getByText('1 of 2 selected')).toBeInTheDocument()
    expect(screen.getByText('Unchecked cards move to Individual when you accept.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Accept 1 card' }))
    expect(approved).toEqual([['DEMO-241']])
    // Next topic opens immediately while the unticked card moved to Individual.
    expect(screen.getByText('The export clock keeps running.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /^Individual/ }))
    expect(screen.getByText('The pay button stays reachable.')).toBeInTheDocument()
  })

  it('keeps a taken-out card after reload, accepts it alone, and sends it back with a reason', async () => {
    const client = new SampleTinSnipsClient()
    const queue = await client.loadQueue()
    queue.cards = []
    queue.counts = { needs: 0, recommended: 0, gathering: 0 }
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
    await screen.findByText('The pay button stays reachable.')
    fireEvent.click(screen.getByRole('checkbox', { name: 'The pay button stays reachable.' }))
    fireEvent.click(screen.getByRole('button', { name: 'Accept 1 card' }))
    await waitFor(() => expect(purposes).toEqual(['topic']))
    first.unmount()

    const second = render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(screen.getByText('The pay button stays reachable.'))
    const detail = await screen.findByRole('dialog', { name: 'The pay button stays reachable.' })
    expect(within(detail).queryByText('You got')).toBeNull()
    expect(within(detail).getAllByText('The pay button stays reachable.')).toHaveLength(1)
    expect(within(detail).getByRole('heading', { name: 'The pay button stays reachable.' })).toBeInTheDocument()
    expect(within(detail).queryByText('This card is still being prepared.')).toBeNull()
    expect(within(detail).queryByRole('button', { name: 'Refresh evidence' })).toBeNull()
    expect(within(detail).getByText(/Accepting moves this card to/)).toBeInTheDocument()
    fireEvent.click(within(detail).getByRole('button', { name: 'Accept card' }))
    expect(await screen.findByText(/DEMO-242 accepted/)).toBeInTheDocument()
    expect(screen.queryByText(/moved to .* in Jira/)).toBeNull()
    expect(purposes.at(-1)).toBe('topic')
    second.unmount()
    sessionStorage.clear()

    // Also verify send back with reason works on a taken-out card.
    const nextTaken = render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('checkbox', { name: 'The export summary stays readable.' }))
    fireEvent.click(screen.getByRole('button', { name: 'Accept 1 card' }))
    fireEvent.click(screen.getByRole('button', { name: /^Individual/ }))
    fireEvent.click(await screen.findByText('The export summary stays readable.'))
    fireEvent.click(await screen.findByRole('button', { name: 'Send Back' }))
    const sheet = screen.getByRole('dialog', { name: 'What should the team change?' })
    fireEvent.change(within(sheet).getByLabelText('Review note'), { target: { value: 'Keep the summary clear.' } })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Send Back' }))
    expect(await screen.findByText('DEMO-244 sent back.')).toBeInTheDocument()
    expect(screen.queryByText(/moved to Queued in Jira/)).toBeNull()
    nextTaken.unmount()
  })

  it('keeps ticks when collapsing and reopening a topic', async () => {
    const client = new SampleTinSnipsClient()
    const queue = await client.loadQueue()
    withTopics(client, queue)
    render(<TinSnipsApp client={client} />)
    const box = await screen.findByRole('checkbox', { name: 'The receipt total stays on screen.' })
    fireEvent.click(box)
    expect(box).toHaveAttribute('aria-checked', 'false')
    fireEvent.click(screen.getByRole('button', { name: /Checkout/ }))
    expect(screen.queryByRole('checkbox')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Checkout/ }))
    expect(screen.getByRole('checkbox', { name: 'The receipt total stays on screen.' })).toHaveAttribute('aria-checked', 'false')
    expect(screen.getByRole('button', { name: 'Accept 1 card' })).toBeEnabled()
  })

  it.each([false, true])('opens Individual and polls slowly while Bulk is empty (empty topic %s)', async emptyTopic => {
    const client = new SampleTinSnipsClient()
    const queue = await client.loadQueue()
    withTopics(client, queue)
    const topics = emptyTopic ? [{ name: 'Checkout', cards: [], reading: { left: 1, total: 1 } }] : []
    const load = vi.fn().mockResolvedValueOnce({
      ...queue, topics, topicsReading: { done: 12, total: 45 }, refreshing: emptyTopic || undefined,
    }).mockResolvedValue(queue)
    client.loadQueue = load
    vi.useFakeTimers()
    try {
      await act(async () => { render(<TinSnipsApp client={client} />) })
      expect(screen.getByRole('button', { name: /^Individual/ })).toHaveClass('on')
      await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
      expect(load).toHaveBeenCalledTimes(1)
      fireEvent.click(screen.getByRole('button', { name: /^Bulk/ }))
      expect(screen.queryByText('Reading the review queue')).toBeNull()
      await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
      expect(screen.getByText('Checkout')).toBeVisible()
    } finally {
      vi.useRealTimers()
    }
  })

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

  async function page() {
    const client = new SampleTinSnipsClient()
    const queue = await client.loadQueue()
    withTopics(client, queue)
    return { client, queue }
  }

  it('closes the accepted topic, counts saving in summary, and opens the next topic immediately', async () => {
    const { client, queue } = await page()
    const calls = heldAcceptance(client, queue)
    vi.useFakeTimers()
    try {
      render(<TinSnipsApp client={client} />)
      await act(async () => { await vi.advanceTimersByTimeAsync(10) })
      expect(screen.getByText('Checkout')).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'Accept 2 cards' }))
      expect(calls).toHaveLength(1)
      expect(screen.getByText('0 of 9 accepted · 2 saving')).toBeInTheDocument()
      expect(screen.getByText('The export clock keeps running.')).toBeInTheDocument()

      await act(async () => { await vi.advanceTimersByTimeAsync(700) })
      fireEvent.click(screen.getByRole('button', { name: 'Accept 2 cards' }))
      expect(calls.map(call => call.ids)).toEqual([['DEMO-241', 'DEMO-242'], ['DEMO-243', 'DEMO-244']])
      expect(screen.getByText('0 of 9 accepted · 4 saving')).toBeInTheDocument()
      await act(async () => { calls[0]!.end() })
      expect(screen.getByText('2 of 9 accepted · 2 saving')).toBeInTheDocument()
      await act(async () => { calls[1]!.end() })
      expect(screen.getByText('4 of 9 accepted · 0 saving')).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('restores saving topic acceptance after reload and settles via followOperation', async () => {
    const { client, queue } = await page()
    const calls = heldAcceptance(client, queue)
    const first = render(<TinSnipsApp client={client} />)
    await screen.findByText('Checkout')
    fireEvent.click(screen.getByRole('button', { name: 'Accept 2 cards' }))
    first.unmount()

    let end!: (value: CardReceipt[] | null) => void
    const follow = vi.fn((_id: string) => new Promise<CardReceipt[] | null>(resolve => { end = resolve }))
    Object.assign(client, { followOperation: follow })
    render(<TinSnipsApp client={client} />)
    expect(await screen.findByText('0 of 9 accepted · 2 saving')).toBeInTheDocument()
    expect(follow.mock.calls[0]![0]).toBe(calls[0]!.id)
    const receipt = (id: string, result: CardReceipt['result']): CardReceipt => ({ id, title: id, destination: 'Done', result, reason: null, receipt: null })
    await act(async () => { end([receipt('DEMO-241', 'accepted'), receipt('DEMO-242', 'failed')]) })
    expect(screen.getByText('1 of 9 accepted · 0 saving')).toBeInTheDocument()
    expect(screen.getByText('DEMO-242', { selector: '.pending-fail .card-key' })).toBeVisible()
    expect(within(screen.getByText('Checkout').closest('article')!).getByText('DEMO-242')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument()
  })

  it('sends the frozen snapshot and lines that were displayed on tap', async () => {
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
    fireEvent.click(screen.getByRole('button', { name: 'Accept 2 cards' }))
    expect(calls[0]).toMatchObject({ ids: ['DEMO-241', 'DEMO-242'], snapshotId: old })
    release()
    await act(async () => { calls[0]!.fail(new SelectionChanged()) })
    expect(await screen.findByText('DEMO-241')).toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: 'Look again' })).toHaveLength(2)
  })

  it('puts an open taken-out card back into its topic when its line changes', async () => {
    const { client, queue } = await page()
    localStorage.setItem('tinsnips.takenOut.sample', JSON.stringify({
      'DEMO-242': { textVersion: 'Sample finished card 2', line: 'The pay button stays reachable.', destination: 'Done' },
    }))
    const later = {
      ...queue,
      topics: queue.topics.map(group => ({
        ...group,
        cards: group.cards.map(card => card.id === 'DEMO-242' ? { ...card, line: 'A later line.' } : card),
      })),
    }
    let now: QueueAnswer = { ...queue, topicUnread: [{ id: 'DEMO-245', title: 'Sample unread card' }] }
    client.loadQueue = async () => now
    vi.useFakeTimers()
    try {
      render(<TinSnipsApp client={client} />)
      await act(async () => { await vi.advanceTimersByTimeAsync(10) })
      fireEvent.click(screen.getByRole('button', { name: /^Individual/ }))
      fireEvent.click(screen.getByText('The pay button stays reachable.'))
      await act(async () => { await vi.advanceTimersByTimeAsync(10) })
      expect(screen.getByRole('dialog', { name: 'The pay button stays reachable.' })).toBeInTheDocument()
      now = later
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(screen.getByText('This card changed.')).toBeInTheDocument()
      expect(localStorage.getItem('tinsnips.takenOut.sample')).toBe('{}')
    } finally { vi.useRealTimers() }
  })

  it('disables Accept when a card in the topic lacks live action permission unless unticked', async () => {
    const { client, queue } = await page()
    Object.assign(client, { sample: false })
    Object.assign(queue, { sample: false, liveActionsEnabled: true, liveActionsNotice: null })
    queue.topics[0]!.cards[1]!.liveActionAllowed = false
    render(<TinSnipsApp client={client} />)
    await screen.findByText('Checkout')
    expect(screen.getByRole('button', { name: 'Accept 2 cards' })).toBeDisabled()
    expect(screen.getAllByRole('button', { name: 'Make Snip' })).toHaveLength(1)
    fireEvent.click(screen.getByRole('checkbox', { name: 'The pay button stays reachable.' }))
    expect(screen.getByRole('button', { name: 'Accept 1 card' })).toBeEnabled()
  })

  it('disables Accept at zero ticked cards', async () => {
    const { client } = await page()
    render(<TinSnipsApp client={client} />)
    await screen.findByText('Checkout')
    for (const box of screen.getAllByRole('checkbox')) fireEvent.click(box)
    expect(screen.getByRole('button', { name: 'Accept 0 cards' })).toBeDisabled()
  })
})
