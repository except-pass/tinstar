import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { SampleTinSnipsClient } from '../../src/tinsnips/review/sampleClient'
import { TinSnipsApp } from '../../src/tinsnips/review/TinSnipsApp'

describe('TinSnips detail screen', () => {
  it('opens the same detail view from a row, Review and Spot-check', async () => {
    render(<TinSnipsApp client={new SampleTinSnipsClient()} />)
    fireEvent.click(await screen.findByText('Confirm sample cart footer spacing'))
    expect(await screen.findByRole('button', { name: /Queue/ })).toBeInTheDocument()
    expect(screen.getByText('The problem')).toBeInTheDocument()
    expect(screen.getByText('What we asked for')).toBeInTheDocument()
    expect(screen.getByText(/Inspector/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Skip' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Approve' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Queue/ }))

    fireEvent.click(screen.getByRole('button', { name: /Review/ }))
    expect(await screen.findByText('1 of 3')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Queue/ }))

    fireEvent.click(screen.getByRole('button', { name: /Spot-check/ }))
    expect(await screen.findByText('1 of 2')).toBeInTheDocument()
    expect(screen.getByText('Keep sample export jobs idempotent')).toBeInTheDocument()
  })

  it('keeps worker reports and independent results separate and shows missing proof', async () => {
    render(<TinSnipsApp client={new SampleTinSnipsClient()} />)
    fireEvent.click(await screen.findByText('Confirm sample cart footer spacing'))
    fireEvent.click(await screen.findByText(/Acceptance criteria and evidence/))
    expect(screen.getByText('Worker report')).toBeInTheDocument()
    expect(screen.getByText('Independent result')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Refresh evidence' })).toBeInTheDocument()
  })
})
