import { fireEvent, render, screen, within } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { SampleTinSnipsClient } from './sampleClient'
import { TinSnipsApp } from '../../src/tinsnips/review/TinSnipsApp'

it('shows a prepared clip without empty labels, with its poster and no chapter button', async () => {
  const client = new SampleTinSnipsClient()
  const queue = await client.loadQueue()
  queue.sample = false
  const row = queue.cards.find(card => card.id === 'DEMO-202')!
  row.poster = '/api/tinsnips/media/DEMO-202/prepared-poster'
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
  answer.card.media.caption = 'Prepared clip'
  vi.spyOn(client, 'loadQueue').mockResolvedValue(queue)
  vi.spyOn(client, 'loadCard').mockResolvedValue(answer)
  const view = render(<TinSnipsApp client={client} />)
  expect(await screen.findByText(answer.card.title)).toBeInTheDocument()
  expect(view.container.querySelector(`.thumb img[src="${row.poster}"]`)).toHaveAttribute('src', row.poster)
  fireEvent.click(screen.getByRole('heading', { level: 3, name: answer.card.title }))
  const dialog = await screen.findByRole('dialog', { name: answer.card.title })
  const video = dialog.querySelector('video')!
  expect(video).toHaveAttribute('src', '/api/tinsnips/media/DEMO-202/prepared')
  expect(video).toHaveAttribute('poster', '/api/tinsnips/media/DEMO-202/prepared-poster')
  expect(video).toHaveAttribute('preload', 'metadata')
  expect(within(dialog).queryByText('Narrated clip')).toBeNull()
  expect(within(dialog).queryByRole('button', { name: 'Clip' })).toBeNull()
  expect(within(dialog).queryByText('Prepared clip')).toBeNull()
  expect(dialog.querySelector('.chapters')).toBeNull()
  expect(dialog.querySelector('.card-layout figure')).toBeTruthy()
  expect(dialog.querySelector('.card-copy')).toHaveTextContent('You asked for')
  expect(within(dialog).queryByText('1 of 1')).toBeNull()
  expect(dialog.querySelector('.caption-room')).toBeTruthy()
  fireEvent.click(within(dialog).getByRole('button', { name: 'Captions on' }))
  expect(dialog.querySelector('.caption-room')).toBeNull()
})

it('warns above a stale prepared clip and prevents decisions', async () => {
  const client = new SampleTinSnipsClient()
  const answer = await client.loadCard('DEMO-202')
  answer.card.stale = true
  answer.card.chapters[0]!.id = 'prepared'
  vi.spyOn(client, 'loadCard').mockResolvedValue(answer)
  render(<TinSnipsApp client={client} />)
  fireEvent.click(await screen.findByRole('heading', { level: 3, name: 'Keep sample export jobs idempotent' }))
  const dialog = await screen.findByRole('dialog', { name: answer.card.title })
  expect(dialog.querySelector('video')?.previousElementSibling).toHaveTextContent('This card changed after the clip was made.')
  expect(within(dialog).queryByRole('button', { name: /^(Approve|Skip)$/ })).toBeNull()
})

it('shows chapter buttons only when there are two or more chapters', async () => {
  const client = new SampleTinSnipsClient()
  const answer = await client.loadCard('DEMO-202')
  answer.card.chapters = [
    answer.card.chapters[0]!,
    { ...answer.card.chapters[0]!, id: 'next', title: 'Second chapter' },
  ]
  vi.spyOn(client, 'loadCard').mockResolvedValue(answer)
  render(<TinSnipsApp client={client} />)
  fireEvent.click(await screen.findByRole('heading', { level: 3, name: 'Keep sample export jobs idempotent' }))
  const dialog = await screen.findByRole('dialog', { name: answer.card.title })
  expect(within(dialog).getByRole('button', { name: /Second chapter/ })).toBeInTheDocument()
})

it('shows the live-off notice once when a card is ready to decide', async () => {
  const client = new SampleTinSnipsClient()
  const queue = await client.loadQueue()
  queue.sample = false
  queue.liveActionsEnabled = false
  vi.spyOn(client, 'loadQueue').mockResolvedValue(queue)
  render(<TinSnipsApp client={client} />)
  expect(await screen.findByText('Need your input')).toBeInTheDocument()
  expect(screen.getAllByText('Live actions are switched off.')).toHaveLength(1)
  expect(screen.queryByText('Live actions off')).toBeNull()
})
