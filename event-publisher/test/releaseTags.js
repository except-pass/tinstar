import { deepEqual, equal, match, ok, rejects } from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { githubReader } from '../github.js'
import { Journal } from '../journal.js'
import { releaseDeployedEventId, releaseDeployedEventType, releaseStateSource, releaseTagObserver, tagRepository, tagSource } from '../releaseTags.js'
import { recordStatePoll } from '../state.js'

const exec = promisify(execFile)
const cli = fileURLToPath(new URL('../events', import.meta.url))
const check = fileURLToPath(new URL('../cmsandbox-tag-wake.check.sh', import.meta.url))
const head = 'a'.repeat(40)
const moved = 'b'.repeat(40)
const old = 'c'.repeat(40)
const row = (name, sha = head) => ({ name, commit: { sha } })
const github = (body, { status = 200, remaining = '4000', extra = [] } = {}) => ({
  status, headers: new Map([['x-ratelimit-remaining', remaining], ['etag', '"test"'], ...extra]), body: JSON.stringify(body),
})

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'release-tags-'))
  const path = join(dir, 'journal.sqlite')
  let journal = new Journal(path)
  t.after(async () => {
    journal.close()
    await rm(dir, { recursive: true, force: true })
  })
  let time = Date.UTC(2026, 5, 1)
  const now = () => new Date(time)
  return {
    dir, path, now,
    poll: observe => { time += 120_000; return observe(journal) },
    events: () => journal.events({ type: 'tag' }),
    source: () => journal.sources().find(source => source.source_id === tagSource.source_id),
    register: () => journal.registerSources([tagSource]),
    reopen() { journal.close(); journal = new Journal(path); this.register() },
  }
}

test('cmsandbox poll baselines existing tags silently, keeps ref transitions and dedupes moved and restored identities across restart', async t => {
  const fixture = await setup(t)
  fixture.register()
  let pages = [
    [row('v1.9.0', old), row('v1.100.0-rc.1'), ...Array.from({ length: 98 }, (_, i) => row(`scratch-${i}`))],
    [row('v1.10.0')],
  ]
  let failed = false
  let cached = false
  const get = async (endpoint, etag) => {
    const page = Number(new URL(endpoint, 'https://api.github.com/').searchParams.get('page'))
    if (failed && page === 2) return github(null, { status: 503 })
    if (cached && etag === '"test"') return github(null, { status: 304 })
    return github(pages[page - 1] ?? [])
  }
  const observe = () => releaseTagObserver({ reader: githubReader({ get, now: fixture.now }), now: fixture.now,
    fetchEndpoint: async () => new Response(null, { status: 503 }) })
  let poll = observe()
  equal(await fixture.poll(poll), true)
  deepEqual(fixture.events(), [])

  cached = true
  await fixture.poll(poll)
  deepEqual(fixture.events(), [])
  cached = false
  fixture.reopen()
  poll = observe()
  await fixture.poll(poll)
  deepEqual(fixture.events(), [])

  pages[1] = [row('v1.10.0', moved), row('v1.11.0')]
  await fixture.poll(poll)
  pages[1] = [row('v1.10.0'), row('v1.11.0')]
  await fixture.poll(poll)
  pages[1] = [row('v1.10.0', moved), row('v1.11.0')]
  await fixture.poll(poll)
  const events = fixture.events()
  const created = events.find(event => event.evidence.source_reference.tag === 'v1.11.0')
  const [move, firstReturn, returned] = events.filter(event => event.evidence.source_reference.tag === 'v1.10.0')
  deepEqual(created.evidence.source_reference, { repository: tagRepository, tag: 'v1.11.0', sha: head })
  equal(created.evidence.action, 'created')
  equal(move.evidence.action, 'moved')
  deepEqual(move.change, { field: 'sha', before: head, after: moved })
  equal(firstReturn.event_type, 'tag.pushed')
  equal(returned.event_type, 'tag.ref.changed')
  equal(returned.evidence.push_event_id, move.event_id)

  pages[1] = [row('v1.11.0')]
  failed = true
  equal(await fixture.poll(poll), false)
  equal(await fixture.poll(poll), false)
  equal(fixture.source().health, 'unavailable')
  equal(fixture.events().length, 4)
  failed = false
  await fixture.poll(poll)
  equal(fixture.events().length, 4)
  fixture.reopen()
  await fixture.poll(observe())
  const deleted = fixture.events().at(-1)
  equal(deleted.event_type, 'tag.deleted')
  deepEqual(deleted.change, { field: 'sha', before: moved, after: null })
  pages[1].push(row('v1.10.0', moved))
  await fixture.poll(observe())
  const restored = fixture.events().at(-1)
  equal(restored.event_type, 'tag.ref.changed')
  equal(restored.evidence.action, 'restored')
  equal(fixture.events().filter(event => event.event_type === 'tag.pushed').length, 3)
})

test('same-SHA return of a seeded tag journals only a ref transition', async t => {
  const fixture = await setup(t)
  fixture.register()
  const tag = row('v1.10.0')
  let tags = [tag]
  let enrichmentReads = 0
  const observe = releaseTagObserver({
    reader: githubReader({ get: async () => github(tags), now: fixture.now }),
    now: fixture.now,
    fetchEndpoint: async () => {
      enrichmentReads++
      return new Response(null, { status: 503 })
    },
  })
  await fixture.poll(observe)
  tags = []
  await fixture.poll(observe)
  tags = [tag]
  await fixture.poll(observe)
  const [restored] = fixture.events()
  deepEqual(fixture.events().map(event => event.event_type), ['tag.ref.changed'])
  equal(restored.evidence.action, 'restored')
  equal(enrichmentReads, 0)
})

test('a limited or overlapping inventory cannot establish a baseline or delete tags', async t => {
  const fixture = await setup(t)
  fixture.register()
  let calls = 0
  const first = [row('v1.2.3'), ...Array.from({ length: 99 }, (_, i) => row(`scratch-${i}`))]
  const get = async (_, __) => {
    calls++
    return calls === 1 ? github(first, { remaining: '999', extra: [['x-ratelimit-reset', String(fixture.now().getTime() / 1000 + 600)]] }) :
      github(calls === 2 ? first : [row('v1.2.3', moved)])
  }
  const poll = releaseTagObserver({ reader: githubReader({ get, now: fixture.now }), now: fixture.now })
  equal(await fixture.poll(poll), false)
  match(fixture.source().reason, /quota reserve/)
  equal(calls, 1)
  equal(await fixture.poll(poll), false)
  equal(calls, 1)
  const restarted = releaseTagObserver({ reader: githubReader({ get, now: fixture.now }), now: fixture.now })
  equal(await fixture.poll(restarted), false)
  match(fixture.source().reason, /tag pages overlapped/)
  deepEqual(fixture.events(), [])
})

test('exact-SHA Releases evidence follows the base push and the Main check emits pushes only once', async t => {
  const fixture = await setup(t)
  fixture.register()
  const version = 'v2.1.0'
  const url = `https://github.com/${tagRepository}`
  const cardId = '7'.repeat(32)
  const pull = (number, fields = {}) => ({ url: `${url}/pull/${number}`, state: 'merged', freshness: 'fresh', mergeSha: old,
    links: [{ cardId, active: true }], ...fields })
  const run = (id, fields = {}) => ({ id, url: `${url}/actions/runs/${id}`, sha: head,
    status: 'in_progress', workflow: '.github/workflows/component.yml', attempt: 1, conclusion: null, ...fields })
  const release = {
    repository: tagRepository, version, sourceSha: moved, kind: 'production', membership: { status: 'complete' },
    pulls: [pull(1), pull(2, { freshness: 'stale' })],
    containedPulls: [{ pull: pull(3).url, mergeSha: old, state: 'included' }, { pull: pull(4).url, mergeSha: moved, state: 'included' }],
    github: { runsStatus: 'fresh', runs: [run(4), run(5, { sha: moved }), run(6, { url: `${url}/actions/runs/7` })] },
  }
  let tags = [row('v2.0.0', old)]
  let associationsComplete = true
  let releasesUnavailable = false
  let inventoryUnavailable = false
  let associatedPulls = [pull(1), pull(3), pull(4), pull(7, { exceptions: [`Linked card unavailable: ${cardId}`] })]
  release.pulls.push(pull(8))
  associatedPulls.push(pull(8, { exceptions: [`Linked card unavailable: ${cardId}`] }))
  release.containedPulls.push({ pull: pull(7).url, mergeSha: old, state: 'included' })
  release.github.runsStatus = 'unknown'

  const ssh = join(fixture.dir, 'ssh')
  await writeFile(ssh, `#!/bin/bash
if [[ \$FAIL_SSH ]]; then exit 255; fi
run_remote() {
  [[ \$3 == --db && \$4 == /home/farm/srv/event-publisher/data/journal.sqlite ]] || exit 2
  "\$1" "\$2" "\$3" "\$FIXTURE_DB" "\${@:5}"
}
eval "run_remote \${@: -1}"
`, { mode: 0o700 })
  const cursor = join(fixture.dir, 'cursor')
  const env = { ...process.env, PATH: `${fixture.dir}:${process.env.PATH}`, TAG_WAKE_CURSOR: cursor,
    TAG_WAKE_REMOTE_EVENTS: cli, TAG_WAKE_REMOTE_DB: '', FIXTURE_DB: fixture.path }
  const observer = releaseTagObserver({
    reader: githubReader({ get: async () => inventoryUnavailable ? github(null, { status: 503 }) : github(tags) }), now: fixture.now,
    fetchEndpoint: async endpoint => {
      equal(endpoint.searchParams.get('tag'), version)
      equal(fixture.events()[0].label, 'tag pushed')
      if (releasesUnavailable) return new Response(null, { status: 503 })
      return Response.json({ ok: true, data: { releases: [release], releaseSource: { status: 'partial' },
        associationsComplete, pulls: associatedPulls } })
    },
  })
  await fixture.poll(observer)
  equal((await exec(check, [], { env })).stdout, '')
  fixture.reopen()
  await fixture.poll(observer)
  equal((await exec(check, [], { env })).stdout, '')
  tags.push(row(version))
  await fixture.poll(observer)
  const [push] = fixture.events()
  equal(push.occurred_at, null)
  equal(push.observed_at, fixture.now().toISOString())
  const conflict = fixture.events().at(-1)
  deepEqual(fixture.events().map(event => event.event_type), ['tag.pushed', 'tag.catalog.conflict'])
  release.sourceSha = head
  inventoryUnavailable = true
  equal(await fixture.poll(observer), false)
  equal(fixture.source().health, 'unavailable')
  inventoryUnavailable = false
  const evidence = fixture.events().at(-1)
  equal(evidence.event_type, 'tag.evidence.updated')
  equal(evidence.evidence.push_event_id, push.event_id)
  deepEqual(evidence.change.after.pulls.items, [
    { url: pull(1).url, merge_sha: old, basis: 'range' },
    { url: pull(3).url, merge_sha: old, basis: 'ancestry' },
    { url: pull(8).url, merge_sha: old, basis: 'range' },
  ])
  deepEqual(evidence.change.after.cards.items.map(card => card.url), [
    `https://www.notion.so/${cardId}`, `https://www.notion.so/${cardId}`,
  ])
  deepEqual(evidence.change.after.runs.items.map(({ id, status, freshness }) => [id, status, freshness]),
    [[4, 'in_progress', 'last_known']])
  fixture.reopen()
  await fixture.poll(observer)
  deepEqual(fixture.events(), [push, conflict, evidence])

  associationsComplete = false
  release.membership.status = 'pending'
  release.pulls = [pull(9)]
  release.github.runs = [run(10)]
  await fixture.poll(observer)
  const partial = fixture.events().at(-1).change.after
  equal(partial.pulls.coverage, 'pending')
  deepEqual(partial.pulls.items.map(item => item.url), [1, 3, 8, 9].map(number => pull(number).url))
  equal(partial.cards.coverage, 'unknown')
  deepEqual(partial.cards.items, evidence.change.after.cards.items)
  equal(partial.runs.coverage, 'unknown')
  deepEqual(partial.runs.items.map(item => item.id), [4, 10])

  associationsComplete = true
  associatedPulls = [pull(1, { exceptions: [`Linked card unavailable: ${cardId}`] }), pull(3), pull(4)]
  release.containedPulls = []
  release.membership.status = 'complete'
  await fixture.poll(observer)
  const retired = fixture.events().at(-1).change.after.cards
  equal(retired.coverage, 'partial')
  deepEqual(retired.items.map(item => item.pull), [pull(3).url])

  associatedPulls = [pull(9, { exceptions: [`Linked card unavailable: ${cardId}`] })]
  release.github.runsStatus = 'fresh'
  await fixture.poll(observer)
  const corrected = fixture.events().at(-1).change.after
  deepEqual(corrected.pulls, { coverage: 'complete', items: [{ url: pull(9).url, merge_sha: old, basis: 'range' }] })
  deepEqual(corrected.cards, { coverage: 'complete', items: [] })
  deepEqual(corrected.runs.items.map(({ id, freshness }) => [id, freshness]), [[10, 'fresh']])

  inventoryUnavailable = true
  releasesUnavailable = true
  equal(await fixture.poll(observer), false)
  equal(fixture.source().health, 'unavailable')
  inventoryUnavailable = false
  const unavailable = fixture.events().at(-1).change.after
  deepEqual(unavailable.pulls, corrected.pulls)
  deepEqual(unavailable.cards, corrected.cards)
  deepEqual(unavailable.runs, { coverage: 'unknown', items: [{ ...corrected.runs.items[0], freshness: 'last_known' }] })

  releasesUnavailable = false
  release.github.runs = []
  await fixture.poll(observer)
  deepEqual(fixture.events().at(-1).change.after.runs, { coverage: 'complete', items: [] })
  release.github.runs = [run(11)]
  await fixture.poll(observer)
  deepEqual(fixture.events().at(-1).change.after.runs.items.map(item => item.id), [11])

  tags = [row('v2.0.0', old)]
  await fixture.poll(observer)
  await fixture.poll(observer)
  const last = fixture.events().at(-1)
  equal(last.event_type, 'tag.deleted')

  const first = await exec(check, [], { env })
  equal(first.stdout, `tag pushed ${tagRepository} ${version} ${head} ${push.observed_at} created #${push.sequence}\n`)
  equal(await readFile(cursor, 'utf8'), `${last.sequence}\n`)
  equal((await exec(check, [], { env })).stdout, '')
  await rejects(exec(check, [], { env: { ...env, FAIL_SSH: '1' } }), { code: 1, stdout: '' })
  equal(await readFile(cursor, 'utf8'), `${last.sequence}\n`)
})

test('shared GitHub reader uses status and headers for backoff', async () => {
  for (const [status, extra, backoff] of [[403, [], false], [403, [['retry-after', '60']], true], [429, [], true]]) {
    let calls = 0
    const reader = githubReader({ get: async () => ++calls === 1
      ? github({ message: 'secondary rate limit' }, { status, extra })
      : github([]) })
    const read = () => reader.sample('tags', undefined, value => value)
    await rejects(read(), backoff ? /back off/ : /HTTP 403/)
    if (backoff) await rejects(read(), /back off/)
    else deepEqual((await read()).value, [])
    equal(calls, backoff ? 1 : 2)
  }
})

test('overlapping GitHub responses keep the longest backoff and its reason', async () => {
  const retry = github(null, { status: 429, extra: [['retry-after', '3600']] })
  const quota = github(null, { status: 403, remaining: '999', extra: [['x-ratelimit-reset', '600']] })
  for (const responses of [[retry, quota], [quota, retry]]) {
    const requests = []
    let time = 0
    const reader = githubReader({
      now: () => new Date(time),
      get: () => new Promise(resolve => requests.push(resolve)),
    })
    const read = path => reader.sample(path, undefined, value => value)
    const pending = [read('tags'), read('pulls')]
    requests[0](responses[0])
    await rejects(pending[0], responses[0] === retry ? /back off/ : /quota reserve/)
    requests[1](responses[1])
    await rejects(pending[1], /back off/)
    time = 900_000
    equal(reader.deferred(), 'GitHub asked the observer to back off')
    await rejects(read('tags'), /back off/)
    equal(requests.length, 2)
    time = 3_600_000
    equal(reader.deferred(), null)
  }
})

test('a superseded tag is invalidated if enrichment is interrupted after inventory commit', async t => {
  const { path } = await setup(t)
  const journal = new Journal(path)
  t.after(() => journal.close())
  journal.registerSources([tagSource, releaseStateSource])
  const tag = 'v1.0.0'
  const nextTag = 'v2.0.0'
  const topic = 'tinstar.state.release.cmsandbox.prod'
  let now = Date.UTC(2026, 5, 1, 1)
  let tags = [[tag, head]]
  const catalogAt = new Date(now).toISOString()
  const body = [
    '<!-- native-production-release:start -->',
    `Tag [${tag}](https://github.com/${tagRepository}/tree/${tag}) · selected commit [${head}](https://github.com/${tagRepository}/commit/${head})`,
    `Snapshot: ${catalogAt}`,
    '<!-- native-production-release:end -->',
  ].join('\n')
  const controller = new AbortController()
  const observe = releaseTagObserver({ publishState: true, now: () => new Date(now),
    reader: { sample: async () => ({ value: tags }) },
    fetchEndpoint: async url => {
      equal(url.searchParams.get('awaitCatalog'), '1')
      if (url.searchParams.get('tag') === nextTag) {
        controller.abort()
        return new Response(null, { status: 503 })
      }
      return Response.json({ ok: true, data: {
        releaseSource: { status: 'fresh', observedAt: catalogAt },
        releases: [{ repository: tagRepository, version: tag, sourceSha: head, kind: 'production',
          github: { record: 'available', body, publishedAt: catalogAt } }],
      } })
    },
  })
  const latestState = db => db.events({ after: db.latestLiveStateSequence(topic) - 1, limit: 1 })[0].stateObservation
  await observe(journal)
  const tagged = latestState(journal)
  deepEqual(tagged.state, { tag, revision: head, status: 'tagged' })
  now += 1000
  ok(Date.parse(tagged.fresh_until) > now)
  tags = [[tag, head], [nextTag, moved]]
  await observe(journal, controller.signal)
  equal(controller.signal.aborted, true)
  const reopened = new Journal(path)
  t.after(() => reopened.close())
  equal(reopened.latestReleaseTag().tag, nextTag)
  equal(latestState(reopened).state, null)
})

test('release state requires explicit tag collection', async t => {
  const { dir, path } = await setup(t)
  const config = join(dir, 'publisher.json')
  await writeFile(config, JSON.stringify({ github: { cmsandboxTags: false, cmsandboxReleaseState: true } }))
  await rejects(exec(cli, ['observe', '--config', config, '--db', path]), {
    code: 2,
    stderr: /cmsandboxReleaseState requires github.cmsandboxTags to be true/,
  })
})

test('a pending latest tag uses the legacy enrichment read alongside release state', async t => {
  const { path } = await setup(t)
  const journal = new Journal(path)
  t.after(() => journal.close())
  journal.registerSources([tagSource, releaseStateSource])
  const tag = 'v1.1.0'
  let now = Date.UTC(2026, 5, 1)
  let tags = [['v1.0.0', old]]
  const reads = []
  const observe = releaseTagObserver({ publishState: true, now: () => new Date(now),
    reader: { sample: async () => ({ value: tags }) },
    fetchEndpoint: async url => {
      const selecting = url.searchParams.get('tag')
      const awaitCatalog = url.searchParams.get('awaitCatalog')
      reads.push([selecting, awaitCatalog])
      const release = { repository: tagRepository, version: tag, sourceSha: head, kind: 'production' }
      return Response.json({ ok: true, data: { releaseSource: { status: 'fresh' },
        releases: [awaitCatalog ? release : { ...release, github: { runsStatus: 'fresh', runs: [
          { id: 1, sha: head, url: `https://github.com/${tagRepository}/actions/runs/1`, workflow: 'Example', status: 'completed' },
        ] } }] } })
    },
  })
  await observe(journal)
  reads.length = 0
  now += 90_000
  tags = [...tags, [tag, head]]
  await observe(journal)
  deepEqual(reads, [[tag, '1'], [tag, null]])
  const evidence = journal.events({ type: 'tag' }).at(-1)
  equal(evidence.event_type, 'tag.evidence.updated')
  deepEqual(evidence.change.after.runs.items.map(run => run.id), [1])
})

test('a successful nine-second machine catalog read preserves tag freshness', async t => {
  const { path } = await setup(t)
  const journal = new Journal(path)
  t.after(() => journal.close())
  journal.registerSources([tagSource, releaseStateSource])
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.mock.method(AbortSignal, 'timeout', ms => {
    const controller = new AbortController()
    setTimeout(() => controller.abort(), ms)
    return controller.signal
  })
  const tag = 'v1.0.0'
  const observed = Date.UTC(2026, 5, 1)
  const catalogAt = new Date(observed).toISOString()
  let now = observed
  const body = [
    '<!-- native-production-release:start -->',
    `Tag [${tag}](https://github.com/${tagRepository}/tree/${tag}) · selected commit [${head}](https://github.com/${tagRepository}/commit/${head})`,
    `Snapshot: ${catalogAt}`,
    '<!-- native-production-release:end -->',
  ].join('\n')
  const observe = releaseTagObserver({ publishState: true, now: () => new Date(now),
    reader: { sample: async () => ({ value: [[tag, head]] }) },
    fetchEndpoint: async (url, { signal }) => {
      equal(url.searchParams.get('awaitCatalog'), '1')
      now += 9000
      t.mock.timers.tick(9000)
      signal.throwIfAborted()
      return Response.json({ ok: true, data: {
        releaseSource: { status: 'fresh', observedAt: catalogAt },
        releases: [{ repository: tagRepository, version: tag, sourceSha: head, kind: 'production',
          github: { record: 'available', body, publishedAt: catalogAt } }],
      } })
    },
  })
  equal(await observe(journal, new AbortController().signal), false)
  const state = journal.events({ type: 'release' }).at(-1).stateObservation
  deepEqual(state.state, { tag, revision: head, status: 'tagged' })
  equal(state.observed_at, new Date(observed + 9000).toISOString())
  equal(state.fresh_until, new Date(observed + 9000 + 270_000).toISOString())
})

test('a disputed tag stays ineligible across restart during catalog 503 until healthy exact confirmation', async t => {
  const { path } = await setup(t)
  const tag = 'v1.0.0'
  const topic = 'tinstar.state.release.cmsandbox.prod'
  let now = Date.UTC(2026, 5, 1)
  let catalogMode = 'confirmed'
  const controller = new AbortController()
  const makeObserver = () => releaseTagObserver({
    publishState: true,
    now: () => new Date(now),
    reader: { sample: async () => ({ value: [[tag, head]] }) },
    fetchEndpoint: async url => {
      if (url.searchParams.has('refreshCatalog')) {
        controller.abort()
        return new Response(null, { status: 503 })
      }
      if (catalogMode === '503') return new Response(null, { status: 503 })
      const sourceSha = catalogMode === 'conflict' ? moved : head
      return Response.json({
        ok: true,
        data: {
          releaseSource: { status: 'partial',
            observedAt: new Date(now - 1000).toISOString() },
          releases: [{ repository: tagRepository, version: tag, sourceSha, kind: 'production',
            tagFreshness: catalogMode === 'partial' ? undefined : 'fresh' }],
        },
      })
    },
  })
  const latestState = db => db.events({ after: db.latestLiveStateSequence(topic) - 1, limit: 1 })[0].stateObservation
  const releaseHealth = db => db.sources().find(source => source.source_id === releaseStateSource.source_id)

  const firstJournal = new Journal(path)
  firstJournal.registerSources([tagSource, releaseStateSource])
  const firstObserver = makeObserver()
  await firstObserver(firstJournal)
  deepEqual(latestState(firstJournal).state, { tag, revision: head, status: 'tagged' })
  catalogMode = 'conflict'
  now += 75_000
  await firstObserver(firstJournal, controller.signal)
  equal(controller.signal.aborted, true)
  equal(latestState(firstJournal).state, null)
  equal(releaseHealth(firstJournal).health, 'unavailable')
  equal(releaseHealth(firstJournal).reason, 'release catalog conflicts with the latest tag inventory')
  equal(firstJournal.hasReleaseTagConflict(`${tag}/${head}`), true)
  const disputeSequence = firstJournal.latestLiveStateSequence(topic)
  firstJournal.close()

  catalogMode = '503'
  now += 75_000
  const restartedJournal = new Journal(path)
  t.after(() => restartedJournal.close())
  const restartedObserver = makeObserver()
  await restartedObserver(restartedJournal)
  equal(latestState(restartedJournal).state, null)
  equal(releaseHealth(restartedJournal).health, 'unavailable')
  equal(releaseHealth(restartedJournal).reason, 'release catalog conflicts with the latest tag inventory')
  catalogMode = 'partial'
  now += 75_000
  await restartedObserver(restartedJournal)
  equal(latestState(restartedJournal).state, null)
  equal(restartedJournal.hasReleaseTagConflict(`${tag}/${head}`), true)
  equal(restartedJournal.events({ type: 'release', after: disputeSequence })
    .some(event => event.stateObservation.state !== null), false)

  catalogMode = 'confirmed'
  now += 75_000
  await restartedObserver(restartedJournal)
  deepEqual(latestState(restartedJournal).state, { tag, revision: head, status: 'tagged' })
  equal(restartedJournal.hasReleaseTagConflict(`${tag}/${head}`), false)
})

test('a later legacy inventory failure preserves disputes for retained tags on upgrade', async t => {
  const { path } = await setup(t)
  const tag = 'v2.0.0'
  const earlierTag = 'v1.0.0'
  const id = `release:${tagRepository}:prod`
  const topic = 'tinstar.state.release.cmsandbox.prod'
  let now = Date.UTC(2026, 5, 1)
  const observedAt = new Date(now).toISOString()
  const legacy = new Journal(path)
  legacy.registerSources([tagSource, releaseStateSource])
  legacy.recordReleaseTags({ startedAt: observedAt, observedAt,
    tags: new Map([[earlierTag, old], [tag, head]]), reason: null })
  recordStatePoll(legacy, releaseStateSource, { startedAt: observedAt, observedAt, maxAgeMs: 270_000,
    reason: 'release catalog conflicts with the latest tag inventory',
    samples: [{ id, topic, state: null, evidence: {} }],
  })
  now += 75_000
  const failedAt = new Date(now).toISOString()
  const reason = 'GitHub tag inventory could not be read'
  legacy.recordReleaseTags({ startedAt: failedAt, observedAt: failedAt, reason }, () =>
    recordStatePoll(legacy, releaseStateSource, { startedAt: failedAt, observedAt: failedAt, maxAgeMs: 270_000,
      reason, samples: [{ id, topic, state: null, evidence: {} }],
    }, { inTransaction: true }))
  legacy.close()
  const db = new DatabaseSync(path)
  db.exec('DROP TABLE release_tag_conflicts')
  db.close()

  const upgraded = new Journal(path)
  t.after(() => upgraded.close())
  now += 75_000
  const observe = releaseTagObserver({ publishState: true, now: () => new Date(now),
    reader: { sample: async () => ({ value: [[earlierTag, old], [tag, head]] }) },
    fetchEndpoint: async () => new Response(null, { status: 503 }),
  })
  await observe(upgraded)
  equal(upgraded.events({ type: 'release' }).at(-1).stateObservation.state, null)
  equal(upgraded.hasReleaseTagConflict(`${tag}/${head}`), true)
  equal(upgraded.hasReleaseTagConflict(`${earlierTag}/${old}`), true)
})

function workflowRun({ id, path, event = 'push', head_branch, head_sha = head, status = 'completed', conclusion = 'success', run_attempt = 1, created_at, updated_at, display_title = null, name = null }) {
  return { id, path, event, head_branch, head_sha, status, conclusion, run_attempt, created_at, updated_at, display_title, name }
}

test('cmsandbox.release.deployed waits for all four workflows and a post-deploy Release production run, handles v1.29.0-style reruns and partial failure, and dedupes across restarts', async t => {
  const fixture = await setup(t)
  fixture.register()
  const tag = 'v1.29.0'
  let tags = [row(tag, head)]
  let workflowCalls = 0
  let runsByWorkflow = {
    'release-applications.yml': [
      workflowRun({
        id: 50310491251, path: '.github/workflows/release-applications.yml@refs/tags/v1.29.0',
        head_branch: tag, status: 'in_progress', conclusion: null, run_attempt: 1,
        created_at: '2026-06-01T00:00:17Z', updated_at: '2026-06-01T00:05:00Z',
      }),
    ],
    'release-ra-applications.yml': [
      workflowRun({
        id: 50310490030, path: '.github/workflows/release-ra-applications.yml@refs/tags/v1.29.0',
        head_branch: tag, status: 'completed', conclusion: 'success', run_attempt: 1,
        created_at: '2026-06-01T00:00:17Z', updated_at: '2026-06-01T00:10:00Z',
      }),
    ],
    'release-ra-manager.yml': [
      workflowRun({
        id: 50310490093, path: '.github/workflows/release-ra-manager.yml@refs/tags/v1.29.0',
        head_branch: tag, status: 'completed', conclusion: 'success', run_attempt: 2,
        created_at: '2026-06-01T00:00:17Z', updated_at: '2026-06-01T00:41:48Z',
      }),
    ],
    'release-production.yml': [
      // Initial push run failed, and an unrelated branch run was skipped.
      workflowRun({
        id: 50310489168, path: '.github/workflows/release-production.yml@refs/tags/v1.29.0',
        event: 'push', head_branch: tag, status: 'completed', conclusion: 'failure', run_attempt: 1,
        created_at: '2026-06-01T00:00:16Z', updated_at: '2026-06-01T00:01:00Z',
        display_title: `Release production — ${tag} (record only)`,
      }),
      workflowRun({
        id: 50314172094, path: '.github/workflows/release-production.yml',
        event: 'workflow_run', head_branch: 'main', head_sha: moved, status: 'completed', conclusion: 'failure', run_attempt: 1,
        created_at: '2026-06-01T00:20:36Z', updated_at: '2026-06-01T00:21:00Z',
        display_title: `Release production — ${tag} (record only)`,
      }),
      workflowRun({
        id: 50321006128, path: '.github/workflows/release-production.yml',
        event: 'workflow_run', head_branch: 'main', head_sha: moved, status: 'completed', conclusion: 'skipped', run_attempt: 1,
        created_at: '2026-06-01T00:50:00Z', updated_at: '2026-06-01T00:50:05Z',
        display_title: 'Release production — main (record only)',
      }),
    ],
  }
  const makeObserver = () => releaseTagObserver({
    now: fixture.now,
    fetchEndpoint: async () => new Response(null, { status: 503 }),
    reader: githubReader({
      now: fixture.now,
      get: async endpoint => {
        if (endpoint.startsWith(`repos/${tagRepository}/tags`)) return github(tags)
        workflowCalls++
        const url = new URL(endpoint, 'https://api.github.com/')
        const matchWorkflow = /\/actions\/workflows\/([^/]+)\/runs/.exec(url.pathname)
        const branch = url.searchParams.get('branch')
        const rows = (runsByWorkflow[matchWorkflow?.[1]] ?? [])
          .filter(run => !branch || run.head_branch === branch)
        return github({ total_count: rows.length, workflow_runs: rows })
      },
    }),
  })

  let observe = makeObserver()
  // One deploy workflow is still in progress: no deployed event yet.
  equal(await fixture.poll(observe), true)
  equal(fixture.events().some(event => event.event_type === releaseDeployedEventType), false)

  // All 3 deploy workflows complete, but latest Release production run predates the last deploy completion: still wait.
  runsByWorkflow['release-applications.yml'][0].status = 'completed'
  runsByWorkflow['release-applications.yml'][0].conclusion = 'success'
  runsByWorkflow['release-applications.yml'][0].updated_at = '2026-06-01T00:12:00Z'
  await fixture.poll(observe)
  equal(fixture.events().some(event => event.event_type === releaseDeployedEventType), false)

  // A new post-deploy Release production workflow_run is queued/in_progress: still wait.
  runsByWorkflow['release-production.yml'].unshift(workflowRun({
    id: 50329396797, path: '.github/workflows/release-production.yml',
    event: 'workflow_run', head_branch: 'main', head_sha: moved, status: 'in_progress', conclusion: null, run_attempt: 1,
    created_at: '2026-06-01T00:41:49Z', updated_at: '2026-06-01T00:41:55Z',
    display_title: `Release production — ${tag} (record only)`,
  }))
  await fixture.poll(observe)
  equal(fixture.events().some(event => event.event_type === releaseDeployedEventType), false)

  // Once the post-deploy Release production run succeeds, emit once with all four green.
  runsByWorkflow['release-production.yml'][0].status = 'completed'
  runsByWorkflow['release-production.yml'][0].conclusion = 'success'
  runsByWorkflow['release-production.yml'][0].updated_at = '2026-06-01T00:42:10Z'
  await fixture.poll(observe)
  const deployed = fixture.events().filter(event => event.event_type === releaseDeployedEventType)
  equal(deployed.length, 1)
  equal(deployed[0].event_id, releaseDeployedEventId(tagRepository, tag))
  deepEqual(deployed[0].change.after, {
    repo: tagRepository,
    tag,
    sha: head,
    outcome: 'succeeded',
    workflows: [
      {
        name: 'Release production',
        conclusion: 'success',
        run_attempt: 1,
        run_url: `https://github.com/${tagRepository}/actions/runs/50329396797`,
      },
      {
        name: 'Release applications',
        conclusion: 'success',
        run_attempt: 1,
        run_url: `https://github.com/${tagRepository}/actions/runs/50310491251`,
      },
      {
        name: 'Release RA applications',
        conclusion: 'success',
        run_attempt: 1,
        run_url: `https://github.com/${tagRepository}/actions/runs/50310490030`,
      },
      {
        name: 'Release RA then Manager',
        conclusion: 'success',
        run_attempt: 2,
        run_url: `https://github.com/${tagRepository}/actions/runs/50310490093`,
      },
    ],
  })

  // Re-poll and restart with reopened journal: no duplicate event and no extra workflow API reads.
  const callsAfterEmit = workflowCalls
  await fixture.poll(observe)
  fixture.reopen()
  observe = makeObserver()
  await fixture.poll(observe)
  equal(workflowCalls, callsAfterEmit)
  equal(fixture.events().filter(event => event.event_type === releaseDeployedEventType).length, 1)

  // A new tag v1.30.0 supersedes before v1.31.0 arrives; only v1.31.0 settles with partial failure.
  const partialTag = 'v1.31.0'
  tags = [row('v1.30.0', old), row(tag, head)]
  runsByWorkflow = {
    'release-applications.yml': [
      workflowRun({
        id: 600001, path: '.github/workflows/release-applications.yml',
        head_branch: 'v1.30.0', head_sha: old, status: 'in_progress', conclusion: null, run_attempt: 1,
        created_at: '2026-06-01T01:00:00Z', updated_at: '2026-06-01T01:01:00Z',
      }),
      workflowRun({
        id: 600011, path: '.github/workflows/release-applications.yml',
        head_branch: partialTag, head_sha: moved, status: 'completed', conclusion: 'success', run_attempt: 1,
        created_at: '2026-06-01T01:05:00Z', updated_at: '2026-06-01T01:10:00Z',
      }),
    ],
    'release-ra-applications.yml': [
      workflowRun({
        id: 600012, path: '.github/workflows/release-ra-applications.yml',
        head_branch: partialTag, head_sha: moved, status: 'completed', conclusion: 'failure', run_attempt: 2,
        created_at: '2026-06-01T01:05:00Z', updated_at: '2026-06-01T01:12:00Z',
      }),
    ],
    'release-ra-manager.yml': [
      workflowRun({
        id: 600013, path: '.github/workflows/release-ra-manager.yml',
        head_branch: partialTag, head_sha: moved, status: 'completed', conclusion: 'success', run_attempt: 1,
        created_at: '2026-06-01T01:05:00Z', updated_at: '2026-06-01T01:15:00Z',
      }),
    ],
    'release-production.yml': [
      workflowRun({
        id: 600014, path: '.github/workflows/release-production.yml',
        event: 'workflow_run', head_branch: 'main', head_sha: old, status: 'completed', conclusion: 'success', run_attempt: 1,
        created_at: '2026-06-01T01:15:01Z', updated_at: '2026-06-01T01:15:20Z',
        display_title: `Release production — ${partialTag} (record only)`,
      }),
    ],
  }
  await fixture.poll(observe)
  tags = [row(partialTag, moved), row('v1.30.0', old), row(tag, head)]
  await fixture.poll(observe)

  const partial = fixture.events().filter(event => event.event_type === releaseDeployedEventType)
  equal(partial.length, 2)
  equal(partial[1].change.after.tag, partialTag)
  equal(partial[1].change.after.outcome, 'partial_failure')
  equal(partial[1].change.after.workflows[2].conclusion, 'failure')
  equal(partial[1].change.after.workflows[2].run_attempt, 2)

  // A subsequent rerun to success does not re-emit for the already-settled tag.
  runsByWorkflow['release-ra-applications.yml'][0].conclusion = 'success'
  runsByWorkflow['release-ra-applications.yml'][0].run_attempt = 3
  await fixture.poll(observe)
  equal(fixture.events().filter(event => event.event_type === releaseDeployedEventType).length, 2)
})

test('cmsandbox.release.deployed paginates Release production and matches workflow_dispatch', async t => {
  const fixture = await setup(t)
  fixture.register()
  const tag = 'v1.32.0'
  const tags = [row(tag, head)]
  const unrelatedMainRun = id => workflowRun({
    id, path: '.github/workflows/release-production.yml',
    event: 'workflow_run', head_branch: 'main', head_sha: moved, status: 'completed', conclusion: 'skipped', run_attempt: 1,
    created_at: '2026-06-01T02:30:00Z', updated_at: '2026-06-01T02:30:05Z',
    display_title: 'Release production — main (record only)',
  })
  const page1 = Array.from({ length: 100 }, (_, i) => unrelatedMainRun(700200 + i))
  const page2 = [
    workflowRun({
      id: 700100, path: '.github/workflows/release-production.yml',
      event: 'workflow_dispatch', head_branch: 'main', head_sha: moved, status: 'completed', conclusion: 'success', run_attempt: 1,
      created_at: '2026-06-01T02:20:01Z', updated_at: '2026-06-01T02:20:20Z',
      display_title: `Release production — ${tag} (record only)`,
    }),
  ]
  let productionRuns = [...page1, ...page2, ...Array.from({ length: 399 }, (_, i) => ({
    ...unrelatedMainRun(701000 + i), created_at: '2026-06-01T02:15:00Z',
  })), { ...page2[0], id: 702000, status: 'queued', conclusion: null, created_at: '2026-06-01T02:10:00Z' }]
  const deployRuns = {
    'release-applications.yml': workflowRun({
      id: 700001, path: '.github/workflows/release-applications.yml',
      head_branch: tag, status: 'completed', conclusion: 'success', run_attempt: 1,
      created_at: '2026-06-01T02:00:00Z', updated_at: '2026-06-01T02:10:00Z',
    }),
    'release-ra-applications.yml': workflowRun({
      id: 700002, path: '.github/workflows/release-ra-applications.yml',
      head_branch: tag, status: 'completed', conclusion: 'success', run_attempt: 1,
      created_at: '2026-06-01T02:00:00Z', updated_at: '2026-06-01T02:20:00Z',
    }),
    'release-ra-manager.yml': workflowRun({
      id: 700003, path: '.github/workflows/release-ra-manager.yml',
      head_branch: tag, status: 'completed', conclusion: 'success', run_attempt: 1,
      created_at: '2026-06-01T02:00:00Z', updated_at: '2026-06-01T02:15:00Z',
    }),
  }

  const observe = releaseTagObserver({
    now: fixture.now,
    reader: githubReader({
      now: fixture.now,
      get: async endpoint => {
        if (endpoint.startsWith(`repos/${tagRepository}/tags`)) return github(tags)
        const url = new URL(endpoint, 'https://api.github.com/')
        const workflow = /\/actions\/workflows\/([^/]+)\/runs/.exec(url.pathname)?.[1]
        if (workflow === 'release-production.yml') {
          const page = Number(url.searchParams.get('page') ?? '1')
          return github({ total_count: productionRuns.length, workflow_runs: productionRuns.slice((page - 1) * 100, page * 100) })
        }
        const run = deployRuns[workflow]
        return github({ total_count: run ? 1 : 0, workflow_runs: run ? [run] : [] })
      },
    }),
  })

  await fixture.poll(observe)
  equal(fixture.events().some(event => event.event_type === releaseDeployedEventType), false)
  productionRuns = [...page1, ...page2]
  await fixture.poll(observe)
  const events = fixture.events().filter(event => event.event_type === releaseDeployedEventType)
  equal(events.length, 1)
  equal(events[0].change.after.outcome, 'succeeded')
  equal(events[0].change.after.workflows[0].run_url, `https://github.com/${tagRepository}/actions/runs/700100`)

  const { stdout } = await exec(cli, ['replay', '--source', 'github', '--type', 'tag', '--db', fixture.path])
  match(stdout, /github\/tag fortresspower\/cmsandbox v1\.32\.0 .*release deployed · succeeded/)
})

test('cmsandbox.release.deployed waits for undisputed, settled reruns and reports failed when no deploy succeeds', async t => {
  const fixture = await setup(t)
  fixture.register()
  const tag = 'v1.33.0'
  const key = `${tag}/${head}`
  const started = '2026-06-01T00:00:00Z'
  const completed = '2026-06-01T00:10:00Z'
  const applications = workflowRun({
    id: 1, path: '.github/workflows/release-applications.yml', head_branch: tag,
    created_at: started, updated_at: completed, conclusion: 'failure', run_attempt: 2,
  })
  applications.run_started_at = '2026-06-01T00:05:00Z'
  const pending = { ...applications, id: 2, created_at: '2026-06-01T00:01:00Z', run_started_at: null,
    run_attempt: 1, status: 'queued', conclusion: null, updated_at: '2026-06-01T00:02:00Z' }
  const production = { ...applications, id: 5, path: '.github/workflows/release-production.yml',
    run_attempt: 1, run_started_at: completed, updated_at: '2026-06-01T00:11:00Z', conclusion: 'success' }
  const runs = [
    applications, pending,
    { ...applications, id: 3, path: '.github/workflows/release-ra-applications.yml', conclusion: 'cancelled' },
    { ...applications, id: 4, path: '.github/workflows/release-ra-manager.yml' },
    production,
    { ...production, id: 6, created_at: '2026-06-01T00:03:00Z', run_started_at: null,
      updated_at: '2026-06-01T00:04:00Z', conclusion: 'failure' },
  ]
  let workflowReads = 0
  const observe = releaseTagObserver({
    now: fixture.now,
    reader: githubReader({ now: fixture.now, get: async endpoint => {
      if (endpoint.startsWith(`repos/${tagRepository}/tags`)) return github([row(tag)])
      workflowReads++
      const rows = runs.filter(run => endpoint.includes('/' + run.path.split('/').at(-1) + '/runs'))
      return github({ total_count: rows.length, workflow_runs: rows })
    } }),
  })
  const events = () => fixture.events().filter(event => event.event_type === releaseDeployedEventType)
  await fixture.poll(journal => journal.markReleaseTagConflict(key, () => {}))
  await fixture.poll(observe)
  equal(workflowReads, 0)
  await fixture.poll(journal => journal.clearReleaseTagConflict(key))
  production.run_attempt = 2
  await fixture.poll(observe)
  equal(events().length, 0)
  Object.assign(pending, { status: 'completed', conclusion: 'success' })
  production.run_attempt = 1
  await fixture.poll(observe)
  equal(events().length, 0)
  production.run_attempt = 2
  await fixture.poll(observe)
  equal(events().length, 1)
  const { outcome, workflows } = events()[0].change.after
  equal(outcome, 'failed')
  deepEqual(workflows.map(run => run.conclusion), ['success', 'failure', 'cancelled', 'failure'])
  deepEqual(workflows.map(run => run.run_attempt), [2, 2, 2, 2])
})

test('cmsandbox.release.deployed announces an older release after a newer tag arrives, keeps order across restarts, and isolates overlapping runs', async t => {
  const fixture = await setup(t)
  fixture.register()
  let tags = [row('v1.0.0', old)]
  const runsByTag = new Map()
  const productionRuns = []
  const makeObserver = () => releaseTagObserver({
    now: fixture.now,
    fetchEndpoint: async () => new Response(null, { status: 503 }),
    reader: githubReader({
      now: fixture.now,
      get: async endpoint => {
        if (endpoint.startsWith(`repos/${tagRepository}/tags`)) return github(tags)
        const url = new URL(endpoint, 'https://api.github.com/')
        const workflow = /\/actions\/workflows\/([^/]+)\/runs/.exec(url.pathname)?.[1]
        if (workflow === 'release-production.yml') {
          return github({ total_count: productionRuns.length, workflow_runs: productionRuns })
        }
        const branch = url.searchParams.get('branch')
        const rows = (runsByTag.get(branch)?.[workflow] ?? [])
        return github({ total_count: rows.length, workflow_runs: rows })
      },
    }),
  })
  const deployed = () => fixture.events().filter(event => event.event_type === releaseDeployedEventType)

  let observe = makeObserver()
  equal(await fixture.poll(observe), true)

  // Older release v1.1.0 starts with deploy workflows still running.
  runsByTag.set('v1.1.0', {
    'release-applications.yml': [workflowRun({
      id: 810001, path: '.github/workflows/release-applications.yml', head_branch: 'v1.1.0', head_sha: head,
      status: 'completed', conclusion: 'success', created_at: '2026-06-01T00:05:00Z', updated_at: '2026-06-01T00:10:00Z',
    })],
    'release-ra-applications.yml': [workflowRun({
      id: 810002, path: '.github/workflows/release-ra-applications.yml', head_branch: 'v1.1.0', head_sha: head,
      status: 'completed', conclusion: 'success', created_at: '2026-06-01T00:05:00Z', updated_at: '2026-06-01T00:10:00Z',
    })],
    'release-ra-manager.yml': [workflowRun({
      id: 810003, path: '.github/workflows/release-ra-manager.yml', head_branch: 'v1.1.0', head_sha: head,
      status: 'completed', conclusion: 'success', created_at: '2026-06-01T00:05:00Z', updated_at: '2026-06-01T00:10:00Z',
    })],
  })
  tags = [row('v1.1.0', head), row('v1.0.0', old)]
  await fixture.poll(observe)
  equal(deployed().length, 0)

  // Newer release v1.2.0 arrives and runs concurrently; its Release production runs must not match v1.1.0.
  runsByTag.set('v1.2.0', {
    'release-applications.yml': [workflowRun({
      id: 820001, path: '.github/workflows/release-applications.yml', head_branch: 'v1.2.0', head_sha: moved,
      status: 'in_progress', conclusion: null, created_at: '2026-06-01T00:07:00Z', updated_at: '2026-06-01T00:08:00Z',
    })],
    'release-ra-applications.yml': [workflowRun({
      id: 820002, path: '.github/workflows/release-ra-applications.yml', head_branch: 'v1.2.0', head_sha: moved,
      status: 'completed', conclusion: 'success', created_at: '2026-06-01T00:07:00Z', updated_at: '2026-06-01T00:09:00Z',
    })],
    'release-ra-manager.yml': [workflowRun({
      id: 820003, path: '.github/workflows/release-ra-manager.yml', head_branch: 'v1.2.0', head_sha: moved,
      status: 'completed', conclusion: 'success', created_at: '2026-06-01T00:07:00Z', updated_at: '2026-06-01T00:09:00Z',
    })],
  })
  productionRuns.push(
    workflowRun({
      id: 820004, path: '.github/workflows/release-production.yml', event: 'workflow_run',
      head_branch: 'main', head_sha: moved, status: 'completed', conclusion: 'success',
      created_at: '2026-06-01T00:12:00Z', updated_at: '2026-06-01T00:12:20Z',
      display_title: 'Release production — v1.2.0 (record only)',
    }),
    workflowRun({
      id: 820005, path: '.github/workflows/release-production.yml', event: 'workflow_dispatch',
      head_branch: 'v1.2.0', head_sha: moved, status: 'completed', conclusion: 'success',
      created_at: '2026-06-01T00:13:00Z', updated_at: '2026-06-01T00:13:20Z',
      display_title: 'Release production — v1.2.0 (after v1.1.0)',
    }),
  )
  tags = [row('v1.2.0', moved), row('v1.1.0', head), row('v1.0.0', old)]
  await fixture.poll(observe)
  equal(deployed().length, 0)

  // Now v1.1.0's own Release production run finishes while v1.2.0 is still in progress.
  productionRuns.unshift(workflowRun({
    id: 810004, path: '.github/workflows/release-production.yml', event: 'workflow_run',
    head_branch: 'main', head_sha: head, status: 'completed', conclusion: 'success',
    created_at: '2026-06-01T00:14:00Z', updated_at: '2026-06-01T00:14:20Z',
    display_title: 'Release production — v1.1.0 (record only)',
  }))
  await fixture.poll(observe)
  equal(deployed().length, 1)
  equal(deployed()[0].change.after.tag, 'v1.1.0')
  equal(deployed()[0].change.after.sha, head)
  equal(deployed()[0].change.after.outcome, 'succeeded')
  equal(deployed()[0].change.after.workflows[0].run_url, `https://github.com/${tagRepository}/actions/runs/810004`)

  // Restart with a read-only check of pending tags, then settle v1.2.0.
  const readonlyJournal = new Journal(fixture.path, { readOnly: true })
  t.after(() => readonlyJournal.close())
  deepEqual(readonlyJournal.pendingReleaseDeployments(fixture.now()).map(entry => entry.tag), ['v1.2.0'])

  fixture.reopen()
  observe = makeObserver()
  runsByTag.get('v1.2.0')['release-applications.yml'][0].status = 'completed'
  runsByTag.get('v1.2.0')['release-applications.yml'][0].conclusion = 'failure'
  runsByTag.get('v1.2.0')['release-applications.yml'][0].updated_at = '2026-06-01T00:11:00Z'
  await fixture.poll(observe)
  await fixture.poll(observe)

  const events = deployed()
  equal(events.length, 2)
  deepEqual(events.map(event => event.change.after.tag), ['v1.1.0', 'v1.2.0'])
  equal(events[1].change.after.sha, moved)
  equal(events[1].change.after.outcome, 'partial_failure')
  equal(events[1].change.after.workflows[0].run_url, `https://github.com/${tagRepository}/actions/runs/820005`)
  equal(events[1].change.after.workflows[1].conclusion, 'failure')
})

test('cmsandbox.release.deployed never announces baseline, moved, or deleted pending tags', async t => {
  const fixture = await setup(t)
  fixture.register()
  let tags = [row('v1.0.0', old), row('v1.1.0', old)]
  const completedSet = (tag, sha, baseId) => ({
    'release-applications.yml': [workflowRun({
      id: baseId + 1, path: '.github/workflows/release-applications.yml', head_branch: tag, head_sha: sha,
      created_at: '2026-06-01T00:00:00Z', updated_at: '2026-06-01T00:05:00Z',
    })],
    'release-ra-applications.yml': [workflowRun({
      id: baseId + 2, path: '.github/workflows/release-ra-applications.yml', head_branch: tag, head_sha: sha,
      created_at: '2026-06-01T00:00:00Z', updated_at: '2026-06-01T00:05:00Z',
    })],
    'release-ra-manager.yml': [workflowRun({
      id: baseId + 3, path: '.github/workflows/release-ra-manager.yml', head_branch: tag, head_sha: sha,
      created_at: '2026-06-01T00:00:00Z', updated_at: '2026-06-01T00:05:00Z',
    })],
  })
  const runsByTag = new Map([
    ['v1.0.0', completedSet('v1.0.0', old, 100)],
    ['v1.1.0', {
      ...completedSet('v1.1.0', old, 200),
      'release-applications.yml': [workflowRun({
        id: 201, path: '.github/workflows/release-applications.yml', head_branch: 'v1.1.0', head_sha: old,
        status: 'in_progress', conclusion: null, created_at: '2026-06-01T00:00:00Z', updated_at: '2026-06-01T00:05:00Z',
      })],
    }],
    ['v1.2.0', completedSet('v1.2.0', head, 300)],
    ['v1.3.0', completedSet('v1.3.0', head, 400)],
    ['v1.4.0', completedSet('v1.4.0', head, 500)],
  ])
  const productionRuns = ['v1.0.0', 'v1.1.0', 'v1.2.0', 'v1.3.0', 'v1.4.0'].map((tag, index) => workflowRun({
    id: 900 + index, path: '.github/workflows/release-production.yml', event: 'workflow_run',
    head_branch: 'main', head_sha: head, created_at: '2026-06-01T00:10:00Z', updated_at: '2026-06-01T00:10:20Z',
    display_title: `Release production — ${tag} (record only)`,
  }))
  const observe = releaseTagObserver({
    now: fixture.now,
    fetchEndpoint: async () => new Response(null, { status: 503 }),
    reader: githubReader({
      now: fixture.now,
      get: async endpoint => {
        if (endpoint.startsWith(`repos/${tagRepository}/tags`)) return github(tags)
        const url = new URL(endpoint, 'https://api.github.com/')
        const workflow = /\/actions\/workflows\/([^/]+)\/runs/.exec(url.pathname)?.[1]
        if (workflow === 'release-production.yml') {
          return github({ total_count: productionRuns.length, workflow_runs: productionRuns })
        }
        const branch = url.searchParams.get('branch')
        const rows = runsByTag.get(branch)?.[workflow] ?? []
        return github({ total_count: rows.length, workflow_runs: rows })
      },
    }),
  })

  // Poll 1: baseline establishes v1.0.0 and v1.1.0 (v1.1.0 still in progress).
  await fixture.poll(observe)
  equal(fixture.events().filter(event => event.event_type === releaseDeployedEventType).length, 0)

  // Poll 2: baseline v1.1.0 finishes, while new pending tags v1.2.0 (to be moved), v1.3.0 (to be deleted), and v1.4.0 appear.
  runsByTag.get('v1.1.0')['release-applications.yml'][0].status = 'completed'
  runsByTag.get('v1.1.0')['release-applications.yml'][0].conclusion = 'success'
  for (const tag of ['v1.2.0', 'v1.3.0', 'v1.4.0']) {
    runsByTag.get(tag)['release-applications.yml'][0].status = 'in_progress'
    runsByTag.get(tag)['release-applications.yml'][0].conclusion = null
  }
  tags = [row('v1.4.0', head), row('v1.3.0', head), row('v1.2.0', head), row('v1.1.0', old), row('v1.0.0', old)]
  await fixture.poll(observe)
  equal(fixture.events().filter(event => event.event_type === releaseDeployedEventType).length, 0)

  // Poll 3 & 4: move v1.2.0 to moved SHA, delete v1.3.0 (requires two inventories), and settle v1.4.0.
  runsByTag.set('v1.2.0', completedSet('v1.2.0', moved, 350))
  runsByTag.get('v1.3.0')['release-applications.yml'][0].status = 'completed'
  runsByTag.get('v1.3.0')['release-applications.yml'][0].conclusion = 'success'
  runsByTag.get('v1.4.0')['release-applications.yml'][0].status = 'completed'
  runsByTag.get('v1.4.0')['release-applications.yml'][0].conclusion = 'success'
  tags = [row('v1.4.0', head), row('v1.2.0', moved), row('v1.1.0', old), row('v1.0.0', old)]
  await fixture.poll(observe)
  await fixture.poll(observe)

  const deployedTags = fixture.events()
    .filter(event => event.event_type === releaseDeployedEventType)
    .map(event => event.change.after.tag)
  deepEqual(deployedTags, ['v1.4.0'])
})

test('cmsandbox.release.deployed observes all pending tags, shares production reads, and expires superseded tags after seven days', async t => {
  const fixture = await setup(t)
  fixture.register()
  let time = Date.UTC(2026, 5, 1)
  const now = () => new Date(time)
  let tags = [row('v1.0.0', old)]
  let workflowCalls = 0
  let productionCalls = 0
  let etagHits = 0
  const settled = new Set()
  const etagByEndpoint = new Map()
  const runsFor = (tag, workflow) => {
    if (workflow === 'release-production.yml') {
      return [...settled].map((doneTag, index) => workflowRun({
        id: 2000 + index, path: '.github/workflows/release-production.yml', event: 'workflow_run',
        head_branch: 'main', head_sha: head, created_at: '2026-06-01T00:05:00Z', updated_at: '2026-06-01T00:06:00Z',
        display_title: `Release production — ${doneTag} (record only)`,
      }))
    }
    const done = settled.has(tag)
    return [workflowRun({
      id: 1000 + Number(tag.split('.')[1]),
      path: `.github/workflows/${workflow}`,
      head_branch: tag,
      head_sha: head,
      status: done ? 'completed' : 'in_progress',
      conclusion: done ? 'success' : null,
      created_at: '2026-06-01T00:01:00Z',
      updated_at: '2026-06-01T00:04:00Z',
    })]
  }
  const observe = releaseTagObserver({
    now,
    fetchEndpoint: async () => new Response(null, { status: 503 }),
    reader: githubReader({
      now,
      get: async (endpoint, etag) => {
        if (endpoint.startsWith(`repos/${tagRepository}/tags`)) return github(tags)
        workflowCalls++
        if (endpoint.includes('/release-production.yml/')) productionCalls++
        const currentEtag = etagByEndpoint.get(endpoint) ?? `"${endpoint}"`
        if (etag && etag === currentEtag) {
          etagHits++
          return github(null, { status: 304, extra: [['etag', currentEtag]] })
        }
        const url = new URL(endpoint, 'https://api.github.com/')
        const workflow = /\/actions\/workflows\/([^/]+)\/runs/.exec(url.pathname)?.[1]
        const branch = url.searchParams.get('branch')
        const rows = runsFor(branch, workflow)
        return github({ total_count: rows.length, workflow_runs: rows }, { extra: [['etag', currentEtag]] })
      },
    }),
  })

  // Baseline
  const journal = new Journal(fixture.path)
  t.after(() => journal.close())
  time += 120_000
  await observe(journal)

  // Push 6 pending tags: v1.1.0 first, then v1.2.0..v1.6.0.
  time += 120_000
  tags = [row('v1.1.0', head), row('v1.0.0', old)]
  await observe(journal)
  time += 120_000
  tags = [row('v1.6.0', head), row('v1.5.0', head), row('v1.4.0', head), row('v1.3.0', head), row('v1.2.0', head), row('v1.1.0', head), row('v1.0.0', old)]
  await observe(journal)
  deepEqual(journal.pendingReleaseDeployments(now()).map(entry => entry.tag), ['v1.1.0', 'v1.2.0', 'v1.3.0', 'v1.4.0', 'v1.5.0', 'v1.6.0'])

  // Next poll with unchanged workflow state hits per-tag 304 ETag caches.
  etagHits = 0
  time += 120_000
  await observe(journal)
  equal(etagHits, 6)

  journal.markReleaseTagConflict(`v1.6.0/${head}`, () => {})
  equal(journal.pendingReleaseDeployments(now()).some(entry => entry.tag === 'v1.6.0'), false)
  tags.unshift(row('v1.7.0', head))
  settled.add('v1.7.0')
  settled.add('v1.1.0')
  settled.add('v1.6.0')
  etagByEndpoint.set(`repos/${tagRepository}/actions/workflows/release-applications.yml/runs?event=push&branch=v1.1.0&per_page=100`, '"v1.1.0-v2"')
  etagByEndpoint.set(`repos/${tagRepository}/actions/workflows/release-applications.yml/runs?event=push&branch=v1.6.0&per_page=100`, '"v1.6.0-v2"')
  time += 120_000
  await observe(journal)
  deepEqual(
    journal.events({ type: 'tag' }).filter(event => event.event_type === releaseDeployedEventType).map(event => event.change.after.tag),
    ['v1.1.0', 'v1.6.0', 'v1.7.0'],
  )
  equal(productionCalls, 1)
  equal(journal.sources().find(source => source.source_id === tagSource.source_id).health, 'ok')

  // Advance past 7 days: remaining unsettled tags v1.2.0..v1.5.0 are dropped and no longer read.
  time += 7 * 24 * 3600_000
  const callsBeforeExpiry = workflowCalls
  equal(await observe(journal), true)
  equal(workflowCalls, callsBeforeExpiry)
  deepEqual(journal.pendingReleaseDeployments(now()), [])
  const sourceHealth = journal.sources().find(source => source.source_id === tagSource.source_id)
  equal(sourceHealth.health, 'ok')
  equal(sourceHealth.reason, null)
  equal(sourceHealth.counts.dropped_deployments, 4)

  // Subsequent poll also performs zero workflow reads for dropped tags.
  time += 120_000
  await observe(journal)
  equal(workflowCalls, callsBeforeExpiry)

  // The newest tag is never dropped however old: it settles on day nine and is announced once.
  time += 120_000
  tags = [row('v1.8.0', head), ...tags]
  await observe(journal)
  time += 9 * 24 * 3600_000
  settled.add('v1.8.0')
  etagByEndpoint.set(`repos/${tagRepository}/actions/workflows/release-production.yml/runs?per_page=100&page=1`, '"production-v2"')
  etagByEndpoint.set(`repos/${tagRepository}/actions/workflows/release-applications.yml/runs?event=push&branch=v1.8.0&per_page=100`, '"v1.8.0-v2"')
  await observe(journal)
  time += 120_000
  await observe(journal)
  deepEqual(
    journal.events({ type: 'tag' }).filter(event => event.event_type === releaseDeployedEventType).map(event => event.change.after.tag),
    ['v1.1.0', 'v1.6.0', 'v1.7.0', 'v1.8.0'],
  )
  const finalHealth = journal.sources().find(source => source.source_id === tagSource.source_id)
  equal(finalHealth.health, 'ok')
  equal(finalHealth.reason, null)
  equal(finalHealth.counts.dropped_deployments, 4)
})

test('cmsandbox.release.deployed isolates per-tag read errors and keeps newest tag behavior unchanged', async t => {
  const fixture = await setup(t)
  fixture.register()
  let tags = [row('v1.0.0', old)]
  let failOldTag = true
  const productionRuns = [
    workflowRun({
      id: 3001, path: '.github/workflows/release-production.yml', event: 'workflow_run',
      head_branch: 'main', head_sha: head, created_at: '2026-06-01T00:10:00Z', updated_at: '2026-06-01T00:10:20Z',
      display_title: 'Release production — v1.1.0 (record only)',
    }),
    workflowRun({
      id: 3002, path: '.github/workflows/release-production.yml', event: 'workflow_run',
      head_branch: 'main', head_sha: moved, created_at: '2026-06-01T00:10:00Z', updated_at: '2026-06-01T00:10:20Z',
      display_title: 'Release production — v1.2.0 (record only)',
    }),
  ]
  const observe = releaseTagObserver({
    now: fixture.now,
    fetchEndpoint: async () => new Response(null, { status: 503 }),
    reader: githubReader({
      now: fixture.now,
      get: async endpoint => {
        if (endpoint.startsWith(`repos/${tagRepository}/tags`)) return github(tags)
        const url = new URL(endpoint, 'https://api.github.com/')
        const workflow = /\/actions\/workflows\/([^/]+)\/runs/.exec(url.pathname)?.[1]
        if (workflow === 'release-production.yml') {
          return github({ total_count: productionRuns.length, workflow_runs: productionRuns })
        }
        const branch = url.searchParams.get('branch')
        if (branch === 'v1.1.0' && failOldTag) return github(null, { status: 503 })
        const sha = branch === 'v1.2.0' ? moved : head
        return github({
          total_count: 1,
          workflow_runs: [workflowRun({
            id: branch === 'v1.2.0' ? 3100 : 3200,
            path: `.github/workflows/${workflow}`,
            head_branch: branch,
            head_sha: sha,
            created_at: '2026-06-01T00:00:00Z',
            updated_at: '2026-06-01T00:05:00Z',
          })],
        })
      },
    }),
  })

  await fixture.poll(observe)
  tags = [row('v1.2.0', moved), row('v1.1.0', head), row('v1.0.0', old)]
  await fixture.poll(observe)
  deepEqual(
    fixture.events().filter(event => event.event_type === releaseDeployedEventType).map(event => event.change.after.tag),
    ['v1.2.0'],
  )

  failOldTag = false
  await fixture.poll(observe)
  deepEqual(
    fixture.events().filter(event => event.event_type === releaseDeployedEventType).map(event => event.change.after.tag),
    ['v1.2.0', 'v1.1.0'],
  )
})
