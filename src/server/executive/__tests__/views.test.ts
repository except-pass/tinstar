import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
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
    jiraWork: { reportAccessDenied: false, executiveReport: async () => source },
  }, req, res, root)
})
beforeEach(async () => {
  vi.stubEnv('TINSTAR_EXECUTIVE_DRAFT_COMMAND', '')
  source = structuredClone(fixture)
  root = mkdtempSync(join(tmpdir(), 'view-test-'))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address && typeof address === 'object') url = 'http://127.0.0.1:' + address.port + '/api/executive-views'
})
afterEach(async () => {
  vi.unstubAllEnvs()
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

const whole = { ...selection, groups: [{ id: orchard!.id, epics: 'all' as const }] }
const narrow = { ...selection, groups: [selection.groups[1]!] }
async function show(scope: ViewScope, refresh = false, present = false, login = 'owner') {
  const result = await send({ action: 'project', scope, refresh, present }, login)
  expect(result.status).toBe(200)
  return result.data.report.initiatives[0]
}
function sentence(scope: ViewScope, revision: string, text?: string) {
  return send({ action: 'sentence', scope, groupId: orchard!.id, revision, text })
}

function fake(change = '') {
  const path = join(root, 'writer')
  writeFileSync(path, `#!${process.execPath}
const fs = require('node:fs')
const input = JSON.parse(fs.readFileSync(0, 'utf8'))
fs.appendFileSync(__dirname + '/calls', JSON.stringify(input) + '\\n')
const answer = input.facts.find(f => f.sentence.includes('{review}'))
${change}
console.log(JSON.stringify(answer))
`, { mode: 0o700 })
  vi.stubEnv('TINSTAR_EXECUTIVE_DRAFT_COMMAND', path)
}
function calls() {
  return readFileSync(join(root, 'calls'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
}

it('drafts once per revision across opening, applying and refreshing, and isolates edits', async () => {
  const initial = await show(whole, true)
  expect(initial.sentence).toBe(orchard!.sentence)
  expect(initial.metrics).toEqual(orchard!.metrics)
  expect(readdirSync(root)).toEqual([])
  const view = (await save(whole)).data
  fake()
  const [first] = await Promise.all([show(whole), show(whole)])
  expect(first.sentence).toBe(initial.sentence)
  const draft = (await sentence(whole, first.update.revision)).data
  expect(draft.sentence).toBe('6 tasks are in the Review stage.')
  expect(draft.supportingIds).toHaveLength(6)
  expect((await show(whole)).sentence).toBe(draft.sentence)
  expect((await show(whole, true)).sentence).toBe(draft.sentence)
  expect(calls()).toHaveLength(1)
  const edit = 'The collection is under review.'
  expect((await sentence(whole, first.update.revision, edit)).data.sentence).toBe(edit)
  expect((await show(whole, false, true))).toMatchObject({ sentence: edit, supportingIds: [] })
  expect((await show(whole, false, true)).update).toBeUndefined()
  source.registryRevision = 'new-map'
  source.initiatives[1]!.name = 'New pottery'
  expect((await show(whole)).sentence).toBe(edit)
  vi.stubEnv('TINSTAR_EXECUTIVE_DRAFT_COMMAND', '')
  expect((await show(whole, false, false, 'different')).sentence).toBe(initial.sentence)
  vi.stubEnv('TINSTAR_EXECUTIVE_DRAFT_COMMAND', join(root, 'writer'))
  const partial = await show(narrow)
  expect(partial.update.kind).toBe('computed')
  expect((await sentence(narrow, partial.update.revision)).data.sentence).toBe('3 tasks are in the Review stage.')
  expect(calls()).toHaveLength(2)
  source.initiatives[0]!.epics[0]!.tasks[1]!.title = 'Revised specimen'
  expect((await sentence(whole, first.update.revision, edit)).status).toBe(409)
  const changed = (await send({ action: 'open', id: view.id, present: false, refresh: false })).data.report.initiatives[0]
  expect(changed.update.pending).toBe(true)
  await sentence(whole, changed.update.revision)
  expect((await open(view.id)).data.report.initiatives[0].sentence).toBe(draft.sentence)
  expect(calls()).toHaveLength(3)
})

it('cites only contributing epics and expires edits on same-bucket and same-week changes', async () => {
  const scope = { ...whole, depth: 'epic' as const }
  const first = await show(scope)
  const epic = source.initiatives[0]!.epics[0]!
  expect(first.supportingIds).toEqual([epic.id])
  const edit = 'Samples are pending review.'
  await sentence(scope, first.update.revision, edit)
  epic.tasks[1]!.status = 'Verify in Prod'
  const second = await show(scope)
  expect(second.update.kind).toBe('computed')
  await sentence(scope, second.update.revision, edit)
  epic.tasks[0]!.resolvedAt = '2031-03-09T04:00:00Z'
  expect((await show(scope)).update.kind).toBe('computed')
})

it.each([
  "answer.sentence = 'Coverage is 92%.'",
  "answer.sentence = 'Twenty tasks are done.'",
  "answer.sentence = 'Release was approved.'",
  "answer.sentence = 'Certification is complete.'",
  "answer.sentence = 'Ready next Friday.'",
  "answer.sentence = '{review} tasks are in review.'",
  "answer.sentence = answer.sentence.slice(0, -1) + ', and ' + input.facts[0].sentence.replace('The', 'the'); answer.ids.push(...input.facts[0].ids)",
  "answer.ids.push('hidden')",
  'answer.ids.pop()',
  "answer.sentence += ' More to come.'",
])('retains the computed sentence for unsupported output %s', async change => {
  fake(change)
  const group = await show(narrow, true)
  expect((await sentence(narrow, group.update.revision)).data.sentence).toBe(group.sentence)
  await show(narrow, true)
  await sentence(narrow, group.update.revision)
  expect(calls()).toHaveLength(1)
})

it('describes paused and queued tasks by report stage', async () => {
  fake()
  const group = await show(narrow)
  await sentence(narrow, group.update.revision)
  expect(calls()[0].facts.map((fact: { sentence: string }) => fact.sentence)).toEqual(expect.arrayContaining([
    '{inProgress} tasks are in the In Progress stage.',
    '{notStarted} tasks are in the Not Started stage.',
  ]))
})

it('restricts command inputs and saved answers to the selected depth and membership', async () => {
  const hidden = 'Indigo juniper specimen'
  source.initiatives[0]!.epics[1]!.tasks[0]!.title = hidden
  const task = source.initiatives[0]!.epics[0]!.tasks[0]!
  task.title = 'Personal leave'
  fake()
  for (const depth of ['task', 'epic', 'initiative'] as const) for (const trend of [true, false]) {
    const scope = { ...narrow, depth, trend }
    const group = await show(scope, true)
    const result = await sentence(scope, group.update.revision)
    const input = calls().at(-1)
    expect(Object.keys(input).sort()).toEqual(['facts', 'values'])
    const evidence = JSON.stringify(input)
    expect(evidence).not.toContain(task.title)
    expect(evidence).not.toContain(task.owner)
    expect(evidence.includes(task.id)).toBe(depth === 'task')
    expect(result.data.update.kind).toBe('draft')
    expect(JSON.stringify([group, result, await show(scope, false, true), evidence])).not.toContain(hidden)
  }
  const directory = join(root, 'executive-sentences')
  for (const file of readdirSync(directory)) expect(readFileSync(join(directory, file), 'utf8')).not.toContain(hidden)
})

it('drops a late draft after the evidence changes', async () => {
  fake('setTimeout(() => {}, 250)')
  const group = await show(narrow, true)
  const waiting = sentence(narrow, group.update.revision)
  await vi.waitFor(() => expect(calls()).toHaveLength(1))
  const task = source.initiatives[0]!.epics[0]!.tasks[1]!
  task.status = 'Verify in Prod'
  expect((await waiting).status).toBe(409)
  task.status = 'Ready for Review'
  expect((await show(narrow)).update.kind).toBe('computed')
})
