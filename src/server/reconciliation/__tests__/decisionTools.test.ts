import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterEach, expect, it, vi } from 'vitest'
import { AskApi } from '../../ask/routes'
import { CockpitFleet } from '../../fleet/cockpit'
import { ReconciliationSources } from '..'
import { adfText, jiraText } from '../jira'
import { loadReconciliationConfig, type JiraWorkConfig } from '../config'
import { jiraTransitions, jiraVerbs } from '../jiraWorkRules'
import { ReconciliationMcp } from '../mcp'
import { createTunnelFacade } from '../tunnel'
import { compareCatalogs, loadApprovedTools } from '../../../../scripts/deploy/post-deploy-smoke.mjs'

const cloudId = '5bac40b8-c168-4931-90d1-2c8dfe15c6ea'
const config: JiraWorkConfig = {
  mode: 'work',
  url: 'https://sample.atlassian.net',
  cloudId,
  projectId: '10001',
  token: 'fixture-scoped-service-token',
  issueTypes: { Task: '10100', Epic: '10101' },
  fields: {
    owner: 'customfield_11001',
    decisions: 'customfield_11002',
    blockerType: 'customfield_11003',
    blockerTarget: 'customfield_11004',
    blockerCondition: 'customfield_11005',
  },
  blocksLinkTypeId: '10000',
}

const transitions = jiraVerbs.flatMap((name, index) =>
  jiraTransitions[name][1].map((to, destination) => ({
    id: String(index * 10 + destination + 1),
    name,
    to: { name: to },
  })),
)

const roots: string[] = []
const clients: Client[] = []
const servers: Array<ReturnType<typeof createServer>> = []

afterEach(async () => {
  vi.unstubAllEnvs()
  await Promise.all(clients.splice(0).map(client => client.close()))
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => {
    server.closeAllConnections?.()
    server.close(() => resolve())
  })))
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

const response = (value: unknown, status = 200) => value === undefined
  ? new Response(null, { status })
  : new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })

const cardId = (issueId: string) => `jira:sample.atlassian.net:${config.projectId}:${issueId}`

async function createDecisionFixture() {
  const root = await mkdtemp(join(tmpdir(), 'tinstar-decision-tools-'))
  roots.push(root)
  vi.stubEnv('TINSTAR_CONFIG_HOME', root)

  const mainHome = join(root, 'coordinator-home')
  const teamHome = join(root, 'agent-a-home')
  const bridgeToken = 'fixture-bridge-token-with-enough-characters'
  await writeFile(join(root, 'config.json'), JSON.stringify({
    reconciliation: {
      jira: config,
      fleet: [{ home: mainHome, label: 'Main' }, { home: teamHome, label: 'agent-a' }],
    },
  }), { mode: 0o600 })

  type FixtureIssue = { id: string; key: string; fields: Record<string, any>; comments: any[] }
  const issues = new Map<string, FixtureIssue>()
  const history = new Map<string, Array<{ id: string; created: string; author: { accountId: string }; items: unknown[] }>>()
  const requests: Array<{ method: string; path: string; body?: any }> = []
  const controls = { dropBeforePut: false, dropBeforeTransition: false, changedOwner: false, dropAfterPut: false, dropBeforeComment: false, staleSearchIds: new Set<string>() }
  let nextCommentId = 1
  let onHistoryRead: (() => void) | undefined

  const now = () => new Date().toISOString()
  const appendHistory = (id: string, items: unknown[]) => {
    const entries = history.get(id) ?? []
    entries.push({ id: String(entries.length + 1), created: now(), author: { accountId: 'fixture-service' }, items })
    history.set(id, entries)
  }

  const make = (id: string, key: string, fields: Record<string, any> = {}): FixtureIssue => ({
    id,
    key,
    fields: {
      summary: `Summary for ${key}`,
      status: { name: 'Decision' },
      updated: '2026-01-01T12:00:00Z',
      issuetype: { id: config.issueTypes.Task },
      description: jiraText('Run the configured check and report.'),
      attachment: [],
      duedate: null,
      project: { id: config.projectId },
      assignee: null,
      ...Object.fromEntries(Object.values(config.fields).map(field => [field, null])),
      ...fields,
    },
    comments: [],
  })

  const fetcher: typeof fetch = async (raw, init) => {
    const url = new URL(String(raw))
    const path = url.pathname.replace(`/ex/jira/${cloudId}/rest/api/3/`, '')
    const method = init?.method ?? 'GET'
    const body = init?.body && !(init.body instanceof FormData) ? JSON.parse(String(init.body)) : undefined
    requests.push({ method, path, body })

    if (path === 'myself') return response({ accountId: 'fixture-service' })
    if (path === 'serverInfo') return response({ serverTime: now() })
    if (path === 'search/jql') {
      const match = /status = "([^"]+)"/.exec(body.jql)
      const wantedStatus = match?.[1]
      const list = [...issues.values()]
        .filter(issue => issue.fields.project.id === config.projectId &&
          (!wantedStatus || issue.fields.status.name === wantedStatus || controls.staleSearchIds.has(issue.id)))
        .sort((a, b) => Number(a.id) - Number(b.id))
      if (wantedStatus === 'Decision' && body.fields?.length === 1 && body.fields[0] === 'id') {
        const start = Number(body.nextPageToken ?? 0)
        const end = start + 2
        return response({
          issues: list.slice(start, end).map(({ id }) => ({ id })),
          ...(end < list.length ? { isLast: false, nextPageToken: String(end) } : { isLast: true }),
        })
      }
      return response({ issues: list.map(issue => ({ ...issue, fields: { ...issue.fields, issuelinks: [] } })), isLast: true })
    }

    const issueMatch = /^issue\/([^/]+)(?:\/(.*))?$/.exec(path)
    if (!issueMatch) throw new Error(`Unexpected Jira fixture request ${method} ${path}`)
    const issue = issues.get(issueMatch[1]!)
    if (!issue) return response({}, 404)
    const part = issueMatch[2]

    if (!part && method === 'GET') {
      if (url.searchParams.get('fields') === 'project') return response({ id: issue.id, key: issue.key, fields: { project: issue.fields.project } })
      return response({ ...issue, fields: { ...issue.fields, issuelinks: [] }, properties: {} })
    }
    if (!part && method === 'PUT') {
      if (controls.dropBeforePut) {
        controls.dropBeforePut = false
        throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } })
      }
      const priorDecisions = issue.fields[config.fields.decisions]
      for (const [k, v] of Object.entries(body.fields ?? {})) issue.fields[k] = v
      if (Object.hasOwn(body.fields ?? {}, config.fields.decisions)) {
        appendHistory(issue.id, [{
          fieldId: config.fields.decisions,
          fromString: typeof priorDecisions === 'string' ? priorDecisions : adfText(priorDecisions),
          toString: adfText(body.fields[config.fields.decisions]),
        }])
      }
      for (const added of body.update?.comment ?? []) {
        issue.comments.unshift({ id: String(nextCommentId++), body: added.add.body, created: now(), updated: now(), author: { accountId: 'fixture-service' } })
      }
      issue.fields.updated = now()
      if (controls.dropAfterPut) {
        controls.dropAfterPut = false
        throw new Error('Simulated connection drop after PUT')
      }
      return response(undefined, 204)
    }
    if (part === 'transitions' && method === 'GET') return response({ transitions })
    if (part === 'transitions' && method === 'POST') {
      if (controls.dropBeforeTransition) {
        controls.dropBeforeTransition = false
        throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } })
      }
      if (controls.changedOwner) issue.fields[config.fields.owner] = { value: 'New owner' }
      const chosen = transitions.find(t => t.id === body.transition.id)
      if (!chosen) return response({}, 400)
      const from = issue.fields.status.name
      const to = chosen.to.name
      issue.fields.status = { name: to }
      issue.fields.updated = now()
      appendHistory(issue.id, [{ fieldId: 'status', fromString: from, toString: to }])
      return response(undefined, 204)
    }
    if (part === 'comment' && method === 'GET') {
      const startAt = Number(url.searchParams.get('startAt') ?? 0)
      const maxResults = Number(url.searchParams.get('maxResults') ?? 50)
      return response({ startAt, total: issue.comments.length, comments: issue.comments.slice(startAt, startAt + maxResults) })
    }
    if (part === 'comment' && method === 'POST') {
      if (controls.dropBeforeComment) {
        controls.dropBeforeComment = false
        throw new Error('Simulated connection drop before comment POST')
      }
      const created = { id: String(nextCommentId++), body: body.body, created: now(), updated: now(), author: { accountId: 'fixture-service' } }
      issue.comments.unshift(created)
      return response(created, 201)
    }
    if (part?.startsWith('comment/') && method === 'GET') {
      const comment = issue.comments.find(c => c.id === part.slice('comment/'.length))
      return comment ? response(comment) : response({}, 404)
    }
    if (part === 'changelog' && method === 'GET') {
      onHistoryRead?.()
      onHistoryRead = undefined
      const startAt = Number(url.searchParams.get('startAt') ?? 0)
      const maxResults = Number(url.searchParams.get('maxResults') ?? 100)
      const entries = history.get(issue.id) ?? []
      return response({ startAt, total: entries.length, values: entries.slice(startAt, startAt + maxResults) })
    }
    throw new Error(`Unexpected Jira fixture part ${method} ${path}`)
  }

  async function connect(actor = 'Decision reviewer', fleet = new CockpitFleet()) {
    const parsed = loadReconciliationConfig(root)
    const asks = new AskApi({ scene: async () => { throw new Error('No scene required') } }, root, async () => ({ ownerLogins: ['owner'], bridgeToken }))
    asks.watchdogFindings = fleet
    const sources = new ReconciliationSources(parsed, fetcher, undefined, root)
    const mcp = new ReconciliationMcp(sources, root, undefined, (note, caller) => fleet.deliverWatchdogFinding(note, caller))
    const [remote, local] = InMemoryTransport.createLinkedPair()
    const server = mcp.createServer(actor)
    await server.connect(local)
    const client = new Client({ name: 'decision-tools-test', version: '1' })
    clients.push(client)
    await client.connect(remote)
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const result = await client.callTool({ name, arguments: args })
      expect(result.isError ?? false, JSON.stringify(result)).toBe(false)
      return JSON.parse((result.content as Array<{ text: string }>)[0]!.text)
    }
    const readBridge = async () => {
      const http = createServer(async (req, res) => {
        if (!await mcp.handle(req, res)) await asks.handle(req, res)
      })
      servers.push(http)
      await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve))
      const port = (http.address() as { port: number }).port
      const bridgeUrl = `http://127.0.0.1:${port}/api/ask/bridge`
      const headers = { Authorization: `Bearer ${bridgeToken}`, 'Content-Type': 'application/json', 'X-Tinstar-Puller-Version': '6.0.1' }
      const pending = async () => (await (await fetch(bridgeUrl, { headers })).json()).data.pending as Array<{ request_id: string; inbox_request_id: string; body: string }>
      const ack = (request_id: string, inbox_request_id: string) => fetch(bridgeUrl, {
        method: 'POST', headers,
        body: JSON.stringify({ request_id, note: { schema: 'fm-inbox-note.v1', outcome: 'created', id: `note-${request_id}`, request_id: inbox_request_id, saved: true, announced: false, acknowledged: false } }),
      })
      return { pending, ack, mcp, port }
    }
    return { client, call, sources, mcp, fleet, asks, readBridge }
  }

  return { root, issues, make, appendHistory, requests, controls, connect, onHistoryRead: (action: () => void) => { onHistoryRead = action } }
}

it('serves Decision cards by live status, flags missing questions, and exposes the tunnel catalog', async () => {
  const f = await createDecisionFixture()
  f.issues.set('60001', f.make('60001', 'WORK-1', {
    [config.fields.owner]: { value: 'agent-a' },
    [config.fields.decisions]: jiraText('D1 [Answered]: Already answered?\n  Answer: Yes'),
  }))
  // Card 2: no questions in Decision (flagged)
  f.issues.set('60002', f.make('60002', 'WORK-2', {
    [config.fields.owner]: { value: 'agent-b' },
    [config.fields.decisions]: null,
  }))
  // Card 3: unreadable Decision Questions (flagged)
  f.issues.set('60003', f.make('60003', 'WORK-3', {
    [config.fields.owner]: { value: 'agent-c' },
    [config.fields.decisions]: jiraText('Not a valid D header'),
  }))
  // Card 4: open question with Recommendation line and Owner = agent-c (not the owner)
  f.issues.set('60004', f.make('60004', 'WORK-4', {
    [config.fields.owner]: { value: 'agent-c' },
    [config.fields.decisions]: jiraText('D1 [Open]: Choose rollout mode?\n  Option: Canary first\n  Option: Full deploy\n  Recommendation: Canary first'),
  }))
  // Card 5: open question with (recommended) option and no Owner (still needs decision per status rule)
  f.issues.set('60005', f.make('60005', 'WORK-5', {
    [config.fields.owner]: null,
    [config.fields.decisions]: jiraText('D1 [Open]: Keep legacy flag?\n  Option: Remove (recommended)\n  Option: Keep'),
  }))
  // Card 6: Queued card (must not be returned)
  f.issues.set('60006', f.make('60006', 'WORK-6', {
    status: { name: 'Queued' },
    [config.fields.owner]: { value: 'agent-a' },
    [config.fields.decisions]: jiraText('D1 [Open]: Should not appear'),
  }))

  const { call, readBridge } = await f.connect()
  const callsBefore = f.requests.length
  for (const [id, flag] of [['60001', 'already-satisfied'], ['60002', 'no-questions'], ['60003', 'unreadable-questions']]) {
    expect(await call('next_decision')).toMatchObject({
      outcome: 'available', card: { card_id: cardId(id!) }, open_questions: [], flag,
    })
    if (id === '60001') {
      expect(f.requests.slice(callsBefore).map(({ method, path }) => [method, path])).toEqual([
        ['POST', 'search/jql'], ['GET', 'issue/60001'],
      ])
    }
    f.controls.staleSearchIds.add(id!)
    f.issues.get(id!)!.fields.status = { name: 'Queued' }
  }
  expect(await call('next_decision')).toMatchObject({
    outcome: 'available',
    card: {
      card_id: cardId('60004'), key: 'WORK-4', status: 'Decision', owner: 'agent-c',
      url: 'https://sample.atlassian.net/browse/WORK-4',
    },
    open_questions: [{
      id: 'D1', question: 'Choose rollout mode?', options: ['Canary first', 'Full deploy'], recommendation: 'Canary first',
    }],
  })
  f.issues.get('60004')!.fields.status = { name: 'Queued' }
  expect(await call('next_decision')).toMatchObject({
    outcome: 'available',
    card: { card_id: cardId('60005'), owner: null },
    open_questions: [{ id: 'D1', recommendation: 'Remove (recommended)' }],
  })
  f.issues.get('60005')!.fields.status = { name: 'Queued' }
  expect(await call('next_decision')).toMatchObject({ outcome: 'empty', card: null, open_questions: [] })
  f.issues.get('60004')!.fields.status = { name: 'Decision' }

  // Verify the tunnel facade exposes the approved Jira tool catalog cleanly
  const { port } = await readBridge()
  const installToken = (await readFile(join(f.root, 'mcp-token'), 'utf8')).trim()
  const callerToken = randomBytes(32).toString('hex')
  const facade = createTunnelFacade({
    configRoot: f.root,
    upstreamPort: port,
    installToken,
    caller: { id: 'decision-client', token: callerToken, allowView: true },
  })
  servers.push(facade.server)
  await facade.listen(0)
  const facadePort = (facade.server.address() as { port: number }).port
  const tunnelClient = new Client({ name: 'tunnel-decision-test', version: '1' })
  clients.push(tunnelClient)
  await tunnelClient.connect(new StreamableHTTPClientTransport(
    new URL(`http://127.0.0.1:${facadePort}/mcp`),
    { requestInit: { headers: { Authorization: `Bearer ${callerToken}` } } },
  ))
  const tunnelTools = (await tunnelClient.listTools()).tools
  const { base, jiraTools } = await loadApprovedTools()
  expect(() => compareCatalogs(tunnelTools, tunnelTools, base, jiraTools)).not.toThrow()
  const viaTunnel = JSON.parse((await tunnelClient.callTool({ name: 'next_decision', arguments: {} }) as { content: Array<{ text: string }> }).content[0]!.text)
  expect(viaTunnel.card.key).toBe('WORK-4')
}, 15_000)

it('handles answer_decision single/cancel path, audit, Queued move, coordinator notify, and retry idempotency', async () => {
  const f = await createDecisionFixture()
  f.issues.set('60010', f.make('60010', 'WORK-10', {
    [config.fields.owner]: { value: 'agent-a' },
    issuetype: { id: '99999', name: 'Story' },
    description: null, // Decision card without description must still move to Queued
    [config.fields.decisions]: jiraText('D1 [Open]: Proceed or cancel?\n  Option: Proceed (recommended)\n  Option: Cancel'),
  }))

  const { call, sources, readBridge } = await f.connect('Decision client')
  const bridge = await readBridge()

  expect(await call('next_decision')).toMatchObject({ outcome: 'available', card: { card_id: cardId('60010') } })
  const opId = 'answer-cancel-1'
  const answer = '  Cancel the rollout and clean up temporary state.  \r\n\tKeep the report.\n\n'
  const answered = await call('answer_decision', {
    card_id: cardId('60010'),
    operation_id: opId,
    question_id: 'D1',
    chosen_option: 'Cancel',
    answer,
  })
  expect(answered).toMatchObject({
    outcome: 'saved',
    code: 'confirmed',
    moved_to_queued: true,
    remaining_open_questions: [],
    notification: { state: 'queued' },
    card: {
      status: 'Queued',
      owner: 'agent-a',
      decision_questions: [{ id: 'D1', answer }],
    },
  })

  // Audit recorded in Tin Star SQLite audit with who, when, what
  const auditEvents = sources.leases.events().filter(row => row.type === 'decision-answered') as Array<{ card: string; detail: string }>
  expect(auditEvents).toHaveLength(1)
  expect(JSON.parse(auditEvents[0]!.detail)).toMatchObject({
    who: 'Decision client',
    when: expect.any(String),
    what: {
      operation_id: opId,
      question_id: 'D1',
      chosen_option: 'Cancel',
      answer,
      moved_to_queued: true,
      owner: 'agent-a',
    },
  })

  // Card comment recorded in Jira
  const issue = f.issues.get('60010')!
  expect(issue.comments).toHaveLength(1)
  expect(adfText(issue.comments[0]!.body)).toContain('Cancel the rollout and clean up temporary state.')
  expect(adfText(issue.comments[0]!.body)).toContain('Chosen option: Cancel')

  // Coordinator inbox note queued on existing Ask bridge and acknowledged
  const pending = await bridge.pending()
  expect(pending).toHaveLength(1)
  expect(pending[0]!.body).toContain('Owning home: agent-a')
  expect(pending[0]!.body).toContain('WORK-10')
  expect(pending[0]!.body).toContain('Owner: agent-a')
  expect((await bridge.ack(pending[0]!.request_id, pending[0]!.inbox_request_id)).status).toBe(200)
  expect(await bridge.pending()).toEqual([])

  // Simulate worker starting the card to In Progress, then retry same operation_id across restart
  issue.fields.status = { name: 'In Progress' }
  const restarted = await f.connect('Decision client')
  const writesBefore = f.requests.filter(r => r.method !== 'GET' && r.path !== 'search/jql').length
  const retry = await restarted.call('answer_decision', {
    card_id: cardId('60010'),
    operation_id: opId,
    question_id: 'D1',
    chosen_option: 'Cancel',
    answer,
  })
  expect(retry).toMatchObject({ outcome: 'saved', code: 'already-saved', card: { status: 'In Progress' } })
  expect(f.requests.filter(r => r.method !== 'GET' && r.path !== 'search/jql')).toHaveLength(writesBefore)
  expect(restarted.sources.leases.events().filter(row => row.type === 'decision-answered')).toHaveLength(1)
  expect(await bridge.pending()).toEqual([])

  // Conflicting inputs with same operation_id are rejected
  const conflict = await restarted.call('answer_decision', {
    card_id: cardId('60010'),
    operation_id: opId,
    question_id: 'D1',
    chosen_option: 'Proceed',
    answer: 'Changed mind',
  })
  expect(conflict).toMatchObject({ outcome: 'not-saved', code: 'invalid-work' })
}, 15_000)

it('supports multi-question cards and variant answered headers without premature Queued transition', async () => {
  const f = await createDecisionFixture()
  f.issues.set('60020', f.make('60020', 'WORK-20', {
    [config.fields.owner]: { value: 'agent-b' },
    [config.fields.decisions]: jiraText([
      'D1 [Answered A, 01 Dec 02:34Z]: Prior question?',
      '  Option: A',
      '  Option: B',
      '',
      'D2 [Open]: Second question?',
      '  Option: East',
      '  Option: West',
      '',
      'D3 [Open]: Third question?',
    ].join('\n')),
  }))

  const { call, readBridge } = await f.connect('Decision client')
  const bridge = await readBridge()

  // next_decision drops D1 (already answered via variant header) and serves D2 & D3
  const next1 = await call('next_decision')
  expect(next1).toMatchObject({
    outcome: 'available',
    card: { key: 'WORK-20' },
    open_questions: [
      { id: 'D2', question: 'Second question?', options: ['East', 'West'] },
      { id: 'D3', question: 'Third question?', options: [] },
    ],
  })

  // Answer D2 -> card stays in Decision with D3 remaining open, no premature coordinator notify
  const ansD2 = await call('answer_decision', {
    card_id: cardId('60020'),
    operation_id: 'multi-d2',
    question_id: 'D2',
    chosen_option: 'East',
    answer: 'Use East region.',
  })
  expect(ansD2).toMatchObject({
    outcome: 'saved',
    code: 'confirmed',
    moved_to_queued: false,
    remaining_open_questions: ['D3'],
    card: { status: 'Decision', owner: 'agent-b' },
  })
  expect(await bridge.pending()).toEqual([])

  // next_decision now drops both D1 and D2, returning only D3
  const next2 = await call('next_decision')
  expect(next2).toMatchObject({
    outcome: 'available',
    open_questions: [{ id: 'D3', question: 'Third question?' }],
  })

  // Answer D3 -> card moves to Queued with agent-b unchanged and notifies coordinator
  const ansD3 = await call('answer_decision', {
    card_id: cardId('60020'),
    operation_id: 'multi-d3',
    question_id: 'D3',
    answer: 'Ship with standard label.',
  })
  expect(ansD3).toMatchObject({
    outcome: 'saved',
    code: 'confirmed',
    moved_to_queued: true,
    remaining_open_questions: [],
    notification: { state: 'queued' },
    card: { status: 'Queued', owner: 'agent-b' },
  })
  expect(await bridge.pending()).toHaveLength(1)

  // Retry of D2 after card moved to Queued remains idempotent
  expect(await call('answer_decision', {
    card_id: cardId('60020'),
    operation_id: 'multi-d2',
    question_id: 'D2',
    chosen_option: 'East',
    answer: 'Use East region.',
  })).toMatchObject({ outcome: 'saved', code: 'already-saved' })

  // Verify jira_edit also tolerates variant answered headers on another card
  f.issues.set('60021', f.make('60021', 'WORK-21', {
    [config.fields.owner]: { value: 'agent-b' },
    [config.fields.decisions]: jiraText('D1 [Answered A, 01 Dec 02:34Z]: Pick one?\n  Option: A\n\nD2 [Open]: Pick two?\n  Option: X'),
  }))
  expect(await call('update_work', {
    kind: 'jira_edit',
    card_id: cardId('60021'),
    operation_id: 'jira-edit-variant',
    answers: [{ id: 'D2', answer: 'X' }],
  })).toMatchObject({
    outcome: 'saved',
    card: { decision_questions: [{ id: 'D1', answer: 'A, 01 Dec 02:34Z' }, { id: 'D2', answer: 'X' }] },
  })

}, 15_000)

it('recovers cleanly from interrupted PUT or transition during answer_decision without duplicating writes', async () => {
  const f = await createDecisionFixture()
  f.issues.set('60030', f.make('60030', 'WORK-30', {
    [config.fields.owner]: { value: 'agent-a' },
    [config.fields.decisions]: jiraText('D1 [Open]: Approve?\n  Option: Yes'),
  }))

  const { call, readBridge } = await f.connect('Decision client')
  const bridge = await readBridge()

  const input = { card_id: cardId('60030'), operation_id: 'recover-op', question_id: 'D1', answer: 'Approved.' }
  f.controls.dropBeforePut = true
  expect(await call('answer_decision', input)).toMatchObject({ outcome: 'not-saved' })

  // Drop connection right after PUT succeeds
  f.controls.dropAfterPut = true
  const afterPut = await call('answer_decision', {
    card_id: cardId('60030'),
    operation_id: 'recover-op',
    question_id: 'D1',
    answer: 'Approved.',
  })
  expect(afterPut).toMatchObject({ outcome: 'partially-saved', code: 'unconfirmed' })
  expect(f.issues.get('60030')!.fields.status.name).toBe('Decision')

  f.controls.dropBeforeTransition = true
  expect(await call('answer_decision', input)).toMatchObject({ outcome: 'partially-saved' })
  expect(f.issues.get('60030')!.fields.status.name).toBe('Decision')

  // Drop connection right before comment POST after transition succeeds on retry
  f.controls.dropBeforeComment = true
  const afterTransition = await call('answer_decision', {
    card_id: cardId('60030'),
    operation_id: 'recover-op',
    question_id: 'D1',
    answer: 'Approved.',
  })
  expect(afterTransition).toMatchObject({ outcome: 'partially-saved', code: 'unconfirmed' })
  expect(f.issues.get('60030')!.fields.status.name).toBe('Queued')

  // Final retry posts comment, queues notification, records audit, without re-editing or re-transitioning
  const putCountBefore = f.requests.filter(r => r.method === 'PUT').length
  const transCountBefore = f.requests.filter(r => r.method === 'POST' && r.path.endsWith('/transitions')).length
  const final = await call('answer_decision', {
    card_id: cardId('60030'),
    operation_id: 'recover-op',
    question_id: 'D1',
    answer: 'Approved.',
  })
  expect(final).toMatchObject({ outcome: 'saved', code: 'confirmed', moved_to_queued: true, notification: { state: 'queued' } })
  expect(f.requests.filter(r => r.method === 'PUT')).toHaveLength(putCountBefore)
  expect(f.requests.filter(r => r.method === 'POST' && r.path.endsWith('/transitions'))).toHaveLength(transCountBefore)
  expect(f.issues.get('60030')!.comments).toHaveLength(1)
  expect(await bridge.pending()).toHaveLength(1)

  // Stale search index still returning 60030 does not make next_decision loop on an answered card
  f.controls.staleSearchIds.add('60030')
  f.issues.set('60031', f.make('60031', 'WORK-31', {
    [config.fields.owner]: { value: 'agent-a' },
    [config.fields.decisions]: jiraText('D1 [Open]: Next card?'),
  }))
  expect(await call('next_decision')).toMatchObject({ outcome: 'available', card: { key: 'WORK-31' } })
})

it('returns misfiled Decision cards to Queued for the same Owner via return_to_mate with audit and idempotency', async () => {
  const f = await createDecisionFixture()
  f.issues.set('60040', f.make('60040', 'WORK-40', {
    [config.fields.owner]: { value: 'agent-a' },
    [config.fields.decisions]: jiraText('D1 [Open]: Missing benchmark numbers?'),
  }))

  const { client, call, sources, readBridge } = await f.connect('Decision client')
  const bridge = await readBridge()

  const multiline = await client.callTool({
    name: 'return_to_mate',
    arguments: { card_id: cardId('60040'), operation_id: 'bad-reason', reason: 'Line 1\nLine 2' },
  })
  expect(multiline.isError).toBe(true)

  const returned = await call('return_to_mate', {
    card_id: cardId('60040'),
    operation_id: 'return-op-1',
    reason: 'Needs benchmark evidence from the owning agent before decision.',
  })
  expect(returned).toMatchObject({
    outcome: 'saved',
    code: 'confirmed',
    moved_to_queued: true,
    owner: 'agent-a',
    notification: { state: 'queued' },
    card: {
      status: 'Queued',
      owner: 'agent-a',
      decision_questions: [{ id: 'D1', question: 'Missing benchmark numbers?' }],
    },
  })

  // Audit & comment & notification
  const auditEvents = sources.leases.events().filter(row => row.type === 'decision-returned') as Array<{ detail: string }>
  expect(auditEvents).toHaveLength(1)
  expect(JSON.parse(auditEvents[0]!.detail)).toMatchObject({
    who: 'Decision client',
    when: expect.any(String),
    what: { operation_id: 'return-op-1', owner: 'agent-a', reason: 'Needs benchmark evidence from the owning agent before decision.', moved_to_queued: true },
  })
  expect(adfText(f.issues.get('60040')!.comments[0]!.body)).toContain('Needs benchmark evidence from the owning agent before decision.')
  expect(await bridge.pending()).toHaveLength(1)

  // Retry is idempotent
  const writesBefore = f.requests.filter(r => r.method !== 'GET' && r.path !== 'search/jql').length
  expect(await call('return_to_mate', {
    card_id: cardId('60040'),
    operation_id: 'return-op-1',
    reason: 'Needs benchmark evidence from the owning agent before decision.',
  })).toMatchObject({ outcome: 'saved', code: 'already-saved', card: { status: 'Queued', owner: 'agent-a' } })
  expect(f.requests.filter(r => r.method !== 'GET' && r.path !== 'search/jql')).toHaveLength(writesBefore)
})

it('preserves an empty Owner on both decision write paths', async () => {
  const f = await createDecisionFixture()
  f.issues.set('60050', f.make('60050', 'WORK-50', {
    [config.fields.decisions]: jiraText('D1 [Open]: Approve?'),
  }))
  const misfiled = f.make('60051', 'WORK-51')
  delete misfiled.fields[config.fields.decisions]
  f.issues.set('60051', misfiled)
  const { call } = await f.connect()
  expect(await call('update_work', {
    kind: 'jira_edit', card_id: cardId('60050'), operation_id: 'decision-tool:answer:shared', name: 'Updated title',
  })).toMatchObject({ outcome: 'saved' })
  delete f.issues.get('60050')!.fields[config.fields.owner]
  delete misfiled.fields[config.fields.owner]
  expect(await call('next_decision')).toMatchObject({ outcome: 'available', card: { card_id: cardId('60050'), owner: null } })
  const answer = { card_id: cardId('60050'), operation_id: 'shared', question_id: 'D1', answer: 'Approved.' }
  expect(await call('answer_decision', answer)).toMatchObject({ outcome: 'saved', card: { status: 'Queued', owner: null } })
  expect(await call('answer_decision', answer)).toMatchObject({ code: 'already-saved', card: { owner: null } })
  expect(await call('next_decision')).toMatchObject({ outcome: 'available', card: { card_id: cardId('60051'), owner: null } })
  const input = { card_id: cardId('60051'), operation_id: 'shared', reason: 'No decision needed.' }
  f.controls.dropBeforeTransition = true
  expect(await call('return_to_mate', input)).toMatchObject({ outcome: 'not-saved' })
  expect(await call('return_to_mate', input)).toMatchObject({ outcome: 'saved', card: { status: 'Queued', owner: null } })
  expect(await call('return_to_mate', input)).toMatchObject({ code: 'already-saved', reason: input.reason, card: { owner: null } })
})

it.each(['answer_decision', 'return_to_mate'])('rejects confirmation when Jira changes Owner during %s', async tool => {
  const f = await createDecisionFixture()
  f.issues.set('60060', f.make('60060', 'WORK-60', {
    [config.fields.owner]: { value: 'agent-a' },
    [config.fields.decisions]: jiraText('D1 [Open]: Approve?'),
  }))
  const { call, sources, readBridge } = await f.connect()
  f.controls.changedOwner = true
  const input = {
    card_id: cardId('60060'), operation_id: 'changed-owner',
    ...(tool === 'answer_decision' ? { question_id: 'D1', answer: 'Approved.' } : { reason: 'No decision needed.' }),
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    expect(await call(tool, input)).toMatchObject({ outcome: 'partially-saved', code: 'unconfirmed' })
  }
  expect(f.requests.filter(r => r.method === 'POST' && r.path.endsWith('/transitions'))).toHaveLength(1)
  expect(f.requests.find(r => r.method === 'POST' && r.path.endsWith('/transitions'))!.body.historyMetadata)
    .toEqual({ type: 'tinstar.caller', extraData: { caller: 'Decision reviewer' } })
  expect(f.issues.get('60060')!.comments).toHaveLength(0)
  expect(sources.leases.events().filter(row =>
    row.type === 'decision-answered' || row.type === 'decision-returned',
  )).toHaveLength(0)
  expect(await (await readBridge()).pending()).toEqual([])
})

it.each(['before retry', 'during transition preflight'])('keeps a newly opened question in Decision when added %s', async when => {
  const f = await createDecisionFixture()
  const issue = f.make('60070', 'WORK-70', {
    [config.fields.decisions]: jiraText('D1 [Open]: Approve?'),
  })
  f.issues.set(issue.id, issue)
  const { call, readBridge, sources } = await f.connect()
  const addQuestion = () => {
    issue.fields[config.fields.decisions] = jiraText(adfText(issue.fields[config.fields.decisions]) + '\n\nD2 [Open]: When?')
  }
  const input = { card_id: cardId(issue.id), operation_id: 'changed-questions', question_id: 'D1', answer: 'Yes.' }
  if (when === 'before retry') {
    f.controls.dropBeforePut = true
    expect(await call('answer_decision', input)).toMatchObject({ outcome: 'not-saved' })
    await call('update_work', {
      kind: 'jira_edit', card_id: input.card_id, operation_id: 'add-question',
      add_questions: [{ id: 'D2', question: 'When?' }],
    })
  } else {
    f.onHistoryRead(addQuestion)
  }
  expect(await call('answer_decision', input)).toMatchObject({
    outcome: 'saved', moved_to_queued: false, remaining_open_questions: ['D2'],
    card: { status: 'Decision', decision_questions: [{ id: 'D1', answer: 'Yes.' }, { id: 'D2', question: 'When?' }] },
  })
  expect(f.requests.filter(r => r.method === 'POST' && r.path.endsWith('/transitions'))).toHaveLength(0)
  expect(issue.comments).toHaveLength(1)
  expect(await (await readBridge()).pending()).toEqual([])
  const event = sources.leases.events().find(row => row.type === 'decision-answered')!
  expect(JSON.parse(event.detail as string)).toMatchObject({ what: { moved_to_queued: false } })
}, 15_000)

it.each(['answer_decision', 'return_to_mate'])('scopes %s notifications to the caller and persists only replay metadata', async tool => {
  const f = await createDecisionFixture()
  const issue = f.make('60071', 'WORK-71', { description: jiraText('Private card description') })
  f.issues.set(issue.id, issue)
  const first = await f.connect('First reviewer')
  const second = await f.connect('Second reviewer', first.fleet)
  const bridge = await first.readBridge()
  for (const [reviewer, words] of [[first, 'First private reply'], [second, 'Second private reply']] as const) {
    issue.fields.status = { name: 'Decision' }
    issue.fields[config.fields.decisions] = jiraText('D1 [Open]: Approve?')
    const input = {
      card_id: cardId(issue.id), operation_id: 'reused-id',
      ...(tool === 'answer_decision' ? { question_id: 'D1', answer: words } : { reason: words }),
    }
    expect(await reviewer.call(tool, input)).toMatchObject({ outcome: 'saved', notification: { state: 'queued' } })
    expect(await reviewer.call(tool, input)).toMatchObject({ code: 'already-saved' })
  }
  const pending = await bridge.pending()
  expect(pending).toHaveLength(2)
  expect(new Set(pending.map(item => item.request_id)).size).toBe(2)
  expect(pending.map(item => item.body)).toEqual(expect.arrayContaining([
    expect.stringContaining('First private reply'), expect.stringContaining('Second private reply'),
  ]))
  const receipts = JSON.parse(await readFile(join(f.root, 'workflow-create-receipts.json'), 'utf8'))
  expect(Object.values(receipts).map((receipt: any) => receipt.decisionTool.outcome)).toEqual(
    tool === 'answer_decision' ? [{ remaining_open_questions: [] }, { remaining_open_questions: [] }] : [{}, {}],
  )
}, 15_000)

it('does not record owner-chatgpt attribution on answer_decision without a valid grant proof while preserving other callers', async () => {
  const f = await createDecisionFixture()
  const issue = f.make('60081', 'WORK-81', {
    [config.fields.owner]: { value: 'agent-a' },
    [config.fields.decisions]: jiraText('D1 [Open]: Approve?'),
  })
  f.issues.set(issue.id, issue)
  const { sources, readBridge } = await f.connect('Decision reviewer')
  const bridge = await readBridge()
  const { port } = bridge
  const token = (await readFile(join(f.root, 'mcp-token'), 'utf8')).trim()
  const ownerToken = randomBytes(32).toString('hex')
  const ownerTokenFile = join(f.root, 'owner-caller-token')
  await writeFile(ownerTokenFile, `Bearer ${ownerToken}\n`, { mode: 0o600 })
  const baseSettings = JSON.parse(await readFile(join(f.root, 'config.json'), 'utf8'))
  const saveGrant = async (granted: boolean) => {
    await writeFile(join(f.root, 'config.json'), JSON.stringify({
      ...baseSettings,
      ask: { ownerLogins: ['owner@example.test'], bridgeToken: randomBytes(32).toString('hex') },
      mcp: { prReadGrants: granted ? [{ callerId: 'owner-chatgpt', callerTokenFile: ownerTokenFile, ownerLogin: 'owner@example.test' }] : [] },
    }))
  }
  const callOverHttp = async (opId: string, answer: string, caller?: string, proof?: string) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/reconciliation/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${token}`,
        ...(caller ? { 'X-Tinstar-Caller': caller } : {}),
        ...(proof ? { 'X-Tinstar-Caller-Authorization': proof } : {}),
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'answer_decision',
          arguments: { card_id: cardId(issue.id), operation_id: opId, question_id: 'D1', answer },
        },
      }),
    })
    const payload = await res.json() as { result: { content: Array<{ text: string }> } }
    return JSON.parse(payload.result.content[0]!.text)
  }
  const resetDecision = () => {
    issue.fields.status = { name: 'Decision' }
    issue.fields[config.fields.decisions] = jiraText('D1 [Open]: Approve?')
  }

  // 1. Missing grant, missing proof, and wrong proof all fall back to Tin Star MCP.
  await saveGrant(false)
  for (const [opId, proof] of [
    ['ans-no-grant-no-proof', undefined],
    ['ans-no-grant-with-proof', `Bearer ${ownerToken}`],
  ] as const) {
    resetDecision()
    expect(await callOverHttp(opId, `Reply ${opId}`, 'owner-chatgpt', proof)).toMatchObject({ outcome: 'saved' })
  }
  await saveGrant(true)
  for (const [opId, proof] of [
    ['ans-missing-proof', undefined],
    ['ans-wrong-proof', 'Bearer wrong-owner-proof'],
  ] as const) {
    resetDecision()
    expect(await callOverHttp(opId, `Reply ${opId}`, 'owner-chatgpt', proof)).toMatchObject({ outcome: 'saved' })
  }

  const unverifiedEvents = sources.leases.events().filter(row => row.type === 'decision-answered') as Array<{ detail: string }>
  expect(unverifiedEvents).toHaveLength(4)
  expect(unverifiedEvents.map(row => JSON.parse(row.detail).who)).toEqual(['Tin Star MCP', 'Tin Star MCP', 'Tin Star MCP', 'Tin Star MCP'])
  expect(issue.comments.slice(0, 4).map(c => adfText(c.body))).toEqual([
    expect.stringContaining('via Tin Star (Tin Star MCP)'),
    expect.stringContaining('via Tin Star (Tin Star MCP)'),
    expect.stringContaining('via Tin Star (Tin Star MCP)'),
    expect.stringContaining('via Tin Star (Tin Star MCP)'),
  ])
  for (const item of await bridge.pending()) expect(item.body).toContain('Answered by: Tin Star MCP')

  // 2. Valid grant + proof records owner-chatgpt.
  resetDecision()
  expect(await callOverHttp('ans-verified-owner', 'Verified owner reply', 'owner-chatgpt', `Bearer ${ownerToken}`)).toMatchObject({ outcome: 'saved' })
  const latestEvent = sources.leases.events().filter(row => row.type === 'decision-answered').at(-1) as { detail: string }
  expect(JSON.parse(latestEvent.detail).who).toBe('owner-chatgpt')
  expect(adfText(issue.comments[0]!.body)).toContain('via Tin Star (owner-chatgpt)')
  expect((await bridge.pending()).at(-1)!.body).toContain('Answered by: owner-chatgpt')

  // 3. Another caller name remains unchanged.
  resetDecision()
  expect(await callOverHttp('ans-other-caller', 'Reviewer reply', 'Standard Reviewer')).toMatchObject({ outcome: 'saved' })
  const otherEvent = sources.leases.events().filter(row => row.type === 'decision-answered').at(-1) as { detail: string }
  expect(JSON.parse(otherEvent.detail).who).toBe('Standard Reviewer')
  expect(adfText(issue.comments[0]!.body)).toContain('via Tin Star (Standard Reviewer)')
}, 15_000)
