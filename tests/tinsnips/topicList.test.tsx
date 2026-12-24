import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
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
}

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
    expect(screen.queryByText(/DEMO-242/)).toBeNull()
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
