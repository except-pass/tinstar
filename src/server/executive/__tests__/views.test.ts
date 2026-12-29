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
const source = input.items.find(item => item.stage === 'Review' || item.counts?.review)
const answer = { sentence: 'Sample inspection continues with {review} tasks in review.', ids: [source.id] }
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
  expect(draft.sentence).toBe('Sample inspection continues with 6 tasks in review.')
  expect(draft.supportingIds).toEqual([orchard!.epics[0]!.tasks[1]!.id])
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
  expect((await sentence(narrow, partial.update.revision)).data.sentence).toBe('Sample inspection continues with 3 tasks in review.')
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
  'Samples are ready', 'Ready. More to come.', 'Ready\nfor inspection.', ' '.repeat(4) + '.',
  'word '.repeat(30) + 'more.', 'x'.repeat(300) + '.', '{unknown} samples.', '{constructor} samples.',
  'Review {review.', 'Review 9 samples.', 'Coverage rose %.', 'One sample.', 'Twelve samples.',
  'Twenty tasks are done.', 'Twenty samples remain.', 'Zero samples.', 'Thirteen samples.', 'Forty samples.',
  'A million samples.', 'A billion samples.', 'A couple remain.', 'A quarter remain.', 'A third remain.',
  'Every sample remains.', 'Ⅳ samples.', '½ remain.', 'Review {done}{review} samples.',
  'Review é{review} samples.', 'Review {review}β samples.', 'Ready in May.',
  'A dozen samples.', 'A hundred samples.', 'A thousand samples.', 'Half remain.', 'Most remain.',
  'All of them remain.', 'A majority remain.', 'Ready in March.', 'Ready Friday.', 'Ready today.',
  'Ready tomorrow.', 'Ready yesterday.', 'Ready next week.', 'Samples were released.',
  'Samples shipped.', 'Samples were approved.', 'Inspection is live.', 'Samples now live.',
  'Samples certified.', 'Samples went live.', 'Samples went\u00a0live.', 'Samples are live.',
  'Samples finished.', 'Samples completed.', 'Samples done.', 'Samples complete.',
].map(text => 'answer.sentence = ' + JSON.stringify(text)).concat([
  "answer.ids.push('hidden')", 'answer.ids = []', 'answer.ids.push(answer.ids[0])',
  "console.log('invalid json')",
]))('retains the computed sentence for unsupported output %s', async change => {
  fake(change)
  const group = await show(narrow, true)
  expect((await sentence(narrow, group.update.revision)).data.sentence).toBe(group.sentence)
  expect((await show(narrow, true)).update.pending).toBeUndefined()
  expect(calls()).toHaveLength(1)
})

it('sends every visible task in ID order even with many recent finishes', async () => {
  const tasks = source.initiatives[0]!.epics[0]!.tasks
  const finished = tasks[0]!
  for (let i = 0; i < 60; i++) tasks.push({ ...finished, id: 'extra-' + i })
  tasks[1]!.title = 'Release checklist'
  fake("answer.sentence = 'The release checklist is in review.'")
  const group = await show(narrow)
  expect((await sentence(narrow, group.update.revision)).data.sentence).toBe('The release checklist is in review.')
  const { items } = calls()[0]
  expect(items.map((item: { id: string }) => item.id)).toEqual(tasks.map(task => task.id).sort((a, b) => a.localeCompare(b)))
  expect(items[0]).toEqual({ id: finished.id, title: finished.title, stage: 'Done', finishedThisWeek: true })
})

it('allows lowercase may and approval and certification nouns', async () => {
  fake("answer.sentence = 'Approval and certification may follow review.'")
  const group = await show(narrow)
  expect((await sentence(narrow, group.update.revision)).data.sentence).toBe('Approval and certification may follow review.')
})

it('serializes commands across scopes', async () => {
  fake(`fs.writeFileSync(__dirname + '/busy', '', { flag: 'wx' })
setTimeout(() => fs.unlinkSync(__dirname + '/busy'), 150)`)
  const groups = await Promise.all([show(narrow), show(whole)])
  const results = await Promise.all([sentence(narrow, groups[0].update.revision), sentence(whole, groups[1].update.revision)])
  expect(results.map(result => result.data.update.kind)).toEqual(['draft', 'draft'])
  expect(calls()).toHaveLength(2)
})

it.each([true, false])('retries a crash only once after half an hour (recovery %s)', async recover => {
  const now = vi.spyOn(Date, 'now')
  try {
    fake('process.exit(1)')
    const group = await show(narrow)
    expect((await sentence(narrow, group.update.revision)).data.update.kind).toBe('computed')
    const start = Date.now()
    now.mockReturnValue(start + 29 * 60_000)
    expect((await show(narrow)).update.pending).toBeUndefined()
    if (recover) fake()
    now.mockReturnValue(start + 31 * 60_000)
    expect((await show(narrow)).update.pending).toBe(true)
    expect((await sentence(narrow, group.update.revision)).data.update.kind).toBe(recover ? 'draft' : 'computed')
    now.mockReturnValue(start + 62 * 60_000)
    expect((await show(narrow)).update.pending).toBeUndefined()
    expect(calls()).toHaveLength(2)
  } finally { now.mockRestore() }
})

it('keeps computed text on command timeout', async () => {
  fake('setTimeout(() => {}, 70_000)')
  const group = await show(narrow)
  expect((await sentence(narrow, group.update.revision)).data.sentence).toBe(group.sentence)
  expect((await show(narrow)).update.pending).toBeUndefined()
}, 75_000)

it('never drafts at initiative depth', async () => {
  fake()
  const group = await show({ ...whole, depth: 'initiative' })
  expect(group.update.pending).toBeUndefined()
  expect(group.sentence).toBe(orchard!.sentence)
  expect(readdirSync(root)).toEqual(['writer'])
})

it('restricts command inputs and saved answers to the selected depth and membership', async () => {
  const hidden = 'Indigo juniper specimen'
  source.initiatives[0]!.epics[1]!.tasks[0]!.title = hidden
  const task = source.initiatives[0]!.epics[0]!.tasks[0]!
  task.title = 'Personal leave'
  fake()
  for (const depth of ['task', 'epic'] as const) for (const trend of [true, false]) {
    const scope = { ...narrow, depth, trend }
    const group = await show(scope, true)
    const result = await sentence(scope, group.update.revision)
    const input = calls().at(-1)
    expect(Object.keys(input).sort()).toEqual(['initiative', 'items', 'values'])
    const evidence = JSON.stringify(input)
    expect(input.initiative).toBe(orchard!.name)
    expect(evidence.includes(task.title)).toBe(depth === 'task')
    const epic = orchard!.epics[0]!
    if (depth === 'epic') expect(input.items).toEqual([{ id: epic.id, title: epic.title, counts: epic.metrics.counts }])
    expect(evidence).not.toContain(task.key)
    expect(evidence).not.toContain(task.url)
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
