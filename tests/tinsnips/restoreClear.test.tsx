import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SampleTinSnipsClient } from './sampleClient'
import { clearReturnState, loadReturnState, saveReturnState } from '../../src/tinsnips/review/returnState'
import { TinSnipsApp } from '../../src/tinsnips/review/TinSnipsApp'

describe('TinSnips playback restore', () => {
  beforeEach(() => {
    clearReturnState()
  })

  afterEach(() => {
    clearReturnState()
  })

  it('discards playback when the result changes on the same packet', async () => {
    const client = new SampleTinSnipsClient()
    const answer = await client.loadCard('DEMO-202')
    saveReturnState({ cardId: answer.card.id, chapterId: null, timeS: 12, playing: false,
      selectedIds: [], revision: answer.card.revision! })
    answer.card.revision = 'replacement'
    vi.spyOn(client, 'loadCard').mockResolvedValue(answer)
    render(<TinSnipsApp client={client} />)
    const notice = await screen.findByText(/Take a fresh look/)
    await waitFor(() => expect(notice).toBeVisible())
    expect(screen.getByRole('dialog').querySelector('video')!.currentTime).toBe(0)
  })

  it('clears a restored playback time before the next card opens', async () => {
    const client = new SampleTinSnipsClient()
    const { card } = await client.loadCard('DEMO-202')
    saveReturnState({
      cardId: 'DEMO-202',
      chapterId: null,
      playback: 'clip',
      timeS: 12,
      playing: false,
      selectedIds: ['DEMO-202'],
      selectedVersions: { 'DEMO-202': JSON.stringify([card.packetVersion, card.verdictAt, card.ownerQuestion]) },
      revision: card.revision!,
    })
    render(<TinSnipsApp client={client} />)
    await screen.findByRole('dialog', { name: 'Keep sample export jobs idempotent' }, { timeout: 5000 })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve' })).toBeInTheDocument(), { timeout: 5000 })
    const first = screen.getByRole('dialog', { name: 'Keep sample export jobs idempotent' })
    const firstVideo = first.querySelector('video')
    expect(firstVideo).toBeTruthy()
    await waitFor(() => expect(firstVideo!.currentTime).toBe(12))
    expect(firstVideo!.getAttribute('src')).toContain('/clip')
    expect(screen.getByRole('button', { name: 'Approve 1' })).toBeInTheDocument()
    expect(loadReturnState()).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Approve' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve' })).toBeInTheDocument(), { timeout: 5000 })
    const second = screen.getByRole('dialog', { name: 'Hold sample checkout until production verification' })
    const secondVideo = second.querySelector('video')
    expect(secondVideo).toBeTruthy()
    expect(secondVideo!.currentTime).toBe(0)
  })
})
