import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { SampleTinSnipsClient } from './sampleClient'
import { TinSnipsApp } from '../../src/tinsnips/review/TinSnipsApp'
import { loadReturnState } from '../../src/tinsnips/review/returnState'

afterEach(() => {
  sessionStorage.clear()
})

it('shows a Jira receipt after accept and an empty state after the last card', async () => {
  render(<TinSnipsApp client={new SampleTinSnipsClient()} />)
  fireEvent.click(await screen.findByText('Hold sample checkout until production verification'))
  fireEvent.click(await screen.findByRole('button', { name: 'Approve' }))
  expect(await screen.findByText(/moved to Waiting for Prod Release in Jira/)).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Back to queue' })).toBeInTheDocument()
})

it('keeps a later skip restorable with Show it again', async () => {
  render(<TinSnipsApp client={new SampleTinSnipsClient()} />)
  fireEvent.click(await screen.findByRole('heading', { level: 3, name: 'Confirm sample cart footer spacing' }))
  const cards = [
    { id: 'DEMO-201', title: 'Confirm sample cart footer spacing' },
    { id: 'DEMO-207', title: 'Wait for a blocked sample lab capture' },
    { id: 'DEMO-208', title: 'Review a waived sample accessibility check' },
  ]
  for (let i = 0; i < cards.length; i++) {
    const card = cards[i]!
    await screen.findByRole('dialog', { name: card.title })
    fireEvent.click(await screen.findByRole('button', { name: 'Skip' }))
    fireEvent.click(await screen.findByRole('button', { name: /Review later/ }))
    await screen.findByText(new RegExp(`${card.id} stays in Ready for Review`))
    if (i + 1 < cards.length) {
      await screen.findByRole('dialog', { name: cards[i + 1]!.title })
    }
  }
  expect(await screen.findByRole('button', { name: 'Show it again' })).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Show it again' }))
  expect(await screen.findByText('Confirm sample cart footer spacing')).toBeInTheDocument()
})

it('saves the open card so a reload can return to it', async () => {
  render(<TinSnipsApp client={new SampleTinSnipsClient()} />)
  fireEvent.click(await screen.findByRole('heading', { level: 3, name: 'Confirm sample cart footer spacing' }))
  await screen.findByRole('dialog', { name: 'Confirm sample cart footer spacing' })
  window.dispatchEvent(new Event('pagehide'))
  expect(loadReturnState()?.cardId).toBe('DEMO-201')
})

it('starts an opened card at the top and returns the list to its old place', async () => {
  const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(() => {})
  Object.defineProperty(window, 'scrollY', { configurable: true, value: 420 })
  render(<TinSnipsApp client={new SampleTinSnipsClient()} />)
  fireEvent.click(await screen.findByRole('heading', { level: 3, name: 'Confirm sample cart footer spacing' }))
  await screen.findByRole('dialog', { name: 'Confirm sample cart footer spacing' })
  expect(scrollTo).toHaveBeenCalledWith(0, 0)
  fireEvent.click(screen.getByRole('button', { name: /Queue/ }))
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Confirm sample cart footer spacing' })).toBeNull())
  expect(scrollTo).toHaveBeenCalledWith(0, 420)
  scrollTo.mockRestore()
})

it('lets Back close an open card and return to the list', async () => {
  render(<TinSnipsApp client={new SampleTinSnipsClient()} />)
  fireEvent.click(await screen.findByRole('heading', { level: 3, name: 'Confirm sample cart footer spacing' }))
  await screen.findByRole('dialog', { name: 'Confirm sample cart footer spacing' })
  history.back()
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Confirm sample cart footer spacing' })).toBeNull())
  expect(screen.getByText('Review queue')).toBeInTheDocument()
})

it('says One moment on Show it again until the new list is there', async () => {
  const client = new SampleTinSnipsClient()
  const queue = await client.loadQueue()
  Object.assign(queue.cards[0]!, { group: 'skipped', skipId: 'skip-1' })
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  let reads = 0
  let fail!: (error: Error) => void
  client.loadQueue = async () => {
    if (++reads === 1) return queue
    if (reads === 2) return new Promise<never>((_, reject) => { fail = reject })
    await held
    return { ...queue, cards: queue.cards.slice(1) }
  }
  client.restoreSkip = async () => {}
  render(<TinSnipsApp client={client} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Show it again' }))
  expect(screen.getByRole('button', { name: 'One moment' })).toBeDisabled()
  await waitFor(() => expect(reads).toBe(2))
  expect(screen.getByRole('button', { name: 'One moment' })).toBeDisabled()
  fail(new Error('Sample fault'))
  fireEvent.click(await screen.findByRole('button', { name: 'Show it again' }))
  await waitFor(() => expect(reads).toBe(3))
  expect(screen.getByRole('button', { name: 'One moment' })).toBeDisabled()
  release()
  await waitFor(() => expect(screen.queryByRole('button', { name: 'One moment' })).toBeNull())
})

it('keeps the reading place when the owner comes back from a link', async () => {
  render(<TinSnipsApp client={new SampleTinSnipsClient()} />)
  fireEvent.click(await screen.findByRole('heading', { level: 3, name: 'Confirm sample cart footer spacing' }))
  const dialog = await screen.findByRole('dialog', { name: 'Confirm sample cart footer spacing' })
  const body = dialog.querySelector('.body')!
  body.scrollTop = 300
  fireEvent.click(dialog.querySelector('a[target="_blank"]')!)
  expect(loadReturnState()?.cardId).toBe('DEMO-201')
  document.dispatchEvent(new Event('visibilitychange'))
  await waitFor(() => expect(loadReturnState()).toBeNull())
  await new Promise(resolve => setTimeout(resolve, 20))
  expect(dialog.isConnected).toBe(true)
  expect(body.scrollTop).toBe(300)
})
