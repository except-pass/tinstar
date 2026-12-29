// @vitest-environment node
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import example from '../../../../docs/executive-report.example.json'
import { reportInitiative } from '../../../shared/executiveReport'
import { fixtureTasks } from '../../../shared/executiveReportFixture'
import { handleReconciliationRequest, type ReconciliationSources } from '..'
import { projectReport, registrySchema, type InventoryIssue } from '../executiveReport'
import { handleExecutiveViews } from '../../executive/views'
import { projectView } from '../../executive/projectView'
import { JiraWork } from '../jiraWork'
import type { JiraWorkConfig } from '../config'

const registry = registrySchema.parse(example)
const observedAt = '2031-03-14T18:00:00Z'
function row(id: string, parentId: string | null = null, status = 'Queued', kind: InventoryIssue['kind'] = 'Task'): InventoryIssue {
  return { id, key: 'DEMO-' + id, kind, title: 'Sample', url: 'https://board.example/browse/DEMO-' + id,
    labels: [], parentId, status, resolvedAt: null, owner: null, updatedAt: observedAt, checkIn: null, dependency: null }
}
const epic = (id: string) => row(id, null, 'In Progress', 'Epic')
function project(issues: InventoryIssue[], mapping = registry) {
  return projectReport({ issues, siteId: registry.siteId, projectId: registry.projectId, observedAt }, mapping)
}

it('partitions by identity, suppresses closed work and recomputes assignments without guessing', () => {
  const loose = { ...row('9024'), title: 'Orchard' }
  const issues = [epic('9000'), epic('9010'), epic('9011'), { ...epic('9012'), status: 'Done' },
    row('9020', '9000'), row('9021', '9010'), row('9022', '9012'), row('9023', '9012', 'Done'), loose,
    row('9025', null, 'Done'), row('9026', null, 'Canceled')]
  const report = project(issues)
  expect(project([...issues].reverse().concat(loose))).toEqual(report)
  expect(report.ungrouped).toMatchObject({ openCount: 3, noEpic: [{ id: loose.id }],
    epics: [{ reason: 'unmapped', tasks: [{ id: '9021' }] }, { reason: 'unmapped', tasks: [] },
      { reason: 'closed', tasks: [{ id: '9022' }] }] })
  expect(project(issues.map(item => item === loose ? { ...item, parentId: '9000' } : item)).ungrouped?.openCount).toBe(2)
  const mapping = structuredClone(registry)
  mapping.initiatives[0]!.epicIds.push('9010')
  expect(project(issues, mapping).ungrouped?.openCount).toBe(2)
  expect(project([{ ...epic('9000'), title: 'Renamed' }]).initiatives[0]?.epics[0]?.metrics.percentage).toBeNull()
  expect(() => project([row('9027', '9900')])).toThrow('Parent unavailable')
  expect(() => project([row('9027', null, 'queued')])).toThrow('Unknown status')
  expect(() => project(issues, { ...registry, siteId: 'elsewhere' })).toThrow('different work project')
})

it('shows label provenance, flags competing mappings and limits sentence evidence to selected epics', () => {
  const group = registry.initiatives[0]!
  const label = group.labels[0]!
  const issues = [epic('9000'), { ...epic('9050'), labels: [label] }, row('9051', '9050', 'Verify in Prod'), row('9052', '9000')]
  const twoLabels = { ...group, labels: [label, 'fruit'] }
  expect(project([{ ...epic('9050'), labels: twoLabels.labels }], { ...registry, initiatives: [twoLabels] })
    .initiatives[0]?.epics).toMatchObject([{ id: '9050', mapping: 'label' }])
  const full = project(issues).initiatives[0]!
  expect(full.metrics.total).toBe(2)
  expect(full.epics[1]?.mapping).toBe('label')
  expect(full.sentence).toBe('One task is in the Review stage.')
  const stages = ['Ready for Review', 'Waiting for Prod Release', 'Verify in Prod', 'Verify in Prod', 'Ready for Review']
  const reviews = stages.map((status, i) => row(String(9500 + i), '9000', status))
  expect(project([epic('9000'), ...reviews]).initiatives[0]).toMatchObject({
    sentence: '5 tasks are in the Review stage.', supportingIds: reviews.map(task => task.id),
  })
  expect(full.supportingIds).toEqual(['9051'])
  const partial = reportInitiative(full, full.epics.slice(0, 1), '2031-03-14')
  expect(partial.metrics.total).toBe(1)
  expect(partial.supportingIds).toEqual(['9052'])
  expect(JSON.stringify(partial)).not.toContain('9051')
  for (const labels of [[], [label]]) {
    const other = { ...group, id: 'other', labels, epicIds: labels.length ? [] : ['9050'] }
    const conflict = project(issues, { ...registry, initiatives: [group, other] })
    expect(conflict.ungrouped?.epics[0]?.reason).toBe('conflict')
    expect(conflict.warnings).toHaveLength(1)
  }
  expect(registrySchema.safeParse({ ...registry, initiatives: [group, group] }).success).toBe(false)
})

it('replays every workflow status, Eastern midnight, spring transition, reopen and missing history', () => {
  const tasks = fixtureTasks.filter(task => task.parentId === '9000').map(task => ({
    ...row(task.id, task.parentId, task.status), resolvedAt: 'resolvedAt' in task ? task.resolvedAt : null,
  }))
  const group = project([epic('9000'), ...tasks]).initiatives[0]!
  expect(group.metrics).toMatchObject({ counts: { done: 5, review: 3, inProgress: 3, notStarted: 3 },
    covered: 8, total: 14, percentage: 57, previous: 1, latest: 4, delta: 3, historyIncomplete: false })
  expect(group.metrics.days).toHaveLength(14)
  expect(group.metrics.days.find(day => day.date === '2031-03-08')?.taskIds).toEqual(['900070'])
  expect(group.metrics.days.find(day => day.date === '2031-03-09')?.taskIds).toEqual(['900080', '900081', '900082'])
  expect(group.supportingIds).toHaveLength(5)
  const eight = Array.from({ length: 8 }, (_, i) => row(String(9200 + i), '9000', i ? 'In Progress' : 'Done'))
  eight[1]!.resolvedAt = observedAt
  const incomplete = project([epic('9000'), ...eight])
  expect(incomplete.initiatives[0]?.metrics).toMatchObject({ percentage: 13, historyIncomplete: true, latest: 0, previous: 0 })
  expect(incomplete.warnings[0]).toContain('history')
})

const config: JiraWorkConfig = {
  mode: 'work', url: 'https://orchard-demo.atlassian.net', token: 'test', projectId: '99000', cloudId: registry.siteId,
  fields: { owner: 'owner', decisions: 'questions', blockerType: 'type', blockerTarget: 'target', blockerCondition: 'condition' },
  blocksLinkTypeId: '99010', issueTypes: { Epic: '99011', Task: '99012' },
}
function raw(id: string, fields = {}) {
  return { id, key: 'DEMO-' + id, fields: { project: { id: config.projectId }, issuetype: { id: config.issueTypes.Task },
    summary: 'Sample', status: { name: 'Queued' }, updated: observedAt, duedate: null, labels: [], owner: null,
    questions: null, type: null, target: null, condition: null, ...fields } }
}
const first = raw('9000', { issuetype: { id: config.issueTypes.Epic } })
const child = raw('9300', { parent: { id: '9000' } })
async function adapter({ permissionFailure, brand, moved = false }: {
  moved?: boolean
  permissionFailure?: string | number
  brand?: typeof registry.brand
} = {}) {
  const root = await mkdtemp(join(tmpdir(), 'report-'))
  vi.stubEnv('TINSTAR_CONFIG_HOME', root)
  onTestFinished(async () => { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }) })
  await writeFile(join(root, 'executive-report.json'), JSON.stringify({ ...registry, projectId: config.projectId, brand }))
  const pages: (object | number)[] = []
  const requests: { fields: string[]; nextPageToken?: string }[] = []
  const jira = new JiraWork(config, root, async (url, init) => {
    if (url.endsWith('/myself') || url.includes('/attachment/content/')) return new Response(null, { status: 401 })
    if (url.endsWith('/issue/9000?fields=project,attachment')) {
      return Response.json(moved ? raw(first.id, { project: { id: '99001' } }) : raw(first.id, { attachment: [{ id: '321' }] }))
    }
    if (permissionFailure && url.includes('/mypermissions?')) {
      if (typeof permissionFailure === 'number') return new Response(null, { status: permissionFailure })
      const keys = new URL(url).searchParams.get('permissions')!.split(',')
      return Response.json({ permissions: Object.fromEntries(keys.map(key => [key, { havePermission: key !== permissionFailure }])) })
    }
    if (!url.endsWith('/search/jql') || init?.method !== 'POST') throw new Error('Unexpected request')
    requests.push(JSON.parse(String(init.body)))
    const page = await pages.shift()
    return Response.json(page ?? {}, { status: typeof page === 'number' ? page : 200 })
  })
  return { jira, pages, requests, root }
}

it('keeps the complete projection through failed pages and mapping errors, then replaces it atomically', async () => {
  const { jira, pages, requests } = await adapter()
  const page = { issues: [first], isLast: false, nextPageToken: 'again' }
  pages.push(page, page)
  await expect(jira.executiveReport()).rejects.toThrow('pagination')
  pages.push(page, { issues: [first, child], isLast: true })
  const fresh = await jira.executiveReport(true)
  expect(fresh).not.toHaveProperty('brand')
  expect(fresh.initiatives[0]?.metrics.total).toBe(1)
  expect(requests).toHaveLength(4)
  expect(requests[3]?.fields).toEqual(expect.arrayContaining(['parent', 'resolutiondate']))
  expect(jira.observation.peek()).toMatchObject({ status: 'fresh', coverage: 'complete' })
  expect(JSON.stringify(jira.observation.peek())).not.toContain('parentId')
  for (const batch of [[page, 503], [page, { issues: [child], isLast: false }],
    [{ issues: [first], isLast: true, total: 2 }],
    [{ issues: [first, raw('9300', { parent: {} })], isLast: true }],
    [{ issues: [first, raw('9300', { status: { name: 'Unknown' } })], isLast: true }]]) {
    pages.push(...batch)
    const stale = await jira.executiveReport(true)
    expect(stale).toEqual({ ...fresh, stale: true, warnings: [expect.any(String)] })
  }
  pages.push({ issues: [first, child, raw('9301')], isLast: true })
  expect(await jira.executiveReport(true)).toMatchObject({ stale: false, ungrouped: { openCount: 1 } })
  pages.push(403)
  await expect(jira.executiveReport(true)).rejects.toThrow()
  await expect(jira.executiveReport()).rejects.toThrow()
})

it.each([
  { permissionFailure: 'BROWSE_PROJECTS', expected: { outcome: 'denied', missing: ['BROWSE_PROJECTS'] } },
  { permissionFailure: 401, expected: { outcome: 'denied', code: 'jira-http-auth' } },
])('discards the board and dated report after $permissionFailure', async ({ permissionFailure, expected }) => {
  const { jira, pages } = await adapter({ permissionFailure })
  pages.push({ issues: [first, child], isLast: true }, 503)
  expect((await jira.executiveReport()).initiatives[0]?.metrics.total).toBe(1)
  expect(await jira.checkMateWriteAccess()).toMatchObject(expected)
  expect(jira.observation.peek()?.data).toBeNull()
  await expect(jira.executiveReport()).rejects.toThrow('read failed')
  await expect(jira.executiveReport(true)).rejects.toThrow('read failed')
})

it.each(['EDIT_ISSUES', 'ADD_COMMENTS', 'TRANSITION_ISSUES', 503])('retains readable reports after permission check failure %s', async permission => {
  const { jira, pages } = await adapter({ permissionFailure: permission })
  pages.push({ issues: [first, child], isLast: true }, 503)
  const fresh = await jira.executiveReport()
  expect(await jira.checkMateWriteAccess()).toMatchObject(permission === 503
    ? { outcome: 'unknown' } : { outcome: 'denied', missing: [permission] })
  expect(await jira.executiveReport()).toEqual(fresh)
  expect(await jira.executiveReport(true)).toEqual({ ...fresh, stale: true, warnings: [expect.any(String)] })
})

it('replaces a dated fallback when the board accepts a complete census before a failed report refresh', async () => {
  const { jira, pages } = await adapter()
  const loose = raw('9301')
  pages.push({ issues: [first, child, loose], isLast: true }, { issues: [loose, raw('9302')], isLast: true }, 503)
  const fresh = await jira.executiveReport()
  expect(fresh.initiatives[0]?.metrics.total).toBe(1)
  const latest = await jira.observation.get(true)
  expect(latest).toMatchObject({ status: 'fresh', coverage: 'complete' })
  const stale = await jira.executiveReport(true)
  expect(stale).toMatchObject({ stale: true, observedAt: latest.observedAt,
    initiatives: [{ epics: [], metrics: { total: 0 }, supportingIds: [] }],
    ungrouped: { openCount: 2, noEpic: [{ id: loose.id }, { id: '9302' }] } })
})

it('ignores a superseded board read that finishes after the accepted census', async () => {
  const { jira, pages } = await adapter()
  let finish!: (page: object) => void
  const delayed = new Promise<object>(resolve => { finish = resolve })
  pages.push(delayed, { issues: [first, child], isLast: true }, 503)
  const background = jira.observation.get(true, true)
  await vi.waitFor(() => expect(pages).toHaveLength(2))
  await jira.observation.get(true)
  finish({ issues: [], isLast: true })
  await background
  expect(await jira.executiveReport(true)).toMatchObject({ stale: true, initiatives: [{ metrics: { total: 1 } }] })
})

it('omits an unavailable parent and its still-visible child from stale reports', async () => {
  const { jira, pages } = await adapter()
  pages.push({ issues: [first, child], isLast: true }, { issues: [child], isLast: true }, 503)
  await jira.executiveReport()
  for (const warning of ['Parent unavailable', 'read failed']) {
    const report = await jira.executiveReport(true)
    expect(report).toMatchObject({ stale: true, initiatives: [{ epics: [] }], ungrouped: { openCount: 0 } })
    expect(report.warnings[0]).toContain(warning)
  }
})

it('removes missing tasks on inventory errors and missing parents on failed registry projections', async () => {
  const { jira, pages } = await adapter()
  pages.push({ issues: [first, child, raw('9301')], isLast: true },
    { issues: [first, raw('9301', { labels: null })], isLast: true }, { issues: [child], isLast: true }, 503)
  await jira.executiveReport()
  expect(await jira.executiveReport(true)).toMatchObject({ stale: true,
    initiatives: [{ epics: [{ tasks: [] }], metrics: { total: 0 } }], ungrouped: { openCount: 1 } })
  await jira.observation.get(true)
  await expect(jira.updateReportRegistry({ revision: registry.revision,
    changes: [{ op: 'rename', initiativeId: 'orchard', name: 'Nursery' }] })).rejects.toThrow('Parent unavailable')
  expect(await jira.executiveReport(true)).toMatchObject({ stale: true,
    initiatives: [{ name: 'Orchard', epics: [] }], ungrouped: { openCount: 0 } })
})

it('stops at the existing page budget and never reports a truncated census as empty', async () => {
  const { jira, pages, requests } = await adapter()
  for (let i = 0; i < 20; i++) pages.push({ issues: [first], isLast: false, nextPageToken: String(i) })
  await expect(jira.executiveReport()).rejects.toThrow('pagination')
  expect(requests).toHaveLength(20)
})

async function reportUrl(jira: JiraWork, authorizePulls = async () => true) {
  const sources = { jiraWork: jira, authorizePulls } as ReconciliationSources
  const server = createServer((req, res) => { void handleReconciliationRequest(sources, req, res) })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  onTestFinished(() => { server.closeAllConnections(); server.close() })
  return `http://127.0.0.1:${(server.address() as { port: number }).port}/api/executive-report`
}

it.each(['write', 'eviction'])('serves the verified board census on the first report open after card %s', async change => {
  const moved = change === 'eviction'
  const { jira, pages, requests } = await adapter({ moved })
  const url = await reportUrl(jira)
  const loose = raw('9301')
  pages.push({ issues: [first, child, loose], isLast: true })
  const census = await jira.observation.get()
  const card = census.data!.cards[0]!
  if (moved) await expect(jira.listAttachments(card.id)).rejects.toThrow('outside')
  else jira.confirmCard({ ...card, last_edited_time: new Date(Date.parse(card.last_edited_time) + 1000).toISOString() }, jira.issueEvictionRevision)
  const response = await fetch(url)
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({ ok: true, data: { report: {
    stale: true, observedAt: census.observedAt, warnings: ['Work project changed. Refresh the report.'],
    initiatives: [{ epics: moved ? [] : [{ id: first.id }], metrics: { total: moved ? 0 : 1 } }],
    ungrouped: { openCount: 1, noEpic: [{ id: loose.id }] },
  } } })
  expect(requests).toHaveLength(1)
})

it.each([403, 503, { issues: [first], isLast: false }, { issues: [child], isLast: true }])(
  'refuses a first report without a verified project census (%j)', async page => {
    const { jira, pages } = await adapter()
    pages.push(page)
    await jira.observation.get()
    expect((await fetch(await reportUrl(jira))).status).toBe(503)
  })

it('requires owner authorization per read, including cached results, and exposes no write method', async () => {
  const { jira, pages, requests } = await adapter()
  let authorized = false
  const url = await reportUrl(jira, async () => authorized)
  expect((await fetch(url)).status).toBe(403)
  authorized = true
  expect((await fetch(url, { method: 'POST' })).status).toBe(400)
  expect(requests).toHaveLength(0)
  pages.push({ issues: [child], isLast: true })
  expect((await fetch(url)).status).toBe(503)
  pages.push({ issues: [raw('9301')], isLast: true })
  const result = await fetch(url + '?refresh=1')
  expect(result.headers.get('cache-control')).toBe('no-store')
  expect(await result.json()).toMatchObject({ ok: true, data: { report: { ungrouped: { openCount: 1 } } } })
  authorized = false
  expect(await (await fetch(url)).text()).not.toContain('9301')
  expect(requests).toHaveLength(2)
})

it('serializes owner registry edits, rejects stale revisions and never mutates the work board', async () => {
  const brand = { name: 'Juniper Museum', logoUrl: 'https://juniper.example/logo.svg' }
  const { jira, pages, requests } = await adapter({ brand })
  let authorized = false
  const sources = { jiraWork: jira, authorizePulls: async () => authorized } as ReconciliationSources
  const server = createServer((req, res) => { void handleReconciliationRequest(sources, req, res) })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  onTestFinished(() => { server.closeAllConnections(); server.close() })
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/executive-report/registry`
  const patch = (revision: string, changes: object[]) => fetch(url, { method: 'PATCH',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ revision, changes }) })
  const rename = { op: 'rename', initiativeId: 'orchard', name: 'Nursery' }
  const unmap = { op: 'unmap', epicId: first.id }
  expect((await patch(registry.revision, [rename])).status).toBe(403)
  expect(requests).toHaveLength(0)
  authorized = true
  const labeled = raw('9400', { issuetype: { id: config.issueTypes.Epic }, labels: ['collection-orchard'] })
  pages.push({ issues: [first, child, labeled], isLast: true })
  const edits = [rename, unmap, { op: 'create', name: 'Ponds', purpose: 'Water samples', icon: 'drop' }]
  const responses = await Promise.all([patch(registry.revision, edits), patch(registry.revision, edits)])
  expect(responses.map(response => response.status).sort()).toEqual([200, 409])
  const success = await responses.find(response => response.ok)!.json()
  expect(success.ok).toBe(true)
  const { report } = success.data
  expect(report.brand).toEqual(brand)
  const conflict = { ok: false, error: { code: 'CONFLICT', message: expect.any(String), details: { revision: report.registryRevision } } }
  expect(await responses.find(response => !response.ok)!.json()).toEqual(conflict)
  expect(await (await patch(registry.revision, edits)).json()).toEqual(conflict)
  expect(report.ungrouped.openCount).toBe(1)
  expect(report.initiatives.map((group: { name: string }) => group.name)).toEqual(['Nursery', 'Ponds'])
  const map = { op: 'map', epicId: first.id, initiativeId: report.initiatives[1].id }
  expect((await patch(report.registryRevision, [map, { ...map, epicId: labeled.id }])).status).toBe(400)
  expect(await jira.executiveReport()).toEqual(report)
  const updated = await patch(report.registryRevision, [map])
  expect(updated.status).toBe(200)
  const saved = (await updated.json()).data.report
  expect(saved.brand).toEqual(brand)
  expect(saved.initiatives[1].metrics.total).toBe(1)
  expect(saved.ungrouped.openCount).toBe(0)
  expect(await jira.executiveReport()).toEqual(saved)
  expect(requests).toHaveLength(1)
  pages.push(503)
  expect(await jira.executiveReport(true)).toMatchObject({ stale: true, brand })
  expect((await patch(saved.registryRevision, [unmap])).status).toBe(503)
  pages.push({ issues: [first, child, labeled], isLast: true })
  expect((await jira.executiveReport(true)).registryRevision).toBe(saved.registryRevision)
})

it('regroups dated issues after unmapping and fails closed without the registry', async () => {
  const { jira, pages, root } = await adapter()
  pages.push({ issues: [first, child], isLast: true }, 503, 503)
  const scope = { name: 'Growers', groups: [{ id: 'orchard', epics: 'all' as const }], depth: 'task' as const, trend: true }
  const path = join(root, 'executive-report.json')
  expect(projectView(await jira.executiveReport(), scope, true).report.initiatives).toHaveLength(1)
  await writeFile(path, JSON.stringify({ ...registry, projectId: config.projectId, revision: 'unmapped',
    initiatives: [{ ...registry.initiatives[0], epicIds: [] }] }))
  const stale = await jira.executiveReport(true)
  expect(stale).toMatchObject({ stale: true, registryRevision: 'unmapped', ungrouped: { epics: [{ id: first.id }] } })
  expect(projectView(stale, scope, true)).toMatchObject({ unavailable: 1, report: { initiatives: [] } })
  await rm(path)
  await expect(jira.executiveReport(true)).rejects.toThrow('registry is missing or invalid')
})

it.each(['myself', 'attachment'])('discards observations on a 401 from %s', async endpoint => {
  const { jira, pages } = await adapter()
  pages.push({ issues: [first, child], isLast: true }, 503)
  await jira.executiveReport()
  const operation = endpoint === 'myself' ? jira['serviceAccountId']()
    : jira.readAttachmentContent('jira:orchard-demo.atlassian.net:99000:9000', '321')
  await expect(operation).rejects.toMatchObject({ status: 401 })
  expect(jira.accessRevision).toBe(1)
  await expect(jira.executiveReport()).rejects.toThrow('read failed')
  await expect(jira.executiveReport(true)).rejects.toThrow('read failed')
})

it('distinguishes Jira denial from outages on initial and follow-up sentence reads', async () => {
  const { jira, pages, root } = await adapter()
  vi.stubEnv('TINSTAR_EXECUTIVE_DRAFT_COMMAND', '')
  const sources = { jiraWork: jira, authorizePulls: async () => true }
  const server = createServer((req, res) => { void handleExecutiveViews(sources, req, res, root) })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  onTestFinished(() => { server.closeAllConnections(); server.close() })
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/executive-views`
  const send = (body: object) => fetch(url, { method: 'POST', body: JSON.stringify(body),
    headers: { 'X-Tinstar-UI': '1', 'Tailscale-User-Login': 'owner' } })
  const scope = { name: 'Samples', depth: 'task', trend: true, groups: [{ id: 'orchard', epics: 'all' }] }
  const page = { issues: [first, child], isLast: true }
  const request = { action: 'sentence', groupId: 'orchard', scope, revision: 'previous' }
  pages.push(503, page)
  expect((await send(request)).status).toBe(503)
  const result = await send({ action: 'project', scope, present: false, refresh: true })
  request.revision = (await result.json()).data.report.initiatives[0].update.revision
  const read = jira.executiveReport.bind(jira)
  vi.spyOn(jira, 'executiveReport').mockImplementationOnce(() => read()).mockImplementationOnce(() => read(true))
  pages.push(403)
  expect((await send(request)).status).toBe(403)
  expect((await send(request)).status).toBe(403)
})
