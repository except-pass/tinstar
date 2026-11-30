import { deepEqual, equal, match, ok } from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { guardianObserver, guardianSource } from '../guardian.js'
import { readRelayConfig, publishPage } from '../jetstream.js'
import { jiraStateObserver, jiraStateSource } from '../jira.js'
import { Journal } from '../journal.js'
import { lifecycleObserver, lifecycleSources } from '../lifecycle.js'
import { productionObserver, productionSource } from '../productionState.js'
import { releaseStateSource, releaseTagObserver, tagRepository, tagSource } from '../releaseTags.js'

const baseTime = Date.parse('2026-02-10T12:00:00Z')
const iso = time => new Date(time).toISOString()
const proofJira = { source: { source_id: 'jira:fixture', provider: 'jira', type: 'ticket',
  cloud_id: 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa', project_id: '11002', home_path: null } }
const stateEvents = journal => journal.events({ after: 0, limit: 100 }).filter(event => event.stateObservation)

async function store(t) {
  const root = await mkdtemp(join(tmpdir(), 'event-publisher-state-'))
  const path = join(root, 'journal.sqlite')
  t.after(() => rm(root, { recursive: true, force: true }))
  return { root, path }
}

test('Jira reiterates exact authenticated state and retains its revision across unknown and older reads', async t => {
  const { root, path } = await store(t)
  const source = jiraStateSource(proofJira)
  const journal = new Journal(path)
  t.after(() => journal.close())
  journal.registerSources([source])
  let now = baseTime
  let result = { status: 'Canceled', updated: iso(baseTime - 3000), project: '11002' }
  const observe = jiraStateObserver(proofJira, ['30101'], 'fixture-read-token', {
    now: () => new Date(now),
    fetchIssue: async (url, options) => {
      equal(new URL(url).pathname.endsWith('/issue/30101'), true)
      equal(options.method, 'GET')
      equal(options.redirect, 'error')
      equal(options.headers.Authorization, 'Bearer fixture-read-token')
      if (!result) return new Response(undefined, { status: 503 })
      return Response.json({ id: '30101', key: 'DEMO-1', fields: { project: { id: result.project },
        status: { name: result.status }, updated: result.updated } })
    },
  })
  await observe(journal)
  now += 1000
  await observe(journal)
  result = null
  now += 1000
  await observe(journal)
  result = { status: 'Done', updated: iso(baseTime - 4000), project: '11002' }
  now += 1000
  await observe(journal)
  result.updated = iso(baseTime + 1000)
  now += 1000
  await observe(journal)

  const states = stateEvents(journal).map(row => row.stateObservation)
  deepEqual(states.map(item => item.state), [{ status: 'Canceled' }, { status: 'Canceled' }, null, null, { status: 'Done' }])
  deepEqual(states.map(item => item.revision), [baseTime - 3000, baseTime - 3000, baseTime - 3000, baseTime - 3000, baseTime + 1000])
  equal(new Set(states.map(item => item.event_id)).size, 5)
  match(states[0].topic, /^tinstar\.state\.jira\.ticket\./)

  const relayConfig = join(root, 'relay.json')
  await writeFile(relayConfig, JSON.stringify({ name: 'state-proof', stream: 'TINSTAR_STATES', kind: 'state', server: 'nats://localhost:4222' }))
  const relay = await readRelayConfig(relayConfig)
  const frames = []
  await publishPage(journal, relay, { publish: async (topic, data, options) => frames.push({ topic, frame: JSON.parse(data), options }) },
    journal.registerRelay(relay), new AbortController().signal)
  equal(frames.length, 5)
  deepEqual(frames.at(-1), { topic: states.at(-1).topic, frame: states.at(-1),
    options: { msgID: states.at(-1).event_id, expect: { streamName: 'TINSTAR_STATES' } } })
})

test('Guardian reports offline only from exact connectivity and expires the actual telemetry measurement', async t => {
  const { path } = await store(t)
  const journal = new Journal(path)
  t.after(() => journal.close())
  const config = { apiBase: 'https://telemetry.example.test', siteId: '401', serial: 'LAB-FIXTURE' }
  journal.registerSources([guardianSource(config)])
  let now = baseTime
  let offline = { ts: iso(baseTime - 2000), valueDouble: 0 }
  let heartbeat = { ts: iso(baseTime - 3000), valueDouble: 1 }
  let serial = config.serial
  const observe = guardianObserver(config, 'fixture-read-token', {
    now: () => new Date(now),
    fetchEndpoint: async (url, options) => {
      equal(url.pathname, '/api/v1.0/historical-data/sites/401/timeseries')
      equal(options.method, 'POST')
      equal(options.redirect, 'error')
      const body = JSON.parse(options.body)
      equal(body.requestRawData, true)
      ok(body.series.every(series => series.equipment.gsn === config.serial && series.equipment.psn === config.serial))
      return Response.json({ success: true, data: { series: body.series.map((series, i) => ({
        seriesId: { ...series, equipment: { gsn: serial, psn: serial } }, records: [i ? heartbeat : offline].filter(Boolean),
      })) } })
    },
  })
  await observe(journal)
  now += 1000
  heartbeat = { ts: iso(baseTime), valueDouble: 0 }
  await observe(journal)
  serial = 'WRONG-SERIAL'
  now += 1000
  await observe(journal)
  serial = config.serial
  offline = null
  now += 13 * 60_000
  await observe(journal)
  const states = stateEvents(journal).map(row => row.stateObservation)
  deepEqual(states.map(item => item.state), [{ online: false }, { online: true }, null, null])
  equal(states[1].evidence.source_reference.measured_at, iso(baseTime))
  equal(states[1].fresh_until, iso(baseTime + 12 * 60_000))
})

test('tag publication and authoritative runtime identity are independent exact state subjects', async t => {
  const { path } = await store(t)
  const journal = new Journal(path)
  t.after(() => journal.close())
  journal.registerSources([tagSource, releaseStateSource, productionSource])
  let now = baseTime
  const tag = 'v3.2.1', sha = 'a'.repeat(40)
  const observe = releaseTagObserver({ publishState: true, now: () => new Date(now),
    reader: { sample: async () => ({ value: [[tag, sha]] }) }, fetchEndpoint: async () => Response.json({ ok: true, data: {
      releaseSource: { status: 'fresh', observedAt: iso(baseTime) }, releases: [{ repository: tagRepository, version: tag, sourceSha: sha, kind: 'production',
        github: { record: 'available', publishedAt: iso(baseTime), url: 'https://example.test/release' } }],
    } }) })
  await observe(journal)
  const report = { schema: 'cmsandbox.release.prod-snapshot', schema_version: 1, mode: 'live', captured_at: iso(now), components: {
    api: { status: 'observed', artifact_digest: `sha256:${'b'.repeat(64)}`, drift: [], drift_gaps: [],
      task_definition: 'arn:aws:ecs:us-east-1:000000000000:task-definition/example:7' },
  } }
  const deployed = productionObserver({ snapshotFile: '/configured/readback.json', components: ['api'] }, {
    readSnapshot: async () => JSON.stringify(report), now: () => new Date(now),
  })
  await deployed(journal)
  now += 1000
  report.captured_at = iso(now)
  report.components.api.drift = ['replacement not running']
  await deployed(journal)
  const states = stateEvents(journal).map(row => row.stateObservation)
  deepEqual(states.map(row => [row.topic, row.state?.revision]), [
    ['tinstar.state.release.cmsandbox.prod', sha],
    ['tinstar.state.deployment.cmsandbox.prod.api', report.components.api.task_definition],
    ['tinstar.state.deployment.cmsandbox.prod.api', undefined],
  ])
  equal(states[0].state.status, 'published')
  equal(journal.events({ after: 0, limit: 100 }).some(row => row.subject.type === 'tag'), false)
  now += 120_000
  await observe(journal)
  equal(stateEvents(journal).at(-1).stateObservation.state.status, 'tagged')
})

test('First Mate journals exact linked generations and routes one durable invalid-link notice to both homes', async t => {
  const { root, path } = await store(t)
  let now = baseTime
  const home = { id: 'proof', mate: 'proof', path: '/fixture/home', snapshotFile: join(root, 'fleet.json'),
    recordExport: join(root, 'export'), outcomesDirectory: join(root, 'terminal') }
  const spawn = at => `s${Math.floor(at / 1000)}.8.3`
  const first = spawn(now - 5000), invalid = spawn(now - 4000)
  await mkdir(home.recordExport)
  await mkdir(home.outcomesDirectory)
  await writeFile(join(home.recordExport, '.firstmate-record-export-root.v1.json'),
    JSON.stringify({ schema: 'firstmate-record-export-root.v1', home: home.path }))
  const row = (id, spawnGen, state) => ({ id, spawn_gen: spawnGen, kind: 'crewmate', remote: null, endpoint: { exists: true },
    current_state: { state, source: 'run-step', freshness: 'fresh', observed_at: iso(now) } })
  const task = (id, state, valid) => ({ id, state, body_lines: valid ? ['card: DEMO-1'] : ['No link'], completion: { date: iso(now).slice(0, 10) } })
  const snapshot = (tasks, records, generated = now) => writeFile(home.snapshotFile, JSON.stringify({ schema: 'fm-fleet-snapshot.v1', fm_home: home.path,
    generated: iso(generated), main_inventory: { valid: true }, backlog: { present: true, records }, tasks }))
  await snapshot([row('build', first, 'waiting'), row('unlinked', invalid, 'working'),
    { ...row('other', first, 'working'), remote: { host: 'other-host', root: '/fixture/other' } }],
    [task('build', 'in_flight', true), task('unlinked', 'in_flight', false)])
  const observe = lifecycleObserver(home, 'main', proofJira, 'fixture-read-token', {
    now: () => new Date(now), readIssue: async (_jira, _token, key) => key === 'DEMO-1' ? { kind: 'tsw', id: '30101' } : { kind: 'foreign' },
  })
  let journal = new Journal(path)
  t.after(() => journal.close())
  journal.registerSources(lifecycleSources(home))
  await observe(journal)
  now += 3000
  const archive = async (taskId, spawnGen, status) => {
    const exportPath = join(home.recordExport, 'archive', taskId, spawnGen)
    await mkdir(exportPath, { recursive: true })
    await writeFile(join(exportPath, 'manifest.v1.json'), JSON.stringify({ schema: 'firstmate-record-export-archive.v1', complete: true,
      task: taskId, spawn_gen: spawnGen, captured_at: iso(now), files: [{ archive: 'meta' }, ...(status ? [{ archive: 'status' }] : [])] }))
    await writeFile(join(exportPath, 'meta'), `spawn_gen=${spawnGen}\nkind=crewmate\n`)
    if (status) await writeFile(join(exportPath, 'status'), status)
  }
  const outcome = (taskId, spawnGen, state, key) => writeFile(join(home.outcomesDirectory, `${key}.reported`),
    `schema=fm-terminal-outcome.v1\nfingerprint=${key}\ntask_id=${taskId}\nincarnation=${spawnGen}\nstate=${state}\ncreated_epoch=${Math.floor(now / 1000)}\n`)
  await archive('build', first)
  const receipt = 'a'.repeat(64)
  await outcome('build', first, 'done', receipt)
  await snapshot([], [task('build', 'done', true)])
  await observe(journal)
  journal.close()
  journal = new Journal(path)
  now += 3000
  const second = spawn(now)
  await snapshot([row('build', second, 'working'), row('cancel', second, 'working')],
    [task('build', 'in_flight', true), task('cancel', 'in_flight', true)])
  await observe(journal)
  now += 3000
  await archive('build', second)
  await outcome('build', second, 'failed', 'b'.repeat(64))
  await archive('cancel', second, `canceled [at=${Math.floor(now / 1000)}]: observed cancellation\n`)
  await snapshot([], [task('build', 'done', true), task('cancel', 'canceled', true)])
  await observe(journal)
  now += 3000
  await snapshot([], [task('build', 'in_flight', true)], now - 6000)
  const beforeStale = journal.events({ after: 0, limit: 100 }).length
  await observe(journal)
  equal(journal.events({ after: 0, limit: 100 }).length, beforeStale)
  const facts = journal.events({ after: 0, limit: 100 }).filter(row => !row.stateObservation)
  deepEqual(facts.filter(row => row.event_type === 'worker.spawned').map(row => [row.evidence.source_reference.task_id,
    row.evidence.source_reference.spawn_gen]), [['build', first], ['build', second], ['cancel', second]])
  deepEqual(facts.filter(row => row.inboxDelivery).map(row => row.inboxDelivery.topic), ['inbox.mate.proof', 'inbox.mate.main'])
  equal(facts.filter(row => row.event_type === 'worker.waiting').length, 1)
  equal(facts.filter(row => row.event_type === 'worker.finished').length, 1)
  equal(facts.filter(row => row.event_type === 'worker.failed').length, 1)
  equal(facts.filter(row => row.event_type === 'worker.cancelled').length, 1)
  const completed = facts.find(row => row.event_type === 'task.completed')
  equal(facts.filter(row => row.event_type === 'task.completed').length, 1)
  equal(completed.evidence.source_reference.outcome_fingerprint, receipt)
  equal(completed.evidence.source_reference.spawn_gen, first)
  equal(completed.related[0].subject.id, `jira:ticket:${proofJira.source.cloud_id}:30101`)
  equal(facts.some(row => row.subject.type === 'ticket'), false)
})
