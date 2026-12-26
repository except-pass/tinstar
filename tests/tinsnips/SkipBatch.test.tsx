import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { SampleTinSnipsClient } from './sampleClient'
import { TinSnipsApp } from '../../src/tinsnips/review/TinSnipsApp'

describe('TinSnips skip sheet', () => {
  it('asks skip choices with no default and changes nothing on cancel', async () => {
    render(<TinSnipsApp client={new SampleTinSnipsClient()} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(await screen.findByRole('button', { name: /Confirm sample cart footer spacing/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Skip' }))
    expect(screen.getByText('Skip DEMO-201?')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Review later/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Get more evidence/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Send back/ })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Close panel' }))
    expect(screen.queryByText('Skip DEMO-201?')).not.toBeInTheDocument()
    expect(screen.getByRole('dialog', { name: 'Confirm sample cart footer spacing' })).toBeInTheDocument()
  })

  it('requires a note for more evidence and request changes', async () => {
    render(<TinSnipsApp client={new SampleTinSnipsClient()} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(await screen.findByRole('button', { name: /Confirm sample cart footer spacing/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Skip' }))
    fireEvent.click(screen.getByRole('button', { name: /Get more evidence/ }))
    expect(screen.getByRole('button', { name: 'Send back' })).toBeDisabled()
    fireEvent.change(screen.getByLabelText('Review note'), { target: { value: 'Need a receipt picture.' } })
    expect(screen.getByRole('button', { name: 'Send back' })).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Skip' }))
    expect(screen.getByText('Send the card back and say which proof is missing.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Get more evidence/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Skip' }))
    fireEvent.click(screen.getByRole('button', { name: /Send back/ }))
    expect(screen.getByRole('button', { name: 'Send back' })).toBeDisabled()
  })

  it('shows an open evidence request receipt when sending back for more evidence', async () => {
    render(<TinSnipsApp client={new SampleTinSnipsClient()} />)
    const title = 'Hold sample checkout until production verification'
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(await screen.findByRole('button', { name: new RegExp(title) }))
    fireEvent.click(await screen.findByRole('button', { name: 'Skip' }))
    fireEvent.click(screen.getByText('Get more evidence'))
    const note = screen.getByLabelText('Review note')
    expect(note).toHaveFocus()
    fireEvent.change(note, { target: { value: 'Show the final count' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send back' }))
    expect(await screen.findByText(/moved to Queued in Jira with your reason: Proof missing: Show the final count/)).toBeInTheDocument()
  })
})
