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
import {
  workflowDeploymentSource,
  workflowDeploymentTopic,
  workflowRunObserver, workflowScanSource,
  workflowRunsConfig,
  workflowRunSource,
  workflowRunSources,
} from '../workflowRuns.js'

const repository = 'example/application'
const path = '.github/workflows/deploy.yml'
const digest = value => createHash('sha256').update(value).digest('hex')
const prefix = 'tinstar.coordinator.workflow.' + digest(repository)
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
  journal.registerSources([...sources, workflowScanSource])
  const initial = '2026-01-02T02:00:00.000Z'
  const updated = '2026-01-02T03:04:05.000Z'
  const old = { ...completed(39, '2026-01-01T00:00:00Z'), name: 'Evening checks' }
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
  runs[1].name = path
  runs[2].name = runs[2].head_sha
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
    `repos/${repository}/actions/workflows/deploy.yml/runs?per_page=100&page=1`,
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
  equal(frames.size, 208)
  const topic = prefix + '.39.1'
  const frame = frames.get(topic)
  deepEqual(frame, {
    schema: 'tinstar.state.v1', kind: 'state', event_id: frame.event_id, topic,
    source_id: 'github:workflow-completion', observed_at: now.toISOString(),
    fresh_until: '2026-01-02T03:10:30.000Z', state: { conclusion: 'success' },
    evidence: { source_reference: { workflow: 'Evening checks', repository: 'application' } },
  })
  deepEqual(frames.get(prefix + '.302.1').state, { conclusion: 'success' })
  for (const id of [100, 101, 302]) {
    deepEqual(frames.get(`${prefix}.${id}.1`).evidence, {
      source_reference: { workflow: 'deploy', repository: 'application' },
    })
  }
  ok(!frames.has(prefix + '.40.1'))
})

test('workflow publication requires explicit repository approval', () => {
  deepEqual(workflowRunsConfig(), [])
  throws(() => workflowRunsConfig([{ repository, path }]), /approved github.workflowRepositories/)
  throws(() => workflowRunsConfig([{ repository, path }], ['example/other']), /approved github.workflowRepositories/)
  throws(() => workflowRunsConfig([{ repository, path, latestOnBranch: '' }], [repository]), /latestOnBranch/)
  throws(() => workflowRunsConfig([{ repository, path, latestOnBranch: ' main' }], [repository]), /latestOnBranch/)
  const withoutFlag = workflowRunsConfig([{ repository, path }], [repository])
  deepEqual(withoutFlag, [{ repository, path }])
  equal(workflowRunSources(withoutFlag[0]).length, 1)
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

test('configuration and observer reject conflicting branches in either order', () => {
  const main = { repository, path, latestOnBranch: 'main' }
  for (const other of [{ repository, path }, { repository: repository.toUpperCase(), path, latestOnBranch: 'dev' }]) {
    for (const entries of [[main, other], [other, main]]) {
      throws(() => workflowRunsConfig(entries, [repository]), /conflicting latestOnBranch/)
      throws(() => workflowRunObserver(entries, {}), /conflicting latestOnBranch/)
    }
  }
  deepEqual(workflowRunsConfig([main, main], [repository]), [main])
})

test('latestOnBranch relays only the latest successful revision through the private workflow stream', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'workflow-deploy-state-'))
  const db = join(dir, 'journal.sqlite')
  const journal = new Journal(db)
  t.after(async () => {
    journal.close()
    await rm(dir, { recursive: true, force: true })
  })
  const servicePath = '.github/workflows/service-deploy.yml'
  const workflows = workflowRunsConfig([{ repository, path: servicePath, latestOnBranch: 'main' }], [repository])
  const sources = workflows.flatMap(workflowRunSources)
  equal(sources.length, 2)
  const deploySource = workflowDeploymentSource(workflows[0])
  const expectedTopic = workflowDeploymentTopic(workflows[0])
  equal(expectedTopic, [prefix, digest(servicePath), digest('main')].join('.'))
  journal.registerSources([...sources, workflowScanSource])

  const sha1 = '1'.repeat(40)
  const sha2 = '2'.repeat(40)
  let now = new Date('2026-01-02T12:00:00.000Z')
  let branchRuns = []
  let etag = '"v1"'
  let statusOverride = null
  const requested = []

  const reader = githubReader({ now: () => now, get: async (endpoint, ifNoneMatch) => {
    requested.push({ endpoint, ifNoneMatch })
    if (endpoint.includes('branch=main')) {
      if (statusOverride) return { status: statusOverride, headers: new Map([['x-ratelimit-remaining', '4000']]), body: '{}' }
      if (ifNoneMatch && ifNoneMatch === etag) {
        return { status: 304, headers: new Map([['x-ratelimit-remaining', '4000']]), body: '' }
      }
      return { status: 200, headers: new Map([['x-ratelimit-remaining', '4000'], ['etag', etag]]),
        body: JSON.stringify({ workflow_runs: branchRuns }) }
    }
    return { status: 200, headers: new Map([['x-ratelimit-remaining', '4000']]),
      body: JSON.stringify({ workflow_runs: [] }) }
  } })

  const signal = new AbortController().signal
  const observe = workflowRunObserver(workflows, reader, { now: () => now, activeWaits: async () => [] })

  // Empty completed runs on main keeps source healthy without publishing state.
  equal(await observe(journal, signal), true)
  equal(journal.sources().find(s => s.source_id === deploySource.source_id).health, 'ok')
  equal(journal.events({ type: 'workflow' }).length, 0)

  // Picks the latest completed run by updated_at even when an older run precedes it or a run is in progress.
  now = new Date('2026-01-02T12:01:00.000Z')
  etag = '"v2"'
  branchRuns = [
    { id: 102, run_attempt: 1, status: 'in_progress', conclusion: null, head_branch: 'main',
      head_sha: 'ABCd'.repeat(10), path: `${servicePath}@refs/heads/main`,
      repository: { full_name: repository }, updated_at: '2026-01-02T12:00:50Z' },
    { id: 101, run_attempt: 1, status: 'completed', conclusion: 'success', head_branch: 'main',
      head_sha: sha1, path: `${servicePath}@refs/heads/main`,
      repository: { full_name: repository }, updated_at: '2026-01-02T10:00:00Z' },
    { id: 100, run_attempt: 2, status: 'completed', conclusion: 'success', head_branch: 'main',
      head_sha: sha2, path: servicePath,
      repository: { full_name: repository }, updated_at: '2026-01-02T11:30:00Z' },
  ]
  equal(await observe(journal, signal), true)
  const firstEvent = journal.events({ type: 'workflow' }).at(-1)
  equal(firstEvent.stateObservation.topic, expectedTopic)
  deepEqual(firstEvent.stateObservation.state, {
    conclusion: 'success',
    revision: sha2,
    runId: 100,
    attempt: 2,
    completedAt: '2026-01-02T11:30:00Z',
  })
  equal(firstEvent.stateObservation.fresh_until, '2026-01-02T12:04:00.000Z')

  // Subsequent poll with 304 reaffirms freshness for the same run.
  now = new Date('2026-01-02T12:02:00.000Z')
  equal(await observe(journal, signal), true)
  ok(requested.some(r => r.endpoint.includes('branch=main&status=success') && r.ifNoneMatch === '"v2"'))
  const reaffirmed = journal.events({ type: 'workflow' }).at(-1)
  equal(reaffirmed.stateObservation.fresh_until, '2026-01-02T12:05:00.000Z')
  deepEqual(reaffirmed.stateObservation.state, firstEvent.stateObservation.state)

  // Newer completed run updates revision on the same stable topic.
  now = new Date('2026-01-02T12:03:00.000Z')
  etag = '"v3"'
  branchRuns = [
    { id: 102, run_attempt: 1, status: 'completed', conclusion: 'success', head_branch: 'main',
      name: 'Preview rollout', head_sha: 'ABCd'.repeat(10), path: `${servicePath}@refs/heads/main`,
      repository: { full_name: repository }, updated_at: '2026-01-02T12:02:30Z' },
  ]
  equal(await observe(journal, signal), true)
  const updatedEvent = journal.events({ type: 'workflow' }).at(-1)
  equal(updatedEvent.stateObservation.topic, expectedTopic)
  equal(updatedEvent.stateObservation.state.revision, 'ABCd'.repeat(10))
  equal(updatedEvent.stateObservation.state.runId, 102)

  for (const [index, conclusion] of ['failure', 'cancelled', 'skipped', 'timed_out'].entries()) {
    now = new Date(now.getTime() + 1000)
    etag = `"unsuccessful-${index}"`
    branchRuns.unshift({ ...branchRuns[0], id: 110 + index, conclusion, head_sha: sha1, updated_at: now.toISOString() })
    equal(await observe(journal, signal), true)
    deepEqual(journal.events({ type: 'workflow' }).at(-1).stateObservation.state, updatedEvent.stateObservation.state)
  }

  // Older run response cannot regress state; source reports unavailable.
  now = new Date('2026-01-02T12:04:00.000Z')
  etag = '"v4"'
  branchRuns = [
    { id: 101, run_attempt: 1, status: 'completed', conclusion: 'success', head_branch: 'main',
      head_sha: sha1, path: servicePath,
      repository: { full_name: repository }, updated_at: '2026-01-02T10:00:00Z' },
  ]
  equal(await observe(journal, signal), false)
  match(journal.sources().find(s => s.source_id === deploySource.source_id).reason, /predates prior observation/)

  // Wrong branch response is rejected as unverified.
  now = new Date('2026-01-02T12:05:00.000Z')
  etag = '"v5"'
  branchRuns = [
    { id: 103, run_attempt: 1, status: 'completed', conclusion: 'success', head_branch: 'other',
      head_sha: sha1, path: servicePath,
      repository: { full_name: repository }, updated_at: '2026-01-02T12:04:30Z' },
  ]
  equal(await observe(journal, signal), false)
  match(journal.sources().find(s => s.source_id === deploySource.source_id).reason, /unverified workflow run/)

  // Failed GitHub read marks deployment source unavailable without emitting state.
  now = new Date('2026-01-02T12:06:00.000Z')
  statusOverride = 503
  equal(await observe(journal, signal), false)
  match(journal.sources().find(s => s.source_id === deploySource.source_id).reason, /HTTP 503/)
  statusOverride = null

  const stateFrames = []
  const workflowFrames = []
  const stateRelay = { name: 'state-deploy', stream: 'TINSTAR_STATES', kind: 'state',
    subjectPrefixes: ['tinstar.state'] }
  const workflowRelay = { name: 'private-wf', stream: 'TINSTAR_WORKFLOW_STATES', kind: 'workflow-state' }
  const publishAll = async (relayConfig, target) => {
    let seq = journal.registerRelay(relayConfig)
    while (seq < journal.tail()) {
      seq = await publishPage(journal, relayConfig, { publish: async (topic, bytes) => target.push({ topic, frame: JSON.parse(bytes) }) }, seq, signal)
    }
  }
  await publishAll(stateRelay, stateFrames)
  await publishAll(workflowRelay, workflowFrames)
  deepEqual(stateFrames, [])
  const deployments = workflowFrames.filter(({ topic }) => topic === expectedTopic)
  equal(deployments.length, 1)
  const [{ topic, frame }] = deployments
  equal(topic, expectedTopic)
  deepEqual(frame, {
    schema: 'tinstar.state.v1', kind: 'state', event_id: journal.events({ type: 'workflow' }).at(-1).event_id,
    topic, source_id: 'github:workflow-deployment', observed_at: '2026-01-02T12:03:04.000Z',
    fresh_until: '2026-01-02T12:06:04.000Z', state: { revision: digest('abcd'.repeat(10)) },
    evidence: { source_reference: { workflow: 'Preview rollout', repository: 'application' } },
  })
  for (const secret of [repository, servicePath, 'main', 'abcd'.repeat(10)]) {
    ok(!JSON.stringify(frame).toLowerCase().includes(secret))
  }
})

test('latestOnBranch publishes the newest successful rerun on page two across polls', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'workflow-deploy-pages-'))
  const journal = new Journal(join(dir, 'journal.sqlite'))
  t.after(async () => {
    journal.close()
    await rm(dir, { recursive: true, force: true })
  })
  const workflow = { repository, path, latestOnBranch: 'trunk' }
  journal.registerSources([...workflowRunSources(workflow), workflowScanSource])
  const runs = Array.from({ length: 100 }, (_, index) => ({
    ...completed(101 - index, '2026-01-02T11:00:00Z'), head_branch: 'trunk',
  }))
  const rerun = { ...completed(1, '2026-01-02T11:59:00Z', 2), head_branch: 'trunk', head_sha: 'b'.repeat(40) }
  runs.push(rerun)
  let now = new Date('2026-01-02T12:00:00Z')
  const reader = githubReader({ now: () => now, get: async (endpoint, ifNoneMatch) => {
    const params = new URL(endpoint, 'https://example.test').searchParams
    const page = Number(params.get('page') ?? 1)
    const headers = new Map([['x-ratelimit-remaining', '4000'], ['etag', '"' + page + '"']])
    if (ifNoneMatch === headers.get('etag')) return { status: 304, headers, body: '' }
    const body = endpoint.endsWith('/1/attempts/1') ? completed(1, '2026-01-01T00:00:00Z') :
      { total_count: runs.length, workflow_runs: runs.slice((page - 1) * 100, page * 100) }
    return { status: 200, headers, body: JSON.stringify(body) }
  } })
  const observe = workflowRunObserver([workflow], reader, { now: () => now, activeWaits: async () => [] })
  const signal = new AbortController().signal
  const revisions = []
  for (let poll = 0; poll < 2; poll++) {
    equal(await observe(journal, signal), true)
    const { source_id } = workflowDeploymentSource(workflow)
    revisions.push(journal.providerEvidence(source_id, source_id).source_reference.head_sha)
    now = new Date(now.getTime() + 60000)
  }
  deepEqual(revisions, [rerun.head_sha, rerun.head_sha])
})

test('checks completed in the same millisecond publish distinct scan reports', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'workflow-collision-'))
  const journal = new Journal(join(dir, 'journal.sqlite'))
  t.after(async () => {
    journal.close()
    await rm(dir, { recursive: true, force: true })
  })
  journal.registerSources([workflowScanSource])
  const at = '2026-01-02T12:00:00.000Z'
  const topic = 'tinstar.coordinator.workflow.scan'
  for (const health of ['ok', 'ok', 'unavailable']) {
    journal.recordWorkflowHealth(workflowScanSource, topic, at, health, health === 'ok' ? null : 'Read failed')
  }
  const relay = { name: 'scan', stream: 'TINSTAR_WORKFLOW_STATES', kind: 'workflow-state' }
  const frames = []
  await publishPage(journal, relay, { publish: async (_, bytes) => frames.push(JSON.parse(bytes)) },
    journal.registerRelay(relay), new AbortController().signal)
  equal(new Set(frames.map(frame => frame.event_id)).size, 3)
  deepEqual(frames.map(frame => [frame.observed_at, frame.state.health]), [[at, 'ok'], [at, 'ok'], [at, 'unavailable']])
})

test('quiet scans renew health, report failures and respect GitHub backoff without extra reads', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'workflow-health-'))
  const journal = new Journal(join(dir, 'journal.sqlite'))
  t.after(async () => {
    journal.close()
    await rm(dir, { recursive: true, force: true })
  })
  const workflows = [{ repository, path }, { repository: 'example/another', path }]
  journal.registerSources([...workflows.map(workflowRunSource), workflowScanSource])
  let time = Date.parse('2026-01-02T12:00:00Z')
  const now = () => new Date(time)
  let calls = 0
  let status = 200
  const reader = githubReader({ now, get: async endpoint => {
    calls++
    if (status === 503 && endpoint.includes('another')) throw new Error('private details')
    return { status: status === 429 ? 429 : 200,
      headers: new Map([['x-ratelimit-remaining', '4000'], ['retry-after', status === 429 ? '180' : '0']]),
      body: '{"workflow_runs":[]}' }
  } })
  const observe = workflowRunObserver(workflows, reader, { now, activeWaits: async () => [] })
  const signal = new AbortController().signal
  const poll = async () => {
    await observe(journal, signal)
    time += 60_000
  }
  await poll()
  await poll()
  equal(journal.tail(), 2)
  await poll()
  equal(journal.tail(), 3)
  status = 503
  await poll()
  status = 429
  await poll()
  await poll()
  equal(calls, 9)
  const relay = { name: 'scan', stream: 'TINSTAR_WORKFLOW_STATES', kind: 'workflow-state' }
  const frames = []
  await publishPage(journal, relay, { publish: async (_, bytes) => frames.push(JSON.parse(bytes)) },
    journal.registerRelay(relay), signal)
  deepEqual(frames.map(frame => frame.state), [
    { health: 'ok' }, { health: 'ok' }, { health: 'ok' },
    { health: 'partial', reason: 'Could not read all CI runs' },
    { health: 'unavailable', reason: 'GitHub rate limit delayed CI checks' },
    { health: 'unavailable', reason: 'GitHub rate limit delayed CI checks' },
  ])
  equal(frames[0].topic, 'tinstar.coordinator.workflow.scan')
  equal(frames[0].source_id, 'github:workflow-completion')
  equal(frames[0].observed_at, '2026-01-02T12:00:00.000Z')
  equal(frames[0].fresh_until, '2026-01-02T12:03:00.000Z')
  equal(frames[1].observed_at, '2026-01-02T12:01:00.000Z')
})

async function runLists(t, size, count = 1) {
  const dir = await mkdtemp(join(tmpdir(), 'workflow-lists-'))
  const journal = new Journal(join(dir, 'journal.sqlite'))
  t.after(async () => {
    journal.close()
    await rm(dir, { recursive: true, force: true })
  })
  const workflows = Array.from({ length: count }, (_, i) => ({
    repository, path: `.github/workflows/build-${i}.yml`, latestOnBranch: 'trunk',
  }))
  journal.registerSources([...workflows.flatMap(workflowRunSources), workflowScanSource])
  let time = Date.parse('2026-02-10T12:00:00Z')
  const now = () => new Date(time)
  const old = '2026-02-09T12:00:00Z'
  const run = (id, updated = now().toISOString()) => ({
    ...completed(id, updated), head_branch: 'trunk', created_at: updated,
  })
  const lists = new Map(workflows.map(({ path }, i) => [path,
    Array.from({ length: size }, (_, j) => run(i * 10000 + size - j, old))]))
  const runs = lists.get(workflows[0].path)
  const requests = []
  const counted = []
  const reader = githubReader({ now, get: async (endpoint, mark) => {
    const { pathname, searchParams } = new URL(endpoint, 'https://example.test')
    const headers = new Map([['x-ratelimit-remaining', '4000']])
    if (pathname.includes('/attempts/')) {
      return { status: 200, headers, body: JSON.stringify({ ...run(Number(pathname.split('/').at(-3)), old), path: workflows[0].path }) }
    }
    const path = '.github/workflows/' + pathname.split('/').at(-2)
    const list = lists.get(path)
    const page = Number(searchParams.get('page'))
    const key = (searchParams.has('branch') ? 'branch' : 'runs') + page
    requests.push(key)
    if (key === fixture.fail) return { status: fixture.status, headers, body: '' }
    if (key === fixture.stop) fixture.controller.abort()
    const body = JSON.stringify({ total_count: list.length,
      workflow_runs: list.slice((page - 1) * 100, page * 100).map(run => ({ ...run, path })) })
    const etag = digest(body)
    headers.set('etag', etag)
    if (mark === etag) return { status: 304, headers, body: '' }
    counted.push(key)
    return { status: 200, headers, body }
  } })
  const observer = () => workflowRunObserver(workflows, reader, { now, activeWaits: async () => [] })
  let observe = observer()
  const source = workflowDeploymentSource(workflows[0]).source_id
  const fixture = {
    runs, run, requests, counted,
    latest: () => journal.providerEvidence(source, source).source_reference.workflow_run_id,
    completions: () => journal.events({ type: 'workflow', limit: 1000 })
      .map(event => event.stateObservation.topic).filter(topic => /\.\d+\.\d+$/.test(topic)),
    restart: () => { observe = observer() },
    async poll(minutes = 1) {
      time += minutes * 60_000
      requests.length = counted.length = 0
      fixture.controller = new AbortController()
      return observe(journal, fixture.controller.signal)
    },
  }
  return fixture
}

test('unchanged pages cost no calls and a cold observer reuses journaled completions', async t => {
  const f = await runLists(t, 1)
  await f.poll()
  await f.poll()
  deepEqual(f.counted, [])
  f.runs.unshift(f.run(2))
  await f.poll()
  f.restart()
  await f.poll()
  deepEqual(f.completions(), [prefix + '.2.1'])
  equal(f.latest(), 2)
})

test('restart finds the newest success on page two even when all runs are old', async t => {
  const f = await runLists(t, 201)
  for (const run of f.runs) run.created_at = run.updated_at = '2025-12-01T00:00:00Z'
  await f.poll()
  Object.assign(f.runs[100], { run_attempt: 2, updated_at: '2025-12-15T00:00:00Z' })
  f.restart()
  equal(await f.poll(), true)
  deepEqual(f.requests, ['runs1', 'runs3', 'branch1', 'branch2', 'branch3'])
  equal(f.latest(), 101)
  await f.poll(60)
  deepEqual(f.requests, ['runs1', 'branch1', 'branch2', 'branch3'])
})

test('a page-two completion during a 40-day outage is published once', async t => {
  const f = await runLists(t, 101)
  const pending = f.runs[100]
  Object.assign(pending, { status: 'in_progress', conclusion: null })
  await f.poll()
  Object.assign(pending, { status: 'completed', conclusion: 'success', updated_at: '2026-02-11T12:00:00Z' })
  f.restart()
  equal(await f.poll(40 * 24 * 60), true)
  deepEqual(f.completions(), [prefix + '.1.1'])
  await f.poll(60)
  deepEqual(f.completions(), [prefix + '.1.1'])
})

test('one merge across 20 workflows with five pages each over 60 rounds', async t => {
  const f = await runLists(t, 401, 20)
  for (let tick = 0; tick < 3; tick++) equal(await f.poll(), true)
  f.runs.unshift(f.run(402))
  let counted = 0
  for (let tick = 0; tick < 60; tick++) {
    equal(await f.poll(), true)
    counted += f.counted.length
    equal(f.requests.filter(key => key === 'branch2').length, tick === 57 ? 20 : 0)
    if (tick === 0) equal(f.latest(), 402)
  }
  t.diagnostic(`60 rounds after one merge counted ${counted} calls`)
  equal(counted, 10)
  deepEqual(f.completions(), [prefix + '.402.1'])
})

test('new runs spanning multiple pages include a later completion beyond the first page', async t => {
  const f = await runLists(t, 101)
  await f.poll()
  f.runs.unshift(...Array.from({ length: 205 }, (_, i) => f.run(306 - i)))
  f.runs[201].updated_at = '2026-02-10T12:01:30Z'
  await f.poll()
  deepEqual(f.requests, ['runs1', 'runs2', 'runs3', 'branch1', 'branch2', 'branch3'])
  equal(f.latest(), 105)
  await f.poll()
  await f.poll()
  equal(f.latest(), 105)
  deepEqual(f.completions().sort(), f.runs.slice(0, 205).map(run => `${prefix}.${run.id}.1`).sort())
})

for (const interruption of [503, 429, 'abort']) {
  test(`hourly pass retries after ${interruption} and finds the page three rerun once`, async t => {
    const f = await runLists(t, 401)
    for (const run of f.runs.slice(300)) run.created_at = '2026-01-01T00:00:00Z'
    await f.poll()
    deepEqual(f.requests.slice(2), ['branch1', 'branch2', 'branch3', 'branch4', 'branch5'])
    Object.assign(f.runs[200], { run_attempt: 2, updated_at: '2026-02-10T12:01:30Z' })
    await f.poll()
    equal(f.latest(), 401)
    deepEqual(f.requests, ['runs1', 'runs3', 'runs4', 'branch1'])
    if (interruption === 'abort') f.stop = 'branch2'
    else {
      f.fail = 'branch2'
      f.status = interruption
    }
    equal(await f.poll(59), false)
    equal(f.latest(), 401)
    f.stop = f.fail = null
    equal(await f.poll(interruption === 429 ? 5 : 1), true)
    deepEqual(f.requests.slice(-5), ['branch1', 'branch2', 'branch3', 'branch4', 'branch5'])
    equal(f.latest(), 201)
    await f.poll()
    equal(f.latest(), 201)
    deepEqual(f.completions(), [prefix + '.201.2'])
  })
}

test('new completions arrive during a long sweep and restart resumes its saved page', async t => {
  const f = await runLists(t, 601)
  Object.assign(f.runs[450], { updated_at: '2026-02-10T12:01:00Z' })
  await f.poll()
  f.runs.unshift(f.run(602))
  await f.poll()
  deepEqual(f.requests, ['runs1', 'runs3', 'runs4', 'branch1'])
  deepEqual(f.completions(), [prefix + '.602.1'])
  f.restart()
  await f.poll()
  deepEqual(f.requests.slice(0, 3), ['runs1', 'runs5', 'runs6'])
  await f.poll()
  await f.poll()
  deepEqual(f.completions(), [prefix + '.602.1', prefix + '.151.1'])
})

test('a run finishing off the first page is picked up once on the next hourly sweep', async t => {
  const f = await runLists(t, 101)
  const pending = f.runs[99]
  Object.assign(pending, { status: 'in_progress', conclusion: null })
  await f.poll()
  f.runs.unshift(f.run(102))
  await f.poll()
  deepEqual(f.counted, ['runs1', 'branch1'])
  Object.assign(pending, { status: 'completed', conclusion: 'success', updated_at: '2026-02-10T12:02:00Z' })
  await f.poll(58)
  deepEqual(f.requests, ['runs1', 'branch1'])
  deepEqual(f.completions(), [prefix + '.102.1'])
  await f.poll()
  await f.poll(60)
  deepEqual(f.completions(), [prefix + '.102.1', prefix + '.2.1'])
})

test('a burst after an empty list retries an interrupted overlap search without duplicates', async t => {
  const f = await runLists(t, 0)
  await f.poll()
  f.runs.push(...Array.from({ length: 105 }, (_, i) => f.run(105 - i)))
  f.fail = 'runs2'
  f.status = 503
  equal(await f.poll(), false)
  equal(f.completions().length, 100)
  f.fail = null
  equal(await f.poll(), true)
  deepEqual(f.completions().sort(), f.runs.map(run => `${prefix}.${run.id}.1`).sort())
})
