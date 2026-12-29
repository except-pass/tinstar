import { fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { executiveReportFixture as fixture } from '../../shared/executiveReportFixture'
import { ExecutivePage } from '../ExecutivePage'
import { ExecutiveRoute } from '../ExecutiveRoute'

const group = fixture.initiatives[0]!
const epic = group.epics[0]!
const report = { ...fixture, initiatives: [group] }
const scope = { depth: 'task', trend: true } as const
const button = (name: string | RegExp) => screen.getByRole('button', { name })
const click = (name: string | RegExp) => fireEvent.click(button(name))
const search = (value: string) => fireEvent.change(screen.getByRole('searchbox'), { target: { value } })

afterEach(() => vi.unstubAllGlobals())

it('keeps both full rollups while searching and navigating a filtered epic', () => {
  render(<ExecutivePage report={report} scope={scope} />)
  click(/Orchard 3 epics/)
  expect(screen.getByText('No tasks')).toBeVisible()
  click(/Orchard collection 1/)
  click('In Progress 3')
  const task = epic.tasks.find(t => t.dependency)!
  for (const query of [task.key, task.title.toUpperCase(), task.owner!]) {
    search(query)
    expect(screen.getByText(task.key)).toBeVisible()
  }
  search('nonexistent')
  expect(screen.getByText('No tasks match this filter.')).toBeVisible()
  search('')
  click(new RegExp(task.key))
  const dialog = within(screen.getByRole('dialog'))
  expect(dialog.getByText(task.dependency!)).toBeVisible()
  expect(dialog.getByRole('link')).toHaveAttribute('href', task.url)
  for (const { metrics } of [group, epic]) {
    expect(dialog.getByText(`${metrics.covered} of ${metrics.total} Done + Review`)).toBeVisible()
  }
  click('Next task')
  expect(dialog.getByText('3 of 3')).toBeVisible()
  click('Previous')
  expect(dialog.getByText(task.title)).toBeVisible()
  fireEvent.click(dialog.getByRole('button', { name: 'Close' }))
  expect(button('In Progress 3')).toHaveAttribute('aria-pressed', 'true')
})

it('opens the exact IDs for both calendar weeks and keeps an empty week empty', () => {
  const { rerender } = render(<ExecutivePage report={report} scope={scope} />)
  for (const [index, button] of screen.getAllByRole('button', { name: /tasks? completed/ }).entries()) {
    fireEvent.click(button)
    const ids = group.metrics.days.slice(index * 7, index * 7 + 7).flatMap(day => day.taskIds)
    expect(screen.getAllByText(/^DEMO-/).map(node => node.textContent).sort()).toEqual(ids.map(id => 'DEMO-' + id).sort())
  }
  rerender(<ExecutivePage report={{ ...report, initiatives: [fixture.initiatives[1]!] }} scope={scope} />)
  click('0 Done')
  expect(screen.getByText('No tasks match this filter.')).toBeVisible()
  fireEvent.click(screen.getAllByRole('button', { name: /0 tasks completed/ })[0]!)
  expect(screen.getByText('No tasks were completed this week.')).toBeVisible()
})

it('keeps owner inventory independent of the selection and removes it for presentations and readers', () => {
  const write = vi.fn()
  const empty = { ...report, initiatives: [] }
  const { rerender } = render(<ExecutivePage report={empty} scope={scope} onRegistryChange={write} />)
  click(/Ungrouped 3 open/)
  search('decision')
  expect(screen.getByText('DEMO-99002')).toBeVisible()
  expect(screen.queryByText('DEMO-99001')).toBeNull()
  click(/Unmapped epics/)
  search('Studio')
  expect(screen.getByText('Studio (0)')).toBeVisible()
  fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Escape' })
  expect(screen.queryByRole('dialog')).toBeNull()
  rerender(<ExecutivePage report={report} scope={scope} presenting />)
  expect(screen.queryByText('Ungrouped')).toBeNull()
  rerender(<ExecutivePage report={{ ...report, ungrouped: undefined }} scope={scope} />)
  expect(screen.queryByText('Ungrouped')).toBeNull()
})

it('honors depth and trend settings and names stale and incomplete data', () => {
  const snapshot = { ...report, stale: true, warnings: ['Incomplete inventory'] }
  render(<ExecutivePage report={snapshot} scope={{ depth: 'epic', trend: false }} />)
  expect(screen.getByText(/Stale snapshot/)).toBeVisible()
  expect(screen.getByText('Incomplete inventory')).toBeVisible()
  expect(screen.queryByText('Done in 7 days')).toBeNull()
  click(/Orchard 3 epics/)
  expect(button(/Orchard collection 1/)).toBeDisabled()
  expect(screen.queryByRole('searchbox')).toBeNull()
})

it('writes the entire epic by stable ID, reloads scoped totals and clears revoked access', async () => {
  const updated = { ...fixture, ungrouped: { ...fixture.ungrouped!, openCount: 2, epics: [] } }
  const request = vi.fn().mockResolvedValueOnce(Response.json({ ok: true, data: { report: fixture } }))
    .mockResolvedValueOnce(Response.json({ ok: true, data: fixture.initiatives }))
    .mockResolvedValueOnce(Response.json({ ok: true, data: { report: fixture } }))
    .mockResolvedValueOnce(Response.json({ ok: true, data: { report: updated } }))
    .mockResolvedValueOnce(new Response(null, { status: 403 }))
  vi.stubGlobal('fetch', request)
  render(<ExecutiveRoute />)
  fireEvent.click(await screen.findByRole('button', { name: /Ungrouped 3 open/ }))
  click(/Unmapped epics/)
  search('Gallery')
  fireEvent.change(await screen.findByRole('combobox'), { target: { value: group.id } })
  click('Assign epic')
  expect(await screen.findByRole('button', { name: /Ungrouped 2 open/ })).toBeVisible()
  expect(request).toHaveBeenCalledWith('/api/executive-report/registry', expect.objectContaining({
    method: 'PATCH', body: JSON.stringify({ revision: fixture.registryRevision, changes: [{ op: 'map', epicId: '99003', initiativeId: group.id }] }),
  }))
  expect(screen.queryByRole('dialog')).toBeNull()
  click('Refresh report')
  expect(await screen.findByText(/Access to this report/)).toBeVisible()
  expect(screen.queryByText('Orchard')).toBeNull()
})

it('submits a rename by stable ID and never offers a label override', async () => {
  const write = vi.fn()
  render(<ExecutivePage report={report} scope={scope} catalog={fixture.initiatives} onRegistryChange={write} />)
  click(/Ungrouped 3 open/)
  click('Manage initiatives')
  const select = screen.getByLabelText('Manage initiative')
  fireEvent.change(select, { target: { value: group.id } })
  fireEvent.click(screen.getByText(new RegExp(epic.key)))
  expect(screen.getAllByText(/Assigned by Jira label/)[0]).toBeVisible()
  expect(screen.queryByText('Unmap epic')).toBeNull()
  fireEvent.change(screen.getByLabelText('Initiative name'), { target: { value: 'Cider' } })
  click('Rename')
  expect(await screen.findByText('Reporting map updated.')).toBeVisible()
  expect(write).toHaveBeenCalledWith({ op: 'rename', initiativeId: group.id, name: 'Cider' })
})

it('bypasses a cached first-load failure on one Retry and on manual Refresh', async () => {
  const reads: boolean[] = []
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const { refresh } = JSON.parse(String(init.body))
    reads.push(refresh)
    if (!refresh) return Response.json({ ok: false, error: { message: 'Board unavailable' } }, { status: 503 })
    return Response.json({ ok: true, data: { report } })
  })
  render(<ExecutiveRoute />)
  expect(await screen.findByText('Board unavailable')).toBeVisible()
  click('Retry')
  expect(await screen.findByRole('button', { name: /Orchard 3 epics/ })).toBeVisible()
  click('Refresh report')
  await screen.findByRole('button', { name: 'Refresh report' })
  expect(reads).toEqual([false, true, true])
})

it('keeps a complete dated snapshot on transient errors, then retries', async () => {
  const response = () => Response.json({ ok: true, data: { report } })
  const request = vi.fn().mockResolvedValueOnce(response()).mockRejectedValueOnce(new Error()).mockResolvedValueOnce(response())
  vi.stubGlobal('fetch', request)
  render(<ExecutiveRoute />)
  fireEvent.click(await screen.findByRole('button', { name: 'Refresh report' }))
  expect(await screen.findByText(/Stale snapshot/)).toHaveTextContent('Mar 14, 2031, 2:00 PM Eastern')
  expect(button(/Orchard 3 epics/)).toBeVisible()
  click('Refresh report')
  await screen.findByRole('button', { name: 'Refresh report' })
  expect(screen.queryByText(/Stale snapshot/)).toBeNull()
})

it('keeps the selected destination and inventory on a revision conflict', async () => {
  const request = vi.fn().mockResolvedValueOnce(Response.json({ ok: true, data: { report: fixture } }))
    .mockResolvedValueOnce(Response.json({ ok: true, data: fixture.initiatives }))
    .mockResolvedValueOnce(Response.json({
      ok: false, error: { code: 'conflict', message: 'Revision changed', details: { revision: 'new' } },
    }, { status: 409 }))
  vi.stubGlobal('fetch', request)
  render(<ExecutiveRoute />)
  fireEvent.click(await screen.findByRole('button', { name: /Ungrouped 3 open/ }))
  click(/Unmapped epics/)
  search('Gallery')
  fireEvent.change(await screen.findByRole('combobox'), { target: { value: group.id } })
  click('Assign epic')
  expect(await screen.findByText(/reporting map changed/)).toBeVisible()
  expect(screen.getByRole('combobox')).toHaveValue(group.id)
  expect(button(/Ungrouped 3 open/)).toBeInTheDocument()
  expect(request).toHaveBeenCalledTimes(3)
})

it('reports mapping exceptions and keeps conflicted or closed epics read-only', () => {
  const inventory = fixture.ungrouped!
  const epics = inventory.epics.map((epic, i) => ({ ...epic, reason: i ? 'closed' as const : 'conflict' as const }))
  render(<ExecutivePage report={{ ...report, ungrouped: { ...inventory, epics } }} scope={scope} onRegistryChange={vi.fn()} />)
  click(/Ungrouped 3 open/)
  click(/Unmapped epics/)
  fireEvent.click(screen.getByText('Gallery (1)'))
  fireEvent.click(screen.getByText('Studio (0)'))
  expect(screen.getByText(/Conflicting assignments/)).toBeVisible()
  expect(screen.getByText(/Closed epic/)).toBeVisible()
  expect(screen.queryByRole('combobox')).toBeNull()
})

it.each(['PATCH', 'reload'])('blocks Present and retries the applied scope after losing the %s response to an unmap', async lost => {
  const pottery = fixture.initiatives[1]!
  const before = { ...report, initiatives: [group, pottery] }
  const reply = (data: unknown) => Response.json({ ok: true, data })
  let acknowledge!: (response: Response) => void
  let disconnect!: (error: Error) => void
  const patch = new Promise<Response>((resolve, reject) => { acknowledge = resolve; disconnect = reject })
  const request = vi.fn().mockResolvedValueOnce(reply({ report: before }))
    .mockResolvedValueOnce(reply({ catalog: before.initiatives, views: [] }))
    .mockResolvedValueOnce(reply({ report: before }))
    .mockResolvedValueOnce(reply(before.initiatives))
    .mockReturnValueOnce(patch)
  if (lost === 'reload') request.mockImplementationOnce(() => new Promise<Response>((_, reject) => { disconnect = reject }))
  request.mockResolvedValueOnce(reply({ report }))
  vi.stubGlobal('fetch', request)
  render(<ExecutiveRoute />)
  fireEvent.click(await screen.findByRole('button', { name: 'Choose initiatives' }))
  fireEvent.click(await screen.findByLabelText('Weekly chart'))
  click('Apply')
  await screen.findByText(/Unsaved/)
  click(/Pottery 1 epic/)
  expect(button(/Pottery collection 1/)).toBeVisible()
  click(/Ungrouped 3 open/)
  fireEvent.click(await screen.findByRole('button', { name: 'Manage initiatives' }))
  fireEvent.change(screen.getByLabelText('Manage initiative'), { target: { value: pottery.id } })
  fireEvent.click(screen.getByText(/DEMO-9010 · Pottery collection 1/))
  fireEvent.change(screen.getByLabelText('Initiative for whole epic'), { target: { value: '' } })
  click('Unmap epic')
  click('Close')
  expect(button('Present')).toBeDisabled()
  expect(screen.getByText('Updating report…')).toBeVisible()
  click('Present')
  expect(screen.queryByText('Exit presentation')).toBeNull()
  expect(JSON.parse(request.mock.calls[4]![1].body).changes).toEqual([{ op: 'unmap', epicId: '9010' }])
  if (lost === 'reload') {
    acknowledge(reply({ report }))
    await screen.findByText(/Reloading the selected view/)
    expect(button('Present')).toBeDisabled()
    expect(screen.queryByText(/Pottery/)).toBeNull()
  }
  disconnect(new Error('Offline'))
  await screen.findByText(/Report unavailable\. (Retry|Try refreshing)/)
  expect(button('Retry')).toBeEnabled()
  expect(screen.queryByText(/Pottery/)).toBeNull()
  expect(screen.queryByText('Present')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Print report' })).toBeNull()
  fireEvent(window, new Event('beforeprint'))
  expect(document.querySelector('.ev-paper')).toBeNull()
  fireEvent(window, new Event('afterprint'))
  click('Retry')
  fireEvent.click(await screen.findByRole('button', { name: 'Present' }))
  const applied = JSON.parse(request.mock.calls[2]![1].body)
  expect(applied).toMatchObject({ action: 'project', scope: { trend: false } })
  expect(request).toHaveBeenCalledTimes(lost === 'reload' ? 7 : 6)
  for (const call of request.mock.calls.slice(5)) expect(JSON.parse(call[1].body)).toEqual({ ...applied, refresh: true })
  expect(button(/Orchard 3 epics/)).toBeVisible()
  expect(screen.queryByText(/Pottery/)).toBeNull()
  fireEvent(window, new Event('beforeprint'))
  const paper = document.querySelector('.ev-paper')
  expect(paper).toHaveTextContent('Orchard')
  expect(paper).not.toHaveTextContent('Pottery')
  fireEvent(window, new Event('afterprint'))
})
