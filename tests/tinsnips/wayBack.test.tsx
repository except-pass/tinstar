import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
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
