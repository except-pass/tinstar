import { afterEach, describe, expect, it, vi } from 'vitest'
import { Ajv2020 } from 'ajv/dist/2020'
import addFormats from 'ajv-formats'
import { randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { eventerWaitComparisonReportSchema, type EventerCondition } from '../../../shared/eventer'
import { waitLine } from '../../../shared/waitingForPolicy'
import { fixtureQueue, fixtureScene, fixtureSources } from '../../../../test-fixtures/reconciliation/scenes'
import { loadReconciliationConfig } from '../../reconciliation/config'
import { ReconciliationMcp, installToken } from '../../reconciliation/mcp'
import type { Observation } from '../../reconciliation/observation'
import type { WorkCard, WorkData } from '../../reconciliation/workReader'
import { buildWorkerLinkReport } from '../../reconciliation/workerLinkReport'
import { runEventerCli } from '../cli'
import { EventerService } from '../service'

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')

const T0 = Date.parse('2026-10-15T14:00:00Z')
const iso = (ms: number) => new Date(ms).toISOString()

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

function jiraCard(opts: {
  issueId: string
  key: string
  title?: string
  status?: string
  waitType?: 'Actor' | 'Event' | 'Work' | null
  waitId?: string | null
  waitText?: string | null
  owner?: string | null
  nextCheckIn?: string | null
  archived?: boolean
}): WorkCard {
  const waitType = opts.waitType === undefined ? 'Event' : opts.waitType
  return {
    id: `jira:demo.atlassian.invalid:10001:${opts.issueId}`,
    url: `https://demo.atlassian.invalid/browse/${opts.key}`,
    last_edited_time: iso(T0),
    archived: opts.archived ?? false,
    in_trash: false,
    source: {
      provider: 'jira',
      instanceId: 'https://demo.atlassian.invalid',
      collectionId: '10001',
      itemId: opts.issueId,
      displayKey: opts.key,
      synthetic: false,
    },
    properties: {
      Name: { id: 'summary', type: 'title', value: opts.title ?? `Task ${opts.key}`, hasMore: false },
      Status: { id: 'status', type: 'status', value: opts.status ?? 'Waiting For', hasMore: false },
      Project: { id: 'project', type: 'select', value: 'Field Controller', hasMore: false },
      Owner: { id: 'owner', type: 'select', value: opts.owner === undefined ? 'mate-alpha' : opts.owner, hasMore: false },
      'Waiting For': { id: 'wait', type: 'rich_text', value: opts.waitText ?? null, hasMore: false },
      'Waiting For Type': { id: 'wait_type', type: 'select', value: waitType, hasMore: false },
      'Waiting For ID': { id: 'wait_id', type: 'rich_text', value: opts.waitId ?? null, hasMore: false },
      'Next check-in': {
        id: 'next_check_in',
        type: 'date',
        value: opts.nextCheckIn === undefined
          ? { start: '2026-10-18T14:00:00Z', end: null, time_zone: null }
          : opts.nextCheckIn ? { start: opts.nextCheckIn, end: null, time_zone: null } : null,
        hasMore: false,
      },
    },
  }
}

function boardObservation(
  cards: WorkCard[],
  opts: {
    status?: Observation<WorkData>['status']
    coverage?: Observation<WorkData>['coverage']
    hasMore?: boolean
    observedAt?: string | null
    expiresAt?: string | null
    error?: string | null
  } = {},
): Observation<WorkData> {
  const status = opts.status ?? 'fresh'
  const coverage = opts.coverage ?? 'complete'
  const observedAt = opts.observedAt === undefined ? iso(T0) : opts.observedAt
  const expiresAt = opts.expiresAt === undefined ? iso(T0 + 120_000) : opts.expiresAt
  const hasMore = opts.hasMore ?? false
  const error = opts.error ?? null
  const data: WorkData | null = status === 'unknown' && error && cards.length === 0
    ? null
    : {
        dataSourceId: 'jira:demo.atlassian.invalid:10001',
        schema: {},
        cards,
        hasMore,
        truncatedRelations: [],
        missingSchemaProperties: [],
        scope: 'Configured Jira project',
      }
  return {
    status,
    coverage,
    observedAt,
    attemptedAt: iso(T0),
    expiresAt,
    error,
    data,
    sources: [{
      source: 'jira',
      status,
      coverage,
      observedAt,
      attemptedAt: iso(T0),
      expiresAt,
      error,
      hasMore,
    }],
  }
}

async function setupHarness() {
  const root = mkdtempSync(join(tmpdir(), 'eventer-wait-report-'))
  dirs.push(root)
  const mcpToken = installToken(root)
  const mateAlphaHome = join(root, 'mates', 'mate-alpha')
  writeFileSync(join(root, 'config.json'), JSON.stringify({
    ask: { ownerLogins: ['owner@example.test'], bridgeToken: randomBytes(32).toString('hex') },
    mcp: {
      mateLabels: ['mate-alpha'],
      operatorLabels: ['operator-main'],
    },
    reconciliation: {
      eventer: {
        journalPath: join(root, 'journal.sqlite'),
        relayName: 'demo-relay',
        retention: { maxEvents: 100, maxDeltas: 500, maxAgeMs: null, processedRetentionMs: null, closedWatchRetentionMs: null },
        targets: [{ target_id: 'target:mate:mate-alpha', kind: 'mate', mate: 'mate-alpha', home: mateAlphaHome }],
      },
    },
  }))

  let nowMs = T0
  const loaded = loadReconciliationConfig(root)
  const eventer = new EventerService(loaded.eventer!, { configRoot: root, now: () => nowMs })
  const mcp = new ReconciliationMcp({
    scene: async () => fixtureScene(),
    card: async () => ({ outcome: 'available' }),
    queue: async () => fixtureQueue(),
    workerLinkReport: async () => buildWorkerLinkReport(fixtureSources()),
    authorizePulls: async req => req?.headers['tailscale-user-login'] === 'owner@example.test',
  }, root, undefined, undefined, () => new Date(nowMs), eventer)

  const server = createServer(async (req, res) => {
    if (await eventer.handleHttp(req, res, { authorizePulls: async r => r?.headers['tailscale-user-login'] === 'owner@example.test', root })) return
    if (await mcp.handle(req, res)) return
    res.writeHead(404)
    res.end('Not found')
  })
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`

  const connectMcp = async (headers: Record<string, string> = {}) => {
    const client = new Client({ name: 'wait-report-test', version: '1' })
    clients.push(client)
    await client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/api/reconciliation/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${mcpToken}`, ...headers } },
    }))
    return client
  }

  return {
    root,
    mcpToken,
    baseUrl,
    eventer,
    connectMcp,
    advanceMs: (ms: number) => { nowMs += ms },
  }
}

describe('Eventer read-only waiting card comparison report', () => {
  it('compares every waiting card once with registrations, manual exceptions, proposals, freshness, and zero mutations', async () => {
    const harness = await setupHarness()
    const { eventer, root } = harness
    const { store } = eventer
    const topic = 'tinstar.state.guardian.bench'
    const nextCheck = iso(T0 + 3600_000)
    const owner = 'mate-alpha'
    const targetId = 'target:mate:mate-alpha'
    const blocker = { type: 'Event' as const, target: topic, unblocks_when: 'Device online' }
    const card = (key: string, options: Partial<Parameters<typeof jiraCard>[0]> = {}) =>
      jiraCard({ issueId: key, key, waitId: topic, waitText: blocker.unblocks_when, nextCheckIn: nextCheck, ...options })
    const register = (key: string, operation: string, stage = 'armed', condition: EventerCondition = {
      type: 'current_state', topic, filters: [{ field: 'online', op: 'eq', value: true }],
    }) => {
      store.writeCardWaitIntent({
        operation_id: operation, jira_actor: owner, card_id: card(key).id, issue_id: key, card_key: key,
        expected_from_status: 'In Progress', expected_owner: owner, pre_wait_generation: null,
        blocker: { ...blocker, target: key === 'paused' ? 'bench-events' : topic }, next_check_in: nextCheck, label: 'Bench wait',
        condition,
        lifetime: { kind: 'once_with_deadline', deadline_at: nextCheck, notify_on_timeout: true },
        action: { kind: 'wake_me', target_id: targetId, message: 'Device online' },
        caller: { id: owner, kind: 'mate', verification: 'proven' },
        target: { recipient: { target_id: targetId, kind: 'mate', mate: owner, home: join(root, 'mates', owner), display_name: owner } },
        waiting_on: { kind: 'event', label: topic, id: topic },
      })
      if (stage === 'pending') return
      store.registerPendingCardWaitListener(operation)
      if (stage === 'failed') {
        store.failCardWaitIntent(operation, 'Card changed before arming')
        return
      }
      store.markCardWaitWritten(operation, 'generation-' + operation, key)
      return store.armCardWaitListener(operation).listener
    }

    // Stored before revision checks were introduced, with no typed marker on the card.
    const token = 'a'.repeat(64)
    const legacyWorkflow = register('workflow', 'workflow', 'armed', {
      type: 'current_state', topic: `tinstar.coordinator.workflow.${token}.${token}.${token}`,
      filters: [{ field: 'revision', op: 'eq', value: 'b'.repeat(40) }],
    })!
    const legacyRelease = register('release', 'release', 'armed', {
      type: 'current_state', topic: 'tinstar.state.release.cmsandbox.prod',
      filters: [{ field: 'publishedRevision', op: 'eq', value: 'b'.repeat(40) }],
    })!
    const old = register('replaced', 'previous')!
    const current = register('replaced', 'current')!
    expect(store.getListener(old.listener_id)?.status).toBe('cancelled')
    register('ended', 'earlier-failure', 'failed')
    harness.advanceMs(1)
    const unobserved = { type: 'current_state' as const, topic: 'tinstar.state.guardian.other',
      filters: [{ field: 'online', op: 'eq' as const, value: true }] }
    const ended = register('ended', 'ended', 'armed', unobserved)!
    store.retireCardWaitListeners(card('ended').id, 'Wait ended')
    expect(store.getListener(ended.listener_id)?.status).toBe('cancelled')
    register('changed', 'changed')
    const paused = register('paused', 'paused', 'armed', { type: 'next_occurrence', family: 'guardian', filters: [] })!
    store.pauseListener(paused.listener_id, paused.caller)
    register('pending', 'pending', 'pending')
    register('failed', 'earlier-success')
    store.retireCardWaitListeners(card('failed').id, 'Wait ended')
    harness.advanceMs(1)
    register('failed', 'failed', 'failed', unobserved)
    store.recordManualWaitException({
      operation_id: 'manual', card_id: card('manual').id, card_key: 'manual',
      wait_generation: 'manual-generation', blocker, condition: 'Device online',
      reason: 'Manual check required', owner, next_check_in: '2026-10-18',
      recorded_by: owner, recorded_at: iso(T0), active: true,
    })

    const marker = 'tinstar-wait-v1 {"field":"online","equals":true}'
    const waiting = [
      card('workflow'), card('release'),
      card('replaced'), card('ended'), card('manual'), card('paused', { waitId: 'bench-events' }), card('pending'), card('failed'),
      card('proposal', { waitText: waitLine({ type: 'Event', id: topic, dependency: topic, unblocks_when: marker }) }),
      card('changed', { waitText: 'A different wait on the same device' }),
      card('unregistered', { waitText: 'Wait for approval' }),
      card('malformed', { waitText: 'tinstar-wait-v1 {not-json}' }),
      card('actor', { waitType: 'Actor', waitId: 'reviewer', waitText: 'Review complete', owner: 'mate-beta' }),
      card('work', { waitType: 'Work', waitId: 'dependency', waitText: 'Dependency complete' }),
    ]
    eventer.syncBoardObservation(boardObservation([...waiting, card('active', { status: 'In Progress' })]))
    store.ingestState({
      kind: 'state', event_id: 'observation', source_id: 'guardian:bench', environment: 'fixture',
      family: 'guardian', topic, subject: { type: 'resource', id: 'bench' }, observed_at: iso(T0),
      fresh_until: iso(T0 + 30_000), revision: null, freshness: 'fresh', state: { online: false },
      summary: 'Offline', evidence_pointer: null,
    })
    const adapter = {
      readPreWaitCard: vi.fn(), isOwnerAnotherHome: vi.fn(), writeConditionalBlockWait: vi.fn(),
      readBackCardWait: vi.fn(), recheckCardWait: vi.fn(), resolveCardWait: vi.fn(),
    }
    eventer.setCardWaitAdapter(adapter)
    const deliver = vi.spyOn(eventer.dispatcher, 'deliverOne')
    const registerListener = vi.spyOn(store, 'registerPendingCardWaitListener')
    const before = store.getSnapshot()
    const db = new DatabaseSync(store.dbPath, { readOnly: true })
    const version = () => db.prepare('PRAGMA data_version').get()
    const previousVersion = version()

    // MCP events tool works read-only without caller auth key and passes Draft 2020-12 schema check.
    const mcpClient = await harness.connectMcp({ 'X-Tinstar-Caller': 'mate-alpha' })
    const tools = await mcpClient.listTools()
    const eventsTool = tools.tools.find(t => t.name === 'events')!
    const ajv = new Ajv2020({ strict: false, allErrors: true })
    addFormats(ajv)
    expect(ajv.validateSchema(eventsTool.inputSchema)).toBe(true)

    const mcpRes = JSON.parse((await mcpClient.callTool({ name: 'events', arguments: { action: 'wait_report' } }) as { content: Array<{ text: string }> }).content[0]!.text)
    expect(mcpRes.ok).toBe(true)
    const report = eventerWaitComparisonReportSchema.parse({
      schema: mcpRes.schema,
      read_only: mcpRes.read_only,
      generated_at: mcpRes.generated_at,
      board_coverage: mcpRes.board_coverage,
      summary: mcpRes.summary,
      cards: mcpRes.cards,
    })

    // CLI and HTTP parity
    const cliLines: string[] = []
    expect(await runEventerCli(['events', 'wait_report', '--config-root', harness.root], {
      stdout: line => cliLines.push(line),
    })).toBe(0)
    const cliReport = JSON.parse(cliLines.join('\n'))
    const httpRes = await fetch(`${harness.baseUrl}/api/reconciliation/eventer/wait-report?owner=mate-beta`, {
      headers: { Authorization: `Bearer ${harness.mcpToken}` },
    })
    expect(httpRes.status).toBe(200)
    const httpJson = await httpRes.json() as { ok: boolean; data: unknown }
    expect(httpJson.ok).toBe(true)
    expect(httpJson.data).toEqual(report)
    // The standalone CLI uses the wall clock, so compare identities and registrations separately.
    const identities = report.cards.map(c => [c.wait.card_id, c.registration_state])
    expect(cliReport.cards.map((c: typeof report.cards[number]) => [c.wait.card_id, c.registration_state])).toEqual(identities)
    expect(version()).toEqual(previousVersion)
    db.close()
    expect(store.getSnapshot()).toEqual(before)
    for (const method of Object.values(adapter)) expect(method).not.toHaveBeenCalled()
    expect(registerListener).not.toHaveBeenCalled()
    expect(deliver).not.toHaveBeenCalled()

    expect(report.cards.map(c => c.wait.card_id).sort()).toEqual(waiting.map(c => c.id).sort())
    expect(report.summary).toEqual({
      total_waiting_cards: waiting.length, registered_count: 1, manual_exception_count: 1,
      paused_count: 1, pending_count: 1, failed_count: 3, unregistered_count: 7,
      needs_person_count: waiting.length - 1, with_proposal_count: 1,
    })
    const byKey = new Map(report.cards.map(c => [c.wait.card_key, c]))
    for (const entry of report.cards) {
      if (entry.wait.card_key === 'replaced') continue
      expect(entry.proof_of_registration).toBeNull()
      expect(entry.needs_person_reason).toBeTruthy()
    }
    for (const [key, listener, reason] of [
      ['workflow', legacyWorkflow, /workflow.*token/], ['release', legacyRelease, /release.*status/],
    ] as const) {
      expect(byKey.get(key)).toMatchObject({
        registration_state: 'failed_registration', proof_of_registration: null,
        needs_person_reason: expect.stringMatching(reason),
      })
      expect(store.getListener(listener.listener_id)).toEqual(listener)
    }
    expect(byKey.get('replaced')).toMatchObject({
      type: 'Event', owner, wait: { wait_generation: 'generation-current' },
      source: { source_id: 'board:jira', health: 'ok', freshness: 'fresh' },
      event_sources: [{ source_id: 'guardian:bench', freshness: 'fresh', fresh_until: iso(T0 + 30_000) }],
      proposed_listener: null, registration_state: 'registered',
      proof_of_registration: { listener_id: current.listener_id, status: 'armed', card_binding: current.card_binding },
      needs_person_reason: null,
    })
    expect(byKey.get('manual')).toMatchObject({
      registration_state: 'manual_exception',
      manual_exception: { operation_id: 'manual', reason: 'Manual check required', owner, next_check_in: '2026-10-18' },
    })
    for (const key of ['paused', 'pending', 'failed']) {
      expect(byKey.get(key)?.registration_state).toBe(key + '_registration')
    }
    expect(byKey.get('ended')?.registration_state).toBe('unregistered')
    expect(byKey.get('ended')?.needs_person_reason).toContain('cancelled')
    expect(byKey.get('changed')?.registration_state).toBe('unregistered')
    expect(byKey.get('proposal')).toMatchObject({
      registration_state: 'unregistered',
      condition: { typed: { topic, field: 'online', equals: true }, parse_error: null },
      proposed_listener: {
        status: 'proposal', family: 'guardian',
        condition: { type: 'current_state', topic, filters: [{ field: 'online', op: 'eq', value: true }] },
        action: { kind: 'wake_me' },
      },
    })
    expect(byKey.get('unregistered')).toMatchObject({
      registration_state: 'unregistered', condition: { typed: null, parse_error: null }, proposed_listener: null,
    })
    expect(byKey.get('malformed')!.condition.parse_error).toBeTruthy()
    expect(byKey.get('malformed')!.proposed_listener).toBeNull()
    expect(byKey.get('actor')).toMatchObject({ type: 'Actor', owner: 'mate-beta', proposed_listener: null })
    expect(byKey.get('work')).toMatchObject({ type: 'Work', proposed_listener: null })
    expect(report.board_coverage.status).toBe('complete')

    for (const key of ['ended', 'failed']) {
      expect(byKey.get(key)?.event_sources).toMatchObject([{ source_id: unobserved.topic, freshness: 'missing' }])
    }
    for (const filter of [{ card_id: 'actor' }, { wait_type: 'Actor' }, { owner: 'mate-beta' }, { registration_state: 'registered' }]) {
      expect(eventer.eventsTool({ action: 'wait_report', ...filter }).ok).toBe(false)
    }

    for (const phase of ['intent_written', 'listener_pending', 'card_written']) {
      if (phase === 'listener_pending') store.registerPendingCardWaitListener('pending')
      if (phase === 'card_written') store.markCardWaitWritten('pending', 'generation-pending', 'pending')
      const comparison = eventer.waitComparisonReport()
      expect(comparison.summary).toMatchObject({ pending_count: 1, paused_count: 1 })
      expect(comparison.cards.find(c => c.wait.card_key === 'pending')).toMatchObject({
        registration_state: 'pending_registration',
        wait: { wait_generation: phase === 'card_written' ? 'generation-pending' : null },
        needs_person_reason: expect.stringContaining(phase),
      })
      expect(comparison.cards.find(c => c.wait.card_key === 'pending')?.needs_person_reason).toContain('repeat the operation')
      expect(comparison.cards.find(c => c.wait.card_key === 'paused')).toMatchObject({
        registration_state: 'paused_registration', wait: { wait_generation: 'generation-paused' },
      })
    }

    // Aging past fresh_until updates reported source health and card freshness without mutating SQLite.
    harness.advanceMs(35_000)
    const stale = eventer.waitComparisonReport()
    for (const key of ['proposal', 'paused']) {
      const entry = stale.cards.find(c => c.wait.card_key === key)!
      expect(entry.source.freshness).toBe('fresh')
      expect(entry.event_sources).toMatchObject([{
        source_id: 'guardian:bench', freshness: 'stale', health: 'stale', reason: 'The source has not reported in time',
      }])
    }
    // A future sample preserves the last source deadline. Refresh it first
    // so this case isolates clock skew from the expired source above.
    store.ingestState({
      kind: 'state', event_id: 'refresh', source_id: 'guardian:bench', environment: 'fixture',
      family: 'guardian', topic, subject: { type: 'resource', id: 'bench' }, observed_at: iso(T0 + 35_000),
      fresh_until: iso(T0 + 60_000), revision: null, freshness: 'fresh', state: { online: false },
      summary: 'Offline', evidence_pointer: null,
    })
    store.ingestState({
      kind: 'state', event_id: 'future', source_id: 'guardian:bench', environment: 'fixture',
      family: 'guardian', topic, subject: { type: 'resource', id: 'bench' }, observed_at: iso(T0 + 50_000),
      fresh_until: iso(T0 + 60_000), revision: null, freshness: 'fresh', state: { online: false },
      summary: 'Offline', evidence_pointer: null,
    })
    const future = eventer.waitComparisonReport()
    for (const key of ['proposal', 'paused']) {
      expect(future.cards.find(c => c.wait.card_key === key)?.event_sources).toMatchObject([{
        freshness: key === 'paused' ? 'stale' : 'unknown',
        health: 'stale', reason: 'The source has not reported in time',
      }])
    }
    harness.advanceMs(115_000)
    const agedReport = harness.eventer.waitComparisonReport()
    expect(agedReport.board_coverage.status).toBe('unknown')
    expect(agedReport.cards[0]!.source).toMatchObject({ health: 'stale', freshness: 'stale' })

    for (const freshness of ['missing', 'expired', 'unknown', 'stale'] as const) {
      store.ingestState({
        kind: 'state', event_id: freshness, source_id: 'guardian:bench', environment: 'fixture',
        family: 'guardian', topic, subject: { type: 'resource', id: 'bench' }, observed_at: iso(T0 + 140_000),
        fresh_until: iso(T0 + 150_000), revision: null, freshness, state: null,
        summary: 'No current reading', evidence_pointer: null,
      })
      const comparison = eventer.waitComparisonReport()
      const health = freshness === 'missing' ? 'unavailable' : freshness === 'stale' ? 'stale' : 'unknown'
      const reason = `State ${topic} is ${freshness}`
      expect(comparison.cards.find(c => c.wait.card_key === 'proposal')?.event_sources)
        .toMatchObject([{ health, freshness, reason }])
      expect(comparison.cards.find(c => c.wait.card_key === 'paused')?.event_sources)
        .toMatchObject([{ health, freshness: health === 'stale' ? 'stale' : 'unknown', reason }])
    }

    harness.eventer.stop()
  })

  it('reports a future reading as unknown while the source is still healthy', async () => {
    const { eventer } = await setupHarness()
    const topic = 'tinstar.state.guardian.clock'
    eventer.syncBoardObservation(boardObservation([jiraCard({
      issueId: 'clock', key: 'clock', waitId: topic, waitText: 'tinstar-wait-v1 {"field":"online","equals":true}',
    })]))
    for (const offset of [0, 10_000]) {
      eventer.store.ingestState({
        kind: 'state', event_id: `clock-${offset}`, source_id: 'guardian:clock', environment: 'fixture',
        family: 'guardian', topic, subject: { type: 'resource', id: 'clock' }, observed_at: iso(T0 + offset),
        fresh_until: iso(T0 + 30_000), revision: null, freshness: 'fresh', state: { online: false },
        summary: 'Offline', evidence_pointer: null,
      })
    }
    expect(eventer.waitComparisonReport().cards[0]!.event_sources).toMatchObject([{
      freshness: 'unknown', health: 'unknown', reason: expect.stringMatching(/future/),
    }])
    eventer.stop()
  })

  it('keeps special revision markers visible without proposing literal comparisons', async () => {
    const { eventer } = await setupHarness()
    const token = 'a'.repeat(64)
    const marker = (key: string, waitId: string, field: string) => jiraCard({
      issueId: key, key, waitId, waitText: 'tinstar-wait-v1 ' + JSON.stringify({ field, equals: 'b'.repeat(40) }),
    })
    eventer.syncBoardObservation(boardObservation([
      marker('workflow', `tinstar.coordinator.workflow.${token}.${token}.${token}`, 'revision'),
      marker('release', 'tinstar.state.release.cmsandbox.prod', 'publishedRevision'),
      marker('metadata', 'tinstar.state.guardian.bench', 'topic'),
    ]))
    const report = eventer.waitComparisonReport()
    for (const key of ['workflow', 'release']) {
      const entry = report.cards.find(c => c.wait.card_key === key)!
      expect(entry.condition.typed).toBeTruthy()
      expect(entry.proposed_listener).toBeNull()
      expect(entry.needs_person_reason).toContain(key)
      expect(entry.event_sources).toMatchObject([{ source_id: entry.condition.target_id, freshness: 'missing' }])
    }
    expect(report.cards.find(c => c.wait.card_key === 'metadata')?.proposed_listener?.condition)
      .toMatchObject({ filters: [{ field: 'state.topic' }] })
    eventer.stop()
  })

  it('does not create a missing database or migrate an older schema from the CLI', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wait-report-'))
    dirs.push(root)
    writeFileSync(join(root, 'config.json'), JSON.stringify({ reconciliation: { eventer: {} } }))
    const path = join(root, 'eventer.sqlite')
    const read = () => runEventerCli(['events', 'wait_report'], { root, stdout: () => {} })
    expect(await read()).toBe(1)
    expect(existsSync(path)).toBe(false)
    const db = new DatabaseSync(path)
    db.exec('CREATE TABLE existing (id INTEGER)')
    expect(await read()).toBe(1)
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all()).toEqual([{ name: 'existing' }])
    db.close()
  })
})
