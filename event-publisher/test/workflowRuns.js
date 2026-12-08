import { deepEqual, equal, match, ok, throws } from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { githubReader } from '../github.js'
import { publishPage } from '../jetstream.js'
import { jiraConfig, jiraWorkflowWaits } from '../jira.js'
import { createHash } from 'node:crypto'
import { Journal } from '../journal.js'
import { workflowRunObserver, workflowRunsConfig, workflowRunSource } from '../workflowRuns.js'

const repository = 'example/application'
const path = '.github/workflows/deploy.yml'
const prefix = 'tinstar.coordinator.workflow.' + createHash('sha256').update(repository).digest('hex')
const release = '.github/workflows/release.yml'
const completed = (id, updated_at, run_attempt = 1) => ({
  id, run_attempt, status: 'completed', conclusion: 'success', head_sha: 'a'.repeat(40),
  path: path + '@refs/heads/trunk', repository: { full_name: repository }, updated_at,
})

test('workflow catch-up resumes bounded pages and retries attempts independently after restart', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'workflow-state-example-'))
  const db = join(dir, 'journal.sqlite')
  let journal = new Journal(db)
  t.after(async () => {
    journal.close()
    await rm(dir, { recursive: true, force: true })
  })
  const workflows = workflowRunsConfig([{ repository, path }, { repository, path: release }], [repository])
  const sources = workflows.map(workflowRunSource)
  const [source] = sources
  journal.registerSources(sources)
  const initial = '2026-01-02T03:00:00.000Z'
  const updated = '2026-01-02T03:04:05.000Z'
  const old = completed(39, '2026-01-01T00:00:00Z')
  const olderRelease = { ...old, id: 38, path: release }
  let now = new Date(initial)
  let runs = [completed(40, old.updated_at)]
  let unavailableAttempt = false
  let census = 0
  const requested = []
  const reader = githubReader({ now: () => now, get: async endpoint => {
    requested.push(endpoint)
    const page = Number(new URL(endpoint, 'https://example.test').searchParams.get('page'))
    const status = unavailableAttempt && endpoint.endsWith('/900/attempts/1') ? 503 : 200
    const listed = endpoint.includes('/release.yml/') ? [olderRelease] : runs
    return { status, headers: new Map([['x-ratelimit-remaining', '4000']]),
      body: JSON.stringify(page ? { workflow_runs: listed.slice((page - 1) * 100, page * 100) } :
        endpoint.endsWith('/38/attempts/1') ? olderRelease :
          endpoint.endsWith('/39/attempts/1') ? old : completed(900, updated)) }
  } })
  const options = { now: () => now, activeWaits: async () => {
    census++
    return [prefix + '.39.1', prefix + '.39.1', prefix + '.38.1']
  } }
  const signal = new AbortController().signal
  const observe = () => workflowRunObserver(workflows, reader, options)(journal, signal)
  equal(await observe(), true)
  equal(journal.providerWatermark(source.source_id), initial)
  equal(census, 1)
  equal(requested.filter(url => url.endsWith('/39/attempts/1')).length, 1)
  equal(journal.providerEvidence(sources[1].source_id, `${repository}:38:1`).updatedAt, old.updated_at)
  equal(journal.providerEvidence(source.source_id, `${repository}:38:1`), null)

  now = new Date('2026-01-02T03:05:30.000Z')
  runs = [completed(900, updated, 2), ...Array.from({ length: 203 }, (_, i) => completed(i + 100, updated)), ...runs]
  unavailableAttempt = true
  requested.length = 0
  equal(await observe(), false)
  equal(requested.filter(url => url.includes('/deploy.yml/')).length, 2)
  equal(journal.providerWatermark(source.source_id), initial)
  match(journal.sources().find(entry => entry.source_id === source.source_id).reason, /historical workflow attempt/)
  journal.close()
  journal = new Journal(db)

  now = new Date('2026-01-02T03:06:30.000Z')
  requested.length = 0
  equal(await observe(), false)
  deepEqual(requested.filter(url => url.includes('/deploy.yml/')), [
    `repos/${repository}/actions/workflows/deploy.yml/runs?per_page=100&page=3`,
  ])
  equal(journal.providerWatermark(source.source_id), '2026-01-02T03:05:30.000Z')
  ok(journal.providerEvidence(source.source_id, `${repository}:302:1`))
  equal(journal.providerEvidence(source.source_id, `${repository}:900:1`), null)

  now = new Date('2026-01-02T03:07:30.000Z')
  unavailableAttempt = false
  equal(await observe(), true)
  ok(journal.providerEvidence(source.source_id, `${repository}:900:1`))
  const frames = new Map()
  const relay = { name: 'private-example', stream: 'TINSTAR_WORKFLOW_STATES', kind: 'workflow-state' }
  const shared = { name: 'shared-example', stream: 'EXAMPLE_STATES', kind: 'state', subjectPrefixes: ['tinstar.state'] }
  const publish = async (config, js) => {
    let sequence = journal.registerRelay(config)
    while (sequence < journal.tail()) sequence = await publishPage(journal, config, js, sequence, signal)
  }
  await publish(shared, { publish: async () => { throw new Error('workflow state reached the shared relay') } })
  await publish(relay, { publish: async (topic, bytes) => frames.set(topic, JSON.parse(bytes)) })
  equal(frames.size, 207)
  const topic = prefix + '.39.1'
  const frame = frames.get(topic)
  deepEqual(frame, {
    schema: 'tinstar.state.v1', kind: 'state', event_id: frame.event_id, topic,
    source_id: 'github:workflow-completion', observed_at: now.toISOString(),
    fresh_until: '2026-01-02T03:10:30.000Z', state: { conclusion: 'success' },
  })
  deepEqual(frames.get(prefix + '.302.1').state, { conclusion: 'success' })
  ok(!frames.has(prefix + '.40.1'))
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
