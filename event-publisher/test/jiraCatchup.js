import { deepEqual, equal, match, ok, rejects, throws } from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { BusyTracker, Journal } from '../journal.js'
import { pollProvider } from '../polling.js'
import { jiraConfig, jiraOwnerInbox, jiraRestBase, startJiraWebhook } from '../jira.js'
import { jiraCatchupInterval, jiraCatchupObserver, jiraCatchupReadLimit } from '../jiraCatchup.js'

const minute = 60_000
const epoch = Date.UTC(2026, 0, 1, 12)
const ago = minutes => new Date(epoch - minutes * minute).toISOString()
const secret = 'synthetic-webhook-credential'
const token = 'synthetic-reader'
const fields = { owner: 'customfield_1', decisions: 'customfield_2', blockerType: 'customfield_3',
  blockerTarget: 'customfield_4', blockerCondition: 'customfield_5' }
const raw = { projectId: '1', cloudId: '11111111-2222-3333-4444-555555555555', site: 'https://example.atlassian.net', fields }
const routing = { owners: { Group: 'main' }, enabledHomes: new Set(['main']) }
const author = { accountId: 'synthetic-account', displayName: 'private' }
const card = (id = 1) => ({
  id: String(id), key: `SAMPLE-${id}`,
  fields: { project: { id: raw.projectId }, status: { name: 'Queued' }, [fields.owner]: { value: 'Group' } },
})
const comment = (id, age = 3) => ({ id: String(id), author, created: ago(age), body: 'private note' })
const change = (id, age = 4) => ({ id: String(id), created: ago(age), author,
  items: [{ fieldId: 'status', fromString: 'Decision', toString: 'Queued' }] })

function fixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'catchup-'))
  const file = join(dir, 'journal.sqlite')
  const config = jiraConfig({ ...raw, dependencyNotices: false, catchup: true, ...options }, routing)
  const f = {
    file, config, clock: epoch, issues: [card()], comments: [], changes: [], histories: new Map(), calls: [], logs: [],
    restart(nextConfig = f.config) {
      f.config = nextConfig
      f.journal?.close()
      f.journal = new Journal(file)
      f.journal.registerSources([f.config.source])
      f.pass = jiraCatchupObserver(f.config, token, secret, {
        request: (url, options) => f.request(new URL(url), options),
        now: () => f.clock, log: line => f.logs.push(line),
      })
    },
    state: () => f.journal.jiraCatchupState(f.config.source.source_id, 0),
    async request(url, options) {
      equal(options.headers.Authorization, `Bearer ${token}`)
      equal(options.redirect, 'error')
      const kind = url.pathname.split('/').at(-1)
      const body = options.body && JSON.parse(options.body)
      const startAt = Number(url.searchParams.get('startAt'))
      const count = Number(url.searchParams.get('maxResults'))
      f.calls.push({ kind, startAt, body, path: url.pathname })
      const override = await f.intercept?.(kind, body)
      if (override) return override
      if (kind === 'jql') {
        if (body.jql.includes('status =')) return Response.json({ isLast: true, issues: [] })
        const query = body.jql.match(/^project = 1 AND updated >= "-(\d+)m"(?: AND id > (\d+))? ORDER BY id ASC$/)
        ok(query)
        const since = f.clock - Number(query[1]) * minute
        const after = Number(query[2] ?? 0)
        const candidates = f.issues.filter(issue => Number(issue.id) > after &&
          (!issue.fields.updated || Date.parse(issue.fields.updated) >= since))
        const offset = Number(body.nextPageToken ?? 0)
        const end = offset + (f.searchSize ?? 100)
        return Response.json({ issues: candidates.slice(offset, end), isLast: end >= candidates.length, nextPageToken: String(end) })
      }
      ok(['comment', 'changelog'].includes(kind))
      if (kind === 'comment') equal(url.searchParams.get('orderBy'), '-created')
      const history = f.histories.get(url.pathname.split('/').at(-2)) ?? f
      const rows = kind === 'comment' ? history.comments : history.changes
      return Response.json({ startAt, total: rows.length, maxResults: count,
        [kind === 'comment' ? 'comments' : 'values']: rows.slice(startAt, startAt + count) })
    },
  }
  f.restart()
  t.after(() => { f.journal.close(); rmSync(dir, { recursive: true, force: true }) })
  return f
}

async function webhook(t, f) {
  const listen = Server.prototype.listen
  const mock = t.mock.method(Server.prototype, 'listen', function (_, host) { return listen.call(this, 0, host) })
  const listener = await startJiraWebhook(f.journal, f.config, secret, token)
  mock.mock.restore()
  t.after(listener.close)
  return async (delivery, data) => {
    const body = JSON.stringify({ timestamp: epoch, issue: card(), user: author, ...data })
    const signature = createHmac('sha256', secret).update(body).digest('hex')
    const response = await fetch(listener.url, { method: 'POST', body, headers: {
      'X-Hub-Signature': 'sha256=' + signature, 'X-Atlassian-Webhook-Identifier': delivery,
    } })
    equal(response.status, 204)
  }
}

test('catch-up uses the original status caller without a second history read', async t => {
  const f = fixture(t)
  f.restart({ ...f.config, ownerRouting: { ...routing, selfStatusOwners: new Set(['Group']) } })
  const move = (id, caller) => ({ ...change(id, 6 - id), historyMetadata: { type: 'tinstar.caller', extraData: { caller } } })
  f.changes = [move(1, 'Group'), move(2, 'Other'), change(3, 3)]
  equal(await f.pass(f.journal), true)
  deepEqual(f.journal.events().map(e => [e.evidence.source_reference.changelog_id, e.jiraOwnerRoute]),
    [['3', 'main'], ['2', 'main'], ['1', undefined]])
  equal(f.calls.some(call => call.kind === 'list'), false)
})

test('missed comment and multi-field change use webhook projections, routes and original times', async t => {
  const f = fixture(t)
  f.issues[0].self = `${jiraRestBase(f.config)}/issue/${card().id}`
  f.comments = [comment(1)]
  const update = change(2)
  update.items.push({ fieldId: 'summary', fromString: 'before', toString: 'after' })
  f.changes = [{ ...change(3, 5), items: [{ fieldId: 'priority' }] }, update]
  equal(await f.pass(f.journal), true)
  const events = f.journal.events()
  deepEqual(events.map(e => e.event_type), ['ticket.comment.created', 'ticket.status.changed', 'ticket.summary.changed'])
  const [note, status] = events
  equal(note.change.after, 'private note')
  equal(note.occurred_at, ago(3))
  equal(note.evidence.source_reference.comment_author_id, author.accountId)
  equal(note.evidence.source_reference.issue_status, 'Queued')
  equal(status.occurred_at, ago(4))
  equal(status.evidence.source_reference.account_id, author.accountId)
  deepEqual(status.change, { field: 'status', before: 'Decision', after: 'Queued' })
  equal(jiraOwnerInbox(note).topic, 'inbox.mate.main')
  equal(jiraOwnerInbox(status).event_type, 'ticket.decision.answered')
  for (const event of events) {
    equal(event.observed_at, ago(0))
    equal(event.observation.method, 'catch-up')
    equal(event.evidence.confidence_basis, 'authenticated Jira read')
  }
  deepEqual(f.logs, events.map((e, i) => `Jira catch-up ${card().key} ${e.event_type} ${i ? 2 : 1}`))
  equal(f.journal.hasJiraDelivery(f.config.source.source_id, null, 'changelog:1:3'), false)
})

test('plain-text comment pages preserve multiline webhook text, self suppression and owner routing', async t => {
  const live = fixture(t)
  const post = await webhook(t, live)
  const recovered = fixture(t)
  for (const [id, caller] of [[1, 'Group'], [2, 'Other']]) {
    const note = { ...comment(id), body: `First line\nSecond line\n\nRecorded via Tin Star (${caller})` }
    await post('live-' + id, { webhookEvent: 'comment_created', comment: note })
    recovered.comments.push(note)
  }
  equal(await recovered.pass(recovered.journal), true)
  deepEqual(recovered.calls.map(call => call.path.split('/rest/api/')[1]), [
    '3/search/jql', '2/issue/1/comment', '3/issue/1/changelog',
  ])
  const projection = event => ({
    text: event.change.after, route: event.jiraOwnerRoute, topic: jiraOwnerInbox(event)?.topic,
  })
  const events = recovered.journal.events()
  deepEqual(events.map(projection), live.journal.events().map(projection))
  deepEqual(events.map(event => event.change.after), recovered.comments.map(note => note.body))
  equal(jiraOwnerInbox(events[0]), null)
  equal(jiraOwnerInbox(events[1]).topic, 'inbox.mate.main')
})

test('a structured comment is still projected once across repeated reads and a late webhook', async t => {
  const f = fixture(t)
  const paragraph = text => ({ type: 'paragraph', content: [{ type: 'text', text }] })
  const note = { ...comment(1), body: { type: 'doc', version: 1, content: [paragraph('First'), paragraph('Second')] } }
  f.comments = [note]
  equal(await f.pass(f.journal), true)
  equal(await f.pass(f.journal), true)
  const post = await webhook(t, f)
  await post('late', { webhookEvent: 'comment_created', comment: { ...note, body: 'First\nSecond' } })
  const events = f.journal.events()
  equal(events.length, 1)
  equal(events[0].observation.method, 'catch-up')
  equal(events[0].change.after, 'First\nSecond')
  equal(f.logs.length, 1)
})

test('restricted and self-authored comments cannot trigger owner delivery', async t => {
  const f = fixture(t)
  f.comments = [{ ...comment(1), visibility: { type: 'role', value: 'private' } },
    { ...comment(2), body: 'Recorded via Tin Star (Group)' }]
  equal(await f.pass(f.journal), true)
  const [restricted, self] = f.journal.events()
  equal(restricted.evidence.source_reference.comment_visibility_restricted, true)
  deepEqual(restricted.change, { field: 'comment' })
  equal(jiraOwnerInbox(restricted), null)
  equal(jiraOwnerInbox(self), null)
  ok(!JSON.stringify([restricted, f.logs]).includes('private'))
})

test('signed webhook before, during a stalled read and after recovery wins exactly once', async t => {
  const f = fixture(t)
  const post = await webhook(t, f)
  const send = id => post('http-' + id, { webhookEvent: 'comment_created', comment: comment(id) })
  f.comments = [comment(1), comment(2), comment(3)]
  f.changes = [change(4)]
  await send(1)
  const waiting = Promise.withResolvers()
  const resume = Promise.withResolvers()
  f.intercept = async kind => {
    if (kind === 'comment') {
      waiting.resolve()
      await resume.promise
    }
  }
  const pass = f.pass(f.journal)
  await waiting.promise
  await send(2)
  resume.resolve()
  equal(await pass, true)
  await send(3)
  await post('late-status', { webhookEvent: 'jira:issue_updated', changelog: change(4) })
  deepEqual(f.journal.events().map(e => e.observation.method), ['webhook', 'webhook', 'catch-up', 'catch-up'])
  equal(f.logs.length, 2)
})

test('issue creation has one identity, updates without change IDs stay distinct and comment edits and deletes are ignored', async t => {
  const f = fixture(t)
  const post = await webhook(t, f)
  for (const suffix of ['a', 'b']) {
    await post('create-' + suffix, { webhookEvent: 'jira:issue_created' })
    await post('update-' + suffix, { webhookEvent: 'jira:issue_updated', changelog: { items: change(1).items } })
  }
  for (const webhookEvent of ['comment_updated', 'comment_deleted']) await post(webhookEvent, { webhookEvent, comment: comment(1) })
  deepEqual(f.journal.events().map(e => e.event_type), ['ticket.created', 'ticket.status.changed', 'ticket.status.changed'])
})

test('a busy journal retries only the recovered delivery while the publisher keeps running', async t => {
  const f = fixture(t)
  f.comments = [comment(1)]
  const locker = new Journal(f.file)
  t.after(() => locker.close())
  f.journal.db.exec('PRAGMA busy_timeout = 0')
  const messages = []
  f.journal.busyTracker = new BusyTracker({
    logAfterMs: 0, maxWaitMs: 3000,
    log(message) {
      messages.push(message)
      // Release on the next turn only after SQLite has reported contention.
      if (messages.length === 1) setImmediate(() => locker.db.exec('ROLLBACK'))
    },
  })
  f.intercept = kind => {
    if (kind === 'changelog') locker.db.exec('BEGIN IMMEDIATE')
  }
  const controller = new AbortController()
  equal(await pollProvider(f.pass, f.journal, null, controller.signal), true)
  equal(controller.signal.aborted, false)
  equal(messages.length, 2)
  match(messages[1], /available again/)
  deepEqual(f.calls.map(call => call.kind), ['jql', 'comment', 'changelog'])
  equal(f.journal.events().length, 1)
  equal(f.logs.length, 1)
  equal(f.state().through, epoch - 2 * minute)
})

test('overlapping passes share atomic native claims and cannot rewind comparison time', async t => {
  const f = fixture(t)
  f.changes = [change(1)]
  const second = new Journal(f.file)
  t.after(() => second.close())
  const waiting = Promise.withResolvers()
  const resume = Promise.withResolvers()
  f.intercept = async kind => {
    if (kind === 'changelog') {
      f.intercept = null
      waiting.resolve()
      await resume.promise
    }
  }
  const slow = f.pass(f.journal)
  await waiting.promise
  f.clock += minute
  equal(await f.pass(second), true)
  resume.resolve()
  equal(await slow, true)
  equal(f.state().through, epoch - minute)
  equal(f.journal.events().length, 1)
  equal(f.logs.length, 1)
})

test('enabling catch-up on an old journal upgrades the missing table and starts at the configured lookback', async t => {
  const f = fixture(t, { catchup: false })
  const sourceId = f.config.source.source_id
  f.journal.recordJiraDelivery(sourceId, 'existing', {
    native: 'changelog:1:9', observedAt: ago(90 * 24 * 60), events: [],
  })
  // Simulate the previous schema with every other table and index intact.
  f.journal.db.exec('DROP TABLE jira_catchup')
  f.restart(jiraConfig({ ...raw, catchup: true, catchupLookbackMinutes: 12, dependencyNotices: false }, routing))
  f.comments = [comment(1, 12), comment(2, 13)]
  f.changes = [change(3, 13), change(4, 11)]
  equal(await f.pass(f.journal), true)
  equal(f.state().floor, epoch - 12 * minute)
  equal(f.journal.hasJiraDelivery(sourceId, 'existing', 'changelog:1:9'), true)
  deepEqual(f.journal.events().map(event => event.occurred_at), [ago(11), ago(12)])
})

test('first search failure pins the lookback, warns once through throttling and recovers', async t => {
  const f = fixture(t, { catchupLookbackMinutes: 10 })
  f.comments = [comment(1, 9), comment(2, 11)]
  f.intercept = () => { throw new Error('private') }
  equal(await f.pass(f.journal), false)
  const initial = f.state().through
  equal(initial, epoch - 10 * minute)
  f.clock += 5 * minute
  f.restart()
  f.intercept = () => new Response('private', { status: 429 })
  equal(await f.pass(f.journal), false)
  equal(f.state().through, initial)
  equal(f.logs.length, 1)
  ok(!f.logs[0].includes('private'))
  f.intercept = null
  equal(await f.pass(f.journal), true)
  equal(f.journal.events().length, 1)
  equal(f.state().through, epoch + 3 * minute)
  f.intercept = () => Response.json({ isLast: false, issues: [] })
  equal(await f.pass(f.journal), false)
  equal(f.logs.length, 3)
})

test('restart after a partial write retries the window and a failed dependency lookup', async t => {
  const f = fixture(t, { dependencyNotices: true })
  f.comments = [comment(1)]
  f.changes = [change(1)]
  f.intercept = (_, body) => body?.jql.includes('status =') ? new Response(null, { status: 429 }) : null
  equal(await f.pass(f.journal), false)
  equal(f.journal.events().length, 1)
  const initial = f.state().through
  f.restart()
  equal(f.state().through, initial)
  f.intercept = (_, body) => body?.jql.includes('status =') ? Response.json({ isLast: true, issues: [
    { ...card(2), fields: { ...card(2).fields, [fields.blockerTarget]: card().key } },
  ] }) : null
  equal(await f.pass(f.journal), true)
  deepEqual(f.journal.events().map(e => e.event_type), ['ticket.comment.created', 'ticket.status.changed', 'ticket.dependency.changed'])
  equal(f.logs.filter(line => line.includes('ticket.comment.created')).length, 1)
})

test('quiet passes, delayed indexing and the webhook grace period', async t => {
  const f = fixture(t)
  f.issues = []
  equal(await f.pass(f.journal), true)
  equal(f.calls.length, 1)
  equal(jiraCatchupInterval, 300)
  f.issues = [card()]
  f.comments = [comment(1, -4), comment(2, 3)]
  f.clock += jiraCatchupInterval * 1000
  equal(await f.pass(f.journal), true)
  equal(f.journal.events().length, 1)
  equal(f.journal.events()[0].evidence.source_reference.comment_id, '2')
  f.clock += jiraCatchupInterval * 1000
  equal(await f.pass(f.journal), true)
  equal(f.journal.events().length, 2)
})

test('eight hours of missed updates take one scan of 230 tickets', async t => {
  const f = fixture(t)
  f.issues = []
  f.clock -= 8 * 60 * minute
  equal(await f.pass(f.journal), true)
  f.clock = epoch
  f.calls.length = 0
  f.issues = Array.from({ length: 230 }, (_, i) => card(i + 1))
  // Every ticket was touched again in the final hour, so every search sees it.
  for (const [i, issue] of f.issues.entries()) {
    issue.fields.updated = ago(3)
    f.histories.set(issue.id, { comments: [], changes: [change(1, 480 - 2 * i), change(2, 3)] })
  }
  const target = epoch - 2 * minute
  let passes = 0
  while (f.state().through < target) {
    const before = f.calls.length
    equal(await f.pass(f.journal), true)
    ok(f.calls.length - before <= jiraCatchupReadLimit)
    f.clock += jiraCatchupInterval * 1000
    passes++
    ok(passes <= 100, 'catch-up did not reach the original cutoff')
  }
  t.diagnostic(`${f.calls.length} reads in ${passes} passes`)
  const recovered = f.journal.events({ limit: 1000 }).map(({ evidence: { source_reference: ref } }) =>
    [ref.issue_id, ref.changelog_id])
  deepEqual(recovered.sort(), f.issues.flatMap(({ id }) => [[id, '1'], [id, '2']]).sort())
  equal(f.state().through, target)
  // One comment page, changelog probe and changelog page per issue, plus a search per pass.
  ok(f.calls.length <= 3 * f.issues.length + passes)
  ok(passes <= 9)
})

test('an old one-hour checkpoint finishes before a fresh scan covers the remaining outage', async t => {
  const f = fixture(t)
  const through = epoch - 480 * minute
  const state = f.journal.jiraCatchupState(f.config.source.source_id, through)
  const until = through + 60 * minute
  // The previous reader finished the first ticket and found no comments on the second.
  f.journal.saveJiraCatchup(state, through, { until, after: '1', cursor: { id: '2', start: null } })
  f.restart()
  f.issues.push(card(2))
  f.changes = [change(1, 120)]
  f.histories.set('2', { comments: [], changes: [change(2, 450)] })
  equal(await f.pass(f.journal), true)
  equal(f.state().through, until)
  deepEqual(f.calls.map(call => call.kind), ['jql', 'changelog'])
  deepEqual(f.journal.events().map(e => e.occurred_at), [ago(450)])
  f.clock += jiraCatchupInterval * 1000
  equal(await f.pass(f.journal), true)
  equal(f.state().through, f.clock - 2 * minute)
  deepEqual(f.journal.events().map(e => e.occurred_at), [ago(450), ago(120)])
})

test('edits on both sides of a paused scan and a new ticket are recovered by the next scan', async t => {
  const f = fixture(t, { catchupLookbackMinutes: 480 })
  f.issues = Array.from({ length: 42 }, (_, i) => card(i + 1))
  for (const issue of f.issues) issue.fields.updated = ago(350)
  const addComment = (issue, id, age) => {
    issue.fields.updated = ago(age)
    const history = f.histories.get(issue.id) ?? { comments: [], changes: [] }
    history.comments.unshift(comment(id, age))
    f.histories.set(issue.id, history)
  }
  const first = f.issues[0]
  const last = f.issues.at(-1)
  addComment(first, 1, 300)
  addComment(last, 2, 200)
  addComment(last, 3, 1)
  equal(await f.pass(f.journal), true)
  equal(f.state().resume.after, '39')
  f.restart()
  f.clock += jiraCatchupInterval * 1000
  addComment(first, 4, -1)
  addComment(last, 5, -2)
  f.issues.push(card(43))
  addComment(f.issues.at(-1), 6, -3)
  addComment(f.issues[1], 7, 6) // Indexed late, within the five-minute overlap.
  const recovered = () => f.journal.events().map(e => e.evidence.source_reference.comment_id).sort()
  equal(await f.pass(f.journal), true)
  equal(f.state().through, epoch - 2 * minute)
  deepEqual(recovered(), ['1', '2'])
  f.clock += jiraCatchupInterval * 1000
  equal(await f.pass(f.journal), true)
  deepEqual(recovered(), ['1', '2', '3', '4', '5', '6', '7'])
})

test('paged searches and histories stop at the first old page and skip the middle of old changelogs', async t => {
  const f = fixture(t)
  f.issues.push(card(2))
  f.searchSize = 1
  f.comments = Array.from({ length: 130 }, (_, i) => comment(i + 1, i < 30 ? 3 : 120))
  f.changes = Array.from({ length: 130 }, (_, i) => change(i + 1, i < 100 ? 120 : 4))
  equal(await f.pass(f.journal), true)
  equal(f.journal.events({ limit: 200 }).length, 120)
  deepEqual(f.calls.filter(r => r.kind === 'comment').map(r => r.startAt), [0, 25, 0, 25])
  deepEqual(f.calls.filter(r => r.kind === 'changelog').map(r => r.startAt), [0, 105, 80, 0, 105, 80])
  equal(f.calls.filter(r => r.kind === 'jql').length, 2)
})

test('a read cap pauses mid-issue and resumes after restart without skipping the rest of the project', async t => {
  const f = fixture(t)
  f.issues = Array.from({ length: jiraCatchupReadLimit / 2 + 2 }, (_, i) => card(i + 1))
  f.comments = [comment(1)]
  f.changes = [change(1)]
  equal(await f.pass(f.journal), true)
  equal(f.calls.length, jiraCatchupReadLimit)
  equal(f.state().through, epoch - 60 * minute)
  f.restart()
  f.calls.length = 0
  equal(await f.pass(f.journal), true)
  ok(f.calls.length < 10)
  equal(f.state().through, epoch - 2 * minute)
  equal(f.logs.length, f.issues.length * 2)
  equal(f.journal.events().length, f.logs.length)
})

async function pauseAfterProbe(f) {
  f.searchSize = (jiraCatchupReadLimit - 4) / 2
  f.issues = [...Array.from({ length: f.searchSize }, (_, i) => card(i + 1)), f.issues[0]]
  const last = f.issues.at(-1)
  last.id = String(f.issues.length)
  last.key = 'SAMPLE-' + last.id
  f.intercept = kind => {
    if (kind !== 'jql' && !f.calls.at(-1).path.includes('/issue/' + last.id + '/')) {
      return Response.json({ startAt: 0, total: 0, comments: [], values: [] })
    }
  }
  equal(await f.pass(f.journal), true)
  equal(f.calls.length, jiraCatchupReadLimit)
  equal(f.state().resume.cursor.id, last.id)
  f.restart()
  f.clock += 5 * minute
  f.calls.length = 0
}

for (const deleted of [1, 4, 28]) {
  test(`resumed comment pagination recovers after deleting ${deleted} comments`, async t => {
    const f = fixture(t)
    f.comments = Array.from({ length: 28 }, (_, i) => comment(i + 1))
    const ids = f.comments.map(c => c.id)
    await pauseAfterProbe(f)
    equal(f.state().resume.cursor.start, 25)
    f.comments.splice(0, deleted)
    equal(await f.pass(f.journal), true)
    equal(f.state().through, epoch - 2 * minute)
    deepEqual(f.journal.events().map(e => e.evidence.source_reference.comment_id),
      deleted === 28 ? ids.slice(0, 25) : ids)
    equal(f.logs.length, f.journal.events().length)
    ok(f.calls.length < jiraCatchupReadLimit)
  })
}

test('resumed routing uses the fields at the changelog probe and rewinds earlier changes', async t => {
  const f = fixture(t)
  const current = f.issues[0].fields
  Object.assign(current, { status: { name: 'Waiting For' }, [fields.blockerType]: { value: 'Actor' },
    [fields.blockerTarget]: null, [fields.blockerCondition]: token })
  f.comments = [comment(1), comment(2, 6)]
  f.changes = [change(1, 8), { ...change(2, 5), items: [
    { fieldId: 'status', fromString: 'Queued', toString: 'Waiting For' },
  ] }]
  await pauseAfterProbe(f)
  const snapshot = f.state().resume.cursor.fields
  current.status = { name: 'Queued' }
  current[fields.owner] = { value: 'Other' }
  current[fields.blockerTarget] = 'Other'
  f.changes.push({ ...change(3, -1), items: [
    { fieldId: fields.owner, fromString: 'Group', toString: 'Other' },
    { fieldId: 'status', fromString: 'Waiting For', toString: 'Queued' },
  ] })
  equal(await f.pass(f.journal), true)
  const notes = f.journal.events().filter(e => e.event_type === 'ticket.comment.created')
  deepEqual(notes.map(e => [e.jiraOwnerRoute, e.evidence.source_reference.issue_status]),
    [['main', 'Waiting For'], ['main', 'Queued']])
  deepEqual(snapshot, { status: { name: 'Waiting For' }, [fields.owner]: { value: 'Group' },
    [fields.blockerType]: { value: 'Actor' }, [fields.blockerTarget]: null,
    [fields.blockerCondition]: '[credential omitted]' })
})

test('catch-up is opt-in with finite first-run coverage', () => {
  equal(jiraConfig(raw).catchup, false)
  throws(() => jiraConfig({ ...raw, catchup: true, webhook: false }))
  throws(() => jiraConfig({ ...raw, catchupLookbackMinutes: 0 }))
})

test('newer changes restore the historical owner and status even inside the webhook grace period', async t => {
  const f = fixture(t)
  f.issues[0].fields[fields.owner] = { value: 'Other' }
  f.changes = [{ ...change(3, 1), items: [
    { fieldId: fields.owner, fromString: 'Group', toString: 'Other' },
    { fieldId: 'status', fromString: 'Waiting For', toString: 'Queued' },
  ] }]
  f.comments = [comment(1)]
  equal(await f.pass(f.journal), true)
  const [note] = f.journal.events()
  equal(note.jiraOwnerRoute, 'main')
  equal(note.evidence.source_reference.issue_status, 'Waiting For')
  equal(f.logs.length, 1)
})

test('webhook commits after the catch-up receipt check while routing is in flight', async t => {
  const f = fixture(t)
  const post = await webhook(t, f)
  delete f.issues[0].fields[fields.owner]
  f.comments = [comment(1)]
  f.intercept = async kind => {
    if (kind !== card().id) return
    await post('concurrent', { webhookEvent: 'comment_created', comment: comment(1) })
    return Response.json(card())
  }
  equal(await f.pass(f.journal), true)
  deepEqual(f.journal.events().map(e => e.observation.method), ['webhook'])
  deepEqual(f.logs, [])
})

test('serve requires the read token and starts the enabled reader beside the listener', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'catchup-serve-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'journal.sqlite')
  const config = join(dir, 'publisher.json')
  const preload = join(dir, 'fake.mjs')
  writeFileSync(config, JSON.stringify({ jira: { ...raw, catchup: true } }))
  writeFileSync(preload, `
    import { Server } from 'node:http'
    const listen = Server.prototype.listen
    Server.prototype.listen = function (_, host) { return listen.call(this, 0, host) }
    globalThis.fetch = async (url, options) => {
      if (options.headers.Authorization !== 'Bearer ${token}') throw new Error('Missing credential')
      if (url.endsWith('/search/jql')) return Response.json({ isLast: true, issues: [${JSON.stringify(card())}] })
      if (url.includes('/comment?')) return Response.json({ startAt: 0, total: 1, comments: [
        { id: '1', body: 'private', created: new Date(Date.now() - 180000).toISOString() },
      ] })
      if (!url.includes('/changelog?')) throw new Error('Unexpected read')
      setImmediate(() => process.emit('SIGTERM'))
      return Response.json({ startAt: 0, total: 0, values: [] })
    }
  `)
  const run = readToken => promisify(execFile)(process.execPath,
    ['--import', preload, fileURLToPath(new URL('../events', import.meta.url)), 'serve', '--config', config, '--db', file],
    { env: { EVENTS_JIRA_WEBHOOK_SECRET: secret, EVENTS_JIRA_READ_TOKEN: readToken }, timeout: 5000 })
  await rejects(run(''), /requires EVENTS_JIRA_READ_TOKEN/)
  const { stderr } = await run(token)
  match(stderr, /Jira webhook listening/)
  ok(stderr.includes(`Jira catch-up ${card().key} ticket.comment.created 1`))
  ok(!stderr.includes('private'))
  const journal = new Journal(file, { readOnly: true })
  t.after(() => journal.close())
  equal(journal.events()[0].observation.method, 'catch-up')
})

test('failed pages and foreign projects keep the window open without publishing data', async t => {
  const f = fixture(t)
  f.issues[0].fields.project.id = '2'
  equal(await f.pass(f.journal), false)
  equal(f.calls.length, 1)
  f.issues = [card()]
  f.intercept = kind => kind === 'comment' && Response.json({ startAt: 0, total: 1, comments: [] })
  equal(await f.pass(f.journal), false)
  equal(f.state().through, epoch - 60 * minute)
  equal(f.journal.events().length, 0)
  equal(f.logs.length, 1)
})

test('routing searches consume the same cap and resume within a change page', async t => {
  const f = fixture(t, { dependencyNotices: true })
  f.changes = Array.from({ length: jiraCatchupReadLimit }, (_, i) => change(i + 1))
  equal(await f.pass(f.journal), true)
  equal(f.calls.length, jiraCatchupReadLimit)
  ok(f.state().resume.cursor.end > 0)
  f.restart()
  equal(await f.pass(f.journal), true)
  equal(f.state().through, epoch - 2 * minute)
  equal(f.journal.events().length, f.changes.length)
  equal(f.logs.length, f.changes.length)
})
