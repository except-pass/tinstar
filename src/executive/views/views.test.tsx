import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { executiveReportFixture as source } from '../../shared/executiveReportFixture'
import { presets } from '../../shared/executiveViews'
import { ExecutiveRoute } from '../ExecutiveRoute'
import { Editor } from './Editor'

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
  click('Cancel')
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
