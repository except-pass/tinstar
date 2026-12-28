import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { executiveReportFixture as fixture } from '../../../shared/executiveReportFixture'
import { presets, type ViewScope } from '../../../shared/executiveViews'
import { handleExecutiveViews } from '../views'
import { projectView } from '../projectView'

const [orchard, pottery] = fixture.initiatives
const selection: ViewScope = { name: 'Quarterly', depth: 'task', trend: true,
  groups: [{ id: pottery!.id, epics: 'all' }, { id: orchard!.id, epics: [orchard!.epics[0]!.id] }] }
let source = structuredClone(fixture)
let root: string
let url: string
const server = createServer((req, res) => {
  void handleExecutiveViews({
    authorizePulls: async () => req.headers['tailscale-user-login'] !== 'revoked',
    jiraWork: { executiveReport: async () => source },
  }, req, res, root)
})
beforeEach(async () => {
  source = structuredClone(fixture)
  root = mkdtempSync(join(tmpdir(), 'view-test-'))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address && typeof address === 'object') url = 'http://127.0.0.1:' + address.port + '/api/executive-views'
})
afterEach(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()))
  rmSync(root, { recursive: true, force: true })
})
async function send(body: object, login = 'owner') {
  const response = await fetch(url, { method: 'POST', headers: { 'X-Tinstar-UI': '1', 'Tailscale-User-Login': login },
    body: JSON.stringify(body) })
  expect(response.headers.get('cache-control')).toBe('no-store')
  return { status: response.status, ...await response.json() }
}
const save = (scope: ViewScope, previous?: object) => send({ action: 'save', scope, previous })
const open = (id: string, login?: string) => send({ action: 'open', id, present: true, refresh: false }, login)

it('persists definitions, isolates owners and workspaces, and fences competing updates and deletion', async () => {
  const { data: view } = await save(selection)
  expect(view.revision).toBe(1)
  expect((await open(view.id)).data.view).toEqual(view)
  expect((await open(view.id, 'other')).status).toBe(404)
  expect((await open(view.id, 'revoked')).status).toBe(403)
  expect((await send({ action: 'editor', owner: 'owner' }, 'other')).data.views).toEqual([])
  source.projectId = 'different'
  expect((await open(view.id)).status).toBe(404)
  source.projectId = fixture.projectId
  const results = await Promise.all(['Spring', 'Summer'].map(name => save({ ...selection, name }, view)))
  expect(results.map(result => result.status).sort()).toEqual([200, 409])
  const updated = results.find(result => result.status === 200)!.data
  expect(updated).toMatchObject({ revision: 2, id: view.id })
  const copy = (await save({ ...selection, name: 'Autumn' })).data
  expect(copy.id).not.toBe(view.id)
  expect((await send({ action: 'delete', ...view })).status).toBe(409)
  expect((await send({ action: 'delete', ...updated })).status).toBe(200)
  expect((await open(view.id)).status).toBe(404)
  expect((await send({ action: 'editor' })).data.views).toEqual([copy])
})

it('rejects duplicates, blank names, built-in changes and empty or repeated selections', async () => {
  await save(selection)
  for (const name of ['  ', ' quarterly ', 'Executive', 'Product', 'All initiatives']) {
    expect((await save({ ...selection, name })).ok).toBe(false)
  }
  for (const groups of [[], [selection.groups[0]!, selection.groups[0]!], [{ id: orchard!.id, epics: [] }]]) {
    expect((await save({ ...selection, groups })).status).toBe(400)
  }
  expect((await send({ action: 'delete', id: 'Executive', revision: 1 })).status).toBe(400)
})

it('rebuilds evidence and totals only from current allowed members and never widens a subset', async () => {
  const group = source.initiatives[0]!
  const first = group.epics[0]!
  const hidden = group.epics[1]!
  hidden.tasks[0]!.title = 'Excluded specimen'
  group.sentence = hidden.tasks[0]!.title
  source.warnings = [group.sentence]
  const partial = (await save(selection)).data
  const whole = (await save({ ...presets(source)[0]!, name: 'Full' })).data
  const projected = (await open(partial.id)).data.report
  expect(projected.initiatives.map((item: { id: string }) => item.id)).toEqual([pottery!.id, group.id])
  expect(projected.initiatives[1].metrics).toEqual(first.metrics)
  expect(JSON.stringify(projected)).not.toContain('Excluded specimen')
  expect(projected.ungrouped).toBeUndefined()
  group.epics = [first]
  await save({ ...selection, name: 'Renamed' }, partial)
  const newTask = { ...first.tasks[0]!, id: 'new-task' }
  first.tasks.push(newTask)
  group.epics.push({ ...hidden, id: 'new-epic', tasks: [{ ...newTask, id: 'sibling', parentId: 'new-epic' }] })
  const reopened = (await open(partial.id)).data.report
  expect(reopened.initiatives[1].metrics.total).toBe(projected.initiatives[1].metrics.total + 1)
  expect((await open(whole.id)).data.report.initiatives[0].metrics.total).toBe(first.tasks.length + 1)
  group.epics.shift()
  expect((await open(partial.id)).data.unavailable).toBe(1)
  source.initiatives = [group]
  expect((await open(partial.id)).status).toBe(404)
})

it('keeps the owner strip separate and removes deeper rows for each display depth', () => {
  for (const depth of ['initiative', 'epic', 'task'] as const) {
    const scope = { ...selection, depth, trend: false }
    expect(projectView(source, scope, false).report.ungrouped).toEqual(source.ungrouped)
    const { report } = projectView(source, scope, true)
    expect(report.ungrouped).toBeUndefined()
    const group = report.initiatives[1]!
    expect(group.metrics.total).toBe(orchard!.epics[0]!.metrics.total)
    expect(group.epics.length).toBe(depth === 'initiative' ? 0 : 1)
    expect(group.epics.flatMap(item => item.tasks).length).toBe(depth === 'task' ? group.metrics.total : 0)
  }
})

it('exposes only catalog fields while editing and no task identifiers below task depth', async () => {
  const first = source.initiatives[0]!.epics[0]!
  const task = first.tasks[0]!
  const editor = (await send({ action: 'editor' })).data
  expect(editor.catalog[0].epics[0].title).toBe(first.title)
  expect(JSON.stringify(editor)).not.toContain(task.title)
  expect(JSON.stringify(editor)).not.toContain('ungrouped')
  for (const depth of ['initiative', 'epic']) {
    const result = await send({ action: 'project', scope: { ...selection, depth }, present: true, refresh: false })
    expect(result.status).toBe(200)
    const serialized = JSON.stringify(result.data)
    expect(serialized).not.toContain(task.id)
    expect(serialized).not.toContain(task.title)
    expect(serialized.includes(first.title)).toBe(depth === 'epic')
    const group = result.data.report.initiatives[1]
    expect(group.epicCount).toBe(1)
    expect(group.metrics.days.map((day: { count: number }) => day.count)).toEqual(first.metrics.days.map(day => day.taskIds.length))
  }
})
