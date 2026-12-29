import { deepEqual, equal, match, ok, rejects, throws } from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createHmac, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { checkOwnerSubject, publishPage, readRelayConfig } from '../jetstream.js'
import { JetStreamApiError, JetStreamApiCodes } from '@nats-io/jetstream'
import { Journal } from '../journal.js'
import { auditCaller, jiraConfig, jiraOwnerInbox, matchesDependencyTarget, prepareJiraDelivery } from '../jira.js'
import { loadOwnerRouting, normalizeActorTarget, resolveOwnerRoute } from '../ownerRouting.js'
import { deliverMessage, deliveryRequestId } from '../subscriber.js'

const attachmentA = 'Attached report.pdf (120 bytes) via Tin Star (Group A) [Jira attachment 123]'
const attachmentB = 'Attached notes.pdf (80 bytes) via Tin Star (Group B) [Jira attachment 124]'
const cli = fileURLToPath(new URL('../events', import.meta.url))
const exec = promisify(execFile)
let webhook
const secret = 'synthetic-jira-webhook-secret-for-the-fixture'
const jira = {
  site: 'https://example.atlassian.net', cloudId: '11111111-2222-4333-8444-555555555555',
  projectId: '12345',
  fields: { owner: 'customfield_12001', decisions: 'customfield_12002', blockerType: 'customfield_12003',
    blockerTarget: 'customfield_12004', blockerCondition: 'customfield_12005' },
}
const occurred = Date.UTC(2026, 0, 1, 12, 30)
const issue = {
  id: '98765', key: 'WORK-1', self: `${jira.site}/rest/api/2/issue/98765`,
  fields: { project: { id: jira.projectId }, summary: 'Inspect the source journal', status: { name: 'Backlog' }, issuetype: { name: 'Task' } },
}
const webhookEvent = (name, fields = {}) => ({
  timestamp: occurred, webhookEvent: name, issue,
  user: { accountId: '123:synthetic-actor', emailAddress: 'private@example.test' }, ...fields,
})
const signature = bytes => 'sha256=' + createHmac('sha256', secret).update(bytes).digest('hex')

async function until(condition, diagnostics = () => '') {
  const deadline = Date.now() + 8_000
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for publisher fixture. ${diagnostics()}`)
    await sleep(20)
  }
}

function start(t, args, env = process.env) {
  const child = spawn(process.execPath, [cli, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  const logs = { stdout: '', stderr: '' }
  child.stdout.on('data', chunk => { logs.stdout += chunk })
  child.stderr.on('data', chunk => { logs.stderr += chunk })
  const exited = once(child, 'close')
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
    return exited
  }
  t.after(stop)
  return { logs, stop }
}

async function post(delivery, payload, { url = webhook, signed = true, headers = {} } = {}) {
  const body = typeof payload === 'string' ? payload : JSON.stringify(payload)
  return fetch(url, { method: 'POST', body, headers: {
    'Content-Type': 'application/json',
    ...(delivery == null ? {} : { 'X-Atlassian-Webhook-Identifier': delivery }),
    ...(signed ? { 'X-Hub-Signature': signature(body) } : {}), ...headers,
  } })
}

async function isolatedListener(directory) {
  const preload = join(directory, 'jira-listener-preload.mjs')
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
  return preload
}

test('serve verifies signed Jira deliveries and replays one durable project-scoped stream across restart', { timeout: 45_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'event-publisher-jira-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const configPath = join(directory, 'config.json')
  const dbPath = join(directory, 'journal.sqlite')
  const envCheck = join(directory, 'firstmate-env-check')
  await mkdir(join(directory, 'bin'))
  await writeFile(join(directory, 'bin', 'fm-fleet-snapshot.sh'), `#!/bin/sh
if [ "${'${EVENTS_JIRA_WEBHOOK_SECRET+x}'}" ] || [ "${'${EVENTS_JIRA_READ_TOKEN+x}'}" ]; then result=inherited; else result=clear; fi
printf '%s\\n' "$result" > "$FM_HOME/firstmate-env-check"
exit 1
`, { mode: 0o700 })
  const { decisions: _missing, ...partialFields } = jira.fields
  await writeFile(configPath, JSON.stringify({ jira: { ...jira, fields: partialFields }, homes: [] }))
  await rejects(exec(process.execPath, [cli, 'serve', '--config', configPath, '--db', dbPath], {
    env: { ...process.env, EVENTS_JIRA_WEBHOOK_SECRET: secret },
  }), error => error.code === 1 && error.stderr.includes('all five distinct native custom field IDs'))
  await writeFile(configPath, JSON.stringify({ jira, homes: [{ id: 'example', path: directory, mode: 'fixture' }] }))
  const args = ['serve', '--config', configPath, '--db', dbPath]
  const run = (...flags) => exec(process.execPath, [cli, ...flags, '--db', dbPath])
  const listenerPreload = await isolatedListener(directory)
  await rejects(exec(process.execPath, [cli, ...args], { env: { ...process.env, EVENTS_JIRA_WEBHOOK_SECRET: '' } }),
    error => error.code === 2 && error.stderr.includes('EVENTS_JIRA_WEBHOOK_SECRET'))
  const unexpectedFetchLog = join(directory, 'unexpected-fetch.log')
  const blockedFetchPreload = join(directory, 'jira-blocked-fetch-preload.mjs')
  await writeFile(unexpectedFetchLog, '')
  await writeFile(blockedFetchPreload, `import { appendFileSync } from 'node:fs'
globalThis.fetch = async () => {
  appendFileSync(${JSON.stringify(unexpectedFetchLog)}, 'fetch attempted\\n')
  throw new Error('Unexpected outbound fetch in credential-free publisher')
}
`)
  const serve = async (env = {}, extraOptions = `--import ${JSON.stringify(blockedFetchPreload)}`) => {
    const publisher = start(t, args, {
      ...process.env, EVENTS_JIRA_WEBHOOK_SECRET: secret, EVENTS_JIRA_READ_TOKEN: '', ...env,
      NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import ${JSON.stringify(listenerPreload)}`, extraOptions].filter(Boolean).join(' '),
    })
    const listening = /Jira webhook listening on (http:\/\/127\.0\.0\.1:\d+\/webhooks\/jira)\n/
    await until(() => listening.test(publisher.logs.stderr), () => publisher.logs.stderr)
    webhook = publisher.logs.stderr.match(listening)[1]
    return publisher
  }
  let publisher = await serve()
  match(publisher.logs.stderr, /Jira issue-link events need EVENTS_JIRA_READ_TOKEN.*HTTP 503/)
  await until(() => existsSync(envCheck) && readFileSync(envCheck, 'utf8').endsWith('\n'))
  equal(readFileSync(envCheck, 'utf8'), 'clear\n')

  equal((await fetch(webhook)).status, 405)
  equal((await post('wrong-path', webhookEvent('jira:issue_created'), { url: new URL('/other', webhook) })).status, 404)
  const triggeredByUser = webhook + '?triggeredByUser=123:synthetic-actor'
  equal((await post('unsigned', '{ invalid JSON', { signed: false, url: triggeredByUser })).status, 401)
  equal((await post('bad-body', '{ invalid JSON', { url: triggeredByUser, headers: { 'X-Hub-Signature': signature('different bytes') } })).status, 401)
  equal((await post('signed-invalid-json', '{ invalid JSON')).status, 400)
  equal((await post(null, webhookEvent('jira:issue_created'))).status, 400)
  equal((await post(null, webhookEvent('jira:issue_created', {
    issue: { ...issue, fields: { ...issue.fields, project: { id: '99999' } } },
  }))).status, 403)
  equal((await post('foreign-site', webhookEvent('jira:issue_created', {
    issue: { ...issue, self: 'https://other.atlassian.net/rest/api/2/issue/98765' },
  }))).status, 403)
  const oversized = await new Promise((resolve, reject) => {
    const req = request(webhook, { method: 'POST', headers: {
      'Content-Length': '1048577', 'X-Hub-Signature': signature('bogus bytes'),
    } }, res => { res.resume(); resolve(res.statusCode) })
    req.on('error', reject)
    req.end()
  })
  equal(oversized, 413)
  equal((await run('replay', '--source', 'jira', '--after', '0', '--json')).stdout, '')
  const linkDelivery = (name, id, sourceId, destinationId) => ({
    timestamp: occurred, webhookEvent: name,
    user: { accountId: '123:synthetic-link-actor' },
    issueLink: {
      id, sourceIssueId: sourceId, destinationIssueId: destinationId,
      issueLinkType: { id: 10000, name: 'Blocks', outwardName: 'blocks', inwardName: 'is blocked by' },
    },
  })
  const tswLink = linkDelivery('issuelink_created', 77001, 98765, 98766)
  equal((await post('unsigned-link', tswLink, { signed: false })).status, 401)
  equal((await post(null, tswLink)).status, 400)
  equal((await post('link-malformed', { timestamp: occurred, webhookEvent: 'issuelink_created' })).status, 400)
  const jiraJournalState = () => {
    const db = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const jiraSource = "source_id IN (SELECT source_id FROM sources WHERE json_extract(description, '$.provider') = 'jira')"
      return {
        sources: db.prepare(`SELECT * FROM sources WHERE ${jiraSource} ORDER BY source_id`).all(),
        receipts: db.prepare(`SELECT * FROM jira_deliveries WHERE ${jiraSource} ORDER BY source_id, delivery_id`).all(),
        events: db.prepare(`SELECT * FROM events WHERE ${jiraSource} ORDER BY sequence`).all(),
      }
    } finally {
      db.close()
    }
  }
  const deletedLink = linkDelivery('issuelink_deleted', 77001, 98765, 98766)
  const beforeMissingToken = jiraJournalState()
  equal((await post('link-before-token', tswLink)).status, 503)
  equal((await post('link-delete', deletedLink)).status, 503)
  deepEqual(jiraJournalState(), beforeMissingToken)
  equal(readFileSync(unexpectedFetchLog, 'utf8'), '')

  const watcher = start(t, ['watch', '--source', 'jira', '--type', 'ticket', '--db', dbPath, '--json'])
  await until(() => watcher.logs.stderr.includes('Watching from sequence 0'))
  const change = (fieldId, fromString, toString) => ({ fieldId, fromString, toString })
  const pat = 'github_pat_1234567890abcdef1234567890abcdef'
  const update = webhookEvent('jira:issue_updated', { changelog: { id: '65001', items: [
    change('description', 'Before', `Résumé after ${pat}`),
    change(jira.fields.owner, null, 'Avery'),
    change('status', 'To Do', 'Decision'),
    change(jira.fields.decisions, 'D1 [Open]\nD2 [Open]', 'D1 [Answered]\nD2 [Open]'),
    { fieldtype: 'custom', field: 'Decision Questions', toString: 'private payload metadata' },
    change(jira.fields.blockerType, 'Actor', 'Event'),
    change(jira.fields.blockerTarget, 'actor:reviewer', 'event:approval'),
    change(jira.fields.blockerCondition, 'Reviewer replies', 'Approval is recorded'),
    { fieldId: 'private_wrong_field', fieldtype: 'custom', field: 'Owner', fromString: 'secret text', toString: 'private payload metadata' },
    change('priority', 'Medium', 'High'),
  ] } })
  const fault = new DatabaseSync(dbPath)
  try {
    fault.exec(`
      CREATE TRIGGER reject_fixture_status BEFORE INSERT ON events
      WHEN json_extract(NEW.envelope, '$.change.field') = 'status'
      BEGIN SELECT RAISE(ABORT, 'fixture append failure'); END
    `)
    equal((await post('delivery-update', update)).status, 503)
    equal((await run('replay', '--source', 'jira', '--after', '0', '--json')).stdout, '')
    fault.exec('DROP TRIGGER reject_fixture_status')
  } finally {
    fault.close()
  }
  equal((await post('delivery-update', update, { url: triggeredByUser })).status, 204)

  const lines = output => output.trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  const expected = ['description', 'owner', 'status', 'decisions', 'blockerType', 'blockerTarget', 'blockerCondition']
  await until(() => watcher.logs.stdout.trim().split('\n').length >= expected.length, () => watcher.logs.stderr)
  const updates = lines((await run('replay', '--source', 'jira', '--after', '0', '--json')).stdout)
  deepEqual(updates.map(event => event.change.field), expected)
  equal(updates[0].change.after, 'Résumé after [credential omitted]')
  deepEqual(updates[3].change, { field: 'decisions', before: 'D1 [Open]\nD2 [Open]', after: 'D1 [Answered]\nD2 [Open]' })
  equal(updates[2].subject.id, `jira:ticket:${jira.cloudId}:${issue.id}`)
  equal(updates[2].occurred_at, new Date(occurred).toISOString())
  equal(updates[2].source.delivery_id, 'delivery-update')
  equal(updates[2].source.mode, undefined)
  equal(updates[2].evidence.source_reference.changelog_id, '65001')
  equal(updates[2].observation.method, 'webhook')
  ok(Date.parse(updates[2].observed_at) >= occurred)
  ok(!JSON.stringify(updates).includes('private@example.test'))
  ok(!JSON.stringify(updates).includes('private payload metadata'))

  equal((await post('delivery-update', update, { headers: { 'X-Atlassian-Webhook-Retry': '1' } })).status, 204)
  equal((await post('new-header-same-changelog', update)).status, 204)
  deepEqual(lines((await run('replay', '--source', 'jira', '--after', '0', '--json')).stdout), updates)

  equal((await post('missing-changelog', webhookEvent('jira:issue_updated'))).status, 204)
  match((await run('sources')).stdout, /partial · signed-project-webhooks · Jira update omitted changelog items/)
  deepEqual(lines((await run('replay', '--source', 'jira', '--after', '0', '--json')).stdout), updates)

  equal((await post('new-ticket', webhookEvent('jira:issue_created', { issue: { ...issue, id: '98766', key: 'WORK-2', fields: { ...issue.fields, summary: "Token: TTL tuning " + pat } } }))).status, 204)
  const links = (id, fromString, toString) => webhookEvent('jira:issue_updated', {
    changelog: { id, items: [
      { field: 'Link', fieldtype: 'jira', fromString, toString },
      { fieldId: 'issuelinks', fromString, toString },
    ] },
  })
  equal((await post('linked', links('65002', null, 'This issue is blocked by OTHER-99'))).status, 204)
  equal((await post('unlinked', links('65003', 'This issue is blocked by OTHER-99', null))).status, 204)
  const unsafe = 'ATATTabcdefghijklmnop0123456789'
  const evidence = webhookEvent('comment_created', {
    user: undefined,
    comment: { id: '84001', author: { accountId: '123:comment-author' }, body: { type: 'doc', content: [
      { type: 'paragraph', content: [{ type: 'text', text: `Signed review evidence: ${secret} and ${unsafe} and ${pat}\u001b[31m` }] },
      { type: 'paragraph', content: [{ type: 'text', text: '{"password":\'first\nTOKEN=123\n"TOKEN"="inner"\nprivate-tail\' }' }] },
      { type: 'paragraph', content: [{ type: 'text', text: String.raw`Second line password: "short two-word-passphrase" and token='tiny escaped \' value' and {"password":"two word passphrase"} and {"token":"clipped passphrase` }] },
      { type: 'paragraph', content: [{ type: 'text', text: '{"AUTHORIZATION":"second fixture value"}' }] },
      { type: 'paragraph', content: [{ type: 'text', text: 'PASSWORD="first\nprivate-tail TOKEN=" trailing prose\n"ordinary quotation"' }] },
      { type: 'paragraph', content: [{ type: 'text', text: 'PASSWORD="clipped\nTOKEN="first\nprivate-tail")' }] },
      { type: 'paragraph', content: [{ type: 'text', text: 'TO\u202eKEN=opaqueFixtureValue' }] },
      { type: 'paragraph', content: [{ type: 'text', text: 'PASSWORD="clipped {"TOKEN":"opaque phrase"}' }] },
      { type: 'paragraph', content: [{ type: 'text', text: 'TOKEN=4821 PASSWORD=a!b count=4821 "TOKEN": opaqueValue (PASSWORD=prefix]suffix) ["TOKEN": prefix)suffix]\nPASSWORD=]]}> TOKEN=opaque]] (PASSWORD=]]>) end\n{"password":123456789,"count":123456789,"token":-1.2e+3}\nPASSWORD=firstValue,TOKEN: secondValue, "API KEY" = thirdValue,"SECRET": fourthValue end\nAuthorization: Basic dTpw and Authorization=Basic YTpiYw== done\nAuthorization:\n  Basic dTpw\nBasic YTpiYw==\nAuthorization: Basic\n  dTpw\nBasic dTpw.\nBasic YTpiYw==, next\nBasic information\nBasic configuration is required\nAuthorization: Bearer a7X9\nAuthorization:\n  Bearer\n  b8Y0\nBearer witness\nPassword: admin rotated yesterday' }] },
      { type: 'paragraph', content: [{ type: 'text', text: 'D2 [Open]: What follows?' }] },
    ] } },
  })
  equal((await post('comment', evidence)).status, 204)
  const comment = lines((await run('replay', '--source', 'jira', '--last', '1', '--json')).stdout)[0]
  equal(comment.event_type, 'ticket.comment.created')
  equal(comment.evidence.source_reference.comment_id, '84001')
  equal(comment.evidence.source_reference.comment_author_id, '123:comment-author')
  equal(comment.evidence.source_reference.account_id, undefined)
  equal(comment.change.after, 'Signed review evidence: [credential omitted] and [credential omitted] and [credential omitted][31m\n{"password":"[credential omitted]" }\nSecond line password: [credential omitted] and token=[credential omitted] and {"password":"[credential omitted]"} and {"token":"[credential omitted]"\n{"AUTHORIZATION":"[credential omitted]"}\nPASSWORD=[credential omitted] trailing prose\n"ordinary quotation"\nPASSWORD=[credential omitted]\nTOKEN=[credential omitted])\nTOKEN=[credential omitted]\nPASSWORD=[credential omitted]{"TOKEN":"[credential omitted]"}\nTOKEN=[credential omitted] PASSWORD=[credential omitted] count=4821 "TOKEN": "[credential omitted]" (PASSWORD=[credential omitted]) ["TOKEN": "[credential omitted]"]\nPASSWORD=[credential omitted] TOKEN=[credential omitted] (PASSWORD=[credential omitted]) end\n{"password":"[credential omitted]","count":123456789,"token":"[credential omitted]"}\nPASSWORD=[credential omitted],TOKEN: [credential omitted], "API KEY" = "[credential omitted]","SECRET": "[credential omitted]" end\nAuthorization: [credential omitted] and Authorization=[credential omitted] done\nAuthorization:\n  [credential omitted]\n[credential omitted]\nAuthorization: [credential omitted]\n[credential omitted].\n[credential omitted], next\nBasic information\nBasic configuration is required\nAuthorization: [credential omitted]\nAuthorization:\n  [credential omitted]\nBearer witness\nPassword: [credential omitted] rotated yesterday\nD2 [Open]: What follows?')
  ok(!JSON.stringify(comment).includes(secret))
  ok(!JSON.stringify(comment).includes(unsafe))
  equal((await run('replay', '--source', 'firstmate', '--after', '0', '--json')).stdout, '')
  const allAtStop = lines((await run('replay', '--source', 'jira', '--after', '0', '--json')).stdout)
  equal(allAtStop.length, 9)
  equal(allAtStop.filter(event => event.event_type === 'ticket.created').length, 1)
  equal(allAtStop.find(event => event.event_type === 'ticket.created').change.after.summary, 'Token: [credential omitted] tuning [credential omitted]')
  ok(allAtStop.every(event => event.event_type !== 'ticket.links.changed'))
  ok(!JSON.stringify(allAtStop).includes('OTHER-99'))
  const [stopCode] = await publisher.stop()
  equal(stopCode, 0)
  publisher = await serve()
  equal((await post('comment', evidence, { headers: { 'X-Atlassian-Webhook-Retry': '2' } })).status, 204)
  equal((await post('delivery-update', update)).status, 204)
  deepEqual(lines((await run('replay', '--source', 'jira', '--after', '0', '--json')).stdout), allAtStop)
  deepEqual(JSON.parse((await run('inspect', comment.event_id)).stdout), comment)
  const terminal = (await run('replay', '--source', 'jira', '--last', '1')).stdout
  match(terminal, /\[replay\] jira\/ticket WORK-1 · comment 84001 created/)
  match(terminal, /↵ Second line/)
  ok(!terminal.includes(secret))
  const mergeNote = `Will: merge https://github.com/fixture/project/pull/123 head ${'a'.repeat(40)}`
  const mergePublication = webhookEvent('comment_created', {
    comment: { id: '84002', author: { accountId: 'fixture-service' }, body: mergeNote },
  })
  equal((await post('merge-publication', mergePublication)).status, 204)
  equal((await post('merge-publication', mergePublication)).status, 204)
  const mergeEvents = lines((await run('replay', '--source', 'jira', '--after', '0', '--json')).stdout)
    .filter(event => event.evidence.source_reference.comment_id === '84002')
  equal(mergeEvents.length, 1)
  equal(mergeEvents[0].event_type, 'ticket.comment.created')
  equal(mergeEvents[0].change.after, mergeNote)
  const mixed = { ...evidence.comment, id: '85001', body: { type: 'doc', content: [
    { type: 'paragraph', content: [
      { type: 'text', text: 'Review with ' }, { type: 'mention', attrs: { id: 'account' } },
      { type: 'text', text: ' before shipping' },
    ] },
  ] } }
  equal((await post('mixed-created', webhookEvent('comment_created', { comment: mixed }))).status, 204)
  const partial = lines((await run('replay', '--source', 'jira', '--last', '1', '--json')).stdout)[0]
  equal(partial.change.after, 'Review with  before shipping')
  match((await run('sources')).stdout, /partial · signed-project-webhooks · Jira comment body could only be partially projected/)
  const restricted = { ...mixed, id: '86001', visibility: { type: 'role', value: 'Administrators' } }
  equal((await post('restricted-created', webhookEvent('comment_created', { comment: restricted }))).status, 204)
  const redacted = lines((await run('replay', '--source', 'jira', '--last', '1', '--json')).stdout)[0]
  equal(redacted.evidence.source_reference.comment_visibility_restricted, true)
  deepEqual(redacted.change, { field: 'comment' })
  const missingValues = {
    summary: 'summary', description: 'description', status: 'status', ...jira.fields,
  }
  equal((await post('missing-values', webhookEvent('jira:issue_updated', {
    changelog: { id: '65004', items: Object.values(missingValues).map(fieldId => ({ fieldId })) },
  }))).status, 204)
  match((await run('sources')).stdout, /partial · signed-project-webhooks · Jira omitted values for a tracked change/)
  const observed = lines((await run('replay', '--source', 'jira', '--last', String(Object.keys(missingValues).length), '--json')).stdout)
  deepEqual(observed.map(event => ({ type: event.event_type, change: event.change })),
    Object.keys(missingValues).map(field => ({ type: `ticket.${field}.changed`, change: { field } })))
  equal((await post('one-sided', webhookEvent('jira:issue_updated', {
    changelog: { id: '65005', items: [{ fieldId: jira.fields.owner, toString: null }] },
  }))).status, 204)
  match((await run('sources')).stdout, /partial · signed-project-webhooks · Jira omitted values for a tracked change/)
  const oneSided = lines((await run('replay', '--source', 'jira', '--last', '1', '--json')).stdout)[0]
  deepEqual(oneSided.change, { field: 'owner', after: null })
  equal((await post('full-after-partial', webhookEvent('jira:issue_updated', {
    changelog: { id: '65006', items: [change(jira.fields.owner, null, 'Avery')] },
  }))).status, 204)
  match((await run('sources')).stdout, /ok · signed-project-webhooks/)
  const partialEventIds = [partial.event_id, oneSided.event_id]
  await until(() => partialEventIds.every(id => watcher.logs.stdout.includes(id)), () => watcher.logs.stderr)
  const replayed = lines((await run('replay', '--source', 'jira', '--after', '0', '--json')).stdout)
  for (const [index, id] of partialEventIds.entries()) {
    const omissions = index === 1 ? ['before'] : ['comment body']
    const inspected = JSON.parse((await run('inspect', id)).stdout)
    deepEqual(inspected.observation.projection_omissions, omissions)
    deepEqual(replayed.find(event => event.event_id === id), inspected)
    deepEqual(lines(watcher.logs.stdout).find(event => event.event_id === id).observation.projection_omissions, omissions)
  }
  const partialReplay = (await run('replay', '--source', 'jira', '--after', '0')).stdout
  match(partialReplay, /partial projection \(before\)/)
  match(partialReplay, /partial projection \(comment body\)/)

  const readToken = randomBytes(24).toString('hex')
  const fetchLog = join(directory, 'jira-reads.log')
  const preloadPath = join(directory, 'jira-read-preload.mjs')
  const issues = new Map(Object.entries({
    98765: { project: jira.projectId, key: 'WORK-1' },
    98766: { project: jira.projectId, key: 'WORK-2' },
    88888001: { project: '99999', key: 'ZZFOREIGN-1' },
    88888002: { project: '99999', key: 'ZZFOREIGN-2' },
    88888003: { status: 404 },
    88888004: { status: 404 },
    88888005: { status: 403 },
    88888006: { status: 401 },
    88888007: { status: 429 },
    88888008: { status: 500 },
    88888009: { disconnect: true },
    88888010: { stall: true },
    88888011: { status: 408 },
    88888012: { status: 302 },
  }))
  let redirectTargetHits = 0
  const fixture = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (url.pathname === '/redirect-target') {
      redirectTargetHits += 1
      res.writeHead(204)
      res.end()
      return
    }
    const found = /^\/ex\/jira\/([^/]+)\/rest\/api\/3\/issue\/([^/]+)$/.exec(url.pathname)
    if (req.method !== 'GET' || !found || found[1] !== jira.cloudId || url.search !== '?fields=project,key') {
      res.writeHead(400)
      res.end()
      return
    }
    const issue = issues.get(found[2])
    if (issue?.disconnect) {
      req.socket.destroy()
      return
    }
    if (issue?.stall) return
    if (!issue || issue.status) {
      res.writeHead(issue?.status ?? 404, issue?.status === 302 ? { Location: '/redirect-target' } : {})
      res.end()
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      id: found[2], key: issue.key,
      fields: { project: { id: issue.project }, summary: 'must not be stored' },
    }))
  })
  fixture.listen(0, '127.0.0.1')
  await once(fixture, 'listening')
  t.after(() => new Promise(resolve => fixture.close(resolve)))
  const origin = `http://127.0.0.1:${fixture.address().port}`
  await writeFile(preloadPath, `import { appendFileSync } from 'node:fs'
const expected = process.env.EVENTS_JIRA_READ_TOKEN ?? ''
const origin = ${JSON.stringify(origin)}
const log = ${JSON.stringify(fetchLog)}
const realFetch = globalThis.fetch
const authorization = options => {
  const headers = options?.headers
  const auth = headers instanceof Headers ? (headers.get('authorization') ?? '') : (headers?.Authorization ?? headers?.authorization ?? '')
  return expected && auth === 'Bearer ' + expected ? 'match' : 'other'
}
globalThis.fetch = async (url, options = {}) => {
  const target = new URL(String(url))
  const method = options.method ?? 'GET'
  if (target.origin !== 'https://api.atlassian.com') {
    appendFileSync(log, 'OTHER-ORIGIN ' + method + '\\n')
    throw new Error('Unexpected origin in Jira lookup fixture')
  }
  appendFileSync(log, method + ' ' + (target.search === '?fields=project,key' ? 'fields=project,key' : 'query') + ' auth=' + authorization(options) + '\\n')
  if (method !== 'GET') return new Response(null, { status: 405 })
  return realFetch(origin + target.pathname + target.search, options)
}
`)
  await publisher.stop()
  equal(readFileSync(unexpectedFetchLog, 'utf8'), '')
  await rm(envCheck, { force: true })
  publisher = await serve({ EVENTS_JIRA_READ_TOKEN: readToken }, `--import ${JSON.stringify(preloadPath)}`)
  ok(!publisher.logs.stderr.includes('issue-link events need EVENTS_JIRA_READ_TOKEN'))
  await until(() => existsSync(envCheck) && readFileSync(envCheck, 'utf8').endsWith('\n'))
  equal(readFileSync(envCheck, 'utf8'), 'clear\n')

  const linkShape = event => ({
    key: event.evidence.source_reference.issue_key,
    id: event.evidence.source_reference.issue_id,
    link: event.evidence.source_reference.link_id,
    webhook: event.evidence.source_reference.webhook_event,
    type: event.event_type,
    subject: event.subject.id,
    change: event.change,
  })
  const afterSequence = async () => lines((await run('replay', '--source', 'jira', '--after', '0', '--json')).stdout).at(-1).sequence
  const since = async sequence => lines((await run('replay', '--source', 'jira', '--after', String(sequence), '--json')).stdout)
  const cursor = await afterSequence()
  equal((await post('link-before-token', tswLink)).status, 204)
  const created = await since(cursor)
  deepEqual(created.map(linkShape), [
    { key: 'WORK-1', id: '98765', link: '77001', webhook: 'issuelink_created', type: 'ticket.links.changed', subject: `jira:ticket:${jira.cloudId}:98765`, change: { field: 'links', before: null, after: 'blocks WORK-2' } },
    { key: 'WORK-2', id: '98766', link: '77001', webhook: 'issuelink_created', type: 'ticket.links.changed', subject: `jira:ticket:${jira.cloudId}:98766`, change: { field: 'links', before: null, after: 'is blocked by WORK-1' } },
  ])
  equal(created[0].occurred_at, new Date(occurred).toISOString())
  const deleteCursor = await afterSequence()
  equal((await post('link-delete', deletedLink)).status, 204)
  const deleted = await since(deleteCursor)
  for (const event of [...created, ...deleted]) {
    equal(Object.hasOwn(event.evidence.source_reference, 'account_id'), false)
  }
  deepEqual(deleted.map(linkShape), [
    { key: 'WORK-1', id: '98765', link: '77001', webhook: 'issuelink_deleted', type: 'ticket.links.changed', subject: `jira:ticket:${jira.cloudId}:98765`, change: { field: 'links', before: 'blocks WORK-2', after: null } },
    { key: 'WORK-2', id: '98766', link: '77001', webhook: 'issuelink_deleted', type: 'ticket.links.changed', subject: `jira:ticket:${jira.cloudId}:98766`, change: { field: 'links', before: 'is blocked by WORK-1', after: null } },
  ])
  const beforeRetryReads = readFileSync(fetchLog, 'utf8')
  const work2 = issues.get('98766')
  issues.set('98766', { status: 503 })
  for (const [id, delivery] of [['link-before-token', tswLink], ['link-delete', deletedLink]]) {
    equal((await post(id, delivery)).status, 204)
    equal((await post(`${id}-same-native`, delivery)).status, 204)
  }
  equal(readFileSync(fetchLog, 'utf8'), beforeRetryReads)
  deepEqual(await since(deleteCursor), deleted)
  issues.set('98766', work2)
  for (const action of ['created', 'deleted']) {
    const labelCursor = await afterSequence()
    const delivery = linkDelivery(`issuelink_${action}`, 77040, 98765, 98766)
    delivery.issueLink.issueLinkType = { inwardName: '  ' }
    equal((await post(`link-without-label-${action}`, delivery)).status, 204)
    deepEqual((await since(labelCursor)).map(event => event.change), ['WORK-2', 'WORK-1'].map(target => ({
      field: 'links', before: action === 'deleted' ? target : null, after: action === 'created' ? target : null,
    })))
  }
  for (const action of ['created', 'deleted']) {
    const labelCursor = await afterSequence()
    const delivery = linkDelivery(`issuelink_${action}`, 77041, 98765, 98766)
    delivery.issueLink.issueLinkType = { outwardName: 'requires authorization:', inwardName: 'password: synthetic-value' }
    equal((await post(`link-with-credential-label-${action}`, delivery)).status, 204)
    deepEqual((await since(labelCursor)).map(event => event.change), [
      'requires authorization: WORK-2', 'password: [credential omitted] WORK-1',
    ].map(text => ({
      field: 'links', before: action === 'deleted' ? text : null, after: action === 'created' ? text : null,
    })))
  }
  const beforeForeign = jiraJournalState()
  const beforeHierarchyReads = readFileSync(fetchLog, 'utf8')
  for (const [index, style] of ['jira_subtask', 'jira_gh_epic_story'].entries()) {
    for (const action of ['created', 'deleted']) {
      const hierarchy = linkDelivery(`issuelink_${action}`, 77050 + index, 98765, 98766)
      hierarchy.issueLink.issueLinkType.style = style
      equal((await post(`link-${style}-${action}`, hierarchy)).status, 204)
    }
  }
  equal(readFileSync(fetchLog, 'utf8'), beforeHierarchyReads)
  deepEqual(jiraJournalState(), beforeForeign)
  for (const action of ['created', 'deleted']) {
    const foreign = linkDelivery(`issuelink_${action}`, 77021, 88888001, 88888002)
    equal((await post(`link-foreign-${action}`, foreign)).status, 204)
    equal((await post(`link-foreign-${action}`, foreign)).status, 204)
    equal((await post(`link-foreign-again-${action}`, foreign)).status, 204)
    deepEqual(jiraJournalState(), beforeForeign)
  }
  for (const [direction, linkId, sourceId, destinationId] of [
    ['outward', 77022, 98765, 88888001],
    ['inward', 77042, 88888001, 98765],
  ]) {
    for (const action of ['created', 'deleted']) {
      const mixedCursor = await afterSequence()
      const eventName = `issuelink_${action}`
      const deliveryId = `link-mixed-${direction}-${action}`
      const mixedLink = linkDelivery(eventName, linkId, sourceId, destinationId)
      mixedLink.issueLink.issueLinkType[`${direction}Name`] = 'requires authorization:'
      equal((await post(deliveryId, mixedLink)).status, 204)
      const text = 'requires authorization: [redacted]'
      deepEqual((await since(mixedCursor)).map(linkShape), [{
        key: 'WORK-1', id: '98765', link: String(linkId), webhook: eventName,
        type: 'ticket.links.changed', subject: `jira:ticket:${jira.cloudId}:98765`,
        change: { field: 'links', before: action === 'deleted' ? text : null, after: action === 'created' ? text : null },
      }])
      ok(jiraJournalState().receipts.some(receipt =>
        receipt.delivery_id === deliveryId && receipt.native_id === `issuelink:${action}:${linkId}`))
    }
  }
  const missingCursor = await afterSequence()
  equal((await post('link-missing', linkDelivery('issuelink_deleted', 77023, 98765, 88888003))).status, 204)
  deepEqual((await since(missingCursor)).map(linkShape), [
    { key: 'WORK-1', id: '98765', link: '77023', webhook: 'issuelink_deleted', type: 'ticket.links.changed', subject: `jira:ticket:${jira.cloudId}:98765`, change: { field: 'links', before: 'blocks [redacted]', after: null } },
  ])
  const beforeSkipped = jiraJournalState()
  equal((await post('link-both-missing', linkDelivery('issuelink_deleted', 77024, 88888003, 88888004))).status, 204)
  deepEqual(jiraJournalState(), beforeSkipped)
  for (const [action, endpoints] of [['created', [88888012, 98766]], ['deleted', [98766, 88888012]]]) {
    const delivery = linkDelivery(`issuelink_${action}`, 77043, ...endpoints)
    equal((await post(`link-redirect-${action}`, delivery)).status, 503)
    deepEqual(jiraJournalState(), beforeSkipped)
    equal(redirectTargetHits, 0)
  }
  for (const [index, status] of [403, 401, 429, 500, 'network', 'timeout', 408].entries()) {
    const failedSide = 88888005 + index
    const endpoints = index % 2 === 0 ? [failedSide, 98766] : [98766, failedSide]
    const action = index % 2 === 0 ? 'created' : 'deleted'
    const delivery = linkDelivery(`issuelink_${action}`, 77026 + index, ...endpoints)
    equal((await post(`link-retry-${status}`, delivery)).status, 503, String(status))
    deepEqual(jiraJournalState(), beforeSkipped, String(status))
  }
  issues.set('88888005', { project: jira.projectId, key: 'WORK-4' })
  const retryCursor = await afterSequence()
  equal((await post('link-retry-403', linkDelivery('issuelink_created', 77026, 88888005, 98766))).status, 204)
  deepEqual((await since(retryCursor)).map(event => event.change), [
    { field: 'links', before: null, after: 'blocks WORK-2' },
    { field: 'links', before: null, after: 'is blocked by WORK-4' },
  ])
  equal((await post('unsigned-link-later', tswLink, { signed: false })).status, 401)
  const linkText = (await run('replay', '--source', 'jira', '--after', String(cursor))).stdout
  match(linkText, /links — → blocks WORK-2/)
  match(linkText, /links blocks WORK-2 → —/)
  match(linkText, /links — → requires authorization: \[redacted\]/)
  const hidden = ['ZZFOREIGN-1', 'ZZFOREIGN-2', '88888001', '88888002', '88888003', '88888004', '88888006', '88888007', '88888008', '88888009', '88888010', 'must not be stored', readToken]
  const persisted = JSON.stringify(jiraJournalState())
  const fetchText = readFileSync(fetchLog, 'utf8')
  for (const needle of hidden) {
    ok(!persisted.includes(needle), needle)
    ok(!publisher.logs.stderr.includes(needle), needle)
    ok(!publisher.logs.stdout.includes(needle), needle)
    ok(!fetchText.includes(needle), needle)
    ok(!linkText.includes(needle), needle)
  }
  const fetches = fetchText.trim().split('\n')
  ok(fetches.length >= 2)
  ok(fetches.every(line => line === 'GET fields=project,key auth=match'))
  await watcher.stop()
  await publisher.stop()
})

test('signed Jira notices keep one Owner route and one inbox request across replay', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'jira-owner-example-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const configPath = join(dir, 'publisher.json')
  const dbPath = join(dir, 'journal.sqlite')
  const relayPath = join(dir, 'relay.json')
  const preload = await isolatedListener(dir)
  const lookupLog = join(dir, 'lookups')
  await writeFile(preload, `
const expected = process.env.EVENTS_JIRA_READ_TOKEN
const { appendFileSync } = await import('node:fs')
let lookup = 0
globalThis.fetch = async (url, options) => {
  const target = new URL(url)
  if (!expected || options.headers.Authorization !== 'Bearer ' + expected ||
      target.origin !== 'https://api.atlassian.com' || !target.pathname.endsWith('/issue/98765') ||
      target.search !== '?fields=project,key,customfield_12001') throw new Error('unexpected Owner lookup')
  appendFileSync(${JSON.stringify(lookupLog)}, 'owner\\n')
  const value = ++lookup === 3 ? 'Group B' : 'Group A'
  return Response.json({ id: '98765', key: 'WORK-1', fields: { project: { id: '12345' }, customfield_12001: { value } } })
}
`, { flag: 'a' })
  const routingPath = join(dir, 'owner-routing.json')
  await writeFile(routingPath, JSON.stringify({
    owners: { 'Group A': 'alpha', 'Group B': 'beta', 'Group C': 'gamma', 'Duty Desk': 'main', 'Individual': null },
    enabledHomes: ['alpha', 'beta'],
  }))
  await writeFile(configPath, JSON.stringify({ jira }))
  const relay = { kind: 'jira-owner', name: 'direct', stream: 'EXAMPLE_INBOX', server: 'nats://127.0.0.1:4222' }
  const betaPath = join(dir, 'relay-beta.json')
  await writeFile(relayPath, JSON.stringify({ ...relay, mate: 'alpha' }))
  await writeFile(betaPath, JSON.stringify({ ...relay, mate: 'beta' }))
  await rejects(exec(process.execPath, [cli, 'serve', '--config', configPath, '--db', dbPath], {
    env: { ...process.env, EVENTS_JIRA_WEBHOOK_SECRET: secret, EVENTS_JIRA_READ_TOKEN: '',
      TINSTAR_JIRA_OWNER_ROUTING_FILE: routingPath },
    timeout: 5000,
  }), /set EVENTS_JIRA_READ_TOKEN before enabling direct Jira Owner routing/)
  const publisher = start(t, ['serve', '--config', configPath, '--db', dbPath], {
    ...process.env, EVENTS_JIRA_WEBHOOK_SECRET: secret, EVENTS_JIRA_READ_TOKEN: 'synthetic-owner-lookup-credential',
    TINSTAR_JIRA_OWNER_ROUTING_FILE: routingPath,
    NODE_OPTIONS: `--import ${JSON.stringify(preload)}`,
  })
  const listening = /Jira webhook listening on (http:\/\/127\.0\.0\.1:\d+\/webhooks\/jira)\n/
  await until(() => listening.test(publisher.logs.stderr), () => publisher.logs.stderr)
  const url = publisher.logs.stderr.match(listening)[1]
  const withOwner = value => value === undefined ? issue : ({ ...issue, fields: { ...issue.fields, [jira.fields.owner]: value === null ? null : { value } } })
  const update = (id, owner, fieldId, fromString, toString) => webhookEvent('jira:issue_updated', {
    issue: withOwner(owner), changelog: { id, items: [{ fieldId, fromString, toString }] },
  })
  const move = update(7001, undefined, 'status', 'To Do', 'Queued')
  const comment = webhookEvent('comment_created', {
    issue, comment: { id: 7002, body: 'example comment text' },
  })
  for (const [id, payload] of [
    ['move', move], ['comment', comment],
    ['reassign', update(7003, 'Group A', jira.fields.owner, 'Group A', 'Group B')],
    ['answer', update(7004, undefined, 'status', 'Decision', 'Queued')],
    ['cancel', update(7005, 'Group B', 'status', 'Decision', 'Canceled')],
    ['unmapped', update(7006, 'Unknown group', 'status', 'To Do', 'Queued')],
    ['unowned', update(7007, null, 'status', 'To Do', 'Queued')],
    ['opt-out', update(7008, 'Individual', 'status', 'To Do', 'Queued')],
    ['restricted', webhookEvent('comment_created', {
      issue, comment: { id: 7010, body: 'restricted', visibility: { type: 'role', value: 'Example role' } },
    })],
    ['comment-retry', comment],
    ['legacy', update(7009, 'Group C', 'status', 'To Do', 'Queued')],
  ]) equal((await post(id, payload, { url })).status, 204)
  await publisher.stop()
  equal(readFileSync(lookupLog, 'utf8'), 'owner\n'.repeat(4))

  const config = await readRelayConfig(relayPath)
  const beta = await readRelayConfig(betaPath)
  const signal = new AbortController().signal
  const accepted = []
  let journal = new Journal(dbPath)
  try {
    const publish = async (topic, data, { msgID }) => { accepted.push({ topic, frame: JSON.parse(data), msgID }) }
    const cursor = journal.registerRelay(config)
    await rejects(publishPage(journal, config, { publish: async (...args) => {
      await publish(...args)
      throw new Error('lost publish acknowledgment')
    } }, cursor, signal), /journal #1/)
    await publishPage(journal, beta, { publish }, journal.registerRelay(beta), signal)
    journal.close()
    journal = new Journal(dbPath)
    await publishPage(journal, config, { publish }, journal.registerRelay(config), signal)
    equal(journal.sources()[0].counts.unrouted, 2)
    equal(journal.tail(), 10)
    match(publisher.logs.stderr, /Jira Owner routing: 1 event/)
    deepEqual(accepted.map(({ topic, frame }) => [topic, frame.event_type]), [
      ['inbox.mate.alpha', 'ticket.status.changed'],
      ['inbox.mate.beta', 'ticket.owner.changed'],
      ['inbox.mate.beta', 'ticket.decision.answered'],
      ['inbox.mate.beta', 'ticket.status.changed'],
      ['inbox.mate.alpha', 'ticket.status.changed'],
      ['inbox.mate.alpha', 'ticket.comment.created'],
    ])
    deepEqual(accepted[0], accepted[4])
    ok(accepted.every(({ frame, msgID }) => frame.event_id === msgID))
    ok(!accepted[5].frame.body.includes('example comment text'))
    deepEqual(JSON.parse(accepted[1].frame.body.split('\n')[1]).change,
      { field: 'owner', before: 'Group A', after: 'Group B' })
    const facts = []
    const factConfig = { name: 'facts', stream: 'EXAMPLE_FACTS', eventTypes: new Set(['ticket.status.changed', 'ticket.comment.created']) }
    const factCursor = await publishPage(journal, factConfig,
      { publish: async (topic, data, { msgID }) => facts.push({ topic, frame: JSON.parse(data), msgID }) },
      journal.registerRelay(factConfig), signal)
    equal(factCursor, 10)
    deepEqual(facts.map(({ frame }) => frame.evidence.source_reference.changelog_id ?? frame.evidence.source_reference.comment_id),
      ['7001', '7002', '7004', '7005', '7006', '7007', '7008', '7009'])
    ok(facts.every(({ frame, msgID }) => !Object.hasOwn(frame, 'jiraOwnerRoute') && frame.event_id === msgID &&
      factConfig.eventTypes.has(frame.event_type)))
    equal(facts[0].msgID, accepted[0].msgID)

    const home = join(dir, 'alpha')
    await mkdir(join(home, 'bin'), { recursive: true })
    await writeFile(join(home, 'bin', 'fm-inbox.sh'), `#!/bin/sh
set -eu
printf '%s\\n' "$3" >> "$FM_HOME/requests"
cat >/dev/null
printf '{"schema":"fm-inbox-note.v1","request_id":"%s","id":"example-note","saved":true,"announced":true}\\n' "$3"
`, { mode: 0o700 })
    const bridge = { flavor: 'mate', name: 'alpha', stream: config.stream, topics: ['inbox.mate.alpha'], destination: { home } }
    journal.registerSubscriber(bridge)
    const message = ({ topic, frame }, seq) => ({ subject: topic, json: () => frame, seq, ackAck: async () => true })
    await deliverMessage(journal, bridge, message(accepted[0], 1))
    journal.close()
    journal = new Journal(dbPath)
    await deliverMessage(journal, bridge, message(accepted[4], 2))
    equal(readFileSync(join(home, 'requests'), 'utf8'), deliveryRequestId(accepted[0].frame) + '\n')
  } finally {
    journal.close()
  }
})

test('the Owner relay requires a broker precondition rejection on its exact subject', async () => {
  const config = { mate: 'alpha', stream: 'EXAMPLE' }
  await checkOwnerSubject(config, { publish: async (subject, bytes, { expect }) => {
    equal(subject, 'inbox.mate.alpha')
    equal(bytes.length, 0)
    equal(expect.streamName, config.stream)
    ok(expect.lastSubjectSequence > 0)
    throw new JetStreamApiError({ err_code: JetStreamApiCodes.StreamWrongLastSequence, code: 400 })
  } })
  await rejects(checkOwnerSubject(config, { publish: async () => { throw new Error('permission denied') } }), /failed the JetStream publish check/)
})

test('owner routing supports defaultHome, actor normalization, and config validation', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'owner-routing-config-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'routes.json')

  equal(normalizeActorTarget('Team A'), 'teama')
  equal(normalizeActorTarget('mate:team-a'), 'teama')
  equal(normalizeActorTarget('firstmate:team-a'), 'teama')
  equal(normalizeActorTarget('Firstmate-team_a'), 'teama')
  equal(normalizeActorTarget('main-firstmate'), 'mainfirstmate')
  equal(normalizeActorTarget('Firstmate'), 'firstmate')
  equal(normalizeActorTarget('First Mate'), 'firstmate')
  equal(normalizeActorTarget('firstmate:'), '')
  equal(normalizeActorTarget('mate:'), '')
  equal(normalizeActorTarget(null), '')

  await writeFile(path, JSON.stringify({
    owners: { 'Duty Desk': 'main', 'Group A': 'alpha', 'Individual': null },
    defaultHome: 'main',
    actors: { 'mate:team-a': 'alpha', 'Team A': 'alpha', 'external_agent': 'main' },
    enabledHomes: ['alpha', 'main'],
  }))
  const loaded = loadOwnerRouting(path)
  equal(loaded.defaultHome, 'main')
  equal(loaded.selfStatusOwners, undefined)
  for (const selfStatusOwners of [['Unknown'], ['Group A', 'Group A'], null, 'Group A']) {
    await writeFile(path, JSON.stringify({ owners: loaded.owners, enabledHomes: ['alpha'], selfStatusOwners }))
    throws(() => loadOwnerRouting(path), /selfStatusOwners/)
  }
  deepEqual({ ...loaded.actors }, { teama: 'alpha', externalagent: 'main' })
  deepEqual(resolveOwnerRoute(loaded, 'Unknown Team'), { route: 'main', unrouted: true })
  deepEqual(resolveOwnerRoute(loaded, 'Individual'), { route: false, unrouted: false })
  deepEqual(resolveOwnerRoute(loaded, '   '), { route: null, unrouted: true })
  deepEqual(resolveOwnerRoute(loaded, 'Group A'), { route: 'alpha', unrouted: false })

  await writeFile(path, JSON.stringify({
    owners: { 'Duty Desk': 'main', 'Group A': 'alpha', 'Individual': null },
    enabledHomes: ['alpha'],
    defaultHome: 'missing',
  }))
  throws(() => loadOwnerRouting(path), /defaultHome must be an inbox token present in the Owner map/)

  await writeFile(path, JSON.stringify({
    owners: { 'Duty Desk': 'main', 'Individual': null },
    enabledHomes: ['main'],
    actors: { alpha: 'alpha' },
  }))
  throws(() => loadOwnerRouting(path), /inbox tokens present in the Owner map/)

  await writeFile(path, JSON.stringify({
    owners: { 'Duty Desk': 'main', 'Group A': 'alpha', 'Group B': 'beta', 'Individual': null },
    enabledHomes: ['main'],
    actors: { 'mate:alpha': 'alpha', 'firstmate-alpha': 'beta' },
  }))
  throws(() => loadOwnerRouting(path), /normalize to the same target must agree/)

  throws(() => jiraConfig({ ...jira, dependencyNotices: 'yes' }), /jira\.dependencyNotices must be true or false/)
  throws(() => jiraConfig({ ...jira, suppressSelfComments: 'no' }), /jira\.suppressSelfComments must be true or false/)
  equal(jiraConfig(jira).dependencyNotices, true)
  equal(jiraConfig(jira).suppressSelfComments, true)
  equal(jiraConfig({ ...jira, dependencyNotices: false, suppressSelfComments: false }).dependencyNotices, false)

  equal(auditCaller('Looks good.\n\nRecorded via Tin Star (Group A)'), 'Group A')
  equal(auditCaller('Submit for Review via Tin Star (Group A)\nEvidence: link'), 'Group A')
  equal(auditCaller(attachmentA + '\nReport details'), 'Group A')
  equal(auditCaller(attachmentB + '\n\n' + attachmentA), 'Group B')
  equal(auditCaller(attachmentA + '\n\n' + attachmentB), 'Group A')
  equal(auditCaller('\n' + attachmentB + '\n\nRecorded via Tin Star (Group A)'), 'Group B')
  equal(auditCaller('Report details\n' + attachmentA), null)
  equal(auditCaller('> ' + attachmentA), null)
  equal(auditCaller('Attached report.pdf (120 bytes) via Tin Star (Group A) something else'), null)
  equal(auditCaller('> Quoted\n> Recorded via Tin Star (Group A)'), null)
})

test('dependency targets match bare keys and exact Jira browse URLs', () => {
  const site = 'https://example.atlassian.net'
  equal(matchesDependencyTarget(`${site}/browse/KEY-1/?a=1#comment`, 'KEY-1', site), true)
  equal(matchesDependencyTarget(`${site}/browse/key-1`, 'KEY-1', site), true)
  equal(matchesDependencyTarget(`${site}/browse/KeY-1/?a=1#comment`, 'KEY-1', site), true)
  equal(matchesDependencyTarget(`${site}/browse/key-1//`, 'KEY-1', site), false)
  equal(matchesDependencyTarget(`${site}/BROWSE/key-1`, 'KEY-1', site), false)
  equal(matchesDependencyTarget('http://example.atlassian.net/browse/KEY-1', 'KEY-1'), false)
  equal(matchesDependencyTarget('https://other.atlassian.net/browse/KEY-1', 'KEY-1', site), false)
  equal(matchesDependencyTarget(`${site}/prefix/browse/KEY-1`, 'KEY-1', site), false)
  equal(matchesDependencyTarget(`${site}/browse/KEY-1/extra`, 'KEY-1', site), false)
  equal(matchesDependencyTarget('WORK-1', 'WORK-1'), true)
  equal(matchesDependencyTarget('WORK-1-deploy-proof', 'WORK-1'), true)
  equal(matchesDependencyTarget('WORK-10', 'WORK-1'), false)
  equal(matchesDependencyTarget('KEY-1', 'KEY-1'), true)
  equal(matchesDependencyTarget('KEY-10', 'KEY-1'), false)
  equal(matchesDependencyTarget('https://example.atlassian.net/browse/KEY-1', 'KEY-1'), true)
  equal(matchesDependencyTarget('https://example.atlassian.net/browse/KEY-1?focusedCommentId=42', 'KEY-1'), true)
  equal(matchesDependencyTarget('https://example.atlassian.net/browse/KEY-1#comment-42', 'KEY-1'), true)
  equal(matchesDependencyTarget('https://example.atlassian.net/browse/KEY-10', 'KEY-1'), false)
  equal(matchesDependencyTarget('https://example.atlassian.net/browse/KEY-10?x=1', 'KEY-1'), false)
  equal(matchesDependencyTarget('https://example.atlassian.net/browse/OTHERKEY-1', 'KEY-1'), false)
})

test('defaultHome routes unmapped non-blank Owners while preserving unrouted count, explicit null, and blank behavior', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'jira-default-home-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const configPath = join(dir, 'publisher.json')
  const dbPath = join(dir, 'journal.sqlite')
  const routingPath = join(dir, 'owner-routing.json')
  const preload = await isolatedListener(dir)
  await writeFile(routingPath, JSON.stringify({
    owners: { 'Duty Desk': 'main', 'Group A': 'alpha', 'Individual': null },
    defaultHome: 'main',
    enabledHomes: ['alpha', 'main'],
  }))
  await writeFile(configPath, JSON.stringify({ jira: { ...jira, dependencyNotices: false } }))
  const publisher = start(t, ['serve', '--config', configPath, '--db', dbPath], {
    ...process.env, EVENTS_JIRA_WEBHOOK_SECRET: secret, EVENTS_JIRA_READ_TOKEN: 'synthetic-token',
    TINSTAR_JIRA_OWNER_ROUTING_FILE: routingPath,
    NODE_OPTIONS: `--import ${JSON.stringify(preload)}`,
  })
  const listening = /Jira webhook listening on (http:\/\/127\.0\.0\.1:\d+\/webhooks\/jira)\n/
  await until(() => listening.test(publisher.logs.stderr), () => publisher.logs.stderr)
  const url = publisher.logs.stderr.match(listening)[1]
  const statusUpdate = (id, owner) => webhookEvent('jira:issue_updated', {
    issue: { ...issue, fields: { ...issue.fields, [jira.fields.owner]: owner === null ? null : { value: owner } } },
    changelog: { id, items: [{ fieldId: 'status', fromString: 'To Do', toString: 'Queued' }] },
  })
  for (const [delivery, owner] of [['unmapped', 'Unknown Team'], ['opt-out', 'Individual'], ['blank', '   ']]) {
    equal((await post(delivery, statusUpdate(`710-${delivery}`, owner), { url })).status, 204)
  }
  await publisher.stop()

  const journal = new Journal(dbPath)
  try {
    const events = journal.events()
    equal(events.length, 3)
    equal(events[0].jiraOwnerRoute, 'main')
    equal(events[1].jiraOwnerRoute, false)
    equal(events[2].jiraOwnerRoute, null)
    equal(journal.sources()[0].counts.unrouted, 2)
    const relayConfig = { name: 'direct.main', kind: 'jira-owner', mate: 'main', stream: 'EXAMPLE_INBOX' }
    const sent = []
    await publishPage(journal, relayConfig, {
      publish: async (topic, bytes) => sent.push({ topic, frame: JSON.parse(bytes) }),
    }, journal.registerRelay(relayConfig), new AbortController().signal)
    equal(sent.length, 1)
    equal(sent[0].topic, 'inbox.mate.main')
    equal(sent[0].frame.event_id, events[0].event_id)
  } finally {
    journal.close()
  }
})

test('only matching opted-in status callers skip Owner delivery, with bounded changelog lookup', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'jira-self-status-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const configPath = join(dir, 'publisher.json')
  const dbPath = join(dir, 'journal.sqlite')
  const routingPath = join(dir, 'owner-routing.json')
  const log = join(dir, 'reads')
  const preload = await isolatedListener(dir)
  const own = { type: 'tinstar.caller', extraData: { caller: 'Group A' } }
  await writeFile(preload, `
import { appendFileSync } from 'node:fs'
globalThis.fetch = async (url, options) => {
  const { changelogIds } = JSON.parse(options.body)
  appendFileSync(${JSON.stringify(log)}, JSON.stringify(changelogIds) + '\\n')
  if (!url.endsWith('/rest/api/3/issue/98765/changelog/list') || options.method !== 'POST' ||
      options.headers.Authorization !== 'Bearer synthetic-token' || !options.signal) throw new Error('Unexpected read')
  const [id] = changelogIds
  if (id === 6) return new Response(null, { status: 503 })
  if (id === 7) throw new DOMException('Slow read', 'TimeoutError')
  if (id === 8) return Response.json({ histories: [] })
  return Response.json({ histories: [{ id: String(id), historyMetadata: id === 2 ? ${JSON.stringify(own)} : undefined }] })
}
`, { flag: 'a' })
  await writeFile(routingPath, JSON.stringify({
    owners: { Desk: 'main', 'Group A': 'alpha', 'Group B': 'beta', Individual: null },
    enabledHomes: ['alpha', 'beta'], selfStatusOwners: ['Group A', 'Desk'],
  }))
  await writeFile(configPath, JSON.stringify({ jira: { ...jira, dependencyNotices: false } }))
  const publisher = start(t, ['serve', '--config', configPath, '--db', dbPath], {
    ...process.env, EVENTS_JIRA_WEBHOOK_SECRET: secret, EVENTS_JIRA_READ_TOKEN: 'synthetic-token',
    TINSTAR_JIRA_OWNER_ROUTING_FILE: routingPath, NODE_OPTIONS: `--import ${JSON.stringify(preload)}`,
  })
  const listening = /Jira webhook listening on (http:\/\/127\.0\.0\.1:\d+\/webhooks\/jira)\n/
  await until(() => listening.test(publisher.logs.stderr), () => publisher.logs.stderr)
  const url = publisher.logs.stderr.match(listening)[1]
  async function move(id, historyMetadata, owner = 'Group A', extra = []) {
    const payload = webhookEvent('jira:issue_updated', {
      issue: { ...issue, fields: { ...issue.fields, [jira.fields.owner]: { value: owner } } },
      changelog: { id, historyMetadata, items: [{ fieldId: 'status', fromString: 'Queued', toString: 'Done' }, ...extra] },
    })
    equal((await post('move-' + id, payload, { url })).status, 204)
  }
  await move('1', own)
  await move('2')
  await move('3', { ...own, extraData: { caller: 'group a' } })
  await move('4', { ...own, type: 'other' })
  for (const id of ['5', '6', '7', '8']) await move(id)
  await move('9', undefined, 'Group B')
  await move('10', undefined, 'Desk')
  await move('11', own, 'Group B', [{ fieldId: jira.fields.owner, fromString: 'Group B', toString: 'Group A' }])
  await publisher.stop()
  deepEqual(readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)), [[2], [5], [6], [7], [8]])
  const journal = new Journal(dbPath)
  try {
    const events = journal.events()
    deepEqual(events.filter(e => e.event_type === 'ticket.status.changed').map(e => e.jiraOwnerRoute),
      [undefined, undefined, 'alpha', 'alpha', 'alpha', 'alpha', 'alpha', 'alpha', 'beta', undefined, undefined])
    deepEqual(events.filter(e => e.event_type === 'ticket.owner.changed').map(e => e.jiraOwnerRoute), ['alpha'])
  } finally {
    journal.close()
  }
})

test('dependency notices alert waiting Owners on status change and warn-and-continue on search failure', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'jira-dependency-notices-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const configPath = join(dir, 'publisher.json')
  const dbPath = join(dir, 'journal.sqlite')
  const routingPath = join(dir, 'owner-routing.json')
  const preload = await isolatedListener(dir)
  let searchMode = 'match'
  await writeFile(preload, `
let mode = 'match'
const realFetch = globalThis.fetch
globalThis.fetch = async (url, options = {}) => {
  const target = new URL(String(url))
  if (target.origin === 'https://api.atlassian.com' && target.pathname.endsWith('/rest/api/3/search/jql')) {
    const body = JSON.parse(options.body)
    if (body.jql.includes('status = "Waiting For"') && options.headers['X-Force-Accept-Language'] === 'true') {
      const state = await realFetch('http://127.0.0.1:' + process.env.SEARCH_PORT + '/mode').then(r => r.text())
      if (state === 'fail') return new Response(null, { status: 500 })
      return Response.json({
        isLast: true,
        issues: [
          { id: '98766', key: 'WORK-2', fields: { project: { id: '12345' }, ${jira.fields.owner}: { value: 'Group A' }, ${jira.fields.blockerTarget}: 'WORK-1' } },
          { id: '98767', key: 'WORK-3', fields: { project: { id: '12345' }, ${jira.fields.owner}: { value: 'Group B' }, ${jira.fields.blockerTarget}: 'WORK-1-deploy-proof' } },
          { id: '98768', key: 'WORK-10', fields: { project: { id: '12345' }, ${jira.fields.owner}: { value: 'Group A' }, ${jira.fields.blockerTarget}: 'WORK-10-extra' } },
          { id: '98772', key: 'WORK-7', fields: { project: { id: '12345' }, ${jira.fields.owner}: { value: 'Group B' }, ${jira.fields.blockerTarget}: 'https://example.atlassian.net/browse/WORK-1?focusedCommentId=123' } },
          { id: '98774', key: 'WORK-9', fields: { project: { id: '12345' }, ${jira.fields.owner}: { value: 'Group A' }, ${jira.fields.blockerTarget}: 'https://other.atlassian.net/browse/WORK-1' } },
          { id: '98773', key: 'WORK-8', fields: { project: { id: '12345' }, ${jira.fields.owner}: { value: 'Group A' }, ${jira.fields.blockerTarget}: 'https://example.atlassian.net/browse/WORK-10' } },
          { id: '98769', key: 'WORK-4', fields: { project: { id: '12345' }, ${jira.fields.owner}: { value: 'Individual' }, ${jira.fields.blockerTarget}: 'WORK-1' } },
          { id: '98770', key: 'WORK-5', fields: { project: { id: '12345' }, ${jira.fields.owner}: null, ${jira.fields.blockerTarget}: 'WORK-1' } },
          { id: '98771', key: 'WORK-6', fields: { project: { id: '12345' }, ${jira.fields.owner}: { value: 'Unknown Team' }, ${jira.fields.blockerTarget}: 'WORK-1' } },
          { id: '98765', key: 'WORK-1', fields: { project: { id: '12345' }, ${jira.fields.owner}: { value: 'Group A' }, ${jira.fields.blockerTarget}: 'WORK-1' } },
        ],
      })
    }
  }
  return realFetch(url, options)
}
`, { flag: 'a' })
  const modeServer = createServer((_req, res) => { res.end(searchMode) })
  modeServer.listen(0, '127.0.0.1')
  await once(modeServer, 'listening')
  t.after(() => new Promise(resolve => modeServer.close(resolve)))
  await writeFile(routingPath, JSON.stringify({
    owners: { 'Duty Desk': 'main', 'Group A': 'alpha', 'Group B': 'beta', 'Individual': null },
    defaultHome: 'main',
    enabledHomes: ['alpha', 'beta'], selfStatusOwners: ['Group A'],
  }))
  await writeFile(configPath, JSON.stringify({ jira }))
  let publisher = start(t, ['serve', '--config', configPath, '--db', dbPath], {
    ...process.env, EVENTS_JIRA_WEBHOOK_SECRET: secret, EVENTS_JIRA_READ_TOKEN: 'synthetic-token',
    TINSTAR_JIRA_OWNER_ROUTING_FILE: routingPath, SEARCH_PORT: String(modeServer.address().port),
    NODE_OPTIONS: `--import ${JSON.stringify(preload)}`,
  })
  const listening = /Jira webhook listening on (http:\/\/127\.0\.0\.1:\d+\/webhooks\/jira)\n/
  await until(() => listening.test(publisher.logs.stderr), () => publisher.logs.stderr)
  let url = publisher.logs.stderr.match(listening)[1]
  const statusMove = (id, to) => webhookEvent('jira:issue_updated', {
    issue: { ...issue, fields: { ...issue.fields, [jira.fields.owner]: { value: 'Group A' } } },
    changelog: { id, historyMetadata: { type: 'tinstar.caller', extraData: { caller: id === '7204' ? 'Group A' : 'Group B' } },
      items: [{ fieldId: 'status', fromString: 'In Progress', toString: to }] },
  })
  equal((await post('dep-move', statusMove('7201', 'Done'), { url })).status, 204)
  equal((await post('dep-own', statusMove('7204', 'Done'), { url })).status, 204)
  searchMode = 'fail'
  equal((await post('dep-search-fail', statusMove('7202', 'Ready for Review'), { url })).status, 204)
  await publisher.stop()
  match(publisher.logs.stderr, /Jira dependency notice lookup failed; continuing/)

  await writeFile(configPath, JSON.stringify({ jira: { ...jira, dependencyNotices: false } }))
  searchMode = 'match'
  publisher = start(t, ['serve', '--config', configPath, '--db', dbPath], {
    ...process.env, EVENTS_JIRA_WEBHOOK_SECRET: secret, EVENTS_JIRA_READ_TOKEN: 'synthetic-token',
    TINSTAR_JIRA_OWNER_ROUTING_FILE: routingPath, SEARCH_PORT: String(modeServer.address().port),
    NODE_OPTIONS: `--import ${JSON.stringify(preload)}`,
  })
  await until(() => listening.test(publisher.logs.stderr), () => publisher.logs.stderr)
  url = publisher.logs.stderr.match(listening)[1]
  equal((await post('dep-disabled', statusMove('7203', 'Canceled'), { url })).status, 204)
  await publisher.stop()

  const journal = new Journal(dbPath)
  try {
    const events = journal.events()
    equal(events.length, 10)
    equal(journal.sources()[0].counts.unrouted, 4)
    deepEqual(events.map(e => [e.event_type, e.evidence.source_reference.issue_key, e.jiraOwnerRoute]), [
      ['ticket.status.changed', 'WORK-1', 'alpha'],
      ['ticket.dependency.changed', 'WORK-2', 'alpha'],
      ['ticket.dependency.changed', 'WORK-3', 'beta'],
      ['ticket.dependency.changed', 'WORK-7', 'beta'],
      ['ticket.status.changed', 'WORK-1', undefined],
      ['ticket.dependency.changed', 'WORK-2', 'alpha'],
      ['ticket.dependency.changed', 'WORK-3', 'beta'],
      ['ticket.dependency.changed', 'WORK-7', 'beta'],
      ['ticket.status.changed', 'WORK-1', 'alpha'],
      ['ticket.status.changed', 'WORK-1', 'alpha'],
    ])
    const alphaNotes = []
    const betaNotes = []
    const signal = new AbortController().signal
    const alphaCfg = { name: 'direct.alpha', kind: 'jira-owner', mate: 'alpha', stream: 'EXAMPLE_INBOX' }
    const betaCfg = { name: 'direct.beta', kind: 'jira-owner', mate: 'beta', stream: 'EXAMPLE_INBOX' }
    await publishPage(journal, alphaCfg, { publish: async (_t, b) => alphaNotes.push(JSON.parse(b)) }, journal.registerRelay(alphaCfg), signal)
    await publishPage(journal, betaCfg, { publish: async (_t, b) => betaNotes.push(JSON.parse(b)) }, journal.registerRelay(betaCfg), signal)
    equal(alphaNotes[1].body.split('\n')[0], 'WORK-1, which WORK-2 waits on, moved to Done. Recheck WORK-2.')
    equal(betaNotes[0].body.split('\n')[0], 'WORK-1, which WORK-3 waits on, moved to Done. Recheck WORK-3.')
    deepEqual(JSON.parse(betaNotes[0].body.split('\n')[1]).dependency_issue, 'WORK-1')
  } finally {
    journal.close()
  }
})

test('actor waiting notices notify mapped homes on Waiting For entry or target change and count unmapped actors', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'jira-actor-notices-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const configPath = join(dir, 'publisher.json')
  const dbPath = join(dir, 'journal.sqlite')
  const routingPath = join(dir, 'owner-routing.json')
  const preload = await isolatedListener(dir)
  await writeFile(preload, `
globalThis.fetch = async () => {
  console.error('Actor fixture read')
  return Response.json({
    id: '98765', key: 'WORK-1', fields: {
      project: { id: '12345' }, status: { name: 'Waiting For' },
      ${jira.fields.owner}: { value: 'Group A' }, ${jira.fields.blockerType}: { value: 'Actor' },
      ${jira.fields.blockerTarget}: 'alpha', ${jira.fields.blockerCondition}: 'Stale condition',
    },
  })
}
`, { flag: 'a' })
  await writeFile(routingPath, JSON.stringify({
    owners: { 'Duty Desk': 'main', 'Group A': 'alpha', 'Group B': 'beta', 'Individual': null },
    actors: { alpha: 'alpha', beta: 'beta', Firstmate: 'main' },
    enabledHomes: ['alpha', 'beta', 'main'],
  }))
  await writeFile(configPath, JSON.stringify({ jira: { ...jira, dependencyNotices: false } }))
  const publisher = start(t, ['serve', '--config', configPath, '--db', dbPath], {
    ...process.env, EVENTS_JIRA_WEBHOOK_SECRET: secret, EVENTS_JIRA_READ_TOKEN: 'synthetic-token',
    TINSTAR_JIRA_OWNER_ROUTING_FILE: routingPath,
    NODE_OPTIONS: `--import ${JSON.stringify(preload)}`,
  })
  const listening = /Jira webhook listening on (http:\/\/127\.0\.0\.1:\d+\/webhooks\/jira)\n/
  await until(() => listening.test(publisher.logs.stderr), () => publisher.logs.stderr)
  const url = publisher.logs.stderr.match(listening)[1]
  const waitingIssue = (status, owner, type, target, condition) => ({
    ...issue,
    fields: {
      ...issue.fields,
      status: { name: status },
      [jira.fields.owner]: owner === null ? null : { value: owner },
      [jira.fields.blockerType]: type === null ? null : { value: type },
      [jira.fields.blockerTarget]: target,
      [jira.fields.blockerCondition]: condition,
    },
  })
  // 1. Staged write before Waiting For: must not notify yet.
  equal((await post('staged-fields', webhookEvent('jira:issue_updated', {
    issue: waitingIssue('In Progress', 'Group A', 'Actor', 'Firstmate-beta', undefined),
    changelog: { id: '7301', items: [
      { fieldId: jira.fields.blockerType, fromString: null, toString: 'Actor' },
      { fieldId: jira.fields.blockerTarget, fromString: null, toString: 'Firstmate-beta' },
    ] },
  }), { url })).status, 204)
  // 2. Status moves to Waiting For -> notifies beta once.
  equal((await post('enter-waiting', webhookEvent('jira:issue_updated', {
    issue: waitingIssue('Waiting For', 'Group A', 'Actor', 'Firstmate-beta', 'Verify staging\nbuild'),
    changelog: { id: '7302', items: [{ fieldId: 'status', fromString: 'In Progress', toString: 'Waiting For' }] },
  }), { url })).status, 204)
  // 3. Target changes while already in Waiting For (only blockerTarget in changelog) -> notifies alpha.
  equal((await post('target-change', webhookEvent('jira:issue_updated', {
    issue: waitingIssue('Waiting For', 'Group A', 'Actor', 'mate:alpha', 'Confirm API contract'),
    changelog: { id: '7303', items: [{ fieldId: jira.fields.blockerTarget, fromString: 'Firstmate-beta', toString: 'mate:alpha' }] },
  }), { url })).status, 204)
  // 4. Event blocker in Waiting For -> no actor notice, not counted as unmapped actor.
  equal((await post('event-blocker', webhookEvent('jira:issue_updated', {
    issue: waitingIssue('Waiting For', 'Group A', 'Event', 'WORK-9', undefined),
    changelog: { id: '7304', items: [
      { fieldId: jira.fields.blockerType, fromString: 'Actor', toString: 'Event' },
      { fieldId: jira.fields.blockerTarget, fromString: 'mate:alpha', toString: 'WORK-9' },
    ] },
  }), { url })).status, 204)
  // 5. Unmapped Actor in Waiting For -> sends nothing, increments unmapped_actors.
  equal((await post('unmapped-actor', webhookEvent('jira:issue_updated', {
    issue: waitingIssue('Waiting For', 'Group A', 'Actor', 'Outside Partner', 'Awaiting reply'),
    changelog: { id: '7305', items: [{ fieldId: jira.fields.blockerType, fromString: 'Event', toString: 'Actor' },
      { fieldId: jira.fields.blockerTarget, fromString: 'WORK-9', toString: 'Outside Partner' }] },
  }), { url })).status, 204)
  for (const [fieldId, previous] of [[jira.fields.blockerTarget, 'alpha'], [jira.fields.blockerType, 'Actor']]) {
    equal((await post(`clear-${fieldId}`, webhookEvent('jira:issue_updated', {
      issue: waitingIssue('Waiting For', 'Group A', 'Actor', 'alpha', undefined),
      changelog: { id: fieldId.slice(-5), items: [{ fieldId, fromString: previous, toString: null }] },
    }), { url })).status, 204)
  }
  equal((await post('partial-wait', webhookEvent('jira:issue_updated', {
    issue: waitingIssue('Waiting For', null, undefined, 'First Mate', null),
    changelog: { id: '7306', items: [{ fieldId: jira.fields.blockerTarget, fromString: 'alpha', toString: 'First Mate' }] },
  }), { url })).status, 204)
  await publisher.stop()
  equal(publisher.logs.stderr.match(/Actor fixture read/g)?.length, 1)

  const journal = new Journal(dbPath)
  try {
    const actorEvents = journal.events().filter(e => e.event_type === 'ticket.actor.waiting')
    equal(actorEvents.length, 3)
    equal(actorEvents[2].jiraOwnerRoute, 'main')
    equal(actorEvents[2].change.owner, undefined)
    equal(actorEvents[2].change.unblocks_when, undefined)
    equal(actorEvents[0].jiraOwnerRoute, 'beta')
    equal(actorEvents[1].jiraOwnerRoute, 'alpha')
    equal(journal.sources()[0].counts.unmapped_actors, 1)
    equal(journal.sources()[0].health, 'ok')
    equal(jiraOwnerInbox(actorEvents[0]).body.split('\n')[0], 'WORK-1 (Group A) is waiting on you: Verify staging build')
    equal(jiraOwnerInbox(actorEvents[1]).body.split('\n')[0], 'WORK-1 (Group A) is waiting on you: Confirm API contract')
    const { stdout: sourcesOut } = await exec(process.execPath, [cli, 'sources', '--db', dbPath])
    match(sourcesOut, /unmapped_actors=1/)
  } finally {
    journal.close()
  }
})

test('suppressSelfComments skips self-echo comments while Waiting For highlights external comments', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'jira-self-comments-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const configPath = join(dir, 'publisher.json')
  const dbPath = join(dir, 'journal.sqlite')
  const routingPath = join(dir, 'owner-routing.json')
  const preload = await isolatedListener(dir)
  await writeFile(routingPath, JSON.stringify({
    owners: { 'Duty Desk': 'main', 'Group A': 'alpha', 'Individual': null },
    enabledHomes: ['alpha'],
  }))
  await writeFile(configPath, JSON.stringify({ jira: { ...jira, dependencyNotices: false } }))
  let publisher = start(t, ['serve', '--config', configPath, '--db', dbPath], {
    ...process.env, EVENTS_JIRA_WEBHOOK_SECRET: secret, EVENTS_JIRA_READ_TOKEN: 'synthetic-token',
    TINSTAR_JIRA_OWNER_ROUTING_FILE: routingPath,
    NODE_OPTIONS: `--import ${JSON.stringify(preload)}`,
  })
  const listening = /Jira webhook listening on (http:\/\/127\.0\.0\.1:\d+\/webhooks\/jira)\n/
  await until(() => listening.test(publisher.logs.stderr), () => publisher.logs.stderr)
  let url = publisher.logs.stderr.match(listening)[1]
  const issueIn = status => ({
    ...issue,
    fields: { ...issue.fields, status: { name: status }, [jira.fields.owner]: { value: 'Group A' } },
  })
  const commentPost = (delivery, id, status, text) => post(delivery, webhookEvent('comment_created', {
    issue: issueIn(status),
    comment: { id, author: { accountId: '123:service' }, body: text },
  }), { url })

  equal((await commentPost('self-end', '8101', 'Waiting For', 'x'.repeat(4200) + '\n\nRecorded via Tin Star (Group A)')).status, 204)
  equal((await commentPost('self-start', '8102', 'In Progress', 'Submit for Review via Tin Star (Group A)\nPR: https://example.invalid/1')).status, 204)
  equal((await commentPost('other-waiting', '8103', 'Waiting For', 'Receipt ready\n\nRecorded via Tin Star (Group B)')).status, 204)
  equal((await commentPost('other-active', '8104', 'In Progress', 'Human comment')).status, 204)
  equal((await post('status-self', webhookEvent('jira:issue_updated', {
    issue: issueIn('In Progress'),
    changelog: { id: '8105', historyMetadata: { type: 'tinstar.caller', extraData: { caller: 'Group A' } }, items: [{ fieldId: 'status', fromString: 'Waiting For', toString: 'In Progress' }] },
  }), { url })).status, 204)
  equal((await commentPost('self-attachment', '8107', 'In Progress', attachmentA)).status, 204)
  equal((await commentPost('other-attachment', '8108', 'In Progress', attachmentB + '\n\n' + attachmentA)).status, 204)
  await publisher.stop()

  await writeFile(configPath, JSON.stringify({ jira: { ...jira, dependencyNotices: false, suppressSelfComments: false } }))
  publisher = start(t, ['serve', '--config', configPath, '--db', dbPath], {
    ...process.env, EVENTS_JIRA_WEBHOOK_SECRET: secret, EVENTS_JIRA_READ_TOKEN: 'synthetic-token',
    TINSTAR_JIRA_OWNER_ROUTING_FILE: routingPath,
    NODE_OPTIONS: `--import ${JSON.stringify(preload)}`,
  })
  await until(() => listening.test(publisher.logs.stderr), () => publisher.logs.stderr)
  url = publisher.logs.stderr.match(listening)[1]
  equal((await commentPost('self-allowed', '8106', 'Waiting For', 'Self note\n\nRecorded via Tin Star (Group A)')).status, 204)
  await publisher.stop()

  const journal = new Journal(dbPath)
  try {
    const events = journal.events()
    equal(events.length, 8)
    equal(events[0].jiraOwnerRoute, undefined)
    equal(events[0].change.after, 'x'.repeat(4096) + '…')
    equal(events[1].jiraOwnerRoute, undefined)
    equal(events[2].jiraOwnerRoute, 'alpha')
    equal(events[3].jiraOwnerRoute, 'alpha')
    equal(events[4].jiraOwnerRoute, 'alpha')
    equal(events[5].jiraOwnerRoute, undefined)
    equal(events[6].jiraOwnerRoute, 'alpha')
    equal(events[7].jiraOwnerRoute, 'alpha')
    equal(journal.sources()[0].counts, null)

    equal(jiraOwnerInbox(events[2]).body.split('\n')[0], 'Someone else commented on WORK-1, which is in Waiting For. This may be what it waits on.')
    equal(jiraOwnerInbox(events[3]).body.split('\n')[0], 'Tin Star observed a Jira event. Check the card for current details.')
    equal(jiraOwnerInbox(events[7]).body.split('\n')[0], 'Tin Star observed a Jira event. Check the card for current details.')
  } finally {
    journal.close()
  }
})

test('bundling preserves owner filters and only routes assignment, not creation', async () => {
  const cardNotices = { recipients: { fern: ['Fern'], oak: ['Oak'] }, signingAccountId: 'writer',
    alwaysAtOnce: [], until: new Date(Date.now() + 3600000).toISOString() }
  const routing = { owners: { Fern: 'fern', Oak: 'oak' }, enabledHomes: new Set(['fern', 'oak']), cardNotices }
  const config = jiraConfig(jira, routing)
  const ticket = { ...issue, fields: { ...issue.fields, [jira.fields.owner]: { value: 'Fern' } } }
  const prepare = async body => (await prepareJiraDelivery(config, '', ticket, body, 'sample', new Date().toISOString(), secret)).events[0]
  equal((await prepare(webhookEvent('jira:issue_created'))).jiraOwnerRoute, undefined)
  const update = webhookEvent('jira:issue_updated', { changelog: {
    id: '12', items: [{ fieldId: jira.fields.owner, fromString: 'Fern', toString: 'Oak' }],
    historyMetadata: { type: 'tinstar.caller', extraData: { caller: 'Fern' } },
  } })
  const assigned = await prepare(update)
  equal(assigned.jiraOwnerRoute, 'oak')
  equal(assigned.jiraCaller, 'Fern')
  const unsigned = webhookEvent('comment_created', { comment: {
    id: '13', author: { accountId: 'other' }, body: 'Recorded via Tin Star (Fern)',
  } })
  equal((await prepare(unsigned)).jiraOwnerRoute, undefined)
  const long = webhookEvent('comment_created', { comment: {
    id: '14', author: { accountId: 'writer' }, body: 'x'.repeat(5000) + '\nRecorded via Tin Star (Fern)',
  } })
  equal((await prepare(long)).jiraOwnerRoute, undefined)
  routing.selfStatusOwners = new Set(['Fern'])
  update.changelog.items = [{ fieldId: 'status', fromString: 'Open', toString: 'Active' }]
  const status = await prepare(update)
  equal(status.jiraOwnerRoute, undefined)
  equal(status.jiraCaller, 'Fern')
  delete routing.cardNotices
  equal((await prepare(webhookEvent('jira:issue_created'))).jiraOwnerRoute, undefined)
  equal((await prepare(unsigned)).jiraOwnerRoute, undefined)
})
