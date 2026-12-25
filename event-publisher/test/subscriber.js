import { deepEqual, equal, match, rejects } from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Journal } from '../journal.js'
import { publishPage, readRelayConfig } from '../jetstream.js'
import { releaseDeployedEventId, releaseDeployedEventType, tagRepository, tagSource } from '../releaseTags.js'
import { tendWakeEventId, tendWakeEventType, tendWakeTopic } from '../tendWake.js'
import { deliverMessage, deliveryRequestId, readSubscriberConfig, runSubscriber } from '../subscriber.js'

async function sandbox(t) {
  const directory = await mkdtemp(join(tmpdir(), 'tinstar-subscriber-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

function delivery(event, { subject = event.topic, loseAck = false, seq = 7 } = {}) {
  return {
    subject, seq, info: { deliveryCount: 1 }, json: () => event, acks: 0, retries: [],
    nak(delay) { this.retries.push(delay) },
    working() {},
    async ackAck() {
      this.acks++
      if (loseAck) throw new Error('lost broker confirmation')
      return true
    },
  }
}

test('webhook retries a failed POST and re-acks a durably received event after a lost confirmation', async t => {
  const directory = await sandbox(t)
  const requests = []
  let unavailable = true
  const server = createServer(async (request, response) => {
    const body = []
    for await (const chunk of request) body.push(chunk)
    requests.push({ authorization: request.headers.authorization, key: request.headers['idempotency-key'],
      body: JSON.parse(Buffer.concat(body)) })
    response.writeHead(unavailable ? 503 : 204).end()
  })
  server.listen(0, '127.0.0.1')
  t.after(() => server.close())
  await once(server, 'listening')
  const config = {
    name: 'controlled-webhook', flavor: 'webhook', stream: 'TINSTAR_FACTS',
    topics: ['tinstar.fact.jira.ticket.*'], destination: { url: new URL(`http://127.0.0.1:${server.address().port}/receive`) },
  }
  const event = {
    schema: 'event-publisher.event.v1', event_id: 'event:subscriber-test', topic: 'tinstar.fact.jira.ticket.test',
    event_type: 'ticket.status.changed', kind: 'fact', observed_at: '2026-11-24T18:42:00Z',
    subject: { type: 'ticket', id: 'jira:ticket:test:12', private: 'ignored' },
    evidence: { account_id: 'ignored' }, body: 'ignored',
  }
  const token = 'test-token'
  const requestId = deliveryRequestId(event)
  const path = join(directory, 'receipts.sqlite')
  let journal = new Journal(path)
  try {
    journal.registerSubscriber(config)
    const rejected = delivery(event)
    await deliverMessage(journal, config, rejected, token)
    equal(rejected.acks, 0)
    deepEqual(rejected.retries, [2000])
    equal(journal.subscriberReceipt(config.name, requestId), undefined)
    match(journal.subscriberStatus()[0].reason, /HTTP 503/)

    unavailable = false
    const accepted = delivery(event, { loseAck: true })
    await rejects(deliverMessage(journal, config, accepted, token), /broker did not confirm/)
    equal(journal.subscriberReceipt(config.name, requestId), requestId)
    equal(journal.subscriberStatus()[0].health, 'received')
    deepEqual(requests, Array.from({ length: 2 }, () => ({
      authorization: 'Bearer test-token', key: requestId,
      body: { schema: 'tinstar.webhook.v1', event_id: event.event_id, topic: event.topic, event_type: event.event_type,
        kind: event.kind, observed_at: event.observed_at, subject: { type: 'ticket', id: 'jira:ticket:test:12' } },
    })))

    journal.close()
    journal = new Journal(path)
    await rejects(
      runSubscriber(journal, { ...config, destination: { url: new URL('/other', config.destination.url) } },
        undefined, token, AbortSignal.abort()),
      /destination does not match its journal registration/,
    )
    journal.registerSubscriber(config)
    const redelivery = delivery(event)
    await deliverMessage(journal, config, redelivery, token)
    equal(redelivery.acks, 1)
    equal(requests.length, 2)
    equal(journal.subscriberStatus()[0].health, 'ok')

    const pending = { ...event, event_id: 'event:pending' }
    unavailable = true
    await deliverMessage(journal, config, delivery(pending, { seq: 8 }), token)
    unavailable = false
    const other = delivery({ ...event, event_id: 'event:other' }, { seq: 9 })
    await deliverMessage(journal, config, other, token)
    equal(other.acks, 1)
    match(journal.subscriberStatus()[0].reason, /stream message #8: webhook returned HTTP 503/)
    await runSubscriber(journal, config, undefined, token, AbortSignal.abort())
    journal.updateSubscriber(config.name, 'connected')
    match(journal.subscriberStatus()[0].reason, /stream message #8: webhook returned HTTP 503/)
    await deliverMessage(journal, config, delivery(pending, { seq: 8 }), token)
    equal(journal.subscriberStatus()[0].reason, null)
  } finally {
    journal.close()
  }
})

test('Mate repairs a saved but unannounced note with the same request ID and rejects another home topic', async t => {
  const home = await sandbox(t)
  await mkdir(join(home, 'bin'))
  await writeFile(join(home, 'bin', 'fm-inbox.sh'), `#!/bin/sh
set -eu
[ "$1" = note ] && [ "$2" = --request-id ] && [ "$4" = --json ] && [ "$5" = - ]
printf '%s\\n' "$3" >> "$FM_HOME/calls"
if [ ! -f "$FM_HOME/note" ]; then
  cat > "$FM_HOME/note"
  printf '{"schema":"fm-inbox-note.v1","request_id":"%s","id":"fixture-note","saved":true,"announced":false}\\n' "$3"
  exit 3
fi
cat >/dev/null
printf '{"schema":"fm-inbox-note.v1","request_id":"%s","id":"fixture-note","saved":true,"announced":true}\\n' "$3"
`, { mode: 0o700 })
  const config = {
    name: 'controlled-mate', flavor: 'mate', stream: 'TINSTAR_INBOX',
    topics: ['inbox.mate.test'], destination: { home },
  }
  const event = { schema: 'tinstar.inbox.v1', event_id: 'event:mate-test', topic: 'inbox.mate.test', body: 'Controlled test note' }
  const requestId = deliveryRequestId(event)
  const journal = new Journal(join(home, 'receipts.sqlite'))
  try {
    journal.registerSubscriber(config)
    const first = delivery(event)
    await deliverMessage(journal, config, first)
    equal(first.acks, 0)
    equal(journal.subscriberStatus()[0].receipt_id, 'fixture-note')
    match(journal.subscriberStatus()[0].reason, /saved the note but could not announce/)
    equal(journal.subscriberReceipt(config.name, requestId), undefined)

    const retry = delivery(event)
    await deliverMessage(journal, config, retry)
    equal(retry.acks, 1)
    equal(journal.subscriberReceipt(config.name, requestId), 'fixture-note')
    const redelivery = delivery(event)
    await deliverMessage(journal, config, redelivery)
    equal(redelivery.acks, 1)
    equal(await readFile(join(home, 'note'), 'utf8'), event.body)
    equal(await readFile(join(home, 'calls'), 'utf8'), `${requestId}\n${requestId}\n`)
    await rejects(
      runSubscriber(journal, { ...config, destination: { home: join(home, 'other') } },
        undefined, undefined, AbortSignal.abort()),
      /destination does not match its journal registration/,
    )
    const misrouted = delivery(event, { subject: 'inbox.mate.someone-else', seq: 8 })
    await deliverMessage(journal, config, misrouted)
    equal(misrouted.acks, 0)
    equal(await readFile(join(home, 'calls'), 'utf8'), `${requestId}\n${requestId}\n`)

    await rm(join(home, 'note'))
    const wake = { ...event, event_id: 'event:delayed-wake', route_key: 'b'.repeat(64), kind: 'work_wait' }
    const delayed = delivery(wake, { seq: 9 })
    const verifiedBody = 'Current generation and evidence'
    await deliverMessage(journal, config, delayed, undefined,
      async (_event, reserve) => reserve ? { status: 'current', body: verifiedBody } : { status: 'verified' })
    equal(delayed.acks, 0)
    equal(await readFile(join(home, 'note'), 'utf8'), verifiedBody)
  } finally {
    journal.close()
  }
})

test('the Mate bridge retries an unverified work wake and acks an obsolete wake without an inbox write', async t => {
  const home = await sandbox(t)
  const config = { name: 'verification-test', flavor: 'mate', stream: 'TINSTAR_INBOX',
    topics: ['inbox.mate.test'], destination: { home } }
  const event = { schema: 'tinstar.inbox.v1', event_id: 'event:work-wait-test', topic: 'inbox.mate.test',
    kind: 'work_wait', body: 'Fixture wake', route_key: 'a'.repeat(64) }
  const journal = new Journal(join(home, 'receipts.sqlite'))
  try {
    journal.registerSubscriber(config)
    const pending = delivery(event)
    await deliverMessage(journal, config, pending, undefined, async seen => {
      equal(seen, event)
      return { status: 'retry' }
    })
    deepEqual(pending.retries, [2000])
    equal(pending.acks, 0)
    match(journal.subscriberStatus()[0].reason, /verification is pending/)
    const unreserved = delivery(event)
    const phases = []
    let reservedAttempt
    await deliverMessage(journal, config, unreserved, undefined, async (_seen, reserve, attempt) => {
      phases.push(reserve)
      equal(attempt.started, 0)
      reservedAttempt = attempt
      return { status: reserve ? 'retry' : 'verified' }
    })
    deepEqual(phases, [false, true])
    equal(unreserved.acks, 0)
    equal(journal.subscriberReceipt(config.name, deliveryRequestId(event)), undefined)

    const stale = delivery(event)
    await deliverMessage(journal, config, stale, undefined, async (_seen, _reserve, attempt) => {
      equal(attempt.epoch, reservedAttempt.epoch)
      equal(attempt.sequence, reservedAttempt.sequence + 1)
      equal(attempt.started, 0)
      return { status: 'obsolete' }
    })
    equal(stale.acks, 1)
    equal(journal.subscriberStatus()[0].health, 'obsolete')
    equal(journal.subscriberReceipt(config.name, deliveryRequestId(event)), undefined)
  } finally {
    journal.close()
  }
})

test('subscriber configuration fixes destinations locally and disallows plaintext remote webhooks', async t => {
  const directory = await sandbox(t)
  const path = join(directory, 'subscriber.json')
  const base = { name: 'proof', stream: 'TINSTAR_INBOX', server: 'nats://127.0.0.1:14222' }
  await writeFile(path, JSON.stringify({ ...base, flavor: 'mate', topics: ['inbox.mate.*'], destination: { home: directory } }))
  await rejects(readSubscriberConfig(path), /one exact inbox/)
  await writeFile(path, JSON.stringify({ ...base, flavor: 'mate', topics: ['inbox.mate.proof'], destination: { home: directory } }))
  deepEqual(await readSubscriberConfig(path), { ...base, flavor: 'mate',
    topics: ['inbox.mate.proof'], destination: { home: directory } })
  await writeFile(path, JSON.stringify({ ...base, flavor: 'webhook', topics: ['tinstar.fact.>'],
    destination: { url: 'http://example.test/events' } }))
  await rejects(readSubscriberConfig(path), /HTTPS URL/)
})

test('webhook forwards repo, tag, outcome, and workflows only for cmsandbox.release.deployed', async t => {
  const directory = await sandbox(t)
  const requests = []
  const server = createServer(async (request, response) => {
    const body = []
    for await (const chunk of request) body.push(chunk)
    requests.push(JSON.parse(Buffer.concat(body)))
    response.writeHead(204).end()
  })
  server.listen(0, '127.0.0.1')
  t.after(() => server.close())
  await once(server, 'listening')

  const journalPath = join(directory, 'publisher.sqlite')
  const subPath = join(directory, 'subscriber.sqlite')
  const relayConfigPath = join(directory, 'relay.json')
  await writeFile(relayConfigPath, JSON.stringify({
    name: 'release-facts', stream: 'TINSTAR_FACTS', server: 'nats://127.0.0.1:4222',
    eventTypes: [releaseDeployedEventType],
  }))
  const relayConfig = await readRelayConfig(relayConfigPath)
  const publisher = new Journal(journalPath)
  const subscriberJournal = new Journal(subPath)
  t.after(() => {
    publisher.close()
    subscriberJournal.close()
  })

  publisher.registerSources([tagSource])
  const tag = 'v1.29.0'
  const sha = 'b'.repeat(40)
  const workflows = [
    { name: 'Release production', conclusion: 'success', run_attempt: 1, run_url: `https://github.com/${tagRepository}/actions/runs/1` },
    { name: 'Release applications', conclusion: 'success', run_attempt: 1, run_url: `https://github.com/${tagRepository}/actions/runs/2` },
    { name: 'Release RA applications', conclusion: 'failure', run_attempt: 2, run_url: `https://github.com/${tagRepository}/actions/runs/3` },
    { name: 'Release RA then Manager', conclusion: 'success', run_attempt: 2, run_url: `https://github.com/${tagRepository}/actions/runs/4` },
  ]
  publisher.recordReleaseTags({ startedAt: '2026-06-01T00:00:00Z', observedAt: '2026-06-01T00:00:05Z', tags: new Map([[tag, sha]]), reason: null })
  publisher.recordReleaseDeployed({ tag, sha, outcome: 'partial_failure', workflows, observedAt: '2026-06-01T00:42:10Z' })

  const frames = []
  await publishPage(publisher, relayConfig,
    { publish: async (topic, data) => frames.push({ topic, event: JSON.parse(data) }) },
    publisher.registerRelay(relayConfig), new AbortController().signal)
  equal(frames.length, 1)

  const subConfig = {
    name: 'release-webhook', flavor: 'webhook', stream: 'TINSTAR_FACTS',
    topics: ['tinstar.fact.github.tag.*'], destination: { url: new URL(`http://127.0.0.1:${server.address().port}/release`) },
  }
  subscriberJournal.registerSubscriber(subConfig)
  const msg = delivery(frames[0].event, { subject: frames[0].topic, seq: 1 })
  await deliverMessage(subscriberJournal, subConfig, msg, 'test-token')
  equal(msg.acks, 1)

  const otherEvent = {
    schema: 'event-publisher.event.v1',
    event_id: 'event:other-fact-1',
    topic: 'tinstar.fact.github.tag.other',
    event_type: 'tag.other',
    kind: 'fact',
    observed_at: '2026-06-01T00:43:00Z',
    subject: { type: 'tag', id: `github:tag:${tagRepository}:${tag}` },
    change: { after: { repo: tagRepository, tag, sha, outcome: 'succeeded', workflows } },
  }
  const otherMsg = delivery(otherEvent, { subject: otherEvent.topic, seq: 2 })
  await deliverMessage(subscriberJournal, subConfig, otherMsg, 'test-token')
  equal(otherMsg.acks, 1)

  equal(requests.length, 2)
  deepEqual(requests[0], {
    schema: 'tinstar.webhook.v1',
    event_id: releaseDeployedEventId(tagRepository, tag),
    topic: frames[0].topic,
    event_type: releaseDeployedEventType,
    kind: 'fact',
    observed_at: '2026-06-01T00:42:10Z',
    subject: { type: 'tag', id: `github:tag:${tagRepository}:${tag}` },
    repo: tagRepository,
    tag,
    outcome: 'partial_failure',
    workflows,
  })
  deepEqual(requests[1], {
    schema: 'tinstar.webhook.v1',
    event_id: 'event:other-fact-1',
    topic: 'tinstar.fact.github.tag.other',
    event_type: 'tag.other',
    kind: 'fact',
    observed_at: '2026-06-01T00:43:00Z',
    subject: { type: 'tag', id: `github:tag:${tagRepository}:${tag}` },
  })
})

test('webhook forwards enriched tend wake fields only for ticket.tend.wake', async t => {
  const directory = await sandbox(t)
  const requests = []
  const server = createServer(async (request, response) => {
    const body = []
    for await (const chunk of request) body.push(chunk)
    requests.push(JSON.parse(Buffer.concat(body)))
    response.writeHead(204).end()
  })
  server.listen(0, '127.0.0.1')
  t.after(() => server.close())
  await once(server, 'listening')

  const subJournal = new Journal(join(directory, 'subscriber.sqlite'))
  t.after(() => subJournal.close())

  const subConfig = {
    name: 'tend-webhook', flavor: 'webhook', stream: 'TINSTAR_FACTS',
    topics: ['tinstar.fact.jira.tend.*'], destination: { url: new URL(`http://127.0.0.1:${server.address().port}/tend`) },
  }
  subJournal.registerSubscriber(subConfig)

  const subjectId = 'jira:ticket:cloud-1:1001'
  const topic = tendWakeTopic(subjectId)
  const eventId = tendWakeEventId(['cloud-1', '1001', 'evt-1', 'review_needed'])
  const wakeEvent = {
    schema: 'event-publisher.event.v1',
    event_id: eventId,
    topic,
    event_type: tendWakeEventType,
    kind: 'fact',
    observed_at: '2026-12-19T12:00:00Z',
    occurred_at: '2026-12-19T11:59:50Z',
    subject: { type: 'ticket', id: subjectId },
    change: {
      field: 'tend',
      after: {
        key: 'PROJ-12',
        url: 'https://example.atlassian.net/browse/PROJ-12',
        from_status: 'In Progress',
        to_status: 'Ready for Review',
        owner: 'team-alpha',
        assignee: null,
        waiting_for_type: null,
        waiting_for_target_id: null,
        unblocks_when: null,
        parent_epic: { key: 'PROJ-1', status: 'In Progress' },
        reason: 'review_needed',
        detail: 'Ready for Review with no named reviewer',
        ignored_private_field: 'must-not-leak',
      },
    },
  }
  const msg = delivery(wakeEvent, { subject: topic, seq: 1 })
  await deliverMessage(subJournal, subConfig, msg, 'test-token')
  equal(msg.acks, 1)

  equal(requests.length, 1)
  deepEqual(requests[0], {
    schema: 'tinstar.webhook.v1',
    event_id: eventId,
    topic,
    event_type: tendWakeEventType,
    kind: 'fact',
    observed_at: '2026-12-19T12:00:00Z',
    occurred_at: '2026-12-19T11:59:50Z',
    subject: { type: 'ticket', id: subjectId },
    key: 'PROJ-12',
    url: 'https://example.atlassian.net/browse/PROJ-12',
    from_status: 'In Progress',
    to_status: 'Ready for Review',
    owner: 'team-alpha',
    assignee: null,
    waiting_for_type: null,
    waiting_for_target_id: null,
    unblocks_when: null,
    parent_epic: { key: 'PROJ-1', status: 'In Progress' },
    reason: 'review_needed',
    detail: 'Ready for Review with no named reviewer',
  })

  const card = { key: 'PROJ-12', url: 'https://example.atlassian.net/browse/PROJ-12', owner: 'team-alpha', assignee: null }
  const listTopic = tendWakeTopic('jira:review-list:cloud-1:10001')
  const list = {
    ...wakeEvent, event_id: tendWakeEventId(['cloud-1', 'review_list', '2026-12-19']), topic: listTopic,
    subject: { type: 'ticket', id: 'jira:review-list:cloud-1:10001' },
    change: { field: 'tend', after: {
      to_status: 'Ready for Review', reason: 'review_list', detail: '1 card is Ready for Review without a named reviewer',
      cards: [{ ...card, summary: 'must-not-leak', owner_id: 'must-not-leak' }, { key: 7, assignee: 'Owner Name' }, null, 'must-not-leak'],
    } },
  }
  await deliverMessage(subJournal, subConfig, delivery(list, { subject: listTopic, seq: 2 }), 'test-token')
  equal(requests.length, 2)
  deepEqual(requests[1], {
    schema: 'tinstar.webhook.v1',
    event_id: list.event_id,
    topic: listTopic,
    event_type: tendWakeEventType,
    kind: 'fact',
    observed_at: '2026-12-19T12:00:00Z',
    occurred_at: '2026-12-19T11:59:50Z',
    subject: list.subject,
    to_status: 'Ready for Review',
    reason: 'review_list',
    detail: '1 card is Ready for Review without a named reviewer',
    cards: [card, { assignee: 'Owner Name' }],
  })
})
