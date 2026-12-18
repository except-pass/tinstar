import { afterEach, describe, expect, it, vi } from 'vitest'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { publishPage, readRelayConfig } from '../../../../event-publisher/jetstream.js'
import { Journal } from '../../../../event-publisher/journal.js'
import * as manualStateModule from '../../../../event-publisher/manualState.js'
import { fixtureScene, fixtureSources, fixtureQueue } from '../../../../test-fixtures/reconciliation/scenes'
import { CardLeases } from '../cardLeases'
import type { JiraWork } from '../jiraWork'
import { ReconciliationMcp } from '../mcp'
import { parseWaitCondition } from '../waitProtocol'
import { WorkWaits } from '../workWaits'
import { buildWorkerLinkReport } from '../workerLinkReport'

const exec = promisify(execFile)
const eventsCli = fileURLToPath(new URL('../../../../event-publisher/events', import.meta.url))
const parse = (value: unknown) => JSON.parse((value as { content: Array<{ text: string }> }).content[0]!.text)

const roots: string[] = []
const servers: Server[] = []
const clients: Client[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(clients.splice(0).map(client => client.close()))
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()) })))
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function setupMcp({ withJira = false, withManualState = true, initialNow = Date.parse('2026-12-01T12:00:00Z') } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'tinstar-manual-state-mcp-'))
  roots.push(root)
  const journalPath = join(root, 'journal.sqlite')
  const eventsConfigPath = join(root, 'events-config.json')
  const topic = 'tinstar.state.lab.example-bench'
  const shortTopic = 'lab.example-bench'
  await writeFile(eventsConfigPath, JSON.stringify(withManualState ? {
    manualState: {
      operators: ['cli-operator'],
      topics: [topic],
      defaultTtlSeconds: 600,
      maxTtlSeconds: 3600,
    },
  } : {}))
  await writeFile(join(root, 'config.json'), JSON.stringify({
    mcp: {
      operatorLabels: ['operator-alpha', 'mate-alpha'],
      mateLabels: ['mate-alpha', 'mate-only'],
      watchdogLabel: 'watchdog',
    },
    reconciliation: {
      manualState: {
        journalPath,
        configFile: eventsConfigPath,
      },
    },
  }))
  let currentNow = initialNow
  const clock = () => new Date(currentNow)
  const jiraStub = withJira ? {
    cardIdSchema: {} as JiraWork['cardIdSchema'],
    get: vi.fn(),
    checkMateWriteAccess: vi.fn(),
    editAsMate: vi.fn(),
    create: vi.fn(),
    edit: vi.fn(),
    transition: vi.fn(),
    link: vi.fn(),
    nextDecision: vi.fn(),
    answerDecision: vi.fn(),
    returnToMate: vi.fn(),
  } as unknown as JiraWork : undefined
  const mcp = new ReconciliationMcp({
    ...(jiraStub ? { jiraWork: jiraStub } : {}),
    scene: async () => fixtureScene(),
    card: async () => ({ outcome: 'available' }),
    queue: async () => fixtureQueue(),
    workerLinkReport: async () => buildWorkerLinkReport(fixtureSources()),
  }, root, undefined, undefined, clock)
  const server = createServer((req, res) => { void mcp.handle(req, res) })
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  const url = new URL(`http://127.0.0.1:${port}/api/reconciliation/mcp`)
  const token = (await readFile(join(root, 'mcp-token'), 'utf8')).trim()
  const connect = async (caller?: string) => {
    const client = new Client({ name: 'manual-state-test', version: '1' })
    clients.push(client)
    await client.connect(new StreamableHTTPClientTransport(url, {
      requestInit: {
        headers: {
          Authorization: `Bearer ${token}`,
          ...(caller ? { 'X-Tinstar-Caller': caller } : {}),
        },
      },
    }))
    return client
  }
  return {
    root,
    journalPath,
    eventsConfigPath,
    topic,
    shortTopic,
    url,
    token,
    connect,
    advanceTime: (ms: number) => { currentNow += ms },
  }
}

describe('manual state MCP authorization, durability, correction, expiry, and CLI parity', () => {
  it('refuses unauthenticated and unauthorized callers before touching the journal', async () => {
    const { url, journalPath, shortTopic, connect } = await setupMcp()

    const unauthenticated = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'publish_state',
          arguments: { topic: shortTopic, field: 'returned', value: true, reason: 'No bearer token', operation_id: 'unauth-1' },
        },
      }),
    })
    expect(unauthenticated.status).toBe(401)
    expect(existsSync(journalPath)).toBe(false)

    for (const caller of [undefined, 'unknown-caller', 'watchdog', 'mate-only', 'cli-operator']) {
      const client = await connect(caller)
      const names = (await client.listTools()).tools.map(tool => tool.name)
      expect(names).not.toContain('publish_state')
      expect(names).not.toContain('get_state_receipt')
      for (const toolName of ['publish_state', 'get_state_receipt']) {
        const refused = await client.callTool({
          name: toolName,
          arguments: toolName === 'publish_state'
            ? { topic: shortTopic, field: 'returned', value: true, reason: 'Unauthorized caller', operation_id: `unauth-${caller ?? 'none'}` }
            : { topic: shortTopic },
        })
        expect(refused.isError).toBe(true)
        expect(parse(refused)).toMatchObject({ outcome: 'unauthorized', code: 'unauthorized' })
      }
      expect(existsSync(journalPath)).toBe(false)
    }
  })

  it('warns and disables manual state tools when the configuration file lacks manualState', async () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { connect, journalPath } = await setupMcp({ withManualState: false })
    const client = await connect('operator-alpha')
    const names = (await client.listTools()).tools.map(tool => tool.name)
    expect(names).not.toContain('publish_state')
    expect(names).not.toContain('get_state_receipt')
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('configFile must contain a manualState section'))
    expect(existsSync(journalPath)).toBe(false)
  })

  it('publishes, reads back, retries idempotently, corrects, expires to unknown, and refuses unconfigured topics for operators in both catalogs', async () => {
    const { journalPath, topic, shortTopic, connect, advanceTime } = await setupMcp()
    const spy = vi.spyOn(manualStateModule, 'publishManualState')

    const operatorClient = await connect('operator-alpha')
    const operatorTools = (await operatorClient.listTools()).tools.map(tool => tool.name)
    expect(operatorTools).toContain('publish_state')
    expect(operatorTools).toContain('get_state_receipt')

    // Unconfigured topic is refused clearly.
    const badTopic = await operatorClient.callTool({
      name: 'publish_state',
      arguments: { topic: 'lab.unconfigured', field: 'returned', value: true, reason: 'Bad topic', operation_id: 'mcp-bad-topic' },
    })
    expect(badTopic.isError).toBe(true)
    expect(parse(badTopic)).toMatchObject({
      outcome: 'refused',
      code: 'unconfigured-topic',
      message: expect.stringContaining('not listed in manualState configuration'),
    })

    expect(existsSync(journalPath)).toBe(false)

    // Initial publication via MCP.
    const publishArgs = {
      topic: shortTopic,
      field: 'returned',
      value: true,
      reason: 'Equipment returned to lab bench',
      operation_id: 'mcp-op-1',
      ttl_seconds: 120,
    }
    const first = parse(await operatorClient.callTool({ name: 'publish_state', arguments: publishArgs }))
    expect(spy).toHaveBeenCalledTimes(2)
    expect(first).toMatchObject({
      subject: topic,
      field: 'returned',
      value: true,
      revision: 1,
      operator: 'operator-alpha',
      interface: 'mcp',
      reason: 'Equipment returned to lab bench',
      operation_id: 'mcp-op-1',
      ttl_seconds: 120,
    })

    // Duplicate-safe retry with same operation_id returns identical original receipt.
    advanceTime(5_000)
    const retried = parse(await operatorClient.callTool({ name: 'publish_state', arguments: publishArgs }))
    expect(retried).toEqual(first)

    // Reusing same operation_id with a different value is refused cleanly.
    const conflict = await operatorClient.callTool({
      name: 'publish_state',
      arguments: { ...publishArgs, value: false },
    })
    expect(conflict.isError).toBe(true)
    expect(parse(conflict)).toMatchObject({ outcome: 'refused', code: 'operation-conflict' })

    // Allowlisted operator using the mate catalog can publish a correction; earlier receipt stays readable.
    const mateClient = await connect('mate-alpha')
    expect((await mateClient.listTools()).tools.map(tool => tool.name)).toEqual(['publish_state', 'get_state_receipt'])
    advanceTime(5_000)
    const corrected = parse(await mateClient.callTool({
      name: 'publish_state',
      arguments: {
        topic,
        field: 'returned',
        value: false,
        reason: 'Unit checked back out',
        operation_id: 'mcp-op-2',
        ttl_seconds: 60,
      },
    }))
    expect(corrected).toMatchObject({
      subject: topic,
      field: 'returned',
      value: false,
      revision: 2,
      operator: 'mate-alpha',
      interface: 'mcp',
      supersedes_event_id: first.event_id,
    })

    // Readback of earlier receipt preserves original value and marks it superseded.
    const earlierReadback = parse(await operatorClient.callTool({ name: 'get_state_receipt', arguments: { event_id: first.event_id } }))
    expect(earlierReadback).toMatchObject({
      outcome: 'available',
      receipt: {
        event_id: first.event_id,
        value: true,
        revision: 1,
        operator: 'operator-alpha',
        superseded: true,
        status: 'superseded',
        effective_state: null,
      },
    })

    // Current topic state before expiry is fresh.
    const freshRead = parse(await mateClient.callTool({ name: 'get_state_receipt', arguments: { topic: shortTopic } }))
    expect(freshRead).toMatchObject({
      outcome: 'available',
      topic,
      status: 'fresh',
      state: { returned: false },
      revision: 2,
    })

    // Advancing past ttl_seconds expires current state to unknown.
    advanceTime(60_000)
    const expiredRead = parse(await operatorClient.callTool({ name: 'get_state_receipt', arguments: { topic: shortTopic } }))
    expect(expiredRead).toMatchObject({
      outcome: 'available',
      topic,
      status: 'expired',
      state: null,
      revision: 2,
    })
  })

  it('maintains CLI/MCP parity on one journal and satisfies work-wait typed conditions until expiry or correction', async () => {
    const { root, journalPath, eventsConfigPath, topic, shortTopic, connect, advanceTime } = await setupMcp({ withJira: true })

    // 1. Publish via CLI into the shared journal.
    const cliStdout = (await exec(process.execPath, [
      eventsCli, '--db', journalPath, '--config', eventsConfigPath,
      'publish-state', shortTopic, '--field', 'returned', '--value', 'true',
      '--reason', 'Returned via CLI', '--operation-id', 'parity-cli-1', '--ttl', '120',
    ])).stdout
    const cliReceipt = JSON.parse(cliStdout)
    expect(cliReceipt).toMatchObject({
      subject: topic,
      field: 'returned',
      value: true,
      revision: 1,
      operator: 'cli-operator',
      interface: 'cli',
    })

    // 2. Read CLI receipt back through MCP get_state_receipt.
    const mateClient = await connect('mate-alpha')
    expect((await mateClient.listTools()).tools.map(tool => tool.name)).toEqual([
      'get_work', 'check_write_access', 'update_work', 'attach_work', 'publish_state', 'get_state_receipt',
    ])
    const mcpReadCli = parse(await mateClient.callTool({ name: 'get_state_receipt', arguments: { event_id: cliReceipt.event_id } }))
    expect(mcpReadCli.receipt).toMatchObject({
      event_id: cliReceipt.event_id,
      operator: 'cli-operator',
      interface: 'cli',
      value: true,
      revision: 1,
    })

    // 3. Publish a correction via MCP into the same journal.
    advanceTime(5_000)
    const mcpReceipt = parse(await mateClient.callTool({
      name: 'publish_state',
      arguments: {
        topic: shortTopic,
        field: 'returned',
        value: false,
        reason: 'Corrected via MCP',
        operation_id: 'parity-mcp-2',
        ttl_seconds: 120,
      },
    }))
    expect(mcpReceipt).toMatchObject({
      revision: 2,
      supersedes_event_id: cliReceipt.event_id,
      operator: 'mate-alpha',
      interface: 'mcp',
    })

    // 4. Read MCP event back through CLI events inspect and events replay.
    const inspected = JSON.parse((await exec(process.execPath, [eventsCli, '--db', journalPath, 'inspect', mcpReceipt.event_id])).stdout)
    expect(inspected.event_id).toBe(mcpReceipt.event_id)
    expect(inspected.stateObservation).toMatchObject({
      schema: 'tinstar.state.v1',
      kind: 'state',
      topic,
      revision: 2,
      state: { returned: false },
    })

    // 5. Relay through the existing JetStream state relay path and verify WorkWaits matches on exact subject, revision, and freshness.
    const relayConfigPath = join(root, 'manual-state-relay.json')
    await writeFile(relayConfigPath, JSON.stringify({
      name: 'manual-state-relay',
      kind: 'state',
      stream: 'TINSTAR_STATES',
      server: 'nats://127.0.0.1:4222',
      subjectPrefixes: ['tinstar.state.lab'],
    }))
    const relayConfig = await readRelayConfig(relayConfigPath)
    const relayedFrames: Array<{ subject: string; frame: { event_id: string; revision: number; fresh_until: string; observed_at: string; state: Record<string, unknown> | null } }> = []
    const relayJournal = new Journal(journalPath)
    let relayCursor = relayJournal.registerRelay(relayConfig)
    const drainRelay = async () => {
      relayCursor = await publishPage(
        relayJournal,
        relayConfig,
        { publish: async (subject: string, data: Uint8Array) => { relayedFrames.push({ subject, frame: JSON.parse(Buffer.from(data).toString('utf8')) }) } },
        relayCursor,
        new AbortController().signal,
      )
    }

    const leaseDir = join(root, 'leases')
    const leases = new CardLeases(leaseDir)
    let waitNow = Date.parse(inspected.stateObservation.observed_at)
    const condition = parseWaitCondition('Event', topic, 'tinstar-wait-v1 {"field":"returned","equals":true}\nWait for bench return')!
    const publishWake = vi.fn(async () => ({ sequence: 1, streamCreated: 's1', consumerCreated: 'c1' }))
    const waits = new WorkWaits(leases, {
      list: async () => ['jira:example.atlassian.net:10001:42'],
      read: async () => ({
        cardId: 'jira:example.atlassian.net:10001:42',
        issueId: '42',
        key: 'WORK-42',
        generation: '1',
        owner: 'Operator',
        condition,
      }),
      route: async () => ({ mate: 'alpha', home: '/tmp/alpha', task: null, spawn: null }),
      publish: publishWake,
      receipt: async () => 'pending',
      warn: vi.fn(),
    }, () => waitNow)
    await waits.initialize()

    try {
      // Relay catches up to rev 2 (returned: false, latest live sequence on this topic); does not satisfy equals: true.
      await drainRelay()
      expect(relayedFrames).toHaveLength(1)
      expect(relayedFrames[0]!.subject).toBe(topic)
      expect(relayedFrames[0]!.frame.revision).toBe(2)
      expect(relayedFrames[0]!.frame.fresh_until).toBe(mcpReceipt.fresh_until)
      expect(await waits.observe(relayedFrames[0]!.subject, relayedFrames[0]!.frame)).toBe(true)
      await waits.reconcile()
      expect(publishWake).not.toHaveBeenCalled()

      // Revision 3 via MCP (returned: true) -> state relay -> WorkWaits wakes.
      advanceTime(5_000)
      const rev3 = parse(await mateClient.callTool({
        name: 'publish_state',
        arguments: {
          topic: shortTopic,
          field: 'returned',
          value: true,
          reason: 'Bench back on station',
          operation_id: 'parity-mcp-3',
          ttl_seconds: 60,
        },
      }))
      await drainRelay()
      expect(relayedFrames).toHaveLength(2)
      const latestFrame = relayedFrames[1]!
      expect(latestFrame.subject).toBe(topic)
      expect(latestFrame.frame).toMatchObject({
        event_id: rev3.event_id,
        revision: 3,
        fresh_until: rev3.fresh_until,
        state: { returned: true },
      })
      waitNow = Date.parse(latestFrame.frame.observed_at)
      expect(await waits.observe(latestFrame.subject, latestFrame.frame)).toBe(true)
      await waits.reconcile()
      expect(publishWake).toHaveBeenCalledTimes(1)

      // Once the validity window expires, a new wait generation does not wake until freshly republished.
      waitNow += 60_000
      const waitsAfterExpiry = new WorkWaits(leases, {
        list: async () => ['jira:example.atlassian.net:10001:43'],
        read: async () => ({
          cardId: 'jira:example.atlassian.net:10001:43',
          issueId: '43',
          key: 'WORK-43',
          generation: '1',
          owner: 'Operator',
          condition,
        }),
        route: async () => ({ mate: 'alpha', home: '/tmp/alpha', task: null, spawn: null }),
        publish: publishWake,
        receipt: async () => 'pending',
        warn: vi.fn(),
      }, () => waitNow)
      await waitsAfterExpiry.initialize()
      await waitsAfterExpiry.reconcile()
      expect(publishWake).toHaveBeenCalledTimes(1)
    } finally {
      relayJournal.close()
    }
  }, 20_000)
})
