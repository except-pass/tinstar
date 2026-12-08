import { deepEqual, equal, match } from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { githubReader } from '../github.js'
import { publishPage } from '../jetstream.js'
import { Journal } from '../journal.js'
import { workflowRunObserver, workflowRunsConfig, workflowRunSource } from '../workflowRuns.js'

test('configured workflow completion reaches the state relay with an exact run and attempt', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'workflow-state-example-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const journal = new Journal(join(dir, 'journal.sqlite'))
  t.after(() => journal.close())
  const repository = 'example/application'
  const path = '.github/workflows/deploy.yml'
  const [workflow] = workflowRunsConfig([{ repository, path }])
  const source = workflowRunSource(workflow)
  journal.registerSources([source])
  const revision = 'a'.repeat(40)
  const base = { id: 40, run_attempt: 2, status: 'completed', conclusion: 'success', head_sha: revision,
    path: path + '@refs/heads/trunk', repository: { full_name: repository }, updated_at: '2026-01-02T03:04:05Z' }
  const requested = []
  let now = new Date('2026-01-02T03:04:30Z')
  let runs = [base, { ...base, id: 39, run_attempt: 1, conclusion: 'failure' }]
  let status = 200
  const reader = githubReader({ now: () => now, get: async (endpoint, etag) => {
    requested.push({ endpoint, etag })
    return { status, headers: new Map([['x-ratelimit-remaining', '4000'], ['etag', 'example-version']]),
      body: JSON.stringify({ total_count: 400, workflow_runs: runs }) }
  } })
  const observer = workflowRunObserver(workflow, reader, () => now)
  const signal = new AbortController().signal
  equal(await observer(journal, signal), true)
  status = 304
  now = new Date('2026-01-02T03:05:30Z')
  equal(await observer(journal, signal), true)
  deepEqual(requested, [undefined, 'example-version'].map(etag => ({
    endpoint: `repos/${repository}/actions/workflows/deploy.yml/runs?status=completed&per_page=10`, etag,
  })))
  const frames = []
  const relay = { name: 'state-example', stream: 'EXAMPLE_STATES', kind: 'state', subjectPrefixes: ['tinstar.state.github.workflow'] }
  await publishPage(journal, relay, { publish: async (topic, bytes) => frames.push({ topic, frame: JSON.parse(bytes) }) },
    journal.registerRelay(relay), signal)
  const prefix = 'tinstar.state.github.workflow.' + Buffer.from(repository).toString('base64url')
  deepEqual(frames.map(({ topic, frame }) => ({ topic, state: frame.state, observed: frame.observed_at })), [
    { topic: prefix + '.40.2', state: { status: 'completed', conclusion: 'success', revision, runId: 40, attempt: 2 }, observed: now.toISOString() },
    { topic: prefix + '.39.1', state: { status: 'completed', conclusion: 'failure', revision, runId: 39, attempt: 1 }, observed: now.toISOString() },
  ])
  const tail = journal.tail()
  status = 200
  runs = [{ ...base, path: '.github/workflows/other.yml' }]
  now = new Date('2026-01-02T03:06:30Z')
  equal(await observer(journal, signal), false)
  equal(journal.tail(), tail)
  match(journal.sources()[0].reason, /unverified workflow run response/)
})
