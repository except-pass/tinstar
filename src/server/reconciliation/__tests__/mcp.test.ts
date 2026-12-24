import { afterEach, describe, expect, it, vi } from 'vitest'
import { createServer, IncomingMessage, ServerResponse, type Server } from 'node:http'
import { Socket } from 'node:net'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { ReconciliationMcp, attachmentClientAddress, privatePeer } from '../mcp'
import { log } from '../../logger'
import { JiraAttachmentNotFoundError, JiraAttachmentTooLargeError } from '../jiraWork'
import { jiraWorkIdSchema } from '../jiraWorkRules'
import { fixtureScene, fixtureSources, fixtureQueue } from '../../../../test-fixtures/reconciliation/scenes'
import { buildQueue } from '../queue'
import { buildWorkerLinkReport } from '../workerLinkReport'
import { queueSignals } from '../queueInputs'
import { applyPresentationAction, initialPresentation } from '../../../shared/reconciliationPresentation'
import { presentationTargets } from '../../../shared/presentationObservation'
import { seedOriginAllowlist } from '../../api/originAllowlist'
import { CockpitFleet } from '../../fleet/cockpit'
import { AskApi } from '../../ask/routes'
let root = '', server: Server | undefined, client: Client | undefined
const parse = (value: unknown) => JSON.parse((value as { content: Array<{ text: string }> }).content[0]!.text)
afterEach(async () => { await client?.close(); await new Promise<void>(resolve => server ? server.close(() => resolve()) : resolve()); if (root) await rm(root, { recursive: true, force: true }) })
// Real MCP client over loopback. Handshake and tool calls exceed 5s beside another suite.
describe('authenticated real MCP transport', () => {
  it('authenticates watchdog delivery and uses one coordinator bridge note per occurrence across a move and restart', async () => {
    root = await mkdtemp(join(tmpdir(), 'tinstar-watchdog-mcp-'))
    vi.stubEnv('TINSTAR_CONFIG_HOME', root)
    try {
      const main = join(root, 'original-main'), movedMain = join(root, 'moved-main')
      const mate = join(root, 'fm-team-a'), other = join(root, 'fm-team-b')
      const inferredMain = join(root, 'fm-main')
      const configure = (coordinator?: string, legacyHomes = [inferredMain]) => writeFile(join(root, 'config.json'), JSON.stringify({
        mcp: { watchdogLabel: 'watchdog' },
        firstmate: { homes: legacyHomes },
        reconciliation: { fleet: [...(coordinator ? [{ home: coordinator, label: 'Main' }] : []), { home: mate }, { home: other, label: 'Team B' }] },
      }))
      await configure(main)
      let fleet = new CockpitFleet()
      const bridgeToken = 'fixture-bridge-token-with-enough-characters'
      const asks = new AskApi({ scene: async () => { throw new Error('Unexpected scene read from inbox bridge') } }, root,
        async () => ({ ownerLogins: ['example'], bridgeToken }))
      asks.watchdogFindings = fleet
      const mcp = new ReconciliationMcp({
        scene: async () => fixtureScene(), queue: async () => fixtureQueue(),
        card: async () => ({}), workerLinkReport: async () => buildWorkerLinkReport(fixtureSources()),
        searchWork: async () => ({ records: [], workers: [], total: 0, worker_total: 0, next_offset: null }),
      }, root, undefined, (note, caller) => fleet.deliverWatchdogFinding(note, caller))
      server = createServer(async (req, res) => { if (!await mcp.handle(req, res)) await asks.handle(req, res) })
      await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve))
      const port = (server.address() as { port: number }).port
      const url = new URL(`http://127.0.0.1:${port}/api/reconciliation/mcp`)
      const bridgeUrl = new URL('/api/ask/bridge', url)
      const bridge = (update?: unknown) => fetch(bridgeUrl, {
        method: update ? 'POST' : 'GET',
        headers: { Authorization: `Bearer ${bridgeToken}`, 'Content-Type': 'application/json', 'X-Tinstar-Puller-Version': '6.0.1' },
        ...(update ? { body: JSON.stringify(update) } : {}),
      })
      const readPending = async () => ((await (await bridge()).json()).data.pending) as { request_id: string; inbox_request_id: string; body: string }[]
      const note = { finding_key: 'waiting:example', first_seen_at: 100, worker_homes: [join(root, 'removed')], owner: 'tEaM-A', subject: 'Example finding', body: 'Card: Example https://tracker.example.invalid/example\nReview the next check-in.' }
      const tool = 'deliver_watchdog_finding'
      const denied = await fetch(url, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: note } }),
      })
      expect(denied.status).toBe(401)
      expect(await readPending()).toEqual([])
      const token = (await readFile(join(root, 'mcp-token'), 'utf8')).trim()
      const connect = async (caller?: string) => {
        client = new Client({ name: 'watchdog-test', version: '1' })
        await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: {
          Authorization: `Bearer ${token}`, ...(caller ? { 'X-Tinstar-Caller': caller } : {}),
        } } }))
      }
      for (const caller of [undefined, 'another-caller']) {
        await connect(caller)
        expect((await client!.listTools()).tools.map(entry => entry.name)).not.toContain(tool)
        const deniedCall = await client!.callTool({ name: tool, arguments: note }).catch(() => ({ isError: true }))
        expect(deniedCall.isError).toBe(true)
        expect(await readPending()).toEqual([])
        await client!.close()
      }
      await connect('watchdog')
      expect((await client!.listTools()).tools.map(entry => entry.name)).toContain(tool)
      const deliver = async (args: Record<string, unknown>) => parse(await client!.callTool({ name: tool, arguments: args }))
      const search = parse(await client!.callTool({ name: 'search_work', arguments: {} }))
      expect(search.routing_homes).toContainEqual({ home: inferredMain, label: 'main', coordinator: false })
      expect(search.routing_homes).toContainEqual({ home: main, label: 'Main', coordinator: true })
      const pending = { saved: false, error: null, home: null, pending: true }
      expect(await deliver(note)).toEqual(pending)
      const original = await readPending()
      expect(original).toEqual([{ request_id: expect.any(String), inbox_request_id: expect.any(String), body: `watchdog:\nOwning home: team-a\nExample finding\n\n${note.body}` }])
      expect(await fleet.messages()).toEqual([])
      expect((await fetch(bridgeUrl)).status).toBe(401)
      const probe = await fetch(bridgeUrl, { headers: { Authorization: `Bearer ${bridgeToken}`, 'X-Tinstar-Synthetic-Check': '1' } })
      expect((await probe.json()).data.pending).toEqual([])

      await configure(movedMain)
      fleet = new CockpitFleet()
      asks.watchdogFindings = fleet
      const reassigned = { ...note, owner: 'Unknown', body: 'New wording.' }
      expect(await deliver(reassigned)).toEqual(pending)
      expect(await readPending()).toEqual(original)
      const request = original[0]!
      const update = { request_id: request.request_id, note: {
        schema: 'fm-inbox-note.v1', outcome: 'created', id: 'example-note', request_id: request.inbox_request_id,
        saved: true, announced: false, acknowledged: false,
      } }
      expect((await bridge({ request_id: request.request_id, error: 'capture-failed' })).status).toBe(200)
      expect((await bridge({ ...update, note: { ...update.note, request_id: 'unrelated' } })).status).toBe(409)
      expect(await readPending()).toEqual(original)
      expect((await bridge({ ...update, error: 'wake-failed' })).status).toBe(200)
      expect(await readPending()).toEqual([])
      expect(await deliver(reassigned)).toEqual({ saved: true, error: null, home: movedMain })
      expect((await bridge(update)).status).toBe(200)
      expect(await readPending()).toEqual([])

      expect(await deliver({ ...reassigned, first_seen_at: 200 })).toEqual(pending)
      expect(await deliver({ ...note, finding_key: 'waiting:preferred', worker_homes: [mate, other], owner: other })).toEqual(pending)
      expect(await deliver({ ...note, finding_key: 'waiting:linked', worker_homes: [mate], owner: other })).toEqual(pending)
      const labelCall = await client!.callTool({ name: tool, arguments: { ...note, worker_homes: ['team-a'] } })
      expect(labelCall.isError).toBe(true)
      const queued = await readPending()
      expect(queued).toHaveLength(3)
      expect(queued[0]!.request_id).not.toBe(request.request_id)
      expect(queued.map(entry => entry.body.split('\n')[1])).toEqual(['Owning home: Main', 'Owning home: Team B', 'Owning home: team-a'])
      expect(await fleet.messages()).toEqual([])

      const fallback = { ...reassigned, first_seen_at: 300 }
      await configure(undefined, [inferredMain, join(root, 'another-host', 'fm-main')])
      expect(await deliver(fallback)).toEqual({
        saved: false, error: 'Main coordinator home is not configured or is ambiguous', home: null,
      })
      expect(await readPending()).toEqual([])
      await configure()
      expect(await deliver(fallback)).toEqual(pending)
      const fallbackRequest = (await readPending()).at(-1)!
      expect(fallbackRequest.body).toContain('Owning home: main')
      expect((await bridge({ request_id: fallbackRequest.request_id, note: {
        ...update.note, request_id: fallbackRequest.inbox_request_id,
      } })).status).toBe(200)
      fleet = new CockpitFleet()
      asks.watchdogFindings = fleet
      expect(await deliver(fallback)).toEqual({ saved: true, error: null, home: inferredMain })
      expect(await readPending()).toEqual(queued)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('uses private per-install auth and exposes only scoped reads/presentation', async () => {
    root = await mkdtemp(join(tmpdir(), 'tinstar-mcp-'))
    const scene = fixtureScene()
    const mcp = new ReconciliationMcp({ workerLinkReport: async () => buildWorkerLinkReport(fixtureSources()), scene: async () => scene, card: async () => ({ outcome: 'available', blocks: [] }), queue: async () => ({ outcome: 'queue-source-unavailable', message: 'Explicit unavailable source test' }) }, root)
    server = createServer((req, res) => { void mcp.handle(req, res) })
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port, base = `http://127.0.0.1:${port}`
    seedOriginAllowlist(port)
    const token = (await readFile(join(root, 'mcp-token'), 'utf8')).trim()
    expect((await stat(join(root, 'mcp-token'))).mode & 0o777).toBe(0o600)
    expect((await fetch(`${base}/api/reconciliation/mcp`, { method: 'POST' })).status).toBe(401)
    expect((await fetch(`${base}/api/reconciliation/ui`, { method: 'POST', headers: { 'X-Tinstar-UI': '1', Origin: 'https://evil.example' } })).status).toBe(403)
    expect((await fetch(`${base}/api/reconciliation/ui`, { method: 'POST' })).status).toBe(403)
    const identity = mcp.sessions.register(initialPresentation())
    client = new Client({ name: 'tinstar-test', version: '1' })
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/api/reconciliation/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }))
    expect((await client.listTools()).tools.map(t => t.name)).toEqual(['claim_next_card', 'claim_card', 'release_claim', 'not_for_me', 'get_prepared_submission_state', 'submit_prepared_decision', 'open_prepared_review_session', 'list_prepared_review_sessions', 'claim_next_prepared_decision', 'claim_prepared_decision', 'release_prepared_decision', 'publish_prepared_packet', 'session_probe', 'search_work', 'get_work', 'get_work_views', 'get_workflow_rules', 'submit_handoff', 'start_work', 'create_work', 'update_work', 'list_ui_sessions', 'get_scene', 'read_record', 'get_card_context', 'get_queue', 'get_worker_link_report', 'present_view', 'next_queue_item', 'get_command', 'list_prs', 'get_pr', 'get_release_status'])
    expect(parse(await client.callTool({ name: 'get_work_views', arguments: {} })).outcome).toBe('queue-source-unavailable')
    const sessions = parse(await client.callTool({ name: 'list_ui_sessions', arguments: {} }))
    expect(sessions.sessions[0].scene_id).toBe(identity.scene_id)
    expect(JSON.stringify(sessions)).not.toContain(identity.key)
    const second = mcp.sessions.register(initialPresentation())
    expect(parse(await client.callTool({ name: 'present_view', arguments: { command_id: 'ambiguous', expected_revision: 0, action: { type: 'clear-transient' } } })).outcome).toBe('ambiguous-session')
    expect(parse(await client.callTool({ name: 'get_scene', arguments: { session_code: second.session_code } })).scene_id).toBe(second.scene_id)
    const ui = (input: unknown) => fetch(`${base}/api/reconciliation/ui`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Tinstar-UI': '1' }, body: JSON.stringify(input) })
    expect((await ui({ type: 'designate', scene_id: second.scene_id, key: identity.key })).status).toBe(403)
    expect((await ui({ type: 'designate', scene_id: second.scene_id, key: second.key })).status).toBe(200)
    expect(parse(await client.callTool({ name: 'get_scene', arguments: {} })).scene_id).toBe(second.scene_id)
    const listed = parse(await client.callTool({ name: 'list_ui_sessions', arguments: {} }))
    expect(listed.targeting.scene_id).toBe(second.scene_id)
    expect(JSON.stringify(listed)).not.toContain(second.key)
    mcp.sessions.disconnect(second.scene_id)

    expect(parse(await client.callTool({ name: 'get_scene', arguments: { scene_id: identity.scene_id } })).state.arrangement).toBe('initiative')
    expect(parse(await client.callTool({ name: 'get_card_context', arguments: { scene_id: identity.scene_id, card_id: scene.cards[0]!.id } })).context.outcome).toBe('available')
    expect(parse(await client.callTool({ name: 'get_queue', arguments: { scene_id: identity.scene_id } })).outcome).toBe('queue-source-unavailable')
    expect(parse(await client.callTool({ name: 'get_worker_link_report', arguments: {} })).schema).toBe('tinstar.worker-link-report.v1')
    const reportUrl = `${base}/api/reconciliation/worker-links/report`
    expect((await fetch(reportUrl)).status).toBe(401)
    expect((await fetch(reportUrl, { headers: { Authorization: 'Bearer wrong' } })).status).toBe(401)
    const auth = { Authorization: `Bearer ${token}` }
    expect((await fetch(reportUrl, { method: 'POST', headers: auth })).status).toBe(405)
    expect((await fetch(reportUrl, { headers: { ...auth, Origin: 'https://evil.example' } })).status).toBe(403)
    const response = await fetch(reportUrl, { headers: auth })
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect((await response.json()).data.mode).toBe('report-only')
    const cli = fileURLToPath(new URL('../../../../scripts/worker-link-report.ts', import.meta.url))
    const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx', cli, '--server', base, '--config-home', root])
    expect(JSON.parse(stdout).schema).toBe('tinstar.worker-link-report.v1')
    const offline = await promisify(execFile)(process.execPath, ['--import', 'tsx', cli, '--config-home', root])
    const unknown = JSON.parse(offline.stdout)
    expect(unknown.homes).toEqual([])
    expect(unknown.coverage.absenceConclusions).toBe('suppressed')
    expect(unknown.findings.some((f: { detector: string }) => f.detector === 'unknown-coverage')).toBe(true)
    expect(stdout + offline.stdout).not.toContain(token)
    expect(parse(await client.callTool({ name: 'present_view', arguments: { scene_id: identity.scene_id, command_id: 'missing', expected_revision: 0, action: { type: 'focus', target: { kind: 'card', id: 'missing' } } } })).outcome).toBe('unknown-id')
    for (const name of ['present_view', 'next_queue_item']) {
      const args = { scene_id: identity.scene_id, command_id: `queue-${name}`, expected_revision: 0 }
      const action = name === 'present_view' ? { action: { type: 'navigate-queue', direction: 'next' } } : {}
      expect(parse(await client.callTool({ name, arguments: { ...args, ...action } })).outcome).toBe('queue-source-unavailable')
      expect(mcp.sessions.read(identity.scene_id).state).toEqual(initialPresentation())
    }
    const wrong = await fetch(`${base}/api/reconciliation/ui`, { method: 'POST', headers: { 'X-Tinstar-UI': '1' }, body: JSON.stringify({ type: 'disconnect', scene_id: identity.scene_id, key: 'wrong' }) })
    expect(wrong.status).toBe(403)
    mcp.sessions.disconnect(identity.scene_id)
    expect(parse(await client.callTool({ name: 'present_view', arguments: { scene_id: identity.scene_id, command_id: 'disconnected', expected_revision: 0, action: { type: 'set-arrangement', arrangement: 'machine' } } })).outcome).toBe('disconnected')
  })
  it.each(['present_view', 'next_queue_item'])('retains implicit %s retries on their original tab after designation changes', async name => {
    root = await mkdtemp(join(tmpdir(), 'tinstar-desk-mcp-'))
    const sources = fixtureSources(), home = sources.fleet[1]!, task = home.observation.data!.tasks[0]!
    task.queue = queueSignals({ hints: { open_decisions: [{ key: 'choose', verb: 'needs-decision', summary: 'Choose A or B' }] } }).queue
    home.observation.data!.backlog!.push({ id: 'choose', title: 'Choose A or B', state: 'held', kind: 'ship', repo: null,
      hold_reason: 'Choose A or B', hold_until: null, blocked_by: null, captain_actionable: true, pr_url: null, cardReferences: [],
      ...queueSignals({ hold_kind: 'captain', body_lines: ['Origin: linked-worker'] }) })
    const queue = buildQueue(sources), scene = fixtureScene(), original = JSON.stringify(queue)
    const mcp = new ReconciliationMcp({ workerLinkReport: async () => buildWorkerLinkReport(fixtureSources()), scene: async () => scene, card: async () => ({}), queue: async () => queue }, root)
    server = createServer((req, res) => { void mcp.handle(req, res) })
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    const token = (await readFile(join(root, 'mcp-token'), 'utf8')).trim()
    client = new Client({ name: 'desk-source-test', version: '1' })
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/api/reconciliation/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }))
    const state = initialPresentation(), identity = mcp.sessions.register(state)
    const read = parse(await client.callTool({ name: 'get_queue', arguments: { scene_id: identity.scene_id } }))
    const ready = read.items.find((item: { readiness: string }) => item.readiness === 'ready-now')
    expect(ready.sources.map((source: { request?: unknown }) => source.request)).toEqual(expect.arrayContaining([
      { home: home.source.home, taskId: task.id, id: 'choose', kind: 'decision' },
      { home: home.source.home, taskId: task.id, id: 'choose', kind: 'hold' },
    ]))
    expect(ready.sources.filter((source: { request?: unknown }) => source.request).every((source: { readiness: string; responseAnchor?: string }) => source.readiness === 'ready-now' && source.responseAnchor)).toBe(true)
    const second = mcp.sessions.register(state)
    mcp.sessions.designate(identity.scene_id)
    const args = { command_id: 'next-exact-sources', expected_revision: 0, ...(name === 'present_view' ? { action: { type: 'navigate-queue', direction: 'next' } } : {}) }
    const pending = client.callTool({ name, arguments: args })
    let commands = mcp.sessions.sync(identity.scene_id, state, [])
    for (let i = 0; i < 20 && !commands.length; i++) {
      await new Promise(resolve => setTimeout(resolve, 10))
      commands = mcp.sessions.sync(identity.scene_id, state, [])
    }
    expect(commands).toHaveLength(1)
    const applied = applyPresentationAction(state, commands[0]!.action, scene, Date.now(), queue)
    mcp.sessions.sync(identity.scene_id, applied.state, [{ scene_id: identity.scene_id, command_id: args.command_id, outcome: applied.outcome, state: applied.state, revision: applied.state.revision, applied_at: Date.now() }])
    expect(parse(await pending).outcome).toBe('applied')
    mcp.sessions.designate(second.scene_id)
    expect(parse(await client.callTool({ name, arguments: args }))).toMatchObject({ outcome: 'applied', scene_id: identity.scene_id, revision: 1 })
    expect(mcp.sessions.sync(second.scene_id, state, [])).toEqual([])
    expect(mcp.sessions.read(second.scene_id).state?.revision).toBe(0)
    expect(mcp.sessions.enqueue({ scene_id: second.scene_id, command_id: args.command_id, expected_revision: 0, ttl_ms: 8000, action: { type: 'navigate-queue', direction: 'next' } }, scene, queue).outcome).toBe('queued')
    expect(JSON.stringify(queue)).toBe(original)
  })
  it.each([
    ['present_view', 'queue'], ['present_view', 'scene'],
    ['next_queue_item', 'queue'], ['next_queue_item', 'scene'],
  ])('binds overlapping implicit %s retries before deferred %s reads', async (name, heldSource) => {
    root = await mkdtemp(join(tmpdir(), 'tinstar-inflight-mcp-'))
    const scene = fixtureScene(), queue = fixtureQueue(), state = initialPresentation()
    let release!: () => void, firstEntered!: () => void, secondEntered!: () => void, reads = 0
    const blocked = new Promise<void>(resolve => { release = resolve })
    const firstRead = new Promise<void>(resolve => { firstEntered = resolve })
    const secondRead = new Promise<void>(resolve => { secondEntered = resolve })
    const waitForRead = async () => {
      reads++
      if (reads === 1) firstEntered()
      if (reads === 2) secondEntered()
      await blocked
    }
    const mcp = new ReconciliationMcp({
      scene: async () => { if (heldSource === 'scene') await waitForRead(); return scene },
      queue: async () => { if (heldSource === 'queue') await waitForRead(); return queue },
      card: async () => ({}), workerLinkReport: async () => buildWorkerLinkReport(fixtureSources()),
    }, root)
    server = createServer((req, res) => { void mcp.handle(req, res) })
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    const token = (await readFile(join(root, 'mcp-token'), 'utf8')).trim()
    client = new Client({ name: 'inflight-retry-test', version: '1' })
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/api/reconciliation/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }))
    const a = mcp.sessions.register(state), b = mcp.sessions.register(state)
    mcp.sessions.designate(a.scene_id)
    const args = { command_id: 'overlapping', expected_revision: 0, ...(name === 'present_view' ? { action: { type: 'navigate-queue', direction: 'next' } } : {}) }
    const original = client.callTool({ name, arguments: args })
    await firstRead
    mcp.sessions.designate(b.scene_id)
    const retry = client.callTool({ name, arguments: args })
    await secondRead
    expect(mcp.sessions.sync(a.scene_id, state, [])).toEqual([])
    expect(mcp.sessions.sync(b.scene_id, state, [])).toEqual([])
    release()
    let commands = mcp.sessions.sync(a.scene_id, state, [])
    for (let i = 0; i < 100 && !commands.length; i++) {
      await new Promise(resolve => setTimeout(resolve, 10))
      commands = mcp.sessions.sync(a.scene_id, state, [])
    }
    expect(commands).toHaveLength(1)
    const applied = applyPresentationAction(state, commands[0]!.action, scene, Date.now(), queue)
    expect(applied.outcome).toBe('applied')
    mcp.sessions.sync(a.scene_id, applied.state, [{ scene_id: a.scene_id, command_id: args.command_id, outcome: 'applied', state: applied.state, revision: applied.state.revision, applied_at: Date.now() }])
    for (const response of await Promise.all([original, retry])) expect(parse(response)).toMatchObject({ outcome: 'applied', scene_id: a.scene_id, revision: 1 })
    expect(parse(await client.callTool({ name, arguments: { ...args, expected_revision: 1 } })).outcome).toBe('conflict')
    expect(mcp.sessions.sync(b.scene_id, state, [])).toEqual([])
    expect(mcp.sessions.result(b.scene_id, args.command_id).outcome).toBe('unknown-id')
    expect(mcp.sessions.read(b.scene_id).state?.revision).toBe(0)
  })
  it('accepts a full reveal acknowledgment and replay state through the real UI route', async () => {
    root = await mkdtemp(join(tmpdir(), 'tinstar-reveal-sync-'))
    const scene = fixtureScene(), template = scene.cards[0]!
    scene.cards = Array.from({ length: 4097 }, (_, index) => ({ ...template, id: index === 0 ? 'primary'.padEnd(2048, 'x') : index.toString(16).padStart(32, '0') }))
    const mcp = new ReconciliationMcp({ scene: async () => scene, card: async () => ({}), queue: async () => ({ outcome: 'queue-source-unavailable', message: 'unused' }), workerLinkReport: async () => buildWorkerLinkReport(fixtureSources()) }, root)
    server = createServer((req, res) => { void mcp.handle(req, res) })
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    const ui = async (input: unknown) => {
      const response = await fetch(`${base}/api/reconciliation/ui`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Tinstar-UI': '1' }, body: JSON.stringify(input) })
      expect(response.status).toBe(200)
      return (await response.json()).data
    }
    const state = initialPresentation(), identity = await ui({ type: 'register', state })
    const target = { kind: 'card' as const, id: scene.cards[0]!.id }
    const action = { type: 'reveal-search' as const, target, targets: scene.cards.slice(1).map(card => ({ kind: 'card' as const, id: card.id })) }
    const args = { scene_id: identity.scene_id, command_id: 'large-reveal', expected_revision: 0, action }
    expect(Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'present_view', arguments: args } }))).toBeLessThan(256 * 1024)
    client = new Client({ name: 'large-reveal-test', version: '1' })
    const token = (await readFile(join(root, 'mcp-token'), 'utf8')).trim()
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/api/reconciliation/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }))
    const pending = client.callTool({ name: 'present_view', arguments: args })
    let commands = mcp.sessions.sync(identity.scene_id, state, [])
    for (let i = 0; i < 100 && !commands.length; i++) {
      await new Promise(resolve => setTimeout(resolve, 10))
      commands = mcp.sessions.sync(identity.scene_id, state, [])
    }
    expect(commands).toHaveLength(1)
    const applied = applyPresentationAction(state, commands[0]!.action, scene)
    expect(applied.outcome).toBe('applied')
    expect(applied.state.searchFocus).toEqual(presentationTargets(action))
    const ids = presentationTargets(action).map(target => `${target.kind}:${target.id}`)
    const ack = { scene_id: identity.scene_id, command_id: args.command_id, outcome: 'applied', state: applied.state, revision: applied.state.revision, applied_at: Date.now(), delivery: { stage: 'not-visible', targets: ids, rendered_targets: ids, visible_targets: [], pending: true } }
    const payload = { type: 'sync', scene_id: identity.scene_id, key: identity.key, state: applied.state, acknowledgments: [ack], rendered_scene: { scene_generated_at: scene.generatedAt, scene_read_failed: false, selection: ids[0] } }
    expect(Buffer.byteLength(JSON.stringify(payload))).toBeGreaterThan(256 * 1024)
    expect((await ui(payload)).commands).toEqual([])
    expect(parse(await pending).outcome).toBe('applied')
    const replayState = { ...applied.state, flash: { ids, until: Date.now() + 4000, revealTargets: true } }
    await ui({ ...payload, state: replayState, acknowledgments: [{ ...ack, delivery: { stage: 'foreground-visible', targets: ids, rendered_targets: ids, visible_targets: ids, pending: false } }] })
    expect(mcp.sessions.read(identity.scene_id).state?.flash?.ids).toEqual(ids)
    expect(mcp.sessions.read(identity.scene_id).state?.revision).toBe(1)
    expect(mcp.sessions.result(identity.scene_id, args.command_id).delivery).toMatchObject({ stage: 'foreground-visible', visible_targets: ids, pending: false })
  })
  it('restricts peers to loopback and tailnet ranges', () => {
    for (const ip of ['127.0.0.1', '::1', '::ffff:127.0.0.1', '100.64.1.2', '100.127.2.1', 'fd7a:115c:a1e0::1']) expect(privatePeer(ip)).toBe(true)
    for (const ip of ['192.168.1.2', '8.8.8.8', '100.63.1.2', '100.128.2.1', '']) expect(privatePeer(ip)).toBe(false)
  })
}, 30_000)

describe('attachment read audit log', () => {
  it('logs one sanitized line per signed-in attachment request and never alters responses on log failure', async () => {
    root = await mkdtemp(join(tmpdir(), 'tinstar-att-audit-'))
    const cardId = 'jira:example.atlassian.net:10001:425'
    const secretContent = 'SECRET_ATTACHMENT_BODY_DO_NOT_LOG'
    const secretFilename = 'secret-report-name.txt'
    const sourceErrorText = 'UPSTREAM_JIRA_SECRET_ERROR_TEXT'
    const jiraWork = {
      cardIdSchema: jiraWorkIdSchema,
      listAttachments: async () => [{ id: '701', filename: secretFilename, mime_type: 'text/plain', size: secretContent.length }],
      readAttachmentContent: async (_cardId: string, attachmentId: string) => {
        if (attachmentId === '701') {
          return {
            attachment: { id: '701', filename: secretFilename, mime_type: 'text/plain', size: secretContent.length },
            content: Buffer.from(secretContent, 'utf8'),
          }
        }
        if (attachmentId === '702') throw new JiraAttachmentTooLargeError('too big')
        if (attachmentId === '703') throw Object.assign(new Error(sourceErrorText), { status: 403 })
        if (attachmentId === '704') throw Object.assign(new Error(sourceErrorText), { status: 500 })
        throw new JiraAttachmentNotFoundError('missing')
      },
    }
    const mcp = new ReconciliationMcp({
      jiraWork: jiraWork as never,
      authorizePulls: async req => req?.headers['tailscale-user-login'] === 'demo-owner',
      scene: async () => fixtureScene(),
      queue: async () => fixtureQueue(),
      card: async () => ({}),
      workerLinkReport: async () => buildWorkerLinkReport(fixtureSources()),
    }, root)

    server = createServer((req, res) => {
      void mcp.handle(req, res).then(handled => {
        if (!handled) { res.writeHead(404); res.end() }
      })
    })
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/reconciliation/attachments`
    const token = (await readFile(join(root, 'mcp-token'), 'utf8')).trim()
    const infoSpy = vi.spyOn(log, 'info').mockImplementation(() => {})

    try {
      // Unauthenticated request writes no audit log line
      expect((await fetch(`${base}?card_id=${encodeURIComponent(cardId)}`)).status).toBe(401)
      expect(infoSpy).not.toHaveBeenCalled()

      // Server-token list read
      const listRes = await fetch(`${base}?card_id=${encodeURIComponent(cardId)}`, {
        headers: { Authorization: `Bearer ${token}` },
      })
      expect(listRes.status).toBe(200)
      expect(infoSpy).toHaveBeenCalledTimes(1)
      expect(infoSpy.mock.calls[0]).toEqual([
        'reconciliation.attachments',
        'attachment_read',
        { card: cardId, attachment: 'list', address: '127.0.0.1', auth: 'server-token', result: 'served' },
      ])

      // Owner-session download with trusted loopback proxy X-Forwarded-For
      const dlRes = await fetch(`${base}?card_id=${encodeURIComponent(cardId)}&attachment_id=701`, {
        headers: { 'Tailscale-User-Login': 'demo-owner', 'X-Forwarded-For': '100.64.0.10' },
      })
      expect(dlRes.status).toBe(200)
      expect(await dlRes.text()).toBe(secretContent)
      expect(infoSpy).toHaveBeenCalledTimes(2)
      expect(infoSpy.mock.calls[1]).toEqual([
        'reconciliation.attachments',
        'attachment_read',
        { card: cardId, attachment: '701', address: '100.64.0.10', auth: 'owner-session', result: 'served' },
      ])

      // Outcome categories: not found, too large, refused (403, 405, 400), failed (502)
      expect((await fetch(`${base}?card_id=${encodeURIComponent(cardId)}&attachment_id=999`, { headers: { Authorization: `Bearer ${token}` } })).status).toBe(404)
      expect((await fetch(`${base}?card_id=${encodeURIComponent(cardId)}&attachment_id=702`, { headers: { Authorization: `Bearer ${token}` } })).status).toBe(413)
      expect((await fetch(`${base}?card_id=${encodeURIComponent(cardId)}&attachment_id=703`, { headers: { Authorization: `Bearer ${token}` } })).status).toBe(403)
      expect((await fetch(`${base}?card_id=${encodeURIComponent(cardId)}`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } })).status).toBe(405)
      expect((await fetch(`${base}?card_id=bad-card&attachment_id=abc`, { headers: { Authorization: `Bearer ${token}` } })).status).toBe(400)
      expect((await fetch(`${base}?card_id=${encodeURIComponent(cardId)}&attachment_id=704`, { headers: { Authorization: `Bearer ${token}` } })).status).toBe(502)

      expect(infoSpy.mock.calls.slice(2).map(call => call[2])).toEqual([
        { card: cardId, attachment: '999', address: '127.0.0.1', auth: 'server-token', result: 'not found' },
        { card: cardId, attachment: '702', address: '127.0.0.1', auth: 'server-token', result: 'too large' },
        { card: cardId, attachment: '703', address: '127.0.0.1', auth: 'server-token', result: 'refused' },
        { card: cardId, attachment: 'list', address: '127.0.0.1', auth: 'server-token', result: 'refused' },
        { card: 'invalid', attachment: 'invalid', address: '127.0.0.1', auth: 'server-token', result: 'refused' },
        { card: cardId, attachment: '704', address: '127.0.0.1', auth: 'server-token', result: 'failed' },
      ])

      const serialized = JSON.stringify(infoSpy.mock.calls)
      for (const forbidden of [secretContent, secretFilename, token, 'Bearer', sourceErrorText]) {
        expect(serialized).not.toContain(forbidden)
      }

      // Log write failure must never change the HTTP response
      infoSpy.mockImplementationOnce(() => { throw new Error('disk full') })
      const resilientRes = await fetch(`${base}?card_id=${encodeURIComponent(cardId)}&attachment_id=701`, {
        headers: { Authorization: `Bearer ${token}` },
      })
      expect(resilientRes.status).toBe(200)
      expect(await resilientRes.text()).toBe(secretContent)
    } finally {
      infoSpy.mockRestore()
    }
  })

  it('ignores spoofed or multi-hop X-Forwarded-For and handles unknown socket addresses', async () => {
    expect(attachmentClientAddress({ headers: { 'x-forwarded-for': '100.64.0.9' }, socket: { remoteAddress: '::ffff:127.0.0.1' } as Socket })).toBe('100.64.0.9')
    expect(attachmentClientAddress({ headers: { 'x-forwarded-for': '100.64.0.9, 10.0.0.1' }, socket: { remoteAddress: '127.0.0.1' } as Socket })).toBe('127.0.0.1')
    expect(attachmentClientAddress({ headers: { 'x-forwarded-for': 'not-an-ip' }, socket: { remoteAddress: '::1' } as Socket })).toBe('::1')
    expect(attachmentClientAddress({ headers: { 'x-forwarded-for': '100.99.99.99' }, socket: { remoteAddress: '100.64.0.5' } as Socket })).toBe('100.64.0.5')
    expect(attachmentClientAddress({ headers: {}, socket: {} as Socket })).toBe('unknown')

    root = await mkdtemp(join(tmpdir(), 'tinstar-att-peer-'))
    const mcp = new ReconciliationMcp({
      scene: async () => fixtureScene(),
      queue: async () => fixtureQueue(),
      card: async () => ({}),
      workerLinkReport: async () => buildWorkerLinkReport(fixtureSources()),
    }, root)
    const token = (await readFile(join(root, 'mcp-token'), 'utf8')).trim()
    const socket = new Socket()
    Object.defineProperty(socket, 'remoteAddress', { value: '100.64.0.5' })
    const req = new IncomingMessage(socket)
    req.method = 'GET'
    req.url = '/api/reconciliation/attachments?card_id=jira:example.atlassian.net:10001:425'
    req.headers = { authorization: `Bearer ${token}`, 'x-forwarded-for': '100.99.99.99' }
    const res = new ServerResponse(req)
    const infoSpy = vi.spyOn(log, 'info').mockImplementation(() => {})
    try {
      await mcp.handle(req, res)
      expect(res.statusCode).toBe(503)
      expect(infoSpy).toHaveBeenCalledWith('reconciliation.attachments', 'attachment_read', {
        card: 'jira:example.atlassian.net:10001:425',
        attachment: 'list',
        address: '100.64.0.5',
        auth: 'server-token',
        result: 'failed',
      })
    } finally {
      infoSpy.mockRestore()
    }
  })
})
