import { deepEqual, equal, match, throws } from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { githubReader } from '../github.js'
import { publishPage } from '../jetstream.js'
import { jiraConfig, jiraWorkflowWaits } from '../jira.js'
import { Journal } from '../journal.js'
import { workflowRunObserver, workflowRunsConfig, workflowRunSource } from '../workflowRuns.js'

const repository = 'example/application'
const path = '.github/workflows/deploy.yml'
const prefix = 'tinstar.state.github.workflow.' + Buffer.from(repository).toString('base64url')
const revision = 'a'.repeat(40)
const completed = (id, updated_at, run_attempt = 1) => ({
  id, run_attempt, status: 'completed', conclusion: 'success', head_sha: revision,
  path: path + '@refs/heads/trunk', repository: { full_name: repository }, updated_at,
})

test('workflow catch-up survives an interrupted burst and rechecks an older exact wait attempt', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'workflow-state-example-'))
  const db = join(dir, 'journal.sqlite')
  let journal = new Journal(db)
  t.after(async () => {
    journal.close()
    await rm(dir, { recursive: true, force: true })
  })
  const [workflow] = workflowRunsConfig([{ repository, path }], [repository])
  const source = workflowRunSource(workflow)
  journal.registerSources([source])
  const initial = '2026-01-02T03:00:00.000Z'
  const updated = '2026-01-02T03:04:05.000Z'
  const old = completed(39, '2026-01-01T00:00:00Z')
  let now = new Date(initial)
  let runs = [completed(40, old.updated_at, 2)]
  let secondPageUnavailable = false
  const requested = []
  const reader = githubReader({ now: () => now, get: async endpoint => {
    requested.push(endpoint)
    const page = Number(new URL(endpoint, 'https://example.test').searchParams.get('page'))
    const status = page === 2 && secondPageUnavailable ? 503 : 200
    return { status, headers: new Map([['x-ratelimit-remaining', '4000']]),
      body: JSON.stringify(page ? { workflow_runs: runs.slice((page - 1) * 100, page * 100) } :
        endpoint.endsWith('/40/attempts/1') ? completed(40, old.updated_at) : old) }
  } })
  const options = { now: () => now, activeWaits: async () => [prefix + '.39.1', 'tinstar.state.release.example.prod'] }
  const signal = new AbortController().signal
  equal(await workflowRunObserver(workflow, reader, options)(journal, signal), true)
  equal(journal.providerWatermark(source.source_id), initial)

  now = new Date('2026-01-02T03:05:30.000Z')
  runs = [...Array.from({ length: 103 }, (_, index) => completed(index + 100, updated)).reverse(), ...runs]
  secondPageUnavailable = true
  equal(await workflowRunObserver(workflow, reader, options)(journal, signal), false)
  equal(journal.providerWatermark(source.source_id), initial)
  match(journal.sources()[0].reason, /HTTP 503/)
  journal.close()
  journal = new Journal(db)

  now = new Date('2026-01-02T03:06:30.000Z')
  requested.length = 0
  secondPageUnavailable = false
  equal(await workflowRunObserver(workflow, reader, options)(journal, signal), true)
  equal(journal.providerWatermark(source.source_id), now.toISOString())
  deepEqual(requested, [
    `repos/${repository}/actions/workflows/deploy.yml/runs?per_page=100&page=1`,
    `repos/${repository}/actions/workflows/deploy.yml/runs?per_page=100&page=2`,
    `repos/${repository}/actions/runs/39/attempts/1`,
  ])
  const frames = new Map()
  const relay = { name: 'state-example', stream: 'EXAMPLE_STATES', kind: 'state', subjectPrefixes: ['tinstar.state.github.workflow'] }
  const js = { publish: async (topic, bytes) => frames.set(topic, JSON.parse(bytes)) }
  let sequence = journal.registerRelay(relay)
  while (sequence < journal.tail()) sequence = await publishPage(journal, relay, js, sequence, signal)
  equal(frames.size, 106)
  for (const id of [39, ...Array.from({ length: 103 }, (_, index) => index + 100)]) {
    const frame = frames.get(`${prefix}.${id}.1`)
    equal(frame.observed_at, now.toISOString())
    deepEqual(frame.state, { status: 'completed', conclusion: 'success', revision, runId: id, attempt: 1 })
  }
  equal(frames.get(prefix + '.40.2').state.attempt, 2)
})

test('workflow publication requires explicit repository approval', () => {
  deepEqual(workflowRunsConfig(), [])
  throws(() => workflowRunsConfig([{ repository, path }]), /approved github.workflowRepositories/)
  throws(() => workflowRunsConfig([{ repository, path }], ['example/other']), /approved github.workflowRepositories/)
})

test('Jira active workflow wait census follows cursors and selects exact attempts', async () => {
  const fields = { owner: 'customfield_11', decisions: 'customfield_12', blockerType: 'customfield_13',
    blockerTarget: 'customfield_14', blockerCondition: 'customfield_15' }
  const jira = jiraConfig({ site: 'https://example.atlassian.net', cloudId: '11111111-2222-4333-8444-555555555555',
    projectId: '12345', fields })
  const issue = topic => ({ fields: { project: { id: '12345' }, [fields.blockerTarget]: topic } })
  const response = (issues, isLast, nextPageToken) => Response.json({ issues, isLast, nextPageToken })
  const cursors = []
  const topics = await jiraWorkflowWaits(jira, 'fixture', new AbortController().signal, async (_url, { body }) => {
    const { nextPageToken, jql } = JSON.parse(body)
    cursors.push(nextPageToken)
    match(jql, /project = 12345 AND status = "Waiting For" AND cf\[13\] = "Event"/)
    return nextPageToken
      ? response([issue(prefix + '.40.2'), issue(prefix + '.40.2.extra')], true)
      : response([issue('tinstar.state.release.example.prod'), issue(prefix + '.39.1')], false, 'next')
  })
  deepEqual(cursors, [undefined, 'next'])
  deepEqual([...topics], [prefix + '.39.1', prefix + '.40.2'])
})
