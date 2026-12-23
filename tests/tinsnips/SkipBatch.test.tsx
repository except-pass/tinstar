import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { SampleTinSnipsClient } from '../../src/tinsnips/review/sampleClient'
import { TinSnipsApp } from '../../src/tinsnips/review/TinSnipsApp'

describe('TinSnips skip and batch', () => {
  it('asks skip choices with no default and changes nothing on cancel', async () => {
    render(<TinSnipsApp client={new SampleTinSnipsClient()} />)
    fireEvent.click(await screen.findByRole('heading', { level: 3, name: 'Confirm sample cart footer spacing' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Skip' }))
    expect(screen.getByText('Skip DEMO-201?')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Review later/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Get more evidence/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Request changes/ })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Close panel' }))
    expect(screen.queryByText('Skip DEMO-201?')).not.toBeInTheDocument()
    const detail = screen.getByRole('dialog', { name: 'Confirm sample cart footer spacing' })
    expect(within(detail).getByRole('heading', { level: 2, name: 'Confirm sample cart footer spacing' })).toBeInTheDocument()
  })

  it('requires a note for more evidence and request changes', async () => {
    render(<TinSnipsApp client={new SampleTinSnipsClient()} />)
    fireEvent.click(await screen.findByRole('heading', { level: 3, name: 'Confirm sample cart footer spacing' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Skip' }))
    fireEvent.click(screen.getByRole('button', { name: /Get more evidence/ }))
    expect(screen.getByRole('button', { name: 'Save and continue' })).toBeDisabled()
    fireEvent.change(screen.getByLabelText('Review note'), { target: { value: 'Need a receipt picture.' } })
    expect(screen.getByRole('button', { name: 'Save and continue' })).toBeEnabled()
  })

  it('opens batch confirmation from Approve N without approving yet', async () => {
    render(<TinSnipsApp client={new SampleTinSnipsClient()} />)
    fireEvent.click(await screen.findByRole('button', { name: /Approve 2/ }))
    const dialog = screen.getByRole('dialog', { name: 'Approve 2 cards?' })
    expect(within(dialog).getByText('Done')).toBeInTheDocument()
    expect(within(dialog).getByText('Waiting for Prod Release')).toBeInTheDocument()
    expect(within(dialog).getByText('Keep sample export jobs idempotent')).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(screen.getByRole('button', { name: /Approve 2/ })).toBeInTheDocument()
  })

  it('lets a single card be removed and shows a receipt after confirmation', async () => {
    render(<TinSnipsApp client={new SampleTinSnipsClient()} />)
    fireEvent.click(await screen.findByRole('button', { name: /Approve 2/ }))
    fireEvent.click(screen.getAllByRole('button', { name: 'Remove' })[0]!)
    const dialog = screen.getByRole('dialog', { name: 'Approve 1 card?' })
    fireEvent.click(within(dialog).getByRole('button', { name: /Approve 1/ }))
    expect(await screen.findByText('Approval receipts')).toBeInTheDocument()
    const receipts = screen.getByRole('dialog', { name: /1 accepted, 0 skipped/ })
    expect(within(receipts).getByText('Hold sample checkout until production verification')).toBeInTheDocument()
    expect(within(receipts).getByText(/accepted · Waiting for Prod Release/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument()
  })

  it('includes earlier open recommendations when spot-checking the second row', async () => {
    render(<TinSnipsApp client={new SampleTinSnipsClient()} />)
    fireEvent.click(await screen.findByText('Hold sample checkout until production verification'))
    fireEvent.click(await screen.findByRole('button', { name: 'Approve all 2' }))
    const dialog = screen.getByRole('dialog', { name: 'Approve 2 cards?' })
    expect(within(dialog).getByText('Inspector’s recommendations')).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Approve 2' }))
    await screen.findByText(/2 accepted/)
    expect(screen.queryByText('2 of 2')).not.toBeInTheDocument()
  })
})
