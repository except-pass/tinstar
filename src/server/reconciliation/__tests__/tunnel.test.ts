import { afterEach, expect, it, vi } from 'vitest'
import { Ajv2020 } from 'ajv/dist/2020'
import addFormats from 'ajv-formats'
import type { Tool } from '@modelcontextprotocol/sdk/types.js'
import { updateWorkSchema } from '../../../shared/workflow'
import { createServer, request, type Server } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { randomBytes } from 'node:crypto'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { loadApprovedTools } from '../../../../scripts/deploy/post-deploy-smoke.mjs'
import type { JiraWork } from '../jiraWork'
import { jiraWorkIdSchema } from '../jiraWorkRules'
import { ReconciliationMcp } from '../mcp'
import { createTunnelFacade } from '../tunnel'
import { EventerService } from '../../eventer/service'
import { fixtureScene, fixtureSources } from '../../../../test-fixtures/reconciliation/scenes'
import { buildWorkerLinkReport } from '../workerLinkReport'
import { initialPresentation, applyPresentationAction } from '../../../shared/reconciliationPresentation'

const servers: Server[] = [], clients: Client[] = [], roots: string[] = [], eventers: EventerService[] = []
const callerToken = randomBytes(32).toString('hex')
const parse = (result: unknown) => JSON.parse((result as { content: Array<{ text: string }> }).content[0]!.text)
afterEach(async () => {
  await Promise.all(clients.splice(0).map(client => client.close()))
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))))
  for (const eventer of eventers.splice(0)) eventer.stop()
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})
async function setup(allowView = true, withEventer = false, readOnly = false, jiraWork?: JiraWork) {
  const root = await mkdtemp(join(tmpdir(), 'tinstar-tunnel-')); roots.push(root)
  const callerTokenFile = join(root, 'caller-header')
  await writeFile(callerTokenFile, `Bearer ${callerToken}\n`, { mode: 0o600 })
  await writeFile(join(root, 'config.json'), JSON.stringify({
    ask: { ownerLogins: ['owner@example.test'], bridgeToken: 'bridge-token-'.repeat(3) },
    mcp: { prReadGrants: [{ callerId: 'owner-chatgpt', callerTokenFile, ownerLogin: 'owner@example.test' }] },
  }))
  const scene = fixtureScene()
  scene.coverage.intentions.status = 'stale'
  const updateWork = vi.fn(async () => ({ outcome: 'saved' }))
  const eventer = withEventer ? new EventerService({
    requireWaitRegistration: false,
    publish: { enabled: true, environments: ['fixture'], sources: [] },
    retention: { maxEvents: 50, maxDeltas: 250, maxAgeMs: null, processedRetentionMs: null, closedWatchRetentionMs: null },
    targets: [{ target_id: 'target:mate:alpha', kind: 'mate', mate: 'alpha', home: join(root, 'mates', 'alpha') }],
    delivery: { maxAttempts: 5, initialBackoffMs: 1000, maxBackoffMs: 60_000, timeoutMs: 15_000 },
  }, { configRoot: root }) : undefined
  if (eventer) eventers.push(eventer)
  const mcp = new ReconciliationMcp({ jiraWork, updateWork, scene: async () => scene, card: async () => ({ outcome: 'unavailable' }),
    queue: async () => ({ outcome: 'queue-source-unavailable', message: 'Source unavailable' }),
    workerLinkReport: async () => buildWorkerLinkReport(fixtureSources()),
  }, root, undefined, undefined, undefined, eventer)
  const backend = createServer((req, res) => { void mcp.handle(req, res) }); servers.push(backend)
  await new Promise<void>(resolve => backend.listen(0, '127.0.0.1', resolve))
  const backendUrl = new URL(`http://127.0.0.1:${(backend.address() as { port: number }).port}/api/reconciliation/mcp`)
  const installToken = (await readFile(join(root, 'mcp-token'), 'utf8')).trim()
  const options = { readOnly, configRoot: root, upstreamPort: (backend.address() as { port: number }).port, installToken, caller: { id: 'owner-chatgpt', token: callerToken, allowView } }
  const facade = createTunnelFacade(options); servers.push(facade.server)
  await facade.listen(0)
  const url = new URL(`http://127.0.0.1:${(facade.server.address() as { port: number }).port}/mcp`)
  const client = new Client({ name: 'tunnel-test', version: '1' }); clients.push(client)
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: `Bearer ${callerToken}` } } }))
  return { mcp, scene, url, backend, backendUrl, client, options, updateWork }
}
async function post(url: URL, method: string, version = '2026-07-28', params: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  return fetch(url, { method: 'POST', headers: {
    Authorization: `Bearer ${callerToken}`, Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json',
    'Mcp-Protocol-Version': version, 'Mcp-Method': method, ...(typeof params.name === 'string' ? { 'Mcp-Name': params.name } : {}), ...headers,
  }, body: JSON.stringify({ jsonrpc: '2.0', id: 7, method, params: { _meta: { 'io.modelcontextprotocol/protocolVersion': version }, ...params } }) })
}
const readTools = ['get_card_context', 'get_pr', 'get_release_status', 'get_work', 'get_workflow_rules', 'list_prs', 'next_decision', 'search_work']
it.each(['2026-07-28', '2025-11-25'])('enforces the read-only catalog before connecting upstream on %s', async version => {
  const jira: Partial<JiraWork> = { cardIdSchema: jiraWorkIdSchema, nextDecision: async () => ({ outcome: 'empty', card: null, open_questions: [] }) }
  const { url, backend } = await setup(false, false, true, jira as JiraWork)
  const connections = vi.fn(), requests = vi.fn()
  backend.on('connection', connections)
  backend.on('request', requests)
  const call = async (name: string, args = {}) => (await (await post(url, 'tools/call', version, { name, arguments: args })).json()).result
  const { base, jiraTools } = await loadApprovedTools()
  for (const name of [...base, ...jiraTools, 'unknown_tool']) {
    if (readTools.includes(name)) continue
    expect(await call(name), name).toMatchObject({ isError: true, content: [{ type: 'text', text: 'Tool outside configured caller scope' }] })
  }
  for (const name of ['search_work', 'get_work']) {
    expect(await call(name, { refresh: true })).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('refresh=true') }] })
  }
  expect(connections).not.toHaveBeenCalled()
  expect(requests).not.toHaveBeenCalled()
  const listed: Tool[] = (await (await post(url, 'tools/list', version)).json()).result.tools
  expect(listed.map(tool => tool.name).sort()).toEqual(readTools)
  expect(listed.find(tool => tool.name === 'get_work')!.description).toContain('Jira tickets accept card_id, details and optional implementation_contract.')
  expect(listed.find(tool => tool.name === 'search_work')!.inputSchema.properties).not.toHaveProperty('refresh')
  expect(parse(await call('next_decision'))).toMatchObject({ outcome: 'empty' })
  expect(parse(await call('search_work', { refresh: false }))).toEqual({ outcome: 'unavailable' })
  expect(parse(await call('list_prs', { view: 'owner-ready', recheck: true }))).toMatchObject({ outcome: 'unauthorized' })
  expect(connections).toHaveBeenCalled()
  expect(requests).toHaveBeenCalled()
}, 20_000)

it('rejects conflicting tunnel modes before reading credentials', async () => {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/server/reconciliation/tunnelMain.ts', '--read-only', '--allow-view'])
  let error = ''
  child.stderr.on('data', chunk => { error += chunk })
  expect((await once(child, 'close'))[0]).toBe(1)
  expect(error).toContain('--read-only cannot be combined with --allow-view')
}, 20_000)

it.each(['2026-07-28', '2025-11-25'])('carries explicit probe tokens and metadata over independent stateless %s requests without card or UI changes', async version => {
  const { url, mcp, options, scene, updateWork } = await setup(false)
  const before = JSON.stringify(scene)
  const call = async (thread: number, token?: string) => {
    const response = await post(url, 'tools/call', version, {
      name: 'session_probe', arguments: token ? { session_token: token } : {},
      _meta: { 'io.modelcontextprotocol/protocolVersion': version, 'openai/session': `private-thread-${thread}`, 'openai/subject': 'private-user' },
    }, { 'X-OpenAI-Session': 'private-header', 'X-Tinstar-Caller': 'spoofed-caller' })
    expect(response.status).toBe(200)
    expect(response.headers.get('mcp-session-id')).toBeNull()
    return parse((await response.json()).result)
  }
  const issued = await Promise.all([0, 1, 2].map(thread => call(thread)))
  expect(issued.every(value => value.outcome === 'issued' && value.log_recorded)).toBe(true)
  expect(new Set(issued.map(value => value.session_token)).size).toBe(3)
  for (let turn = 0; turn < 2; turn++) {
    const repeated = await Promise.all(issued.map((value, thread) => call(thread, value.session_token)))
    expect(repeated.every(value => value.matches_known_token && value.log_recorded)).toBe(true)
    expect(repeated.every(value => !('session_token' in value))).toBe(true)
  }
  expect((await call(0, 'invented-token')).matches_known_token).toBe(false)
  const facadeLog = await readFile(join(options.configRoot, 'session-probe-facade.jsonl'), 'utf8')
  const backendLog = await readFile(join(options.configRoot, 'session-probe-backend.jsonl'), 'utf8')
  const incoming = JSON.parse(facadeLog.trim().split('\n')[0]!)
  const forwarded = JSON.parse(backendLog.trim().split('\n')[0]!)
  expect(incoming.meta_keys).toEqual(expect.arrayContaining(['openai/session', 'openai/subject']))
  expect(forwarded.meta_keys).toEqual(expect.arrayContaining(['openai/session', 'openai/subject']))
  expect(incoming.header_names).toContain('x-openai-session')
  expect(forwarded.header_names).not.toContain('x-openai-session')
  expect(forwarded.header_names).toContain('x-tinstar-caller-authorization')
  for (const secret of [callerToken, options.installToken, 'private-thread', 'private-user', 'private-header', 'spoofed-caller', ...issued.map(value => value.session_token)]) {
    expect(facadeLog + backendLog).not.toContain(secret)
  }
  expect(mcp.sessions.list()).toEqual([])
  expect(updateWork).not.toHaveBeenCalled()
  expect(JSON.stringify(scene)).toBe(before)
}, 20_000)
it.each(['2026-07-28', '2025-11-25'])('serves stateless %s tool requests with the same scoped canonical results', async version => {
  const { url, mcp, options } = await setup(false)
  const session = mcp.sessions.register(initialPresentation())
  const listed = await post(url, 'tools/list', version)
  expect(listed.status).toBe(200)
  expect(listed.headers.get('mcp-session-id')).toBeNull()
  expect(listed.headers.get('cache-control')).toBe('no-store')
  const list = await listed.json()
  expect(list.id).toBe(7)
  expect(list.result.tools.map((tool: { name: string }) => tool.name)).toEqual(expect.arrayContaining(['create_work', 'update_work', 'get_work_views', 'submit_handoff', 'get_prepared_submission_state', 'submit_prepared_decision', 'publish_prepared_packet', 'not_for_me']))
  expect(list.result.tools.map((tool: { name: string }) => tool.name)).toHaveLength(31)
  expect(list.result.tools.map((tool: { name: string }) => tool.name)).not.toContain('present_view')
  if (version === '2026-07-28') expect(list.result).toMatchObject({ resultType: 'complete', ttlMs: 0, cacheScope: 'private' })
  else expect(list.result).not.toHaveProperty('resultType')
  for (const [name, args] of [
    ['get_prepared_submission_state', {}],
    ['submit_prepared_decision', { operation_id: 'tunnel-submit', lease_token: 'lease', option_id: '1', answer: 'Approved' }],
  ] as const) {
    const response = await post(url, 'tools/call', version, { name, arguments: args })
    expect(parse((await response.json()).result)).toEqual({ outcome: 'unavailable' })
  }
  const publish = await post(url, 'tools/call', version, { name: 'publish_prepared_packet', arguments: { job_id: '12345678-1234-4234-8234-123456789abc', packet: {} } })
  expect(parse((await publish.json()).result)).toEqual({ outcome: 'unavailable', message: 'Preparation dispatcher unavailable' })
  const views = await post(url, 'tools/call', version, { name: 'get_work_views', arguments: {} })
  expect(JSON.parse((await views.json()).result.content[0].text).outcome).toBe('queue-source-unavailable')
  const called = await post(url, 'tools/call', version, { name: 'list_ui_sessions', arguments: {} })
  expect(called.status).toBe(200)
  const call = await called.json()
  expect(call.id).toBe(7)
  expect(parse(call.result).sessions.map((s: { scene_id: string }) => s.scene_id)).toEqual([session.scene_id])
  expect(JSON.stringify(call)).not.toContain(session.key)
  expect(JSON.stringify(call)).not.toContain(options.installToken)
  if (version === '2026-07-28') expect(call.result.resultType).toBe('complete')
  const denied = await post(url, 'tools/call', version, { name: 'present_view', arguments: {} })
  expect((await denied.json()).result).toMatchObject({ isError: true })
})
// Exercise the actual HTTP catalog, including SDK parsing and facade filtering.
it.each(['2026-07-28', '2025-11-25', '2025-06-18'])('publishes self-contained draft 2020-12 tool schemas for %s', async version => {
  const { url } = await setup()
  if (version !== '2026-07-28') {
    const initialized = await post(url, 'initialize', version, { protocolVersion: version, capabilities: {}, clientInfo: { name: 'schema-test', version: '1' } })
    expect((await initialized.json()).result.protocolVersion).toBe(version)
  }
  const response = await post(url, 'tools/list', version)
  expect(response.status).toBe(200)
  const text = await response.text()
  const tools: Tool[] = JSON.parse(text).result.tools
  expect(tools).toHaveLength(33)
  const approvedTools = JSON.parse(await readFile(new URL('../../../../scripts/deploy/approved-tools.json', import.meta.url), 'utf8'))
  expect(tools.map(tool => tool.name).sort()).toEqual(approvedTools)
  // About 73 KiB with the inline submit_handoff design context and amendment.
  // Catch accidental catalog expansion without an exact byte snapshot.
  expect(Buffer.byteLength(text)).toBeLessThan(76 * 1024)
  const ajv = new Ajv2020({ strict: false })
  addFormats(ajv)
  const assertNoRefs = (value: unknown): void => {
    if (!value || typeof value !== 'object') return
    expect(value).not.toHaveProperty('$ref')
    Object.values(value).forEach(assertNoRefs)
  }
  assertNoRefs(tools)
  for (const tool of tools) {
    // Common fields of the negotiated revisions. execution was removed in
    // 2026-07-28; these synchronous tools need no optional task metadata at all.
    expect(Object.keys(tool).sort()).toEqual(['annotations', 'description', 'inputSchema', 'name'])
    expect(tool.inputSchema.type).toBe('object')
    expect(ajv.validateSchema(tool.inputSchema), tool.name).toBe(true)
    expect(() => ajv.compile(tool.inputSchema), tool.name).not.toThrow()
  }
  for (const name of ['get_work_views', 'get_workflow_rules', 'list_ui_sessions', 'get_worker_link_report']) {
    expect(tools.find(tool => tool.name === name)!.inputSchema).toEqual({ type: 'object', properties: {}, additionalProperties: false })
  }
  const update = tools.find(tool => tool.name === 'update_work')!.inputSchema
  const kinds = updateWorkSchema.options.map(option => option.shape.kind.value)
  expect(update.properties!.kind).toEqual({ type: 'string', enum: kinds })
  expect(update.oneOf).toHaveLength(kinds.length)
  expect((update.oneOf as Array<{ properties: { kind: { const: string } } }>).map(branch => branch.properties.kind.const)).toEqual(kinds)
  const waitBranch = (update.oneOf as Array<{ properties: Record<string, unknown> }>).find(branch =>
    (branch.properties.kind as { const: string }).const === 'wait')!
  const rootFields = ['card_id', 'operation_id', 'type', 'id', 'dependency', 'unblocks_when', 'follow_up_by', 'next_check_in', 'replace_wait']
  const { kind: _kind, ...rootProperties } = update.properties!
  expect(rootProperties).toEqual(Object.fromEntries(rootFields.map(name => [name, waitBranch.properties[name]])))
  const validate = ajv.compile(update)
  const base = { card_id: 'a'.repeat(32), operation_id: 'schema-proof' }
  expect(validate({ ...base, kind: 'edit', note: 'A useful note' })).toBe(true)
  const request = { ...base, request_id: 'original', reason: 'Conflicts with an owner rule' }
  const withdrawal = { ...request, kind: 'withdraw_decision' }
  const replacement = { request_id: 'replacement', question: 'Which approved option should we use?', requested_from: 'Will' }
  const supersession = { ...request, kind: 'supersede_decision', replacement }
  expect(validate(withdrawal)).toBe(true)
  expect(validate({ ...withdrawal, reason: undefined })).toBe(false)
  expect(validate({ ...withdrawal, replacement })).toBe(false)
  expect(validate(supersession)).toBe(true)
  expect(validate({ ...supersession, reason: undefined })).toBe(false)
  expect(validate({ ...supersession, replacement: undefined })).toBe(false)
  const wait = { ...base, kind: 'wait', type: 'Event', id: 'https://github.com/acme/repo/pull/15', dependency: 'Deploy the facade', unblocks_when: 'The receipt is verified', follow_up_by: 'Firstmate', next_check_in: '2099-01-01T00:00:00Z' }
  expect(validate(wait)).toBe(true)
  expect(validate({ ...wait, replace_wait: 'Current wait entry' })).toBe(true)
  expect(validate({ ...wait, replace_wait: '' })).toBe(false)
  for (const field of ['type', 'id', 'dependency', 'unblocks_when', 'follow_up_by', 'next_check_in'] as const) {
    expect(update.properties).toHaveProperty(field)

    // Undefined serializes as an omitted argument.
    expect(validate({ ...wait, [field]: undefined })).toBe(false)
  }
  expect(validate({ ...base, kind: 'close_worker', worker: { kind: 'firstmate', fm_home: '/fixture', task_id: 'finished', first_observed_spawn_gen: 'g1' }, disposition: 'done', evidence: 'Terminal receipt proves completion.' })).toBe(true)
  expect(validate({ ...base, kind: 'close_worker', disposition: 'done' })).toBe(false)
  expect(validate({ ...base, kind: 'release_wait', pulls: ['https://github.com/acme/repo/pull/15'], evidence: 'Awaiting this production release.' })).toBe(true)
  expect(validate({ ...base, kind: 'release_wait', pulls: [] })).toBe(false)
  expect(validate({ ...base, kind: 'wait' })).toBe(false)
  expect(validate({ ...base, kind: 'unknown' })).toBe(false)
  expect(validate({ ...base, kind: 'edit', worker: {} })).toBe(false)
})
it('keeps original Zod validation and defaults for update_work calls', async () => {
  const { url, updateWork } = await setup()
  const base = { card_id: 'a'.repeat(32), operation_id: 'validation-proof' }
  for (const input of [{ ...base, kind: 'wait' }, { ...base, kind: 'edit', worker: {} }, { ...base, kind: 'unknown' }]) {
    const response = await post(url, 'tools/call', '2026-07-28', { name: 'update_work', arguments: input })
    expect((await response.json()).result.isError).toBe(true)
  }
  expect(updateWork).not.toHaveBeenCalled()
  const response = await post(url, 'tools/call', '2026-07-28', { name: 'update_work', arguments: { ...base, kind: 'assign', owner: 'Firstmate' } })
  expect(parse((await response.json()).result)).toEqual({ outcome: 'saved' })
  expect(updateWork).toHaveBeenCalledWith({ ...base, kind: 'assign', owner: 'Firstmate', status: 'Queued' }, 'owner-chatgpt')
  const wait = { ...base, kind: 'wait', operation_id: 'typed-wait-proof', type: 'Actor', id: 'Clawson', dependency: 'Review evidence',
    unblocks_when: 'The reviewer posts a decision', follow_up_by: 'Firstmate', next_check_in: '2099-01-01T00:00:00Z' }
  const saved = await post(url, 'tools/call', '2026-07-28', { name: 'update_work', arguments: wait })
  expect(parse((await saved.json()).result)).toEqual({ outcome: 'saved' })
  expect(updateWork).toHaveBeenCalledWith(wait, 'owner-chatgpt')
})
it('discovers facade capabilities and supported versions without initialization', async () => {
  const { url } = await setup()
  const response = await post(url, 'server/discover')
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({ jsonrpc: '2.0', id: 7, result: {
    resultType: 'complete', supportedVersions: expect.arrayContaining(['2026-07-28', '2025-11-25']),
    capabilities: { tools: {} }, ttlMs: 0, cacheScope: 'private',
    _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'tinstar-overview-tunnel', version: '6.0.0' } },
  } })
})
it('accepts an encoded modern tool name and keeps transport content negotiation', async () => {
  const { url } = await setup()
  const encoded = await post(url, 'tools/call', '2026-07-28', { name: 'list_ui_sessions', arguments: {} }, { 'Mcp-Name': '=?base64?bGlzdF91aV9zZXNzaW9ucw==?=' })
  expect(encoded.status).toBe(200)
  expect(parse((await encoded.json()).result)).toMatchObject({ sessions: [], targeting: { outcome: 'unknown-id' } })
  expect((await post(url, 'tools/list', '2026-07-28', {}, { Accept: 'text/html' })).status).toBe(406)
  expect((await post(url, 'tools/list', '2026-07-28', {}, { 'Content-Type': 'text/plain' })).status).toBe(415)
})
it('rejects unsupported versions and inconsistent routing metadata', async () => {
  const { url, options } = await setup()
  const unsupported = await post(url, 'tools/list', '2099-01-01')
  expect(unsupported.status).toBe(400)
  expect(await unsupported.json()).toMatchObject({ id: 7, error: { code: -32022, data: { requested: '2099-01-01', supported: expect.arrayContaining(['2026-07-28', '2025-11-25']) } } })
  for (const headers of [{ 'Mcp-Method': 'tools/call' }, { 'Mcp-Protocol-Version': '2025-11-25' }] as Record<string, string>[]) {
    const response = await post(url, 'tools/list', '2026-07-28', {}, headers)
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: { code: -32020 } })
  }
  const mismatch = await post(url, 'tools/call', '2026-07-28', { name: 'list_ui_sessions' }, { 'Mcp-Name': 'present_view' })
  expect(mismatch.status).toBe(400)
  const text = await mismatch.text()
  expect(text).not.toContain(callerToken)
  expect(text).not.toContain(options.installToken)
  const removed = await post(url, 'ping')
  expect(removed.status).toBe(404)
  expect(await removed.json()).toMatchObject({ error: { code: -32601 } })
  const noMeta = await post(url, 'tools/list', '2026-07-28', { _meta: {} })
  expect(noMeta.status).toBe(400)
  expect(await noMeta.json()).toMatchObject({ error: { code: -32020 } })
})
it('keeps modern discovery and tool calls behind exact bearer and origin checks', async () => {
  const { url } = await setup()
  for (const method of ['server/discover', 'tools/list', 'tools/call']) {
    for (const headers of [{ Authorization: '' }, { Origin: 'https://chatgpt.com' }] as Record<string, string>[]) expect((await post(url, method, '2026-07-28', {}, headers)).status).toBe(401)
    const status = await new Promise<number>(resolve => {
      const req = request(url, { method: 'POST', headers: { Authorization: [`Bearer ${callerToken}`, `Bearer ${callerToken}`], 'Mcp-Protocol-Version': '2026-07-28' } }, res => { res.resume(); resolve(res.statusCode!) })
      req.end(JSON.stringify({ jsonrpc: '2.0', id: 7, method }))
    })
    expect(status).toBe(401)
  }
})
it('requires explicit separate caller auth and rejects forwarded identities and private routes', async () => {
  const { url, options, client } = await setup()
  for (const caller of [{ ...options.caller, token: '' }, { ...options.caller, id: '' }, { ...options.caller, token: options.installToken }]) {
    expect(() => createTunnelFacade({ ...options, caller })).toThrow()
  }
  for (const headers of [{}, { Authorization: 'Bearer wrong', 'Tailscale-User-Login': 'owner' }, { Authorization: `Bearer ${options.installToken}` }, { Authorization: `Bearer ${callerToken}`, Origin: 'https://chatgpt.com' }] as Record<string, string>[]) {
    const response = await fetch(url, { method: 'POST', headers })
    expect(response.status).toBe(401)
    expect(await response.text()).not.toContain(options.installToken)
  }
  for (const path of ['/api/reconciliation/mcp', '/api/reconciliation/ui', '/.well-known/oauth-protected-resource/mcp']) {
    expect((await fetch(new URL(path, url), { headers: { Authorization: `Bearer ${callerToken}` } })).status).toBe(404)
  }
  expect((await client.listTools()).tools.map(tool => tool.name)).toHaveLength(33)
  for (const name of ['echo', 'server_info', 'dispatch_worker', 'openExternal']) expect((await client.callTool({ name, arguments: {} })).isError).toBe(true)
})
it('default scope cannot call view tools, even by guessing a hidden name', async () => {
  const { client, mcp } = await setup(false)
  const session = mcp.sessions.register(initialPresentation())
  expect((await client.listTools()).tools.map(tool => tool.name)).not.toContain('present_view')
  expect((await client.callTool({ name: 'present_view', arguments: { scene_id: session.scene_id, command_id: 'denied', expected_revision: 0, action: { type: 'reset-floor' } } })).isError).toBe(true)
  expect(mcp.sessions.result(session.scene_id, 'denied').outcome).toBe('unknown-id')
})
it('preserves canonical reads, stale coverage, explicit windows and honest missing/disconnected outcomes', async () => {
  const { client, mcp, scene, options } = await setup()
  const first = mcp.sessions.register(initialPresentation()), second = mcp.sessions.register(initialPresentation())
  const call = async (name: string, args: Record<string, unknown>) => parse(await client.callTool({ name, arguments: args }))
  const sessions = await call('list_ui_sessions', {})
  expect(sessions.sessions.map((s: { scene_id: string }) => s.scene_id)).toEqual([first.scene_id, second.scene_id])
  expect(JSON.stringify(sessions)).not.toContain(first.key)
  const observed = await call('get_scene', { scene_id: first.scene_id })
  expect(observed.freshness).toEqual(scene.coverage)
  const record = await call('read_record', { scene_id: first.scene_id, target: { kind: 'card', id: scene.cards[0]!.id }, evidence: true })
  expect(record.record).toEqual(scene.cards[0])
  expect(record.freshness.intentions.status).toBe('stale')
  expect(JSON.stringify(record)).not.toContain(options.installToken)
  expect((await call('read_record', { scene_id: first.scene_id, target: { kind: 'card', id: 'missing' } })).outcome).toBe('unknown-id')
  expect((await call('get_queue', { scene_id: first.scene_id })).outcome).toBe('queue-source-unavailable')
  const input = { scene_id: first.scene_id, command_id: 'missing', expected_revision: 0, action: { type: 'focus', target: { kind: 'card', id: 'missing' } } }
  expect((await call('present_view', input)).outcome).toBe('unknown-id')
  mcp.sessions.disconnect(first.scene_id)
  expect((await call('present_view', { ...input, command_id: 'offline' })).outcome).toBe('disconnected')
  expect(mcp.sessions.read(second.scene_id).state).toEqual(initialPresentation())
})
it('reuses command receipts, requires browser acknowledgment and preserves manual-click revision races', async () => {
  const { client, mcp, scene } = await setup()
  const state = initialPresentation(), first = mcp.sessions.register(state)
  const args = { scene_id: first.scene_id, command_id: 'duplicate', expected_revision: 0, action: { type: 'set-arrangement', arrangement: 'machine' } }
  const pending = client.callTool({ name: 'present_view', arguments: args })
  let commands = mcp.sessions.sync(first.scene_id, state, [])
  for (let i = 0; i < 100 && !commands.length; i++) {
    await new Promise(resolve => setTimeout(resolve, 10))
    commands = mcp.sessions.sync(first.scene_id, state, [])
  }
  expect(commands).toHaveLength(1)
  expect(mcp.sessions.result(first.scene_id, args.command_id).outcome).toBe('queued')
  const applied = applyPresentationAction(state, commands[0]!.action, scene)
  mcp.sessions.sync(first.scene_id, applied.state, [{ scene_id: first.scene_id, command_id: args.command_id, outcome: 'applied', revision: applied.state.revision, state: applied.state, applied_at: Date.now() }])
  const receipt = parse(await pending)
  expect(receipt.outcome).toBe('applied')
  expect(parse(await client.callTool({ name: 'present_view', arguments: args }))).toEqual(receipt)
  expect(parse(await client.callTool({ name: 'present_view', arguments: { ...args, command_id: 'manual-race' } })).outcome).toBe('stale-revision')
  expect(mcp.sessions.read(first.scene_id).state).toEqual(applied.state)
})
it('fails safely when the private backend is unavailable without disclosing either credential', async () => {
  const { client, options, url } = await setup()
  const backend = servers[0]!
  await new Promise<void>(resolve => backend.close(() => resolve()))
  try { await client.callTool({ name: 'list_ui_sessions', arguments: {} }); throw new Error('Expected unavailable backend') }
  catch (error) {
    expect(String(error)).toContain('Tin Star MCP unavailable')
    expect(String(error)).not.toContain(options.installToken)
    expect(String(error)).not.toContain(callerToken)
  }
  const modern = await post(url, 'tools/call', '2026-07-28', { name: 'list_ui_sessions', arguments: {} })
  expect(modern.status).toBe(503)
  const error = await modern.text()
  expect(error).toContain('Tin Star MCP unavailable')
  expect(error).not.toContain(options.installToken)
  expect(error).not.toContain(callerToken)
})

// Six tsx launches. Each startup exceeds 5s beside another suite, so the wait and the test ceiling are both longer.
it('starts from the shared Authorization file and rejects invalid caller values', async () => {
  const { options } = await setup()
  const root = await mkdtemp(join(tmpdir(), 'tinstar-tunnel-cli-')); roots.push(root)
  await writeFile(join(root, 'mcp-token'), options.installToken, { mode: 0o600 })
  const callerFile = join(root, 'caller-header')
  const reservation = createServer()
  await new Promise<void>(resolve => reservation.listen(0, '127.0.0.1', resolve))
  const port = (reservation.address() as { port: number }).port
  await new Promise<void>(resolve => reservation.close(() => resolve()))
  for (const value of [`Bearer ${callerToken}`, `Bearer ${callerToken}\n`, callerToken, `Bearer Bearer ${callerToken}`, `Bearer ${callerToken}\nextra`, `Bearer short`]) {
    await writeFile(callerFile, value, { mode: 0o600 })
    const readOnly = value === `Bearer ${callerToken}\n`
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/server/reconciliation/tunnelMain.ts', ...(readOnly ? ['--read-only'] : []), '--port', String(port), '--upstream-port', String(options.upstreamPort), '--caller-id', 'owner-chatgpt', '--caller-token-file', callerFile], { env: { ...process.env, TINSTAR_CONFIG_HOME: root }, stdio: ['ignore', 'pipe', 'pipe'] })
    const exited = once(child, 'exit')
    let output = ''
    child.stdout.on('data', chunk => { output += chunk })
    child.stderr.on('data', chunk => { output += chunk })
    try {
      if (value === `Bearer ${callerToken}` || value === `Bearer ${callerToken}\n`) {
        await new Promise<void>((resolve, reject) => {
          // tsx startup of the tunnel CLI exceeds 5s when another suite is on the machine.
          const timer = setTimeout(() => reject(new Error('CLI startup timed out')), 20_000)
          child.stdout.on('data', () => { clearTimeout(timer); resolve() })
          child.once('exit', () => { clearTimeout(timer); reject(new Error('CLI exited before startup')) })
        })
        const client = new Client({ name: 'cli-test', version: '1' }); clients.push(client)
        await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { Authorization: value.trim() } } }))
        const { tools } = await client.listTools()
        expect(output).toContain(`Tin Star MCP facade listening on 127.0.0.1:${port} (${readOnly ? 'restricted --read-only' : 'read only'})`)
        if (readOnly) {
          expect(tools.map(tool => tool.name).sort()).toEqual(readTools.filter(name => name !== 'next_decision'))
          const work = tools.find(tool => tool.name === 'get_work')!
          expect(work.inputSchema.properties).not.toHaveProperty('refresh')
          expect(work.description).not.toMatch(/refresh/i)
          expect(work.description).toContain('follow next_offset, concatenate chunks, verify manifest SHA-256')
          expect(work.description).toContain('Keep lease_token')
        } else {
          expect(tools).toHaveLength(31)
          expect(tools.find(tool => tool.name === 'get_work')!.inputSchema.properties).toHaveProperty('refresh')
        }
        await client.close()
      } else {
        expect((await exited)[0]).toBe(1)
      }
      expect(output).not.toContain(callerToken)
      expect(output).not.toContain(options.installToken)
    } finally {
      if (child.exitCode === null) child.kill()
      await exited
    }
  }
}, 120_000)

it('excludes unapproved event-service tools from the facade while keeping them on the direct endpoint', async () => {
  const approvedTools: string[] = JSON.parse(await readFile(new URL('../../../../scripts/deploy/approved-tools.json', import.meta.url), 'utf8'))
  const baseline = await setup(true, false)
  const baselineDirect = new Client({ name: 'direct-baseline', version: '1' }); clients.push(baselineDirect)
  await baselineDirect.connect(new StreamableHTTPClientTransport(baseline.backendUrl, {
    requestInit: { headers: { Authorization: `Bearer ${baseline.options.installToken}` } },
  }))
  const baselineDirectNames = new Set((await baselineDirect.listTools()).tools.map(tool => tool.name))

  const configured = await setup(true, true)
  const direct = new Client({ name: 'direct-eventer', version: '1' }); clients.push(direct)
  await direct.connect(new StreamableHTTPClientTransport(configured.backendUrl, {
    requestInit: { headers: { Authorization: `Bearer ${configured.options.installToken}` } },
  }))
  const directNames = (await direct.listTools()).tools.map(tool => tool.name)
  const eventerOnlyTools = directNames.filter(name => !baselineDirectNames.has(name))
  expect(directNames).not.toContain('publish')
  expect(approvedTools).not.toContain('publish')
  expect(eventerOnlyTools.sort()).toEqual(['events', 'subscriptions'])
  expect(parse(await direct.callTool({ name: 'events', arguments: { action: 'discover' } }))).toMatchObject({ ok: true })
  expect(parse(await direct.callTool({ name: 'subscriptions', arguments: { action: 'list' } }))).toMatchObject({ ok: true })

  for (const version of ['2026-07-28', '2025-11-25'] as const) {
    const listed = await (await post(configured.url, 'tools/list', version)).json()
    const facadeNames: string[] = listed.result.tools.map((tool: { name: string }) => tool.name)
    for (const tool of eventerOnlyTools) {
      if (!approvedTools.includes(tool)) expect(facadeNames).not.toContain(tool)
    }
    expect(facadeNames.sort()).toEqual(approvedTools)
  }

  expect((await configured.client.listTools()).tools.map(tool => tool.name).sort()).toEqual(approvedTools)
  const unforwardedRefusal = await configured.client.callTool({ name: 'echo', arguments: {} })
  expect(unforwardedRefusal).toMatchObject({ isError: true })
  for (const [name, args] of [['events', { action: 'discover' }], ['subscriptions', { action: 'list' }], ['publish', { action: 'list' }]] as const) {
    expect(await configured.client.callTool({ name, arguments: args })).toEqual(unforwardedRefusal)
    const modernRefusal = await (await post(configured.url, 'tools/call', '2026-07-28', { name, arguments: args })).json()
    expect(modernRefusal.result).toMatchObject({ isError: true, content: [{ type: 'text', text: 'Tool outside configured caller scope' }] })
  }

  const readOnly = await setup(false, true)
  const readOnlyNames = (await readOnly.client.listTools()).tools.map(tool => tool.name)
  expect(readOnlyNames).not.toContain('events')
  expect(readOnlyNames).not.toContain('subscriptions')
  expect(readOnlyNames).not.toContain('publish')
  expect(readOnlyNames).toHaveLength(31)
}, 20_000)
