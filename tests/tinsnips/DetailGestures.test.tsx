import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { SampleTinSnipsClient } from './sampleClient'
import { TinSnipsApp } from '../../src/tinsnips/review/TinSnipsApp'

afterEach(() => {
  localStorage.clear()
  sessionStorage.clear()
})

const touch = { pointerType: 'touch' }

async function openRecommendedCard() {
  render(<TinSnipsApp client={new SampleTinSnipsClient()} />)
  fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
  fireEvent.click(await screen.findByRole('button', { name: /Keep sample export jobs idempotent/ }))
  return screen.findByRole('dialog', { name: 'Keep sample export jobs idempotent' })
}

describe('TinSnips detail gestures', () => {
  it('skips directly on a left swipe and stages Accept card on a right swipe', async () => {
    const dialog = await openRecommendedCard()
    fireEvent.pointerDown(dialog, { ...touch, clientX: 200, clientY: 200 })
    fireEvent.pointerUp(dialog, { ...touch, clientX: 40, clientY: 204 })
    expect(screen.queryByText('What should the team change?')).not.toBeInTheDocument()
    expect(screen.getByRole('dialog', { name: 'Hold sample checkout until production verification' })).toBeInTheDocument()

    const second = screen.getByRole('dialog', { name: 'Hold sample checkout until production verification' })
    fireEvent.pointerDown(second, { ...touch, clientX: 40, clientY: 200 })
    fireEvent.pointerUp(second, { ...touch, clientX: 200, clientY: 198 })
    expect(screen.getByText(/Tap Accept card to confirm/)).toBeInTheDocument()
    expect(screen.getByRole('dialog', { name: 'Hold sample checkout until production verification' })).toBeInTheDocument()
  })

  it('does not commit on a vertical move or cancelled swipe', async () => {
    const dialog = await openRecommendedCard()
    fireEvent.pointerDown(dialog, { ...touch, clientX: 80, clientY: 40 })
    fireEvent.pointerUp(dialog, { ...touch, clientX: 84, clientY: 180 })
    expect(screen.getByRole('dialog', { name: 'Keep sample export jobs idempotent' })).toBeInTheDocument()
    fireEvent.pointerDown(dialog, { ...touch, clientX: 40, clientY: 200 })
    fireEvent.pointerCancel(dialog)
    fireEvent.pointerUp(dialog, { ...touch, clientX: 200, clientY: 200 })
    expect(screen.queryByText(/Tap Accept card to confirm/)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Accept card' })).toBeInTheDocument()
  })

  it('ignores swipes that start on the video and ignores mouse drags', async () => {
    const dialog = await openRecommendedCard()
    const video = dialog.querySelector('video')
    expect(video).toBeTruthy()
    fireEvent.pointerDown(video!, { ...touch, clientX: 40, clientY: 200 })
    fireEvent.pointerUp(video!, { ...touch, clientX: 200, clientY: 198 })
    expect(screen.queryByText(/Tap Accept card to confirm/)).not.toBeInTheDocument()

    fireEvent.pointerDown(dialog, { pointerType: 'mouse', clientX: 40, clientY: 200 })
    fireEvent.pointerUp(dialog, { pointerType: 'mouse', clientX: 200, clientY: 198 })
    expect(screen.queryByText(/Tap Accept card to confirm/)).not.toBeInTheDocument()
    expect(screen.getByRole('dialog', { name: 'Keep sample export jobs idempotent' })).toBeInTheDocument()
  })
})
