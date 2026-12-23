import { fireEvent, render, screen, within } from '@testing-library/react'

import { describe, expect, it } from 'vitest'
import { SampleTinSnipsClient } from '../../src/tinsnips/review/sampleClient'
import { TinSnipsApp } from '../../src/tinsnips/review/TinSnipsApp'

describe('TinSnips detail screen', () => {
  it('opens the same detail view from a row, Review and Spot-check', async () => {
    render(<TinSnipsApp client={new SampleTinSnipsClient()} />)
    fireEvent.click(await screen.findByRole('heading', { level: 3, name: 'Confirm sample cart footer spacing' }))
    const opened = await screen.findByRole('dialog', { name: 'Confirm sample cart footer spacing' })
    expect(within(opened).getByRole('button', { name: /Queue/ })).toBeInTheDocument()
    expect(screen.queryByText('The problem')).not.toBeInTheDocument()
    expect(screen.getByText('What we asked for')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: /Inspector/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Skip' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Approve' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Queue/ }))

    const options = screen.getByRole('region', { name: 'Review options' })
    fireEvent.click(within(options).getByRole('button', { name: 'Review' }))
    const reviewCard = await screen.findByRole('dialog', { name: 'Confirm sample cart footer spacing' })
    expect(within(reviewCard).getByText('1 of 3')).toBeInTheDocument()
    fireEvent.click(within(reviewCard).getByRole('button', { name: /Queue/ }))

    fireEvent.click(within(options).getByRole('button', { name: 'Spot-check' }))
    const detail = await screen.findByRole('dialog', { name: 'Keep sample export jobs idempotent' })
    expect(within(detail).getByText('1 of 2')).toBeInTheDocument()
    expect(within(detail).getByRole('heading', { level: 2, name: 'Keep sample export jobs idempotent' })).toBeInTheDocument()
  })

  it('keeps worker reports and independent results separate and shows missing proof', async () => {
    render(<TinSnipsApp client={new SampleTinSnipsClient()} />)
    fireEvent.click(await screen.findByRole('heading', { level: 3, name: 'Confirm sample cart footer spacing' }))
    fireEvent.click(await screen.findByText(/Acceptance criteria and evidence/))
    expect(screen.queryByText('Worker report')).not.toBeInTheDocument()
    expect(screen.queryByText('Independent result')).not.toBeInTheDocument()
    expect(screen.getByText('Not checked')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Refresh evidence' })).toBeInTheDocument()
  })
})
