import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { SampleTinSnipsClient } from '../../src/tinsnips/review/sampleClient'
import { TinSnipsApp } from '../../src/tinsnips/review/TinSnipsApp'

const touch = { pointerType: 'touch' }

describe('TinSnips detail gestures', () => {
  it('opens Skip on a left swipe and does not approve on a right swipe', async () => {
    render(<TinSnipsApp client={new SampleTinSnipsClient()} />)
    fireEvent.click(await screen.findByText('Keep sample export jobs idempotent'))
    const dialog = await screen.findByRole('dialog', { name: 'Keep sample export jobs idempotent' })
    fireEvent.pointerDown(dialog, { ...touch, clientX: 200, clientY: 200 })
    fireEvent.pointerUp(dialog, { ...touch, clientX: 40, clientY: 204 })
    expect(screen.getByText('Skip DEMO-202?')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Close panel' }))

    fireEvent.pointerDown(dialog, { ...touch, clientX: 40, clientY: 200 })
    fireEvent.pointerUp(dialog, { ...touch, clientX: 200, clientY: 198 })
    expect(screen.getByText(/Approval staged/)).toBeInTheDocument()
    expect(screen.getByText('Keep sample export jobs idempotent')).toBeInTheDocument()
  })

  it('does not commit on a vertical move or cancelled swipe', async () => {
    render(<TinSnipsApp client={new SampleTinSnipsClient()} />)
    fireEvent.click(await screen.findByText('Keep sample export jobs idempotent'))
    const dialog = await screen.findByRole('dialog', { name: 'Keep sample export jobs idempotent' })
    fireEvent.pointerDown(dialog, { ...touch, clientX: 80, clientY: 40 })
    fireEvent.pointerUp(dialog, { ...touch, clientX: 84, clientY: 180 })
    expect(screen.queryByText('Skip DEMO-202?')).not.toBeInTheDocument()
    fireEvent.pointerDown(dialog, { ...touch, clientX: 40, clientY: 200 })
    fireEvent.pointerCancel(dialog)
    fireEvent.pointerUp(dialog, { ...touch, clientX: 200, clientY: 200 })
    expect(screen.queryByText(/Approval staged/)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Approve' })).toBeInTheDocument()
  })

  it('ignores swipes that start on the video and ignores mouse drags', async () => {
    render(<TinSnipsApp client={new SampleTinSnipsClient()} />)
    fireEvent.click(await screen.findByText('Keep sample export jobs idempotent'))
    const dialog = await screen.findByRole('dialog', { name: 'Keep sample export jobs idempotent' })
    const video = dialog.querySelector('video')
    expect(video).toBeTruthy()
    fireEvent.pointerDown(video!, { ...touch, clientX: 40, clientY: 200 })
    fireEvent.pointerUp(video!, { ...touch, clientX: 200, clientY: 198 })
    expect(screen.queryByText(/Approval staged/)).not.toBeInTheDocument()

    fireEvent.pointerDown(dialog, { pointerType: 'mouse', clientX: 40, clientY: 200 })
    fireEvent.pointerUp(dialog, { pointerType: 'mouse', clientX: 200, clientY: 198 })
    expect(screen.queryByText(/Approval staged/)).not.toBeInTheDocument()
    expect(screen.queryByText('Skip DEMO-202?')).not.toBeInTheDocument()
  })
})
