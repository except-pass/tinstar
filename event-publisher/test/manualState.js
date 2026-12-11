import { deepEqual, equal, match, ok, rejects, throws } from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { publishPage, readRelayConfig } from '../jetstream.js'
import { Journal } from '../journal.js'
import {
  ManualStateAuthorizationError,
  ManualStateConflictError,
  ManualStateTopicError,
  ManualStateValidationError,
  manualStateConfig,
  manualStateSourceId,
  publishManualState,
  readManualState,
  readManualStateReceipt,
} from '../manualState.js'

const exec = promisify(execFile)
const cli = fileURLToPath(new URL('../events', import.meta.url))
const baseTime = Date.parse('2026-12-01T10:00:00Z')
const topic = 'tinstar.state.lab.example-bench'
const shortTopic = 'lab.example-bench'

async function setup(t, extraConfig = {}) {
  const root = await mkdtemp(join(tmpdir(), 'event-publisher-manual-state-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const db = join(root, 'journal.sqlite')
  const configPath = join(root, 'config.json')
  const rawConfig = {
    manualState: {
      operators: ['example-operator', 'backup-operator', 'mcp-operator'],
      topics: [shortTopic, 'tinstar.state.lab.calibration-bay'],
      defaultTtlSeconds: 600,
      maxTtlSeconds: 3600,
      ...extraConfig,
    },
  }
  await writeFile(configPath, JSON.stringify(rawConfig))
  const config = manualStateConfig(rawConfig.manualState)
  const run = (...args) => exec(process.execPath, [cli, '--db', db, ...args])
  const runCfg = (...args) => run('--config', configPath, ...args)
  return { root, db, configPath, config, run, runCfg }
}

test('manual state publishes durable receipts, retries safely, corrects with monotonic revisions, and expires to unknown', async t => {
  const { root, db, config } = await setup(t)
  const journal = new Journal(db)
  t.after(() => journal.close())

  let now = baseTime
  const clock = () => new Date(now)

  // Publish initial state using short topic alias.
  const first = publishManualState({
    journalPath: db,
    config,
    topic: shortTopic,
    field: 'returned',
    value: true,
    reason: 'Equipment returned to lab bench',
    operationId: 'op-initial-1',
    operator: 'example-operator',
    interfaceName: 'cli',
    ttlSeconds: 120,
    now: clock,
  })
  equal(first.subject, topic)
  equal(first.topic, topic)
  equal(first.field, 'returned')
  equal(first.value, true)
  equal(first.revision, 1)
  equal(first.operator, 'example-operator')
  equal(first.interface, 'cli')
  equal(first.reason, 'Equipment returned to lab bench')
  equal(first.observed_at, new Date(baseTime).toISOString())
  equal(first.fresh_until, new Date(baseTime + 120_000).toISOString())
  equal(first.ttl_seconds, 120)
  match(first.event_id, /^event:state-[a-f0-9]{64}$/)

  const tailAfterFirst = journal.tail()

  // Duplicate-safe retry with same operationId returns original receipt and writes nothing new.
  now += 5_000
  const retried = publishManualState({
    journalPath: db,
    config,
    topic,
    field: 'returned',
    value: true,
    reason: 'Equipment returned to lab bench',
    operationId: 'op-initial-1',
    operator: 'example-operator',
    interfaceName: 'cli',
    ttlSeconds: 120,
    now: clock,
  })
  deepEqual(retried, first)
  equal(journal.tail(), tailAfterFirst)

  // Reusing the same operationId with different inputs is refused.
  throws(() => publishManualState({
    journalPath: db,
    config,
    topic,
    field: 'returned',
    value: false,
    reason: 'Changed value with same operation id',
    operationId: 'op-initial-1',
    operator: 'example-operator',
    interfaceName: 'cli',
    ttlSeconds: 120,
    now: clock,
  }), ManualStateConflictError)
  equal(journal.tail(), tailAfterFirst)

  // Correction publishes a new revision while earlier receipt stays readable.
  now += 10_000
  const corrected = publishManualState({
    journalPath: db,
    config,
    topic,
    field: 'returned',
    value: false,
    reason: 'Moved back to calibration bay',
    operationId: 'op-correction-2',
    operator: 'backup-operator',
    interfaceName: 'mcp',
    ttlSeconds: 60,
    now: clock,
  })
  equal(corrected.revision, 2)
  equal(corrected.value, false)
  equal(corrected.operator, 'backup-operator')
  equal(corrected.interface, 'mcp')
  equal(corrected.supersedes_event_id, first.event_id)

  const oldReadback = readManualStateReceipt({ journal, eventId: first.event_id, now: clock })
  equal(oldReadback.value, true)
  equal(oldReadback.revision, 1)
  equal(oldReadback.superseded, true)
  equal(oldReadback.status, 'superseded')
  equal(oldReadback.effective_state, null)

  const currentBeforeExpiry = readManualState({ journal, config, topic, now: clock })
  equal(currentBeforeExpiry.status, 'fresh')
  deepEqual(currentBeforeExpiry.state, { returned: false })
  equal(currentBeforeExpiry.revision, 2)

  // Expiry to unknown once now >= fresh_until.
  now += 60_000
  const currentAfterExpiry = readManualState({ journal, config, topic, field: 'returned', now: clock })
  equal(currentAfterExpiry.status, 'expired')
  equal(currentAfterExpiry.state, null)
  equal(currentAfterExpiry.receipt.event_id, corrected.event_id)

  const receiptAfterExpiry = readManualStateReceipt({ journal, eventId: corrected.event_id, now: clock })
  equal(receiptAfterExpiry.fresh, false)
  equal(receiptAfterExpiry.status, 'expired')
  equal(receiptAfterExpiry.effective_state, null)

  // Relaying with existing state relay publishes only the latest live stateObservation frame.
  const relayConfigPath = join(root, 'relay.json')
  await writeFile(relayConfigPath, JSON.stringify({
    name: 'manual-state-relay',
    kind: 'state',
    stream: 'TINSTAR_STATES',
    server: 'nats://127.0.0.1:4222',
    subjectPrefixes: ['tinstar.state.lab'],
  }))
  const relayConfig = await readRelayConfig(relayConfigPath)
  const frames = []
  await publishPage(
    journal,
    relayConfig,
    { publish: async (subject, data, options) => frames.push({ subject, frame: JSON.parse(data), options }) },
    journal.registerRelay(relayConfig),
    new AbortController().signal,
  )
  equal(frames.length, 1)
  equal(frames[0].subject, topic)
  equal(frames[0].frame.schema, 'tinstar.state.v1')
  equal(frames[0].frame.event_id, corrected.event_id)
  equal(frames[0].frame.revision, 2)
  deepEqual(frames[0].frame.state, { returned: false })
  deepEqual(frames[0].options, { msgID: corrected.event_id, expect: { streamName: 'TINSTAR_STATES' } })

  // Reconcile preserves manual:state source registration.
  journal.registerSources([], { reconcile: true })
  const manualSource = journal.sources().find(s => s.source_id === manualStateSourceId)
  equal(manualSource.health, 'ok')
})

test('manual state validation refuses unconfigured topics, invalid scalars, and unauthorized operators', async t => {
  const { db, config } = await setup(t)

  throws(() => publishManualState({
    journalPath: db, config, topic: 'lab.unconfigured-bench', field: 'returned', value: true,
    reason: 'Not in config', operationId: 'op-bad-topic', operator: 'example-operator', interfaceName: 'cli',
  }), ManualStateTopicError)

  throws(() => publishManualState({
    journalPath: db, config, topic: 'tinstar.fact.lab.example-bench', field: 'returned', value: true,
    reason: 'Wrong namespace', operationId: 'op-bad-ns', operator: 'example-operator', interfaceName: 'cli',
  }), ManualStateValidationError)

  throws(() => publishManualState({
    journalPath: db, config, topic: shortTopic, field: 'returned', value: true,
    reason: 'Unknown operator', operationId: 'op-bad-op', operator: 'unlisted-operator', interfaceName: 'mcp',
  }), ManualStateAuthorizationError)

  throws(() => publishManualState({
    journalPath: db, config, topic: shortTopic, field: 'returned', value: null,
    reason: 'Null scalar', operationId: 'op-bad-val', operator: 'example-operator', interfaceName: 'cli',
  }), ManualStateValidationError)
})

test('events CLI publish-state, read-state, inspect, replay, and sources share durable state', async t => {
  const { db, configPath, run, runCfg } = await setup(t)

  const published = JSON.parse((await runCfg(
    'publish-state', shortTopic,
    '--field', 'returned',
    '--value', 'true',
    '--reason', 'Bench returned from lab calibration',
    '--operation-id', 'cli-op-1', '--operator', 'example-operator',
    '--ttl', '300',
  )).stdout)
  equal(published.subject, topic)
  equal(published.field, 'returned')
  equal(published.value, true)
  equal(published.revision, 1)
  equal(published.operator, 'example-operator')
  equal(published.interface, 'cli')

  // Retry via CLI with same operation-id returns identical receipt.
  const retry = JSON.parse((await runCfg(
    'publish-state', topic,
    '--field', 'returned',
    '--value', 'true',
    '--reason', 'Bench returned from lab calibration',
    '--operation-id', 'cli-op-1', '--operator', 'example-operator',
    '--ttl', '300',
  )).stdout)
  deepEqual(retry, published)

  // Correction via CLI increments revision.
  const corrected = JSON.parse((await runCfg(
    'publish-state', shortTopic,
    '--field', 'batch_count',
    '--value', '3',
    '--reason', 'Three units returned',
    '--operation-id', 'cli-op-2',
    '--operator', 'backup-operator',
  )).stdout)
  equal(corrected.revision, 2)
  equal(corrected.value, 3)
  equal(corrected.supersedes_event_id, published.event_id)
  equal(corrected.operator, 'backup-operator')

  // Earlier receipt remains inspectable via events inspect and events read-state.
  const inspected = JSON.parse((await run('inspect', published.event_id)).stdout)
  equal(inspected.event_id, published.event_id)
  equal(inspected.stateObservation.revision, 1)
  deepEqual(inspected.stateObservation.state, { returned: true })

  const receiptReadback = JSON.parse((await run('read-state', published.event_id)).stdout)
  equal(receiptReadback.event_id, published.event_id)
  equal(receiptReadback.value, true)
  equal(receiptReadback.status, 'superseded')
  equal(receiptReadback.fresh, false)
  equal(receiptReadback.effective_state, null)

  const topicReadback = JSON.parse((await runCfg('read-state', shortTopic)).stdout)
  equal(topicReadback.status, 'fresh')
  const latestEvent = JSON.parse((await run('inspect', corrected.event_id)).stdout)
  deepEqual(topicReadback.state, latestEvent.stateObservation.state)
  deepEqual(topicReadback.state, { batch_count: 3 })
  const earlierField = JSON.parse((await runCfg('read-state', shortTopic, '--field', 'returned')).stdout)
  equal(earlierField.status, 'unknown')
  equal(earlierField.state, null)
  const latestReceipt = JSON.parse((await run('read-state', corrected.event_id)).stdout)
  deepEqual(latestReceipt.effective_state, topicReadback.state)

  // Replay and sources filter cleanly.
  const replayed = (await run('replay', '--source', 'manual', '--type', 'resource', '--json')).stdout
    .trim().split('\n').map(JSON.parse)
  equal(replayed.length, 2)
  match((await run('sources')).stdout, /manual:state \[live\] ok .*last accepted observation/)

  // Unconfigured topic and unauthorized operator are refused with exit code 2.
  await rejects(runCfg(
    'publish-state', 'lab.unknown-bench', '--field', 'returned', '--value', 'true', '--reason', 'Unconfigured', '--operator', 'example-operator',
  ), error => {
    equal(error.code, 2)
    match(error.stderr, /not listed in manualState configuration/)
    return true
  })

  await rejects(runCfg(
    'publish-state', shortTopic, '--field', 'returned', '--value', 'true', '--reason', 'Unauthorized', '--operator', 'unknown-user',
  ), error => {
    equal(error.code, 2)
    match(error.stderr, /not authorized/)
    return true
  })

  // Missing config is refused clearly.
  await rejects(exec(process.execPath, [
    cli, '--db', db, 'publish-state', shortTopic, '--field', 'returned', '--value', 'true', '--reason', 'No config',
  ], { env: { ...process.env, EVENTS_CONFIG: '' } }), error => {
    equal(error.code, 2)
    match(error.stderr, /EVENTS_CONFIG/)
    return true
  })

  ok(configPath)
})

test('CLI rejects invalid publications without creating a journal', async t => {
  const { db, runCfg } = await setup(t, { operators: ['example-operator'] })
  for (const args of [
    ['--value', 'true', '--reason', 'Missing field'],
    ['--field', 'returned', '--value', 'true', '--reason', 'Unauthorized', '--operator', 'unknown'],
    ['--field', 'returned', '--value', 'true', '--reason', 'Invalid TTL', '--ttl', '3601'],
  ]) {
    await rejects(runCfg('publish-state', shortTopic, ...args), { code: 2 })
    equal(existsSync(db), false)
  }
})

test('JetStream state relay sequentially publishes manual:state observations and corrections with revision and freshness intact', async t => {
  const { root, db, config } = await setup(t)
  const journal = new Journal(db)
  t.after(() => journal.close())

  const relayConfigPath = join(root, 'manual-relay.json')
  await writeFile(relayConfigPath, JSON.stringify({
    name: 'manual-state-seq-relay',
    kind: 'state',
    stream: 'TINSTAR_STATES',
    server: 'nats://127.0.0.1:4222',
    subjectPrefixes: ['tinstar.state.lab'],
  }))
  const relayConfig = await readRelayConfig(relayConfigPath)
  const publishedFrames = []
  const js = {
    publish: async (subject, data, options) => {
      publishedFrames.push({ subject, frame: JSON.parse(data), options })
    },
  }

  let now = baseTime
  const clock = () => new Date(now)
  const first = publishManualState({
    journalPath: db, config, topic: shortTopic, field: 'returned', value: true,
    reason: 'Initial manual observation', operationId: 'relay-seq-1',
    operator: 'example-operator', interfaceName: 'cli', ttlSeconds: 120, now: clock,
  })

  let cursor = journal.registerRelay(relayConfig)
  cursor = await publishPage(journal, relayConfig, js, cursor, new AbortController().signal)
  equal(cursor, first.sequence)
  equal(publishedFrames.length, 1)
  equal(publishedFrames[0].subject, topic)
  equal(publishedFrames[0].frame.revision, 1)
  equal(publishedFrames[0].frame.fresh_until, new Date(baseTime + 120_000).toISOString())
  deepEqual(publishedFrames[0].frame.state, { returned: true })

  // Reconcile (as `events serve` does) must keep manual:state active, and subsequent corrections relay cleanly.
  journal.registerSources([], { reconcile: true })
  now += 10_000
  const second = publishManualState({
    journalPath: db, config, topic: shortTopic, field: 'returned', value: false,
    reason: 'Corrected via MCP', operationId: 'relay-seq-2',
    operator: 'mcp-operator', interfaceName: 'mcp', ttlSeconds: 240, now: clock,
  })

  cursor = await publishPage(journal, relayConfig, js, cursor, new AbortController().signal)
  equal(cursor, second.sequence)
  equal(publishedFrames.length, 2)
  equal(publishedFrames[1].subject, topic)
  equal(publishedFrames[1].frame.revision, 2)
  equal(publishedFrames[1].frame.fresh_until, new Date(baseTime + 10_000 + 240_000).toISOString())
  deepEqual(publishedFrames[1].frame.state, { returned: false })
  equal(journal.relayStatus()[0].sequence, second.sequence)
})
