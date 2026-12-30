// @vitest-environment node
import { writeFileSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { handleReconciliationRequest, type ReconciliationSources } from '..'
import type { JiraWorkConfig } from '../config'
import { handleExecutiveViews } from '../../executive/views'
import * as projection from '../executiveReport'
import { JiraWork } from '../jiraWork'

const observedAt = '2031-03-14T18:00:00Z'
const config: JiraWorkConfig = {
  mode: 'work',
  url: 'https://orchard-demo.atlassian.net',
  token: 'test',
  projectId: '99000',
  cloudId: 'demo-site',
  fields: { owner: 'owner', decisions: 'questions', blockerType: 'type', blockerTarget: 'target', blockerCondition: 'condition' },
  blocksLinkTypeId: '99010',
  issueTypes: { Epic: '99011', Task: '99012' },
}

function rawIssue(id: string, fields: Record<string, unknown> = {}) {
  return {
    id,
    key: 'DEMO-' + id,
    fields: {
      project: { id: config.projectId },
      issuetype: { id: config.issueTypes.Task },
      summary: 'Sample ' + id,
      status: { name: 'Queued' },
      updated: observedAt,
      duedate: null,
      resolutiondate: null,
      labels: [],
      owner: null,
      questions: null,
      type: null,
      target: null,
      condition: null,
      ...fields,
    },
  }
}

function rawEpic(id: string, labels: string[] = [], status = 'In Progress', summary = 'Epic ' + id) {
  return rawIssue(id, {
    issuetype: { id: config.issueTypes.Epic },
    summary,
    status: { name: status },
    labels,
  })
}

function rawTask(id: string, parentId: string | null, status = 'Queued', resolvedAt: string | null = null, labels: string[] = []) {
  return rawIssue(id, {
    parent: parentId ? { id: parentId } : null,
    status: { name: status },
    resolutiondate: resolvedAt,
    labels,
  })
}

function baseRegistry() {
  return {
    version: 1 as const,
    revision: 'rev-initial',
    siteId: config.cloudId,
    projectId: config.projectId,
    brand: { name: 'Fernwick Collections', logoUrl: 'https://fernwick.example/logo.svg', accent: '#2c5d4f' },
    ownerMetadata: { note: 'keep-top', count: 2 },
    initiatives: [
      {
        id: 'mcg',
        name: 'MCG',
        purpose: 'Preserve custom label name.',
        icon: 'ops',
        executive: true,
        product: true,
        labels: ['initiative-meadow-crest'],
        epicIds: [] as string[],
        customNotes: 'keep-initiative-extra',
      },
      {
        id: 'lantern',
        name: 'Lantern & Compass',
        purpose: 'Manual group without label rule.',
        icon: 'shield',
        executive: false,
        product: true,
        labels: [] as string[],
        epicIds: ['1201', '1202', '1203', '1204'],
      },
    ],
  }
}

async function setup(initialRegistry: Record<string, unknown> = baseRegistry()) {
  const root = await mkdtemp(join(tmpdir(), 'report-discovery-'))
  vi.stubEnv('TINSTAR_CONFIG_HOME', root)
  vi.stubEnv('TINSTAR_EXECUTIVE_DRAFT_COMMAND', '')
  onTestFinished(async () => {
    vi.unstubAllEnvs()
    await rm(root, { recursive: true, force: true })
  })
  const path = join(root, 'executive-report.json')
  await writeFile(path, JSON.stringify(initialRegistry, null, 2) + '\n')
  const pages: (object | number)[] = []
  const writes: string[] = []
  const makeJira = () => new JiraWork(config, root, async (url, init) => {
    if (url.endsWith('/search/jql') && init?.method === 'POST') {
      const page = pages.shift()
      return Response.json(page ?? {}, { status: typeof page === 'number' ? page : 200 })
    }
    writes.push(`${init?.method ?? 'GET'} ${url}`)
    throw new Error('Unexpected request: ' + url)
  })
  const jira = makeJira()
  return { root, path, pages, writes, jira, makeJira }
}

async function startServer(jira: JiraWork, root: string, authorizePulls = async () => true) {
  const sources = { jiraWork: jira, authorizePulls } as ReconciliationSources
  const server = createServer((req, res) => {
    void (async () => {
      if (await handleExecutiveViews(sources, req, res, root)) return
      await handleReconciliationRequest(sources, req, res)
    })()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  onTestFinished(() => {
    server.closeAllConnections()
    server.close()
  })
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`
}

function sevenEpicFixture() {
  const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString()
  const solarEpics = Array.from({ length: 7 }, (_, i) =>
    rawEpic(String(1001 + i), ['initiative-solar-grid-planning'], 'In Progress', `Solar Epic ${i + 1}`))
  const taskSpecs: Array<[string, string, string | null]> = [
    // Epic 1001: 5 tasks
    ['1001', 'Done', daysAgo(1)],
    ['1001', 'Done', daysAgo(9)],
    ['1001', 'Ready for Review', null],
    ['1001', 'In Progress', null],
    ['1001', 'Queued', null],
    // Epic 1002: 1 task
    ['1002', 'Waiting for Prod Release', null],
    // Epic 1003: 3 tasks
    ['1003', 'Verify in Prod', null],
    ['1003', 'Waiting For', null],
    ['1003', 'To Do', null],
    // Epic 1004: 4 tasks
    ['1004', 'Done', daysAgo(2)],
    ['1004', 'Decision', null],
    ['1004', 'Backlog', null],
    ['1004', 'Queued', null],
    // Epic 1005: 2 tasks
    ['1005', 'Done', daysAgo(3)],
    ['1005', 'To Do', null],
    // Epic 1006: 2 tasks
    ['1006', 'Ready for Review', null],
    ['1006', 'Backlog', null],
    // Epic 1007: 3 tasks
    ['1007', 'Done', daysAgo(10)],
    ['1007', 'In Progress', null],
    ['1007', 'Queued', null],
  ]
  const solarTasks = taskSpecs.map(([parentId, status, resolvedAt], i) =>
    rawTask(String(2001 + i), parentId, status, resolvedAt))
  const mcgEpics = Array.from({ length: 9 }, (_, i) =>
    rawEpic(String(1101 + i), ['initiative-meadow-crest'], 'In Progress', `Meadow Epic ${i + 1}`))
  const lanternEpics = Array.from({ length: 4 }, (_, i) =>
    rawEpic(String(1201 + i), ['initiative-lantern-compass'], 'In Progress', `Lantern Epic ${i + 1}`))
  return { solarEpics, solarTasks, mcgEpics, lanternEpics }
}

it('discovers a new initiative, preserves known and manual groups, and keeps unknown fields', async () => {
  const { root, path, pages, writes, jira } = await setup()
  const baseUrl = await startServer(jira, root)
  const { solarEpics, solarTasks, mcgEpics, lanternEpics } = sevenEpicFixture()
  pages.push({ issues: [...solarEpics, ...solarTasks, ...mcgEpics, ...lanternEpics], isLast: true })

  const response = await fetch(`${baseUrl}/api/executive-report?refresh=1`)
  expect(response.status).toBe(200)
  const { data: { report } } = await response.json()

  expect(writes).toEqual([])
  expect(report.ungrouped.openCount).toBe(0)
  expect(report.initiatives).toHaveLength(3)
  expect(report.initiatives.map((group: { name: string }) => group.name)).toEqual([
    'MCG',
    'Lantern & Compass',
    'Solar Grid Planning',
  ])

  const mcg = report.initiatives[0]
  expect(mcg).toMatchObject({ id: 'mcg', name: 'MCG', executive: true, product: true, icon: 'ops' })
  expect(mcg.epics).toHaveLength(9)

  const lantern = report.initiatives[1]
  expect(lantern).toMatchObject({ id: 'lantern', name: 'Lantern & Compass', executive: false, product: true, icon: 'shield' })
  expect(lantern.epics).toHaveLength(4)

  const solar = report.initiatives[2]
  expect(solar).toMatchObject({
    name: 'Solar Grid Planning',
    purpose: '',
    icon: 'layers',
    executive: false,
    product: false,
  })
  expect(solar.epics.map((epic: { tasks: unknown[] }) => epic.tasks.length)).toEqual([5, 1, 3, 4, 2, 2, 3])
  expect(solar.metrics).toMatchObject({
    total: 20,
    counts: { done: 5, review: 4, inProgress: 4, notStarted: 7 },
    covered: 9,
    previous: 2,
    latest: 3,
    delta: 1,
    historyIncomplete: false,
  })

  const disk = JSON.parse(await readFile(path, 'utf8'))
  expect(disk.revision).not.toBe('rev-initial')
  expect(disk.brand).toEqual({ name: 'Fernwick Collections', logoUrl: 'https://fernwick.example/logo.svg', accent: '#2c5d4f' })
  expect(disk.ownerMetadata).toEqual({ note: 'keep-top', count: 2 })
  expect(disk.initiatives[0].customNotes).toBe('keep-initiative-extra')
  expect(disk.initiatives[1].labels).toEqual(['initiative-lantern-compass'])
  expect(disk.initiatives[1].epicIds).toEqual(['1201', '1202', '1203', '1204'])
  expect(disk.initiatives[2]).toMatchObject({
    id: solar.id,
    name: 'Solar Grid Planning',
    labels: ['initiative-solar-grid-planning'],
    epicIds: [],
    executive: false,
    product: false,
    purpose: '',
    icon: 'layers',
  })
})

it('is a byte-for-byte no-op on repeat refreshes, concurrent refreshes, and restarts', async () => {
  const { path, pages, jira, makeJira } = await setup()
  const { solarEpics, solarTasks, mcgEpics, lanternEpics } = sevenEpicFixture()
  const payload = { issues: [...solarEpics, ...solarTasks, ...mcgEpics, ...lanternEpics], isLast: true }
  pages.push(payload, payload, payload, payload)

  const [first, second] = await Promise.all([jira.executiveReport(true), jira.executiveReport(true)])
  expect(first).toEqual(second)
  const bytesAfterFirst = await readFile(path, 'utf8')
  const revAfterFirst = first.registryRevision

  const third = await jira.executiveReport(true)
  expect(third.registryRevision).toBe(revAfterFirst)
  expect(await readFile(path, 'utf8')).toBe(bytesAfterFirst)

  const restarted = makeJira()
  const fourth = await restarted.executiveReport(true)
  expect(fourth.registryRevision).toBe(revAfterFirst)
  expect(await readFile(path, 'utf8')).toBe(bytesAfterFirst)

  // Concurrent fresh reads across two separate instances must keep one identity and one label.
  const { path: path2, pages: pages2, makeJira: makeJira2 } = await setup()
  pages2.push(payload, payload)
  const [a, b] = await Promise.all([makeJira2().executiveReport(true), makeJira2().executiveReport(true)])
  const disk2 = JSON.parse(await readFile(path2, 'utf8'))
  expect(disk2.initiatives).toHaveLength(3)
  expect(a.initiatives.map(g => g.id)).toEqual(b.initiatives.map(g => g.id))
})

it('enforces the owner boundary and serializes safely with Manage initiatives edits', async () => {
  const { root, path, pages, jira } = await setup()
  let authorized = false
  const baseUrl = await startServer(jira, root, async () => authorized)
  const { solarEpics, solarTasks } = sevenEpicFixture()
  pages.push({ issues: [...solarEpics, ...solarTasks], isLast: true })

  // A non-owner board read must never mutate the registry.
  await jira.observation.get()
  expect(JSON.parse(await readFile(path, 'utf8')).initiatives).toHaveLength(2)

  // An unauthorized GET to /api/executive-report must fail closed without mutating.
  expect((await fetch(`${baseUrl}/api/executive-report`)).status).toBe(403)
  expect(JSON.parse(await readFile(path, 'utf8')).initiatives).toHaveLength(2)

  // Now an authorized owner reads the report: discovery runs once on the verified snapshot.
  authorized = true
  const initialReport = (await (await fetch(`${baseUrl}/api/executive-report`)).json()).data.report
  expect(initialReport.initiatives).toHaveLength(3)
  const revAfterDiscovery = initialReport.registryRevision
  const bytesAfterDiscovery = await readFile(path, 'utf8')

  // A subsequent cached GET must not rewrite the registry or change revision.
  const cachedReport = (await (await fetch(`${baseUrl}/api/executive-report`)).json()).data.report
  expect(cachedReport.registryRevision).toBe(revAfterDiscovery)
  expect(await readFile(path, 'utf8')).toBe(bytesAfterDiscovery)

  // A stale PATCH from Manage initiatives with the pre-discovery revision receives 409.
  const stalePatch = await fetch(`${baseUrl}/api/executive-report/registry`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      revision: 'rev-initial',
      changes: [{ op: 'rename', initiativeId: 'mcg', name: 'Meadow Renamed' }],
    }),
  })
  expect(stalePatch.status).toBe(409)
  expect(await stalePatch.json()).toMatchObject({
    ok: false,
    error: { code: 'CONFLICT', details: { revision: revAfterDiscovery } },
  })

  // Saving with the current revision succeeds; subsequent refreshes preserve the edit and unknown fields.
  const solarId = initialReport.initiatives[2].id
  const validPatch = await fetch(`${baseUrl}/api/executive-report/registry`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      revision: revAfterDiscovery,
      changes: [{ op: 'rename', initiativeId: solarId, name: 'Solar Program Custom' }],
    }),
  })
  expect(validPatch.status).toBe(200)
  const renamed = (await validPatch.json()).data.report
  expect(renamed.initiatives[2].name).toBe('Solar Program Custom')

  pages.push({ issues: [...solarEpics, ...solarTasks], isLast: true })
  const afterRefresh = await jira.executiveReport(true)
  expect(afterRefresh.initiatives[2]?.name).toBe('Solar Program Custom')
  expect(afterRefresh.registryRevision).toBe(renamed.registryRevision)
  const disk = JSON.parse(await readFile(path, 'utf8'))
  expect(disk.ownerMetadata).toEqual({ note: 'keep-top', count: 2 })
})

it('preserves an owner Manage initiatives edit saved while a concurrent refresh is in flight', async () => {
  const { root, path } = await setup()
  const { solarEpics, solarTasks, mcgEpics } = sevenEpicFixture()
  let resolveRefresh!: (res: Response) => void
  const delayedRefresh = new Promise<Response>(resolve => { resolveRefresh = resolve })

  // Seed jiraOwner with initial read (no solar labels yet) so Manage initiatives can patch against rev-initial.
  const initialPages: object[] = [{ issues: mcgEpics, isLast: true }]
  const jiraOwner = new JiraWork(config, root, async () => Response.json(initialPages.shift() ?? {}))
  const ownerUrl = await startServer(jiraOwner, root)
  await jiraOwner.executiveReport(true)

  const jiraRefresh = new JiraWork(config, root, async () => delayedRefresh)
  const refreshPromise = jiraRefresh.executiveReport(true)

  // While jiraRefresh is awaiting Jira, owner renames MCG and creates a new manual group.
  const patchResponse = await fetch(`${ownerUrl}/api/executive-report/registry`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      revision: 'rev-initial',
      changes: [
        { op: 'rename', initiativeId: 'mcg', name: 'MCG Owner Edit' },
        { op: 'create', name: 'Harbor Ops', purpose: 'Owner created', icon: 'ops' },
      ],
    }),
  })
  expect(patchResponse.status).toBe(200)

  resolveRefresh(Response.json({ issues: [...solarEpics, ...solarTasks, ...mcgEpics], isLast: true }))
  const refreshed = await refreshPromise
  expect(refreshed.initiatives.find(g => g.id === 'mcg')?.name).toBe('MCG Owner Edit')
  expect(refreshed.initiatives.some(g => g.name === 'Harbor Ops')).toBe(true)
  expect(refreshed.initiatives.some(g => g.name === 'Solar Grid Planning')).toBe(true)
  const disk = JSON.parse(await readFile(path, 'utf8'))
  expect(disk.initiatives.find((g: { id: string }) => g.id === 'mcg')?.name).toBe('MCG Owner Edit')
})

it('preserves direct edits during discovery and owner publication and retries unfinished discovery', async () => {
  const { path, pages, jira } = await setup()
  pages.push({ issues: [rawEpic('1201', ['initiative-solar'])], isLast: true })
  const project = projection.projectReport
  const spy = vi.spyOn(projection, 'projectReport')
  onTestFinished(() => { spy.mockRestore() })
  function editDuringProjection(revision: string) {
    spy.mockImplementationOnce((source, registry) => {
      const current = projection.readRegistry()
      current.revision = revision
      current.initiatives[1]!.name = 'Edited directly'
      writeFileSync(path, JSON.stringify(current))
      return project(source, registry)
    })
  }

  editDuringProjection('direct-1')
  const first = await jira.executiveReport(true)
  expect(first.registryRevision).toBe('direct-1')
  expect(first.initiatives.find(group => group.id === 'lantern')?.name).toBe('Edited directly')
  expect(projection.readRegistry().initiatives[1]!.labels).toEqual([])

  const retried = await jira.executiveReport()
  expect(retried.registryRevision).not.toBe('direct-1')
  expect(projection.readRegistry().initiatives[1]!.labels).toEqual(['initiative-solar'])

  editDuringProjection('direct-2')
  expect(await jira.updateReportRegistry({
    revision: retried.registryRevision,
    changes: [{ op: 'rename', initiativeId: 'lantern', name: 'Concurrent rename' }],
  })).toEqual({ revision: 'direct-2' })
  expect(projection.readRegistry().initiatives[1]!.name).toBe('Edited directly')
})

it.each(['initiative-other', 'initiative-meadow-crest', 'existing-rule'])(
  'keeps manual adoption independent of an unmapped epic carrying %s', async competing => {
    const registry = baseRegistry()
    registry.initiatives[0]!.labels.push('existing-rule')
    const { pages, jira } = await setup(registry)
    const mapped = rawEpic('1201', ['initiative-solar'])
    pages.push(
      { issues: [mapped, rawEpic('1205', ['initiative-solar', competing])], isLast: true },
      { issues: [mapped, rawEpic('1205', ['initiative-solar'])], isLast: true },
    )
    const first = await jira.executiveReport(true)
    expect(first.initiatives.find(group => group.id === 'lantern')?.epics.map(epic => epic.id)).toEqual(['1201'])
    expect(first.ungrouped?.epics).toMatchObject([{ id: '1205', reason: 'conflict' }])
    expect(first.warnings).toContain('Conflicting initiative assignments for DEMO-1205.')
    expect(projection.readRegistry().initiatives.filter(group => group.labels.includes('initiative-solar')))
      .toMatchObject([{ id: 'lantern' }])

    const resolved = await jira.executiveReport(true)
    expect(resolved.registryRevision).toBe(first.registryRevision)
    expect(resolved.initiatives.find(group => group.id === 'lantern')?.epics.map(epic => epic.id).sort())
      .toEqual(['1201', '1205'])
    expect(resolved.warnings).toEqual([])
  },
)

it('handles conflicts, label lifecycle, title non-guessing, and malformed or failed inputs', async () => {
  const initial = {
    ...baseRegistry(),
    initiatives: [
      ...baseRegistry().initiatives,
      {
        id: 'manual-a',
        name: 'Manual A',
        purpose: '',
        icon: 'box',
        executive: false,
        product: false,
        labels: [],
        epicIds: ['4001'],
      },
      {
        id: 'manual-b',
        name: 'Manual B',
        purpose: '',
        icon: 'box',
        executive: false,
        product: false,
        labels: [],
        epicIds: ['4002'],
      },
      {
        id: 'labelled-existing',
        name: 'Existing Rule',
        purpose: '',
        icon: 'box',
        executive: false,
        product: false,
        labels: ['collection-existing'],
        epicIds: ['4003'],
      },
      {
        id: 'title-match-only',
        name: 'Harbor Signal',
        purpose: '',
        icon: 'box',
        executive: false,
        product: false,
        labels: [],
        epicIds: [],
      },
      {
        id: 'manual-mixed',
        name: 'Manual Mixed',
        purpose: '',
        icon: 'box',
        executive: false,
        product: false,
        labels: [],
        epicIds: ['4007', '4008'],
      },
    ],
  }
  const { path, pages, jira } = await setup(initial)

  // Malformed, empty, case-variant, task-only, and closed-epic labels must create nothing.
  pages.push({
    issues: [
      rawEpic('5001', ['', '   ', 'initiative-', 'initiative', 'initiative--bad', 'initiative-bad-', 'initiative-a_b',
        'Initiative-upper', 'INITIATIVE-upper', 'initiative-Mixed', 'unrelated-tag']),
      rawEpic('5002', ['initiative-closed-done'], 'Done'),
      rawEpic('5003', ['initiative-closed-canceled'], 'Canceled'),
      rawTask('5004', '5001', 'Queued', null, ['initiative-task-only']),
    ],
    isLast: true,
  })
  const baseline = await jira.executiveReport(true)
  expect(baseline.registryRevision).toBe('rev-initial')
  expect(baseline.initiatives).toHaveLength(7)

  // Duplicate tags, conflicts across manual groups, existing label rule, competing labels, title non-guessing.
  pages.push({
    issues: [
      rawEpic('4001', ['initiative-split-work']),
      rawEpic('4002', ['initiative-split-work']),
      rawEpic('4003', ['initiative-second-rule']),
      rawEpic('4004', ['initiative-alpha-path', 'initiative-beta-path']),
      rawEpic('4005', ['initiative-harbor-signal']),
      rawEpic('4006', ['initiative-dup-tag', 'initiative-dup-tag']),
      rawEpic('4007', ['initiative-mixed-one']),
      rawEpic('4008', ['initiative-mixed-two']),
      rawEpic('1201', ['initiative-lantern-compass']),
      rawEpic('1202', []),
      rawEpic('1205', ['initiative-lantern-compass']),
    ],
    isLast: true,
  })
  const next = await jira.executiveReport(true)
  // Compatible manual group 'lantern' adopted 'initiative-lantern-compass' and pulled in 1205 while keeping 1202.
  const lantern = next.initiatives.find(g => g.id === 'lantern')!
  expect(lantern.epics.map(e => e.id).sort()).toEqual(['1201', '1202', '1205'])
  expect(lantern.epics.find(e => e.id === '1202')?.mapping).toBe('explicit')
  expect(lantern.epics.find(e => e.id === '1205')?.mapping).toBe('label')

  // Harbor Signal was NOT guessed by title; a new group was created.
  expect(next.initiatives.filter(g => g.name === 'Harbor Signal')).toHaveLength(2)

  // Duplicate tag created one group with no conflict.
  expect(next.initiatives.find(g => g.name === 'Dup Tag')?.epics.map(e => e.id)).toEqual(['4006'])

  // Manual group with two different initiative labels across its mapped epics stays clean and flags both as conflict.
  expect(next.initiatives.find(g => g.id === 'manual-mixed')?.epics).toEqual([])

  // Competing assignments stay in Ungrouped with conflict reason and warnings.
  expect(next.ungrouped?.epics.filter(e => e.reason === 'conflict').map(e => e.id).sort()).toEqual([
    '4001', '4002', '4003', '4004', '4007', '4008',
  ])
  expect(next.warnings.filter(w => w.includes('Conflicting initiative assignments'))).toHaveLength(6)

  // Removing label keeps explicit mapping on 1201, unmaps 1205, never auto-deletes empty groups.
  pages.push({
    issues: [
      rawEpic('1201', []),
      rawEpic('1205', []),
    ],
    isLast: true,
  })
  const removed = await jira.executiveReport(true)
  const lanternAfter = removed.initiatives.find(g => g.id === 'lantern')!
  expect(lanternAfter.epics.map(e => ({ id: e.id, mapping: e.mapping }))).toEqual([
    { id: '1201', mapping: 'explicit' },
  ])
  expect(removed.ungrouped?.epics.find(e => e.id === '1205')?.reason).toBe('unmapped')
  expect(removed.initiatives.some(g => g.name === 'Dup Tag')).toBe(true)

  // Incomplete, failed, and wrong-project reads never mutate the registry.
  const bytesBeforeFailure = await readFile(path, 'utf8')
  pages.push({ issues: [rawEpic('6001', ['initiative-partial-only'])], isLast: false })
  expect((await jira.executiveReport(true)).stale).toBe(true)
  pages.push(503)
  expect((await jira.executiveReport(true)).stale).toBe(true)
  pages.push({ issues: [rawTask('6002', '99999', 'Queued', null, ['initiative-broken'])], isLast: true })
  expect((await jira.executiveReport(true)).stale).toBe(true)
  expect(await readFile(path, 'utf8')).toBe(bytesBeforeFailure)

  await writeFile(path, JSON.stringify({ ...baseRegistry(), projectId: 'other-project' }))
  const wrongProjectBytes = await readFile(path, 'utf8')
  pages.push({ issues: [rawEpic('6003', ['initiative-wrong-project'])], isLast: true })
  await expect(jira.executiveReport(true)).rejects.toThrow('different work project')
  expect(await readFile(path, 'utf8')).toBe(wrongProjectBytes)
})

it('updates whole-initiative selections while keeping partial, unrelated, and curated views bounded', async () => {
  const { root, pages, jira } = await setup()
  const baseUrl = await startServer(jira, root)
  const { solarEpics, solarTasks, mcgEpics } = sevenEpicFixture()
  pages.push({ issues: [...solarEpics, ...solarTasks, ...mcgEpics], isLast: true })

  const postView = (body: object) => fetch(`${baseUrl}/api/executive-views`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Tinstar-UI': '1', 'Tailscale-User-Login': 'owner' },
    body: JSON.stringify(body),
  }).then(r => r.json())

  // Initial load on Executive preset: newly discovered Solar Grid Planning is NOT in Executive or Product.
  const execPreset = await postView({ action: 'preset', name: 'Executive', present: false, refresh: true })
  expect(execPreset.data.report.initiatives.map((g: { id: string }) => g.id)).toEqual(['mcg'])

  const prodPreset = await postView({ action: 'preset', name: 'Product', present: false, refresh: false })
  expect(prodPreset.data.report.initiatives.map((g: { id: string }) => g.id)).toEqual(['mcg'])

  const allPreset = await postView({ action: 'preset', name: 'All initiatives', present: false, refresh: false })
  const solar = allPreset.data.report.initiatives.find((g: { name: string }) => g.name === 'Solar Grid Planning')
  expect(solar).toBeDefined()

  const editor = await postView({ action: 'editor' })
  expect(editor.data.catalog.some((g: { id: string }) => g.id === solar.id)).toBe(true)

  // Save a whole-initiative view, a partial view, and an unrelated view.
  const wholeView = (await postView({
    action: 'save',
    scope: { name: 'Solar Whole', groups: [{ id: solar.id, epics: 'all' }], depth: 'task', trend: true },
  })).data
  const partialView = (await postView({
    action: 'save',
    scope: { name: 'Solar Partial', groups: [{ id: solar.id, epics: ['1001', '1002'] }], depth: 'task', trend: true },
  })).data
  const unrelatedView = (await postView({
    action: 'save',
    scope: { name: 'MCG Only', groups: [{ id: 'mcg', epics: 'all' }], depth: 'task', trend: true },
  })).data

  // Add an 8th epic with the same label and 2 tasks.
  pages.push({
    issues: [
      ...solarEpics,
      ...solarTasks,
      ...mcgEpics,
      rawEpic('1008', ['initiative-solar-grid-planning'], 'In Progress', 'Solar Epic 8'),
      rawTask('2021', '1008', 'In Progress'),
      rawTask('2022', '1008', 'Queued'),
    ],
    isLast: true,
  })

  const wholeAfter = (await postView({ action: 'open', id: wholeView.id, present: false, refresh: true })).data.report
  expect(wholeAfter.initiatives[0].epics).toHaveLength(8)
  expect(wholeAfter.initiatives[0].metrics.total).toBe(22)

  const partialAfter = (await postView({ action: 'open', id: partialView.id, present: false, refresh: false })).data.report
  expect(partialAfter.initiatives[0].epics).toHaveLength(2)
  expect(partialAfter.initiatives[0].metrics.total).toBe(6)

  const unrelatedAfter = (await postView({ action: 'open', id: unrelatedView.id, present: false, refresh: false })).data.report
  expect(unrelatedAfter.initiatives.map((g: { id: string }) => g.id)).toEqual(['mcg'])
})
