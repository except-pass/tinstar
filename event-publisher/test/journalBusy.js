import { deepEqual, equal, match, ok, rejects, throws } from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { once } from 'node:events'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { test } from 'node:test'
import { githubObserver, githubReader, githubSource } from '../github.js'
import { publishPage } from '../jetstream.js'
import { workflowRunObserver, workflowScanSource, workflowRunSources } from '../workflowRuns.js'
import { releaseTagObserver, tagSource } from '../releaseTags.js'
import {
  BusyTracker,
  describeJournalFault,
  isJournalBusyError,
  Journal,
  JournalBusyError,
  retryJournalBusy,
} from '../journal.js'
import { pollProvider } from '../polling.js'
import { deliverMessage } from '../subscriber.js'

const cli = fileURLToPath(new URL('../events', import.meta.url))
const exec = promisify(execFile)

async function sandbox(t) {
  const dir = await mkdtemp(join(tmpdir(), 'event-publisher-busy-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

function holdWriteLock(dbPath, durationMs) {
  const child = spawn(process.execPath, ['-e', `
    import('node:sqlite').then(async ({ DatabaseSync }) => {
      const db = new DatabaseSync(${JSON.stringify(dbPath)});
      db.exec('PRAGMA busy_timeout = 5000');
      db.exec('BEGIN IMMEDIATE');
      process.stdout.write('LOCKED\\n');
      await new Promise(r => setTimeout(r, ${durationMs}));
      db.exec('COMMIT');
      db.close();
    });
  `], { stdio: ['ignore', 'pipe', 'pipe'] })
  return new Promise((resolve, reject) => {
    let out = ''
    let err = ''
    child.stdout.on('data', d => {
      out += d
      if (out.includes('LOCKED\n')) {
        resolve({ done: once(child, 'exit'), kill: () => child.kill('SIGKILL') })
      }
    })
    child.stderr.on('data', d => { err += d })
    child.on('exit', code => {
      if (!out.includes('LOCKED\n')) reject(new Error(`lock helper exited ${code}: ${err}`))
    })
  })
}

test('busy detection inspects SQLite primary result code 5 and 6 including extended codes, never message text', () => {
  for (const errcode of [5, 261, 517, 6, 262, 518]) {
    const err = Object.assign(new Error('arbitrary diagnostic text'), { code: 'ERR_SQLITE_ERROR', errcode })
    equal(isJournalBusyError(err), true)
    equal(isJournalBusyError(new Error('wrapper', { cause: err })), true)
  }
  equal(isJournalBusyError(new JournalBusyError({ code: 'ERR_SQLITE_ERROR', errcode: 5 })), true)
  for (const errcode of [1, 3, 4, 8, 10, 11, 13, 14, 19, 26, 1811]) {
    const err = Object.assign(new Error('database is locked / busy'), { code: 'ERR_SQLITE_ERROR', errcode })
    equal(isJournalBusyError(err), false)
  }
  equal(isJournalBusyError(new Error('database is locked')), false)
})

test('startup on an existing journal with an up-to-date schema and registered relay needs no write lock', async t => {
  const dir = await sandbox(t)
  const dbPath = join(dir, 'journal.sqlite')
  const relayCfg = { name: 'startup-relay', stream: 'TEST_FACTS', eventTypes: ['ticket.status.changed'] }
  const subCfg = {
    name: 'startup-sub',
    flavor: 'mate',
    stream: 'TEST_INBOX',
    topics: ['inbox.mate.alpha'],
    destination: { home: join(dir, 'alpha-home') },
  }
  const init = new Journal(dbPath)
  init.registerRelay(relayCfg)
  init.registerSubscriber(subCfg)
  init.close()

  const lock = await holdWriteLock(dbPath, 1500)
  t.after(() => lock.kill())

  const startedAt = performance.now()
  const opened = Array.from({ length: 10 }, () => new Journal(dbPath))
  try {
    for (const j of opened) {
      equal(j.registerRelay(relayCfg), 0)
      j.registerSubscriber(subCfg)
    }
    const elapsed = performance.now() - startedAt
    ok(elapsed < 1000, `expected fast non-blocking startup, took ${elapsed.toFixed(1)}ms`)
  } finally {
    for (const j of opened) j.close()
  }
  await lock.done
})

test('long-lasting busy episode logs once when it starts and once when it clears', async () => {
  const logs = []
  let clock = 0
  const tracker = new BusyTracker({
    log: msg => logs.push(msg),
    logAfterMs: 150,
    now: () => clock,
  })
  let calls = 0
  await retryJournalBusy(() => {
    calls++
    if (calls <= 5) {
      clock += 60
      throw Object.assign(new Error('busy'), { code: 'ERR_SQLITE_ERROR', errcode: 261 })
    }
  }, { tracker, initialDelayMs: 5, maxDelayMs: 10 })

  equal(calls, 6)
  equal(logs.length, 2)
  match(logs[0], /busy or locked/)
  match(logs[1], /available again.*5 retry attempt/)

  // Brief contention below logAfterMs produces zero log lines.
  const quietLogs = []
  const quietTracker = new BusyTracker({ log: msg => quietLogs.push(msg), logAfterMs: 1000, now: () => 0 })
  let quietCalls = 0
  await retryJournalBusy(() => {
    quietCalls++
    if (quietCalls === 1) throw Object.assign(new Error('busy'), { code: 'ERR_SQLITE_ERROR', errcode: 5 })
  }, { tracker: quietTracker, initialDelayMs: 5, maxDelayMs: 10 })
  equal(quietLogs.length, 0)
})

test('relay stops at the last accounted event when aborted during selection or flush', async () => {
  for (const abortAt of ['skip', 'select', 'flush']) {
    const controller = new AbortController()
    const source = { source_id: 'test' }
    const stored = []
    const journal = {
      events: () => [
        { sequence: 1, source: { ...source, mode: 'fixture' } },
        { sequence: 2, source, stateObservation: { topic: 'test' } },
      ],
      latestLiveStateSequence() {
        if (abortAt !== 'flush') controller.abort()
        return abortAt === 'skip' ? 3 : 2
      },
      updateRelay(name, sequence, health, reason, ack, entries) {
        stored.push(...entries.map(entry => entry.sequence))
        controller.abort()
      },
    }
    const config = { name: 'test', kind: 'state', subjectPrefixes: ['test'] }
    const next = await publishPage(journal, config, { publish() { throw new Error('unexpected publish') } }, 0, controller.signal)
    equal(next, abortAt === 'flush' ? 1 : 0)
    deepEqual(stored, next ? [1] : [])
  }
})

test('release transaction preserves the original fault after automatic rollback', async t => {
  const journal = new Journal(join(await sandbox(t), 'journal.sqlite'))
  t.after(() => journal.close())
  equal(journal.db.prepare('PRAGMA busy_timeout').get().timeout, 5000)
  const fault = Object.assign(new Error('disk full'), { code: 'ERR_SQLITE_ERROR', errcode: 13 })
  throws(() => journal.markReleaseTagConflict('candidate', () => {
    journal.db.exec('ROLLBACK')
    throw fault
  }), error => error === fault)
  equal(journal.hasReleaseTagConflict('candidate'), false)
})

test('workflow runs and branch reads resume independently and honor the inner busy limit', async t => {
  const journal = new Journal(join(await sandbox(t), 'journal.sqlite'), { busyTracker: new BusyTracker({ maxWaitMs: 0 }) })
  t.after(() => journal.close())
  const workflow = { repository: 'example/repo', path: '.github/workflows/deploy.yml', latestOnBranch: 'main' }
  const sources = workflowRunSources(workflow)
  journal.registerSources([...sources, workflowScanSource])
  const requests = []
  const reader = { sample: async path => {
    requests.push(path)
    return { value: path.includes('branch=') ? { latest: null, count: 0 } : [] }
  } }
  let census = 0
  const observe = workflowRunObserver([workflow], reader, { activeWaits: async () => { census++; return [] } })
  const signal = new AbortController().signal
  await observe(journal, signal, new Set([sources[0].source_id]))
  equal(census, 1)
  equal(requests.length, 1)
  equal(requests[0].includes('branch='), false)
  const original = journal.providerEvidence.bind(journal)
  let busy = true
  journal.providerEvidence = (...args) => {
    if (!busy) return original(...args)
    busy = false
    throw new JournalBusyError({ errcode: 5 })
  }
  await rejects(pollProvider((j, sig) => observe(j, sig, new Set([sources[1].source_id])), journal, null, signal), isJournalBusyError)
  equal(census, 1)
  equal(requests.length, 2)
  match(requests[1], /branch=main/)
})

test('relay retries busy checkpoints without resending published events or crashing', async t => {
  const dir = await sandbox(t)
  const dbPath = join(dir, 'journal.sqlite')
  const logs = []
  const journal = new Journal(dbPath, { busyTimeoutMs: 100, busyTracker: new BusyTracker({ log: m => logs.push(m), logAfterMs: 150 }) })
  t.after(() => journal.close())

  const source = { provider: 'jira', source_id: 'jira:cloud:test:project:1', type: 'ticket', home_path: null, coverage: 'test' }
  journal.registerSources([source])
  for (const id of ['d1', 'd2']) {
    journal.recordJiraDelivery(source.source_id, id, {
      native: id,
      observedAt: '2026-12-01T00:00:00.000Z',
      events: [{
        schema: 'event-publisher.event.v1',
        event_type: 'ticket.status.changed',
        source,
        subject: { type: 'ticket', id: 'jira:ticket:test:1' },
        observed_at: '2026-12-01T00:00:00.000Z',
        occurred_at: '2026-12-01T00:00:00.000Z',
        change: { field: 'status', before: 'To Do', after: 'Done' },
        evidence: { source_reference: { issue_id: '1', issue_key: 'WORK-1' } },
      }],
    })
  }

  const relayCfg = { name: 'busy-relay', stream: 'TEST_FACTS', eventTypes: new Set(['ticket.status.changed']) }
  const cursor = journal.registerRelay(relayCfg)
  const published = []
  let lock = null
  const js = {
    async publish(_topic, _bytes, opts) {
      published.push(opts.msgID)
      if (published.length === 1) {
        // Hold write lock right after NATS publish succeeds, before updateRelay runs.
        lock = await holdWriteLock(dbPath, 450)
      }
    },
  }

  const next = await publishPage(journal, relayCfg, js, cursor, new AbortController().signal)
  if (lock) await lock.done
  equal(next, 2)
  equal(published.length, 2)
  equal(new Set(published).size, 2)
  equal(journal.relayStatus()[0].sequence, 2)
  equal(logs.length, 2)
})

test('subscriber retries busy receipt store without acknowledging broker before storage', async t => {
  const dir = await sandbox(t)
  const dbPath = join(dir, 'sub.sqlite')
  const journal = new Journal(dbPath, { busyTimeoutMs: 100 })
  t.after(() => journal.close())

  const server = (await import('node:http')).createServer(async (req, res) => {
    for await (const _chunk of req) {}
    res.writeHead(204).end()
  })
  server.listen(0, '127.0.0.1')
  t.after(() => server.close())
  await once(server, 'listening')

  const config = {
    name: 'busy-webhook',
    flavor: 'webhook',
    stream: 'TINSTAR_FACTS',
    topics: ['tinstar.fact.jira.ticket.*'],
    destination: { url: new URL(`http://127.0.0.1:${server.address().port}/hook`) },
  }
  journal.registerSubscriber(config)

  const event = {
    schema: 'event-publisher.event.v1',
    event_id: 'event:sub-busy-1',
    topic: 'tinstar.fact.jira.ticket.abc',
    event_type: 'ticket.status.changed',
    kind: 'fact',
    observed_at: '2026-12-01T00:00:00Z',
    subject: { type: 'ticket', id: 'jira:ticket:test:1' },
  }
  let acked = false
  let receiptBeforeAck = null
  const msg = {
    subject: event.topic,
    seq: 1,
    info: { deliveryCount: 1 },
    json: () => event,
    nak() {},
    working() {},
    async ackAck() {
      receiptBeforeAck = journal.subscriberReceipt(config.name, 'tinstar-' + (await import('node:crypto')).createHash('sha256').update(event.topic + '\n' + event.event_id).digest('hex'))
      acked = true
      return true
    },
  }

  // Simulate busy SQLITE_BUSY on first 3 recordSubscriberReceipt calls.
  const origRecord = journal.recordSubscriberReceipt.bind(journal)
  let receiptBusy = 3
  journal.recordSubscriberReceipt = (...args) => {
    if (receiptBusy-- > 0) throw new JournalBusyError({ code: 'ERR_SQLITE_ERROR', errcode: 5 })
    return origRecord(...args)
  }

  await deliverMessage(journal, config, msg, 'tok')
  equal(acked, true)
  ok(receiptBeforeAck, 'receipt must be stored in journal before broker ack')
  equal(journal.subscriberStatus()[0].health, 'ok')

  // If aborted while busy before receipt is stored, broker message is NOT acknowledged.
  const abortCtrl = new AbortController()
  const msg2 = {
    ...msg,
    seq: 2,
    json: () => ({ ...event, event_id: 'event:sub-busy-2' }),
    acked2: false,
    async ackAck() { this.acked2 = true; return true },
  }
  journal.recordSubscriberReceipt = () => {
    abortCtrl.abort()
    throw new JournalBusyError({ code: 'ERR_SQLITE_ERROR', errcode: 5 })
  }
  await rejects(
    deliverMessage(journal, config, msg2, 'tok', undefined, { signal: abortCtrl.signal }),
    err => isJournalBusyError(err) || err.name === 'AbortError',
  )
  equal(msg2.acked2, false)
})

test('pollProvider and githubObserver survive busy journal without losing ETags and roll back aborted transactions', async t => {
  const dir = await sandbox(t)
  const dbPath = join(dir, 'journal.sqlite')
  const journal = new Journal(dbPath)
  t.after(() => journal.close())
  journal.registerSources([githubSource, {
    source_id: 'firstmate:home:demo:task', provider: 'firstmate', type: 'task', home_id: 'demo',
    home_path: '/tmp/demo', mode: 'live', coverage: 'active-backlog', command: 'tasks-axi',
  }])
  journal.record({
    source: { source_id: 'firstmate:home:demo:task', type: 'task', home_id: 'demo', mode: 'live', coverage: 'active-backlog', command: 'tasks-axi' },
    started_at: '2026-12-01T00:00:00.000Z',
    observed_at: '2026-12-01T00:00:01.000Z',
    health: 'ok',
    entries: [{ id: 'firstmate:task:demo:t1', fields: { state: 'queued' }, related: [], evidence: { task_id: 't1', state_source: 'tasks-axi' } }],
    pullRequests: {
      links: new Map([['t1', ['https://github.com/example/repo/pull/1']]]),
      started_at: '2026-12-01T00:00:01.000Z',
      generated_at: '2026-12-01T00:00:02.000Z',
      observed_at: '2026-12-01T00:00:02.000Z',
    },
  })

  // Verify transaction rollback on error inside write transaction.
  const linkedPulls = journal.linkedPulls.bind(journal)
  let reads = 0
  journal.linkedPulls = url => {
    if (++reads === 3) throw new JournalBusyError({ errcode: 6 })
    return linkedPulls(url)
  }
  let failOnce = true
  const prBody = {
    number: 1, base: { repo: { full_name: 'example/repo' } }, state: 'open', merged: false,
    merge_commit_sha: 'a'.repeat(40), draft: false, head: { sha: 'b'.repeat(40) }, updated_at: '2026-12-01T00:00:00.000Z',
  }
  const checksBody = { total_count: 0, check_runs: [] }
  const seenEtags = []
  const observe = githubObserver({
    repositories: ['example/repo'],
    get: async (path, etag) => {
      seenEtags.push([path, etag])
      if (etag) return { status: 304, headers: new Map([['x-ratelimit-remaining', '4000']]), body: '' }
      return {
        status: 200,
        headers: new Map([['etag', '"etag-1"'], ['x-ratelimit-remaining', '4000']]),
        body: JSON.stringify(path.includes('/pulls/') ? prBody : checksBody),
      }
    },
  })

  const origRecord = journal.recordProviderPoll.bind(journal)
  journal.recordProviderPoll = (...args) => {
    if (failOnce) {
      failOnce = false
      // Simulate SQLITE_BUSY after BEGIN IMMEDIATE or inside transaction
      journal.db.exec('BEGIN IMMEDIATE')
      try {
        throw Object.assign(new Error('busy inside tx'), { code: 'ERR_SQLITE_ERROR', errcode: 5 })
      } catch (err) {
        if (journal.db.isTransaction) journal.db.exec('ROLLBACK')
        throw err
      }
    }
    return origRecord(...args)
  }

  const ctrl = new AbortController()
  let ran = 0
  await pollProvider(async (j, sig) => {
    ran++
    const okResult = await observe(j, sig)
    if (ran === 1) ctrl.abort()
    return okResult
  }, journal, 1, ctrl.signal)

  equal(ran, 1)
  equal(seenEtags.length, 2)
  equal(journal.db.isTransaction, false)
  equal(journal.events({ provider: 'github' }).length, 2)

  // Second poll uses the preserved in-memory ETags!
  await observe(journal, new AbortController().signal)
  equal(seenEtags[2][1], '"etag-1"')
  equal(seenEtags[3][1], '"etag-1"')
})

test('Jira webhook answers 503 when journal remains busy and 204 once writable', async t => {
  const dir = await sandbox(t)
  const dbPath = join(dir, 'journal.sqlite')
  const preload = join(dir, 'preload.mjs')
  await writeFile(preload, `import { Server } from 'node:http'
const listen = Server.prototype.listen
Server.prototype.listen = function (port, host) {
  if (port === 18573 && host === '127.0.0.1') {
    Server.prototype.listen = listen
    return listen.call(this, 0, host)
  }
  return listen.apply(this, arguments)
}
`)
  const cfgPath = join(dir, 'serve.json')
  const jiraRaw = {
    site: 'https://example.atlassian.net',
    cloudId: '11111111-2222-4333-8444-555555555555',
    projectId: '12345',
    fields: {
      owner: 'customfield_12001',
      decisions: 'customfield_12002',
      blockerType: 'customfield_12003',
      blockerTarget: 'customfield_12004',
      blockerCondition: 'customfield_12005',
    },
  }
  await writeFile(cfgPath, JSON.stringify({ jira: jiraRaw, homes: [] }))
  const secret = 'synthetic-busy-secret'
  const child = spawn(process.execPath, [cli, 'serve', '--config', cfgPath, '--db', dbPath], {
    env: { ...process.env, EVENTS_JIRA_WEBHOOK_SECRET: secret, NODE_OPTIONS: `--import=${preload}` },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stderr = ''
  child.stderr.on('data', d => { stderr += d })
  t.after(async () => {
    if (child.exitCode === null) child.kill('SIGTERM')
    await once(child, 'exit')
  })
  let url = null
  for (let i = 0; i < 100; i++) {
    const m = /Jira webhook listening on (http:\/\/\S+)/.exec(stderr)
    if (m) { url = m[1]; break }
    await sleep(50)
  }
  ok(url, `webhook did not listen: ${stderr}`)

  const payload = JSON.stringify({
    timestamp: Date.UTC(2026, 0, 1, 12, 0),
    webhookEvent: 'jira:issue_updated',
    issue: {
      id: '98765', key: 'WORK-1', self: `${jiraRaw.site}/rest/api/2/issue/98765`,
      fields: { project: { id: jiraRaw.projectId }, summary: 'Test', status: { name: 'Backlog' }, issuetype: { name: 'Task' } },
    },
    changelog: { id: '501', items: [{ fieldId: 'status', fromString: 'Backlog', toString: 'In Progress' }] },
  })
  const hmac = 'sha256=' + createHmac('sha256', secret).update(payload).digest('hex')
  const send = id => fetch(url, {
    method: 'POST',
    body: payload,
    headers: { 'Content-Type': 'application/json', 'X-Atlassian-Webhook-Identifier': id, 'X-Hub-Signature': hmac },
  })

  const lock = await holdWriteLock(dbPath, 3000)
  t.after(() => lock.kill())
  const duringLock = await send('busy-del-1')
  equal(duringLock.status, 503)
  await lock.done

  const afterLock = await send('busy-del-1')
  equal(afterLock.status, 204)
  const check = new Journal(dbPath, { readOnly: true })
  try {
    equal(check.events({ provider: 'jira' }).length, 1)
  } finally {
    check.close()
  }

  // Signed deliveries that are ignored or refused log delivery id and reason.
  const signAndPost = async (deliveryId, bodyText) => fetch(url, {
    method: 'POST',
    body: bodyText,
    headers: {
      'Content-Type': 'application/json',
      ...(deliveryId === null ? {} : { 'X-Atlassian-Webhook-Identifier': deliveryId }),
      'X-Hub-Signature': 'sha256=' + createHmac('sha256', secret).update(bodyText).digest('hex'),
    },
  })
  const ignoredComment = JSON.stringify({
    timestamp: Date.UTC(2026, 0, 1, 12, 1),
    webhookEvent: 'comment_updated',
    issue: {
      id: '98765', key: 'WORK-1', self: `${jiraRaw.site}/rest/api/2/issue/98765`,
      fields: { project: { id: jiraRaw.projectId } },
    },
    comment: { id: '11', body: 'edited' },
  })
  equal((await signAndPost('ignored-link-1', JSON.stringify({
    webhookEvent: 'issuelink_created', issueLink: { issueLinkType: { style: 'jira_subtask' } },
  }))).status, 204)
  equal((await signAndPost('ignored-comment-1', ignoredComment)).status, 204)
  equal((await signAndPost('foreign-proj-1', JSON.stringify({
    timestamp: Date.UTC(2026, 0, 1, 12, 2),
    webhookEvent: 'comment_created',
    issue: { id: '98765', key: 'WORK-1', fields: { project: { id: '99999' } } },
    comment: { id: '12', body: 'foreign' },
  }))).status, 403)
  equal((await signAndPost('bad-json-1', '{not json')).status, 400)
  equal((await signAndPost(null, payload)).status, 400)
  await sleep(50)
  equal(stderr.match(/busy-del-1.*503.*journal is busy/g)?.length, 1)
  equal(stderr.match(/ignored-link-1.*ignored.*jira_subtask/g)?.length, 1)
  match(stderr, /ignored-comment-1.*unhandled webhookEvent comment_updated/)
  match(stderr, /foreign-proj-1.*403/)
  match(stderr, /bad-json-1.*invalid JSON body/)
  match(stderr, /invalid-or-missing.*invalid delivery identifier/)
})

test('GitHub last attempt prevents immediate re-read on restart within 10 minutes', async t => {
  const dir = await sandbox(t)
  const dbPath = join(dir, 'journal.sqlite')
  const journal = new Journal(dbPath)
  t.after(() => journal.close())

  journal.registerSources([githubSource, {
    source_id: 'firstmate:home:gh:task', provider: 'firstmate', type: 'task', home_id: 'gh',
    home_path: '/tmp/gh', mode: 'live', coverage: 'active-backlog', command: 'tasks-axi',
  }])
  journal.record({
    source: { source_id: 'firstmate:home:gh:task', type: 'task', home_id: 'gh', mode: 'live', coverage: 'active-backlog', command: 'tasks-axi' },
    started_at: '2026-12-01T00:00:00.000Z',
    observed_at: '2026-12-01T00:00:01.000Z',
    health: 'ok',
    entries: [{ id: 'firstmate:task:gh:t1', fields: { state: 'queued' }, related: [], evidence: { task_id: 't1', state_source: 'tasks-axi' } }],
    pullRequests: {
      links: new Map([['t1', ['https://github.com/example/repo/pull/1']]]),
      started_at: '2026-12-01T00:00:01.000Z',
      generated_at: '2026-12-01T00:00:02.000Z',
      observed_at: '2026-12-01T00:00:02.000Z',
    },
  })
  const prBody = {
    number: 1, base: { repo: { full_name: 'example/repo' } }, state: 'open', merged: false,
    merge_commit_sha: 'a'.repeat(40), draft: false, head: { sha: 'b'.repeat(40) }, updated_at: '2026-12-01T00:00:00.000Z',
  }
  const observe = githubObserver({
    repositories: ['example/repo'],
    get: async path => ({
      status: 200,
      headers: new Map([['etag', '"e1"'], ['x-ratelimit-remaining', '4000']]),
      body: JSON.stringify(path.includes('/pulls/') ? prBody : { total_count: 0, check_runs: [] }),
    }),
  })
  equal(await observe(journal), true)
  ok(journal.sources().find(source => source.source_id === githubSource.source_id).last_attempt_at)

  // 2. pollProvider waits initialDelayMs before first poll and keeps normal interval afterwards.
  const waits = []
  let runs = 0
  const ctrl = new AbortController()
  await pollProvider(() => {
    runs++
    if (runs === 2) ctrl.abort()
    return true
  }, journal, 60, ctrl.signal, {
    initialDelayMs: 540_000,
    wait: async (ms, sig) => {
      waits.push(ms)
      if (sig.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' })
    },
  })
  equal(runs, 2)
  deepEqual(waits, [540_000, 60_000])

  // 3. Restarting `events serve` within 10 minutes of a completed tag read does not re-call `gh`.
  const ghLog = join(dir, 'gh-calls.log')
  const fakeBin = join(dir, 'bin')
  await mkdir(fakeBin)
  await writeFile(join(fakeBin, 'gh'), `#!/bin/sh
echo "$@" >> ${JSON.stringify(ghLog)}
exit 1
`, { mode: 0o700 })
  await writeFile(ghLog, '')
  const recentDbPath = join(dir, 'recent-tags.sqlite')
  const recent = new Journal(recentDbPath)
  recent.registerSources([tagSource])
  const twoMinutesAgo = new Date(Date.now() - 120_000).toISOString()
  recent.recordReleaseTags({
    startedAt: twoMinutesAgo,
    observedAt: twoMinutesAgo,
    tags: null,
    reason: 'deferred',
  })
  recent.close()
  const serveCfg = join(dir, 'tags-serve.json')
  await writeFile(serveCfg, JSON.stringify({ homes: [], github: { cmsandboxTags: true } }))
  const restarted = spawn(process.execPath, [cli, 'serve', '--config', serveCfg, '--db', recentDbPath], {
    env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH}` },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  await sleep(600)
  restarted.kill('SIGTERM')
  const [exitCode] = await once(restarted, 'exit')
  equal(exitCode, 0)
  const { readFile } = await import('node:fs/promises')
  equal(await readFile(ghLog, 'utf8'), '', 'gh must not be called on restart within 10 minutes of last deferred pass')
})

test('real faults end the CLI with distinct clear messages naming the fault', async t => {
  const dir = await sandbox(t)

  // 1. Missing directory / wrong path (ENOENT on read-only, or missing parent)
  await rejects(
    exec(process.execPath, [cli, 'sources', '--db', join(dir, 'missing-dir', 'journal.sqlite')]),
    err => err.code === 1 && /does not exist|cannot open/.test(err.stderr),
  )

  // 2. Corrupt / non-SQLite file
  const corruptPath = join(dir, 'corrupt.sqlite')
  await writeFile(corruptPath, 'definitely not a sqlite database header')
  await chmod(corruptPath, 0o600)
  await rejects(
    exec(process.execPath, [cli, 'sources', '--db', corruptPath]),
    err => err.code === 1 && /corrupt|not a valid SQLite database/.test(err.stderr),
  )

  // 3. Permission denied
  const permPath = join(dir, 'unreadable.sqlite')
  const j = new Journal(permPath)
  j.close()
  await chmod(permPath, 0o000)
  t.after(() => chmod(permPath, 0o600).catch(() => {}))
  await rejects(
    exec(process.execPath, [cli, 'sources', '--db', permPath]),
    err => err.code === 1 && /permission|cannot open|read-only/.test(err.stderr),
  )

  // 4. Disk full mapping (SQLITE_FULL and ENOSPC)
  match(describeJournalFault({ code: 'ERR_SQLITE_ERROR', errcode: 13 }), /disk is full/)
  match(describeJournalFault({ code: 'ENOSPC' }), /disk is full/)
})

test('busy journal during releaseTagObserver does not repeat GitHub requests', async t => {
  const dir = await sandbox(t)
  const dbPath = join(dir, 'journal.sqlite')
  const journal = new Journal(dbPath, { busyTimeoutMs: 100 })
  t.after(() => journal.close())
  journal.registerSources([tagSource])

  let tagCalls = 0
  let deployCalls = 0
  let lock = null
  const observe = releaseTagObserver({
    reader: githubReader({
      get: async path => {
        if (path.includes('/tags?')) {
          tagCalls++
          // Acquire a write lock after the GitHub tag fetch completes so recordReleaseTags hits SQLITE_BUSY.
          lock = await holdWriteLock(dbPath, 450)
          return {
            status: 200,
            headers: new Map([['x-ratelimit-remaining', '4000']]),
            body: JSON.stringify([{ name: 'v1.0.0', commit: { sha: 'a'.repeat(40) } }]),
          }
        }
        deployCalls++
        return {
          status: 200,
          headers: new Map([['x-ratelimit-remaining', '4000']]),
          body: JSON.stringify({ total_count: 0, workflow_runs: [] }),
        }
      },
    }),
  })

  const ctrl = new AbortController()
  let passes = 0
  await pollProvider(async (j, sig) => {
    passes++
    const res = await observe(j, sig)
    if (passes === 1) ctrl.abort()
    return res
  }, journal, 60, ctrl.signal)
  if (lock) await lock.done

  equal(tagCalls, 1)
  equal(deployCalls, 1)
  equal(journal.sources().find(s => s.source_id === tagSource.source_id)?.health, 'ok')
})

test('opening an existing journal recreates any missing schema index automatically', async t => {
  const dir = await sandbox(t)
  const dbPath = join(dir, 'journal.sqlite')
  const initial = new Journal(dbPath)
  initial.close()

  const raw = new DatabaseSync(dbPath)
  raw.exec('DROP INDEX events_live_state_topic')
  equal(raw.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'index' AND name = 'events_live_state_topic'").get(), undefined)
  raw.close()

  const reopened = new Journal(dbPath)
  t.after(() => reopened.close())
  ok(reopened.db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'index' AND name = 'events_live_state_topic'").get())
})
