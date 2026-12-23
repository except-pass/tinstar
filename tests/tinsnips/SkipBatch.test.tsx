import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { SampleTinSnipsClient } from '../../src/tinsnips/review/sampleClient'
import { TinSnipsApp } from '../../src/tinsnips/review/TinSnipsApp'

describe('TinSnips skip and batch', () => {
  it('asks skip choices with no default and changes nothing on cancel', async () => {
    render(<TinSnipsApp client={new SampleTinSnipsClient()} />)
    fireEvent.click(await screen.findByText('Confirm sample cart footer spacing'))
    fireEvent.click(await screen.findByRole('button', { name: 'Skip' }))
    expect(screen.getByText('Skip DEMO-201?')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Review later/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Get more evidence/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Request changes/ })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Close panel' }))
    expect(screen.queryByText('Skip DEMO-201?')).not.toBeInTheDocument()
    expect(screen.getByText('Confirm sample cart footer spacing')).toBeInTheDocument()
  })

  it('requires a note for more evidence and request changes', async () => {
    render(<TinSnipsApp client={new SampleTinSnipsClient()} />)
    fireEvent.click(await screen.findByText('Confirm sample cart footer spacing'))
    fireEvent.click(await screen.findByRole('button', { name: 'Skip' }))
    fireEvent.click(screen.getByRole('button', { name: /Get more evidence/ }))
    expect(screen.getByRole('button', { name: 'Save and continue' })).toBeDisabled()
    fireEvent.change(screen.getByLabelText('Review note'), { target: { value: 'Need a receipt picture.' } })
    expect(screen.getByRole('button', { name: 'Save and continue' })).toBeEnabled()
  })

  it('opens batch confirmation from Approve N without approving yet', async () => {
    render(<TinSnipsApp client={new SampleTinSnipsClient()} />)
    fireEvent.click(await screen.findByRole('button', { name: /Approve 2/ }))
    expect(screen.getByText('Approve 2 cards?')).toBeInTheDocument()
    expect(screen.getByText('Done')).toBeInTheDocument()
    expect(screen.getByText('Waiting for Prod Release')).toBeInTheDocument()
    expect(screen.getByText('Keep sample export jobs idempotent')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.getByRole('button', { name: /Approve 2/ })).toBeInTheDocument()
  })

  it('lets a single card be removed and shows a receipt after confirmation', async () => {
    render(<TinSnipsApp client={new SampleTinSnipsClient()} />)
    fireEvent.click(await screen.findByRole('button', { name: /Approve 2/ }))
    fireEvent.click(screen.getAllByRole('button', { name: 'Remove' })[0]!)
    expect(screen.getByText('Approve 1 card?')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Approve 1/ }))
    expect(await screen.findByText('Approval receipts')).toBeInTheDocument()
    expect(screen.getByText(/1 accepted, 0 skipped, 0 failed, 0 uncertain/)).toBeInTheDocument()
    expect(screen.getByText('Hold sample checkout until production verification')).toBeInTheDocument()
    expect(screen.getByText(/accepted/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument()
  })
})
