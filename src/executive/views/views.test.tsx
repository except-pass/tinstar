import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { executiveReportFixture as source } from '../../shared/executiveReportFixture'
import { presets } from '../../shared/executiveViews'
import { InitiativeCard } from '../InitiativeCard'
import { ExecutiveRoute } from '../ExecutiveRoute'
import { Editor } from './Editor'
import { Summary } from './Summary'

afterEach(() => {
  vi.unstubAllGlobals()
  history.replaceState(null, '', '/')
})

it('keeps changes in a draft, rejects empty names and empty sets, and can apply ordered partial groups', async () => {
  const apply = vi.fn(), cancel = vi.fn(), save = vi.fn()
  const scope = presets(source)[0]!
  render(<Editor report={source} current={{ scope }} views={[]} apply={apply} cancel={cancel} save={save} remove={vi.fn()}/>)
  const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }))
  click('Clear all')
  expect(screen.getByRole('button', { name: 'Apply' })).toBeDisabled()
  click(/3 epics/)
  fireEvent.click(screen.getByLabelText(/Orchard collection 1/))
  expect(screen.getByLabelText('Orchard')).toBePartiallyChecked()
  fireEvent.click(screen.getByLabelText('Pottery'))
  click('Move Pottery up')
  fireEvent.change(screen.getByLabelText('Show through'), { target: { value: 'epic' } })
  fireEvent.click(screen.getByLabelText('Weekly chart'))
  click('Save view')
  expect(save).not.toHaveBeenCalled()
  expect(screen.getByRole('alert')).toHaveTextContent('Enter a view name')
  click('Apply')
  await waitFor(() => expect(apply).toHaveBeenCalledWith({ dirty: true, scope: {
    name: 'Executive', groups: [{ id: 'pottery', epics: 'all' }, { id: 'orchard', epics: ['9000'] }],
    depth: 'epic', trend: false,
  } }))
  expect(scope).toEqual(presets(source)[0])
  click('Close')
  expect(cancel).toHaveBeenCalled()
})

it('restores only the bookmarked scope, freezes presentation and print, then purges on denial', async () => {
  history.replaceState(null, '', '/?view=executive&audience=private')
  const group = source.initiatives[0]!
  const report = { ...source, initiatives: [group] }
  const view = { ...presets(source)[0]!, name: 'Workshop', id: 'private', revision: 1, trend: false }
  const response = (name: string) => Response.json({ ok: true, data: { view, unavailable: 0,
    report: { ...report, initiatives: [{ ...group, name }] } } })
  const fetcher = vi.fn().mockResolvedValueOnce(response('Orchard')).mockResolvedValueOnce(response('Meadow'))
    .mockResolvedValueOnce(new Response(null, { status: 403 }))
  vi.stubGlobal('fetch', fetcher)
  render(<ExecutiveRoute/>)
  fireEvent.click(await screen.findByRole('button', { name: 'Present' }))
  expect(fetcher).toHaveBeenCalledTimes(1)
  expect(JSON.parse(fetcher.mock.calls[0]![1].body)).toEqual({ action: 'open', id: 'private', present: false, refresh: false })
  expect(screen.queryByText('Ungrouped')).toBeNull()
  expect(screen.queryByText('Choose initiatives')).toBeNull()
  expect(screen.queryByText('Done in 7 days')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: /Orchard 3 epics/ }))
  fireEvent(window, new Event('beforeprint'))
  const paper = document.querySelector<HTMLElement>('.ev-paper')!
  expect(within(paper).getByText('Orchard')).toBeInTheDocument()
  expect(paper.textContent).not.toContain('Orchard collection')
  expect(paper.querySelector('a')).toBeNull()
  fireEvent(window, new Event('afterprint'))
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
  expect(await screen.findByText('Meadow')).toBeVisible()
  expect(screen.queryByText('Orchard')).toBeNull()
  fireEvent.keyDown(window, { key: 'Escape' })
  expect(await screen.findByText(/Access to this report/)).toBeVisible()
  expect(screen.queryByText('Meadow')).toBeNull()
})

it('retains the timestamp and marks the printed presentation stale after a network failure', async () => {
  const report = { ...source, initiatives: [source.initiatives[0]!] }
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ ok: true, data: { report } }))
    .mockRejectedValueOnce(new Error('Offline')))
  render(<ExecutiveRoute/>)
  fireEvent.click(await screen.findByRole('button', { name: 'Present' }))
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('Stale snapshot · Mar 14, 2031, 2:00 PM Eastern')
  fireEvent(window, new Event('beforeprint'))
  const paper = document.querySelector<HTMLElement>('.ev-paper')!
  expect(paper).toHaveTextContent('Stale snapshot · Mar 14, 2031, 2:00 PM Eastern')
  expect(paper).toHaveTextContent('Orchard')
  fireEvent(window, new Event('afterprint'))
})

it('keeps a missing bookmark closed and offers explicit recovery without loading a preset', async () => {
  history.replaceState(null, '', '/?view=executive&audience=removed')
  const request = vi.fn().mockResolvedValue(Response.json({ ok: false, error: {
    code: 'NOT_FOUND', message: 'Private view unavailable.',
  } }, { status: 404 }))
  vi.stubGlobal('fetch', request)
  render(<ExecutiveRoute/>)
  expect(await screen.findByText('Private view unavailable.')).toBeVisible()
  expect(screen.getByText('Open the Executive view')).toHaveAttribute('href', '?view=executive')
  expect(request).toHaveBeenCalledTimes(1)
  expect(screen.queryByText('Present')).toBeNull()
})

it('keeps the applied preview while reopening and renaming the updated selection', async () => {
  const view = { ...presets(source)[0]!, name: 'Workshop', id: 'private', revision: 1,
    groups: [{ id: 'orchard', epics: 'all' }] }
  const updated = { ...view, revision: 2, groups: [{ id: 'pottery', epics: 'all' }] }
  const reply = (data: unknown) => Response.json({ ok: true, data })
  const fetcher = vi.fn().mockResolvedValueOnce(reply({ view, report: { ...source, initiatives: [source.initiatives[0]] } }))
    .mockResolvedValueOnce(reply({ views: [view], catalog: source.initiatives }))
    .mockResolvedValueOnce(reply(updated))
    .mockResolvedValueOnce(reply({ views: [updated], catalog: source.initiatives }))
    .mockResolvedValueOnce(reply({ ...updated, revision: 3, name: 'Studio' }))
  vi.stubGlobal('fetch', fetcher)
  render(<ExecutiveRoute/>)
  const button = (name: string) => screen.getByRole('button', { name })
  fireEvent.click(await screen.findByRole('button', { name: 'Choose initiatives' }))
  fireEvent.click(await screen.findByLabelText('Orchard'))
  fireEvent.click(screen.getByLabelText('Pottery'))
  fireEvent.click(button('Update view'))
  await waitFor(() => expect(button('Close')).toBeEnabled())
  fireEvent.click(button('Close'))
  expect(screen.getByRole('button', { name: /Orchard 3 epics/ })).toBeVisible()
  fireEvent.click(button('Choose initiatives'))
  expect(await screen.findByLabelText('Pottery')).toBeChecked()
  expect(screen.getByLabelText('Orchard')).not.toBeChecked()
  fireEvent.change(screen.getByLabelText('View name'), { target: { value: 'Studio' } })
  fireEvent.click(button('Rename'))
  await waitFor(() => expect(button('Studio')).toBeEnabled())
  expect(JSON.parse(fetcher.mock.calls[4]![1].body)).toMatchObject({
    action: 'save', previous: updated, scope: { name: 'Studio', groups: updated.groups },
  })
})

it('prints the report identity, department and snapshot without navigation or controls', () => {
  const scope = presets(source)[0]!
  const { rerender } = render(<Summary report={source} scope={scope} />)
  fireEvent(window, new Event('beforeprint'))
  const header = document.querySelector('.ev-paper header')!
  expect(header).toHaveTextContent(source.brand!.name)
  expect(header.querySelector('img')).toHaveAttribute('src', source.brand!.logoUrl)
  expect(header).toHaveTextContent('Engineering')
  expect(header.querySelector('time')).toHaveAttribute('datetime', source.observedAt)
  expect(header.querySelector('button, a')).toBeNull()
  rerender(<Summary report={{ ...source, brand: undefined }} scope={scope} />)
  expect(header).toHaveTextContent('Tin Star')
  expect(header.querySelector('img')).toBeNull()
})

it('shows sources, accepts a scoped owner edit and keeps late text out of Present and print', async () => {
  const group = source.initiatives[0]!
  const scope = presets(source)[0]!
  const result = (data: unknown) => Response.json({ ok: true, data })
  const page = (pending: boolean) => result({ scope, unavailable: 0, report: { ...source, initiatives: [
    { ...group, update: { revision: 'current', kind: 'computed', pending } },
  ] } })
  let finish!: (response: Response) => void
  const late = new Promise<Response>(resolve => { finish = resolve })
  const edit = 'Review of the samples continues.'
  const fetcher = vi.fn().mockResolvedValueOnce(page(false)).mockResolvedValueOnce(page(true))
    .mockReturnValueOnce(late).mockResolvedValueOnce(result({ sentence: edit, supportingIds: group.supportingIds,
      update: { revision: 'current', kind: 'owner' } }))
  vi.stubGlobal('fetch', fetcher)
  render(<ExecutiveRoute/>)
  fireEvent.click(await screen.findByText('Refresh report'))
  await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3))
  fireEvent.click(screen.getByRole('button', { name: 'Sources and edit for Orchard' }))
  const dialog = screen.getByRole('dialog')
  expect(within(dialog).getAllByRole('link')).toHaveLength(group.supportingIds.length)
  fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: edit } })
  fireEvent.click(within(dialog).getByText('Save update'))
  expect(await screen.findByText(edit, { selector: '.ex-hero p' })).toBeVisible()
  expect(JSON.parse(fetcher.mock.calls[3]![1].body)).toEqual({
    action: 'sentence', groupId: group.id, scope, revision: 'current', text: edit,
  })
  fireEvent.click(screen.getByRole('button', { name: 'Present' }))
  finish(result({ sentence: 'Too late.', supportingIds: [] }))
  await late
  fireEvent(window, new Event('beforeprint'))
  const paper = document.querySelector<HTMLElement>('.ev-paper')!
  expect(within(paper).getByText(edit)).toBeInTheDocument()
  expect(document.querySelector('.ex-sources')).toBeNull()
  expect(screen.queryByText('Too late.')).toBeNull()
  fireEvent(window, new Event('afterprint'))
})

it('keeps stale sources readable without offering edits', async () => {
  const group = source.initiatives[0]!
  const report = { ...source, stale: true, initiatives: [{ ...group, update: { revision: 'old', kind: 'computed' } }] }
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ ok: true, data: { report } })))
  render(<ExecutiveRoute/>)
  fireEvent.click(await screen.findByRole('button', { name: 'Sources for Orchard' }))
  const dialog = within(screen.getByRole('dialog'))
  expect(dialog.getAllByRole('link')).toHaveLength(group.supportingIds.length)
  expect(dialog.queryByRole('textbox')).toBeNull()
})

it.each([200, 404, 503, 403])('handles a pending sentence response with status %i', async status => {
  const group = source.initiatives[0]!
  const update = { revision: 'current', kind: 'computed', pending: true }
  const report = { ...source, initiatives: [{ ...group, update }] }
  const reply = (data: unknown) => Response.json({ ok: true, data })
  let draft!: (value: Response) => void
  let save!: (value: Response) => void
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(reply({ report }))
    .mockReturnValueOnce(new Promise<Response>(resolve => { draft = resolve }))
    .mockReturnValueOnce(new Promise<Response>(resolve => { save = resolve })))
  render(<ExecutiveRoute/>)
  const present = await screen.findByRole('button', { name: 'Present' })
  if (status === 200) {
    fireEvent.click(screen.getByRole('button', { name: 'Sources and edit for Orchard' }))
    const sentence = 'Samples are ready.'
    fireEvent.change(screen.getByRole('textbox'), { target: { value: sentence } })
    fireEvent.click(screen.getByText('Save update'))
    draft(reply({ sentence: 'Draft arrived.', update: { revision: 'current', kind: 'draft' } }))
    expect(await screen.findByText('Draft arrived.', { selector: '.ex-hero p' })).toBeInTheDocument()
    save(reply({ sentence, update: { revision: 'current', kind: 'owner' } }))
    expect(await screen.findByText(sentence, { selector: '.ex-hero p' })).toBeVisible()
    return
  }
  fireEvent.click(present)
  await act(async () => draft(Response.json({ ok: false, error: { message: 'Unavailable' } }, { status })))
  if (status === 403) expect(screen.getByText(/Access to this report/)).toBeVisible()
  else {
    expect(screen.getByText('Exit presentation')).toBeVisible()
    expect(screen.getByText(group.sentence, { selector: '.ex-hero p' })).toBeVisible()
  }
})

it('updates an open sentence and its sources together while retaining owner typing', () => {
  const group = source.initiatives[0]!
  const task = group.epics[0]!.tasks[1]!
  const card = (sentence: string, supportingIds: string[]) => <InitiativeCard showSources onSentence={vi.fn()}
    scope={presets(source)[0]!} group={{ ...group, sentence, supportingIds, update: { revision: 'same', kind: 'draft' } }}/>
  const { rerender } = render(card(group.sentence, group.supportingIds))
  fireEvent.click(screen.getByRole('button', { name: 'Sources and edit for Orchard' }))
  const panel = within(screen.getByRole('dialog'))
  const input = panel.getByRole('textbox')
  const draft = 'One task is in the Review stage.'
  rerender(card(draft, [task.id]))
  expect(input).toHaveValue(draft)
  expect(panel.getByRole('link')).toHaveTextContent(task.key)
  expect(panel.getByText('Save update')).toBeDisabled()
  fireEvent.change(input, { target: { value: 'Samples are ready.' } })
  rerender(card(group.sentence, group.supportingIds))
  expect(input).toHaveValue('Samples are ready.')
  expect(panel.getByText(group.sentence)).toBeVisible()
  expect(panel.getAllByRole('link')).toHaveLength(group.supportingIds.length)
  expect(panel.getByText('Save update')).toBeEnabled()
})
