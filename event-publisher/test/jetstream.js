import { deepEqual, equal, match, rejects } from 'node:assert/strict'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { publishPage, readRelayConfig } from '../jetstream.js'
import { Journal, RelayCheckpointError } from '../journal.js'
import { recordStatePoll } from '../state.js'

const observedAt = '2026-11-24T20:00:00.000Z'
const source = { provider: 'jira', source_id: 'jira:cloud:test:project:123' }
const subject = { type: 'ticket', id: 'jira:ticket:test:456' }
const config = { name: 'test-relay', stream: 'TEST_FACTS',
  eventTypes: new Set(['ticket.status.changed', 'mate.migration.recorded']) }
const signal = new AbortController().signal

function record(journal, deliveryId, eventType, extra = {}) {
  journal.recordJiraDelivery(source.source_id, deliveryId, {
    native: deliveryId,
    observedAt,
    events: [{
      schema: 'event-publisher.event.v1', event_type: eventType, source, subject,
      observed_at: observedAt, occurred_at: observedAt,
      change: { field: 'status', before: 'In Progress', after: 'Done' },
      evidence: { source_reference: { issue_id: '456', issue_key: 'WORK-456' } },
      ...extra,
    }],
  })
}

async function tempDirectory(t) {
  const dir = await mkdtemp(join(tmpdir(), 'event-publisher-jetstream-'))
  t.after(() => rm(dir, { force: true, recursive: true }))
  return dir
}

test('comment facts publish the notice without text or author ids', async t => {
  const journal = new Journal(join(await tempDirectory(t), 'journal.sqlite'))
  t.after(() => journal.close())
  journal.registerSources([{ ...source, home_path: null }])
  const commentText = 'example comment text'
  const authorId = 'author-account-1'
  const actorId = 'actor-account-1'
  const unknownTop = 'made-up top text'
  const unknownChange = 'made-up change text'
  const unknownRef = 'made-up reference text'
  record(journal, 'note', 'ticket.comment.created', {
    extra_top: unknownTop,
    change: { field: 'comment', before: 'earlier draft', after: commentText, extra_change: unknownChange },
    evidence: {
      confidence_basis: 'signed Jira delivery',
      source_reference: {
        interface: 'Jira Cloud admin webhook', issue_id: '456', issue_key: 'WORK-456',
        webhook_event: 'comment_created', comment_id: 'c-9', issue_status: 'Queued',
        comment_author_id: authorId, account_id: actorId, comment_author_is_owner: true,
        extra_ref: unknownRef,
      },
    },
  })
  record(journal, 'move', 'ticket.status.changed')
  const selected = { ...config, eventTypes: new Set(['ticket.status.changed', 'ticket.comment.created']) }
  const frames = []
  const published = []
  await publishPage(journal, selected, {
    publish: async (_topic, bytes) => {
      published.push(Buffer.from(bytes).toString('utf8'))
      frames.push(JSON.parse(bytes))
    },
  }, journal.registerRelay(selected), signal)
  equal(frames.length, 2)
  equal(published.some(bytes =>
    bytes.includes(commentText) || bytes.includes(authorId) || bytes.includes(actorId) ||
    bytes.includes(unknownTop) || bytes.includes(unknownChange) || bytes.includes(unknownRef) ||
    bytes.includes('comment_author_is_owner')), false)
  deepEqual(frames[0].change, { field: 'comment' })
  deepEqual(frames[0].evidence, {
    confidence_basis: 'signed Jira delivery',
    source_reference: {
      interface: 'Jira Cloud admin webhook', issue_id: '456', issue_key: 'WORK-456',
      webhook_event: 'comment_created', comment_id: 'c-9', issue_status: 'Queued',
    },
  })
  deepEqual(Object.keys(frames[0]).sort(), [
    'change', 'event_id', 'event_type', 'evidence', 'kind', 'observed_at', 'occurred_at',
    'schema', 'source', 'subject', 'topic',
  ])
  equal(frames[0].subject.id, subject.id)
  equal(frames[0].observed_at, observedAt)
  equal(frames[0].occurred_at, observedAt)
  deepEqual(frames[1].change, { field: 'status', before: 'In Progress', after: 'Done' })
  equal(journal.events()[0].change.after, commentText)
  equal(journal.events()[0].evidence.source_reference.comment_author_id, authorId)
})

test('a fact relay without ticket.comment.created still sends nothing for comments', async t => {
  const journal = new Journal(join(await tempDirectory(t), 'journal.sqlite'))
  t.after(() => journal.close())
  journal.registerSources([{ ...source, home_path: null }])
  record(journal, 'note', 'ticket.comment.created', {
    change: { field: 'comment', after: 'example comment text' },
    evidence: { source_reference: { issue_id: '456', issue_key: 'WORK-456', comment_id: 'c-9' } },
  })
  const published = []
  await publishPage(journal, config, {
    publish: async (_topic, bytes) => published.push(JSON.parse(bytes)),
  }, journal.registerRelay(config), signal)
  equal(published.length, 0)
  equal(journal.relaySourceAccounting(config.name)[0].not_selected, 1)
})

test('blocker edits relay only the field name while status changes retain both values', async t => {
  const journal = new Journal(join(await tempDirectory(t), 'journal.sqlite'))
  t.after(() => journal.close())
  journal.registerSources([{ ...source, home_path: null }])
  const relay = await readRelayConfig(new URL('../deploy/hulk-jira-relay.json', import.meta.url))
  const change = { field: 'blockerCondition', before: 'https://example.test/file?sig=old', after: 'https://example.test/file#signature=new' }
  record(journal, 'edit', 'ticket.blockerCondition.changed', { change })
  record(journal, 'move', 'ticket.status.changed')
  const frames = []
  const publish = async (_, bytes) => { frames.push(JSON.parse(bytes)) }
  await publishPage(journal, relay, { publish }, journal.registerRelay(relay), signal)
  deepEqual(frames.map(frame => frame.change), [
    { field: 'blockerCondition' },
    { field: 'status', before: 'In Progress', after: 'Done' },
  ])
  deepEqual(journal.events()[0].change, change)
})

test('lost publish acknowledgment preserves the journal ID and cannot skip a fact', async t => {
  const path = join(await tempDirectory(t), 'journal.sqlite')
  let journal = new Journal(path)
  journal.registerSources([{ ...source, home_path: null }])
  record(journal, 'skip', 'ticket.comment.created')
  record(journal, 'first', 'ticket.status.changed')
  record(journal, 'second', 'ticket.status.changed')
  const [, first, second] = journal.events()
  const attempts = []
  const publish = async (topic, bytes, options) => {
    attempts.push({ topic, payload: JSON.parse(bytes), options })
    if (attempts.length === 1) throw new Error('lost acknowledgment')
  }
  try {
    const cursor = journal.registerRelay(config)
    equal(cursor, 0)
    await rejects(publishPage(journal, config, { publish }, cursor, signal), /journal #2/)
    equal(journal.relayStatus()[0].sequence, 1)
    journal.close()
    journal = new Journal(path)
    const resume = journal.registerRelay(config)
    equal(await publishPage(journal, config, { publish }, resume, signal), 3)
    deepEqual(attempts[0], attempts[1])
    const topic = 'tinstar.fact.jira.ticket.' + Buffer.from(subject.id).toString('base64url')
    deepEqual(attempts.slice(1), [first, second].map(event => ({
      topic, payload: { ...event, kind: 'fact', topic },
      options: { msgID: event.event_id, expect: { streamName: config.stream } },
    })))
    match(journal.relayStatus()[0].last_ack_at, /Z$/)
    equal(journal.registerRelay(config), 3)
  } finally {
    journal.close()
  }
})

test('fixture rows are excluded even when their type is selected', async t => {
  const path = join(await tempDirectory(t), 'journal.sqlite')
  const journal = new Journal(path)
  try {
    journal.recordMigration({
      event_id: 'fixture-id', source: { mode: 'fixture' },
      subject: { type: 'mate', id: 'fixture-mate' },
      event_type: 'mate.migration.recorded', observed_at: observedAt,
    })
    const publish = () => { throw new Error('a fixture reached the publisher') }
    const cursor = journal.registerRelay(config)
    equal(await publishPage(journal, config, { publish }, cursor, signal), 1)
    equal(journal.relayStatus()[0].sequence, 1)
  } finally {
    journal.close()
  }
})

test('a failed checkpoint after acknowledgment leaves the fact pending', async t => {
  const path = join(await tempDirectory(t), 'journal.sqlite')
  const journal = new Journal(path)
  try {
    journal.registerSources([{ ...source, home_path: null }])
    record(journal, 'first', 'ticket.status.changed')
    const [event] = journal.events()
    const cursor = journal.registerRelay(config)
    journal.updateRelay(config.name, cursor, 'connected')
    journal.db.exec(`
      CREATE TEMP TRIGGER reject_checkpoint BEFORE UPDATE ON jetstream_relays
      BEGIN SELECT RAISE(ABORT, 'private database detail'); END;
    `)
    const published = []
    const publish = async (_topic, _payload, { msgID }) => { published.push(msgID) }
    await rejects(publishPage(journal, config, { publish }, cursor, signal), {
      constructor: RelayCheckpointError,
      message: 'JetStream relay test-relay could not save checkpoint at journal #1 (state ok)',
    })
    equal(journal.relayStatus()[0].health, 'connected')
    equal(journal.relayStatus()[0].last_ack_at, null)
    const resume = journal.registerRelay(config)
    equal(resume, cursor)
    journal.db.exec('DROP TRIGGER reject_checkpoint')
    equal(await publishPage(journal, config, { publish }, resume, signal), event.sequence)
    deepEqual(published, [event.event_id, event.event_id])
    equal(journal.registerRelay(config), event.sequence)
  } finally {
    journal.close()
  }
})

test('relay config uses an explicit event selection and credential-free server URL', async t => {
  const path = join(await tempDirectory(t), 'relay.json')
  const fields = { ...config, eventTypes: [...config.eventTypes], server: 'nats://127.0.0.1:4222' }
  await writeFile(path, JSON.stringify(fields))
  deepEqual(await readRelayConfig(path), { ...config, server: fields.server })
  await writeFile(path, JSON.stringify({ ...fields, eventTypes: ['ticket.>'] }))
  await rejects(readRelayConfig(path), /exact journal event types/)
  const { eventTypes, ...base } = fields
  for (const kind of ['state', 'inbox']) {
    const selected = kind === 'state' ? { subjectPrefixes: ['tinstar.state.guardian'] } : {}
    await writeFile(path, JSON.stringify({ ...base, kind, ...selected }))
    deepEqual(await readRelayConfig(path), { ...base, kind, ...selected })
    await writeFile(path, JSON.stringify({ ...base, kind, eventTypes }))
    await rejects(readRelayConfig(path), /only supported by fact relays/)
  }
  for (const subjectPrefixes of [undefined, [], ['tinstar.state.guardian.>'], ['tinstar.state..guardian'], ['tinstar.fact']]) {
    await writeFile(path, JSON.stringify({ ...base, kind: 'state', subjectPrefixes }))
    await rejects(readRelayConfig(path), /literal tinstar.state subject prefixes/)
  }
  await writeFile(path, JSON.stringify({ ...base, kind: 'inbox', subjectPrefixes: ['tinstar.state.guardian'] }))
  await rejects(readRelayConfig(path), /only supported by state relays/)
  await writeFile(path, JSON.stringify({ ...fields, server: 'nats://user:password@127.0.0.1:4222' }))
  await rejects(readRelayConfig(path), /without credentials/)
})

test('a scoped state relay skips other sources and checkpoints the shared journal', async t => {
  const dir = await tempDirectory(t)
  const journal = new Journal(join(dir, 'journal.sqlite'))
  t.after(() => journal.close())
  const path = join(dir, 'relay.json')
  const prefix = 'tinstar.state.guardian'
  const relayFields = { name: 'scoped-state', stream: 'TEST_STATES', server: 'nats://127.0.0.1:4222',
    kind: 'state', subjectPrefixes: [prefix, 'tinstar.state.release.example'] }
  await writeFile(path, JSON.stringify(relayFields))
  const relay = await readRelayConfig(path)
  const inputs = [
    ['jira', 'tinstar.state.jira.ticket.fixture'],
    ['guardian-peer', prefix + '-peer.device'],
    ['guardian', prefix + '.device'],
    ['release', 'tinstar.state.release.example'],
    ['deployment', 'tinstar.state.deployment.example'],
  ]
  for (const [type, topic] of inputs) {
    const publisher = { source_id: type, provider: 'fixture', type, mode: 'live', home_path: null }
    journal.registerSources([publisher])
    recordStatePoll(journal, publisher, { startedAt: observedAt, observedAt, maxAgeMs: 1000,
      samples: [{ id: type, topic, state: { ready: true }, evidence: {} }] })
  }
  const published = []
  const permitted = [inputs[2][1], inputs[3][1]]
  const publish = async (topic, bytes) => {
    if (!permitted.includes(topic)) throw new Error('broker denied publication')
    published.push([topic, JSON.parse(bytes).state])
  }
  const cursor = await publishPage(journal, relay, { publish }, journal.registerRelay(relay), signal)
  deepEqual(published, permitted.map(topic => [topic, { ready: true }]))
  equal(cursor, inputs.length)
  equal(journal.registerRelay(relay), inputs.length)
})

test('fact relay publishes routed Jira facts once without jiraOwnerRoute while direct inbox routing is unchanged', async t => {
  const path = join(await tempDirectory(t), 'journal.sqlite')
  const journal = new Journal(path)
  t.after(() => journal.close())
  journal.registerSources([{ ...source, home_path: null }])
  record(journal, 'home-route', 'ticket.status.changed', { jiraOwnerRoute: 'alpha' })
  record(journal, 'opt-out', 'ticket.status.changed', { jiraOwnerRoute: false })
  record(journal, 'unmapped', 'ticket.status.changed', { jiraOwnerRoute: null })
  record(journal, 'unrouted', 'ticket.status.changed')
  const events = journal.events()
  const published = []
  const publish = async (topic, bytes, options) => {
    published.push({ topic, payload: JSON.parse(bytes), options })
  }
  const cursor = await publishPage(journal, config, { publish }, journal.registerRelay(config), signal)
  equal(cursor, events.length)
  equal(await publishPage(journal, config, { publish }, cursor, signal), events.length)
  const topic = 'tinstar.fact.jira.ticket.' + Buffer.from(subject.id).toString('base64url')
  deepEqual(published, events.map(event => {
    const { jiraOwnerRoute: _, ...fact } = event
    return {
      topic,
      payload: { ...fact, kind: 'fact', topic },
      options: { msgID: event.event_id, expect: { streamName: config.stream } },
    }
  }))
  equal(published.every(({ payload }) => !Object.hasOwn(payload, 'jiraOwnerRoute')), true)

  const ownerConfig = { name: 'direct.alpha', kind: 'jira-owner', mate: 'alpha', stream: 'TEST_INBOX' }
  const direct = []
  const ownerPublish = async (subjectTopic, bytes, options) => {
    direct.push({ topic: subjectTopic, payload: JSON.parse(bytes), options })
  }
  equal(await publishPage(journal, ownerConfig, { publish: ownerPublish }, journal.registerRelay(ownerConfig), signal), events.length)
  equal(direct.length, 1)
  equal(direct[0].topic, 'inbox.mate.alpha')
  equal(direct[0].options.msgID, events[0].event_id)
  equal(direct[0].payload.event_id, events[0].event_id)
  equal(direct[0].options.expect.streamName, ownerConfig.stream)
})

test('jira-owner relay selects by recorded route across dependency and actor notice event types', async t => {
  const path = join(await tempDirectory(t), 'journal.sqlite')
  const journal = new Journal(path)
  t.after(() => journal.close())
  journal.registerSources([{ ...source, home_path: null }])
  record(journal, 'dep', 'ticket.dependency.changed', {
    jiraOwnerRoute: 'alpha',
    evidence: { source_reference: { issue_id: '456', issue_key: 'WORK-2', dependency_issue_key: 'WORK-1' } },
  })
  record(journal, 'actor', 'ticket.actor.waiting', {
    jiraOwnerRoute: 'alpha',
    change: { field: 'blockerTarget', after: 'alpha', owner: 'Group A', unblocks_when: 'Check the build' },
    evidence: { source_reference: { issue_id: '789', issue_key: 'WORK-3' } },
  })
  record(journal, 'other-mate', 'ticket.dependency.changed', { jiraOwnerRoute: 'beta' })

  const factPublished = []
  await publishPage(journal, config, {
    publish: async (topic, bytes) => factPublished.push({ topic, payload: JSON.parse(bytes) }),
  }, journal.registerRelay(config), signal)
  equal(factPublished.length, 0)

  const ownerConfig = { name: 'direct.alpha', kind: 'jira-owner', mate: 'alpha', stream: 'TEST_INBOX' }
  const direct = []
  await publishPage(journal, ownerConfig, {
    publish: async (topic, bytes, options) => direct.push({ topic, payload: JSON.parse(bytes), options }),
  }, journal.registerRelay(ownerConfig), signal)
  deepEqual(direct.map(({ payload }) => [payload.event_type, payload.body.split('\n')[0]]), [
    ['ticket.dependency.changed', 'WORK-1, which WORK-2 waits on, moved to Done. Recheck WORK-2.'],
    ['ticket.actor.waiting', 'WORK-3 (Group A) is waiting on you: Check the build'],
  ])
})

test('relay tracks per-source forwarded, not_selected, and restricted counts without exposing restricted payloads', async t => {
  const path = join(await tempDirectory(t), 'journal.sqlite')
  const journal = new Journal(path)
  t.after(() => journal.close())
  journal.registerSources([{ ...source, home_path: null }])
  record(journal, 'sel-1', 'ticket.status.changed')
  record(journal, 'unsel-1', 'ticket.created')
  record(journal, 'restr-1', 'ticket.comment.created', {
    change: { field: 'comment', after: null },
    evidence: {
      source_reference: { issue_id: '456', issue_key: 'DEMO-456', comment_id: 'c-1', comment_visibility_restricted: true },
    },
  })
  const published = []
  await publishPage(journal, config, {
    publish: async (topic, bytes) => published.push({ topic, payload: JSON.parse(bytes) }),
  }, journal.registerRelay(config), signal)

  equal(published.length, 1)
  const accounting = journal.relaySourceAccounting(config.name)
  equal(accounting.length, 1)
  equal(accounting[0].source_id, source.source_id)
  equal(accounting[0].forwarded, 1)
  equal(accounting[0].not_selected, 1)
  equal(accounting[0].restricted, 1)
  equal(accounting[0].from_position, 0)
  equal(accounting[0].journal_position, 3)
  equal(journal.totalEventCount(), 3)
  equal(JSON.stringify(accounting).includes('DEMO-456'), false)
})

test('upgrading a pre-accounting journal sets accounting_from_seq and counts post-upgrade events accurately', async t => {
  const path = join(await tempDirectory(t), 'preupgrade-journal.sqlite')
  const seedJournal = new Journal(path)
  seedJournal.registerSources([{ ...source, home_path: null }])
  record(seedJournal, 'old-1', 'ticket.status.changed')
  record(seedJournal, 'old-2', 'ticket.created')
  // Roll back the schema to pre-accounting state: no jetstream_relay_source_accounting and no accounting_from_seq column
  seedJournal.db.exec(`
    DROP TABLE jetstream_relay_source_accounting;
    CREATE TABLE jetstream_relays_legacy (
      name TEXT PRIMARY KEY,
      stream TEXT NOT NULL,
      sequence INTEGER NOT NULL DEFAULT 0,
      health TEXT NOT NULL DEFAULT 'ok',
      reason TEXT,
      last_ack_at TEXT,
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
    INSERT INTO jetstream_relays_legacy (name, stream, sequence, health, last_ack_at)
    VALUES ('${config.name}', '${config.stream}', 2, 'ok', '${observedAt}');
    DROP TABLE jetstream_relays;
    ALTER TABLE jetstream_relays_legacy RENAME TO jetstream_relays;
  `)
  seedJournal.close()

  const journal = new Journal(path)
  t.after(() => journal.close())
  const status = journal.relayStatus().find(r => r.name === config.name)
  equal(status.accounting_from_seq, 2)
  equal(typeof status.accounting_started_at, 'string')
  equal(journal.totalEventCount(status.sequence, status.accounting_from_seq), 0)

  journal.registerSources([{ ...source, home_path: null }])
  record(journal, 'new-3', 'ticket.status.changed')
  await publishPage(journal, config, { publish: async () => {} }, status.sequence, signal)
  const afterStatus = journal.relayStatus().find(r => r.name === config.name)
  const acc = journal.relaySourceAccounting(config.name)
  equal(afterStatus.accounting_from_seq, 2)
  equal(acc[0].from_position, 2)
  equal(acc[0].forwarded, 1)
  equal(journal.totalEventCount(afterStatus.sequence, afterStatus.accounting_from_seq), 1)
})
