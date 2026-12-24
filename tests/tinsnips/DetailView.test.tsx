import { fireEvent, render, screen, within } from '@testing-library/react'

import { describe, expect, it, vi } from 'vitest'
import { SampleTinSnipsClient } from './sampleClient'
import { TinSnipsApp } from '../../src/tinsnips/review/TinSnipsApp'

describe('TinSnips detail screen', () => {
  it('opens the same detail view from a row and from Review', async () => {
    render(<TinSnipsApp client={new SampleTinSnipsClient()} />)
    fireEvent.click(await screen.findByRole('heading', { level: 3, name: 'Confirm sample cart footer spacing' }))
    const opened = await screen.findByRole('dialog', { name: 'Confirm sample cart footer spacing' })
    expect(within(opened).getByRole('button', { name: /Queue/ })).toBeInTheDocument()
    expect(screen.getByText('You asked for')).toBeVisible()
    expect(screen.getByText('You got')).toBeVisible()
    expect(opened.querySelector('.owner-question')).toBeTruthy()
    expect(opened.querySelector('.owner-question')?.closest('.question')).toBeNull()
    expect(screen.queryByText('The problem')).toBeNull()
    expect(screen.queryByText('What we asked for')).toBeNull()
    expect(screen.queryByRole('heading', { name: /Inspector/ })).toBeNull()
    expect(screen.queryByText('Original design and background')).toBeNull()
    fireEvent.click(screen.getByText('more'))
    expect(screen.getByText('What we asked for')).toBeVisible()
    expect(screen.getByRole('heading', { name: /Inspector/ })).toBeVisible()
    expect(screen.getByText('Original design and background')).toBeVisible()
    expect(screen.queryByText(/Checks and evidence/)).toBeVisible()
    expect(screen.getByText('Original design and background')).toBeVisible()
    expect(screen.getByText('Implementation and sources')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Skip' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Approve' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Queue/ }))

    const options = screen.getByRole('region', { name: 'Review options' })
    fireEvent.click(within(options).getByRole('button', { name: 'Review' }))
    const reviewCard = await screen.findByRole('dialog', { name: 'Confirm sample cart footer spacing' })
    expect(within(reviewCard).getByText('1 of 3')).toBeInTheDocument()
    fireEvent.click(within(reviewCard).getByRole('button', { name: /Queue/ }))

    fireEvent.click(screen.getByRole('heading', { level: 3, name: 'Keep sample export jobs idempotent' }))
    const detail = await screen.findByRole('dialog', { name: 'Keep sample export jobs idempotent' })
    expect(within(detail).getByText('1 of 2')).toBeInTheDocument()
    expect(within(detail).getByRole('heading', { level: 2, name: 'Keep sample export jobs idempotent' })).toBeInTheDocument()
  })

  it('keeps worker reports and independent results separate and shows missing proof', async () => {
    render(<TinSnipsApp client={new SampleTinSnipsClient()} />)
    fireEvent.click(await screen.findByRole('heading', { level: 3, name: 'Confirm sample cart footer spacing' }))
    fireEvent.click(await screen.findByText('more'))
    fireEvent.click(await screen.findByText(/Checks and evidence/))
    expect(screen.queryByText('Worker report')).not.toBeInTheDocument()
    expect(screen.queryByText('Independent result')).not.toBeInTheDocument()
    expect(screen.getByText('Not checked')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Refresh evidence' })).toBeInTheDocument()
  })

  it('shows a prepared clip title and keeps the full card title under more', async () => {
    const client = new SampleTinSnipsClient()
    const queue = await client.loadQueue()
    queue.cards = queue.cards.map(card => card.id === 'DEMO-202' ? { ...card, preparedTitle: 'Sample clip title' } : card)
    const answer = await client.loadCard('DEMO-202')
    answer.card.preparedTitle = 'Sample clip title'
    client.loadQueue = async () => queue
    client.loadCard = async () => answer
    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('heading', { level: 3, name: 'Sample clip title' }))
    expect(await screen.findByRole('heading', { level: 2, name: 'Sample clip title' })).toBeInTheDocument()
    expect(screen.queryByText('Keep sample export jobs idempotent')).toBeNull()
    fireEvent.click(screen.getByText('more'))
    expect(screen.getByText('Keep sample export jobs idempotent')).toBeVisible()
  })

  it('says in local time when the card was last read', async () => {
    vi.stubEnv('TZ', 'Asia/Kolkata')
    try {
      const client = new SampleTinSnipsClient()
      const answer = await client.loadCard('DEMO-202')
      answer.card.readAt = '2026-12-24T09:20:00.000Z'
      client.loadCard = async () => answer
      render(<TinSnipsApp client={client} />)
      fireEvent.click(await screen.findByRole('heading', { level: 3, name: answer.card.title }))
      fireEvent.click(await screen.findByText('more'))
      expect(screen.getByText('Last read 24 Dec, 14:50')).toBeVisible()
    } finally {
      vi.unstubAllEnvs()
    }
  })
})
