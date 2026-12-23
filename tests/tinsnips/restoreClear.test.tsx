import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SampleTinSnipsClient } from '../../src/tinsnips/review/sampleClient'
import { clearReturnState, loadReturnState, saveReturnState } from '../../src/tinsnips/review/returnState'
import { TinSnipsApp } from '../../src/tinsnips/review/TinSnipsApp'

describe('TinSnips playback restore', () => {
  beforeEach(() => {
    clearReturnState()
  })

  afterEach(() => {
    clearReturnState()
  })

  it('clears a restored playback time before the next card opens', async () => {
    saveReturnState({
      cardId: 'DEMO-202',
      chapterId: null,
      timeS: 12,
      playing: false,
      selectedIds: [],
      revision: 'pkt-demo-202-1',
    })
    render(<TinSnipsApp client={new SampleTinSnipsClient()} />)
    const first = await screen.findByRole('dialog', { name: 'Keep sample export jobs idempotent' }, { timeout: 5000 })
    const firstVideo = first.querySelector('video')
    expect(firstVideo).toBeTruthy()
    expect(firstVideo!.currentTime).toBe(12)
    expect(loadReturnState()).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    const second = await screen.findByRole('dialog', { name: 'Hold sample checkout until production verification' }, { timeout: 5000 })
    const secondVideo = second.querySelector('video')
    expect(secondVideo).toBeTruthy()
    expect(secondVideo!.currentTime).toBe(0)
  })
})
