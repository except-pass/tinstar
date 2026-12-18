import { deepEqual, equal } from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { Journal } from '../journal.js'
import { jiraOwnerInbox } from '../jira.js'
import { publishPage, readRelayConfig } from '../jetstream.js'
import { deliverWebhook } from '../subscriber-destinations.js'
import { loadOwnerRouting, resolveOwnerRoute } from '../ownerRouting.js'

const secret = 'synthetic-grokbot-route-secret'
const jira = {
  site: 'https://example.atlassian.net', cloudId: '11111111-2222-4333-8444-555555555555', projectId: '12345',
  fields: { owner: 'customfield_12001', decisions: 'customfield_12002', blockerType: 'customfield_12003', blockerTarget: 'customfield_12004', blockerCondition: 'customfield_12005' }, dependencyNotices: false,
}
const issue = {
  id: '98765', key: 'WORK-1',
  fields: { project: { id: '12345' }, summary: 'Example', status: { name: 'Backlog' }, issuetype: { name: 'Task' } },
}

const cli = fileURLToPath(new URL('../events', import.meta.url))

async function startPublisher(t, configPath, dbPath, extraEnv) {
  const child = spawn(process.execPath, [cli, 'serve', '--config', configPath, '--db', dbPath],
    { env: { ...process.env, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'] })
  const logs = { stderr: '' }
  child.stderr.on('data', chunk => { logs.stderr += chunk })
  const exited = once(child, 'close')
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
    return exited
  }
  t.after(stop)
  const listening = /Jira webhook listening on (http:\/\/127\.0\.0\.1:\d+\/webhooks\/jira)\n/
  const deadline = Date.now() + 8_000
  while (!listening.test(logs.stderr)) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for publisher fixture. ' + logs.stderr)
    await sleep(20)
  }
  return { url: logs.stderr.match(listening)[1], stop }
}

// Grok Bot teammates share inbox.mate.grokbot. Clawson, FleetOps, and Dory stay unrouted (null).
const routing = {
  owners: {
    'Duty Desk': 'main', Hulk: 'hulk', Individual: null,
    Clawson: null, FleetOps: null, Dory: null,
    'Grok Bot': 'grokbot', Keymaster: 'grokbot', 'PM Bot': 'grokbot', 'firmware-genome': 'grokbot',
    'Code reviewer': 'grokbot', Trapeze: 'grokbot', 'Travel Agent': 'grokbot', 'Server Tune Up': 'grokbot',
    'RE Agent': 'grokbot', 'Tariff Tender': 'grokbot', 'UX Tune Up': 'grokbot', 'Security Chief': 'grokbot',
    'FMP Checker': 'grokbot', 'Dirt Farmer': 'grokbot', RoboWill: 'grokbot', AgentKPI: 'grokbot',
    Larson: 'grokbot', Alfred: 'grokbot', 'Infinite Dreamer': 'grokbot', 'Tinstar Decision Prep': 'grokbot',
    Kun: 'grokbot',
  },
  enabledHomes: ['grokbot'],
}

test('Grok Bot teammate Owners route to inbox.mate.grokbot and carry key, owner, status, and URL', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'jira-grokbot-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const routingPath = join(dir, 'owner-routing.json')
  const configPath = join(dir, 'publisher.json')
  const dbPath = join(dir, 'journal.sqlite')
  await writeFile(routingPath, JSON.stringify(routing))
  await writeFile(configPath, JSON.stringify({ jira }))

  const loaded = loadOwnerRouting(routingPath)
  for (const [owner, mate] of Object.entries(routing.owners)) {
    if (mate === 'grokbot') equal(resolveOwnerRoute(loaded, owner).route, 'grokbot', owner)
  }
  for (const owner of ['Clawson', 'FleetOps', 'Dory']) equal(resolveOwnerRoute(loaded, owner).route, false, owner)

  const publisher = await startPublisher(t, configPath, dbPath, {
    EVENTS_JIRA_WEBHOOK_SECRET: secret, EVENTS_JIRA_READ_TOKEN: 'synthetic-token',
    TINSTAR_JIRA_OWNER_ROUTING_FILE: routingPath,
  })
  const post = async (id, payload) => {
    const raw = JSON.stringify(payload)
    const response = await fetch(publisher.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-hub-signature': 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex'),
        'x-atlassian-webhook-identifier': id },
      body: raw,
    })
    equal(response.status, 204, id)
  }
  const owned = owner => ({ ...issue, fields: { ...issue.fields, [jira.fields.owner]: { value: owner } } })
  await post('queued', { webhookEvent: 'jira:issue_updated', timestamp: Date.now(), issue: owned('Keymaster'),
    changelog: { id: '9001', items: [{ fieldId: 'status', fromString: 'Backlog', toString: 'Queued' }] } })
  await post('grok', { webhookEvent: 'jira:issue_updated', timestamp: Date.now(), issue: owned('Grok Bot'),
    changelog: { id: '9002', items: [{ fieldId: 'status', fromString: 'Backlog', toString: 'Queued' }] } })
  await post('clawson', { webhookEvent: 'jira:issue_updated', timestamp: Date.now(), issue: owned('Clawson'),
    changelog: { id: '9003', items: [{ fieldId: 'status', fromString: 'Backlog', toString: 'Queued' }] } })
  await post('comment', { webhookEvent: 'comment_created', timestamp: Date.now(), issue: owned('PM Bot'),
    comment: { id: 9004, body: 'Please pick this up' } })
  await publisher.stop()

  const journal = new Journal(dbPath)
  t.after(() => journal.close())
  const events = journal.events()
  deepEqual(events.map(e => [e.event_type, e.jiraOwnerRoute]), [
    ['ticket.status.changed', 'grokbot'],
    ['ticket.status.changed', 'grokbot'],
    ['ticket.status.changed', false],
    ['ticket.comment.created', 'grokbot'],
  ])
  const note = body => JSON.parse(body.split('\n').slice(1).join('\n'))
  const first = note(jiraOwnerInbox(events[0]).body)
  equal(jiraOwnerInbox(events[0]).topic, 'inbox.mate.grokbot')
  equal(first.key, 'WORK-1')
  equal(first.issue, 'WORK-1')
  equal(first.owner, 'Keymaster')
  equal(first.status, 'Queued')
  equal(first.url, 'https://example.atlassian.net/browse/WORK-1')
  equal(note(jiraOwnerInbox(events[1]).body).owner, 'Grok Bot')
  const comment = note(jiraOwnerInbox(events[3]).body)
  equal(comment.owner, 'PM Bot')
  equal(comment.status, 'Backlog')
  equal(comment.key, 'WORK-1')

  const relayPath = join(dir, 'relay.json')
  await writeFile(relayPath, JSON.stringify({ kind: 'jira-owner', name: 'direct', mate: 'grokbot',
    stream: 'EXAMPLE_INBOX', server: 'nats://127.0.0.1:4222' }))
  const relay = await readRelayConfig(relayPath)
  const delivered = []
  await publishPage(journal, relay, { publish: async (topic, data) => delivered.push({ topic, frame: JSON.parse(data) }) },
    journal.registerRelay(relay), new AbortController().signal)
  equal(delivered.length, 3)
  equal(delivered.every(d => d.topic === 'inbox.mate.grokbot'), true)
  equal(note(delivered[0].frame.body).owner, 'Keymaster')

  const facts = []
  const factPath = join(dir, 'facts.json')
  await writeFile(factPath, JSON.stringify({ name: 'facts', stream: 'EXAMPLE_FACTS', server: 'nats://127.0.0.1:4222',
    eventTypes: ['ticket.status.changed', 'ticket.comment.created'] }))
  const factRelay = await readRelayConfig(factPath)
  await publishPage(journal, factRelay, { publish: async (topic, data) => facts.push(JSON.parse(data)) },
    journal.registerRelay(factRelay), new AbortController().signal)
  equal(facts.length, 4)
  equal(facts.every(f => !Object.hasOwn(f, 'jiraOwnerNotice') && !Object.hasOwn(f, 'jiraOwnerRoute')), true)
})

test('the Grok Bot webhook forwards the parsed inbox notice and other webhooks keep the small envelope', async t => {
  const requests = []
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    requests.push(JSON.parse(Buffer.concat(chunks)))
    response.writeHead(204).end()
  })
  server.listen(0, '127.0.0.1')
  t.after(() => server.close())
  await once(server, 'listening')
  const url = new URL('http://127.0.0.1:' + server.address().port + '/receive')
  const notice = { type: 'ticket.status.changed', event_id: 'event:1', issue: 'WORK-1', key: 'WORK-1',
    owner: 'Keymaster', status: 'Queued', url: 'https://example.atlassian.net/browse/WORK-1' }
  const grok = { schema: 'tinstar.inbox.v1', kind: 'jira_event', event_id: 'event:1', event_type: 'ticket.status.changed',
    topic: 'inbox.mate.grokbot', body: 'Tin Star observed a Jira event. Check the card for current details.\n' + JSON.stringify(notice) }
  await deliverWebhook({ url }, grok, 'req-1', 'test-token')
  deepEqual(requests[0].notice, { headline: 'Tin Star observed a Jira event. Check the card for current details.', ...notice })
  equal(requests[0].topic, 'inbox.mate.grokbot')

  await deliverWebhook({ url }, { ...grok, topic: 'inbox.mate.pm-bot-tend' }, 'req-2', 'test-token')
  equal(Object.hasOwn(requests[1], 'notice'), false)
  deepEqual(requests[1], { schema: 'tinstar.webhook.v1', event_id: 'event:1', topic: 'inbox.mate.pm-bot-tend',
    event_type: 'ticket.status.changed', kind: 'jira_event' })

  await deliverWebhook({ url }, { ...grok, body: 'plain note without json' }, 'req-3', 'test-token')
  deepEqual(requests[2].notice, { headline: 'plain note without json', text: '' })
})
