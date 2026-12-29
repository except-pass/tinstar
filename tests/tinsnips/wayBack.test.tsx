import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { flushSync } from 'react-dom'
import { afterEach, expect, it, vi } from 'vitest'
import { SampleTinSnipsClient } from './sampleClient'
import { TinSnipsApp } from '../../src/tinsnips/review/TinSnipsApp'
import { loadReturnState, saveReturnState } from '../../src/tinsnips/review/returnState'

afterEach(() => {
  localStorage.clear()
  sessionStorage.clear()
})

it('shows a Jira receipt after accept and an empty state after the last card', async () => {
  const client = new SampleTinSnipsClient()
  const load = client.loadQueue.bind(client)
  client.loadQueue = async () => {
    const q = await load()
    return { ...q, cards: q.cards.filter(card => !['DEMO-207', 'DEMO-208'].includes(card.id)) }
  }
  render(<TinSnipsApp client={client} />)
  fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
  fireEvent.click(await screen.findByRole('button', { name: /Hold sample checkout until production verification/ }))
  fireEvent.click(await screen.findByRole('button', { name: 'Accept card' }))
  expect(await screen.findByText(/DEMO-203 accepted/)).toBeInTheDocument()
  expect(screen.queryByText(/moved to Waiting for Prod Release in Jira/)).toBeNull()
  expect(screen.getByRole('button', { name: 'Back to queue' })).toBeInTheDocument()
})

it('moves one-tap skipped cards to the end of Individual immediately', async () => {
  render(<TinSnipsApp client={new SampleTinSnipsClient()} />)
  fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
  fireEvent.click(await screen.findByRole('button', { name: /Confirm sample cart footer spacing/ }))
  const cards = [
    { id: 'DEMO-201', title: 'Confirm sample cart footer spacing' },
    { id: 'DEMO-202', title: 'Keep sample export jobs idempotent' },
    { id: 'DEMO-203', title: 'Hold sample checkout until production verification' },
    { id: 'DEMO-207', title: 'Wait for a blocked sample lab capture' },
    { id: 'DEMO-208', title: 'Review a waived sample accessibility check' },
  ]
  for (let i = 0; i < cards.length; i++) {
    const card = cards[i]!
    await screen.findByRole('dialog', { name: card.title })
    fireEvent.click(await screen.findByRole('button', { name: 'Skip' }))
    if (i + 1 < cards.length) {
      await screen.findByRole('dialog', { name: cards[i + 1]!.title })
    }
  }
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.getByText('Confirm sample cart footer spacing')).toBeInTheDocument()
})

it('saves the open card so a reload can return to it', async () => {
  render(<TinSnipsApp client={new SampleTinSnipsClient()} />)
  fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
  fireEvent.click(await screen.findByRole('button', { name: /Confirm sample cart footer spacing/ }))
  await screen.findByRole('dialog', { name: 'Confirm sample cart footer spacing' })
  window.dispatchEvent(new Event('pagehide'))
  expect(loadReturnState()?.cardId).toBe('DEMO-201')
})

it('starts an opened card at the top and returns the list to its old place', async () => {
  const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(() => {})
  Object.defineProperty(window, 'scrollY', { configurable: true, value: 420 })
  render(<TinSnipsApp client={new SampleTinSnipsClient()} />)
  fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
  fireEvent.click(await screen.findByRole('button', { name: /Confirm sample cart footer spacing/ }))
  await screen.findByRole('dialog', { name: 'Confirm sample cart footer spacing' })
  expect(scrollTo).toHaveBeenCalledWith(0, 0)
  fireEvent.click(screen.getByRole('button', { name: 'Close' }))
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Confirm sample cart footer spacing' })).toBeNull())
  expect(scrollTo).toHaveBeenCalledWith(0, 420)
  scrollTo.mockRestore()
})

it('lets Back close an open card and return to the list', async () => {
  render(<TinSnipsApp client={new SampleTinSnipsClient()} />)
  fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
  fireEvent.click(await screen.findByRole('button', { name: /Confirm sample cart footer spacing/ }))
  await screen.findByRole('dialog', { name: 'Confirm sample cart footer spacing' })
  history.back()
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Confirm sample cart footer spacing' })).toBeNull())
  expect(screen.getByText('Review queue')).toBeInTheDocument()
})

it('takes a skip back when opening a skipped card in Individual', async () => {
  const client = new SampleTinSnipsClient()
  const queue = await client.loadQueue()
  Object.assign(queue.cards[0]!, { group: 'skipped', skipId: 'skip-1' })
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  let reads = 0
  let fail!: (error: Error) => void
  client.loadQueue = async () => {
    if (++reads === 1) return queue
    if (reads === 2) return new Promise<never>((_, reject) => { fail = reject })
    await held
    return { ...queue, cards: queue.cards.slice(1) }
  }
  const restore = vi.spyOn(client, 'restoreSkip').mockResolvedValue()
  render(<TinSnipsApp client={client} />)
  fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
  const row = await screen.findByRole('button', { name: /DEMO-201/ })
  fireEvent.click(row)
  expect(restore).toHaveBeenCalledWith('DEMO-201', 'skip-1')
  await waitFor(() => expect(reads).toBe(2))
  fail(new Error('Sample fault'))
  release()
})

it('keeps the reading place when the owner comes back from a link', async () => {
  render(<TinSnipsApp client={new SampleTinSnipsClient()} />)
  fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
  fireEvent.click(await screen.findByRole('button', { name: /Confirm sample cart footer spacing/ }))
  const dialog = await screen.findByRole('dialog', { name: 'Confirm sample cart footer spacing' })
  const body = dialog.querySelector('.body')!
  fireEvent.click(within(dialog).getByText('more'))
  body.scrollTop = 300
  fireEvent.click(dialog.querySelector('a[target="_blank"]')!)
  expect(loadReturnState()?.cardId).toBe('DEMO-201')
  document.dispatchEvent(new Event('visibilitychange'))
  await waitFor(() => expect(loadReturnState()).toBeNull())
  await new Promise(resolve => setTimeout(resolve, 20))
  expect(dialog.isConnected).toBe(true)
  expect(body.scrollTop).toBe(300)
})

it('keeps a one-tap skipped card out of active flow when reloading', async () => {
  const title = 'Confirm sample cart footer spacing'
  const client = new SampleTinSnipsClient()
  const old = structuredClone(await client.loadQueue())
  client.skip = () => new Promise(() => {})
  const first = render(<TinSnipsApp client={client} />)
  fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
  fireEvent.click(await screen.findByRole('button', { name: new RegExp(title) }))
  await screen.findByRole('dialog', { name: title })
  fireEvent.click(await screen.findByRole('button', { name: 'Skip' }))
  expect(screen.queryByRole('dialog', { name: title })).toBeNull()
  window.dispatchEvent(new Event('pagehide'))
  first.unmount()

  // The first list after loading again is from before the skip.
  const again = new SampleTinSnipsClient()
  again.loadQueue = async () => old
  render(<TinSnipsApp client={again} />)
  fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
  await screen.findByRole('button', { name: new RegExp(title) })
  await new Promise(resolve => setTimeout(resolve, 50))
  expect(screen.queryByRole('dialog', { name: title })).toBeNull()
})

it('closes an open card when the new list says that it was skipped', async () => {
  const title = 'Confirm sample cart footer spacing'
  const client = new SampleTinSnipsClient()
  const old = structuredClone(await client.loadQueue())
  const skipped = structuredClone(old)
  Object.assign(skipped.cards.find(card => card.id === 'DEMO-201')!, { group: 'skipped', skipId: 'skip-1' })
  const { card } = await client.loadCard('DEMO-201')
  saveReturnState({ cardId: 'DEMO-201', chapterId: null, timeS: 0, playing: false, selectedIds: [], revision: card.revision! })
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  let reads = 0
  client.loadQueue = async () => {
    if (++reads === 1) return { ...old, refreshing: true }
    await held
    return skipped
  }
  render(<TinSnipsApp client={client} />)
  await screen.findByRole('dialog', { name: title })
  release()
  fireEvent(document, new Event('visibilitychange'))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  fireEvent.click(screen.getByRole('button', { name: /^Individual/ }))
  expect(await screen.findByRole('button', { name: new RegExp(title) })).toBeInTheDocument()
})

it('says only that a card is still being prepared while its data is not complete', async () => {
  const client = new SampleTinSnipsClient()
  const load = client.loadCard.bind(client)
  client.loadCard = async id => {
    const answer = await load(id)
    Object.assign(answer.card, { gathering: true, ownerNote: null, chapters: [], pictures: [], recordings: [], chapterNotes: [],
      media: { ...answer.card.media, kind: 'none', clipSrc: null, originalSrc: null, sourceNote: null, sourceState: 'missing' } })
    return answer
  }
  render(<TinSnipsApp client={client} />)
  fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
  fireEvent.click(await screen.findByRole('button', { name: /Confirm sample cart footer spacing/ }))
  expect((await screen.findAllByText('This card is still being prepared.')).length).toBeGreaterThan(0)
  expect(screen.queryByText('No recording or picture on this card.')).toBeNull()
  expect(screen.queryByText('Live actions are switched off.')).toBeNull()
})

it('opens a thrown-away page again at the reading place, with the same parts open', async () => {
  const title = 'Confirm sample cart footer spacing'
  const first = render(<TinSnipsApp client={new SampleTinSnipsClient()} />)
  fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
  fireEvent.click(await screen.findByRole('button', { name: new RegExp(title) }))
  const dialog = await screen.findByRole('dialog', { name: title })
  const parts = () => [...screen.getByRole('dialog', { name: title }).querySelectorAll('details')].map(item => item.open)
  fireEvent.click(within(dialog).getByText('more'))
  expect(parts().length).toBeGreaterThan(1)
  dialog.querySelectorAll('details').forEach((item, index) => { item.open = index < 2 })
  const before = parts()
  dialog.querySelector('.body')!.scrollTop = 300
  fireEvent.click(dialog.querySelector('a[target="_blank"]')!)
  // The phone throws the page away while the link is open.
  window.dispatchEvent(new Event('pagehide'))
  first.unmount()

  render(<TinSnipsApp client={new SampleTinSnipsClient()} />)
  const again = await screen.findByRole('dialog', { name: title })
  const body = again.querySelector('.body')!
  await waitFor(() => expect(body.scrollTop).toBe(300))
  expect(parts()).toEqual(before)
  // A picture that gets its height later must not move the place, until the owner scrolls.
  const picture = body.appendChild(document.createElement('img'))
  body.scrollTop = 120
  fireEvent.load(picture)
  expect(body.scrollTop).toBe(300)
  fireEvent.pointerDown(body)
  body.scrollTop = 120
  fireEvent.load(picture)
  expect(body.scrollTop).toBe(120)
})

it('keeps "more" open when a part inside it is closed, also after loading again', async () => {
  const title = 'Confirm sample cart footer spacing'
  const parts = () => {
    const more = screen.getByText('more', { selector: 'summary' }).closest('details')!
    return { more, nested: more.querySelector('details')! }
  }
  const first = render(<TinSnipsApp client={new SampleTinSnipsClient()} />)
  fireEvent.click(await screen.findByRole('button', { name: /^Individual/ }))
  fireEvent.click(await screen.findByRole('button', { name: new RegExp(title) }))
  const dialog = await screen.findByRole('dialog', { name: title })
  fireEvent.click(within(dialog).getByText('more'))
  parts().nested.open = true
  fireEvent(parts().nested, new Event('toggle'))
  parts().nested.open = false
  fireEvent(parts().nested, new Event('toggle'))
  expect(parts().more.open).toBe(true)
  fireEvent.click(dialog.querySelector('a[target="_blank"]')!)
  window.dispatchEvent(new Event('pagehide'))
  first.unmount()

  render(<TinSnipsApp client={new SampleTinSnipsClient()} />)
  await screen.findByRole('dialog', { name: title })
  await waitFor(() => expect(parts().more.open).toBe(true))
  expect(parts().nested.open).toBe(false)
  fireEvent(parts().nested, new Event('toggle'))
  expect(parts().more.open).toBe(true)
})

it('opens at the reading place when the fresh card is shown before the page has taken over the saved state', async () => {
  const title = 'Confirm sample cart footer spacing'
  const client = new SampleTinSnipsClient()
  const load = client.loadCard.bind(client)
  const answer = await load('DEMO-201')
  saveReturnState({ cardId: 'DEMO-201', chapterId: null, timeS: 0, playing: false, selectedIds: [],
    revision: answer.card.revision!, scrollTop: 300, parts: [true, true] })
  let reads = 0
  // The first read is the one ahead of time. The second answer is shown at once, ahead of all other changes.
  client.loadCard = id => {
    if (id !== 'DEMO-201' || ++reads !== 2) return load(id)
    const shown = {
      then: (show: (value: typeof answer) => void) => { flushSync(() => show(answer)); return Promise.resolve() },
      finally: () => shown,
    }
    return shown as unknown as ReturnType<typeof load>
  }
  render(<TinSnipsApp client={client} />)
  const dialog = await screen.findByRole('dialog', { name: title })
  await waitFor(() => expect(dialog.querySelector('.body')!.scrollTop).toBe(300))
  expect(reads).toBe(2)
  expect([...dialog.querySelectorAll('details')].slice(0, 3).map(item => item.open)).toEqual([true, true, false])
})
