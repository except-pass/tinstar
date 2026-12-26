import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { TINSNIPS_API_FIXTURE_V1 } from '../../src/shared/tinsnipsApi.fixture'
import { mapCardAnswer } from '../../src/tinsnips/review/mapAnswer'
import { SampleTinSnipsClient } from './sampleClient'
import { TinSnipsApp } from '../../src/tinsnips/review/TinSnipsApp'

describe('TinSnips chapter times', () => {
  it('opens the clip and jumps to the original recording for a criterion', async () => {
    render(<TinSnipsApp client={new SampleTinSnipsClient()} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(await screen.findByRole('button', { name: /Keep sample export jobs idempotent/ }))
    const dialog = await screen.findByRole('dialog', { name: 'Keep sample export jobs idempotent' })
    const video = dialog.querySelector('video')
    expect(video?.getAttribute('src')).toContain('/clip')
    expect(video!.currentTime).toBe(0)
    fireEvent.click(screen.getByRole('button', { name: 'Original recording' }))
    video!.muted = true
    video!.currentTime = 9
    fireEvent.timeUpdate(video!)
    expect(video!.muted).toBe(true)
    expect(screen.getByText('Watch the requested change on the sample screen.')).toBeInTheDocument()
    expect(video?.getAttribute('src')).toContain('/original')
    expect(screen.getByRole('button', { name: /Original recording/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Narrated clip/ })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /0:08Request, decisive moment/ })).toBeNull()
    fireEvent.click(screen.getByText('more'))
    fireEvent.click(screen.getByText(/Checks and evidence/))
    expect(screen.getByRole('button', { name: 'Play at 0:08' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Narrated clip/ }))
    expect(dialog.querySelector('video')?.getAttribute('src')).toContain('/clip')
    fireEvent.click(screen.getByRole('button', { name: 'Play at 0:08' }))
    expect(video!.getAttribute('src')).toContain('/original')
    expect(video!.currentTime).toBe(8)
    fireEvent.error(video!)
    expect(screen.getByRole('alert')).toHaveTextContent('cannot be opened')
    expect(screen.getByRole('link', { name: 'Open original' })).toHaveAttribute('href', expect.stringContaining('/original'))
    expect(dialog.querySelector('video')).toBeNull()
  })

  it('accounts for the held opening in both directions and ends the highlight with the original excerpt', async () => {
    const client = new SampleTinSnipsClient()
    const answer = structuredClone(TINSNIPS_API_FIXTURE_V1.cards[1]!)
    const chapter = answer.chapters[0]!
    Object.assign(chapter, {
      title: 'Panel opens', original_offset_s: 4, original_start_s: 20, original_end_s: 29,
      poster_url: '/panel.png', narration_cues: [], captions: [{ start_s: 5, end_s: 7, text: 'Panel visible' }],
    })
    answer.chapters.push({ ...chapter, chapter_id: 'next', title: 'Panel closes',
      original_start_s: 32, original_end_s: 40, media_url: '/second.mp4', poster_url: '/second.png' })
    vi.spyOn(client, 'loadCard').mockResolvedValue(mapCardAnswer(answer))
    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(await screen.findByRole('button', { name: /Keep sample export jobs idempotent/ }))
    const dialog = await screen.findByRole('dialog', { name: answer.packet.card_title })
    const video = dialog.querySelector('video')!
    const original = screen.getByRole('button', { name: 'Original recording' })
    const clip = screen.getByRole('button', { name: 'Narrated clip' })
    expect(video).toHaveAttribute('poster', '/panel.png')
    video.currentTime = 17
    fireEvent.click(original)
    expect(video.currentTime).toBe(29)
    fireEvent.click(clip)
    video.currentTime = 2
    fireEvent.click(original)
    expect(video.currentTime).toBe(20)
    expect(video).not.toHaveAttribute('poster')
    video.currentTime = 22
    fireEvent.timeUpdate(video)
    expect(screen.getByText('Panel visible')).toBeVisible()
    fireEvent.click(clip)
    expect(video.currentTime).toBe(6)
    video.currentTime = 9
    fireEvent.click(original)
    expect(video.currentTime).toBe(25)
    video.currentTime = 29
    fireEvent.timeUpdate(video)
    expect(dialog.querySelector('.chapters .active')).toBeNull()
    video.currentTime = 33
    fireEvent.timeUpdate(video)
    expect(dialog.querySelector('.chapters .active')).toHaveTextContent('Panel closes')
    fireEvent.click(clip)
    expect(video).toHaveAttribute('src', '/second.mp4')
    expect(video).toHaveAttribute('poster', '/second.png')
    expect(video.currentTime).toBe(5)
    fireEvent.click(screen.getByRole('button', { name: /Panel opens/ }))
    expect(video.getAttribute('src')).toContain('/clip')
    expect(video.currentTime).toBe(0)
  })

  it('opens the named picture at the current clip time', async () => {
    const client = new SampleTinSnipsClient()
    const answer = structuredClone(TINSNIPS_API_FIXTURE_V1.cards[1]!)
    answer.media = ['red', 'blue'].map(id => ({ ...answer.media[0]!, media_id: id, filename: id + '.png',
      media_url: '/' + id + '.png', mime_type: 'image/png' }))
    Object.assign(answer.chapters[0]!, { source_media_ids: ['blue', 'red'], original_url: '/blue.png', original_start_s: null })
    vi.spyOn(client, 'loadCard').mockResolvedValue(mapCardAnswer(answer))
    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(await screen.findByRole('button', { name: /Keep sample export jobs idempotent/ }))
    const video = (await screen.findByRole('dialog', { name: answer.packet.card_title })).querySelector('video')!
    expect(screen.getByRole('link', { name: /Open original · blue.png/ })).toHaveAttribute('href', '/blue.png')
    video.currentTime = 18
    fireEvent.timeUpdate(video)
    expect(screen.getByRole('link', { name: /Open original · red.png/ })).toHaveAttribute('href', '/red.png')
  })

  it.each(['render_failed', 'stale_build', null] as const)('keeps the original available with a reason for %s', async failed => {
    const client = new SampleTinSnipsClient()
    const answer = structuredClone(TINSNIPS_API_FIXTURE_V1.cards[1]!)
    const reason = failed ? 'Clip generation failed.' : 'No time was cited for the recording.'
    if (failed) Object.assign(answer.chapters[0]!, {
      current: false, fallback_reason: failed, fallback_text: reason, media_url: null, original_url: null,
    })
    else {
      answer.chapters = []
      answer.chapter_notes = [reason]
    }
    vi.spyOn(client, 'loadCard').mockResolvedValue(mapCardAnswer(answer))
    render(<TinSnipsApp client={client} />)
    fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
    fireEvent.click(await screen.findByRole('button', { name: /Keep sample export jobs idempotent/ }))
    const dialog = await screen.findByRole('dialog', { name: answer.packet.card_title })
    expect(dialog.querySelector('video')?.getAttribute('src')).toContain('/original')
    expect(screen.getByText(failed ? 'The saved clip needs to be refreshed.' : reason)).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Narrated clip' })).toBeNull()
  })
})
