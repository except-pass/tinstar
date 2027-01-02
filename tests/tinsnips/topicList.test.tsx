import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it } from 'vitest'
import { TINSNIPS_API_FIXTURE_V1 } from '../../src/shared/tinsnipsApi.fixture'
import { mapCardAnswer } from '../../src/tinsnips/review/mapAnswer'
import { SampleTinSnipsClient } from './sampleClient'
import { TinSnipsApp } from '../../src/tinsnips/review/TinSnipsApp'
import type { QueueAnswer } from '../../src/tinsnips/review/types'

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
      return mapCardAnswer(answer)
    }
  }
}

beforeEach(() => { localStorage.clear() })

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
    expect(within(dialog).getByRole('link', { name: 'DEMO-241' })).toHaveAttribute('href', 'https://example.test/browse/DEMO-241')
    expect(within(dialog).queryByText('Inspector’s recommendations')).toBeNull()
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /DEMO-242/ }))
    expect(within(dialog).getByRole('button', { name: 'Accept 1' })).toBeEnabled()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Accept 1' }))
    expect(within(dialog).getByText('DEMO-241 moves to Done.')).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Accept 1' }))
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
    const link = within(dialog).getByRole('link', { name: 'DEMO-242' })
    fireEvent.click(link)
    fireEvent.keyDown(link, { key: 'Enter' })
    fireEvent.keyDown(link, { key: ' ' })
    expect(within(dialog).getByRole('checkbox', { name: /DEMO-242/ })).toHaveAttribute('aria-checked', 'false')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Accept 1' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Accept 1' }))
    expect(await screen.findByText('1 accepted')).toBeInTheDocument()
    expect(approved).toEqual([['DEMO-241']])
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Checkout' })).getByText('Close'))
    expect(await screen.findByRole('heading', { name: 'Taken out of a topic' })).toBeInTheDocument()
    expect(screen.getByText('Sample finished card 2')).toBeInTheDocument()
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
    fireEvent.click(screen.getByRole('button', { name: 'Accept 1' }))
    fireEvent.click(screen.getByRole('button', { name: 'Accept 1' }))
    expect(await screen.findByText('1 accepted')).toBeInTheDocument()
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Checkout' })).getByText('Close'))
    expect(await screen.findByText('Sample finished card 2')).toBeInTheDocument()
    first.unmount()
    render(<TinSnipsApp client={client} />)
    expect(await screen.findByRole('heading', { name: 'Taken out of a topic' })).toBeInTheDocument()
    fireEvent.click(screen.getByText('Sample finished card 2'))
    const detail = await screen.findByRole('dialog', { name: 'Sample finished card 2' })
    expect(within(detail).getByText('You got')).toBeInTheDocument()
    expect(within(detail).getByText('The pay button stays reachable.')).toBeInTheDocument()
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
    fireEvent.click(screen.getByRole('button', { name: 'Accept 1' }))
    fireEvent.click(screen.getByRole('button', { name: 'Accept 1' }))
    expect(await screen.findByText('1 accepted')).toBeInTheDocument()
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Checkout' })).getByText('Close'))
    fireEvent.click(await screen.findByText('Sample finished card 2'))
    fireEvent.click(await screen.findByRole('button', { name: 'Skip' }))
    fireEvent.click(screen.getByRole('button', { name: /Send back/ }))
    fireEvent.change(screen.getByLabelText('Review note'), { target: { value: 'Keep the pay button fully visible.' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send back' }))
    expect(await screen.findByText(/Keep the pay button fully visible/)).toBeInTheDocument()
    expect(sent).toBe('Keep the pay button fully visible.')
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
    expect(screen.getByRole('button', { name: 'Accept 1' })).toBeEnabled()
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
    expect(screen.getByText('DEMO-245 could not be read. It stays off the finished lists.')).toBeInTheDocument()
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
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Checkout' })).getByRole('button', { name: 'Accept all 2' }))
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Checkout' })).getByRole('button', { name: 'Accept 2' }))
    expect(await screen.findByText('2 accepted')).toBeInTheDocument()
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Checkout' })).getByText('Close'))
    await waitFor(() => expect(screen.queryByText('Checkout')).toBeNull())
    expect(screen.getByText('Export')).toBeInTheDocument()
  })
})
