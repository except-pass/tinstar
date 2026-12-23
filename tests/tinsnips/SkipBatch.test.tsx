import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { TinSnipsApp } from '../../src/tinsnips/review/TinSnipsApp'
import { SAMPLE_QUEUE } from '../../src/tinsnips/review/sampleQueue'

describe('TinSnips skip and batch', () => {
  it('asks skip choices with no default and changes nothing on cancel', () => {
    render(<TinSnipsApp answer={SAMPLE_QUEUE} />)
    fireEvent.click(screen.getByText('Keep the invoice number on the receipt'))
    fireEvent.click(screen.getByRole('button', { name: 'Skip' }))
    expect(screen.getByText('Skip DEMO-21?')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Review later/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Get more evidence/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Request changes/ })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Close panel' }))
    expect(screen.queryByText('Skip DEMO-21?')).not.toBeInTheDocument()
    expect(screen.getByText('Keep the invoice number on the receipt')).toBeInTheDocument()
  })

  it('requires a note for more evidence and request changes', () => {
    render(<TinSnipsApp answer={SAMPLE_QUEUE} />)
    fireEvent.click(screen.getByText('Keep the invoice number on the receipt'))
    fireEvent.click(screen.getByRole('button', { name: 'Skip' }))
    fireEvent.click(screen.getByRole('button', { name: /Get more evidence/ }))
    expect(screen.getByRole('button', { name: 'Save and continue' })).toBeDisabled()
    fireEvent.change(screen.getByLabelText('Review note'), { target: { value: 'Need a receipt picture.' } })
    expect(screen.getByRole('button', { name: 'Save and continue' })).toBeEnabled()
  })

  it('opens batch confirmation from Approve N without approving yet', () => {
    render(<TinSnipsApp answer={SAMPLE_QUEUE} />)
    fireEvent.click(screen.getByRole('button', { name: /Approve 5/ }))
    expect(screen.getByText('Approve 5 cards?')).toBeInTheDocument()
    expect(screen.getByText('Done')).toBeInTheDocument()
    expect(screen.getByText('Waiting for Prod Release')).toBeInTheDocument()
    expect(screen.getByText('Leave the cart total above the tab bar')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.getByRole('button', { name: /Approve 5/ })).toBeInTheDocument()
  })

  it('lets a single card be removed and shows a receipt after confirmation', () => {
    render(<TinSnipsApp answer={SAMPLE_QUEUE} />)
    fireEvent.click(screen.getByRole('button', { name: /Approve 5/ }))
    fireEvent.click(screen.getAllByRole('button', { name: 'Remove' })[0]!)
    expect(screen.getByText('Approve 4 cards?')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Approve 4/ }))
    expect(screen.getByText('Approval receipts')).toBeInTheDocument()
    expect(screen.getAllByText(/Sample approval recorded/).length).toBe(4)
    expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument()
  })
})
