import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { needsInput, recommended } from '../../src/tinsnips/review/queue'
import { SampleTinSnipsClient } from './sampleClient'
import { TinSnipsApp } from '../../src/tinsnips/review/TinSnipsApp'

it('loads ready card details once after the queue and opens the clip from that copy', async () => {
  const client = new SampleTinSnipsClient()
  const queue = await client.loadQueue()
  const ready = [...needsInput(queue.cards), ...recommended(queue.cards)].slice(0, 2)
  const gathering = queue.cards.find(card => card.group === 'gathering')
  const opened = ready[0]!
  const real = client.loadCard.bind(client)
  let holdRefresh = false
  let releaseRefresh: (() => void) | undefined
  const read = vi.spyOn(client, 'loadCard').mockImplementation(async (cardId) => {
    if (holdRefresh) await new Promise<void>(resolve => { releaseRefresh = resolve })
    return real(cardId)
  })
  render(<TinSnipsApp client={client} />)
  fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
  expect(await screen.findByText(opened.title)).toBeInTheDocument()
  await waitFor(() => {
    for (const card of ready) expect(read).toHaveBeenCalledWith(card.id)
  })
  await Promise.all(read.mock.results.map(result => result.value))
  expect(read.mock.calls.length).toBe(ready.length)
  if (gathering) expect(read.mock.calls.map(([id]) => id)).not.toContain(gathering.id)
  holdRefresh = true
  fireEvent.click(screen.getByRole('button', { name: new RegExp(opened.title) }))
  const dialog = await screen.findByRole('dialog', { name: opened.title })
  expect(screen.queryByText('The details are still loading.')).toBeNull()
  expect(dialog.querySelector('video, img')).toBeTruthy()
  expect(read.mock.calls.filter(([id]) => id === opened.id).length).toBeGreaterThan(1)
  releaseRefresh?.()
  await waitFor(() => {
    expect(screen.getByRole('dialog', { name: opened.title }).querySelector('video, img')).toBeTruthy()
  })
})

it('keeps extra pictures and recordings of a prepared clip behind more', async () => {
  const client = new SampleTinSnipsClient()
  const answer = await client.loadCard('DEMO-202')
  answer.card.chapters = [{
    ...answer.card.chapters[0]!,
    id: 'prepared',
    title: 'Clip',
    clipSrc: '/api/tinsnips/media/DEMO-202/prepared',
    originalSrc: null,
    poster: '/api/tinsnips/media/DEMO-202/prepared-poster',
    decisiveMoment: 'Prepared clip',
    narrated: true,
  }]
  answer.card.media.clipSrc = '/api/tinsnips/media/DEMO-202/prepared'
  answer.card.media.originalSrc = null
  answer.card.media.kind = 'video'
  answer.card.media.sourceState = 'available'
  answer.card.pictures = Array.from({ length: 6 }, (_, i) => ({ src: `/proof-${i}.png`, label: `Proof ${i + 1}` }))
  answer.card.recordings = Array.from({ length: 5 }, (_, i) => ({ src: `/rec-${i}.mp4`, label: `Recording ${i + 1}` }))
  if (answer.card.ownerNote) answer.card.ownerNote.notPerfect = 'The footer still sits a little low.'
  vi.spyOn(client, 'loadCard').mockResolvedValue(answer)
  render(<TinSnipsApp client={client} />)
  fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
  fireEvent.click(await screen.findByRole('button', { name: new RegExp(answer.card.title) }))
  const dialog = await screen.findByRole('dialog', { name: answer.card.title })
  const copy = dialog.querySelector('.card-copy')!
  expect(dialog.querySelector('video')).toHaveAttribute('src', '/api/tinsnips/media/DEMO-202/prepared')
  expect(within(copy as HTMLElement).getByText('You asked for')).toBeVisible()
  expect(within(copy as HTMLElement).getByText('You got')).toBeVisible()
  expect(within(copy as HTMLElement).getByText('Still open')).toBeVisible()
  expect(within(copy as HTMLElement).queryByText('Not perfect')).toBeNull()
  expect(dialog.querySelector('.card-layout')?.textContent).toContain(answer.card.ownerNote!.question)
  const visual = dialog.querySelector('#visual') as HTMLElement
  expect(visual.querySelector('.choices.numbered')).toBeNull()
  expect(visual.textContent).not.toContain('Enlarge')
  expect(within(visual).queryByRole('button', { name: '1 of 6' })).toBeNull()
  expect(within(visual).queryByRole('button', { name: '1 of 5' })).toBeNull()
  expect(within(dialog).getByText('more').closest('details')).not.toHaveAttribute('open')
  fireEvent.click(within(dialog).getByText('more'))
  expect(within(dialog).getByRole('button', { name: '1 of 6' })).toBeVisible()
  expect(within(dialog).getByRole('button', { name: '1 of 5' })).toBeVisible()
  expect(within(dialog).getByRole('button', { name: 'Enlarge' })).toBeVisible()
})

it('shows Still open instead of Not perfect on a card that has an open point', async () => {
  const client = new SampleTinSnipsClient()
  render(<TinSnipsApp client={client} />)
  fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
  fireEvent.click(await screen.findByRole('button', { name: /Confirm sample cart footer spacing/ }))
  const dialog = await screen.findByRole('dialog', { name: 'Confirm sample cart footer spacing' })
  expect(within(dialog).getByText('Still open')).toBeVisible()
  expect(within(dialog).getByText('The footer still sits a little low.')).toBeVisible()
  expect(within(dialog).queryByText('Not perfect')).toBeNull()
})
