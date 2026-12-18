import { deepEqual, equal, match, ok } from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { entityId } from '../firstmate.js'
import { githubReader } from '../github.js'
import { guardianObserver, guardianSource } from '../guardian.js'
import { readRelayConfig, publishPage } from '../jetstream.js'
import { jiraStateObserver, jiraStateSource } from '../jira.js'
import { Journal } from '../journal.js'
import { lifecycleObserver, lifecycleSources } from '../lifecycle.js'
import { pollProvider } from '../polling.js'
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
  await writeFile(relayConfig, JSON.stringify({ name: 'state-proof', stream: 'TINSTAR_STATES', kind: 'state',
    server: 'nats://localhost:4222', subjectPrefixes: ['tinstar.state.jira'] }))
  const relay = await readRelayConfig(relayConfig)
  const frames = []
  await publishPage(journal, relay, { publish: async (topic, data, options) => frames.push({ topic, frame: JSON.parse(data), options }) },
    journal.registerRelay(relay), new AbortController().signal)
  equal(frames.length, 1)
  deepEqual(frames.at(-1), { topic: states.at(-1).topic, frame: states.at(-1),
    options: { msgID: states.at(-1).event_id, expect: { streamName: 'TINSTAR_STATES' } } })
})

test('Jira journals completed batches while later successful reads are pending', async t => {
  const { path } = await store(t)
  const journal = new Journal(path)
  t.after(() => journal.close())
  journal.registerSources([jiraStateSource(proofJira)])
  let now = baseTime
  const observe = jiraStateObserver(proofJira, ['30101', '30102', '30103', '30104', '30105'], 'fixture-read-token', {
    now: () => new Date(now),
    fetchIssue: async url => {
      const id = new URL(url).pathname.split('/').at(-1)
      if (id === '30105') {
        deepEqual(stateEvents(journal).map(row => row.stateObservation.fresh_until), Array(4).fill(iso(baseTime + 180_000)))
        now += 4900
      }
      return Response.json({ id, key: 'DEMO-1', fields: { project: { id: '11002' },
        status: { name: 'Done' }, updated: iso(baseTime - 1000) } })
    },
  })
  equal(await observe(journal), true)
  const states = stateEvents(journal).map(row => row.stateObservation)
  deepEqual(states.map(row => row.state), Array(5).fill({ status: 'Done' }))
  equal(states.at(-1).fresh_until, iso(baseTime + 184_900))
  deepEqual(journal.sources()[0].counts, { observed: 5, unknown: 0 })
  ok(states.every(row => row.revision === baseTime - 1000))
})

test('slow successful provider polls count work against the start cadence without overlapping', async () => {
  const controller = new AbortController()
  const starts = []
  let elapsed = 0
  const observe = async () => {
    starts.push(elapsed)
    elapsed += [26_000, 123_000, 14_000][starts.length - 1]
    if (starts.length === 3) controller.abort()
    return true
  }
  await pollProvider(observe, null, 90, controller.signal, {
    fromStart: true, now: () => elapsed, wait: async delay => { elapsed += delay },
  })
  deepEqual(starts, [0, 90_000, 213_000])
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
      deepEqual(body.series.map(series => series.equipment), Array(2).fill({ gsn: config.serial }))
      return Response.json({ success: true, data: { series: body.series.map((series, i) => ({
        seriesId: { ...series, equipment: { gsn: serial } }, records: [i ? heartbeat : offline].filter(Boolean),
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
  now += 1000
  heartbeat = { ts: [iso(now)], valueDouble: 1 }
  await observe(journal)
  const states = stateEvents(journal).map(row => row.stateObservation)
  deepEqual(states.map(item => item.state), [{ online: false }, { online: true }, null, null, null])
  equal(states[1].evidence.source_reference.measured_at, iso(baseTime))
  equal(states[1].fresh_until, iso(baseTime + 12 * 60_000))
})

test('Guardian accepts gsn-only and matching psn responses while rejecting mismatched psn', async t => {
  const { path } = await store(t)
  const journal = new Journal(path)
  t.after(() => journal.close())
  const config = { apiBase: 'https://telemetry.example.test', siteId: '401', serial: 'LAB-FIXTURE' }
  journal.registerSources([guardianSource(config)])
  const cases = [
    { equipment: { gsn: config.serial }, expected: { online: true } },
    { equipment: { gsn: config.serial, psn: null }, expected: { online: true } },
    { equipment: { gsn: config.serial, psn: '' }, expected: { online: true } },
    { equipment: { gsn: config.serial, psn: config.serial }, expected: { online: true } },
    { equipment: { gsn: config.serial, psn: 'CHILD-SERIAL' }, expected: null },
    { equipment: { gsn: 'WRONG-SERIAL', psn: config.serial }, expected: null },
  ]
  let now = baseTime
  let index = 0
  const observe = guardianObserver(config, 'fixture-read-token', {
    now: () => new Date(now),
    fetchEndpoint: async (_url, options) => {
      const body = JSON.parse(options.body)
      deepEqual(body.series.map(series => series.equipment), Array(2).fill({ gsn: config.serial }))
      const { equipment } = cases[index]
      return Response.json({ success: true, data: { series: body.series.map((series, i) => ({
        seriesId: { ...series, equipment },
        records: i ? [{ ts: iso(now - 1000), valueDouble: 1 }] : [],
      })) } })
    },
  })
  for (; index < cases.length; index++) {
    now += 1000
    await observe(journal)
  }
  const states = stateEvents(journal).map(row => row.stateObservation.state)
  deepEqual(states, cases.map(entry => entry.expected))
})

test('edited release bodies cannot prove publication and runtime state stays independent', async t => {
  const { path } = await store(t)
  const journal = new Journal(path)
  t.after(() => journal.close())
  journal.registerSources([tagSource, releaseStateSource, productionSource])
  let now = baseTime
  const tag = 'v3.2.1', sha = 'a'.repeat(40)
  let currentSha = sha
  let catalogSha
  let higherTag = []
  let catalogHigher = []
  const body = [
    '<!-- native-production-release:start -->',
    `Tag [${tag}](https://github.com/${tagRepository}/tree/${tag}) · selected commit [${sha}](https://github.com/${tagRepository}/commit/${sha})`,
    `Snapshot: ${iso(baseTime)} · [refresh run](https://github.com/${tagRepository}/actions/runs/100)`,
    '<!-- native-production-release:end -->',
  ].join('\n')
  let releaseBody = body
  let catalogUnavailable = false
  let catalogOmitted = false
  let refreshUnavailable = false
  let refreshes = 0
  let restoredCatalog = false
  const releaseHealth = () => journal.sources().find(source => source.source_id === releaseStateSource.source_id).health
  now += 119_000
  const observe = releaseTagObserver({ publishState: true, now: () => new Date(now),
    reader: { sample: async () => ({ value: [[tag, currentSha], ...higherTag] }) },
    fetchEndpoint: async url => {
      if (catalogUnavailable) return new Response(null, { status: 503 })
      const forced = url.searchParams.get('refreshCatalog') === '1'
      if (forced) refreshes++
      if (forced && refreshUnavailable) return new Response(null, { status: 503 })
      return Response.json({ ok: true, data: {
        releaseSource: { status: 'fresh', observedAt: iso(baseTime) },
        releases: [...(catalogOmitted ? [] : [{ repository: tagRepository, version: tag, sourceSha: catalogSha ?? currentSha, tagFreshness: 'fresh',
          kind: forced && restoredCatalog ? 'candidate' : 'production',
          github: { record: 'available', body: releaseBody, publishedAt: iso(baseTime), url: 'https://example.test/release' } }]),
        ...(forced && restoredCatalog ? [] : catalogHigher)],
      } })
    } })
  equal(await observe(journal), false)
  equal(releaseHealth(), 'partial')
  const report = { schema: 'cmsandbox.release.prod-snapshot', schema_version: 1, mode: 'live', captured_at: iso(now), components: {
    api: { status: 'observed', artifact_digest: `sha256:${'b'.repeat(64)}`, drift: [], drift_gaps: [],
      task_definition: 'arn:aws:ecs:us-east-1:000000000000:task-definition/example:7' },
  } }
  const deployed = productionObserver({ snapshotFile: '/configured/readback.json', components: ['api'] }, {
    readSnapshot: async () => JSON.stringify(report), now: () => new Date(now),
  })
  await deployed(journal)
  now += 100
  report.captured_at = iso(now)
  report.components.api.drift = ['replacement not running']
  await deployed(journal)
  const states = stateEvents(journal).map(row => row.stateObservation)
  deepEqual(states.map(row => [row.topic, row.state?.revision]), [
    ['tinstar.state.release.cmsandbox.prod', sha],
    ['tinstar.state.deployment.cmsandbox.prod.api', report.components.api.task_definition],
    ['tinstar.state.deployment.cmsandbox.prod.api', undefined],
  ])
  deepEqual(states[0].state, { tag, revision: sha, status: 'tagged' })
  equal(journal.events({ after: 0, limit: 100 }).some(row => row.subject.type === 'tag'), false)
  equal(states[0].fresh_until, iso(baseTime + 119_000 + 270_000))
  now += 100
  catalogHigher = [{ repository: tagRepository, version: 'v3.10.0', sourceSha: 'c'.repeat(40), kind: 'production' }]
  equal(await observe(journal), false)
  equal(journal.latestReleaseTag().tag, tag)
  equal(releaseHealth(), 'unavailable')
  equal(stateEvents(journal).at(-1).stateObservation.state, null)
  equal(journal.hasReleaseTagMoved(tag), false)
  now += 100
  refreshUnavailable = true
  equal(await observe(journal), false)
  equal(stateEvents(journal).at(-1).stateObservation.state, null)
  now += 100
  catalogUnavailable = true
  equal(await observe(journal), false)
  equal(releaseHealth(), 'unavailable')
  equal(stateEvents(journal).at(-1).stateObservation.state, null)
  now += 100
  catalogUnavailable = false
  refreshUnavailable = false
  catalogOmitted = true
  catalogHigher = []
  equal(await observe(journal), false)
  equal(stateEvents(journal).at(-1).stateObservation.state, null)
  catalogOmitted = false
  now += 100
  catalogSha = 'b'.repeat(40)
  equal(await observe(journal), false)
  equal(journal.latestReleaseTag().sha, sha)
  equal(releaseHealth(), 'unavailable')
  equal(stateEvents(journal).at(-1).stateObservation.state, null)
  catalogSha = undefined
  now += 100
  catalogHigher = [{ repository: tagRepository, version: 'v3.10.0', sourceSha: 'c'.repeat(40), kind: 'production' }]
  restoredCatalog = true
  const beforeRefresh = refreshes
  equal(await observe(journal), false)
  equal(refreshes, beforeRefresh + 1)
  deepEqual(stateEvents(journal).at(-1).stateObservation.state, { tag, revision: sha, status: 'tagged' })
  catalogHigher = []
  now += 100
  currentSha = 'b'.repeat(40)
  catalogUnavailable = true
  equal(await observe(journal), false)
  equal(releaseHealth(), 'partial')
  equal(journal.sources().find(source => source.source_id === tagSource.source_id).health, 'ok')
  catalogUnavailable = false
  now += 100
  releaseBody = body.replaceAll(sha, currentSha)
  equal(await observe(journal), false)
  equal(releaseHealth(), 'partial')
  deepEqual(stateEvents(journal).at(-1).stateObservation.state, { tag, revision: currentSha, status: 'tagged' })
  now += 100
  releaseBody = null
  currentSha = sha
  equal(await observe(journal), false)
  equal(releaseHealth(), 'partial')
  deepEqual(stateEvents(journal).at(-1).stateObservation.state, { tag, revision: sha, status: 'tagged' })
  releaseBody = body
  now += 100
  higherTag = [['v3.3.0', 'c'.repeat(40)]]
  await observe(journal)
  equal(stateEvents(journal).at(-1).stateObservation.state.tag, 'v3.3.0')
  now += 100
  higherTag = []
  equal(await observe(journal), false)
  equal(stateEvents(journal).at(-1).stateObservation.state, null)
  equal(releaseHealth(), 'unavailable')
  now += 100
  equal(await observe(journal), false)
  deepEqual(stateEvents(journal).at(-1).stateObservation.state, { tag, revision: sha, status: 'tagged' })
})

test('runtime state and replay evidence carry only validated scalar identities', async t => {
  const { path } = await store(t)
  const journal = new Journal(path)
  t.after(() => journal.close())
  journal.registerSources([productionSource])
  const artifact = `sha256:${'a'.repeat(64)}`
  const task = 'arn:aws:ecs:us-east-1:000000000000:task-definition/example:7'
  const component = { status: 'observed', artifact_digest: artifact, drift: [], drift_gaps: [] }
  const components = {
    static: { ...component, task_definition: null },
    ecs: { ...component, task_definition: task },
    digest_array: { ...component, artifact_digest: [artifact], task_definition: null },
    task_array: { ...component, task_definition: [task] },
    digest_object: { ...component, artifact_digest: { value: artifact }, task_definition: null },
    task_object: { ...component, task_definition: { value: task } },
  }
  const report = { schema: 'cmsandbox.release.prod-snapshot', schema_version: 1, mode: 'live',
    captured_at: iso(baseTime), components }
  const observe = productionObserver({ snapshotFile: '/configured/readback.json', components: Object.keys(components) }, {
    readSnapshot: async () => JSON.stringify(report), now: () => new Date(baseTime),
  })
  equal(await observe(journal), false)
  equal(journal.sources()[0].health, 'partial')
  const events = stateEvents(journal)
  deepEqual(events.map(event => event.stateObservation.state), [
    { revision: artifact, artifactDigest: artifact }, { revision: task, artifactDigest: artifact }, null, null, null, null,
  ])
  for (const [index, event] of events.entries()) {
    const expected = [null, task][index]
    for (const evidence of [event.evidence, event.stateObservation.evidence]) {
      equal(evidence.source_reference.task_definition, expected)
    }
  }
  report.captured_at = [iso(baseTime)]
  equal(await observe(journal), false)
  equal(journal.sources()[0].health, 'unavailable')
  ok(stateEvents(journal).slice(events.length).every(event => event.stateObservation.state === null &&
    event.evidence.source_reference.captured_at === undefined))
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
  const liveState = join(home.recordExport, 'live', 'state')
  await mkdir(liveState, { recursive: true })
  const liveBrief = async (taskId, generation, card = 'DEMO-1') => {
    await writeFile(join(liveState, `${taskId}.meta`), `spawn_gen=${generation}\n`)
    await writeFile(join(liveState, `${taskId}.brief`), `card: ${card}\n`)
  }
  await liveBrief('build', first)
  await liveBrief('edited', invalid, 'DEMO-2')
  const row = (id, spawnGen, state) => ({ id, backlog: task(id, 'in_flight', id !== 'unlinked'), spawn_gen: spawnGen, kind: 'crewmate', remote: null, endpoint: { exists: true },
    current_state: { state, source: 'run-step', freshness: 'fresh', observed_at: iso(now) } })
  const task = (id, state, valid) => ({ id, state, body_lines: valid ? ['card: DEMO-1'] : ['No link'], completion: { date: iso(now).slice(0, 10) } })
  const snapshot = (tasks, records, generated = now) => writeFile(home.snapshotFile, JSON.stringify({ schema: 'fm-fleet-snapshot.v1', fm_home: home.path,
    generated: iso(generated), main_inventory: { valid: true }, backlog: { present: true, records }, tasks }))
  await snapshot([row('build', first, 'waiting'), row('unlinked', invalid, 'working'),
    row('edited', first, 'working'), { ...row('other', first, 'working'), remote: { host: 'other-host', root: '/fixture/other' } }],
    [task('build', 'in_flight', true), task('unlinked', 'in_flight', false), task('edited', 'in_flight', true)])
  const observe = lifecycleObserver(home, 'main', proofJira, 'fixture-read-token', {
    now: () => new Date(now), readIssue: async (_jira, _token, key) => ({ kind: 'tsw', id: key === 'DEMO-1' ? '30101' : '30102' }),
  })
  let journal = new Journal(path)
  t.after(() => journal.close())
  journal.registerSources(lifecycleSources(home))
  await observe(journal)
  equal(stateEvents(journal).some(event => event.stateObservation.state?.state === 'waiting'), true)
  equal(journal.events().some(event => event.event_type === 'worker.waiting'), false)
  now += 3000
  const archive = async (taskId, spawnGen, status, brief, kind = 'crewmate') => {
    const exportPath = join(home.recordExport, 'archive', taskId, spawnGen)
    await mkdir(exportPath, { recursive: true })
    await writeFile(join(exportPath, 'manifest.v1.json'), JSON.stringify({ schema: 'firstmate-record-export-archive.v1', complete: true,
      task: taskId, spawn_gen: spawnGen, captured_at: iso(now), files: [{ archive: 'meta' }, ...(status ? [{ archive: 'status' }] : []), ...(brief ? [{ archive: 'brief' }] : [])] }))
    await writeFile(join(exportPath, 'meta'), `spawn_gen=${spawnGen}\nkind=${kind}\n`)
    if (status) await writeFile(join(exportPath, 'status'), status)
    if (brief) await writeFile(join(exportPath, 'brief'), brief)
  }
  const outcome = (taskId, spawnGen, state, key, at = now) => writeFile(join(home.outcomesDirectory, `${key}.reported`),
    `schema=fm-terminal-outcome.v1\nfingerprint=${key}\ntask_id=${taskId}\nincarnation=${spawnGen}\nstate=${state}\ncreated_epoch=${Math.floor(at / 1000)}\n`)
  const receipt = 'a'.repeat(64)
  const receiptAt = baseTime - 1000
  await outcome('build', first, 'done', receipt, receiptAt)
  await outcome('receipt-only', first, 'done', '9'.repeat(64))
  await outcome('other', first, 'done', 'e'.repeat(64))
  await archive('second-mate', first, '', 'card: DEMO-1', 'secondmate')
  await outcome('second-mate', first, 'done', 'f'.repeat(64))
  await snapshot([{ ...row('other', first, 'working'), remote: { host: 'other-host' } }],
    [task('build', 'done', true), task('other', 'done', true), task('second-mate', 'done', true)])
  await observe(journal)
  const coverage = journal.sources().find(source => source.source_id === lifecycleSources(home)[0].source_id)
  equal(coverage.health, 'partial')
  match(coverage.reason, /terminal receipts with unverified worker eligibility/)
  journal.close()
  journal = new Journal(path)
  now += 61_000
  const second = spawn(now)
  await liveBrief('build', second)
  await liveBrief('cancel', second)
  await snapshot([row('build', second, 'working'), row('cancel', second, 'working')],
    [task('build', 'in_flight', true), task('cancel', 'in_flight', true)])
  await observe(journal)
  now += 3000
  const missed = spawn(baseTime - 12_000)
  await archive('build', missed, `waiting [at=${Math.floor(baseTime / 1000)}]: native wait\n`, 'card: DEMO-2\n')
  await outcome('build', missed, 'done', 'c'.repeat(64))
  await archive('unknown', missed)
  await outcome('unknown', missed, 'done', 'd'.repeat(64))
  await archive('build', second)
  await outcome('build', second, 'failed', 'b'.repeat(64))
  await archive('cancel', second, `canceled [at=${Math.floor(now / 1000)}]: observed cancellation\n`)
  await snapshot([], [task('build', 'done', true), task('cancel', 'canceled', true), task('unknown', 'done', true)])
  await observe(journal)
  now += 3000
  await snapshot([], [task('build', 'in_flight', true)], now - 6000)
  const beforeStale = journal.tail()
  await observe(journal)
  const stalePoll = journal.events({ after: beforeStale, limit: 100 })
  ok(stalePoll.some(event => event.stateObservation?.state?.state === 'finished'))
  ok(stalePoll.every(event => event.subject.type !== 'task'))
  const events = journal.events({ after: 0, limit: 100 })
  const facts = events.filter(row => !row.stateObservation)
  ok(events.every(event => !['other', 'second-mate', 'receipt-only'].includes(event.evidence.source_reference.task_id)))
  ok(facts.some(event => event.event_type === 'worker.coverage.gap' && event.evidence.source_reference.task_id === 'edited'))
  const finishedStates = stateEvents(journal).filter(event => event.stateObservation.state?.state === 'finished' &&
    event.evidence.source_reference.spawn_gen === first)
  equal(finishedStates.length, 4)
  ok(finishedStates.every(event => event.stateObservation.revision > baseTime &&
    event.evidence.source_reference.outcome_at === iso(receiptAt)))
  ok(Date.parse(finishedStates.at(-1).stateObservation.fresh_until) > Date.parse(finishedStates[0].stateObservation.fresh_until))
  deepEqual(facts.filter(row => row.event_type === 'worker.spawned').map(row => [row.evidence.source_reference.task_id,
    row.evidence.source_reference.spawn_gen]).sort(), [['build', first], ['build', second], ['cancel', second], ['build', missed]].sort())
  deepEqual(facts.filter(row => row.inboxDelivery).map(row => row.inboxDelivery.topic), ['inbox.mate.proof', 'inbox.mate.main'])
  equal(facts.filter(row => row.event_type === 'worker.waiting').length, 1)
  const finished = facts.filter(row => row.event_type === 'worker.finished')
  deepEqual(finished.map(row => [row.evidence.source_reference.outcome_fingerprint, row.related[0].subject.id]),
    [[receipt, `jira:ticket:${proofJira.source.cloud_id}:30101`], ['c'.repeat(64), `jira:ticket:${proofJira.source.cloud_id}:30102`]])
  equal(facts.filter(row => row.event_type === 'worker.failed').length, 1)
  equal(facts.filter(row => row.event_type === 'worker.cancelled').length, 1)
  equal(facts.some(row => row.event_type === 'task.completed'), false)
  ok(facts.some(row => row.event_type === 'worker.coverage.gap' && row.evidence.source_reference.spawn_gen === first &&
    row.label === 'generation-bound backlog closure unavailable'))
  ok(facts.some(row => row.event_type === 'worker.coverage.gap' && row.evidence.source_reference.task_id === 'unknown' &&
    row.evidence.source_reference.spawn_gen === missed && row.related.length === 0))
  equal(facts.some(row => row.subject.type === 'ticket'), false)
})

test('First Mate keeps independent terminal evidence when Jira arrives late and the fleet export regresses', async t => {
  const { root, path } = await store(t)
  const outcomesDirectory = join(root, 'terminal')
  const home = { id: 'proof', mate: 'proof', path: '/fixture/home', snapshotFile: join(root, 'fleet.json'),
    recordExport: root, outcomesDirectory }
  const spawn = `s${Math.floor(baseTime / 1000) - 10}.1.2`
  const receivedAt = baseTime - 1000
  const valid = join(root, 'archive', 'candidate', spawn)
  const broken = join(root, 'archive', 'broken', spawn)
  await Promise.all([mkdir(valid, { recursive: true }), mkdir(broken, { recursive: true }), mkdir(outcomesDirectory)])
  await Promise.all([
    writeFile(join(root, '.firstmate-record-export-root.v1.json'), JSON.stringify({ schema: 'firstmate-record-export-root.v1', home: home.path })),
    writeFile(join(valid, 'manifest.v1.json'), JSON.stringify({ schema: 'firstmate-record-export-archive.v1',
      task: 'candidate', spawn_gen: spawn, complete: true, captured_at: iso(baseTime), files: [{ archive: 'brief' }] })),
    writeFile(join(valid, 'meta'), `spawn_gen=${spawn}\n`),
    writeFile(join(valid, 'brief'), 'card: DEMO-8\n'),
    writeFile(join(broken, 'manifest.v1.json'), 'invalid'),
  ])
  const receipt = async (fingerprint, state, at) =>
    writeFile(join(outcomesDirectory, `${fingerprint}.reported`), `schema=fm-terminal-outcome.v1\nfingerprint=${fingerprint}\ntask_id=candidate\nincarnation=${spawn}\nstate=${state}\ncreated_epoch=${Math.floor(at / 1000)}\n`)
  const snapshot = generated => writeFile(home.snapshotFile, JSON.stringify({ schema: 'fm-fleet-snapshot.v1', fm_home: home.path,
    generated: iso(generated), main_inventory: { valid: true }, backlog: { present: true, records: [] }, tasks: [] }))
  let now = baseTime
  let issue = { kind: 'transient' }
  const observe = lifecycleObserver(home, 'main', proofJira, 'fixture-read-token', {
    now: () => new Date(now), readIssue: async () => issue,
  })
  const journal = new Journal(path)
  t.after(() => journal.close())
  journal.registerSources(lifecycleSources(home))
  await snapshot(now)
  await receipt('a'.repeat(32), 'done', receivedAt)
  await receipt('d'.repeat(16), 'failed', receivedAt)
  await observe(journal)
  equal(stateEvents(journal).at(-1).stateObservation.state.state, 'finished')
  equal(stateEvents(journal).at(-1).stateObservation.state.jiraIssue, undefined)
  equal(journal.events().some(event => event.event_type === 'worker.finished'), false)
  await snapshot(now - 1000)
  now += 20_000
  await rm(join(root, 'archive'), { recursive: true })
  issue = { kind: 'tsw', id: '30108' }
  await observe(journal)
  now += 20_000
  await rm(join(outcomesDirectory, `${'a'.repeat(32)}.reported`))
  await receipt('b'.repeat(64), 'failed', now)
  await observe(journal)
  await rm(outcomesDirectory, { recursive: true })
  await rm(home.snapshotFile)
  now += 20_000
  await observe(journal)
  const states = stateEvents(journal).map(event => event.stateObservation)
  const identity = `jira:ticket:${proofJira.source.cloud_id}:30108`
  deepEqual(states.slice(1).map(state => state.state), Array(3).fill({ state: 'finished', jiraIssue: identity }))
  equal(new Set(states.map(state => state.revision)).size, 1)
  ok(states[2].fresh_until > states[1].fresh_until)
  ok(states[3].fresh_until > states[2].fresh_until)
  const facts = journal.events().filter(event => ['worker.finished', 'worker.failed'].includes(event.event_type))
  deepEqual(facts.map(event => [event.event_type, event.occurred_at, event.related[0].subject.id]), [['worker.finished', iso(receivedAt), identity]])

  const foreignJira = { source: { ...proofJira.source, cloud_id: 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb' } }
  let revalidated = 0
  const foreign = lifecycleObserver(home, 'main', foreignJira, 'fixture-read-token', {
    now: () => new Date(now), readIssue: async () => { revalidated++; return issue },
  })
  now += 20_000
  await foreign(journal)
  equal(revalidated, 1)
  equal(stateEvents(journal).at(-1).stateObservation.state, null)
  now += 20_000
  await observe(journal)
  deepEqual(stateEvents(journal).at(-1).stateObservation.state, { state: 'finished', jiraIssue: identity })
  now = receivedAt + 5 * 60_000 - 1000
  await observe(journal)
  const last = stateEvents(journal).at(-1).stateObservation
  equal(last.observed_at, iso(now))
  equal(last.fresh_until, iso(receivedAt + 5 * 60_000))
  now += 1000
  await observe(journal)
  deepEqual(stateEvents(journal).at(-1).stateObservation, last)
  equal(journal.events().filter(event => event.event_type === 'worker.finished').length, 1)
})

test('First Mate recovers legacy terminal evidence and fences legacy Jira identities across polls', async t => {
  const { root, path } = await store(t)
  const home = { id: 'proof', mate: 'proof', path: '/fixture/home', snapshotFile: join(root, 'fleet.json'),
    recordExport: root, outcomesDirectory: join(root, 'terminal') }
  const spawn = `s${Math.floor(baseTime / 1000) - 10}.1.2`
  const receivedAt = baseTime - 1000
  const fingerprint = 'a'.repeat(64)
  const issueId = '30108'
  const identity = `jira:ticket:${proofJira.source.cloud_id}:${issueId}`
  const [source, taskSource] = lifecycleSources(home)
  const journal = new Journal(path)
  t.after(() => journal.close())
  journal.registerSources([source, taskSource])
  const legacyEntries = ['finished', 'running', 'conflicting', 'unproven'].map(task => {
    const state = task === 'running' ? 'running' : 'finished'
    const conflict = task === 'conflicting' || task === 'unproven'
    return {
      id: entityId('worker', home.id, task, spawn), startedAt: iso(baseTime), observedAt: iso(baseTime), related: [],
      fields: { state: conflict ? null : { state, jiraIssue: identity }, knownState: { state, jiraIssue: identity },
        conflict, revision: baseTime, nativeBinding: { cardKey: 'DEMO-8', issueId },
        ...(state === 'finished' ? { terminalRevision: baseTime } : {}) },
      evidence: { source_reference: { task_id: task, spawn_gen: spawn, jira_issue_id: identity,
        ...(state === 'finished' ? { outcome_at: iso(conflict ? baseTime : receivedAt),
          outcome_fingerprint: conflict ? 'b'.repeat(64) : fingerprint } : {}) } },
    }
  })
  journal.recordProviderPoll(source, { startedAt: iso(baseTime), observedAt: iso(baseTime), entries: legacyEntries,
    health: 'ok', reason: null, counts: { observed: legacyEntries.length } }, (_, __, { entry }) => ({
    changes: entry.evidence.source_reference.task_id === 'conflicting' ? [{
      event_id: 'event:lifecycle-' + createHash('sha256').update(JSON.stringify([entry.id, 'worker.finished', spawn])).digest('hex'),
      event_type: 'worker.finished', occurred_at: iso(receivedAt),
      evidence: { source_reference: { ...entry.evidence.source_reference, outcome_at: iso(receivedAt), outcome_fingerprint: fingerprint } },
    }] : [],
  }))

  let now = baseTime
  const snapshot = () => writeFile(home.snapshotFile, JSON.stringify({ schema: 'fm-fleet-snapshot.v1', fm_home: home.path,
    generated: iso(now), main_inventory: { valid: true }, backlog: { present: true, records: [] }, tasks: [{
      id: 'running', spawn_gen: spawn, kind: 'crewmate', remote: null, endpoint: { exists: true },
      current_state: { state: 'running', source: 'run-step', freshness: 'fresh', observed_at: iso(now) },
    }] }))
  const foreignJira = { source: { ...proofJira.source, cloud_id: 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb' } }
  const lookups = []
  const observer = jira => lifecycleObserver(home, 'main', jira, 'fixture-read-token', {
    now: () => new Date(now), readIssue: async (_jira, _token, key) => {
      lookups.push(key)
      return { kind: 'tsw', id: issueId }
    },
  })
  const foreign = observer(foreignJira)
  const local = observer(proofJira)
  const latest = task => stateEvents(journal).findLast(event => event.evidence.source_reference.task_id === task).stateObservation
  for (let i = 0; i < 2; i++) {
    now += 20_000
    await snapshot()
    await foreign(journal)
    equal(latest('running').state, null)
    equal(latest('finished').state, null)
  }
  equal(journal.events().filter(event => event.event_type === 'worker.finished').length, 1)

  now += 20_000
  await snapshot()
  await local(journal)
  deepEqual(lookups, ['DEMO-8', 'DEMO-8', 'DEMO-8'])
  deepEqual(latest('running').state, { state: 'running', jiraIssue: identity })
  deepEqual(latest('finished').state, { state: 'finished', jiraIssue: identity })
  deepEqual(latest('conflicting').state, { state: 'finished', jiraIssue: identity })
  equal(latest('conflicting').evidence.source_reference.outcome_fingerprint, fingerprint)
  equal(latest('conflicting').evidence.source_reference.outcome_at, iso(receivedAt))
  equal(stateEvents(journal).some(event => event.evidence.source_reference.task_id === 'unproven'), false)
  const facts = journal.events().filter(event => event.event_type === 'worker.finished')
  equal(facts.length, 2)
  for (const fact of facts) {
    equal(fact.occurred_at, iso(receivedAt))
    equal(fact.evidence.source_reference.outcome_fingerprint, fingerprint)
  }

  now = receivedAt + 5 * 60_000 - 1000
  await snapshot()
  await local(journal)
  const last = latest('finished')
  equal(last.fresh_until, iso(receivedAt + 5 * 60_000))
  now += 1000
  await snapshot()
  await local(journal)
  deepEqual(latest('finished'), last)
  equal(journal.events().filter(event => event.event_type === 'worker.finished').length, 2)
})

test('exact release publication verifies from publish-time workflow proof even after body refresh and rejects tag-only, moved, and unverifiable tags', async t => {
  const { path } = await store(t)
  let journal = new Journal(path)
  t.after(() => journal.close())
  journal.registerSources([tagSource, releaseStateSource, productionSource])
  let now = baseTime
  const tag = 'v1.26.1'
  const sha = '5'.repeat(40)
  const otherSha = '6'.repeat(40)
  const publishedAt = iso(baseTime - 3_600_000)
  const runCreatedAt = iso(baseTime - 3_600_000 - 17_000)
  const runUpdatedAt = iso(baseTime - 3_600_000 + 4_000)
  const releaseUrl = `https://github.com/${tagRepository}/releases/tag/${tag}`
  const runUrl = `https://github.com/${tagRepository}/actions/runs/45431717731`
  const refreshedBody = [
    '<!-- native-production-release:start -->',
    `Tag [${tag}](https://github.com/${tagRepository}/tree/${tag}) · selected commit [${sha}](https://github.com/${tagRepository}/commit/${sha})`,
    `Snapshot: ${iso(baseTime - 600_000)} · [refresh run](https://github.com/${tagRepository}/actions/runs/45441153555)`,
    '<!-- native-production-release:end -->',
    '> Warning: Tag moved since this event',
  ].join('\n')

  let tags = [{ name: tag, commit: { sha } }]
  let releaseRecord = {
    repository: tagRepository, version: tag, sourceSha: sha, kind: 'production',
    github: { record: 'available', url: releaseUrl, body: refreshedBody, publishedAt, targetCommitish: sha, runsStatus: 'fresh' },
  }
  let workflowRuns = [{
    id: 45431717731, path: '.github/workflows/release-production.yml@refs/tags/v1.26.1',
    html_url: 'https://example.invalid/run', event: 'push', head_branch: tag, head_sha: sha,
    status: 'completed', conclusion: 'success', created_at: runCreatedAt, updated_at: runUpdatedAt,
  }]
  let workflowStatus = 200
  let runCalls = 0
  let revalidateRuns = false
  let catalogAgeMs = 1000
  let olderCatalogRefs = []
  let catalogConflictSha
  let beforeCatalogRefresh
  let workflowAbort

  const observe = releaseTagObserver({
    publishState: true,
    now: () => new Date(now),
    reader: githubReader({
      now: () => new Date(now),
      get: async (endpoint, etag) => {
        if (endpoint.startsWith(`repos/${tagRepository}/tags`)) {
          return { status: 200, headers: new Map([['x-ratelimit-remaining', '4000'], ['etag', '"tags"']]), body: JSON.stringify(tags) }
        }
        if (!endpoint.startsWith(`repos/${tagRepository}/actions/workflows/release-production.yml/runs?event=push`)) {
          return { status: 404, headers: new Map([['x-ratelimit-remaining', '4000']]), body: '{}' }
        }
        runCalls++
        workflowAbort?.abort()
        if (workflowStatus !== 200) return { status: workflowStatus, headers: new Map([['x-ratelimit-remaining', '4000']]), body: '{}' }
        if (!revalidateRuns && etag === '"runs"') return { status: 304, headers: new Map([['x-ratelimit-remaining', '4000'], ['etag', '"runs"']]), body: '' }
        return {
          status: 200,
          headers: new Map([['x-ratelimit-remaining', '4000'], ['etag', '"runs"']]),
          body: JSON.stringify({ total_count: workflowRuns.length, workflow_runs: workflowRuns }),
        }
      },
    }),
    fetchEndpoint: async url => {
      const refreshing = url.searchParams.has('refreshCatalog')
      if (refreshing) beforeCatalogRefresh?.()
      const record = catalogConflictSha && !refreshing ? { ...releaseRecord, sourceSha: catalogConflictSha } : releaseRecord
      return Response.json({
        ok: true,
        data: {
          releaseSource: { status: 'fresh', observedAt: iso(now - catalogAgeMs) },
          releases: record ? [record, ...olderCatalogRefs] : olderCatalogRefs,
        },
      })
    },
  })

  const releaseSource = () => journal.sources().find(source => source.source_id === releaseStateSource.source_id)
  const latestReleaseState = () => stateEvents(journal).findLast(event => event.stateObservation.topic === 'tinstar.state.release.cmsandbox.prod').stateObservation

  equal(await observe(journal), true)
  equal(releaseSource().health, 'ok')
  equal(releaseSource().reason, null)
  deepEqual(latestReleaseState().state, { tag, revision: sha, status: 'published', publishedRevision: sha })
  equal(latestReleaseState().evidence.source_reference.workflow_run_id, 45431717731)
  equal(latestReleaseState().evidence.source_reference.workflow_run_url, runUrl)
  equal(latestReleaseState().fresh_until, iso(now - catalogAgeMs + 120_000))

  // Conditional GET 304 reconfirms publication on subsequent polls without invalidation.
  now += 90_000
  equal(await observe(journal), true)
  equal(runCalls, 2)
  deepEqual(latestReleaseState().state, { tag, revision: sha, status: 'published', publishedRevision: sha })

  for (const time of [iso(Date.parse(runCreatedAt) - 1), iso(Date.parse(runUpdatedAt) + 1)]) {
    now += 90_000
    releaseRecord.github.publishedAt = time
    equal(await observe(journal), false)
    match(releaseSource().reason, /publication time/)
    deepEqual(latestReleaseState().state, { tag, revision: sha, status: 'tagged' })
  }
  now += 90_000
  releaseRecord.github.publishedAt = runCreatedAt
  equal(await observe(journal), true)
  deepEqual(latestReleaseState().state, { tag, revision: sha, status: 'published', publishedRevision: sha })
  releaseRecord.github.publishedAt = publishedAt

  const [pushRun] = workflowRuns
  revalidateRuns = true
  for (const changes of [{ event: 'workflow_run' }, { event: 'workflow_dispatch' }, { head_branch: 'main' }]) {
    workflowRuns = [{ ...pushRun, ...changes }]
    now += 90_000
    equal(await observe(journal), false)
    match(releaseSource().reason, /workflow run response is unreadable/)
    deepEqual(latestReleaseState().state, { tag, revision: sha, status: 'tagged' })
  }
  workflowRuns = [pushRun]
  revalidateRuns = false
  now += 90_000
  equal(await observe(journal), true)

  // Runtime state remains independent of release publication.
  const runtimeObserver = productionObserver({ snapshotFile: '/configured/readback.json', components: ['api'] }, {
    readSnapshot: async () => JSON.stringify({
      schema: 'cmsandbox.release.prod-snapshot', schema_version: 1, mode: 'live', captured_at: iso(now),
      components: { api: { status: 'observed', artifact_digest: `sha256:${'c'.repeat(64)}`, drift: [], drift_gaps: [],
        task_definition: 'arn:aws:ecs:us-east-1:000000000000:task-definition/example:9' } },
    }),
    now: () => new Date(now),
  })
  await runtimeObserver(journal)
  equal(stateEvents(journal).at(-1).stateObservation.topic, 'tinstar.state.deployment.cmsandbox.prod.api')
  deepEqual(latestReleaseState().state, { tag, revision: sha, status: 'published', publishedRevision: sha })

  // Branch target_commitish cannot satisfy exact publication.
  now += 90_000
  releaseRecord = { ...releaseRecord, github: { ...releaseRecord.github, targetCommitish: 'main' } }
  equal(await observe(journal), false)
  equal(releaseSource().health, 'partial')
  match(releaseSource().reason, /target_commitish/)
  deepEqual(latestReleaseState().state, { tag, revision: sha, status: 'tagged' })

  // Draft/prerelease, missing release, and stale catalog cannot satisfy exact publication.
  now += 90_000
  releaseRecord = { ...releaseRecord, kind: 'candidate', github: { ...releaseRecord.github, targetCommitish: sha } }
  equal(await observe(journal), false)
  match(releaseSource().reason, /draft or prerelease/)
  equal(latestReleaseState().state.publishedRevision, undefined)

  now += 90_000
  releaseRecord = null
  equal(await observe(journal), false)
  match(releaseSource().reason, /missing/)
  equal(latestReleaseState().state.publishedRevision, undefined)

  // Unavailable Actions proof exposes partial coverage and reason.
  now += 90_000
  releaseRecord = {
    repository: tagRepository, version: tag, sourceSha: sha, kind: 'production',
    github: { record: 'available', url: releaseUrl, body: refreshedBody, publishedAt, targetCommitish: sha },
  }
  workflowStatus = 503
  equal(await observe(journal), false)
  equal(releaseSource().health, 'partial')
  match(releaseSource().reason, /503/)
  equal(latestReleaseState().state.publishedRevision, undefined)

  // Stale catalog cannot verify publication.
  now += 90_000
  workflowStatus = 200
  catalogAgeMs = 130_000
  equal(await observe(journal), false)
  match(releaseSource().reason, /stale/)
  equal(latestReleaseState().state.publishedRevision, undefined)
  catalogAgeMs = 0

  // Moving the tag in the journal or across workflow runs permanently prevents verification for that tag.
  now += 90_000
  tags = [{ name: tag, commit: { sha: otherSha } }]
  releaseRecord = {
    repository: tagRepository, version: tag, sourceSha: otherSha, kind: 'production',
    github: { record: 'available', url: releaseUrl, body: refreshedBody, publishedAt, targetCommitish: otherSha },
  }
  workflowRuns = [{
    id: 45431717732, path: '.github/workflows/release-production.yml@refs/tags/v1.26.1',
    html_url: runUrl, event: 'push', head_branch: tag, head_sha: otherSha,
    status: 'completed', conclusion: 'success', created_at: runCreatedAt, updated_at: runUpdatedAt,
  }]
  equal(await observe(journal), false)
  equal(releaseSource().health, 'partial')
  match(releaseSource().reason, /tag moved/)
  deepEqual(latestReleaseState().state, { tag, revision: otherSha, status: 'tagged' })

  // Even a fresh tag with multiple workflow SHAs in Actions is rejected as moved.
  now += 90_000
  const nextTag = 'v1.27.0'
  tags = [{ name: tag, commit: { sha: otherSha } }, { name: nextTag, commit: { sha: otherSha } }]
  releaseRecord = {
    repository: tagRepository, version: nextTag, sourceSha: otherSha, kind: 'production',
    github: { record: 'available', url: `https://github.com/${tagRepository}/releases/tag/${nextTag}`,
      body: refreshedBody, publishedAt, targetCommitish: otherSha },
  }
  workflowRuns = [
    { id: 101, path: '.github/workflows/release-production.yml', event: 'push', head_branch: nextTag, head_sha: sha,
      status: 'completed', conclusion: 'success', created_at: runCreatedAt, updated_at: runUpdatedAt },
    { id: 102, path: '.github/workflows/release-production.yml', event: 'push', head_branch: nextTag, head_sha: otherSha,
      status: 'completed', conclusion: 'success', created_at: runCreatedAt, updated_at: runUpdatedAt },
  ]
  equal(await observe(journal), false)
  match(releaseSource().reason, /tag moved/)
  deepEqual(latestReleaseState().state, { tag: nextTag, revision: otherSha, status: 'tagged' })

  workflowRuns = [workflowRuns[1]]
  revalidateRuns = true
  journal.close()
  journal = new Journal(path)
  equal(journal.hasReleaseTagMoved(nextTag), true)
  now += 90_000
  equal(await observe(journal), false)
  deepEqual(latestReleaseState().state, { tag: nextTag, revision: otherSha, status: 'tagged' })

  revalidateRuns = false
  const restoredTag = 'v1.28.0'
  const restored = { name: restoredTag, commit: { sha } }
  tags = [restored]
  releaseRecord = {
    repository: tagRepository, version: restoredTag, sourceSha: sha, tagFreshness: 'fresh', kind: 'production',
    github: { record: 'available', publishedAt, targetCommitish: sha },
  }
  workflowRuns = [{ ...pushRun, head_branch: restoredTag }]
  now += 90_000
  equal(await observe(journal), true)
  deepEqual(latestReleaseState().state, { tag: restoredTag, revision: sha, status: 'published', publishedRevision: sha })

  tags = []
  now += 90_000
  equal(await observe(journal), false)
  tags = [restored]
  now += 90_000
  equal(await observe(journal), false)
  equal(journal.hasReleaseTagMoved(restoredTag), true)
  match(releaseSource().reason, /tag moved/)
  deepEqual(latestReleaseState().state, { tag: restoredTag, revision: sha, status: 'tagged' })

  const catalogTag = 'v1.29.0'
  tags = [{ name: catalogTag, commit: { sha } }]
  releaseRecord = { ...releaseRecord, version: catalogTag }
  workflowRuns = [{ ...pushRun, head_branch: catalogTag }]
  now += 90_000
  equal(await observe(journal), true)
  catalogConflictSha = otherSha
  catalogAgeMs = 500
  let stateAtRefresh
  beforeCatalogRefresh = () => {
    stateAtRefresh = { moved: journal.hasReleaseTagMoved(catalogTag), state: latestReleaseState().state }
  }
  now += 90_000
  equal(await observe(journal), false)
  deepEqual(stateAtRefresh, { moved: true, state: null })
  deepEqual(latestReleaseState().state, { tag: catalogTag, revision: sha, status: 'tagged' })

  const highestTag = 'v1.29.2'
  const olderTag = 'v1.29.1'
  tags = [highestTag, olderTag].map(name => ({ name, commit: { sha } }))
  releaseRecord = { ...releaseRecord, version: highestTag }
  workflowRuns = [{ ...pushRun, head_branch: highestTag }]
  catalogConflictSha = undefined
  beforeCatalogRefresh = undefined
  olderCatalogRefs = [{ repository: tagRepository, version: olderTag, sourceSha: otherSha }]
  now += 90_000
  equal(await observe(journal), true)
  equal(journal.hasReleaseTagMoved(highestTag), false)
  equal(journal.hasReleaseTagMoved(olderTag), true)

  olderCatalogRefs = []
  tags = [tags[1]]
  releaseRecord = { ...releaseRecord, version: olderTag }
  workflowRuns = [{ ...pushRun, head_branch: olderTag }]
  now += 90_000
  equal(await observe(journal), false)
  now += 90_000
  equal(await observe(journal), false)
  deepEqual(latestReleaseState().state, { tag: olderTag, revision: sha, status: 'tagged' })

  const workflowTag = 'v1.30.0'
  tags = [{ name: workflowTag, commit: { sha } }]
  releaseRecord = { ...releaseRecord, version: workflowTag }
  workflowRuns = [{ ...pushRun, head_branch: workflowTag }]
  catalogConflictSha = undefined
  beforeCatalogRefresh = undefined
  now += 90_000
  equal(await observe(journal), true)

  now += 90_000
  workflowRuns.push({ ...workflowRuns[0], id: 103, head_sha: otherSha })
  revalidateRuns = true
  workflowAbort = new AbortController()
  await observe(journal, workflowAbort.signal)
  journal.close()
  journal = new Journal(path)
  equal(journal.hasReleaseTagMoved(workflowTag), true)
  equal(latestReleaseState().state, null)
})
