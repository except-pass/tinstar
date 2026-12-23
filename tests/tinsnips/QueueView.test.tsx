import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { TinSnipsApp } from '../../src/tinsnips/review/TinSnipsApp'
import { SAMPLE_QUEUE } from '../../src/tinsnips/review/sampleQueue'

describe('TinSnips queue screen', () => {
  it('shows two summary rows, search, filters and a quiet gathering count', () => {
    render(<TinSnipsApp answer={SAMPLE_QUEUE} />)
    expect(screen.getByText('Need your input')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Review/ })).toBeEnabled()
    expect(screen.getByText('Recommended for approval')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Spot-check/ })).toBeEnabled()
    expect(screen.getByRole('button', { name: /Approve 5/ })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'All' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Needs input' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Recommended' })).toBeInTheDocument()
    expect(screen.getByText('2 cards still gathering evidence')).toBeInTheDocument()
    expect(screen.getByText('Sample')).toBeInTheDocument()
    expect(screen.getByText('Live actions are switched off.')).toBeInTheDocument()
    expect(screen.queryByText('Prototype')).not.toBeInTheDocument()
    expect(screen.queryByText('Reset')).not.toBeInTheDocument()
  })

  it('filters the compact rows and hides gathering cards from the list', () => {
    render(<TinSnipsApp answer={SAMPLE_QUEUE} />)
    expect(screen.getByText('Keep the invoice number on the receipt')).toBeInTheDocument()
    expect(screen.queryByText('Mark missing power readings as gaps')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Needs input' }))
    expect(screen.getByText('Keep the invoice number on the receipt')).toBeInTheDocument()
    expect(screen.queryByText('Leave the cart total above the tab bar')).not.toBeInTheDocument()
    expect(screen.queryByText('2 cards still gathering evidence')).not.toBeInTheDocument()
  })

  it('searches by title or card id', () => {
    render(<TinSnipsApp answer={SAMPLE_QUEUE} />)
    fireEvent.click(screen.getByRole('button', { name: 'Search cards' }))
    fireEvent.change(screen.getByLabelText('Search by title or card ID'), { target: { value: 'DEMO-32' } })
    expect(screen.getByText('Keep the chosen chart range across sites')).toBeInTheDocument()
    expect(screen.queryByText('Keep the invoice number on the receipt')).not.toBeInTheDocument()
  })

  it('does not approve from the first bulk button', () => {
    render(<TinSnipsApp answer={SAMPLE_QUEUE} />)
    fireEvent.click(screen.getByRole('button', { name: /Approve 5/ }))
    expect(screen.getByRole('button', { name: /Approve 5/ })).toBeInTheDocument()
    expect(screen.getByText('Leave the cart total above the tab bar')).toBeInTheDocument()
  })
})
