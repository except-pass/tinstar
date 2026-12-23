import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { TinSnipsApp } from '../../src/tinsnips/review/TinSnipsApp'
import { SAMPLE_QUEUE } from '../../src/tinsnips/review/sampleQueue'

describe('TinSnips detail screen', () => {
  it('opens the same detail view from a row, Review and Spot-check', () => {
    render(<TinSnipsApp answer={SAMPLE_QUEUE} />)
    fireEvent.click(screen.getByText('Keep the invoice number on the receipt'))
    expect(screen.getByRole('button', { name: /Queue/ })).toBeInTheDocument()
    expect(screen.getByText('The problem')).toBeInTheDocument()
    expect(screen.getByText('What we asked for')).toBeInTheDocument()
    expect(screen.getByText('Inspector')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Skip' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Approve/ })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Queue/ }))

    fireEvent.click(screen.getByRole('button', { name: /Review/ }))
    expect(screen.getByText('1 of 3')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Queue/ }))

    fireEvent.click(screen.getByRole('button', { name: /Spot-check/ }))
    expect(screen.getByText('1 of 5')).toBeInTheDocument()
    expect(screen.getByText('Leave the cart total above the tab bar')).toBeInTheDocument()
  })

  it('keeps worker reports and independent results separate and shows missing proof', () => {
    render(<TinSnipsApp answer={SAMPLE_QUEUE} />)
    fireEvent.click(screen.getByText('Name the site on each alert'))
    fireEvent.click(screen.getByText(/Acceptance criteria and evidence/))
    expect(screen.getByText('Worker report')).toBeInTheDocument()
    expect(screen.getByText('Independent result')).toBeInTheDocument()
    expect(screen.getAllByText('This source is missing.').length).toBeGreaterThan(0)
    expect(screen.getByRole('button', { name: 'Refresh evidence' })).toBeInTheDocument()
  })

  it('shows a non-blocking test gap apart from the finding', () => {
    render(<TinSnipsApp answer={SAMPLE_QUEUE} />)
    fireEvent.click(screen.getByText('Keep the chosen chart range across sites'))
    expect(screen.getByText('Test gap')).toBeInTheDocument()
    expect(screen.getByText(/does not cover a second site switch/)).toBeInTheDocument()
  })

  it('shows stale and closed sources honestly', () => {
    render(<TinSnipsApp answer={SAMPLE_QUEUE} />)
    fireEvent.click(screen.getByText('Keep the saved language after reload'))
    expect(screen.getByText('This source is stale.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Queue/ }))
    fireEvent.click(screen.getByText('Show when the last check ran'))
    expect(screen.getByText('This source is closed.')).toBeInTheDocument()
  })
})
