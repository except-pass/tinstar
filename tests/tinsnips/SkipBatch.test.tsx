import { fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SampleTinSnipsClient } from './sampleClient'
import { TinSnipsApp } from '../../src/tinsnips/review/TinSnipsApp'

afterEach(() => {
  localStorage.clear()
  sessionStorage.clear()
})

describe('TinSnips send back sheet and one-tap skip', () => {
  it('opens text-only Send Back sheet without menu choices, and one-tap Skip keeps the card for later', async () => {
    render(<TinSnipsApp client={new SampleTinSnipsClient()} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(await screen.findByRole('button', { name: /Confirm sample cart footer spacing/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Send Back' }))
    const sheet = screen.getByRole('dialog', { name: 'What should the team change?' })
    expect(within(sheet).getByText('What should the team change?')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Review later/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /Get more evidence/ })).toBeNull()
    expect(within(sheet).getByRole('button', { name: 'Send Back' })).toBeDisabled()
    fireEvent.change(within(sheet).getByLabelText('Review note'), { target: { value: 'Fix footer alignment.' } })
    expect(within(sheet).getByRole('button', { name: 'Send Back' })).toBeEnabled()
    fireEvent.click(within(sheet).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByText('What should the team change?')).toBeNull()

    // One-tap Skip advances immediately without opening any sheet.
    fireEvent.click(screen.getByRole('button', { name: 'Skip' }))
    expect(screen.queryByText('What should the team change?')).toBeNull()
    expect(screen.getByRole('dialog', { name: 'Wait for a blocked sample lab capture' })).toBeInTheDocument()
  })

  it('keeps a typed Send Back reason on save failure and across reload', async () => {
    const client = new SampleTinSnipsClient()
    const skip = vi.spyOn(client, 'skip').mockRejectedValueOnce(new Error('Network error'))
    const first = render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(await screen.findByRole('button', { name: /Confirm sample cart footer spacing/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Send Back' }))
    const sheet = screen.getByRole('dialog', { name: 'What should the team change?' })
    const note = within(sheet).getByLabelText('Review note')
    expect(note).toHaveFocus()
    fireEvent.change(note, { target: { value: 'Show the final count' } })
    fireEvent.click(within(sheet).getByRole('button', { name: 'Send Back' }))
    // Advances immediately without blocking on server save.
    expect(screen.queryByRole('dialog', { name: 'What should the team change?' })).toBeNull()
    expect(await screen.findByText('Network error')).toBeInTheDocument()
    first.unmount()

    const reloaded = new SampleTinSnipsClient()
    render(<TinSnipsApp client={reloaded} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(await screen.findByRole('button', { name: /Confirm sample cart footer spacing/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Send Back' }))
    const sheet2 = screen.getByRole('dialog', { name: 'What should the team change?' })
    expect(within(sheet2).getByLabelText('Review note')).toHaveValue('Show the final count')
    fireEvent.click(within(sheet2).getByRole('button', { name: 'Send Back' }))
    expect(await screen.findByText('DEMO-201 sent back.')).toBeInTheDocument()
    expect(screen.queryByText(/moved to Queued in Jira/)).toBeNull()
    expect(skip).toHaveBeenCalledTimes(1)
  })
})
