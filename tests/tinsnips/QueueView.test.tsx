import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { SampleTinSnipsClient } from './sampleClient'
import { afterDoubleTap } from './taps'
import { TinSnipsApp } from '../../src/tinsnips/review/TinSnipsApp'

describe('TinSnips queue screen', () => {
  it('shows two summary rows, search, filters and a quiet gathering count', async () => {
    render(<TinSnipsApp client={new SampleTinSnipsClient()} />)
    expect(await screen.findByText('Need your input')).toBeInTheDocument()
    const options = screen.getByRole('region', { name: 'Review options' })
    expect(within(options).getByRole('button', { name: 'Review' })).toBeEnabled()
    expect(screen.getByText('Recommended for approval')).toBeInTheDocument()
    expect(within(options).queryByRole('button', { name: 'Spot-check' })).toBeNull()
    expect(within(options).getByRole('button', { name: /Approve 2/ })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'All' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Needs input' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Recommended' })).toBeInTheDocument()
    expect(screen.getByText(/ready for you, .* being prepared/)).toBeInTheDocument()
    expect(screen.getByText('TEST RECORDS')).toBeInTheDocument()
    expect(screen.queryByText('Live actions are switched off.')).not.toBeInTheDocument()
    expect(screen.queryByText('Prototype')).not.toBeInTheDocument()
    expect(screen.queryByText('Reset')).not.toBeInTheDocument()
  })

  it('filters the compact rows and hides gathering cards from the list', async () => {
    render(<TinSnipsApp client={new SampleTinSnipsClient()} />)
    expect(await screen.findByText('Confirm sample cart footer spacing')).toBeInTheDocument()
    expect(screen.queryByText('Collect missing sample reconnect proof')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Needs input' }))
    expect(screen.getByText('Confirm sample cart footer spacing')).toBeInTheDocument()
    expect(screen.queryByText('Keep sample export jobs idempotent')).not.toBeInTheDocument()
    expect(screen.queryByText(/being prepared/)).not.toBeInTheDocument()
  })

  it('searches by title or card id', async () => {
    render(<TinSnipsApp client={new SampleTinSnipsClient()} />)
    expect(await screen.findByText('Confirm sample cart footer spacing')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Search cards' }))
    fireEvent.change(screen.getByLabelText('Search by title or card ID'), { target: { value: 'DEMO-202' } })
    expect(screen.getByText('Keep sample export jobs idempotent')).toBeInTheDocument()
    expect(screen.queryByText('Confirm sample cart footer spacing')).not.toBeInTheDocument()
  })

  it('does not approve from the first bulk button', async () => {
    render(<TinSnipsApp client={new SampleTinSnipsClient()} />)
    expect(await screen.findByRole('button', { name: /Approve 2/ })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Approve 2/ }))
    const dialog = screen.getByRole('dialog', { name: 'Approve 2 cards?' })
    expect(dialog).toBeInTheDocument()
    expect(within(dialog).getByText('Keep sample export jobs idempotent')).toBeInTheDocument()
  })
})

it('finds a gathering card by exact key or number under every filter, with read-only detail', async () => {
  render(<TinSnipsApp client={new SampleTinSnipsClient()} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Search cards' }))
  const search = screen.getByLabelText('Search by title or card ID')
  fireEvent.change(search, { target: { value: 'DEMO-20' } })
  expect(screen.queryByText('DEMO-204')).toBeNull()
  for (const filter of ['All', 'Needs input', 'Recommended']) {
    fireEvent.click(screen.getByRole('button', { name: filter }))
    fireEvent.change(search, { target: { value: filter === 'All' ? 'demo-204' : '204' } })
    expect(screen.getByRole('button', { name: /Collect missing sample reconnect proof/ })).toBeVisible()
    expect(screen.getByRole('button', { name: /Approve 2/ })).toBeEnabled()
  }
  fireEvent.click(screen.getByRole('button', { name: /Collect missing sample reconnect proof/ }))
  const dialog = within(await screen.findByRole('dialog', { name: 'Collect missing sample reconnect proof' }))
  expect(dialog.getByText('This card is still being prepared.')).toBeVisible()
  expect(dialog.queryByRole('button', { name: 'Skip' })).toBeNull()
  expect(dialog.queryByRole('button', { name: 'Approve' })).toBeNull()
  expect(dialog.queryByText('Refresh evidence')).toBeNull()
})

it('hides empty-row buttons, shows one live-off notice, and says when nothing is ready', async () => {
  const client = new SampleTinSnipsClient()
  const queue = await client.loadQueue()
  queue.cards = queue.cards.filter(card => card.group === 'gathering')
  queue.counts = { needs: 0, recommended: 0, gathering: queue.cards.length }
  queue.sample = false
  queue.liveActionsEnabled = false
  vi.spyOn(client, 'loadQueue').mockResolvedValue(queue)
  render(<TinSnipsApp client={client} />)
  expect(await screen.findByText('Nothing needs you right now.')).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Review' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Spot-check' })).toBeNull()
  expect(screen.queryByText('Live actions are switched off.')).toBeNull()
  expect(screen.getByText(/ready for you, .* being prepared/)).toBeInTheDocument()
})

it('names a card by its prepared title in the skipped list and in the approval, and finds it by both titles', async () => {
  const client = new SampleTinSnipsClient()
  const queue = await client.loadQueue()
  queue.cards = queue.cards.map(card => card.id === 'DEMO-202' ? { ...card, preparedTitle: 'Short export title' }
    : card.id === 'DEMO-201' ? { ...card, group: 'skipped', preparedTitle: 'Short footer title' } : card)
  client.loadQueue = async () => queue
  render(<TinSnipsApp client={client} />)
  expect(await screen.findByRole('heading', { name: 'Short footer title' })).toBeVisible()
  expect(screen.queryByText('Confirm sample cart footer spacing')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Search cards' }))
  const search = screen.getByLabelText('Search by title or card ID')
  for (const value of ['short footer', 'cart footer spacing']) {
    fireEvent.change(search, { target: { value } })
    expect(screen.getByRole('heading', { name: 'Short footer title' })).toBeVisible()
    expect(screen.queryByRole('heading', { name: 'Short export title' })).toBeNull()
  }
  fireEvent.change(search, { target: { value: '' } })
  fireEvent.click(screen.getByRole('button', { name: /Approve 2/ }))
  const dialog = within(screen.getByRole('dialog', { name: 'Approve 2 cards?' }))
  expect(dialog.getByText('Short export title')).toBeInTheDocument()
  expect(dialog.queryByText('Keep sample export jobs idempotent')).toBeNull()
  afterDoubleTap()
  fireEvent.click(dialog.getByRole('button', { name: /Approve 2/ }))
  expect(await screen.findByText('Approval receipts')).toBeInTheDocument()
  expect(within(screen.getByRole('dialog', { name: /accepted/ })).getByText('Short export title')).toBeInTheDocument()
})
