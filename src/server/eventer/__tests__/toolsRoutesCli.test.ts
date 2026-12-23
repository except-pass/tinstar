import { afterEach, describe, expect, it, vi } from 'vitest'
import { Ajv2020 } from 'ajv/dist/2020'
import addFormats from 'ajv-formats'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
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
import { runEventerCli } from '../cli'
import { EventerService } from '../service'
import { EventerStore } from '../store'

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

async function setupStack(options: { withEventer?: boolean; withKey?: boolean; maxEvents?: number; maxDeltas?: number } = {}) {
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
printf '{"schema":"fm-inbox-note.v1","request_id":"%s","id":"note-1","saved":true,"announced":true}\\n' "$3"
`, { mode: 0o700 })
  }

  const journalPath = join(root, 'journal.sqlite')
  const configObj: Record<string, unknown> = {
    ask: { ownerLogins: ['owner@example.test'], bridgeToken: randomBytes(32).toString('hex') },
    mcp: {
      mateLabels: ['mate-alpha', 'mate-beta'],
      operatorLabels: ['operator-main'],
      callerGrants: withKey
        ? [{ callerId: 'mate-alpha', callerTokenFile: alphaTokenFile, kind: 'mate', mate: 'mate-alpha', home: mateAlphaHome }]
        : [],
    },
  }
  if (withEventer) {
    configObj.reconciliation = {
      eventer: {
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
          { target_id: 'target:mate:mate-alpha', kind: 'mate', mate: 'mate-alpha', home: mateAlphaHome },
          { target_id: 'target:mate:mate-beta', kind: 'mate', mate: 'mate-beta', home: mateBetaHome },
        ],
      },
    }
  }
  writeFileSync(join(root, 'config.json'), JSON.stringify(configObj))

  const loaded = loadReconciliationConfig(root)
  let nowMs = Date.parse('2026-10-15T14:00:00Z')
  const eventer = loaded.eventer ? new EventerService(loaded.eventer, { configRoot: root, now: () => nowMs }) : undefined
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
