import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { SampleTinSnipsClient } from '../../src/tinsnips/review/sampleClient'
import { TinSnipsApp } from '../../src/tinsnips/review/TinSnipsApp'

describe('TinSnips chapter times', () => {
  it('opens the original recording and jumps by the original timestamp', async () => {
    render(<TinSnipsApp client={new SampleTinSnipsClient()} />)
    fireEvent.click(await screen.findByRole('heading', { level: 3, name: 'Keep sample export jobs idempotent' }))
    const dialog = await screen.findByRole('dialog', { name: 'Keep sample export jobs idempotent' })
    const video = dialog.querySelector('video')
    video!.muted = true
    video!.currentTime = 9
    fireEvent.timeUpdate(video!)
    expect(video!.muted).toBe(true)
    expect(screen.getByText('Watch the requested change on the sample screen.')).toBeInTheDocument()
    expect(video?.getAttribute('src')).toContain('/original')
    expect(screen.getByRole('button', { name: /Original recording/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Narrated clip/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /0:08Request, decisive moment/ })).toBeInTheDocument()
    fireEvent.click(screen.getByText(/Acceptance criteria and evidence/))
    expect(screen.getByRole('button', { name: 'Play at 0:08' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Narrated clip/ }))
    expect(dialog.querySelector('video')?.getAttribute('src')).toContain('/clip')
    expect(screen.getByRole('button', { name: /0:00Request, decisive moment/ })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Play at 0:08' }))
    expect(video!.getAttribute('src')).toContain('/original')
    expect(video!.currentTime).toBe(8)
    fireEvent.error(video!)
    expect(screen.getByRole('alert')).toHaveTextContent('cannot be opened')
    expect(screen.getByRole('link', { name: 'Open original' })).toHaveAttribute('href', expect.stringContaining('/original'))
    expect(dialog.querySelector('video')).toBeNull()
  })
})
