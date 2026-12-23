import { afterEach, describe, expect, it, vi } from 'vitest'
import { Ajv2020 } from 'ajv/dist/2020'
import addFormats from 'ajv-formats'
import { randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import { readFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { createServer, type IncomingMessage, type RequestListener, type ServerResponse, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { Journal } from '../../../../event-publisher/journal.js'
import { publishPage } from '../../../../event-publisher/jetstream.js'
import {
  eventerDeltaSchema,
  eventerHistoryResumeSchema,
  eventerSnapshotSchema,
} from '../../../shared/eventer'
import { fixtureScene, fixtureQueue, fixtureSources } from '../../../../test-fixtures/reconciliation/scenes'
import { loadReconciliationConfig } from '../../reconciliation/config'
import { ReconciliationMcp, installToken } from '../../reconciliation/mcp'
import { buildWorkerLinkReport } from '../../reconciliation/workerLinkReport'
import { log } from '../../logger'
import { runEventerCli } from '../cli'
import { EventerService } from '../service'
import { EventerStore } from '../store'
import { applyDelta, applySnapshot, createInitialMonitorState } from '../../../eventer/store'

const dirs: string[] = []
const servers: Server[] = []
const clients: Client[] = []

afterEach(async () => {
  await Promise.all(clients.splice(0).map(c => c.close()))
  await Promise.all(servers.splice(0).map(s => new Promise<void>(resolve => {
    s.closeAllConnections()
    s.close(() => resolve())
  })))
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const parse = (res: unknown) => JSON.parse((res as { content: Array<{ text: string }> }).content[0]!.text)

async function setupStack(options: { withMateLabels?: boolean; publish?: object; withEventer?: boolean; withKey?: boolean; maxEvents?: number; maxDeltas?: number } = {}) {
  const { withEventer = true, withKey = true, maxEvents = 100, maxDeltas } = options
  const root = mkdtempSync(join(tmpdir(), 'eventer-e2e-'))
  dirs.push(root)
  const mcpToken = installToken(root)
  const alphaToken = randomBytes(32).toString('hex')
  const alphaTokenFile = join(root, 'alpha.key')
  if (withKey) writeFileSync(alphaTokenFile, `Bearer ${alphaToken}\n`, { mode: 0o600 })

  const mateAlphaHome = join(root, 'mates', 'mate-alpha')
  const mateBetaHome = join(root, 'mates', 'mate-beta')
  for (const home of [mateAlphaHome, mateBetaHome]) {
    mkdirSync(join(home, 'bin'), { recursive: true })
    writeFileSync(join(home, 'bin', 'fm-inbox.sh'), `#!/bin/sh
set -eu
cat >/dev/null
echo wake >> "$0.receipts"
printf '{"schema":"fm-inbox-note.v1","request_id":"%s","id":"note-1","saved":true,"announced":true}\\n' "$3"
`, { mode: 0o700 })
  }

  const journalPath = join(root, 'journal.sqlite')
  const configObj: Record<string, unknown> = {
    ask: { ownerLogins: ['owner@example.test'], bridgeToken: randomBytes(32).toString('hex') },
    mcp: {
      mateLabels: options.withMateLabels === false ? undefined : ['mate-alpha', 'mate-beta'],
      operatorLabels: ['operator-main'],
      callerGrants: withKey
        ? [{ callerId: 'mate-alpha', callerTokenFile: alphaTokenFile, kind: 'mate', mate: 'mate-alpha', home: mateAlphaHome }]
        : [],
    },
  }
  if (withEventer) {
    configObj.reconciliation = {
      eventer: {
        publish: options.publish,
        journalPath,
        relayName: 'demo-relay',
        retention: {
          maxEvents,
          maxDeltas: maxDeltas ?? maxEvents * 5,
          maxAgeMs: null,
          processedRetentionMs: null,
          closedWatchRetentionMs: null,
        },
        targets: [
          { target_id: 'target:mate:mate-alpha', kind: 'mate', mate: 'mate-alpha', home: mateAlphaHome, local: Boolean(options.publish) },
          { target_id: 'target:mate:mate-beta', kind: 'mate', mate: 'mate-beta', home: mateBetaHome },
        ],
      },
    }
  }
  writeFileSync(join(root, 'config.json'), JSON.stringify(configObj))

  const loaded = loadReconciliationConfig(root)
  let nowMs = Date.parse('2026-10-15T14:00:00Z')
  const eventer = loaded.eventer ? new EventerService(loaded.eventer, { configRoot: root, now: () => nowMs, tickIntervalMs: 15 }) : undefined
  const mcp = new ReconciliationMcp({
    scene: async () => fixtureScene(),
    card: async () => ({ outcome: 'available' }),
    queue: async () => fixtureQueue(),
    workerLinkReport: async () => buildWorkerLinkReport(fixtureSources()),
    authorizePulls: async req => req?.headers['tailscale-user-login'] === 'owner@example.test',
  }, root, undefined, undefined, () => new Date(nowMs), eventer)

  const server = createServer(async (req, res) => {
    if (eventer && await eventer.handleHttp(req, res, { authorizePulls: async r => r?.headers['tailscale-user-login'] === 'owner@example.test', root })) return
    if (await mcp.handle(req, res)) return
    res.writeHead(404)
    res.end('Not found')
  })
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  const baseUrl = `http://127.0.0.1:${port}`

  const connectMcp = async (headers: Record<string, string>) => {
    const client = new Client({ name: 'eventer-test-client', version: '1' })
    clients.push(client)
    await client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/api/reconciliation/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${mcpToken}`, ...headers } },
    }))
    return client
  }

  return {
    root,
    journalPath,
    mcpToken,
    alphaToken,
    alphaTokenFile,
    baseUrl,
    eventer,
    connectMcp,
    now: () => nowMs,
    receipts: join(mateAlphaHome, 'bin', 'fm-inbox.sh.receipts'),
    advanceMs: (ms: number) => { nowMs += ms },
    setNowMs: (ms: number) => { nowMs = ms },
  }
}

describe('Eventer MCP tools, CLI parity, HTTP feed routes, and journal accounting', () => {
  it('registers nothing and returns 404 on feed routes when Eventer is not configured', async () => {
    const stack = await setupStack({ withEventer: false })
    expect(stack.eventer).toBeUndefined()
    expect(existsSync(join(stack.root, 'eventer.sqlite'))).toBe(false)

    const client = await stack.connectMcp({})
    const tools = await client.listTools()
    expect(tools.tools.map(t => t.name)).not.toContain('events')
    expect(tools.tools.map(t => t.name)).not.toContain('subscriptions')

    const snapRes = await fetch(`${stack.baseUrl}/api/reconciliation/eventer/snapshot`, {
      headers: { Authorization: `Bearer ${stack.mcpToken}` },
    })
    expect(snapRes.status).toBe(404)
  })

  it('publishes valid draft 2020-12 schemas, allows reads without key, enforces proven wake_me + key rotation, and matches CLI parity', async () => {
    const stack = await setupStack({ withEventer: true, withKey: false })

    // Without caller key: events tool still reads, wake_me fails with actionable message
    const unkeyedMate = await stack.connectMcp({ 'X-Tinstar-Caller': 'mate-alpha' })
    const toolList = await unkeyedMate.listTools()
    expect(toolList.tools.map(t => t.name)).toEqual(['events', 'subscriptions'])

    const ajv = new Ajv2020({ strict: false, allErrors: true })
    addFormats(ajv)
    for (const tool of toolList.tools) {
      expect(ajv.validateSchema(tool.inputSchema)).toBe(true)
    }

    const discovered = parse(await unkeyedMate.callTool({ name: 'events', arguments: { action: 'discover' } }))
    expect(discovered.ok).toBe(true)
    expect(discovered.condition_types).toHaveLength(7)
    expect(discovered.lifetimes).toHaveLength(4)

    const wakeWithoutKey = parse(await unkeyedMate.callTool({
      name: 'subscriptions',
      arguments: {
        action: 'create',
        operation_id: 'op-no-key',
        label: 'Unproven wake',
        condition: { type: 'next_occurrence', family: 'github', event_type: 'pr.merged', filters: [] },
        lifetime: { kind: 'once' },
        watch_action: { kind: 'wake_me', message: 'Resume check' },
      },
    }))
    expect(wakeWithoutKey.ok).toBe(false)
    expect(wakeWithoutKey.status).toBe('failed_to_arm')
    expect(wakeWithoutKey.status_reason).toContain('callerGrants')

    // A6: unproven caller cannot create notify watches or mutate subscriptions either, while reads stay open
    const notifyWithoutKey = parse(await unkeyedMate.callTool({
      name: 'subscriptions',
      arguments: {
        action: 'create',
        operation_id: 'op-notify-no-key',
        label: 'Unproven notify',
        condition: { type: 'next_occurrence', family: 'github', event_type: 'pr.merged', filters: [] },
        lifetime: { kind: 'once' },
        watch_action: { kind: 'notify', target_id: 'target:mate:mate-alpha', message: 'Notify' },
      },
    }))
    expect(notifyWithoutKey).toMatchObject({ ok: false, status: 'failed_to_arm', code: 'caller_not_proven' })

    // A5: CLI caller without target:cli returns wake_target_unconfigured (never falls back to first mate)
    const cliWakeLines: string[] = []
    expect(await runEventerCli([
      'subscriptions', 'create',
      '--config-root', stack.root,
      '--operation-id', 'op-cli-wake',
      '--label', 'CLI wake without target:cli',
      '--condition', JSON.stringify({ type: 'next_occurrence', family: 'ci', event_type: 'job.ok', filters: [] }),
      '--lifetime', JSON.stringify({ kind: 'once' }),
      '--watch-action', JSON.stringify({ kind: 'wake_me', message: 'Wake CLI' }),
    ], { service: stack.eventer, stdout: l => cliWakeLines.push(l) })).toBe(1)
    expect(JSON.parse(cliWakeLines.join('\n'))).toMatchObject({
      ok: false,
      status: 'failed_to_arm',
      code: 'wake_target_unconfigured',
    })

    // Configure Option A key for mate-alpha without restarting server
    const newSecret = randomBytes(32).toString('hex')
    writeFileSync(stack.alphaTokenFile, `Bearer ${newSecret}\n`, { mode: 0o600 })
    const cfgPath = join(stack.root, 'config.json')
    const cfg = JSON.parse(await (await import('node:fs/promises')).readFile(cfgPath, 'utf8'))
    cfg.mcp.callerGrants = [{
      callerId: 'mate-alpha',
      callerTokenFile: stack.alphaTokenFile,
      kind: 'mate',
      mate: 'mate-alpha',
      home: join(stack.root, 'mates', 'mate-alpha'),
    }]
    writeFileSync(cfgPath, JSON.stringify(cfg))

    const keyedMate = await stack.connectMcp({
      'X-Tinstar-Caller': 'mate-alpha',
      'X-Tinstar-Caller-Authorization': `Bearer ${newSecret}`,
    })

    // resolve_wait and card_binding are refused with clear messages
    const resolveWaitRefusal = parse(await keyedMate.callTool({
      name: 'subscriptions',
      arguments: {
        action: 'create',
        operation_id: 'op-resolve-wait',
        label: 'Wait resolve attempt',
        condition: { type: 'next_occurrence', family: 'ci', event_type: 'job.ok', filters: [] },
        lifetime: { kind: 'once' },
        watch_action: { kind: 'resolve_wait', target_id: 'target:mate:mate-alpha' },
      },
    }))
    expect(resolveWaitRefusal).toMatchObject({ ok: false, status: 'failed_to_arm', code: 'resolve_wait_disabled' })

    // Cannot spoof target:mate:mate-beta on wake_me
    const spoofed = parse(await keyedMate.callTool({
      name: 'subscriptions',
      arguments: {
        action: 'create',
        operation_id: 'op-spoof',
        label: 'Spoof attempt',
        condition: { type: 'next_occurrence', family: 'github', event_type: 'pr.merged', filters: [] },
        lifetime: { kind: 'once' },
        watch_action: { kind: 'wake_me', target_id: 'target:mate:mate-beta', message: 'Wake beta' },
      },
    }))
    expect(spoofed).toMatchObject({ ok: false, status: 'failed_to_arm', code: 'wake_target_mismatch' })

    // Valid wake_me arming + idempotent operation_id
    const createArgs = {
      action: 'create',
      operation_id: 'op-pr-412',
      label: 'PR 412 merged into main',
      condition: {
        type: 'next_occurrence',
        family: 'github',
        event_type: 'pr.merged',
        filters: [
          { field: 'repo', op: 'eq', value: 'acme-iot/field-controller' },
          { field: 'pr_number', op: 'eq', value: 412 },
          { field: 'base_branch', op: 'eq', value: 'main' },
        ],
      },
      lifetime: { kind: 'once_with_deadline', deadline_at: '2026-10-22T14:00:00Z', notify_on_timeout: true },
      watch_action: { kind: 'wake_me', message: 'Resume DEMO testing' },
    }
    const armed = parse(await keyedMate.callTool({ name: 'subscriptions', arguments: createArgs }))
    expect(armed).toMatchObject({
      ok: true,
      status: 'armed',
      deadline_at: '2026-10-22T14:00:00Z',
      target: { kind: 'mate', mate: 'mate-alpha' },
    })
    const dup = parse(await keyedMate.callTool({ name: 'subscriptions', arguments: createArgs }))
    expect(dup.duplicate_operation).toBe(true)
    expect(dup.listener_id).toBe(armed.listener_id)

    // CLI parity: discover and list return matching results
    const cliDiscoverLines: string[] = []
    expect(await runEventerCli(['events', 'discover', '--config-root', stack.root], {
      service: stack.eventer,
      stdout: l => cliDiscoverLines.push(l),
    })).toBe(0)
    const cliDiscover = JSON.parse(cliDiscoverLines.join('\n'))
    expect(cliDiscover.condition_types).toEqual(discovered.condition_types)

    const cliListLines: string[] = []
    expect(await runEventerCli(['subscriptions', 'list', '--config-root', stack.root], {
      service: stack.eventer,
      stdout: l => cliListLines.push(l),
    })).toBe(0)
    const cliList = JSON.parse(cliListLines.join('\n'))
    const mcpList = parse(await keyedMate.callTool({ name: 'subscriptions', arguments: { action: 'list' } }))
    expect(cliList.listeners).toEqual(mcpList.listeners)

    // Rotate key file on disk -> old client fails wake_me immediately without restart
    const rotatedSecret = randomBytes(32).toString('hex')
    writeFileSync(stack.alphaTokenFile, `Bearer ${rotatedSecret}\n`, { mode: 0o600 })
    const afterRotate = parse(await keyedMate.callTool({
      name: 'subscriptions',
      arguments: { ...createArgs, operation_id: 'op-after-rotate' },
    }))
    expect(afterRotate.ok).toBe(false)
    expect(afterRotate.status).toBe('failed_to_arm')
    expect(JSON.stringify(afterRotate)).not.toContain(newSecret)
    expect(JSON.stringify(afterRotate)).not.toContain(rotatedSecret)

    stack.eventer?.stop()
  })

  it('streams external and interleaved writes in order and requests resync after live eviction', async () => {
    const stack = await setupStack({ maxDeltas: 3 })
    const local = stack.eventer!.store
    const other = new EventerStore({ dbPath: local.dbPath, maxDeltas: 3, maxAgeMs: null })
    const abort = new AbortController()
    try {
      const cursor = local.getSnapshot().snapshot_watermark.cursor
      const response = await fetch(`${stack.baseUrl}/api/reconciliation/eventer/stream?after=${cursor}`, {
        headers: { Authorization: `Bearer ${stack.mcpToken}` }, signal: abort.signal,
      })
      const reader = response.body!.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      const read = async () => {
        while (!/data: [^\n]*\n\n/.test(buffer)) {
          const chunk = await reader.read()
          if (chunk.done) throw new Error('Stream closed early')
          buffer += decoder.decode(chunk.value, { stream: true })
        }
        const end = buffer.indexOf('\n\n', buffer.indexOf('data: '))
        const frame = buffer.slice(0, end)
        buffer = buffer.slice(end + 2)
        return JSON.parse(frame.split('data: ')[1]!)
      }
      const write = (store: EventerStore, id: string) => store.upsertSourceHealth({
        source_id: id, family: 'resource', provider: 'nats', health: 'unavailable', reason: 'Offline',
        last_observed_at: null, last_success_at: null, fresh_until: null, journal_accounting: null,
      })
      write(other, 'eventer:broker')
      const first = eventerDeltaSchema.parse(await read())
      expect(first.previous_cursor).toBe(cursor)
      write(other, 'ci:external')
      local.clearSourceHealth('eventer:broker')
      write(local, 'ci:local')
      const second = eventerDeltaSchema.parse(await read())
      const third = eventerDeltaSchema.parse(await read())
      const fourth = eventerDeltaSchema.parse(await read())
      expect([second.previous_cursor, third.previous_cursor, fourth.previous_cursor]).toEqual([first.cursor, second.cursor, third.cursor])
      expect(third.changes[0]).toMatchObject({ kind: 'source_health_changed', source: { source_id: 'eventer:broker', health: 'ok' } })
      expect(fourth.cursor).toBe(local.getSnapshot().snapshot_watermark.cursor)
      for (let i = 0; i < 4; i++) write(other, `ci:overflow-${i}`)
      write(local, 'ci:notify')
      expect(eventerHistoryResumeSchema.parse(await read())).toMatchObject({ status: 'expired_cursor', requested_cursor: fourth.cursor })
    } finally {
      abort.abort()
      other.close()
      stack.eventer!.stop()
    }
  }, 10_000)

  it('delivers a grant-only wake after restart without charging brokerless dispatch', async () => {
    const stack = await setupStack()
    const service = stack.eventer!
    const caller = { id: 'gamma', kind: 'mate' as const, verification: 'proven' as const, mate: 'gamma', home: join(stack.root, 'gamma') }
    const request = {
      action: 'create', operation_id: 'grant-only', label: 'Grant only',
      condition: { type: 'date_time', at: '2026-10-15T14:00:00Z', timezone: 'UTC', mode: 'not_before' },
      lifetime: { kind: 'once' }, watch_action: { kind: 'wake_me', message: 'Wake gamma' },
    }
    const result = await service.subscriptionsTool(request, caller)
    expect(result).toMatchObject({ ok: true, delivery: { status: 'retrying' } })
    const id = service.store.getSnapshot().deliveries[0]!.delivery_id
    const before = service.store.getDelivery(id)
    const duplicate = await service.subscriptionsTool(request, caller)
    expect(duplicate).toMatchObject({ duplicate_operation: true, delivery: before!.delivery })
    expect(service.store.getDelivery(id)).toEqual(before)
    service.stop()
    const publish = vi.fn(async () => ({ sequence: 1, streamCreated: 's1', consumerCreated: 'c1' }))
    const restarted = new EventerService(service.config, {
      configRoot: stack.root,
      dispatcherOptions: { getInboxBroker: () => ({ publish, receipt: async () => 'acknowledged' }) },
    })
    try {
      expect(restarted.store.getDelivery(id)?.cycle_attempts).toBe(0)
      expect((await restarted.dispatcher.deliverOne(id))?.status).toBe('accepted')
      expect(publish).toHaveBeenCalledWith('gamma', expect.objectContaining({ event_id: id }), expect.any(String))
    } finally {
      restarted.stop()
    }
  })

  it('serves snapshot, SSE delta stream with Last-Event-ID & resume, bounded history, and journal accounting without restricted leaks', async () => {
    const stack = await setupStack({ withEventer: true, withKey: true, maxEvents: 3, maxDeltas: 3 })

    // Populate a local Journal with forwarded, not_selected, and restricted events
    const journal = new Journal(stack.journalPath)
    const src = { provider: 'jira', source_id: 'jira:cloud:demo:project:1' }
    journal.registerSources([{ ...src, home_path: null }])
    const relayCfg = { name: 'demo-relay', stream: 'TINSTAR_FACTS', eventTypes: new Set(['ticket.status.changed']) }
    const observedAt = '2026-10-15T14:00:05Z'
    journal.recordJiraDelivery(src.source_id, 'd1', {
      native: 'd1',
      observedAt,
      reason: null,
      unrouted: 0,
      events: [{
        schema: 'event-publisher.event.v1',
        event_type: 'ticket.status.changed',
        source: src,
        subject: { type: 'ticket', id: 'jira:ticket:demo:1' },
        observed_at: observedAt,
        occurred_at: observedAt,
        change: { field: 'status', before: 'In Progress', after: 'Done' },
        evidence: { source_reference: { issue_id: '1', issue_key: 'DEMO-1' } },
      }],
    })
    journal.recordJiraDelivery(src.source_id, 'd2', {
      native: 'd2',
      observedAt,
      reason: null,
      unrouted: 0,
      events: [{
        schema: 'event-publisher.event.v1',
        event_type: 'ticket.created',
        source: src,
        subject: { type: 'ticket', id: 'jira:ticket:demo:2' },
        observed_at: observedAt,
        occurred_at: observedAt,
        change: { after: { status: 'Backlog' } },
        evidence: { source_reference: { issue_id: '2', issue_key: 'DEMO-2' } },
      }],
    })
    journal.recordJiraDelivery(src.source_id, 'd3', {
      native: 'd3',
      observedAt,
      reason: null,
      unrouted: 0,
      events: [{
        schema: 'event-publisher.event.v1',
        event_type: 'ticket.comment.created',
        source: src,
        subject: { type: 'ticket', id: 'jira:ticket:demo:3' },
        observed_at: observedAt,
        occurred_at: observedAt,
        change: { field: 'comment', after: 'SECRET-RESTRICTED-TEXT' },
        evidence: { source_reference: { issue_id: '3', issue_key: 'DEMO-3', comment_id: 'c1', comment_visibility_restricted: true } },
      }],
    })
    const forwardedFrames: unknown[] = []
    await publishPage(journal, relayCfg, {
      publish: async (_t: string, bytes: Uint8Array | string) => {
        forwardedFrames.push(JSON.parse(typeof bytes === 'string' ? bytes : Buffer.from(bytes).toString('utf8')))
      },
    }, journal.registerRelay(relayCfg), new AbortController().signal)
    journal.close()

    // Check sources tool accounts for 3 events (1 forwarded, 1 not_selected, 1 restricted) without restricted content
    const client = await stack.connectMcp({ 'X-Tinstar-Caller': 'mate-alpha', 'X-Tinstar-Caller-Authorization': `Bearer ${stack.alphaToken}` })
    const srcRes = parse(await client.callTool({ name: 'events', arguments: { action: 'sources' } }))
    expect(srcRes.coverage.status).toBe('complete')
    expect(srcRes.coverage.sources[0].journal_accounting).toMatchObject({
      forwarded: 1,
      not_selected: 1,
      restricted: 1,
    })
    expect(JSON.stringify(srcRes)).not.toContain('SECRET-RESTRICTED-TEXT')

    // Snapshot endpoint (using owner Tailscale auth)
    const snapResp = await fetch(`${stack.baseUrl}/api/reconciliation/eventer/snapshot`, {
      headers: { 'Tailscale-User-Login': 'owner@example.test' },
    })
    expect(snapResp.status).toBe(200)
    const snapJson = await snapResp.json()
    expect(snapJson.ok).toBe(true)
    const snapshot = eventerSnapshotSchema.parse(snapJson.data)
    const watermark = snapshot.snapshot_watermark.cursor

    // Connect SSE stream from watermark and verify live delta arrives with previous_cursor === watermark
    const abort = new AbortController()
    const streamResp = await fetch(`${stack.baseUrl}/api/reconciliation/eventer/stream?after=${encodeURIComponent(watermark)}`, {
      headers: { Authorization: `Bearer ${stack.mcpToken}` },
      signal: abort.signal,
    })
    expect(streamResp.status).toBe(200)
    const reader = streamResp.body!.getReader()
    const decoder = new TextDecoder()

    let sseBuffer = ''
    while (!sseBuffer.includes('\n\n')) {
      const { value, done } = await reader.read()
      if (done) throw new Error('Stream ended before the initial heartbeat')
      sseBuffer += decoder.decode(value, { stream: true })
    }
    expect(sseBuffer.split('\n\n')[0]).toBe(': keepalive')

    stack.advanceMs(1000)
    stack.eventer!.store.ingestFact({
      kind: 'fact',
      event_id: 'evt-stream-1',
      source_id: 'ci:runner',
      environment: 'staging',
      family: 'ci',
      event_type: 'job.ok',
      subject: { type: 'job', id: 'j1' },
      observed_at: '2026-10-15T14:00:01Z',
      occurred_at: '2026-10-15T14:00:01Z',
      timing_honesty: 'source_occurred',
      summary: 'Job j1 ok',
      evidence_pointer: null,
    })

    while (!/data: [^\n]*\n\n/.test(sseBuffer)) {
      const { value, done } = await reader.read()
      if (done) break
      sseBuffer += decoder.decode(value, { stream: true })
    }
    abort.abort()
    expect(sseBuffer).toContain('event: delta')
    const dataLine = sseBuffer.split('\n').find(l => l.startsWith('data: '))!
    const delta = eventerDeltaSchema.parse(JSON.parse(dataLine.slice('data: '.length)))
    expect(delta.previous_cursor).toBe(watermark)
    expect(delta.replay_side_effects).toBe(false)

    // History endpoint returns EventerHistoryResume
    const histResp = await fetch(`${stack.baseUrl}/api/reconciliation/eventer/history?after=${encodeURIComponent(watermark)}&limit=10`, {
      headers: { Authorization: `Bearer ${stack.mcpToken}` },
    })
    const histJson = await histResp.json()
    const resume = eventerHistoryResumeSchema.parse(histJson.data)
    expect(resume.status).toBe('ok')
    if (resume.status === 'ok') {
      expect(resume.entries).toHaveLength(1)
      expect(resume.entries[0]?.event?.event_id).toBe('evt-stream-1')
    }

    // Overflow retention (maxEvents: 3) -> Last-Event-ID on expired cursor emits event: resume and closes
    for (let i = 2; i <= 6; i++) {
      stack.advanceMs(1000)
      stack.eventer!.store.ingestFact({
        kind: 'fact',
        event_id: `evt-stream-${i}`,
        source_id: 'ci:runner',
        environment: 'staging',
        family: 'ci',
        event_type: 'job.ok',
        subject: { type: 'job', id: `j${i}` },
        observed_at: new Date(Date.parse('2026-10-15T14:00:00Z') + i * 1000).toISOString(),
        occurred_at: new Date(Date.parse('2026-10-15T14:00:00Z') + i * 1000).toISOString(),
        timing_honesty: 'source_occurred',
        summary: `Job ${i}`,
        evidence_pointer: null,
      })
    }

    const expiredStream = await fetch(`${stack.baseUrl}/api/reconciliation/eventer/stream?after=${encodeURIComponent(delta.cursor)}`, {
      headers: {
        Authorization: `Bearer ${stack.mcpToken}`,
        'Last-Event-ID': watermark,
      },
    })
    const expiredText = await expiredStream.text()
    expect(expiredText).toContain('event: resume')
    const resumeData = expiredText.split('\n').find(l => l.startsWith('data: '))!
    expect(eventerHistoryResumeSchema.parse(JSON.parse(resumeData.slice('data: '.length)))).toMatchObject({
      status: 'expired_cursor',
      rebuild_required: true,
    })

    stack.eventer?.stop()
  })

  it('D19 & D22: create/redeliver send only their own delivery, and filtered history advances next_cursor past filtered-out entries', async () => {
    const stack = await setupStack({ withEventer: true, withKey: true })
    const service = stack.eventer!
    const alphaCaller = { id: 'mate-alpha', kind: 'mate' as const, verification: 'proven' as const, mate: 'mate-alpha', home: join(stack.root, 'mate-alpha') }
    const alphaTarget = {
      recipient: { target_id: 'target:mate:mate-alpha', kind: 'mate' as const, mate: 'mate-alpha', home: join(stack.root, 'mate-alpha'), display_name: 'mate-alpha' },
    }

    // D19: Seed a parked/due background delivery B, then create an immediately matching not_before watch A -> only A's delivery is attempted
    const watchB = service.store.registerWatch({
      operation_id: 'op-d19-other',
      label: 'Other watch',
      condition: { type: 'date_time', at: '2026-10-15T14:00:00Z', timezone: 'UTC', mode: 'not_before' },
      lifetime: { kind: 'once' },
      action: { kind: 'wake_me', target_id: 'target:mate:mate-alpha', message: 'Other wake' },
      caller: { id: 'mate-alpha', kind: 'mate', verification: 'proven' },
      target: alphaTarget,
    })
    expect(watchB.delivery?.status).toBe('pending')

    const deliverSpy = vi.spyOn(service.dispatcher, 'deliverOne')
    const drainSpy = vi.spyOn(service.dispatcher, 'drainDue')

    const createRes = await service.subscriptionsTool({
      action: 'create',
      operation_id: 'op-d19-own',
      label: 'Immediate timer',
      condition: { type: 'date_time', at: '2026-10-15T14:00:00Z', timezone: 'UTC', mode: 'not_before' },
      lifetime: { kind: 'once' },
      watch_action: { kind: 'wake_me', message: 'My immediate wake' },
    }, alphaCaller)
    expect(createRes.ok).toBe(true)
    if (createRes.ok && 'delivery' in createRes && createRes.delivery) {
      expect(deliverSpy).toHaveBeenCalledTimes(1)
      expect(deliverSpy).toHaveBeenCalledWith(createRes.delivery.delivery_id)
      expect(drainSpy).not.toHaveBeenCalled()
    }

    // D19: redeliver sends ONLY its own delivery_id
    deliverSpy.mockClear()
    drainSpy.mockClear()
    service.store.recordDeliveryAttempt(watchB.delivery!.delivery_id, {
      outcome: 'rejected',
      nextStatus: 'parked',
      http_status: 400,
      receipt_id: null,
      error: 'Bad request',
      via: 'webhook',
      parked_reason: 'HTTP 400',
      next_attempt_at_ms: null,
    })
    const redelRes = await service.subscriptionsTool({
      action: 'redeliver',
      delivery_id: watchB.delivery!.delivery_id,
    }, alphaCaller)
    expect(redelRes.ok).toBe(true)
    expect(deliverSpy).toHaveBeenCalledTimes(1)
    expect(deliverSpy).toHaveBeenCalledWith(watchB.delivery!.delivery_id)
    expect(drainSpy).not.toHaveBeenCalled()

    // D22: Ingest ci-1, github-1, github-2, ci-2 and page history filtered by family='ci' with limit=2
    const baseMs = Date.parse('2026-10-15T14:00:00Z')
    const eventsToIngest = [
      { id: 'evt-d22-ci1', fam: 'ci' as const, type: 'job.ok' },
      { id: 'evt-d22-gh1', fam: 'github' as const, type: 'pr.updated' },
      { id: 'evt-d22-gh2', fam: 'github' as const, type: 'pr.updated' },
      { id: 'evt-d22-ci2', fam: 'ci' as const, type: 'job.ok' },
    ]
    for (let i = 0; i < eventsToIngest.length; i++) {
      const ev = eventsToIngest[i]!
      service.store.ingestFact({
        kind: 'fact',
        event_id: ev.id,
        source_id: `${ev.fam}:src`,
        environment: 'staging',
        family: ev.fam,
        event_type: ev.type,
        subject: { type: 'item', id: ev.id },
        observed_at: new Date(baseMs + i * 1000).toISOString(),
        occurred_at: new Date(baseMs + i * 1000).toISOString(),
        timing_honesty: 'source_occurred',
        summary: ev.id,
        evidence_pointer: null,
      })
    }

    const page1 = service.eventsTool({ action: 'history', family: 'ci', limit: 2 })
    expect(page1.ok).toBe(true)
    if (page1.ok && 'entries' in page1 && page1.status === 'ok') {
      expect(page1.entries.map(e => e.event?.event_id)).toEqual(['evt-d22-ci1'])
      expect(page1.has_more).toBe(true)
      // next_cursor must point at the 2nd raw scanned entry (github), NOT stall on ci-1
      const page2 = service.eventsTool({ action: 'history', family: 'ci', after: page1.next_cursor!, limit: 2 })
      expect(page2.ok).toBe(true)
      if (page2.ok && 'entries' in page2 && page2.status === 'ok') {
        expect(page2.entries.map(e => e.event?.event_id)).toEqual(['evt-d22-ci2'])
        expect(page2.has_more).toBe(false)
      }
    }

    service.stop()
  })
})

const definition = { name: 'mate.mate-alpha.sample', version: 1 }
const register = { action: 'register', operation_id: 'register', ...definition, family: 'team', fields: { ready: 'boolean' } }
const alpha = { id: 'mate-alpha', kind: 'mate', verification: 'proven' } as const
const post = { ...definition, action: 'fact', environment: 'fixture', operation_id: 'post', values: { ready: true } }
const create = { action: 'create', operation_id: 'observe', ...definition, environment: 'fixture', source: 'sample', interval_ms: 2000 }

async function publisherStack(handler?: RequestListener, count = 1) {
  const sources = []
  if (handler) {
    const server = createServer(handler)
    servers.push(server)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    for (let i = 0; i < count; i++) {
      sources.push({
        name: i ? 'sample' + i : 'sample', url: `http://127.0.0.1:${port}/${i}`,
        environments: ['fixture'], fields: ['ready', 'level'], minIntervalMs: 2000,
      })
    }
  }
  const stack = await setupStack({ publish: { enabled: true, environments: ['fixture'], sources } })
  const client = await stack.connectMcp({ 'X-Tinstar-Caller': 'mate-alpha', 'X-Tinstar-Caller-Authorization': 'Bearer ' + stack.alphaToken })
  const publish = async (input: Record<string, unknown>) => parse(await client.callTool({ name: 'publish', arguments: input }))
  return { ...stack, service: stack.eventer!, client, publish }
}

describe('Self-service publishers', () => {
  it.each([false, true])('adds publish only for a proven mate over HTTP (mateLabels=%s)', async withMateLabels => {
    const off = await setupStack({ withMateLabels })
    const on = await setupStack({ withMateLabels, publish: { enabled: true, environments: ['fixture'] } })
    const list = { name: 'publish', arguments: { action: 'list' } }
    try {
      const operatorToken = randomBytes(32).toString('hex')
      const ownerToken = randomBytes(32).toString('hex')
      for (const stack of [off, on]) {
        const operatorFile = join(stack.root, 'operator.key')
        const ownerFile = join(stack.root, 'owner.key')
        writeFileSync(operatorFile, 'Bearer ' + operatorToken, { mode: 0o600 })
        writeFileSync(ownerFile, 'Bearer ' + ownerToken, { mode: 0o600 })
        const path = join(stack.root, 'config.json')
        const config = JSON.parse(readFileSync(path, 'utf8'))
        config.mcp.callerGrants.push({ callerId: 'operator-main', kind: 'operator', callerTokenFile: operatorFile })
        config.mcp.prReadGrants = [{ callerId: 'owner-chatgpt', callerTokenFile: ownerFile, ownerLogin: 'owner@example.test' }]
        writeFileSync(path, JSON.stringify(config))
      }
      for (const [id, proof] of [
        ['mate-alpha', undefined], ['mate-alpha', 'wrong'], ['operator-main', operatorToken],
        ['owner-chatgpt', ownerToken], ['mate-alpha', 'mate-key'],
      ] as const) {
        const connect = (stack: typeof on) => stack.connectMcp({
          'X-Tinstar-Caller': id,
          ...(proof && { 'X-Tinstar-Caller-Authorization': 'Bearer ' + (proof === 'mate-key' ? stack.alphaToken : proof) }),
        })
        const baseline = await connect(off)
        const client = await connect(on)
        const tools = (await client.listTools()).tools
        expect(tools.filter(tool => tool.name !== 'publish')).toEqual((await baseline.listTools()).tools)
        expect(await baseline.callTool(list)).toMatchObject({ isError: true })
        if (proof === 'mate-key') {
          expect(tools.filter(tool => tool.name === 'publish')).toHaveLength(1)
          expect(parse(await client.callTool(list))).toMatchObject({ ok: true, namespace: 'mate.mate-alpha.' })
        } else {
          expect(tools.map(tool => tool.name)).not.toContain('publish')
          expect(await client.callTool(list)).toMatchObject({ isError: true })
        }
      }
    } finally {
      off.eventer!.stop()
      on.eventer!.stop()
    }
  }, 30_000)

  it('stops only the over-limit publisher across restarts and still delivers its wake-up', async () => {
    const stack = await publisherStack((_req, res) => res.end('{"ready":true}'))
    const { root, now, advanceMs, publish, client } = stack
    let service = stack.service
    const restart = () => {
      service.stop()
      service = new EventerService(service.config, { configRoot: root, now, tickIntervalMs: 15 })
    }
    const send = (input: object) => service.publishTool(input, alpha)
    const stopLog = vi.spyOn(log, 'error').mockImplementation(() => {})
    try {
      expect((await publish(register)).ok).toBe(true)
      const { observer: { observer_id } } = await publish(create)
      service.start()
      await vi.waitFor(() => expect(service.store.getSnapshot().current_states).toHaveLength(1))
      const other = { ...alpha, id: 'mate-beta' }
      const name = 'mate.mate-beta.sample'
      const watch = parse(await client.callTool({ name: 'subscriptions', arguments: {
        action: 'create', operation_id: 'watch', family: 'team', label: 'Ready',
        condition: { type: 'next_occurrence', family: 'team', event_type: name + '.v1', filters: [] },
        lifetime: { kind: 'once' }, watch_action: { kind: 'wake_me', message: 'Ready' },
      } }))
      expect(watch.ok).toBe(true)
      const first = await publish(post)
      expect(first.ok).toBe(true)
      expect(await publish(post)).toMatchObject({ ...first, duplicate_operation: true })
      const state = { ...post, action: 'state', ttl_ms: 2000 }
      for (let i = 1; i < 20; i++) {
        expect(send({ ...(i % 2 ? post : state), operation_id: String(i) })).toMatchObject({ ok: true })
      }
      restart()
      const next = { ...post, operation_id: 'next' }
      expect(send({ ...next, values: { ready: 1 } })).toMatchObject({ ok: false, message: expect.stringContaining('declared fields') })
      const until = new Date(now() + 86_400_000).toISOString()
      const limit = '20 posts in 10 minutes'
      const refusal = { ok: false, message: `Publishing stopped until ${until} after reaching the limit of ${limit}.` }
      const before = service.store.getSnapshot().snapshot_watermark.cursor
      expect(send(next)).toEqual(refusal)
      expect(service.store.getSnapshot().snapshot_watermark.cursor).toEqual(before)
      restart()
      expect(send(post)).toMatchObject({ ...first, duplicate_operation: true })
      expect(send({ action: 'list' })).toMatchObject({ ok: true, observers: [{ observer_id, status: 'active' }] })
      expect(send({ action: 'pause', observer_id, operation_id: 'pause' })).toMatchObject({ ok: true })
      for (const input of [register, post, state, create, { action: 'resume', observer_id }]) {
        expect(send({ ...input, operation_id: 'blocked-' + input.action })).toEqual(refusal)
      }
      expect(send({ action: 'cancel', observer_id, operation_id: 'cancel' })).toMatchObject({ ok: true })
      expect(service.publishTool({ ...register, name }, other)).toMatchObject({ ok: true })
      expect(service.publishTool({ ...post, name }, other)).toMatchObject({ ok: true })
      service.start()
      await vi.waitFor(() => expect(service.store.getSnapshot().deliveries[0]?.status).toBe('accepted'))
      expect(readFileSync(stack.receipts, 'utf8')).toBe('wake\n')
      advanceMs(86_400_000 - 1)
      expect(send(next)).toEqual(refusal)
      expect(stopLog.mock.calls.filter(([, message]) => message === 'Publishing stopped')).toEqual([
        ['eventer', 'Publishing stopped', { caller: alpha.id, limit, until }],
      ])
      advanceMs(1)
      expect(send(next)).toMatchObject({ ok: true })
    } finally {
      stopLog.mockRestore()
      service.stop()
    }
  })

  it('refuses the 101st post in a rolling day even outside the ten-minute window', async () => {
    const { service, advanceMs } = await publisherStack()
    try {
      expect(service.publishTool(register, alpha)).toMatchObject({ ok: true })
      for (let i = 0; i < 100; i++) {
        expect(service.publishTool({ ...post, operation_id: String(i) }, alpha)).toMatchObject({ ok: true })
        if ((i + 1) % 20 === 0) advanceMs(600_000)
      }
      expect(service.publishTool(post, alpha)).toMatchObject({ ok: false, message: expect.stringContaining('100 posts in 24 hours') })
    } finally { service.stop() }
  })

  it('upgrades untimed receipts without losing types, observers or replay results, and applies configured limits', async () => {
    const { service, root, publish, now } = await publisherStack((_req, res) => res.end('{}'))
    const { dbPath } = service.store
    const type = (await publish(register)).type
    const observer = (await publish(create)).observer
    const first = await publish(post)
    service.stop()
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')
    const db = new DatabaseSync(dbPath)
    try {
      // Restore the previous four-column receipts schema on a populated database.
      db.exec(`
        DROP TABLE eventer_publish_stops;
        DROP INDEX eventer_publish_posts;
        ALTER TABLE eventer_publish_operations DROP COLUMN posted_ms;
      `)
    } finally { db.close() }
    const path = join(root, 'config.json')
    const config = JSON.parse(readFileSync(path, 'utf8'))
    config.reconciliation.eventer.publish.limits = { perTenMinutes: 1, stopMs: 120_000 }
    writeFileSync(path, JSON.stringify(config))
    const reopened = new EventerService(loadReconciliationConfig(root).eventer!, { configRoot: root, now })
    try {
      expect(reopened.store.publisherTypes()).toEqual([type])
      expect(reopened.store.observers()).toEqual([observer])
      expect(reopened.publishTool(post, alpha)).toMatchObject({ ...first, duplicate_operation: true })
      expect(reopened.publishTool({ ...post, operation_id: 'new' }, alpha)).toMatchObject({ ok: true })
      expect(reopened.publishTool({ ...post, operation_id: 'over' }, alpha)).toEqual({
        ok: false, message: `Publishing stopped until ${new Date(now() + 120_000).toISOString()} after reaching the limit of 1 post in 10 minutes.`,
      })
    } finally { reopened.stop() }
  })

  it('disables an invalid source configuration without disabling existing watches', async () => {
    const stack = await setupStack({ publish: { enabled: true, sources: [{ url: 'invalid' }] } })
    expect(stack.eventer?.config.publish).toBeUndefined()
    expect(stack.eventer?.eventsTool({ action: 'sources' })).toMatchObject({ ok: true, publishing: { enabled: false } })
    expect(loadReconciliationConfig(stack.root).warnings).toContainEqual(expect.stringContaining('Publishing disabled'))
    stack.eventer?.stop()
  })

  it('requires opt-in and a proven mate, and confines typed records to the caller and allowed environment', async () => {
    const off = await setupStack()
    const keyed = await off.connectMcp({ 'X-Tinstar-Caller': 'mate-alpha', 'X-Tinstar-Caller-Authorization': 'Bearer ' + off.alphaToken })
    expect((await keyed.listTools()).tools.map(t => t.name)).not.toContain('publish')
    off.eventer!.stop()

    const { service, client, connectMcp, publish, alphaTokenFile, root, advanceMs, now } = await publisherStack()
    try {
      const unkeyed = await connectMcp({ 'X-Tinstar-Caller': 'mate-alpha' })
      expect((await unkeyed.listTools()).tools.map(t => t.name)).not.toContain('publish')
      expect(await unkeyed.callTool({ name: 'publish', arguments: register })).toMatchObject({ isError: true })
      expect(service.publishTool(register, { id: 'mate-alpha', kind: 'operator', verification: 'proven' })).toMatchObject({ ok: false })
      const tools = (await client.listTools()).tools
      expect(tools.map(t => t.name).sort()).toEqual(['events', 'publish', 'subscriptions'])
      expect(new Ajv2020({ strict: false }).validateSchema(tools.find(t => t.name === 'publish')!.inputSchema)).toBe(true)
      for (const change of [{ name: 'mate.other.sample' }, { name: 'pr.merged' }, { family: 'github' }, { fields: { token: 'string' } }]) {
        expect(await publish({ ...register, ...change })).toMatchObject({ ok: false })
      }
      expect(await publish(register)).toMatchObject({ ok: true, type: { event_type: definition.name + '.v1' } })
      expect(await publish({ ...register, fields: { ready: 'number' }, operation_id: 'change' })).toMatchObject({ ok: false })
      expect(await publish(create)).toMatchObject({ ok: false })
      const fact = { ...definition, action: 'fact', environment: 'fixture', operation_id: 'emit', values: { ready: true } }
      for (const change of [{ values: { ready: 1 } }, { values: { ready: true, unknown: 0 } }, { environment: 'prod' }]) {
        expect(await publish({ ...fact, ...change })).toMatchObject({ ok: false })
      }
      const cli = ['publish', 'fact', '--input', JSON.stringify(fact), '--caller-id', 'mate-alpha']
      const output: string[] = []
      const options = { root, stdout: (line: string) => output.push(line) }
      expect(await runEventerCli(cli, options)).toBe(1)
      expect(await runEventerCli([...cli, '--caller-token-file', alphaTokenFile], options)).toBe(0)
      const emitted = JSON.parse(output.at(-1)!)
      expect(await publish(fact)).toMatchObject({ ...emitted, duplicate_operation: true })
      expect(await publish({ ...fact, values: { ready: false } })).toMatchObject({ ok: false })
      const state = { ...fact, action: 'state', ttl_ms: 2000 }
      for (const id of ['first', 'repeat']) expect(await publish({ ...state, operation_id: id })).toMatchObject({ ok: true })
      service.store.syncJournalAccounting([], 0)
      const snapshot = eventerSnapshotSchema.parse(service.store.getSnapshot())
      expect(snapshot.coverage.status).toBe('complete')
      expect(snapshot.recent_history.map(row => row.kind)).toEqual(['fact', 'state'])
      expect(snapshot.recent_history[0]?.event).toMatchObject({ event_id: emitted.event_id, fields: fact.values, family: 'team' })
      const absence = parse(await client.callTool({ name: 'subscriptions', arguments: {
        action: 'create', operation_id: 'missing', label: 'Missing update', family: 'team',
        condition: { type: 'missing_expected_event', family: 'team', event_type: emitted.event_type, filters: [],
          window_ms: 3000, deadline_at: new Date(now() + 3000).toISOString(), require_complete_coverage: true },
        lifetime: { kind: 'once' }, watch_action: { kind: 'wake_me', message: 'Missing update' },
      } }))
      expect(absence.ok).toBe(true)
      advanceMs(3000)
      service.store.processTicks(now())
      expect(service.store.getSnapshot().deliveries).toHaveLength(0)
      expect(service.store.getSnapshot().coverage.sources.some(s => s.health === 'stale')).toBe(true)
      writeFileSync(alphaTokenFile, 'Bearer ' + randomBytes(32).toString('hex'))
      expect((await client.listTools()).tools.map(t => t.name)).not.toContain('publish')
    } finally { service.stop() }
  }, 30_000)

  it('shares a bounded GET, wakes the local receiver once and retains schedule, health and receipts through restart', async () => {
    const requests: IncomingMessage[] = []
    let mode = 'ok'
    const stack = await publisherStack((req, res) => {
      requests.push(req)
      if (mode === 'invalid') return res.end('{"ready":true,"level":1e999}')
      if (mode === 'redirect') return res.writeHead(302, { location: '/unlisted' }).end()
      if (mode === 'oversize') return res.end(JSON.stringify({ ready: true, level: 1, extra: 'x'.repeat(65536) }))
      res.end(JSON.stringify({ ready: true, level: 1, extra: 'omitted' }))
    })
    const { client, publish, advanceMs, root, baseUrl, mcpToken } = stack
    let service = stack.service
    try {
      expect((await publish({ ...register, fields: { ready: 'boolean', level: 'number' } })).ok).toBe(true)
      expect((await publish({ ...register, version: 2, operation_id: 'new', fields: { other: 'string' } })).ok).toBe(true)
      expect(await publish({ ...create, version: 2 })).toMatchObject({ ok: false })
      for (const change of [{ source: baseUrl }, { environment: 'prod' }, { interval_ms: 1000 }]) {
        expect(await publish({ ...create, ...change })).toMatchObject({ ok: false })
      }
      expect(await client.callTool({ name: 'publish', arguments: { ...create, url: baseUrl } })).toMatchObject({ isError: true })
      const { observer } = await publish(create)
      const { observer_id, topic } = observer
      expect(await publish(create)).toMatchObject({ duplicate_operation: true, observer: { observer_id } })
      const second = (await publish({ ...create, operation_id: 'second' })).observer
      const condition = { type: 'current_state', topic, filters: [{ field: 'ready', op: 'eq', value: true }] }
      const watch = parse(await client.callTool({ name: 'subscriptions', arguments: {
        action: 'create', operation_id: 'watch', family: 'team', label: 'ready', condition,
        lifetime: { kind: 'until_cancelled' }, watch_action: { kind: 'wake_me', message: 'Ready' },
      } }))
      expect(watch.ok).toBe(true)
      service.start()
      await vi.waitFor(() => expect(service.store.getSnapshot().deliveries[0]?.status).toBe('accepted'))
      expect(requests).toHaveLength(1)
      expect(requests[0]?.headers.authorization).toBeUndefined()
      expect(requests[0]?.headers['x-tinstar-caller-authorization']).toBeUndefined()
      const response = await fetch(baseUrl + '/api/reconciliation/eventer/snapshot', { headers: { Authorization: 'Bearer ' + mcpToken } })
      const snapshot = eventerSnapshotSchema.parse((await response.json()).data)
      expect(snapshot.current_states).toHaveLength(2)
      expect(JSON.stringify(snapshot)).not.toContain('omitted')
      expect(snapshot.coverage.sources[0]).toMatchObject({ health: 'ok', journal_accounting: { forwarded: 1 } })
      const control = (action: string) => publish({ action, operation_id: action, observer_id })
      expect((await publish({ action: 'cancel', operation_id: 'remove', observer_id: second.observer_id })).observer.status).toBe('cancelled')
      advanceMs(2000)
      await vi.waitFor(() => expect(service.store.getSnapshot().current_states.find(s => s.topic === topic)?.revision).toBe(2))
      const good = service.store.getSnapshot().current_states.find(s => s.topic === topic)!.observed_at
      for (const [index, failure] of ['redirect', 'oversize', 'invalid'].entries()) {
        mode = failure
        advanceMs(2000)
        await vi.waitFor(() => expect(service.store.observers().find(o => o.observer_id === observer_id)?.errors).toBe(index + 1))
      }
      expect(requests).toHaveLength(5)
      expect((await publish({ action: 'list' })).observers).toContainEqual(expect.objectContaining({ observer_id, status: 'paused', reason: expect.stringContaining('three') }))
      const catalog = parse(await client.callTool({ name: 'events', arguments: { action: 'sources' } }))
      expect(catalog.coverage.sources).toContainEqual(expect.objectContaining({ health: 'stale', last_success_at: good }))
      expect(catalog.inventory.filter((item: { status: string }) => item.status === 'unsupported')).toHaveLength(3)
      expect(JSON.stringify(catalog)).not.toContain(requests[0]!.headers.host!)
      mode = 'ok'
      expect((await control('resume')).observer.status).toBe('active')
      advanceMs(2000)
      await vi.waitFor(() => expect(service.store.getSnapshot().current_states.find(s => s.topic === topic)?.revision).toBe(3))
      expect((await control('pause')).observer.status).toBe('paused')
      service.stop()
      service = new EventerService(service.config, { configRoot: root, now: stack.now, tickIntervalMs: 15 })
      const caller = { id: 'mate-alpha', kind: 'mate' as const, verification: 'proven' as const }
      expect(service.publishTool(create, caller)).toMatchObject({ duplicate_operation: true, observer: { observer_id } })
      expect(service.publishTool({ action: 'resume', operation_id: 'resume', observer_id }, caller)).toMatchObject({ duplicate_operation: true })
      expect(service.store.observers().find(o => o.observer_id === observer_id)?.status).toBe('paused')
      expect(service.publishTool({ action: 'resume', operation_id: 'again', observer_id }, caller)).toMatchObject({ ok: true })
      advanceMs(2000)
      service.start()
      await vi.waitFor(() => expect(service.store.getSnapshot().current_states.find(s => s.topic === topic)?.revision).toBe(4))
      expect(service.store.getSnapshot().deliveries).toHaveLength(1)
      expect(readFileSync(stack.receipts, 'utf8')).toBe('wake\n')
      expect(requests).toHaveLength(7)
    } finally { service.stop() }
  })

  it('shares staggered and resumed reads and advances each observer from the shared read', async () => {
    let reads = 0
    const { service, publish, advanceMs, now } = await publisherStack((_req, res) => {
      reads++
      res.end(JSON.stringify({ ready: true }))
    })
    try {
      await publish(register)
      const input = { ...create, interval_ms: 60_000 }
      const { observer: first } = await publish(input)
      service.start()
      const check = async (count: number, revisions: number[]) => {
        await vi.waitFor(() => expect(service.store.getSnapshot().current_states.map(s => s.revision).sort()).toEqual(revisions))
        expect(reads).toBe(count)
        expect(service.store.observers().every(o => o.next_ms === now() + input.interval_ms)).toBe(true)
      }
      await check(1, [1])
      advanceMs(10_000)
      await publish({ ...input, operation_id: 'second' })
      await check(2, [1, 2])
      advanceMs(60_000)
      await check(3, [2, 3])
      await publish({ action: 'pause', observer_id: first.observer_id, operation_id: 'pause' })
      advanceMs(10_000)
      await publish({ action: 'resume', observer_id: first.observer_id, operation_id: 'resume' })
      await check(4, [3, 4])
      advanceMs(60_000)
      await check(5, [4, 5])
      expect(service.store.getSnapshot().recent_history.filter(entry => entry.event?.kind === 'state')).toHaveLength(2)
    } finally { service.stop() }
  })

  it('retires cancelled state from live and fresh monitors without proving absence for that source', async () => {
    const { service, publish, now, root } = await publisherStack((_req, res) => res.end('{"ready":true}'))
    const { store } = service
    try {
      await publish(register)
      store.syncJournalAccounting([], 0)
      const baseline = store.getCoverageSummary()
      const { observer: { observer_id, topic } } = await publish(create)
      const source_id = 'publish:' + topic
      service.start()
      await vi.waitFor(() => expect(store.getSnapshot().current_states).toHaveLength(1))
      const watch = {
        label: 'Ready', lifetime: { kind: 'once' } as const,
        action: { kind: 'wake_me' as const, target_id: 'target:mate:mate-alpha', message: 'Ready' },
        caller: { id: 'mate-alpha', kind: 'mate' as const, verification: 'proven' as const },
        target: { recipient: { target_id: 'target:mate:mate-alpha', kind: 'mate' as const, mate: 'mate-alpha', home: root, display_name: 'mate-alpha' } },
      }
      const { listener } = store.registerWatch({ ...watch, operation_id: 'state-watch',
        condition: { type: 'current_state', topic, filters: [{ field: 'ready', op: 'eq', value: false }] } })
      await publish({ action: 'pause', operation_id: 'pause', observer_id })
      expect(store.publisherHealth(source_id)).toMatchObject({ health: 'stale', reason: 'Observer paused.' })
      const before = applySnapshot(createInitialMonitorState(), store.getSnapshot(), now()).state
      expect(before.sources).toHaveLength(1)
      expect(before.gaps).toHaveLength(1)
      let live = before
      const removed: string[] = []
      const unsubscribe = store.subscribeDeltas(delta => {
        for (const change of delta.changes) if (change.kind === 'source_removed') removed.push(change.source_id)
        live = applyDelta(live, delta, now()).state
      })
      const cancel = { action: 'cancel', operation_id: 'cancel', observer_id }
      await publish(cancel)
      expect(await publish(cancel)).toMatchObject({ duplicate_operation: true })
      unsubscribe()
      expect(removed).toEqual([source_id])
      expect((await publish({ action: 'list' })).observers).toMatchObject([{ observer_id, status: 'cancelled' }])
      expect(store.getListener(listener.listener_id)?.status_reason).toContain('unavailable')
      const snapshot = store.getSnapshot()
      expect(snapshot.current_states).toEqual([])
      expect(snapshot.coverage).toEqual(baseline)
      const fresh = applySnapshot(createInitialMonitorState(), snapshot, now()).state
      const rebuilt = applySnapshot({ ...before, cursor: null }, snapshot, now()).state
      for (const page of [live, rebuilt]) {
        expect(page.sources).toEqual(fresh.sources)
        expect(page.coverage).toEqual(fresh.coverage)
        expect(page.gaps).toEqual(fresh.gaps)
      }
      store.syncJournalAccounting([{
        source_id: 'team:other', family: 'team', provider: 'team', health: 'ok', reason: null,
        last_observed_at: new Date(now()).toISOString(), last_success_at: new Date(now()).toISOString(),
        fresh_until: new Date(now() + 20_000).toISOString(),
        journal_accounting: { from_position: 0, journal_position: 1, forwarded: 1, not_selected: 0, restricted: 0 },
      }], 1)
      const missing = (operation_id: string, ids?: string[]) => store.registerWatch({ ...watch, operation_id,
        condition: { type: 'missing_expected_event', family: 'team', event_type: 'heartbeat',
          filters: ids ? [{ field: 'source_id', op: 'in', value: ids }] : [],
          window_ms: 10_000, deadline_at: new Date(now() + 10_000).toISOString(), require_complete_coverage: true },
      }).listener
      const family = missing('family')
      const specific = missing('specific', [source_id])
      expect(store.processTicks(now() + 10_000).deliveries.map(d => d.listener_id)).toEqual([family.listener_id])
      expect(store.getListener(specific.listener_id)?.status_reason).toContain('unavailable')
    } finally { service.stop() }
  })

  it('bounds in-flight reads and time, and discards a response after cancellation', async () => {
    const pending = new Map<string, ServerResponse>()
    const { service, publish } = await publisherStack((req, res) => { pending.set(req.url!, res) }, 5)
    try {
      await publish(register)
      const ids = []
      for (let i = 0; i < 5; i++) {
        const result = await publish({ ...create, operation_id: 'read' + i, source: i ? 'sample' + i : 'sample' })
        ids.push(result.observer.observer_id)
      }
      service.start()
      await vi.waitFor(() => expect(pending.size).toBe(4))
      const path = pending.keys().next().value!
      const observer_id = ids[Number(path.slice(1))]
      const cancel = { action: 'cancel', operation_id: 'cancel', observer_id }
      expect(service.publishTool(cancel, { id: 'other', kind: 'mate', verification: 'proven' })).toMatchObject({ ok: false })
      expect(await publish(cancel)).toMatchObject({ ok: true })
      pending.get(path)!.end('{"ready":true}')
      await vi.waitFor(() => expect(pending.size).toBe(5))
      expect(service.store.getSnapshot().current_states).toHaveLength(0)
      await vi.waitFor(() => expect(service.store.observers().filter(o => o.errors === 1)).toHaveLength(4), { timeout: 8000 })
      expect(service.store.getSnapshot().current_states).toHaveLength(0)
    } finally { service.stop() }
  }, 15_000)
})
