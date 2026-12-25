import { afterEach, describe, expect, it, vi } from 'vitest'
import * as predicates from '../predicates'
import { Ajv2020 } from 'ajv/dist/2020'
import addFormats from 'ajv-formats'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { workflowToken } from '../../../../event-publisher/ownerRouting.js'
import { fixtureQueue, fixtureScene, fixtureSources } from '../../../../test-fixtures/reconciliation/scenes'
import { CardLeases } from '../../reconciliation/cardLeases'
import { loadReconciliationConfig, type JiraWorkConfig } from '../../reconciliation/config'
import { JiraWork } from '../../reconciliation/jiraWork'
import { jiraTransitions, jiraVerbs } from '../../reconciliation/jiraWorkRules'
import { installToken, ReconciliationMcp } from '../../reconciliation/mcp'
import { TswTendHandler, type TendJiraAdapter } from '../../reconciliation/tswTend'
import { buildWorkerLinkReport } from '../../reconciliation/workerLinkReport'
import { WorkWaits } from '../../reconciliation/workWaits'
import { EventerService, type CardWaitFaultStep } from '../service'
import { createJiraCardWaitAdapter } from '../../reconciliation/cardWaitBridge'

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
const response = (value: unknown, status = 200) => value === undefined
  ? new Response(null, { status })
  : new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })

const cloudId = '11111111-2222-4333-8444-555555555555'
const jiraUrl = 'https://demo.atlassian.net'
const jiraConfig: JiraWorkConfig = {
  mode: 'work',
  url: jiraUrl,
  cloudId,
  projectId: '10001',
  token: 'demo-scoped-jira-token',
  issueTypes: { Task: '10100', Epic: '10101' },
  fields: {
    owner: 'customfield_11001',
    decisions: 'customfield_11002',
    blockerType: 'customfield_11003',
    blockerTarget: 'customfield_11004',
    blockerCondition: 'customfield_11005',
    nextCheckInAt: 'customfield_11006',
  },
  blocksLinkTypeId: '10000',
}

const linkTypes = [
  { id: '10000', name: 'Blocks', inward: 'is blocked by', outward: 'blocks' },
  { id: '10001', name: 'Relates', inward: 'relates to', outward: 'relates to' },
]

const transitions = jiraVerbs.flatMap((name, index) => jiraTransitions[name][1].map((to, destination) => ({
  id: String(index * 10 + destination + 1),
  name,
  to: { name: to },
})))

interface FixtureIssue {
  id: string
  key: string
  fields: Record<string, any>
  properties: Record<string, unknown>
  comments: Array<{ id: string; body: unknown; created: string; updated: string; author: { accountId: string }; visibility?: unknown }>
  links: Array<{ id: string; type: typeof linkTypes[number]; direction: 'inward' | 'outward'; targetId: string }>
}

function createJiraFixture() {
  const issues = new Map<string, FixtureIssue>()
  const history = new Map<string, Array<{ id: string; created: string; author: { accountId: string }; items: Array<{ field?: string; fieldId?: string; fromString: string | null; toString: string | null }> }>>()
  const requests: Array<{ method: string; path: string; body?: any }> = []
  let nextIssueId = 90101
  let nextCommentId = 500
  let nextLinkId = 8001

  const controls = {
    unavailableReads: 0,
    unavailableWrites: 0,
    rejectNextTransitionStatus: 0,
    denyResolveWait: false,
    loseTransitionResponse: false,
    rejectNextAudit: 0,
    rejectNextStage: 0,
    loseEditResponse: false,
  }

  const appendHistory = (id: string, items: Array<{ field?: string; fieldId?: string; fromString: string | null; toString: string | null }>) => {
    const entries = history.get(id) ?? []
    entries.push({
      id: String(entries.length + 1),
      created: '2026-10-15T14:00:00.000Z',
      author: { accountId: 'demo-service' },
      items,
    })
    history.set(id, entries)
  }

  const addIssue = (opts: {
    id?: string
    key?: string
    summary?: string
    status?: string
    owner?: string | null
    description?: string | null
    flagged?: boolean
    decisions?: unknown
    blocker?: { type: 'Actor' | 'Event'; target: string; unblocks_when: string } | null
    dueDate?: string | null
    nextCheckInAt?: string | null
  } = {}) => {
    const id = opts.id ?? String(nextIssueId++)
    const key = opts.key ?? `DEMO-${id.slice(-3)}`
    const f = jiraConfig.fields
    const issue: FixtureIssue = {
      id,
      key,
      fields: {
        project: { id: jiraConfig.projectId, key: 'DEMO' },
        issuetype: { id: jiraConfig.issueTypes.Task, name: 'Task' },
        summary: opts.summary ?? `Task ${key}`,
        status: { name: opts.status ?? 'In Progress' },
        updated: '2026-10-15T14:00:00.000Z',
        duedate: opts.dueDate ?? null,
        labels: [],
        assignee: null,
        description: opts.description ?? 'Instructions: Perform the demo step.\nSuccess criteria: Verification passes cleanly.',
        attachment: [],
        customfield_11099: opts.flagged ? [{ value: 'Impediment' }] : [],
        [f.owner]: opts.owner === undefined ? { value: 'mate-alpha' } : (opts.owner ? { value: opts.owner } : null),
        [f.decisions]: opts.decisions ?? null,
        [f.blockerType]: opts.blocker ? { value: opts.blocker.type } : null,
        [f.blockerTarget]: opts.blocker ? opts.blocker.target : null,
        [f.blockerCondition]: opts.blocker ? opts.blocker.unblocks_when : null,
        [f.nextCheckInAt!]: opts.nextCheckInAt ?? null,
      },
      properties: {},
      comments: [],
      links: [],
    }
    issues.set(id, issue)
    appendHistory(id, [{ fieldId: 'status', fromString: 'Queued', toString: issue.fields.status.name }])
    return issue
  }

  const addLink = (fromId: string, toId: string, type = linkTypes[0]!) => {
    const linkId = String(nextLinkId++)
    issues.get(fromId)!.links.push({ id: linkId, type, direction: 'inward', targetId: toId })
    issues.get(toId)!.links.push({ id: linkId, type, direction: 'outward', targetId: fromId })
    return linkId
  }

  const fetcher: typeof fetch = async (rawUrl, init) => {
    const url = new URL(String(rawUrl))
    const path = url.pathname.replace(`/ex/jira/${cloudId}/rest/api/3/`, '')
    const method = init?.method ?? 'GET'
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    requests.push({ method, path, body })

    if (method === 'GET' && controls.unavailableReads > 0) {
      controls.unavailableReads--
      return response({}, 503)
    }
    if (method !== 'GET' && path !== 'search/jql' && controls.unavailableWrites > 0) {
      controls.unavailableWrites--
      return response({}, 503)
    }

    if (path === 'myself') return response({ accountId: 'demo-service' })
    if (path === 'serverInfo') return response({ serverTime: '2026-10-15T14:00:00.000Z' })
    if (path === 'mypermissions') {
      return response({
        permissions: {
          BROWSE_PROJECTS: { havePermission: true },
          EDIT_ISSUES: { havePermission: true },
          ADD_COMMENTS: { havePermission: true },
          TRANSITION_ISSUES: { havePermission: true },
        },
      })
    }
    if (path === 'search/jql') {
      const jql = String(body?.jql ?? '')
      const matched = [...issues.values()].filter(i => {
        if (jql.includes('status = "Waiting For"') && i.fields.status.name !== 'Waiting For') return false
        if (jql.includes('cf[11003] = "Event"') && i.fields[jiraConfig.fields.blockerType]?.value !== 'Event') return false
        return true
      })
      return response({
        isLast: true,
        issues: matched.map(i => ({
          id: i.id,
          key: i.key,
          fields: {
            ...i.fields,
            issuelinks: i.links.map(l => {
              const tgt = issues.get(l.targetId)!
              return {
                id: l.id,
                type: l.type,
                [l.direction === 'inward' ? 'inwardIssue' : 'outwardIssue']: {
                  id: tgt.id,
                  key: tgt.key,
                  fields: { status: tgt.fields.status },
                },
              }
            }),
          },
        })),
      })
    }

    const issueMatch = /^issue\/([^/]+)(?:\/(.+))?$/.exec(path)
    if (!issueMatch) throw new Error(`Unexpected Jira path: ${method} ${path}`)
    const idOrKey = issueMatch[1]!
    const sub = issueMatch[2]
    const issue = issues.get(idOrKey) ?? [...issues.values()].find(i => i.key === idOrKey)
    if (!issue) return response({}, 404)

    if (!sub) {
      if (method === 'GET') {
        return response({
          id: issue.id,
          key: issue.key,
          fields: {
            ...issue.fields,
            issuelinks: issue.links.map(l => {
              const tgt = issues.get(l.targetId)!
              return {
                id: l.id,
                type: l.type,
                [l.direction === 'inward' ? 'inwardIssue' : 'outwardIssue']: {
                  id: tgt.id,
                  key: tgt.key,
                  fields: { status: tgt.fields.status },
                },
              }
            }),
          },
          properties: issue.properties,
        })
      }
      if (method === 'PUT') {
        if (controls.rejectNextStage) {
          const status = controls.rejectNextStage
          controls.rejectNextStage = 0
          return response({}, status)
        }
        const changes: Array<{ field?: string; fieldId?: string; fromString: string | null; toString: string | null }> = []
        for (const [k, v] of Object.entries(body?.fields ?? {})) {
          const prev = issue.fields[k]
          issue.fields[k] = v
          const toStr = v && typeof v === 'object' && 'value' in (v as any) ? String((v as any).value) : (v == null ? null : String(v))
          const fromStr = prev && typeof prev === 'object' && 'value' in (prev as any) ? String((prev as any).value) : (prev == null ? null : String(prev))
          changes.push({ fieldId: k, fromString: fromStr, toString: toStr })
        }
        if (changes.length) appendHistory(issue.id, changes)
        if (body?.update?.comment) {
          for (const entry of body.update.comment) {
            issue.comments.unshift({
              id: String(++nextCommentId),
              body: entry.add.body,
              created: '2026-10-15T14:00:01.000Z',
              updated: '2026-10-15T14:00:01.000Z',
              author: { accountId: 'demo-service' },
            })
          }
        }
        if (body?.update?.labels) {
          for (const op of body.update.labels) {
            if (op.add && !issue.fields.labels.includes(op.add)) issue.fields.labels.push(op.add)
            if (op.remove) issue.fields.labels = issue.fields.labels.filter((l: string) => l !== op.remove)
          }
        }
        issue.fields.updated = new Date(Date.parse(issue.fields.updated) + 1000).toISOString()
        if (controls.loseEditResponse) {
          controls.loseEditResponse = false
          throw new Error('Dropped Jira edit response')
        }
        return response(undefined, 204)
      }
    }

    if (sub === 'transitions') {
      if (method === 'GET') {
        const currentStatus = issue.fields.status.name
        const available = transitions.filter(t => {
          const [from] = jiraTransitions[t.name as keyof typeof jiraTransitions]
          if (!from.includes(currentStatus)) return false
          if (controls.denyResolveWait && t.name === 'Resolve Wait') return false
          return true
        })
        return response({ transitions: available })
      }
      if (method === 'POST') {
        if (controls.rejectNextTransitionStatus > 0) {
          const code = controls.rejectNextTransitionStatus
          controls.rejectNextTransitionStatus = 0
          return response({ errorMessages: ['Transition rejected by workflow validator'] }, code)
        }
        const t = transitions.find(x => x.id === body?.transition?.id)
        if (!t) return response({ errorMessages: ['Invalid transition'] }, 400)
        const prev = issue.fields.status.name
        issue.fields.status = { name: t.to.name }
        issue.fields.updated = new Date(Date.parse(issue.fields.updated) + 1000).toISOString()
        appendHistory(issue.id, [{ fieldId: 'status', fromString: prev, toString: t.to.name }])
        if (controls.loseTransitionResponse) {
          controls.loseTransitionResponse = false
          throw new Error('Dropped Jira transition response')
        }
        return response(undefined, 204)
      }
    }

    if (sub === 'comment') {
      if (method === 'GET') {
        return response({ startAt: 0, total: issue.comments.length, comments: issue.comments })
      }
      if (method === 'POST') {
        if (controls.rejectNextAudit) {
          const status = controls.rejectNextAudit
          controls.rejectNextAudit = 0
          return response({}, status)
        }
        const id = String(++nextCommentId)
        issue.comments.unshift({
          id,
          body: body.body,
          created: '2026-10-15T14:00:02.000Z',
          updated: '2026-10-15T14:00:02.000Z',
          author: { accountId: 'demo-service' },
        })
        return response({ id }, 201)
      }
    }

    if (sub?.startsWith('comment/') && method === 'GET') {
      const commentId = sub.slice('comment/'.length)
      const comment = issue.comments.find(c => c.id === commentId)
      return comment ? response(comment) : response({}, 404)
    }

    if (sub === 'changelog') {
      const startAt = Number(url.searchParams.get('startAt') ?? '0')
      const values = history.get(issue.id) ?? []
      const maxResults = Number(url.searchParams.get('maxResults') ?? 100)
      return response({ startAt, total: values.length, values: values.slice(startAt, startAt + maxResults) })
    }

    throw new Error(`Unexpected Jira subresource: ${method} ${path}`)
  }

  return { issues, requests, controls, appendHistory, addIssue, addLink, fetcher }
}

async function setupStack(options: {
  closedWatchRetentionMs?: number
  alphaCallerId?: string
  onCardWaitStep?: (step: CardWaitFaultStep, operationId: string) => void | Promise<void>
  holdPhrases?: string[]
  holdOwners?: string[]
  neverQueue?: string[]
  flaggedField?: string
  nowMs?: number
  mateLabels?: string[]
  includeEventer?: boolean
  requireWaitRegistration?: boolean | 'omitted'
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'eventer-card-waits-'))
  dirs.push(root)

  const mcpToken = installToken(root)
  const alphaCallerId = options.alphaCallerId ?? 'mate-alpha'
  const alphaToken = randomBytes(32).toString('hex')
  const alphaTokenFile = join(root, 'alpha.key')
  writeFileSync(alphaTokenFile, `Bearer ${alphaToken}\n`, { mode: 0o600 })

  const betaToken = randomBytes(32).toString('hex')
  const betaTokenFile = join(root, 'beta.key')
  writeFileSync(betaTokenFile, `Bearer ${betaToken}\n`, { mode: 0o600 })

  const mateAlphaHome = join(root, 'mates', 'mate-alpha')
  const mateBetaHome = join(root, 'mates', 'mate-beta')
  for (const home of [mateAlphaHome, mateBetaHome]) {
    mkdirSync(join(home, 'bin'), { recursive: true })
    writeFileSync(join(home, 'bin', 'fm-inbox.sh'), `#!/bin/sh
set -eu
REQ="$3"
cat > "$FM_HOME/last-note-$REQ.txt"
printf '%s\\n' "$REQ" >> "$FM_HOME/delivered-ids.log"
printf '{"schema":"fm-inbox-note.v1","request_id":"%s","id":"note-%s","saved":true,"announced":true}\\n' "$REQ" "$REQ"
`, { mode: 0o700 })
  }

  const includeEventer = options.includeEventer ?? true
  const reqWait = options.requireWaitRegistration ?? true
  const mateLabels = options.mateLabels ?? []

  const cfg = {
    mcp: {
      mateLabels,
      operatorLabels: ['operator-main'],
      callerGrants: [
        { callerId: alphaCallerId, callerTokenFile: alphaTokenFile, kind: 'mate', mate: 'mate-alpha', home: mateAlphaHome },
        { callerId: 'mate-beta', callerTokenFile: betaTokenFile, kind: 'mate', mate: 'mate-beta', home: mateBetaHome },
      ],
    },
    reconciliation: {
      jira: jiraConfig,
      tswTend: {
        enabled: false,
        dryRun: false,
        projectKeys: ['DEMO'],
        fields: { ...(options.flaggedField ? { flagged: options.flaggedField } : {}) },
        neverQueue: options.neverQueue ?? [],
        holdOwners: options.holdOwners ?? [],
        holdPhrases: options.holdPhrases ?? [],
      },
      ...(includeEventer
        ? {
            eventer: {
              ...(reqWait === 'omitted' ? {} : { requireWaitRegistration: reqWait }),
              retention: { maxEvents: 200, maxDeltas: 1000, maxAgeMs: null, processedRetentionMs: null, closedWatchRetentionMs: options.closedWatchRetentionMs ?? null },
              targets: [
                { target_id: 'target:mate:mate-alpha', kind: 'mate', mate: 'mate-alpha', home: mateAlphaHome, local: true },
                { target_id: 'target:mate:mate-beta', kind: 'mate', mate: 'mate-beta', home: mateBetaHome, local: true },
              ],
              delivery: { maxAttempts: 5, initialBackoffMs: 100, maxBackoffMs: 1000, timeoutMs: 2000 },
            },
          }
        : {}),
    },
  }
  writeFileSync(join(root, 'config.json'), JSON.stringify(cfg), { mode: 0o600 })

  const loaded = loadReconciliationConfig(root)
  const jiraFixture = createJiraFixture()
  const jiraWork = new JiraWork(jiraConfig, root, jiraFixture.fetcher)
  let nowMs = options.nowMs ?? Date.parse('2026-10-15T14:00:00Z')

  const makeAdapter = () => createJiraCardWaitAdapter({
    jiraWork,
    getTendPolicy: () => loaded.tswTendPolicy,
    mateLabels: ['mate-alpha', 'mate-beta'],
    callerGrantIds: cfg.mcp.callerGrants,
  })

  const eventer = loaded.eventer
    ? new EventerService(loaded.eventer, {
        configRoot: root,
        now: () => nowMs,
        cardWaitAdapter: makeAdapter(),
        onCardWaitStep: options.onCardWaitStep,
      })
    : undefined

  const mcp = new ReconciliationMcp({
    jiraWork,
    scene: async () => fixtureScene(),
    card: async () => ({ outcome: 'available' }),
    queue: async () => fixtureQueue(),
    workerLinkReport: async () => buildWorkerLinkReport(fixtureSources()),
  }, root, undefined, undefined, () => new Date(nowMs), eventer)

  const server = createServer(async (req, res) => {
    if (await mcp.handle(req, res)) return
    res.writeHead(404).end()
  })
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  const baseUrl = `http://127.0.0.1:${port}`

  const connect = async (headers: Record<string, string> = {}) => {
    const client = new Client({ name: 'card-waits-test', version: '1' })
    clients.push(client)
    await client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/api/reconciliation/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${mcpToken}`, ...headers } },
    }))
    return client
  }

  const alphaAuth = { 'X-Tinstar-Caller': alphaCallerId, 'X-Tinstar-Caller-Authorization': `Bearer ${alphaToken}` }
  const betaAuth = { 'X-Tinstar-Caller': 'mate-beta', 'X-Tinstar-Caller-Authorization': `Bearer ${betaToken}` }
  const cardId = (issueId: string) => `jira:demo.atlassian.net:${jiraConfig.projectId}:${issueId}`

  return {
    root,
    loaded,
    jiraFixture,
    jiraWork,
    eventer: eventer!,
    mcp,
    mateAlphaHome,
    mateBetaHome,
    alphaAuth,
    betaAuth,
    connect,
    cardId,
    makeAdapter,
    getNow: () => nowMs,
    advanceMs: (ms: number) => { nowMs += ms },
  }
}

describe('Eventer card wait integration (Criteria 1-7)', () => {
  const blocker = { type: 'Event' as const, target: 'org/demo-app#71', unblocks_when: 'PR 71 merges' }
  const condition = { type: 'next_occurrence' as const, family: 'github' as const, event_type: 'pr.merged', filters: [] }
  const block = (card_id: string, operation_id: string) => ({
    card_id, operation_id, verb: 'Block', blocker, next_check_in: '2099-02-01', listener: { condition },
  })
  const publish = (s: Awaited<ReturnType<typeof setupStack>>, id: string) => {
    s.advanceMs(100)
    const time = new Date(s.getNow()).toISOString()
    return s.eventer.store.ingestFact({
      kind: 'fact', event_id: id, source_id: 'github:org/demo-app', environment: 'prod',
      family: 'github', event_type: 'pr.merged', subject: { type: 'pr', id: 'org/demo-app#71' },
      observed_at: time, occurred_at: time, timing_honesty: 'source_occurred',
      summary: 'PR 71 merged', evidence_pointer: id, fields: { pr_number: 71 },
    }, s.getNow())
  }

  const sha = 'Ab'.repeat(20)
  const token = workflowToken(sha.toLowerCase())
  const workflow = `tinstar.coordinator.workflow.${token}.${token}.${token}`
  const release = 'tinstar.state.release.cmsandbox.prod'
  const otherRelease = 'tinstar.state.release.other'
  const eq = (field: string, value: string) => ({ field, op: 'eq', value })
  const stateWait = (topic: string, ...filters: { field: string; op: string; value?: string | string[] }[]) => ({ type: 'current_state', topic, filters })
  const observe = (s: Awaited<ReturnType<typeof setupStack>>, topic: string, state: Record<string, string>) => {
    s.advanceMs(100)
    s.eventer.store.ingestState({
      kind: 'state', event_id: String(s.getNow()), source_id: 'fixture', environment: 'fixture',
      family: topic === workflow ? 'ci' : 'release', topic, subject: { type: 'resource', id: topic },
      observed_at: new Date(s.getNow()).toISOString(), fresh_until: new Date(s.getNow() + 60_000).toISOString(),
      revision: null, freshness: 'fresh', state, summary: 'Revision observed', evidence_pointer: null,
    }, s.getNow())
  }

  it('arms the published workflow token on Block, retries consistently and wakes on the published state', async () => {
    const s = await setupStack()
    const client = await s.connect(s.alphaAuth)
    const args = {
      ...block(s.cardId(s.jiraFixture.addIssue().id), 'workflow'),
      listener: { condition: stateWait(workflow, eq('state.revision', sha)) },
    }
    const run = async () => parse(await client.callTool({ name: 'transition_work', arguments: args }))
    expect(await run()).toMatchObject({ outcome: 'not-saved', message: expect.stringContaining(token) })
    args.listener.condition = stateWait(workflow, eq('state.revision', token))
    const saved = await run()
    expect(saved).toMatchObject({ status: 'armed', condition: stateWait(workflow, eq('state.revision', token)) })
    expect(await run()).toMatchObject({ code: 'already-saved', listener_id: saved.listener_id })
    observe(s, workflow, { revision: token })
    await s.eventer.dispatcher.drainDue(s.getNow())
    expect(s.eventer.store.getListener(saved.listener_id)?.status).toBe('matched')
    expect(s.eventer.store.listDeliveriesForListener(saved.listener_id)[0]?.status).toBe('accepted')
  })

  it('completes a published release wait and only wakes on matching publication proof', async () => {
    const s = await setupStack()
    const client = await s.connect(s.alphaAuth)
    const revision = sha.toLowerCase()
    const args = {
      ...block(s.cardId(s.jiraFixture.addIssue().id), 'release'),
      listener: { condition: stateWait(release, eq('publishedRevision', revision)) },
    }
    const run = async () => parse(await client.callTool({ name: 'transition_work', arguments: args }))
    const refused = await run()
    expect(refused).toMatchObject({ outcome: 'not-saved', message: expect.stringContaining('status = published') })
    expect(refused.message).toContain(`revision = ${revision}`)
    args.listener.condition.filters.push(eq('status', 'published'), eq('revision', revision))
    const saved = await run()
    expect(saved).toMatchObject({ status: 'armed', condition: args.listener.condition })
    observe(s, release, { status: 'tagged', revision, publishedRevision: revision })
    observe(s, release, { status: 'published', revision: 'b'.repeat(40), publishedRevision: revision })
    expect(s.eventer.store.getListener(saved.listener_id)?.status).toBe('armed')
    observe(s, release, { status: 'published', revision, publishedRevision: revision })
    await s.eventer.dispatcher.drainDue(s.getNow())
    expect(s.eventer.store.listDeliveriesForListener(saved.listener_id)[0]?.status).toBe('accepted')
  })

  it.each([
    ['short commit', stateWait(workflow, eq('revision', 'abc1234')), /64.*token/],
    ['different commits', stateWait(workflow, eq('revision', token), eq('state.revision', 'b'.repeat(64))), /agree/],
    ['plain commit', stateWait(workflow, eq('revision', sha)), new RegExp(token)],
    ['ordered token', stateWait(workflow, { field: 'revision', op: 'gt', value: token }), /order/],
    ['substring', stateWait(workflow, { field: 'state.revision', op: 'contains', value: sha }), /substring/],
    ['excluded token', stateWait(workflow, { field: 'revision', op: 'in', value: [token] },
      { field: 'state.revision', op: 'neq', value: token }), /agree/],
    ['publication existence', stateWait(release, { field: 'publishedRevision', op: 'exists' }), /equality/],
    ['revision list', stateWait(release, { field: 'revision', op: 'in', value: [token] }), /equality/],
    ['publication list', stateWait(release, { field: 'state.publishedRevision', op: 'in', value: [token] }), /equality/],
    ['invalid status', stateWait(release, eq('status', 'live')), /published or tagged/],
    ['contradictory status', stateWait(release, eq('status', 'tagged'), eq('state.status', 'published')), /agree/],
    ['invalid tag', stateWait(release, eq('status', 'tagged'), eq('revision', 'bad')), /hexadecimal/],
    ['different tags', stateWait(release, eq('status', 'tagged'), eq('revision', token), eq('state.revision', sha.toLowerCase())), /agree/],
    ['ambiguous tag', stateWait(release, eq('revision', sha.toLowerCase())), new RegExp(`status = published, publishedRevision = ${sha.toLowerCase()}`)],
    ['other release eq', stateWait(otherRelease, eq('publishedRevision', sha.toLowerCase())), /status/],
    ['other release neq', stateWait(otherRelease, { field: 'revision', op: 'neq', value: token }), /status/],
    ['other release in', stateWait(otherRelease, { field: 'state.publishedRevision', op: 'in', value: [token] }), /status/],
    ['other release gt', stateWait(otherRelease, { field: 'state.revision', op: 'gt', value: token }), /status/],
    ['other release gte', stateWait(otherRelease, { field: 'publishedRevision', op: 'gte', value: token }), /status/],
    ['other release lt', stateWait(otherRelease, { field: 'revision', op: 'lt', value: token }), /status/],
    ['other release lte', stateWait(otherRelease, { field: 'state.publishedRevision', op: 'lte', value: token }), /status/],
    ['other release exists', stateWait(otherRelease, { field: 'publishedRevision', op: 'exists' }), /status/],
    ['other release contains', stateWait(otherRelease, { field: 'state.revision', op: 'contains', value: token },
      eq('status', 'tagged'), eq('state.status', 'published')), /status/],
    ['conflicting status', stateWait(release, eq('publishedRevision', sha.toLowerCase()), eq('state.status', 'tagged')), /status/],
  ] as const)('refuses %s before either registration writes anything', async (_case, condition, reason) => {
    const s = await setupStack()
    const client = await s.connect(s.alphaAuth)
    const issue = s.jiraFixture.addIssue()
    const before = structuredClone(issue)
    const snapshot = s.eventer.store.getSnapshot()
    const args = { ...block(s.cardId(issue.id), 'refused'), listener: { condition } }
    const result = parse(await client.callTool({ name: 'transition_work', arguments: args }))
    expect(result).toMatchObject({ outcome: 'not-saved', status: 'failed_to_arm', message: expect.stringMatching(reason) })
    const direct = parse(await client.callTool({ name: 'subscriptions', arguments: {
      action: 'create', operation_id: 'direct', label: 'Revision', condition,
      lifetime: { kind: 'once' }, watch_action: { kind: 'wake_me', message: 'Ready' },
    } }))
    expect(direct).toMatchObject({ ok: false, outcome: 'refused', message: result.message })
    expect(issue).toEqual(before)
    expect(s.jiraFixture.requests.filter(r => r.method !== 'GET')).toEqual([])
    expect(s.eventer.store.getCardWaitIntent(args.operation_id)).toBeNull()
    expect(s.eventer.store.listListeners()).toEqual([])
    expect(s.eventer.store.getSnapshot()).toEqual(snapshot)
  })

  it.each(['all_of', 'any_of'])('checks current truth parts in %s', async type => {
    const s = await setupStack()
    const client = await s.connect(s.alphaAuth)
    const parts = [
      { kind: 'current_truth', part_id: 'workflow', topic: workflow, filters: [eq('revision', token)] },
      { kind: 'current_truth', part_id: 'release', topic: release, filters: [eq('state.publishedRevision', sha.toLowerCase())] },
    ]
    const run = async () => parse(await client.callTool({ name: 'subscriptions', arguments: {
      action: 'create', operation_id: 'composite', label: 'Revision', condition: { type, parts },
      lifetime: { kind: 'once' }, watch_action: { kind: 'wake_me', message: 'Ready' },
    } }))
    expect(await run()).toMatchObject({ outcome: 'refused', message: expect.stringContaining('status = published') })
    parts[1]!.filters.push(eq('status', 'published'), eq('revision', sha.toLowerCase()))
    expect(await run()).toMatchObject({ status: 'armed', condition: { type, parts } })
  })

  it('replays pre-validation card intents and standalone subscriptions with their original filters', async () => {
    const s = await setupStack({
      onCardWaitStep(step) { if (step === 'after_intent') throw new Error('Interrupted') },
    })
    const client = await s.connect(s.alphaAuth)
    const condition = stateWait(workflow, eq('revision', sha))
    const args = { ...block(s.cardId(s.jiraFixture.addIssue().id), 'legacy-card'), listener: { condition } }
    const run = async () => parse(await client.callTool({ name: 'transition_work', arguments: args }))
    const direct = async () => parse(await client.callTool({ name: 'subscriptions', arguments: {
      action: 'create', operation_id: 'legacy-direct', label: 'Revision', condition,
      lifetime: { kind: 'once' }, watch_action: { kind: 'wake_me', message: 'Ready' },
    } }))
    const legacy = vi.spyOn(predicates, 'checkListenerCondition').mockReturnValue(null)
    const pending = await run()
    const saved = await direct()
    legacy.mockRestore()
    expect(pending).toMatchObject({ pending_phase: 'intent_written' })
    expect(saved).toMatchObject({ status: 'armed', condition })
    expect(await run()).toMatchObject({ outcome: 'saved', status: 'armed', condition })
    expect(await run()).toMatchObject({ code: 'already-saved', condition })
    expect(await direct()).toMatchObject({ outcome: 'duplicate_operation', listener_id: saved.listener_id, condition })
    expect(s.eventer.store.listListeners()).toHaveLength(2)
  })

  it('serializes recovery and retries and preserves an armed intent against stale failures', async () => {
    const s = await setupStack({
      onCardWaitStep(step) { if (step === 'after_pending') throw new Error('Interrupted') },
    })
    const issue = s.jiraFixture.addIssue()
    const args = { ...block(s.cardId(issue.id), 'op-recovery-race'), actor: 'mate-alpha' }
    const caller = { id: 'mate-alpha', kind: 'mate' as const, mate: 'mate-alpha', verification: 'proven' as const }
    const run = () => s.eventer.blockCardWait(args, caller)
    expect(await run()).toMatchObject({ pending_phase: 'listener_pending', status: 'paused' })

    const adapter = s.eventer.getCardWaitAdapter()!
    const readBack = adapter.readBackCardWait.bind(adapter)
    let release!: () => void
    let entered!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    const started = new Promise<void>(resolve => { entered = resolve })
    vi.spyOn(adapter, 'readBackCardWait').mockImplementationOnce(async (...params) => {
      const result = await readBack(...params)
      entered()
      await held
      return result
    })
    const preRead = vi.spyOn(adapter, 'readPreWaitCard')
    const recovery = s.eventer.recoverPendingCardWaits()
    await started
    const retry = run()
    const duplicate = run()
    await new Promise<void>(resolve => setImmediate(resolve))
    const overlappingReads = preRead.mock.calls.length
    release()
    const [, saved, repeated] = await Promise.all([recovery, retry, duplicate])
    expect(overlappingReads).toBe(0)
    expect(saved).toMatchObject({ outcome: 'saved', status: 'armed' })
    expect(repeated).toMatchObject({ code: 'already-saved', status: 'armed' })
    expect(s.eventer.store.failCardWaitIntent(args.operation_id, 'Stale failure')).toMatchObject({
      intent: { phase: 'armed' }, listener: { status: 'armed' },
    })
    expect(await run()).toMatchObject({ code: 'already-saved', status: 'armed' })
    expect(s.eventer.store.listListeners()).toHaveLength(1)
    expect(s.jiraFixture.requests.filter(r => r.method === 'POST' && r.path === `issue/${issue.id}/transitions`)).toHaveLength(1)
  })

  it('reserves a Block operation ID before the pending listener exists', async () => {
    const s = await setupStack({
      onCardWaitStep(step) { if (step === 'after_intent') throw new Error('Interrupted') },
    })
    const alpha = await s.connect(s.alphaAuth)
    const args = block(s.cardId(s.jiraFixture.addIssue().id), 'op-reserved-intent')
    const run = async () => parse(await alpha.callTool({ name: 'transition_work', arguments: args }))
    expect(await run()).toMatchObject({ pending_phase: 'intent_written' })
    const standalone = parse(await alpha.callTool({
      name: 'subscriptions',
      arguments: {
        action: 'create', operation_id: args.operation_id, label: 'Standalone PR watch',
        condition, lifetime: { kind: 'once' }, watch_action: { kind: 'wake_me', message: 'Wake' },
      },
    }))
    expect(standalone).toMatchObject({ ok: false, code: 'operation_conflict' })
    expect(s.eventer.store.listListeners()).toHaveLength(0)
    expect(await run()).toMatchObject({ outcome: 'saved', status: 'armed', wait: { card_id: args.card_id } })
    expect(s.eventer.store.listListeners()).toHaveLength(1)
  })

  it('retries transient staging and transition failures without repeating successful writes', async () => {
    const s = await setupStack()
    const alpha = await s.connect(s.alphaAuth)
    for (const stage of ['put', 'post']) {
      const issue = s.jiraFixture.addIssue()
      const args = block(s.cardId(issue.id), `op-retry-${stage}`)
      if (stage === 'put') s.jiraFixture.controls.unavailableWrites = 1
      else s.jiraFixture.controls.rejectNextTransitionStatus = 503
      const run = async () => parse(await alpha.callTool({ name: 'transition_work', arguments: args }))
      expect(await run()).toMatchObject({ code: 'unconfirmed', status: 'paused' })
      expect(await run()).toMatchObject({ outcome: 'saved', status: 'armed', wait: { wait_generation: '3' } })
      expect(s.eventer.store.listListeners().filter(l => l.operation_id === args.operation_id)).toHaveLength(1)
      expect(s.jiraFixture.requests.filter(r => r.method === 'PUT' && r.path === `issue/${issue.id}`)).toHaveLength(stage === 'put' ? 2 : 1)
    }
  })

  it('confirms a dropped manual Block response and repairs only a missing audit', async () => {
    const s = await setupStack()
    const alpha = await s.connect(s.alphaAuth)
    for (const rejectAudit of [false, true]) {
      const issue = s.jiraFixture.addIssue()
      const args = {
        card_id: s.cardId(issue.id), operation_id: `op-manual-drop-${rejectAudit}`, verb: 'Block',
        blocker, next_check_in: '2099-02-01',
        manual_exception: { condition: 'External approval', reason: 'Offline review', owner: 'mate-alpha' },
      }
      const run = async () => parse(await alpha.callTool({ name: 'transition_work', arguments: args }))
      s.jiraFixture.controls.loseTransitionResponse = true
      s.jiraFixture.controls.rejectNextAudit = rejectAudit ? 503 : 0
      expect(await run()).toMatchObject(rejectAudit ? { outcome: 'partially-saved', code: 'unconfirmed' } : { outcome: 'saved' })
      expect(issue.comments).toHaveLength(rejectAudit ? 0 : 1)
      expect(await run()).toMatchObject({ outcome: 'saved', code: 'already-saved', manual_exception: { wait_generation: '3' } })
      expect(issue.comments).toHaveLength(1)
      expect(s.jiraFixture.requests.filter(r => r.method === 'PUT' && r.path === `issue/${issue.id}`)).toHaveLength(1)
      expect(s.jiraFixture.requests.filter(r => r.method === 'POST' && r.path === `issue/${issue.id}/transitions`)).toHaveLength(1)
    }
  })

  it('keeps listener retries paused during failed pre-reads after dropped PUT and POST responses', async () => {
    const s = await setupStack()
    const alpha = await s.connect(s.alphaAuth)
    for (const stage of ['put', 'post']) {
      const issue = s.jiraFixture.addIssue()
      const args = block(s.cardId(issue.id), `op-listener-drop-${stage}`)
      const run = async () => parse(await alpha.callTool({ name: 'transition_work', arguments: args }))
      if (stage === 'put') s.jiraFixture.controls.loseEditResponse = true
      else s.jiraFixture.controls.loseTransitionResponse = true
      const pending = await run()
      expect(pending).toMatchObject({ outcome: 'partially-saved', status: 'paused', pending_phase: 'listener_pending' })
      const writes = () => s.jiraFixture.requests.filter(r => r.method !== 'GET' && r.path.startsWith(`issue/${issue.id}`))
      const count = writes().length
      s.jiraFixture.controls.unavailableReads = 1
      expect(await run()).toMatchObject({
        outcome: 'partially-saved', code: 'unconfirmed', status: 'paused', pending_phase: 'listener_pending',
        listener: { listener_id: pending.listener.listener_id }, repair: expect.stringContaining(args.operation_id),
      })
      expect(writes()).toHaveLength(count)
      expect(await run()).toMatchObject({ outcome: 'saved', listener_id: pending.listener.listener_id, status: 'armed', wait: { wait_generation: '3' } })
      expect(writes().map(r => r.method)).toEqual(['PUT', 'POST'])
      expect(s.eventer.store.listListeners().filter(l => l.operation_id === args.operation_id)).toHaveLength(1)
    }
  })

  it('releases the wait claim on permanent stage, transition and audit rejections', async () => {
    const s = await setupStack()
    const alpha = await s.connect(s.alphaAuth)
    for (const step of ['rejectNextStage', 'rejectNextTransitionStatus', 'rejectNextAudit'] as const) {
      const issue = s.jiraFixture.addIssue()
      const args = { ...block(s.cardId(issue.id), `op-denied-${step}`), reason: 'Awaiting approval' }
      s.jiraFixture.controls[step] = step === 'rejectNextStage' ? 400 : 403
      const run = async () => parse(await alpha.callTool({ name: 'transition_work', arguments: args }))
      expect(await run()).toMatchObject({ code: 'invalid-work', status: 'failed_to_arm' })
      expect(s.eventer.store.getCardWaitIntent(args.operation_id)?.phase).toBe('failed')
      expect(s.eventer.isCardWaitClaimed(args.card_id, '3')).toBe(false)
      const writes = () => s.jiraFixture.requests.filter(r => r.method !== 'GET')
      const count = writes().length
      expect(await run()).toMatchObject({ code: 'invalid-work', status: 'failed_to_arm' })
      expect(writes()).toHaveLength(count)
    }
  })

  it('keeps rate-limited Block writes retryable across staging, transition and audit', async () => {
    const s = await setupStack()
    const alpha = await s.connect(s.alphaAuth)
    for (const step of ['rejectNextStage', 'rejectNextTransitionStatus', 'rejectNextAudit'] as const) {
      const issue = s.jiraFixture.addIssue()
      const args = { ...block(s.cardId(issue.id), `op-throttled-${step}`), reason: 'Awaiting approval' }
      s.jiraFixture.controls[step] = 429
      const run = async () => parse(await alpha.callTool({ name: 'transition_work', arguments: args }))
      expect(await run()).toMatchObject({ code: 'unconfirmed', status: 'paused' })
      expect(await run()).toMatchObject({ outcome: 'saved', status: 'armed', wait: { wait_generation: '3' } })
      expect(issue.comments).toHaveLength(1)
    }
  })

  it('fails dispatched retries on cancellation, changed fields, re-entry and restored ownership', async () => {
    const s = await setupStack()
    const alpha = await s.connect(s.alphaAuth)
    for (const drift of ['cancel', 'blocker', 'reentry', 'owner', 'startup']) {
      const issue = s.jiraFixture.addIssue()
      const args = block(s.cardId(issue.id), `op-dispatch-drift-${drift}`)
      const run = async () => parse(await alpha.callTool({ name: 'transition_work', arguments: args }))
      if (drift === 'cancel' || drift === 'blocker') s.jiraFixture.controls.rejectNextTransitionStatus = 503
      else s.jiraFixture.controls.loseTransitionResponse = true
      expect(await run()).toMatchObject({ status: 'paused' })
      const change = (fieldId: string, fromString: string, toString: string) =>
        s.jiraFixture.appendHistory(issue.id, [{ fieldId, fromString, toString }])
      if (drift === 'cancel') {
        issue.fields.status.name = 'Canceled'
        change('status', 'In Progress', 'Canceled')
      } else if (drift === 'blocker') {
        issue.fields[jiraConfig.fields.blockerTarget] = 'org/demo-app#72'
        change(jiraConfig.fields.blockerTarget, blocker.target, 'org/demo-app#72')
      } else if (drift === 'owner') {
        change(jiraConfig.fields.owner, 'mate-alpha', 'mate-beta')
        change(jiraConfig.fields.owner, 'mate-beta', 'mate-alpha')
      } else {
        change('status', 'Waiting For', 'In Progress')
        change('status', 'In Progress', 'Waiting For')
      }
      if (drift === 'startup') await s.eventer.recoverPendingCardWaits()
      else expect(await run()).toMatchObject({ code: 'invalid-work', status: 'failed_to_arm' })
      expect(s.eventer.store.getCardWaitIntent(args.operation_id)?.phase).toBe('failed')
      expect(s.eventer.isCardWaitClaimed(args.card_id, '5')).toBe(false)
      expect(s.jiraFixture.requests.filter(r => r.method === 'POST' && r.path === `issue/${issue.id}/transitions`)).toHaveLength(1)
    }
  })

  it('rejects a matching blocker staged by someone else before the first PUT', async () => {
    const s = await setupStack({ onCardWaitStep(step) { if (step === 'after_pending') throw new Error('Interrupted') } })
    const alpha = await s.connect(s.alphaAuth)
    const issue = s.jiraFixture.addIssue()
    const args = block(s.cardId(issue.id), 'op-pre-stage-drift')
    const run = async () => parse(await alpha.callTool({ name: 'transition_work', arguments: args }))
    expect(await run()).toMatchObject({ status: 'paused' })
    const fields = jiraConfig.fields
    issue.fields[fields.blockerType] = { value: blocker.type }
    issue.fields[fields.blockerTarget] = blocker.target
    issue.fields[fields.blockerCondition] = blocker.unblocks_when
    issue.fields.duedate = args.next_check_in
    s.jiraFixture.appendHistory(issue.id, [{ fieldId: fields.blockerTarget, fromString: null, toString: blocker.target }])
    expect(await run()).toMatchObject({ code: 'invalid-work', status: 'failed_to_arm' })
    expect(s.eventer.isCardWaitClaimed(args.card_id, '2')).toBe(false)
    expect(s.jiraFixture.requests.filter(r => r.method !== 'GET' && r.path.startsWith(`issue/${issue.id}`))).toHaveLength(0)
  })

  it('recovers a Jira receipt under its write actor while preserving the proven listener caller', async () => {
    const callerId = 'fleet:alpha'
    const s = await setupStack({
      alphaCallerId: callerId,
      onCardWaitStep(step) { if (step === 'after_card_write') throw new Error('Interrupted') },
    })
    const alpha = await s.connect(s.alphaAuth)
    const manual = {
      card_id: s.cardId(s.jiraFixture.addIssue().id), operation_id: 'op-actor-manual', verb: 'Block',
      blocker, next_check_in: '2099-02-01',
      manual_exception: { condition: 'External approval', reason: 'Offline review', owner: 'mate-alpha' },
    }
    for (const code of ['confirmed', 'already-saved']) {
      expect(parse(await alpha.callTool({ name: 'transition_work', arguments: manual }))).toMatchObject({
        outcome: 'saved', code, manual_exception: { recorded_by: 'Tin Star MCP' },
      })
    }

    const issue = s.jiraFixture.addIssue()
    const args = block(s.cardId(issue.id), 'op-actor-recovery')
    const interrupted = parse(await alpha.callTool({ name: 'transition_work', arguments: args }))
    expect(interrupted).toMatchObject({ pending_phase: 'listener_pending', status: 'paused' })
    s.eventer.stop()
    const recovered = new EventerService(s.loaded.eventer!, {
      configRoot: s.root, now: s.getNow, cardWaitAdapter: s.makeAdapter(),
    })
    try {
      await recovered.recoverPendingCardWaits()
      expect(recovered.store.getCardWaitIntent(args.operation_id)?.phase).toBe('armed')
      expect(recovered.store.getListener(interrupted.listener.listener_id)).toMatchObject({
        status: 'armed', caller: { id: callerId, verification: 'proven' }, action: { target_id: 'target:mate:mate-alpha' },
      })
      expect(s.jiraFixture.requests.filter(r => r.method === 'POST' && r.path === `issue/${issue.id}/transitions`)).toHaveLength(1)
    } finally {
      recovered.stop()
    }
  })

  it('rejects reassignment and confirmed generation drift during recovery and retry', async () => {
    let fault = 'after_card_write'
    const s = await setupStack({ onCardWaitStep(step) { if (step === fault) throw new Error('Interrupted') } })
    const alpha = await s.connect(s.alphaAuth)
    for (const mode of ['startup', 'retry', 'generation']) {
      const issue = s.jiraFixture.addIssue()
      const args = block(s.cardId(issue.id), `op-drift-${mode}`)
      const run = async () => parse(await alpha.callTool({ name: 'transition_work', arguments: args }))
      expect(await run()).toMatchObject({ status: 'paused' })
      if (mode !== 'generation') issue.fields[jiraConfig.fields.owner] = { value: 'mate-beta' }
      s.jiraFixture.appendHistory(issue.id, [{ fieldId: jiraConfig.fields.owner, fromString: 'mate-alpha', toString: 'mate-beta' }])
      if (mode === 'retry') expect(await run()).toMatchObject({ status: 'failed_to_arm' })
      else await s.eventer.recoverPendingCardWaits()
      expect(s.eventer.store.getCardWaitIntent(args.operation_id)).toMatchObject({ phase: 'failed', expected_owner: 'mate-alpha' })
      fault = 'after_readback'
    }
  })

  it('requires future manual edit check-ins and binds each operation to one verified wait', async () => {
    const s = await setupStack()
    const alpha = await s.connect(s.alphaAuth)
    const issue = s.jiraFixture.addIssue({ status: 'Waiting For' })
    const edit = { kind: 'jira_edit', card_id: s.cardId(issue.id), operation_id: 'op-manual-edit', blocker,
      manual_exception: { condition: 'External approval', reason: 'Offline review', owner: 'mate-alpha' } }
    const run = async (fields: Record<string, unknown>) => parse(await alpha.callTool({ name: 'update_work', arguments: { ...edit, ...fields } }))
    expect(await run({})).toMatchObject({ code: 'invalid-work' })
    expect(await run({ next_check_in: '2020-01-01' })).toMatchObject({ code: 'invalid-work' })
    const next_check_in = '2099-02-01'
    expect(await run({ next_check_in })).toMatchObject({ outcome: 'saved', manual_exception: { next_check_in, wait_generation: '2' } })
    expect(await run({ next_check_in, manual_exception: { ...edit.manual_exception, owner: 'mate-beta' } })).toMatchObject({ code: 'operation_conflict' })
    expect(await run({ next_check_in, card_id: s.cardId(s.jiraFixture.addIssue({ status: 'Waiting For' }).id) })).toMatchObject({ code: 'operation_conflict' })
    expect(s.jiraFixture.requests.filter(r => r.method === 'PUT')).toHaveLength(1)
  })

  it('accepts fleet display names only for an unambiguous owning home', async () => {
    const s = await setupStack()
    const caller = { id: 'mate-alpha', kind: 'mate', home: s.mateAlphaHome }
    const fleet = [{ label: 'Example Alpha', home: s.mateAlphaHome }]
    const adapter = createJiraCardWaitAdapter({ jiraWork: s.jiraWork, fleet })
    expect(adapter.isOwnerAnotherHome('Firstmate Example Alpha', caller)).toBe(false)
    fleet.push({ label: 'Example Alpha', home: s.mateBetaHome })
    expect(adapter.isOwnerAnotherHome('Firstmate Example Alpha', caller)).toBe(true)
  })

  it('honors reserved matches across pause and expiry and retires pending timeouts on edit retry', async () => {
    const s = await setupStack()
    const alpha = await s.connect(s.alphaAuth)
    for (const mode of ['paused', 'expired', 'timed_out']) {
      const issue = s.jiraFixture.addIssue()
      const args = block(s.cardId(issue.id), `op-lifecycle-${mode}`)
      const deadline = new Date(s.getNow() + 1000).toISOString()
      const lifetime = mode === 'paused' ? { kind: 'until_cancelled' }
        : mode === 'expired' ? { kind: 'until_date', expires_at: deadline }
        : { kind: 'once_with_deadline', deadline_at: deadline, notify_on_timeout: true }
      const res = parse(await alpha.callTool({ name: 'transition_work', arguments: { ...args, listener: { condition, lifetime } } }))
      if (mode !== 'timed_out') publish(s, `evt-${mode}`)
      if (mode === 'paused') s.eventer.store.pauseListener(res.listener_id, res.listener.caller)
      s.advanceMs(1500)
      s.eventer.store.processTicks()
      const delivery = s.eventer.store.listDeliveriesForListener(res.listener_id)[0]!
      expect(s.eventer.store.getListener(res.listener_id)?.status).toBe(mode)
      if (mode === 'expired') expect(s.eventer.isCardWaitClaimed(args.card_id, res.wait.wait_generation)).toBe(true)
      if (mode === 'timed_out') {
        const edit = { kind: 'jira_edit', card_id: args.card_id, operation_id: 'op-clear-timeout', blocker: null }
        s.jiraFixture.controls.loseEditResponse = true
        expect(parse(await alpha.callTool({ name: 'update_work', arguments: edit })).code).toBe('unconfirmed')
        expect(parse(await alpha.callTool({ name: 'update_work', arguments: edit })).outcome).toBe('saved')
        expect(s.eventer.store.getDelivery(delivery.delivery_id)?.delivery.status).toBe('obsolete')
      } else {
        await s.eventer.dispatcher.deliverOne(delivery.delivery_id)
        expect(s.eventer.store.getDelivery(delivery.delivery_id)?.delivery.status).toBe('accepted')
        expect(s.eventer.store.getListener(res.listener_id)?.status).toBe(mode)
      }
    }
  })

  it('dispatches every recurring replay match and refuses unroutable timeout notifications', async () => {
    let pause = true
    const s = await setupStack({ onCardWaitStep(step) { if (pause && step === 'after_pending') throw new Error('Interrupted') } })
    const args = block(s.cardId(s.jiraFixture.addIssue().id), 'op-replay-recurring')
    const unbound = await s.eventer.blockCardWait({ ...args, actor: 'operator', listener: {
      condition, action: 'resolve_wait', lifetime: { kind: 'once_with_deadline', deadline_at: '2099-01-01T00:00:00Z', notify_on_timeout: true },
    } }, { id: 'operator', kind: 'operator', verification: 'proven' })
    expect(unbound).toMatchObject({ code: 'wake_target_unconfigured' })
    const alpha = await s.connect(s.alphaAuth)
    const run = async () => parse(await alpha.callTool({ name: 'transition_work', arguments: {
      ...args, listener: { condition, lifetime: { kind: 'until_cancelled' } },
    } }))
    expect(await run()).toMatchObject({ status: 'paused' })
    pause = false
    publish(s, 'evt-first')
    publish(s, 'evt-second')
    const result = await run()
    expect(s.eventer.store.listDeliveriesForListener(result.listener_id).map(d => d.status)).toEqual(['accepted', 'accepted'])
  })

  it('rejects live listener fields in full and mate edit contracts', async () => {
    const s = await setupStack({ mateLabels: ['mate-alpha'] })
    for (const headers of [s.alphaAuth, s.betaAuth]) {
      const client = await s.connect(headers)
      const tool = (await client.listTools()).tools.find(t => t.name === 'update_work')!
      const ajv = new Ajv2020({ strict: false })
      addFormats(ajv)
      const valid = ajv.compile(tool.inputSchema)
      const edit = { kind: 'jira_edit', card_id: s.cardId('90101'), operation_id: 'op-edit-contract', note: 'Progress' }
      expect(valid(edit)).toBe(true)
      expect(valid({ ...edit, listener: { condition } })).toBe(false)
    }
  })

  it('Criterion 1 & 2: sets card wait + listener in one call, enforces Event wait policy, keeps subscriptions boundary closed', { timeout: 15_000 }, async () => {
    const s = await setupStack()
    const issue = s.jiraFixture.addIssue({ id: '90101', key: 'DEMO-101', owner: 'mate-alpha' })
    const cid = s.cardId(issue.id)

    const alpha = await s.connect(s.alphaAuth)
    const listed = await alpha.listTools()
    const ajv = new Ajv2020({ strict: false, allErrors: true })
    addFormats(ajv)
    for (const tool of listed.tools) {
      expect(ajv.validateSchema(tool.inputSchema)).toBe(true)
    }

    // Standalone subscriptions tool still refuses card_binding and resolve_wait
    const subCardBinding = parse(await alpha.callTool({
      name: 'subscriptions',
      arguments: {
        action: 'create',
        operation_id: 'sub-direct-card-binding',
        label: 'Blocked direct card binding',
        condition: { type: 'next_occurrence', family: 'github', event_type: 'pr.merged', filters: [] },
        lifetime: { kind: 'once' },
        watch_action: { kind: 'wake_me', message: 'Wake' },
        card_binding: { card_id: cid, card_key: 'DEMO-101', wait_generation: '1' },
      },
    }))
    expect(subCardBinding).toMatchObject({ ok: false, status: 'failed_to_arm', code: 'card_binding_disabled' })

    const subResolveWait = parse(await alpha.callTool({
      name: 'subscriptions',
      arguments: {
        action: 'create',
        operation_id: 'sub-direct-resolve',
        label: 'Blocked direct resolve',
        condition: { type: 'next_occurrence', family: 'github', event_type: 'pr.merged', filters: [] },
        lifetime: { kind: 'once' },
        watch_action: { kind: 'resolve_wait' },
      },
    }))
    expect(subResolveWait).toMatchObject({ ok: false, status: 'failed_to_arm', code: 'resolve_wait_disabled' })

    // Refuses Event wait without listener or manual_exception
    const missingListener = parse(await alpha.callTool({
      name: 'transition_work',
      arguments: {
        card_id: cid,
        operation_id: 'op-missing-listener',
        verb: 'Block',
        blocker: { type: 'Event', target: 'org/demo-app#42', unblocks_when: 'PR 42 merges into main' },
        next_check_in: '2099-01-10',
      },
    }))
    expect(missingListener).toMatchObject({ outcome: 'not-saved', code: 'invalid-work' })

    // Refuses hand-written tinstar-wait-v1 markers or NATS wildcard subjects
    const badMarker = parse(await alpha.callTool({
      name: 'transition_work',
      arguments: {
        card_id: cid,
        operation_id: 'op-bad-marker',
        verb: 'Block',
        blocker: { type: 'Event', target: 'guardian:gw-demo-0412', unblocks_when: 'tinstar-wait-v1 {"field":"online","equals":true}' },
        next_check_in: '2099-01-10',
        listener: {
          condition: { type: 'current_state', topic: 'tinstar.state.guardian.gw-demo-0412', filters: [{ field: 'online', op: 'eq', value: true }] },
        },
      },
    }))
    expect(badMarker).toMatchObject({ outcome: 'not-saved', code: 'invalid-work' })

    const badWildcard = parse(await alpha.callTool({
      name: 'transition_work',
      arguments: {
        card_id: cid,
        operation_id: 'op-bad-wildcard',
        verb: 'Block',
        blocker: { type: 'Event', target: 'guardian:gw-demo-0412', unblocks_when: 'Device online' },
        next_check_in: '2099-01-10',
        listener: {
          condition: { type: 'current_state', topic: 'tinstar.state.>', filters: [{ field: 'online', op: 'eq', value: true }] },
        },
      },
    }))
    expect(badWildcard).toMatchObject({ outcome: 'not-saved', code: 'invalid-work' })

    // Refuses unproven caller
    const unproven = await s.connect({ 'X-Tinstar-Caller': 'mate-alpha' })
    const unprovenRes = parse(await unproven.callTool({
      name: 'transition_work',
      arguments: {
        card_id: cid,
        operation_id: 'op-unproven',
        verb: 'Block',
        blocker: { type: 'Event', target: 'org/demo-app#42', unblocks_when: 'PR 42 merges' },
        next_check_in: '2099-01-10',
        listener: {
          condition: { type: 'next_occurrence', family: 'github', event_type: 'pr.merged', filters: [{ field: 'pr_number', op: 'eq', value: 42 }] },
        },
      },
    }))
    expect(unprovenRes).toMatchObject({ outcome: 'not-saved', code: 'caller_not_proven', status: 'failed_to_arm' })
    expect(s.eventer.store.listListeners()).toHaveLength(0)

    // Refuses wake_me when card owner is another home (mate-beta) and registers nothing
    const beta = await s.connect(s.betaAuth)
    const wrongHomeRes = parse(await beta.callTool({
      name: 'transition_work',
      arguments: {
        card_id: cid,
        operation_id: 'op-wrong-home',
        verb: 'Block',
        blocker: { type: 'Event', target: 'org/demo-app#42', unblocks_when: 'PR 42 merges' },
        next_check_in: '2099-01-10',
        listener: {
          condition: { type: 'next_occurrence', family: 'github', event_type: 'pr.merged', filters: [{ field: 'pr_number', op: 'eq', value: 42 }] },
        },
      },
    }))
    expect(wrongHomeRes).toMatchObject({ outcome: 'not-saved', code: 'owner_another_home', status: 'failed_to_arm' })
    expect(s.eventer.store.listListeners()).toHaveLength(0)
    expect(issue.fields.status.name).toBe('In Progress')

    // Valid one-step Block + listener registration (default action wake_me)
    const blocked = parse(await alpha.callTool({
      name: 'transition_work',
      arguments: {
        card_id: cid,
        operation_id: 'op-block-valid',
        verb: 'Block',
        blocker: { type: 'Event', target: 'org/demo-app#42', unblocks_when: 'PR 42 merges into main' },
        next_check_in: '2099-01-10T15:00:00Z',
        listener: {
          condition: {
            type: 'next_occurrence',
            family: 'github',
            event_type: 'pr.merged',
            filters: [
              { field: 'repo', op: 'eq', value: 'org/demo-app' },
              { field: 'pr_number', op: 'eq', value: 42 },
              { field: 'base_branch', op: 'eq', value: 'main' },
            ],
          },
          lifetime: { kind: 'once' },
        },
      },
    }))

    expect(blocked.outcome, JSON.stringify(blocked)).toBe('saved')
    expect(blocked).toMatchObject({
      outcome: 'saved',
      code: 'confirmed',
      card: { status: 'Waiting For', blocker: { type: 'Event', target: 'org/demo-app#42' } },
      wait: {
        card_id: cid,
        card_key: 'DEMO-101',
        wait_generation: expect.any(String),
        blocker: { type: 'Event', target: 'org/demo-app#42', unblocks_when: 'PR 42 merges into main' },
        next_check_in: '2099-01-10T15:00:00Z',
      },
      listener_id: expect.any(String),
      revision: 1,
      target: { kind: 'mate', mate: 'mate-alpha' },
      lifetime: { kind: 'once' },
      armed_at: blocked.start,
      status: 'armed',
      listener: {
        action: { kind: 'wake_me' },
        card_binding: { card_id: cid, card_key: 'DEMO-101', wait_generation: blocked.wait.wait_generation },
      },
    })

    // Manual exception on second card (no Eventer listener registered), and Actor wait behaves as today
    const issue2 = s.jiraFixture.addIssue({ id: '90102', key: 'DEMO-102', owner: 'mate-alpha' })
    const manualRes = parse(await alpha.callTool({
      name: 'transition_work',
      arguments: {
        card_id: s.cardId(issue2.id),
        operation_id: 'op-manual-exc',
        verb: 'Block',
        blocker: { type: 'Event', target: 'partner:admission-demo', unblocks_when: 'Partner admits batch' },
        next_check_in: '2099-01-12',
        manual_exception: {
          condition: 'Partner batch admission confirmation',
          reason: 'No external publisher exists yet',
          owner: 'mate-alpha',
        },
      },
    }))
    expect(manualRes).toMatchObject({
      outcome: 'saved',
      card: { status: 'Waiting For' },
      manual_exception: {
        card_key: 'DEMO-102',
        condition: 'Partner batch admission confirmation',
        reason: 'No external publisher exists yet',
        owner: 'mate-alpha',
        next_check_in: '2099-01-12',
      },
    })
    expect(s.eventer.store.listListeners().filter(l => l.card_binding?.card_id === s.cardId(issue2.id))).toHaveLength(0)

    const issue3 = s.jiraFixture.addIssue({ id: '90103', key: 'DEMO-103', owner: 'mate-alpha' })
    const actorRes = parse(await alpha.callTool({
      name: 'transition_work',
      arguments: {
        card_id: s.cardId(issue3.id),
        operation_id: 'op-actor-wait',
        verb: 'Block',
        blocker: { type: 'Actor', target: 'team:reviewers', unblocks_when: 'Reviewer signs off' },
        next_check_in: '2099-01-15',
      },
    }))
    expect(actorRes).toMatchObject({ outcome: 'saved', card: { status: 'Waiting For', blocker: { type: 'Actor' } } })

    // Refuses non-future next_check_in for Event wait and manual_exception
    const pastEventWait = parse(await alpha.callTool({
      name: 'transition_work',
      arguments: {
        card_id: cid,
        operation_id: 'op-past-checkin',
        verb: 'Block',
        blocker: { type: 'Event', target: 'org/demo-app#42', unblocks_when: 'PR 42 merges' },
        next_check_in: '2020-01-01',
        listener: {
          condition: { type: 'next_occurrence', family: 'github', event_type: 'pr.merged', filters: [{ field: 'pr_number', op: 'eq', value: 42 }] },
        },
      },
    }))
    expect(pastEventWait).toMatchObject({ outcome: 'not-saved', code: 'invalid-work' })

    const pastManual = parse(await alpha.callTool({
      name: 'transition_work',
      arguments: {
        card_id: cid,
        operation_id: 'op-past-manual',
        verb: 'Block',
        blocker: { type: 'Event', target: 'org/demo-app#42', unblocks_when: 'PR 42 merges' },
        next_check_in: '2020-01-01',
        manual_exception: {
          condition: 'Manual gate',
          reason: 'No event source',
          owner: 'mate-alpha',
        },
      },
    }))
    expect(pastManual).toMatchObject({ outcome: 'not-saved', code: 'invalid-work' })

    // Temporary failure never turns into a manual exception; retrying same operation_id recovers cleanly
    const issue4 = s.jiraFixture.addIssue({ id: '90104', key: 'DEMO-104', owner: 'mate-alpha' })
    s.jiraFixture.controls.unavailableWrites = 1
    const tempFail = parse(await alpha.callTool({
      name: 'transition_work',
      arguments: {
        card_id: s.cardId(issue4.id),
        operation_id: 'op-temp-fail',
        verb: 'Block',
        blocker: { type: 'Event', target: 'org/demo-app#55', unblocks_when: 'PR 55 merges' },
        next_check_in: '2099-01-15',
        listener: {
          condition: { type: 'next_occurrence', family: 'github', event_type: 'pr.merged', filters: [{ field: 'pr_number', op: 'eq', value: 55 }] },
        },
      },
    }))
    expect(tempFail).toMatchObject({ outcome: 'partially-saved', code: 'unconfirmed', status: 'paused' })
    expect(tempFail).not.toHaveProperty('manual_exception')
    s.jiraFixture.controls.unavailableWrites = 0

    // Pre-step transient read failure followed by same operation_id retry completes with 1 write and 1 registration
    const issue5 = s.jiraFixture.addIssue({ id: '90105', key: 'DEMO-105', owner: 'mate-alpha' })
    s.jiraFixture.controls.unavailableReads = 1
    const preReadFail = parse(await alpha.callTool({
      name: 'transition_work',
      arguments: {
        card_id: s.cardId(issue5.id),
        operation_id: 'op-pre-read-retry',
        verb: 'Block',
        blocker: { type: 'Event', target: 'org/demo-app#56', unblocks_when: 'PR 56 merges' },
        next_check_in: '2099-01-15',
        listener: {
          condition: { type: 'next_occurrence', family: 'github', event_type: 'pr.merged', filters: [{ field: 'pr_number', op: 'eq', value: 56 }] },
        },
      },
    }))
    expect(preReadFail).toMatchObject({ outcome: 'not-saved' })
    const preReadRetry = parse(await alpha.callTool({
      name: 'transition_work',
      arguments: {
        card_id: s.cardId(issue5.id),
        operation_id: 'op-pre-read-retry',
        verb: 'Block',
        blocker: { type: 'Event', target: 'org/demo-app#56', unblocks_when: 'PR 56 merges' },
        next_check_in: '2099-01-15',
        listener: {
          condition: { type: 'next_occurrence', family: 'github', event_type: 'pr.merged', filters: [{ field: 'pr_number', op: 'eq', value: 56 }] },
        },
      },
    }))
    expect(preReadRetry).toMatchObject({ outcome: 'saved', listener: { status: 'armed' } })
    expect(s.jiraFixture.requests.filter(r => r.method === 'POST' && r.path === `issue/${issue5.id}/transitions`)).toHaveLength(1)
    expect(s.eventer.store.listListeners().filter(l => l.card_binding?.card_id === s.cardId(issue5.id))).toHaveLength(1)
  })

  it('Criterion 3: faults before/after every step leave visible non-armed state with repair; same operation_id retry & startup recovery complete with 1 write and 1 registration', { timeout: 15_000 }, async () => {
    const steps: CardWaitFaultStep[] = ['after_intent', 'after_pending', 'after_card_write', 'after_readback']
    for (const faultStep of steps) {
      let failOnce = true
      const s = await setupStack({
        onCardWaitStep(step) {
          if (step === faultStep && failOnce) {
            failOnce = false
            throw new Error(`Injected fault at ${step}`)
          }
        },
      })
      const issue = s.jiraFixture.addIssue({ id: '90201', key: 'DEMO-201', owner: 'mate-alpha' })
      const cid = s.cardId(issue.id)
      const alpha = await s.connect(s.alphaAuth)

      const blockArgs = {
        card_id: cid,
        operation_id: `op-fault-${faultStep}`,
        verb: 'Block' as const,
        blocker: { type: 'Event' as const, target: 'org/demo-app#71', unblocks_when: 'PR 71 merges' },
        next_check_in: '2099-02-01',
        listener: {
          condition: { type: 'next_occurrence' as const, family: 'github' as const, event_type: 'pr.merged', filters: [{ field: 'pr_number', op: 'eq' as const, value: 71 }] },
        },
      }

      const interrupted = parse(await alpha.callTool({ name: 'transition_work', arguments: blockArgs }))
      expect(interrupted).toMatchObject({
        outcome: 'partially-saved',
        code: 'unconfirmed',
        status: 'paused',
        repair: expect.stringContaining(blockArgs.operation_id),
      })
      expect(interrupted.status).not.toBe('armed')
      expect(s.eventer.store.listListeners({ status: 'armed' })).toHaveLength(0)

      const retried = parse(await alpha.callTool({ name: 'transition_work', arguments: blockArgs }))
      expect(retried).toMatchObject({
        outcome: 'saved',
        status: 'armed',
        wait: { card_key: 'DEMO-201' },
      })

      // Exactly 1 listener registration and 1 Jira field PUT + 1 Block POST
      expect(s.eventer.store.listListeners()).toHaveLength(1)
      expect(s.jiraFixture.requests.filter(r => r.method === 'PUT' && r.path === `issue/${issue.id}`)).toHaveLength(1)
      expect(s.jiraFixture.requests.filter(r => r.method === 'POST' && r.path === `issue/${issue.id}/transitions`)).toHaveLength(1)

      // Idempotent repeat after armed, and conflict check on changed payload
      const repeat = parse(await alpha.callTool({ name: 'transition_work', arguments: blockArgs }))
      expect(repeat).toMatchObject({ outcome: 'saved', code: 'already-saved', duplicate_operation: true, status: 'armed' })
      expect(s.eventer.store.listListeners()).toHaveLength(1)
      expect(s.jiraFixture.requests.filter(r => r.method === 'POST' && r.path === `issue/${issue.id}/transitions`)).toHaveLength(1)

      const conflict = parse(await alpha.callTool({
        name: 'transition_work',
        arguments: { ...blockArgs, blocker: { ...blockArgs.blocker, target: 'org/demo-app#999' } },
      }))
      expect(conflict).toMatchObject({ outcome: 'not-saved', code: 'operation_conflict' })
    }

    // Startup recovery after card write completes arming without another Jira write
    let stopAtReadback = true
    const s2 = await setupStack({
      onCardWaitStep(step) {
        if (step === 'after_readback' && stopAtReadback) {
          stopAtReadback = false
          throw new Error('Crash after readback')
        }
      },
    })
    const issue2 = s2.jiraFixture.addIssue({ id: '90202', key: 'DEMO-202', owner: 'mate-alpha' })
    const alpha2 = await s2.connect(s2.alphaAuth)
    const crashed = parse(await alpha2.callTool({
      name: 'transition_work',
      arguments: {
        card_id: s2.cardId(issue2.id),
        operation_id: 'op-startup-recover',
        verb: 'Block',
        blocker: { type: 'Event', target: 'org/demo-app#72', unblocks_when: 'PR 72 merges' },
        next_check_in: '2099-02-01',
        listener: {
          condition: { type: 'next_occurrence', family: 'github', event_type: 'pr.merged', filters: [{ field: 'pr_number', op: 'eq', value: 72 }] },
        },
      },
    }))
    expect(crashed.status).toBe('paused')
    s2.eventer.stop()

    const recovered = new EventerService(s2.loaded.eventer!, {
      configRoot: s2.root,
      now: s2.getNow,
      cardWaitAdapter: s2.makeAdapter(),
    })
    await recovered.recoverPendingCardWaits()
    expect(recovered.store.listListeners({ status: 'armed' })).toHaveLength(1)
    expect(s2.jiraFixture.requests.filter(r => r.method === 'POST' && r.path === `issue/${issue2.id}/transitions`)).toHaveLength(1)
    recovered.stop()
  })

  it('Criterion 4: captures already-true condition, fact arriving between pending and arming, and waits/retries when Jira is unavailable on recheck', async () => {
    const s = await setupStack()
    const nowIso = new Date(s.getNow()).toISOString()
    const freshUntil = new Date(s.getNow() + 600_000).toISOString()

    // 1. Condition already true before Block
    s.eventer.store.ingestState({
      kind: 'state',
      event_id: 'evt-gw-online-1',
      source_id: 'guardian:gw-demo-0412',
      environment: 'lab',
      family: 'guardian',
      topic: 'tinstar.state.guardian.gw-demo-0412',
      subject: { type: 'guardian', id: 'gw-demo-0412' },
      observed_at: nowIso,
      fresh_until: freshUntil,
      revision: 1,
      freshness: 'fresh',
      state: { online: true },
      summary: 'Guardian gw-demo-0412 online',
      evidence_pointer: 'evt-gw-online-1',
    }, s.getNow())

    const issue1 = s.jiraFixture.addIssue({ id: '90301', key: 'DEMO-301', owner: 'mate-alpha' })
    const alpha = await s.connect(s.alphaAuth)
    const alreadyTrue = parse(await alpha.callTool({
      name: 'transition_work',
      arguments: {
        card_id: s.cardId(issue1.id),
        operation_id: 'op-already-true',
        verb: 'Block',
        blocker: { type: 'Event', target: 'guardian:gw-demo-0412', unblocks_when: 'Guardian gw-demo-0412 is online' },
        next_check_in: '2099-02-01',
        listener: {
          condition: {
            type: 'current_state',
            topic: 'tinstar.state.guardian.gw-demo-0412',
            filters: [{ field: 'online', op: 'eq', value: true }],
          },
        },
      },
    }))
    expect(alreadyTrue).toMatchObject({
      outcome: 'saved',
      status: 'matched',
      delivery: { status: 'accepted', recipient: { mate: 'mate-alpha' } },
    })

    // 2. Fact arrives BETWEEN Step 2 (pending registration) and Step 5 (arming)
    let holdOnce = true
    const s2 = await setupStack({
      onCardWaitStep(step) {
        if (step === 'after_pending' && holdOnce) {
          holdOnce = false
          throw new Error('Pause between registration and card write')
        }
      },
    })
    const issue2 = s2.jiraFixture.addIssue({ id: '90302', key: 'DEMO-302', owner: 'mate-alpha' })
    const alpha2 = await s2.connect(s2.alphaAuth)
    const opBetween = {
      card_id: s2.cardId(issue2.id),
      operation_id: 'op-between-steps',
      verb: 'Block' as const,
      blocker: { type: 'Event' as const, target: 'org/demo-app#88', unblocks_when: 'PR 88 merges into main' },
      next_check_in: '2099-02-01',
      listener: {
        condition: {
          type: 'next_occurrence' as const,
          family: 'github' as const,
          event_type: 'pr.merged',
          filters: [{ field: 'pr_number', op: 'eq' as const, value: 88 }, { field: 'base_branch', op: 'eq' as const, value: 'main' }],
        },
      },
    }
    const pausedRes = parse(await alpha2.callTool({ name: 'transition_work', arguments: opBetween }))
    expect(pausedRes.status).toBe('paused')

    // Event arrives while card write is paused! Must NOT fire before arming, and MUST NOT be lost after arming.
    s2.advanceMs(1000)
    s2.eventer.store.ingestFact({
      kind: 'fact',
      event_id: 'evt-pr-88-merged',
      source_id: 'github:org/demo-app',
      environment: 'prod',
      family: 'github',
      event_type: 'pr.merged',
      subject: { type: 'pr', id: 'org/demo-app#88' },
      observed_at: new Date(s2.getNow()).toISOString(),
      occurred_at: new Date(s2.getNow()).toISOString(),
      timing_honesty: 'source_occurred',
      summary: 'PR 88 merged into main',
      evidence_pointer: 'evt-pr-88-merged',
      fields: { repo: 'org/demo-app', pr_number: 88, base_branch: 'main' },
    }, s2.getNow())
    expect(existsSync(join(s2.mateAlphaHome, 'delivered-ids.log'))).toBe(false)
    expect(s2.eventer.store.listDeliveriesForListener(pausedRes.listener_id)).toHaveLength(0)

    // Unavailable Jira on match recheck -> waits & retries, never marks "gone"
    s2.advanceMs(1000)
    // Resume Block; inject 1 unavailable read right when deliverOne rechecks after match
    const origRecheck = s2.jiraWork.readCardWaitForRecheck.bind(s2.jiraWork)
    let failFirstRecheck = true
    vi.spyOn(s2.jiraWork, 'readCardWaitForRecheck').mockImplementation(async (id, flagged) => {
      if (failFirstRecheck) {
        failFirstRecheck = false
        return { status: 'unavailable', reason: 'Jira temporarily unreachable (503)' }
      }
      return origRecheck(id, flagged)
    })

    const completed = parse(await alpha2.callTool({ name: 'transition_work', arguments: opBetween }))
    expect(completed).toMatchObject({
      outcome: 'saved',
      status: 'matched',
      delivery: { status: 'retrying' },
    })
    expect(completed.listener.status).toBe('matched')

    // Drain due after backoff -> recheck succeeds and delivers wake!
    s2.advanceMs(500)
    await s2.eventer.dispatcher.drainDue(s2.getNow())
    const finalDelivery = s2.eventer.store.getDelivery(completed.delivery.delivery_id)
    expect(finalDelivery?.delivery.status).toBe('accepted')
  })

  it('Criterion 5: ends old listener on clear, change, re-entry, cancel, reassignment, and match races', async () => {
    const s = await setupStack()
    const alpha = await s.connect(s.alphaAuth)

    const armCard = async (id: string, key: string, opSuffix: string, prNum: number) => {
      const issue = s.jiraFixture.addIssue({ id, key, owner: 'mate-alpha' })
      const res = parse(await alpha.callTool({
        name: 'transition_work',
        arguments: {
          card_id: s.cardId(issue.id),
          operation_id: `op-c5-${opSuffix}`,
          verb: 'Block',
          blocker: { type: 'Event', target: `org/demo-app#${prNum}`, unblocks_when: `PR ${prNum} merges` },
          next_check_in: '2099-03-01',
          listener: {
            condition: { type: 'next_occurrence', family: 'github', event_type: 'pr.merged', filters: [{ field: 'pr_number', op: 'eq', value: prNum }] },
          },
        },
      }))
      return { issue, res }
    }

    // 1. Cleared via jira_edit blocker: null
    const { issue: iClear, res: rClear } = await armCard('90401', 'DEMO-401', 'clear', 101)
    await alpha.callTool({
      name: 'update_work',
      arguments: { kind: 'jira_edit', card_id: s.cardId(iClear.id), operation_id: 'op-clear-1', blocker: null },
    })
    expect(s.eventer.store.getListener(rClear.listener_id)?.status).toBe('cancelled')

    // 2. Changed via jira_edit blocker: Actor, and refusing bare Event edit in Waiting For
    const { issue: iChange, res: rChange } = await armCard('90402', 'DEMO-402', 'change', 102)
    const bareEventEdit = parse(await alpha.callTool({
      name: 'update_work',
      arguments: {
        kind: 'jira_edit',
        card_id: s.cardId(iChange.id),
        operation_id: 'op-bare-event',
        blocker: { type: 'Event', target: 'org/demo-app#999', unblocks_when: 'PR 999 merges' },
      },
    }))
    expect(bareEventEdit).toMatchObject({ outcome: 'not-saved', code: 'invalid-work' })
    await alpha.callTool({
      name: 'update_work',
      arguments: {
        kind: 'jira_edit',
        card_id: s.cardId(iChange.id),
        operation_id: 'op-change-actor',
        blocker: { type: 'Actor', target: 'team:ops', unblocks_when: 'Ops approves' },
      },
    })
    expect(s.eventer.store.getListener(rChange.listener_id)?.status).toBe('cancelled')

    // 3. Reassigned owner via jira_edit
    const { issue: iOwner, res: rOwner } = await armCard('90403', 'DEMO-403', 'owner', 103)
    await alpha.callTool({
      name: 'update_work',
      arguments: { kind: 'jira_edit', card_id: s.cardId(iOwner.id), operation_id: 'op-reassign', owner: 'mate-beta' },
    })
    expect(s.eventer.store.getListener(rOwner.listener_id)?.status).toBe('cancelled')

    // 4. Cancelled via transition_work Cancel
    const { issue: iCancel, res: rCancel } = await armCard('90404', 'DEMO-404', 'cancel', 104)
    await alpha.callTool({
      name: 'transition_work',
      arguments: {
        card_id: s.cardId(iCancel.id),
        operation_id: 'op-cancel-card',
        verb: 'Cancel',
        reason: 'No longer needed',
        disposition: 'No live work',
      },
    })
    expect(s.eventer.store.getListener(rCancel.listener_id)?.status).toBe('cancelled')

    // 5. Re-entered via Resolve Wait -> Block
    const { issue: iReenter, res: rReenter1 } = await armCard('90405', 'DEMO-405', 'reenter1', 105)
    await alpha.callTool({
      name: 'update_work',
      arguments: { kind: 'jira_edit', card_id: s.cardId(iReenter.id), operation_id: 'op-reenter-clr', blocker: null },
    })
    await alpha.callTool({
      name: 'transition_work',
      arguments: { card_id: s.cardId(iReenter.id), operation_id: 'op-reenter-res', verb: 'Resolve Wait', to: 'In Progress', evidence: 'Resuming' },
    })
    const rReenter2 = parse(await alpha.callTool({
      name: 'transition_work',
      arguments: {
        card_id: s.cardId(iReenter.id),
        operation_id: 'op-reenter-2',
        verb: 'Block',
        blocker: { type: 'Event', target: 'org/demo-app#106', unblocks_when: 'PR 106 merges' },
        next_check_in: '2099-03-01',
        listener: {
          condition: { type: 'next_occurrence', family: 'github', event_type: 'pr.merged', filters: [{ field: 'pr_number', op: 'eq', value: 106 }] },
        },
      },
    }))
    expect(s.eventer.store.getListener(rReenter1.listener_id)?.status).toBe('cancelled')
    expect(rReenter2.status).toBe('armed')

    // 6. Match racing directly with Jira reassignment, cancellation, and re-entry (outside MCP!)
    const { issue: iRaceReassign, res: rRace1 } = await armCard('90406', 'DEMO-406', 'race-reassign', 201)
    const { issue: iRaceCancel, res: rRace2 } = await armCard('90407', 'DEMO-407', 'race-cancel', 202)
    const { issue: iRaceReentry, res: rRace3 } = await armCard('90408', 'DEMO-408', 'race-reentry', 203)

    // Mutate Jira directly right as matching events arrive
    iRaceReassign.fields[jiraConfig.fields.owner] = { value: 'mate-beta' }
    s.jiraFixture.appendHistory(iRaceReassign.id, [{ fieldId: jiraConfig.fields.owner, fromString: 'mate-alpha', toString: 'mate-beta' }])

    iRaceCancel.fields.status = { name: 'Canceled' }
    s.jiraFixture.appendHistory(iRaceCancel.id, [{ fieldId: 'status', fromString: 'Waiting For', toString: 'Canceled' }])

    // Re-entry in Jira directly (new wait_generation!)
    s.jiraFixture.appendHistory(iRaceReentry.id, [
      { fieldId: 'status', fromString: 'Waiting For', toString: 'In Progress' },
      { fieldId: 'status', fromString: 'In Progress', toString: 'Waiting For' },
    ])

    s.advanceMs(1000)
    for (const [idx, pr] of [201, 202, 203].entries()) {
      s.eventer.store.ingestFact({
        kind: 'fact',
        event_id: `evt-race-${pr}`,
        source_id: 'github:org/demo-app',
        environment: 'prod',
        family: 'github',
        event_type: 'pr.merged',
        subject: { type: 'pr', id: `org/demo-app#${pr}` },
        observed_at: new Date(s.getNow() + idx).toISOString(),
        occurred_at: new Date(s.getNow() + idx).toISOString(),
        timing_honesty: 'source_occurred',
        summary: `PR ${pr} merged`,
        evidence_pointer: `evt-race-${pr}`,
        fields: { repo: 'org/demo-app', pr_number: pr },
      }, s.getNow())
    }
    await s.eventer.dispatcher.drainDue(s.getNow())

    for (const listenerId of [rRace1.listener_id, rRace2.listener_id, rRace3.listener_id]) {
      expect(s.eventer.store.getListener(listenerId)?.status).toBe('cancelled')
      const dels = s.eventer.store.listDeliveriesForListener(listenerId)
      expect(dels[0]?.status).toBe('obsolete')
    }
    expect(iRaceReassign.fields.status.name).toBe('Waiting For')
    expect(iRaceCancel.fields.status.name).toBe('Canceled')
    expect(iRaceReentry.fields.status.name).toBe('Waiting For')
  })

  it('ends a recurring resolve_wait paused after a match was reserved', async () => {
    const s = await setupStack()
    const alpha = await s.connect(s.alphaAuth)
    const issue = s.jiraFixture.addIssue()
    const registration = parse(await alpha.callTool({
      name: 'transition_work',
      arguments: {
        ...block(s.cardId(issue.id), 'op-paused-resolve'),
        listener: { condition, action: 'resolve_wait', lifetime: { kind: 'until_cancelled' } },
      },
    }))
    publish(s, 'evt-paused-resolve')
    const { listener_id, listener } = registration
    s.eventer.store.pauseListener(listener_id, listener.caller)
    await s.eventer.dispatcher.drainDue(s.getNow())
    expect(issue.fields.status.name).toBe('Queued')
    expect(s.eventer.store.listDeliveriesForListener(listener_id)).toMatchObject([{ status: 'accepted' }])
    expect(s.eventer.store.getListener(listener_id)?.status).toBe('cancelled')
  })

  it('ends recurring resolve_wait listeners after accepting queued and kept-waiting matches', async () => {
    let interrupt = true
    const s = await setupStack({
      onCardWaitStep(step) { if (interrupt && step === 'after_pending') throw new Error('Interrupted') },
    })
    const alpha = await s.connect(s.alphaAuth)
    const queued = s.jiraFixture.addIssue({ id: '90601', key: 'DEMO-601', owner: 'mate-alpha' })
    const waiting = s.jiraFixture.addIssue({ id: '90602', key: 'DEMO-602', owner: 'mate-alpha' })
    const register = async (issue: FixtureIssue, lifetime: object) => parse(await alpha.callTool({
      name: 'transition_work',
      arguments: {
        ...block(s.cardId(issue.id), `op-recurring-${issue.id}`),
        listener: { condition, action: 'resolve_wait', lifetime },
      },
    }))
    const lifetime = { kind: 'until_cancelled' }
    expect(await register(queued, lifetime)).toMatchObject({ status: 'paused' })
    interrupt = false
    publish(s, 'evt-resolve-replay')
    const replay = await register(queued, lifetime)
    expect(replay).toMatchObject({ status: 'cancelled', listener: { status: 'cancelled' } })
    expect(queued.fields.status.name).toBe('Queued')

    const live = await register(waiting, { kind: 'until_date', expires_at: new Date(s.getNow() + 60_000).toISOString() })
    s.jiraFixture.addLink(waiting.id, queued.id)
    publish(s, 'evt-resolve-live')
    await s.eventer.dispatcher.drainDue(s.getNow())
    expect(waiting.fields.status.name).toBe('Waiting For')
    publish(s, 'evt-resolve-again')
    for (const registration of [replay, live]) {
      expect(s.eventer.store.getListener(registration.listener_id)?.status).toBe('cancelled')
      expect(s.eventer.store.listDeliveriesForListener(registration.listener_id)).toMatchObject([
        { status: 'accepted', execution: { status: 'carried_out' } },
      ])
    }
  })

  it('Criterion 6: notification default vs explicit resolve_wait with holds, flags, neverQueue, open decisions, two waits on one card, and permissions', { timeout: 15_000 }, async () => {
    const s = await setupStack({
      flaggedField: 'customfield_11099',
      holdOwners: ['HeldOwner'],
      holdPhrases: ['hold for approval'],
      neverQueue: ['DEMO-504'],
    })
    const alpha = await s.connect(s.alphaAuth)

    const blockWithResolve = async (issue: FixtureIssue, opId: string, prNum: number, action: 'wake_me' | 'resolve_wait' = 'resolve_wait') => {
      return parse(await alpha.callTool({
        name: 'transition_work',
        arguments: {
          card_id: s.cardId(issue.id),
          operation_id: opId,
          verb: 'Block',
          blocker: { type: 'Event', target: `org/demo-app#${prNum}`, unblocks_when: `PR ${prNum} merges` },
          next_check_in: '2099-03-01',
          listener: {
            action,
            condition: { type: 'next_occurrence', family: 'github', event_type: 'pr.merged', filters: [{ field: 'pr_number', op: 'eq', value: prNum }] },
          },
        },
      }))
    }

    // 1. Default wake_me keeps card in Waiting For; explicit resolve_wait moves to Queued (never In Progress!)
    const iWake = s.jiraFixture.addIssue({ id: '90501', key: 'DEMO-501', owner: 'mate-alpha' })
    const iResolve = s.jiraFixture.addIssue({ id: '90502', key: 'DEMO-502', owner: 'mate-alpha' })
    await blockWithResolve(iWake, 'op-c6-wake', 301, 'wake_me')
    const rResolve = await blockWithResolve(iResolve, 'op-c6-resolve', 301, 'resolve_wait')

    // 2. Held/flagged/neverQueue/open-decision/missing-permission cards stay Waiting For and park
    const iFlagged = s.jiraFixture.addIssue({ id: '90503', key: 'DEMO-503', owner: 'mate-alpha', flagged: true })
    const iNeverQueue = s.jiraFixture.addIssue({ id: '90504', key: 'DEMO-504', owner: 'mate-alpha' })
    const iOpenDecision = s.jiraFixture.addIssue({
      id: '90505',
      key: 'DEMO-505',
      owner: 'mate-alpha',
      decisions: 'D1 [Open]: Confirm approach?',
    })
    const iHoldPhrase = s.jiraFixture.addIssue({
      id: '90506',
      key: 'DEMO-506',
      owner: 'mate-alpha',
      description: 'Instructions: Step 1 (hold for approval).\nSuccess criteria: Approved.',
    })
    const iHeldOwner = s.jiraFixture.addIssue({ id: '90510', key: 'DEMO-510', owner: 'HeldOwner' })
    const rFlagged = await blockWithResolve(iFlagged, 'op-c6-flag', 301, 'resolve_wait')
    const rNever = await blockWithResolve(iNeverQueue, 'op-c6-nq', 301, 'resolve_wait')
    const rDecision = await blockWithResolve(iOpenDecision, 'op-c6-dec', 301, 'resolve_wait')
    const rPhrase = await blockWithResolve(iHoldPhrase, 'op-c6-phrase', 301, 'resolve_wait')
    const rHeldOwner = await blockWithResolve(iHeldOwner, 'op-c6-held-owner', 301, 'resolve_wait')

    // 3. Two waits on one card: Event wait + open inward Jira Blocks link
    const iBlocker = s.jiraFixture.addIssue({ id: '90509', key: 'DEMO-509', status: 'In Progress', owner: 'mate-alpha' })
    const iTwoWaits = s.jiraFixture.addIssue({ id: '90507', key: 'DEMO-507', owner: 'mate-alpha' })
    const rTwoWaits = await blockWithResolve(iTwoWaits, 'op-c6-two', 301, 'resolve_wait')
    s.jiraFixture.addLink(iTwoWaits.id, iBlocker.id)

    s.advanceMs(1000)
    s.eventer.store.ingestFact({
      kind: 'fact',
      event_id: 'evt-pr-301',
      source_id: 'github:org/demo-app',
      environment: 'prod',
      family: 'github',
      event_type: 'pr.merged',
      subject: { type: 'pr', id: 'org/demo-app#301' },
      observed_at: new Date(s.getNow()).toISOString(),
      occurred_at: new Date(s.getNow()).toISOString(),
      timing_honesty: 'source_occurred',
      summary: 'PR 301 merged',
      evidence_pointer: 'evt-pr-301',
      fields: { repo: 'org/demo-app', pr_number: 301 },
    }, s.getNow())
    await s.eventer.dispatcher.drainDue(s.getNow())

    // Notification card stayed Waiting For; resolve_wait card moved to Queued (never started work)
    expect(iWake.fields.status.name).toBe('Waiting For')
    expect(iResolve.fields.status.name).toBe('Queued')
    expect(s.eventer.store.getListener(rResolve.listener_id)?.status).toBe('matched')
    expect(s.eventer.store.listDeliveriesForListener(rResolve.listener_id)[0]).toMatchObject({
      status: 'accepted',
      execution: { status: 'carried_out' },
    })

    // All held/blocked cards remained Waiting For and parked cleanly
    for (const [iss, reg] of [
      [iFlagged, rFlagged],
      [iNeverQueue, rNever],
      [iOpenDecision, rDecision],
      [iHoldPhrase, rPhrase],
      [iHeldOwner, rHeldOwner],
    ] as const) {
      expect(iss.fields.status.name).toBe('Waiting For')
      expect(s.eventer.store.listDeliveriesForListener(reg.listener_id)[0]?.status).toBe('parked')
    }

    // Card with two waits kept waiting in Waiting For!
    expect(iTwoWaits.fields.status.name).toBe('Waiting For')
    expect(s.eventer.store.listDeliveriesForListener(rTwoWaits.listener_id)[0]).toMatchObject({
      status: 'accepted',
      execution: { status: 'carried_out', summary: expect.stringContaining('remains in Waiting For') },
    })

    // Permission / Resolve Wait unavailable check
    const iNoPerm = s.jiraFixture.addIssue({ id: '90508', key: 'DEMO-508', owner: 'mate-alpha' })
    const rNoPerm = await blockWithResolve(iNoPerm, 'op-c6-perm', 302, 'resolve_wait')
    s.jiraFixture.controls.denyResolveWait = true
    s.advanceMs(1000)
    s.eventer.store.ingestFact({
      kind: 'fact',
      event_id: 'evt-pr-302',
      source_id: 'github:org/demo-app',
      environment: 'prod',
      family: 'github',
      event_type: 'pr.merged',
      subject: { type: 'pr', id: 'org/demo-app#302' },
      observed_at: new Date(s.getNow()).toISOString(),
      occurred_at: new Date(s.getNow()).toISOString(),
      timing_honesty: 'source_occurred',
      summary: 'PR 302 merged',
      evidence_pointer: 'evt-pr-302',
      fields: { repo: 'org/demo-app', pr_number: 302 },
    }, s.getNow())
    await s.eventer.dispatcher.drainDue(s.getNow())
    expect(iNoPerm.fields.status.name).toBe('Waiting For')
    expect(s.eventer.store.listDeliveriesForListener(rNoPerm.listener_id)[0]?.status).toBe('parked')
  })

  it('Criterion 7 & multi-card signal: WorkWaits and TswTendHandler step aside for Eventer-claimed waits while handling legacy waits on the same event', async () => {
    const s = await setupStack({ closedWatchRetentionMs: 5000 })
    const alpha = await s.connect(s.alphaAuth)

    // --- Part A: WorkWaits + Eventer on same tinstar.state.* signal (one signal satisfies A, leaves B partly open) ---
    const issueEventer = s.jiraFixture.addIssue({ id: '90601', key: 'DEMO-601', owner: 'mate-alpha' })
    const rEventer = parse(await alpha.callTool({
      name: 'transition_work',
      arguments: {
        card_id: s.cardId(issueEventer.id),
        operation_id: 'op-c7-eventer-state',
        verb: 'Block',
        blocker: { type: 'Event', target: 'vpp:demo-burst', unblocks_when: 'VPP burst clean' },
        next_check_in: '2099-03-01',
        listener: {
          condition: {
            type: 'current_state',
            topic: 'tinstar.state.resource.vpp_demo',
            filters: [{ field: 'clean', op: 'eq', value: true }],
          },
        },
      },
    }))

    // Partial composite wait on DEMO-602 (needs VPP burst AND second gate)
    const issuePartial = s.jiraFixture.addIssue({ id: '90602', key: 'DEMO-602', owner: 'mate-alpha' })
    const rPartial = parse(await alpha.callTool({
      name: 'transition_work',
      arguments: {
        card_id: s.cardId(issuePartial.id),
        operation_id: 'op-c7-partial',
        verb: 'Block',
        blocker: { type: 'Event', target: 'vpp:demo-composite', unblocks_when: 'VPP clean and gate 2 approved' },
        next_check_in: '2099-03-01',
        listener: {
          condition: {
            type: 'all_of',
            parts: [
              { kind: 'current_truth', part_id: 'vpp-clean', topic: 'tinstar.state.resource.vpp_demo', filters: [{ field: 'clean', op: 'eq', value: true }] },
              { kind: 'current_truth', part_id: 'gate-two', topic: 'tinstar.state.resource.gate_two', filters: [{ field: 'approved', op: 'eq', value: true }] },
            ],
          },
        },
      },
    }))

    // Legacy WorkWaits card on the SAME state topic
    const legacyCardId = s.cardId('90603')
    s.jiraFixture.addIssue({
      id: '90603',
      key: 'DEMO-603',
      status: 'Waiting For',
      owner: 'mate-alpha',
      blocker: {
        type: 'Event',
        target: 'tinstar.state.resource.vpp_demo',
        unblocks_when: 'tinstar-wait-v1 {"field":"clean","equals":true}\nLegacy state wait',
      },
      dueDate: '2099-03-01',
    })

    const legacyPublishes: Array<{ cardId: string; eventId: string }> = []
    const leases = new CardLeases(s.root)
    const workWaits = new WorkWaits(leases, {
      list: () => s.jiraWork.eventWaitCards(),
      read: card => s.jiraWork.eventWait(card),
      route: async () => ({ mate: 'mate-alpha', home: s.mateAlphaHome, task: null, spawn: null }),
      publish: async (_route, wake) => {
        const payload = JSON.parse(wake.body.split('\n')[1]!) as { card: string }
        legacyPublishes.push({ cardId: payload.card, eventId: wake.event_id })
        return { sequence: legacyPublishes.length, streamCreated: 's', consumerCreated: 'c' }
      },
      receipt: async () => 'pending',
      warn: () => {},
      claimedByEventer: (cardId, generation) => s.eventer.isCardWaitClaimed(cardId, generation),
    }, s.getNow)
    await workWaits.initialize()

    s.advanceMs(1000)
    const statePayload = {
      schema: 'tinstar.state.v1',
      kind: 'state',
      event_id: 'evt-vpp-clean-1',
      source_id: 'resource:vpp',
      environment: 'prod',
      topic: 'tinstar.state.resource.vpp_demo',
      observed_at: new Date(s.getNow()).toISOString(),
      fresh_until: new Date(s.getNow() + 600_000).toISOString(),
      revision: 1,
      state: { clean: true },
    }
    await workWaits.observe('tinstar.state.resource.vpp_demo', statePayload)
    await workWaits.reconcile()

    // Feed normalized state into Eventer
    s.eventer.store.ingestState({
      kind: 'state',
      event_id: 'evt-vpp-clean-1',
      source_id: 'resource:vpp',
      environment: 'prod',
      family: 'resource',
      topic: 'tinstar.state.resource.vpp_demo',
      subject: { type: 'resource', id: 'vpp_demo' },
      observed_at: new Date(s.getNow()).toISOString(),
      fresh_until: new Date(s.getNow() + 600_000).toISOString(),
      revision: 1,
      freshness: 'fresh',
      state: { clean: true },
      summary: 'VPP clean',
      evidence_pointer: 'evt-vpp-clean-1',
    }, s.getNow())
    await s.eventer.dispatcher.drainDue(s.getNow())

    // WorkWaits fired ONLY for legacy DEMO-603; stepped aside for DEMO-601 & DEMO-602
    expect(legacyPublishes.map(p => p.cardId)).toEqual([legacyCardId])
    // Eventer satisfied DEMO-601 and left DEMO-602 partly open
    expect(s.eventer.store.getListener(rEventer.listener_id)?.status).toBe('matched')
    expect(s.eventer.store.listDeliveriesForListener(rEventer.listener_id)[0]?.status).toBe('accepted')
    expect(s.eventer.store.getListener(rPartial.listener_id)).toMatchObject({
      status: 'armed',
      partial_state: {
        satisfied_parts: ['vpp-clean'],
        pending_parts: ['gate-two'],
      },
    })

    // --- Part B: TswTendHandler + Eventer on same ticket.status.changed event ---
    const blockerIssue = s.jiraFixture.addIssue({ id: '90610', key: 'DEMO-610', status: 'Done', owner: 'mate-alpha' })
    const claimedDep = s.jiraFixture.addIssue({ id: '90611', key: 'DEMO-611', owner: 'mate-alpha' })
    const doneCondition = {
      type: 'next_occurrence',
      family: 'jira',
      event_type: 'ticket.status.changed',
      filters: [{ field: 'issue_key', op: 'eq', value: 'DEMO-610' }, { field: 'status', op: 'eq', value: 'Done' }],
    }
    const rClaimedDep = parse(await alpha.callTool({
      name: 'transition_work',
      arguments: {
        card_id: s.cardId(claimedDep.id),
        operation_id: 'op-c7-tend-eventer',
        verb: 'Block',
        blocker: { type: 'Event', target: 'DEMO-610', unblocks_when: 'DEMO-610 is Done' },
        next_check_in: '2099-03-01',
        listener: {
          action: 'resolve_wait',
          condition: doneCondition,
        },
      },
    }))
    const kept = s.jiraFixture.addIssue({ id: '90613', key: 'DEMO-613', owner: 'mate-alpha' })
    const recurring = parse(await alpha.callTool({
      name: 'transition_work',
      arguments: {
        ...block(s.cardId(kept.id), 'op-c7-kept'),
        blocker: {
          type: 'Event', target: 'DEMO-610',
          unblocks_when: 'Dependency: DEMO-610 | Unblocks when: DEMO-610 is Done | Type: Event | ID: DEMO-610\nDependency: partner | Unblocks when: Partner approves | Type: Actor | ID: partner',
        },
        listener: { action: 'resolve_wait', lifetime: { kind: 'until_cancelled' }, condition: doneCondition },
      },
    }))
    const legacyDep = s.jiraFixture.addIssue({
      id: '90612',
      key: 'DEMO-612',
      status: 'Waiting For',
      owner: 'mate-alpha',
      blocker: { type: 'Event', target: 'DEMO-610', unblocks_when: 'DEMO-610 is Done' },
      dueDate: '2099-03-01',
    })

    const tendAdapter: TendJiraAdapter = {
      projectId: jiraConfig.projectId,
      cloudId: jiraConfig.cloudId,
      jiraSite: jiraConfig.url,
      epicIssueTypeId: jiraConfig.issueTypes.Epic,
      blocksLinkTypeId: jiraConfig.blocksLinkTypeId,
      readTendIssue: (id, opts) => s.jiraWork.readTendIssue(id, opts),
      readTendComments: id => s.jiraWork.readTendComments(id),
      writeDispatched: (actor, opId) => s.jiraWork.writeDispatched(actor, opId),
      setTendLabel: (cId, opId, lbl, pres, actor) => s.jiraWork.setTendLabel(cId, opId, lbl, pres, actor),
      epicChildren: key => s.jiraWork.epicChildren(key),
      closeTendEpic: (cId, opId, tr, cmt, actor) => s.jiraWork.closeTendEpic(cId, opId, tr, cmt, actor),
      waitingForTendCards: opts => s.jiraWork.waitingForTendCards(opts),
      readWaitGeneration: id => s.jiraWork.readWaitGeneration(id),
      offersResolveWait: (cId, pref) => s.jiraWork.offersResolveWait(cId, pref),
      clearWaitForTend: (cId, opId, opts, actor) => s.jiraWork.clearWaitForTend(cId, opId, opts, actor),
      transition: (inp, actor, bw, da, hp, pref) => s.jiraWork.transition(inp, actor, bw, da, hp, pref),
    }

    const tendHandler = new TswTendHandler({
      jira: tendAdapter,
      config: {
        enabled: true,
        dryRun: false,
        server: 'nats://127.0.0.1:4222',
        stream: 'TINSTAR_FACTS',
        durable: 'tsw-tend',
        filterSubject: 'tinstar.fact.jira.ticket.>',
        projectKeys: ['DEMO'],
        debounceMs: 0,
        missingUnblockLabel: 'missing-unblock-condition',
        fields: {},
        transitions: { epicClose: { name: 'Close' }, resolveWait: { name: 'Resolve Wait' } },
        teammates: [],
        ownerReviewers: [],
        reviewListHourUtc: 13,
        neverQueue: [],
        holdOwners: [],
        holdPhrases: [],
      },
      publishWake: async () => {},
      recordReviewArrival: () => {},
      isCardWaitClaimedByEventer: (cardId, generation) => s.eventer.isCardWaitClaimed(cardId, generation),
      now: s.getNow,
    })

    s.advanceMs(1000)
    const tendEvent = {
      subjectId: `jira:ticket:${cloudId}:${blockerIssue.id}`,
      issueId: blockerIssue.id,
      issueKey: blockerIssue.key,
      fromStatus: 'In Progress',
      toStatus: 'Done',
      lastEventId: 'evt-demo-610-done',
      occurredAt: new Date(s.getNow()).toISOString(),
      eventCount: 1,
    }
    const tendResult = await tendHandler.evaluateAndHandle(tendEvent)

    // Tend resolved ONLY legacy DEMO-612; stepped aside for Eventer-claimed DEMO-611
    expect(tendResult.actions.filter(a => a.action === 'resolve_wait').map(a => a.key)).toEqual(['DEMO-612'])
    expect(legacyDep.fields.status.name).toBe('Queued')
    expect(claimedDep.fields.status.name).toBe('Waiting For')

    // Now Eventer processes the same event and resolves DEMO-611 exactly once
    s.eventer.store.ingestFact({
      kind: 'fact',
      event_id: 'evt-demo-610-done',
      source_id: `jira:cloud:${cloudId}:project:${jiraConfig.projectId}`,
      environment: 'prod',
      family: 'jira',
      event_type: 'ticket.status.changed',
      subject: { type: 'ticket', id: `jira:ticket:${cloudId}:${blockerIssue.id}` },
      observed_at: new Date(s.getNow()).toISOString(),
      occurred_at: new Date(s.getNow()).toISOString(),
      timing_honesty: 'source_occurred',
      summary: 'DEMO-610 moved to Done',
      evidence_pointer: 'evt-demo-610-done',
      fields: { issue_key: 'DEMO-610', status: 'Done' },
    }, s.getNow())
    await s.eventer.dispatcher.drainDue(s.getNow())

    expect(claimedDep.fields.status.name).toBe('Queued')
    expect(s.eventer!.store.listDeliveriesForListener(rClaimedDep.listener_id)[0]?.status).toBe('accepted')
    expect(s.eventer.store.getListener(recurring.listener_id)?.status).toBe('cancelled')
    s.advanceMs(6000)
    publish(s, 'evt-retention')
    expect(s.eventer.store.listDeliveriesForListener(recurring.listener_id)).toMatchObject([
      { status: 'accepted', execution: { summary: expect.stringContaining('second wait entry') } },
    ])
    const generation = recurring.wait.wait_generation
    expect(s.eventer.isCardWaitClaimed(s.cardId(kept.id), generation)).toBe(true)
    expect(s.eventer.isCardWaitClaimed(s.cardId(kept.id), 'other')).toBe(false)
    const replay = await tendHandler.evaluateAndHandle(tendEvent)
    expect(replay.actions.filter(a => a.key === kept.key)).toEqual([])
    expect(kept.fields.status.name).toBe('Waiting For')
  })

  it('Rollout safety (requireWaitRegistration): no eventer block, default false, and true across full and mate tool entries', { timeout: 20_000 }, async () => {
    const sampleBlocker = { type: 'Event' as const, target: 'org/demo-app#77', unblocks_when: 'PR 77 merges' }
    const sampleCondition = {
      type: 'next_occurrence' as const,
      family: 'github' as const,
      event_type: 'pr.merged',
      filters: [{ field: 'pr_number', op: 'eq' as const, value: 77 }],
    }

    for (const mode of ['no_eventer', 'default_false', 'explicit_false', 'true'] as const) {
      const s = await setupStack({
        mateLabels: ['mate-alpha'],
        includeEventer: mode !== 'no_eventer',
        requireWaitRegistration: mode === 'default_false' ? 'omitted' : mode === 'true',
      })
      if (mode === 'no_eventer') {
        expect(s.loaded.eventer).toBeUndefined()
      } else {
        expect(s.loaded.eventer?.requireWaitRegistration).toBe(mode === 'true')
      }

      // Full tool client (not in mateLabels) and Mate tool client (mate-alpha in mateLabels)
      const fullClient = await s.connect({ 'X-Tinstar-Caller': 'coordinator' })
      const provenFullClient = await s.connect({ 'X-Tinstar-Caller': 'mate-beta', 'X-Tinstar-Caller-Authorization': s.betaAuth['X-Tinstar-Caller-Authorization'] })
      const mateClient = await s.connect({ 'X-Tinstar-Caller': 'mate-alpha' })

      const fullListed = (await fullClient.listTools()).tools.map(t => t.name)
      const mateListed = (await mateClient.listTools()).tools.map(t => t.name)
      expect(fullListed).toContain('transition_work')
      expect(mateListed).not.toContain('transition_work')
      expect(mateListed).toContain('update_work')

      // 1. Bare Event wait WITHOUT listener or manual_exception
      const iFullBare = s.jiraFixture.addIssue({ id: '90801', key: 'DEMO-801', owner: 'mate-beta' })
      const rFullBare = parse(await fullClient.callTool({
        name: 'transition_work',
        arguments: {
          card_id: s.cardId(iFullBare.id),
          operation_id: `op-full-bare-${mode}`,
          verb: 'Block',
          blocker: sampleBlocker,
          next_check_in: '2099-03-01',
        },
      }))

      const iMateBare = s.jiraFixture.addIssue({ id: '90802', key: 'DEMO-802', owner: 'mate-alpha', status: 'To Do' })
      const rMateBare = parse(await mateClient.callTool({
        name: 'update_work',
        arguments: {
          kind: 'jira_edit',
          card_id: s.cardId(iMateBare.id),
          operation_id: `op-mate-bare-${mode}`,
          blocker: sampleBlocker,
        },
      }))

      const iFullEditBare = s.jiraFixture.addIssue({ id: '90805', key: 'DEMO-805', owner: 'mate-beta', status: 'To Do' })
      const rFullEditBare = parse(await fullClient.callTool({
        name: 'update_work',
        arguments: {
          kind: 'jira_edit',
          card_id: s.cardId(iFullEditBare.id),
          operation_id: `op-full-edit-bare-${mode}`,
          blocker: sampleBlocker,
        },
      }))

      if (mode === 'true') {
        expect(rFullBare).toMatchObject({ outcome: 'not-saved', code: 'invalid-work' })
        expect(rMateBare).toMatchObject({ outcome: 'not-saved', code: 'invalid-work' })
        expect(rFullEditBare).toMatchObject({ outcome: 'not-saved', code: 'invalid-work' })
      } else {
        expect(rFullBare).toMatchObject({
          outcome: 'saved',
          card: { status: 'Waiting For', blocker: sampleBlocker },
          message: expect.stringContaining('nobody is listening'),
        })
        expect(rMateBare).toMatchObject({
          outcome: 'saved',
          card: { blocker: sampleBlocker },
          message: expect.stringContaining('nobody is listening'),
        })
        expect(rFullEditBare).toMatchObject({
          outcome: 'saved',
          card: { blocker: sampleBlocker },
          message: expect.stringContaining('nobody is listening'),
        })
      }

      // 2. Supplied listener on full tool & manual_exception on BOTH full and mate tools
      const iFullListener = s.jiraFixture.addIssue({ id: '90803', key: 'DEMO-803', owner: 'mate-beta' })
      const rFullListener = parse(await provenFullClient.callTool({
        name: 'transition_work',
        arguments: {
          card_id: s.cardId(iFullListener.id),
          operation_id: `op-full-listener-${mode}`,
          verb: 'Block',
          blocker: sampleBlocker,
          next_check_in: '2099-03-01',
          listener: { condition: sampleCondition },
        },
      }))
      if (mode === 'no_eventer') {
        expect(rFullListener).toMatchObject({ outcome: 'not-saved', code: 'invalid-work' })
      } else {
        expect(rFullListener).toMatchObject({
          outcome: 'saved',
          listener: { status: 'armed' },
        })
      }

      const iMateExc = s.jiraFixture.addIssue({ id: '90804', key: 'DEMO-804', owner: 'mate-alpha', status: 'Waiting For' })
      const rMateExc = parse(await mateClient.callTool({
        name: 'update_work',
        arguments: {
          kind: 'jira_edit',
          card_id: s.cardId(iMateExc.id),
          operation_id: `op-mate-exc-${mode}`,
          next_check_in: '2099-03-01',
          blocker: sampleBlocker,
          manual_exception: {
            condition: 'Manual partner signoff',
            reason: 'No event publisher available',
            owner: 'mate-alpha',
          },
        },
      }))
      expect(rMateExc).toMatchObject({
        outcome: 'saved',
        card: { blocker: sampleBlocker },
      })
      if (mode !== 'no_eventer') {
        expect(rMateExc).toMatchObject({
          manual_exception: {
            card_key: 'DEMO-804',
            owner: 'mate-alpha',
          },
        })
      }

      const iFullExc = s.jiraFixture.addIssue({ id: '90806', key: 'DEMO-806', owner: 'mate-beta' })
      const rFullExc = parse(await provenFullClient.callTool({
        name: 'transition_work',
        arguments: {
          card_id: s.cardId(iFullExc.id),
          operation_id: `op-full-exc-${mode}`,
          verb: 'Block',
          blocker: sampleBlocker,
          next_check_in: '2099-03-01',
          manual_exception: {
            condition: 'Manual release signoff',
            reason: 'Offline signoff',
            owner: 'mate-beta',
          },
        },
      }))
      if (mode === 'no_eventer') {
        expect(rFullExc).toMatchObject({ outcome: 'not-saved', code: 'invalid-work' })
      } else {
        expect(rFullExc).toMatchObject({
          outcome: 'saved',
          manual_exception: { card_key: 'DEMO-806', owner: 'mate-beta' },
        })
      }
    }
  })
})
