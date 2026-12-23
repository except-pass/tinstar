import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { TinSnipsApp } from '../../src/tinsnips/review/TinSnipsApp'
import { SAMPLE_QUEUE } from '../../src/tinsnips/review/sampleQueue'

describe('TinSnips detail gestures', () => {
  it('opens Skip on a left swipe and does not approve on a right swipe', () => {
    render(<TinSnipsApp answer={SAMPLE_QUEUE} />)
    fireEvent.click(screen.getByText('Leave the cart total above the tab bar'))
    const dialog = screen.getByRole('dialog', { name: 'Leave the cart total above the tab bar' })
    fireEvent.pointerDown(dialog, { clientX: 200, clientY: 200 })
    fireEvent.pointerUp(dialog, { clientX: 40, clientY: 204 })
    expect(screen.getByText('Skip DEMO-31?')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Close panel' }))

    fireEvent.pointerDown(dialog, { clientX: 40, clientY: 200 })
    fireEvent.pointerUp(dialog, { clientX: 200, clientY: 198 })
    expect(screen.getByText(/Approval staged/)).toBeInTheDocument()
    expect(screen.getByText('Leave the cart total above the tab bar')).toBeInTheDocument()
  })

  it('does not commit on a vertical move or cancelled swipe', () => {
    render(<TinSnipsApp answer={SAMPLE_QUEUE} />)
    fireEvent.click(screen.getByText('Leave the cart total above the tab bar'))
    const dialog = screen.getByRole('dialog', { name: 'Leave the cart total above the tab bar' })
    fireEvent.pointerDown(dialog, { clientX: 80, clientY: 40 })
    fireEvent.pointerUp(dialog, { clientX: 84, clientY: 180 })
    expect(screen.queryByText('Skip DEMO-31?')).not.toBeInTheDocument()
    fireEvent.pointerDown(dialog, { clientX: 40, clientY: 200 })
    fireEvent.pointerCancel(dialog)
    fireEvent.pointerUp(dialog, { clientX: 200, clientY: 200 })
    expect(screen.queryByText(/Approval staged/)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Approve' })).toBeInTheDocument()
  })
})
