import { jiraCardPrefix } from '../../../shared/workIdentity'
import { selectJiraMergeRequests } from '../ownerReady'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { createServer, request as createHttpRequest, IncomingMessage } from 'node:http'
import { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Ajv from 'ajv'
import addFormats from 'ajv-formats'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { loadReconciliationConfig, type JiraWorkConfig } from '../config'
import { ReconciliationSources, handleReconciliationRequest } from '..'
import { installToken, ReconciliationMcp } from '../mcp'
import { buildQueue } from '../queue'
import { editJiraDecisions, formatJiraDecisions, jiraEditSchema, jiraTransitions, jiraVerbs, readJiraDecisions } from '../jiraWorkRules'
import { CreationReceipts } from '../workflowReceipts'
import { JiraWork } from '../jiraWork'
import { InspectorReader } from '../../inspector/reader'
import { packetFromCopy } from '../../tinsnips/source'
import { NotionApi } from '../notionApi'
import { followOnProperty } from '../jiraFollowOn'
import { adfText, jiraPropertyKey, jiraText } from '../jira'
import { runTswStatusSync } from '../../../coordinator/tswStatusSync'
import { prepareClawsonMerge } from '../../pulls/clawsonMerge'
import { tswProjectId } from '../tswIdentity'
import { FirstmateUpdates } from '../firstmateUpdates'
import { inboxRequestId } from '../../../shared/ask'
import { log } from '../../logger'

const cloudId = '5bac40b8-c168-4931-90d1-2c8dfe15c6ea'
const config = {
  mode: 'work', url: 'https://sample.atlassian.net', cloudId, projectId: '10001', token: 'fixture-scoped-service-token',
  issueTypes: { Task: '10100', Epic: '10101' },
  fields: { owner: 'customfield_11001', decisions: 'customfield_11002', blockerType: 'customfield_11003', blockerTarget: 'customfield_11004', blockerCondition: 'customfield_11005' },
  blocksLinkTypeId: '10000',
} satisfies JiraWorkConfig
const roots: string[] = []
const clients: Client[] = []
afterEach(async () => {
  await Promise.all(clients.splice(0).map(client => client.close()))
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

it('rejects Jira work configuration that aliases Epic to Task', async () => {
  const root = await mkdtemp(join(tmpdir(), 'jira-work-config-'))
  roots.push(root)
  const jira = { ...config, issueTypes: { Task: config.issueTypes.Task, Epic: config.issueTypes.Task } }
  await writeFile(join(root, 'config.json'), JSON.stringify({ reconciliation: { jira } }))
  const loaded = loadReconciliationConfig(root)
  expect(loaded.jiraWork).toBeUndefined()
  expect(loaded.warnings).toEqual([expect.stringContaining('Invalid Jira work settings')])
})

const types = [
  { id: '10000', name: 'Blocks', inward: 'is blocked by', outward: 'blocks' },
  { id: '10001', name: 'Relates', inward: 'relates to', outward: 'relates to' },
]
const transitions = jiraVerbs.flatMap((name, index) => jiraTransitions[name][1].map((to, destination) => ({
  id: String(index * 10 + destination + 1), name, to: { name: to },
})))
const localizedStatuses = new Map([
  ['Backlog', '待处理'], ['To Do', '待办'], ['Queued', '已排队'], ['In Progress', '正在进行'],
  ['Decision', '决策'], ['Waiting For', '等待中'], ['Ready for Review', '准备审查'],
  ['Waiting for Prod Release', '等待发布'], ['Verify in Prod', '生产验证'], ['Done', '完成'], ['Canceled', '已取消'],
])
const jiraNow = () => new Date(Date.now() - 5000).toISOString()
const typedWait = {
  blocker: { type: 'Actor', target: 'team:reviewers', unblocks_when: 'A reviewer grants access.' },
  next_check_in: '2026-11-30',
}
/** Blank paragraphs come back without a content array. TSW-1 comments 56761 and 56765. */
function jiraStoredBody(body: any) {
  if (!body || body.type !== 'doc' || !Array.isArray(body.content)) return body
  return {
    ...body,
    content: body.content.map((node: any) => node?.type === 'paragraph' && Array.isArray(node.content) && node.content.length === 0
      ? { type: 'paragraph' }
      : node),
  }
}
const response = (value: unknown, status = 200) => value === undefined
  ? new Response(null, { status })
  : new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } })

it('reads one Jira Event wait and keeps its revision across unrelated and cosmetic edits', async () => {
  const id = '81001', card = `jira:sample.atlassian.net:${config.projectId}:${id}`
  const topic = 'tinstar.state.guardian.fixture'
  const previous = 'tinstar-wait-v1 {"field":"online","equals":true}\nOriginal context'
  const current = 'tinstar-wait-v1 { "equals": true, "field": "online" }\nUpdated context'
  const { owner, blockerType, blockerTarget, blockerCondition } = config.fields
  const fields = { project: { id: config.projectId }, issuetype: { id: config.issueTypes.Task }, summary: 'Wait fixture',
    status: { name: 'Waiting For' }, updated: jiraNow(), duedate: null,
    [owner]: { value: 'Hilda' }, [blockerType]: { value: 'Event' }, [blockerTarget]: topic, [blockerCondition]: current }
  const history = [
    { id: '27', items: [{ fieldId: 'status', fromString: 'In Progress', toString: 'Waiting For' }] },
    { id: '28', items: [{ fieldId: 'summary', fromString: 'Earlier title', toString: 'Wait fixture' }] },
    { id: '29', items: [{ fieldId: blockerCondition, fromString: previous, toString: current }] },
  ]
  let unavailable = false
  const fetcher = async (raw: string, init?: RequestInit) => {
    const url = new URL(raw)
    const path = url.pathname.split('/rest/api/3/')[1]
    if (path === 'search/jql') {
      expect(init?.method).toBe('POST')
      expect(JSON.parse(String(init?.body)).jql).toBe('project = 10001 AND status = "Waiting For" AND cf[11003] = "Event" ORDER BY id')
      return response({ isLast: true, issues: [{ id, fields: { project: fields.project } }] })
    }
    expect(init?.method).toBe('GET')
    if (path === `issue/${id}`) return unavailable ? response({}, 404) : response({ id, key: 'TSW-81', fields })
    expect(path).toBe(`issue/${id}/changelog`)
    const startAt = Number(url.searchParams.get('startAt'))
    return response({ startAt, total: history.length, values: history.slice(startAt, startAt + 1) })
  }
  const jira = new JiraWork(config, '/unused-for-read-only-test', fetcher)
  await expect(jira.eventWaitCards()).resolves.toEqual([card])
  await expect(jira.eventWait(card)).resolves.toEqual({ cardId: card, issueId: id, key: 'TSW-81', generation: '27', owner: 'Hilda',
    condition: { field: 'online', equals: true, topic, reason: 'Updated context' } })

  const changed = 'tinstar-wait-v1 {"field":"online","equals":false}'
  fields[blockerCondition] = changed
  history.push({ id: '30', items: [{ fieldId: blockerCondition, fromString: current, toString: changed }] })
  await expect(jira.eventWait(card)).resolves.toMatchObject({ generation: '30', condition: { equals: false } })
  await expect(jira.readWaitGeneration(id)).resolves.toBe('30')
  history.length = 0
  await expect(jira.readWaitGeneration(id)).resolves.toBeUndefined()
  await expect(jira.eventWait(card)).rejects.toThrow('no verified change revision')
  const incomplete = new JiraWork(config, '/unused-for-read-only-test', async () => response({ startAt: 0, total: 1, values: [] }))
  await expect(incomplete.readWaitGeneration(id)).rejects.toThrow('Incomplete Jira wait history')
  const failed = new JiraWork(config, '/unused-for-read-only-test', async () => response({}, 503))
  await expect(failed.readWaitGeneration(id)).rejects.toThrow('Jira HTTP 503')
  fields.status.name = 'Canceled'
  await expect(jira.eventWait(card)).resolves.toBeNull()
  unavailable = true
  await expect(jira.eventWait(card)).rejects.toThrow('Jira HTTP 404')
})

async function fixture(projectId = config.projectId, withNotion = false, url = config.url, extraFields: Partial<JiraWorkConfig['fields']> = {}) {
  const root = await mkdtemp(join(tmpdir(), 'jira-work-mcp-'))
  roots.push(root)
  const { token: _token, ...settings } = { ...config, url, fields: { ...config.fields, ...extraFields } }
  const notion = { token: 'fixture-notion-token', dataSourceId: 'a'.repeat(32) }
  const notionCard = { id: 'b'.repeat(32), url: `https://www.notion.so/${'b'.repeat(32)}`, object: 'page', archived: false, last_edited_time: '2026-01-01T12:00:00Z',
    properties: {
      Name: { type: 'title', title: [{ plain_text: 'Legacy fixture' }] }, Owner: { type: 'select', select: { name: 'Clawson' } },
      Status: { type: 'status', status: { name: 'Queued' } }, 'Next check-in': { type: 'date', date: { start: '2026-01-03' } },
      'Last touched by': { type: 'rich_text', rich_text: [{ plain_text: 'Fixture writer' }] },
    } }
  await writeFile(join(root, 'config.json'), JSON.stringify({ reconciliation: { jira: { ...settings, projectId, token: config.token }, ...(withNotion ? { notion } : {}) } }), { mode: 0o600 })
  const parsed = loadReconciliationConfig(root)
  expect(parsed.jiraWork).toMatchObject({ ...settings, projectId })
  expect(parsed.jira).toBeUndefined()
  const historicalKeys = new Map<string, string>()
  const historyPages: Array<{ startAt: number; maxResults: number }> = []
  const requests: { method: string; path: string; fields: string | null }[] = []
  const search = { directoryUnavailable: false, failScopedNotion: false, rateLimit: '', deniedRead: '', deniedReadStatus: 403, pageSize: 100, failFrom: Infinity, failureStatus: 503, indexed: new Map<string, Record<string, any>>(), indexedKeys: new Map<string, string>() }
  const permissionKeys = ['BROWSE_PROJECTS', 'EDIT_ISSUES', 'ADD_COMMENTS', 'TRANSITION_ISSUES']
  const access = { missing: '' }
  let holdIssueRead: ((id: string, result: Response) => Promise<Response>) | undefined
  const decisionHistory = { moveOnForbidden: '', deleteBeforeHistory: '', deleteOnForbidden: '', deleteAfterHistory: '',
    timeoutAfterForbidden: '', firstPageTotal: undefined as number | undefined }
  let pendingScopeTimeout = ''
  const refusal = { body: JSON.stringify({ errors: { [config.fields.owner]: 'Choose a valid option' } }), status: 400 }
  const controls = { moveAfterHistoryHead: '', reassignDuringCommentRead: false, supersedeOwnerEdit: false, manualDecisionExit: false, slowDecisionHistory: '', delayedDecisionHistory: '', loseDecisionConfirmation: false, decisionHistoryUnavailable: false, decisionHistoryForbidden: false, trackDecisionChanges: false, loseCreate: false, loseEdit: false, loseStagingRead: false, refuseTransition: false, refuseTransitionFor: '', omitComment: false, commentResponse: undefined as 'lost' | 'unreadable' | 'rejected' | 'unavailable' | 'wrong-id' | undefined, directCommentOverrides: {} as Record<string, unknown>, statusDuringCommentRead: '', changeDecisionsOnCommentReadback: '', loseBaselineTime: false, newerCommentsAfterPost: false, rejectSearch: false, staleSearch: false, wrongCreate: false, beforeWrite: '', loseLink: false, loseAttachment: false, attachmentStatus: 0, moveDuringComments: false, delayedComment: '', delayedCommentAuthor: 'fixture-service', delayedCommentTime: '', transitionList: undefined as Array<{ id: string; name: string; to: { id?: string; name: string }; isAvailable?: boolean }> | undefined, lastTransitionId: '' }
  type FixtureIssue = { id: string; key: string; fields: Record<string, any>; properties: Record<string, unknown>; comments: any[] }
  const issues = new Map<string, FixtureIssue>()
  const propertyWrite = { outcome: undefined as 'lost-response' | 'ignored' | undefined }
  const links = new Map<string, { type: typeof types[number]; inwardIssue: string; outwardIssue: string }>()
  const issueLinks = (issueId: string) => [...links].filter(([, link]) => [link.inwardIssue, link.outwardIssue].includes(issueId)).map(([id, link]) => {
    const inward = issueId === link.outwardIssue
    const target = issues.get(inward ? link.inwardIssue : link.outwardIssue)!
    const indexed = search.indexed.get(target.id) ?? target.fields
    return { id, type: link.type, [inward ? 'inwardIssue' : 'outwardIssue']: { id: target.id, key: target.key, fields: { status: indexed.status } } }
  })
  const attachments = new Map<string, unknown>()
  let dropCompletionAfterRead = false
  const history = new Map<string, Array<{ id: string; created: string; author: { accountId: string }; items: unknown[]; historyMetadata?: unknown }>>()
  const appendHistory = (id: string, items: unknown[], accountId = 'fixture-service', historyMetadata?: unknown) => {
    const entries = history.get(id) ?? []
    entries.push({ id: String(entries.length + 1), created: jiraNow(), author: { accountId }, items, historyMetadata })
    history.set(id, entries)
  }
  const assignees = [
    { displayName: 'William Gathright', accountId: 'will-account', active: true },
    { displayName: 'Robyn A', accountId: 'rob-a', active: true },
    { displayName: 'Robyn B', accountId: 'rob-b', active: true },
  ]
  let nextIssue = 60001, nextLink = 8001
  const make = (id: string, key: string, project: string, fields: Record<string, any> = {}): FixtureIssue => ({
    id, key, fields: { summary: 'Fixture', status: { name: 'Backlog' }, updated: '2026-01-01T12:00:00Z',
      issuetype: { id: config.issueTypes.Task } as { id: string; name?: string }, description: null, attachment: [], duedate: null, project: { id: project }, assignee: null,
      ...Object.fromEntries(Object.values(settings.fields).map(field => [field, null])), ...fields },
    properties: Object.create(null) as Record<string, unknown>, comments: [] as any[],
  })
  issues.set('70001', make('70001', 'OTHER-1', '10002'))
  const fetcher: typeof fetch = async (raw, init) => {
    const url = new URL(String(raw))
    if (withNotion && url.origin === 'https://api.notion.com') {
      const base = `/v1/data_sources/${notion.dataSourceId}`
      if (url.pathname === base) return response({ object: 'data_source', properties: notionCard.properties })
      if (url.pathname === `${base}/query`) {
        const filter = JSON.parse(String(init?.body)).filter
        if (search.failScopedNotion && filter?.and?.some((clause: { or?: unknown[] }) => clause.or)) return response({}, 503)
        return response({ has_more: false, results: notionCard.archived ? [] : [notionCard] })
      }
      throw new Error(`Unexpected Notion fixture request: ${url.pathname}`)
    }
    expect(url.origin).toBe('https://api.atlassian.com')
    const headers = new Headers(init?.headers)
    expect(headers.get('authorization')).toBe(`Bearer ${config.token}`)
    const english = headers.get('accept-language') === 'en' && headers.get('x-force-accept-language') === 'true'
    const statusName = (name: string) => english ? name : localizedStatuses.get(name) ?? name
    const path = url.pathname.replace(`/ex/jira/${cloudId}/rest/api/3/`, '')
    const method = init?.method ?? 'GET'
    const body = init?.body && !(init.body instanceof FormData) ? JSON.parse(String(init.body)) : undefined
    requests.push({ method, path, fields: url.searchParams.get('fields') })
    if (method === 'GET' && search.deniedRead === path) return response({}, search.deniedReadStatus)
    if (controls.beforeWrite === `${method} ${path}`) {
      controls.beforeWrite = ''
      throw new Error('Process stopped before Jira received the write')
    }
    if (path === 'serverInfo') {
      if (controls.loseBaselineTime) throw new Error('Dropped server time response')
      return response({ serverTime: jiraNow() })
    }
    if (path === 'myself') return response({ accountId: 'fixture-service' })
    if (path === 'mypermissions') {
      expect(url.searchParams.get('projectId')).toBe(projectId)
      const requested = url.searchParams.get('permissions')!.split(',')
      expect(requested).toEqual(requested.length === 1 ? ['BROWSE_PROJECTS'] : permissionKeys)
      return response({ permissions: Object.fromEntries(requested.map(key => [key, { havePermission: key !== access.missing }])) })
    }
    if (path === 'user/assignable/search') {
      if (search.directoryUnavailable) return response({}, 503)
      const name = url.searchParams.get('query')!.toLowerCase()
      if (url.searchParams.has('issueId')) expect(issues.has(url.searchParams.get('issueId')!)).toBe(true)
      else expect(url.searchParams.get('project')).toBe(projectId)
      return response(assignees.filter(user => user.displayName.toLowerCase().includes(name)))
    }
    if (path === 'expression/evaluate' && method === 'POST') {
      const issue = [...issues.values()].find(candidate => candidate.key === body.context.issue.key)
      if (!issue || search.deniedRead === `issue/${issue.id}`) return response({}, 404)
      const change = history.get(issue.id)?.slice().reverse().find(entry => entry.items.some(item => {
        const field = item as { fieldId?: string; field?: string }
        return (field.fieldId ?? field.field) === 'status'
      }))
      return response({ value: { id: Number(issue.id), key: issue.key, status: statusName(issue.fields.status.name), doneEpisode: change?.id ?? null } })
    }
    if (path === 'search/jql') {
      const offset = Number(body.nextPageToken ?? 0), end = offset + search.pageSize
      if (controls.rejectSearch || offset >= search.failFrom) return response({}, search.failureStatus)
      expect(body.jql).toContain(`project = ${projectId}`)
      const query = /^project = (\d+)(?: AND issuetype IN \(([\d, ]+)\))?(?: AND cf\[(\d+)\] = ("(?:[^"\\]|\\.)*") AND status IN \((.+)\))?(?: AND status = "([^"]+)")? ORDER BY id( DESC)?$/.exec(body.jql)
      const ownerQuery = /^project = (\d+) AND status NOT IN \(Done, Canceled\) AND \(cf\[(\d+)\] IS NOT EMPTY OR status = "Ready for Review"(?: OR \(status = "In Progress" AND assignee = ("(?:[^"\\]|\\.)*")\))?\) ORDER BY id$/.exec(body.jql)
      if (!query && !ownerQuery) return response({}, 400)
      const [, workProject, types, ownerField, owner, statuses, status, descending] = query ?? []
      const project = workProject ?? ownerQuery?.[1]
      const recoveryAssignee = ownerQuery?.[3] ? JSON.parse(ownerQuery[3]) : undefined
      const decisionsField = ownerQuery ? `customfield_${ownerQuery[2]}` : undefined
      const selectedOwner: string | undefined = owner === undefined ? undefined : JSON.parse(owner)
      const selectedStatuses: string[] | undefined = statuses === undefined ? undefined : JSON.parse(`[${statuses}]`)
      const visible = controls.staleSearch ? [] : [...issues.values()].map((issue): FixtureIssue => ({
        ...issue, key: search.indexedKeys.get(issue.id) ?? issue.key, fields: { ...(search.indexed.get(issue.id) ?? issue.fields), ...(body.fields.includes('issuelinks') ? { issuelinks: issueLinks(issue.id) } : {}) },
      })).filter(issue => issue.fields.project.id === project &&
        (!types || types.split(', ').includes(issue.fields.issuetype?.id)) &&
        (!ownerField || issue.fields[`customfield_${ownerField}`]?.value === selectedOwner) &&
        (!selectedStatuses || selectedStatuses.includes(issue.fields.status.name)) &&
        (!status || issue.fields.status.name === status) &&
        (!decisionsField || (!['Done', 'Canceled'].includes(issue.fields.status.name) &&
          (issue.fields[decisionsField] != null && issue.fields[decisionsField] !== '' || issue.fields.status.name === 'Ready for Review' ||
            issue.fields.status.name === 'In Progress' && recoveryAssignee && issue.fields.assignee?.accountId === recoveryAssignee))))
        .sort((a, b) => descending ? Number(b.id) - Number(a.id) : Number(a.id) - Number(b.id))
      return response({ issues: visible.slice(offset, end), isLast: end >= visible.length, ...(end < visible.length ? { nextPageToken: String(end) } : {}) })
    }
    if (path === 'issue' && method === 'POST') {
      if (search.rateLimit === 'creation') return response({}, 429)
      if (body.fields[config.fields.owner] && !['Avery', 'Taylor', 'Clawson', 'Firstmate'].includes(body.fields[config.fields.owner].value)) return new Response(refusal.body, { status: refusal.status })
      const id = String(nextIssue++)
      const issue = make(id, `${projectId === '10639' ? 'TSW' : 'WORK'}-${Number(id) - 60000}`, projectId, body.fields)
      if (controls.wrongCreate) issue.fields.summary = 'Unexpected Jira summary'
      issues.set(id, issue)
      for (const property of body.properties ?? []) issue.properties[property.key] = property.value
      if (controls.loseCreate) { controls.loseCreate = false; throw new Error('Dropped response containing fixture-scoped-service-token') }
      return response({ id, key: issue.key }, 201)
    }
    if (path.startsWith('attachment/content/')) {
      const id = path.split('/')[2]!
      const body = attachments.get(id) as { sections: Array<{ text: string }> }
      if (dropCompletionAfterRead && body.sections.some(section => section.text.startsWith('Tin Star contract complete: '))) {
        dropCompletionAfterRead = false
        for (const issue of issues.values()) issue.fields.attachment = issue.fields.attachment.filter((file: { id: string }) => file.id !== id)
      }
      return response(body)
    }
    if (path === 'issueLinkType') return response({ issueLinkTypes: types })
    if (path === 'issueLink' && method === 'POST') {
      const type = types.find(type => type.id === body.type.id)!
      const endpoint = (issue: { id?: string; key?: string }) => issue.id ?? [...issues.values()].find(candidate => candidate.key === issue.key)?.id
      const inwardIssue = endpoint(body.inwardIssue)
      const outwardIssue = endpoint(body.outwardIssue)
      if (!inwardIssue || !outwardIssue) return response({}, 404)
      links.set(String(nextLink++), { type, inwardIssue, outwardIssue })
      if (controls.loseLink) { controls.loseLink = false; throw new Error('Dropped link response') }
      return response(undefined, 201)
    }
    const linkPath = /^issueLink\/(\d+)$/.exec(path)
    if (linkPath && method === 'DELETE') return links.delete(linkPath[1]!) ? response(undefined, 200) : response({}, 404)
    const match = /^issue\/([^/]+)(?:\/(.*))?$/.exec(path)
    if (!match) throw new Error(`Unexpected fixture request ${method} ${path}`)
    const issue = issues.get(historicalKeys.get(match[1]!) ?? match[1]!) ?? [...issues.values()].find(issue => issue.key === match[1])
    if (!issue) return response({}, 404)
    const part = match[2]
    if (part === 'changelog' && method === 'GET') {
      if (decisionHistory.moveOnForbidden === issue.id) {
        issue.fields.project = { id: '10002' }
        return response({}, 403)
      }
      if (decisionHistory.deleteOnForbidden === issue.id) {
        issues.delete(issue.id)
        return response({}, 403)
      }
      if (decisionHistory.timeoutAfterForbidden === issue.id) {
        pendingScopeTimeout = issue.id
        return response({}, 403)
      }
      if (controls.decisionHistoryUnavailable) return response({}, 503)
      if (controls.decisionHistoryForbidden) return response({}, 403)
      if (controls.slowDecisionHistory === issue.id && init?.signal) {
        const signal = init.signal
        await new Promise<never>((_, reject) => {
          if (signal.aborted) reject(signal.reason)
          else signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
      }
      if (controls.delayedDecisionHistory === 'all' || controls.delayedDecisionHistory === issue.id) {
        await new Promise(resolve => setTimeout(resolve, 650))
        init?.signal?.throwIfAborted()
      }
      const startAt = Number(url.searchParams.get('startAt'))
      const maxResults = Number(url.searchParams.get('maxResults'))
      historyPages.push({ startAt, maxResults })
      const entries = history.get(issue.id) ?? []
      if (controls.moveAfterHistoryHead === issue.id && startAt === 0 && maxResults === 1) {
        issue.fields.project = { id: '10002' }
      }
      const total = startAt === 0 && maxResults === 100 ? decisionHistory.firstPageTotal ?? entries.length : entries.length
      if (decisionHistory.deleteAfterHistory === issue.id) issues.delete(issue.id)
      return response({ startAt, total, values: entries.slice(startAt, startAt + maxResults) })
    }
    if (!part && method === 'GET') {
      if (controls.loseDecisionConfirmation && issue.comments.length) {
        controls.loseDecisionConfirmation = false
        return response({}, 503)
      }
      if (url.searchParams.get('fields') === 'project') {
        if (search.rateLimit === 'start-confirmation-unavailable') return response({}, 503)
        if (search.rateLimit.startsWith('start-project-check-pending:')) {
          const failure = search.rateLimit.split(':')[1]
          search.rateLimit = ''
          if (failure === 'timeout') throw new DOMException('Project check timed out', 'TimeoutError')
          return response({}, Number(failure))
        }
        if (decisionHistory.deleteBeforeHistory === issue.id) {
          issues.delete(issue.id)
          return response({}, 404)
        }
        if (pendingScopeTimeout === issue.id && init?.signal) {
          pendingScopeTimeout = ''
          const signal = init.signal
          signal.throwIfAborted()
          await new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
        }
        return response({ id: issue.id, key: issue.key, fields: { project: issue.fields.project } })
      }
      const issuelinks = issueLinks(issue.id)
      const status = { ...issue.fields.status, name: statusName(issue.fields.status.name) }
      const requestedProperties = url.searchParams.get('properties')
      const properties = Object.fromEntries((requestedProperties?.split(',') ?? [])
        .flatMap(key => Object.hasOwn(issue.properties, key) ? [[key, issue.properties[key]]] : []))
      const result = response({ ...issue, properties, fields: { ...issue.fields, status, issuelinks } })
      return holdIssueRead?.(issue.id, result) ?? result
    }
    if (part === 'attachments' && method === 'POST') {
      expect(headers.get('x-atlassian-token')).toBe('no-check')
      if (controls.attachmentStatus) return response({}, controls.attachmentStatus)
      const file = (init?.body as FormData).get('file') as File
      const id = String(attachments.size + 1)
      const bytes = Buffer.from(await file.arrayBuffer())
      attachments.set(id, file.name.startsWith('tinstar-contract-') ? JSON.parse(bytes.toString('utf8')) : { filename: file.name, bytes, contentType: file.type })
      issue.fields.attachment.push({ id, filename: file.name, size: bytes.byteLength })
      if (controls.loseAttachment) { controls.loseAttachment = false; throw new Error('Dropped attachment upload response') }
      return response([{ id, filename: file.name, size: bytes.byteLength }], 201)
    }
    if (part?.startsWith('properties/')) {
      const key = part.slice('properties/'.length)
      const present = Object.hasOwn(issue.properties, key)
      if (method === 'GET') return present ? response({ key, value: issue.properties[key] }) : response({}, 404)
      if (method === 'PUT') {
        if (propertyWrite.outcome !== 'ignored') issue.properties[key] = body
        if (propertyWrite.outcome === 'lost-response') throw new Error('Dropped issue property response')
        return response(undefined, present ? 200 : 201)
      }
    }
    if (method === 'GET' && (part === 'comment' || part?.startsWith('comment/'))) {
      const commentId = part === 'comment' ? undefined : part.slice('comment/'.length)
      if (controls.moveDuringComments) {
        issue.fields.project = { id: '10002' }
        issue.comments.push({ id: 'foreign', body: 'Destination project comment' })
      }
      if (controls.statusDuringCommentRead && requests.some(request => request.method === 'POST' && request.path === `issue/${issue.id}/comment`)) {
        if (issue.fields.status.name !== controls.statusDuringCommentRead) {
          appendHistory(issue.id, [{ fieldId: 'status', fromString: issue.fields.status.name, toString: controls.statusDuringCommentRead }])
          issue.fields.status = { name: controls.statusDuringCommentRead }
        }
      }
      if (controls.changeDecisionsOnCommentReadback && requests.some(request => request.method === 'POST' && request.path === `issue/${issue.id}/comment`)) {
        issue.fields[config.fields.decisions] = jiraText(controls.changeDecisionsOnCommentReadback)
        controls.changeDecisionsOnCommentReadback = ''
      }
      if (commentId) {
        const comment = issue.comments.find(comment => comment.id === commentId)
        return comment ? response({ ...comment, ...controls.directCommentOverrides }) : response({}, 404)
      }
      if (controls.reassignDuringCommentRead) {
        controls.reassignDuringCommentRead = false
        issue.fields.assignee = { accountId: 'fixture-manual', displayName: 'Fixture Manual Reviewer' }
      }
      const startAt = Number(url.searchParams.get('startAt'))
      return response({ startAt, total: issue.comments.length, comments: issue.comments.slice(startAt, startAt + 50) })
    }
    if (part === 'comment' && method === 'POST') {
      if (controls.commentResponse === 'rejected') return response({}, 403)
      if (controls.commentResponse === 'unavailable') return response({}, 503)
      const created = jiraNow()
      if (!controls.omitComment) {
        issue.comments.push({ id: String(issue.comments.length + 1), body: jiraStoredBody(body.body), created, updated: created, author: { accountId: 'fixture-service' } })
      }
      if (controls.commentResponse === 'lost') throw new Error('Dropped comment write response')
      if (controls.commentResponse === 'unreadable') return new Response('{', { status: 201 })
      const id = String(issue.comments.length + Number(controls.omitComment || controls.commentResponse === 'wrong-id'))
      if (controls.newerCommentsAfterPost) {
        issue.comments.unshift(...Array.from({ length: 50 }, (_, i) => ({ id: `new-${i}`, body: 'Newer comment' })))
      }
      return response({ id, created }, 201)
    }
    if (part === 'transitions' && method === 'GET') {
      if (search.rateLimit === 'start-discovery-status-changed') {
        issue.fields.status = { name: 'Decision' }
        return response({ transitions: [] })
      }
      if (controls.beforeWrite === 'change-handoff-blocker') {
        issue.fields[config.fields.blockerType] = { value: 'Actor' }
        issue.fields[config.fields.blockerTarget] = 'Will'
        issue.fields[config.fields.blockerCondition] = 'Approval needed.'
      }
      if (controls.beforeWrite === 'change-handoff-owner') issue.fields[config.fields.owner] = { value: 'Taylor' }
      if (controls.beforeWrite === 'change-queue-scope') issue.fields.description = jiraText('Scope edited while the Queue plan was being checked.')
      const available = controls.transitionList ?? transitions.filter(transition => jiraTransitions[transition.name][0].some(status => status === issue.fields.status.name))
      const offered = available.map(transition => ({
        ...transition, to: { ...transition.to, name: statusName(transition.to.name) },
      }))
      return response({ transitions: offered })
    }
    if ((!part && method === 'PUT') || (part === 'transitions' && method === 'POST')) {
      if (!part && search.rateLimit === 'start-property-rejected') return new Response(refusal.body, { status: refusal.status })
      if (!part && search.rateLimit === 'start-property-pending') return response({}, 408)
      if (!part && search.rateLimit.startsWith('start-project-check:')) {
        search.rateLimit = search.rateLimit.replace('start-project-check:', 'start-project-check-pending:')
      }
      if (part && search.rateLimit === 'transition') return response({}, 429)
      if (part && search.rateLimit === 'start-status-changed') {
        issue.fields.status = { name: 'Decision' }
        return response({}, 409)
      }
      if (part && search.rateLimit === 'start-unavailable') {
        search.rateLimit = 'start-project-check-pending:503'
        return response({}, 503)
      }
      if (part && (controls.refuseTransition || controls.refuseTransitionFor === issue.id)) return response({}, 409)
      if (!part && body.fields[config.fields.owner] && !['Avery', 'Taylor', 'Clawson', 'Firstmate', 'Firstmate fleet'].includes(body.fields[config.fields.owner].value)) return response({}, 400)
      if (part) {
        controls.lastTransitionId = body.transition.id
        const to = (controls.transitionList ?? transitions).find(transition => transition.id === body.transition.id)!.to
        appendHistory(issue.id, [{ fieldId: 'status', fromString: issue.fields.status.name, toString: to.name }],
          controls.manualDecisionExit ? 'fixture-owner' : undefined, body.historyMetadata)
        issue.fields.status = to
        if (search.rateLimit === 'start-lost-response') {
          search.rateLimit = 'start-project-check-pending:503'
          throw new Error('Dropped response after transition')
        }
        if (controls.manualDecisionExit) throw new Error('Jira did not receive the transition; owner moved the card')
      }
      if (body.fields && Object.hasOwn(body.fields, 'assignee')) {
        const accountId = body.fields.assignee?.accountId ?? null
        const from = issue.fields.assignee?.accountId ?? null
        if (accountId !== from) appendHistory(issue.id, [{ fieldId: 'assignee', from, to: accountId }])
        body.fields.assignee = assignees.find(user => user.accountId === accountId) ?? null
      }
      if (controls.trackDecisionChanges && body.fields && Object.hasOwn(body.fields, config.fields.decisions)) {
        const plain = (document: unknown) => typeof document === 'string' ? document : adfText(document, false, false, true)
        appendHistory(issue.id, [{ fieldId: config.fields.decisions,
          fromString: plain(issue.fields[config.fields.decisions]), toString: plain(body.fields[config.fields.decisions]) }])
      }
      Object.assign(issue.fields, body.fields)
      // Jira applies properties on issue edits and ignores them on transitions.
      if (!part && search.rateLimit !== 'start-property-ignored') {
        for (const property of body.properties ?? []) issue.properties[property.key] = property.value
        if (search.rateLimit === 'start-property-subset') delete issue.properties[jiraPropertyKey('Last touched by')]
      }
      if (!part && search.rateLimit === 'start-property-408') {
        search.rateLimit = 'start-project-check-pending:503'
        return response({}, 408)
      }
      if (!part && search.rateLimit === 'start-property-response-lost') {
        throw new DOMException('Property write response timed out', 'TimeoutError')
      }
      if (!part && search.rateLimit === 'start-property-unconfirmed') {
        search.rateLimit = 'start-confirmation-unavailable'
        return response({}, 503)
      }
      const created = jiraNow()
      for (const comment of body.update?.comment ?? []) {
        if (!controls.omitComment) {
          issue.comments.push({ id: String(issue.comments.length + 1), body: jiraStoredBody(comment.add.body), created, updated: created, author: { accountId: 'fixture-service' } })
        }
      }
      if (controls.delayedComment) {
        issue.comments.push({ id: 'delayed', body: controls.delayedComment, created: controls.delayedCommentTime || created, updated: controls.delayedCommentTime || created, author: { accountId: controls.delayedCommentAuthor } })
      }
      if (controls.loseStagingRead && !part && body.fields.duedate) {
        controls.loseStagingRead = false
        controls.beforeWrite = `GET issue/${issue.id}`
      }
      if (controls.supersedeOwnerEdit && Object.hasOwn(body.fields ?? {}, config.fields.owner)) {
        controls.supersedeOwnerEdit = false
        issue.fields[config.fields.owner] = { value: 'Fixture Manual Owner' }
        issue.fields[config.fields.blockerType] = { value: typedWait.blocker.type }
        issue.fields[config.fields.blockerTarget] = typedWait.blocker.target
        issue.fields[config.fields.blockerCondition] = typedWait.blocker.unblocks_when
      }
      if (controls.loseEdit) { controls.loseEdit = false; throw new Error('Dropped issue write response') }
      return response(undefined, 204)
    }
    throw new Error(`Unexpected fixture request ${method} ${path}`)
  }
  async function connect(actor = 'Fixture agent', fleet = parsed.fleet, notionIntervalMs?: number, disableJira = false) {
    const sources = new ReconciliationSources({ ...parsed, fleet, jiraWork: disableJira ? undefined : parsed.jiraWork }, fetcher, new NotionApi(fetcher, notionIntervalMs), root)
    const mcp = new ReconciliationMcp(sources, root)
    const [remote, local] = InMemoryTransport.createLinkedPair()
    const server = mcp.createServer(actor)
    await server.connect(local)
    const client = new Client({ name: 'jira-work-test', version: '1' })
    clients.push(client)
    await client.connect(remote)
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args })
      expect(result.isError ?? false, JSON.stringify(result)).toBe(false)
      const content = result.content as Array<{ type: string; text: string }>
      return JSON.parse(content[0]!.text)
    }
    return { client, call, sources }
  }
  const jira = () => new JiraWork(parsed.jiraWork!, root, fetcher)
  const mutations = () => requests.filter(request => request.method !== 'GET' && request.path !== 'search/jql')
  return { root, refusal, connect, make, requests, mutations, historyPages, controls, issues, links, attachments, historicalKeys, search, notionCard, history, appendHistory, assignees, jira, access, decisionHistory, propertyWrite,
    holdIssueRead: (hold: typeof holdIssueRead) => { holdIssueRead = hold },
    dropCompletionOnRead: () => { dropCompletionAfterRead = true } }
}

it('keeps native Start off the browser workflow even when the Jira ID matches the pilot schema', async () => {
  const [, site, project] = jiraCardPrefix.split(':') as [string, string, string, string]
  const f = await fixture(project, false, `https://${site}`)
  const { call, sources } = await f.connect()
  const { card } = await call('create_work', { operation_id: 'create-overlapping-card', name: 'Fixture work', owner: 'Avery', description: 'Run the fixture and verify its output.' })
  expect(await call('transition_work', { card_id: card.id, operation_id: 'queue-overlapping-card', verb: 'Fast-track' }))
    .toMatchObject({ outcome: 'saved', card: { status: 'Queued' } })
  const input = { card_id: card.id, operation_id: 'start-overlapping-card',
    worker: { kind: 'external', system: 'ci', run_id: 'fixture-run', reference: 'https://example.test/run',
      card_id: card.id, state: 'running', observed_at: new Date().toISOString(), evidence: 'Fixture run is active' } }
  const mcp = new ReconciliationMcp(sources, f.root)
  const http = createServer((req, res) => { void mcp.handle(req, res) })
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve))
  try {
    const address = http.address()
    if (!address || typeof address === 'string') throw new Error('Expected fixture port')
    const before = f.requests.length
    const result = await fetch(`http://127.0.0.1:${address.port}/api/reconciliation/workflow`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Tinstar-UI': '1' },
      body: JSON.stringify({ operation: 'start', input }),
    })
    expect(await result.json()).toMatchObject({ data: { outcome: 'not-saved', code: 'source-unavailable' } })
    expect(f.requests).toHaveLength(before)
    expect(await call('start_work', input)).toMatchObject({ outcome: 'saved' })
    const moves = f.history.get(card.id.split(':').at(-1))!.filter(row => row.items.some((item: any) => item.fieldId === 'status'))
    expect(moves.slice(-2).map(row => row.historyMetadata)).toEqual([
      { type: 'tinstar.caller', extraData: { caller: 'Fixture agent' } },
      { type: 'tinstar.caller', extraData: { caller: 'Fixture agent' } },
    ])
  } finally {
    await new Promise<void>((resolve, reject) => http.close(error => error ? reject(error) : resolve()))
  }
})

it('keeps the fresh Notion census revision when a scoped refresh retains an older card', async () => {
  const f = await fixture(config.projectId, true)
  const relation = { type: 'relation', relation: [{ id: 'c'.repeat(32) }], has_more: true }
  Object.assign(f.notionCard.properties, { Initiative: relation, Epic: relation })
  const home = '/fixture/work-crew'
  const snapshotFile = join(f.root, 'scope-snapshot.json')
  await writeFile(snapshotFile, JSON.stringify({ schema: 'fm-fleet-snapshot.v1', fm_home: home, generated: new Date().toISOString(),
    main_inventory: { valid: true }, tasks: [], backlog: { present: true, records: [] } }))
  const { sources, call } = await f.connect('Fixture agent', [{ home, label: 'crew', snapshotFile }], 0)
  const scope = { owner: f.notionCard.properties.Owner.select.name, statuses: ['Done', 'In Progress'] }
  f.notionCard.properties.Status.status.name = 'Done'
  await sources.workerLinkSnapshot(true, scope, true, true)
  f.notionCard.properties.Status.status.name = 'In Progress'
  f.notionCard.properties.Owner.select.name = 'Taylor'
  f.notionCard.last_edited_time = '2026-01-02T12:00:00Z'
  f.search.failScopedNotion = true
  const snapshot = await sources.workerLinkSnapshot(true, scope, true, true)
  const notionRow = (read: typeof snapshot.intentions | undefined) => read?.data?.cards.find(card => card.id === f.notionCard.id)
  expect(notionRow(snapshot.intentions)?.properties.Status?.value).toBe('Done')
  expect(notionRow(snapshot.declarationIntentions)?.properties.Status?.value).toBe('In Progress')
  expect((await call('search_work', { ...scope, refresh: true })).records).not.toContainEqual(
    expect.objectContaining({ card: expect.objectContaining({ id: f.notionCard.id }) }))
  f.notionCard.archived = true
  const archived = await sources.workerLinkSnapshot(true, scope, true, true)
  expect(notionRow(archived.intentions)).toBeDefined()
  expect(notionRow(archived.declarationIntentions)).toBeUndefined()
  expect((await call('search_work', { ...scope, refresh: true })).records).toContainEqual(
    expect.objectContaining({ card: expect.objectContaining({ id: f.notionCard.id }) }))
  f.search.failScopedNotion = false
  expect((await call('search_work', { ...scope, refresh: true })).records).not.toContainEqual(
    expect.objectContaining({ card: expect.objectContaining({ id: f.notionCard.id }) }))
  f.notionCard.archived = false
  const requested = 'dddddddd-dddd-dddd-dddd-dddddddddddd'
  expect((await call('search_work', { initiative: requested, epic: requested, refresh: true })).records).toContainEqual(
    expect.objectContaining({ card: expect.objectContaining({ id: f.notionCard.id }) }))
})

it('carries owner reservations into local and copied plans without replacing other checks', async () => {
  const f = await fixture()
  const issue = f.make('60101', 'WORK-101', config.projectId, {
    status: { name: 'Ready for Review' }, [config.fields.owner]: { value: 'Mate A' },
    description: jiraText('Acceptance criteria\n- AC-01: Show the badge\n- AC-02: Identify who enabled it'),
  })
  f.issues.set(issue.id, issue)
  const card_id = `jira:sample.atlassian.net:${config.projectId}:${issue.id}`
  const jira = f.jira()
  const reader = new InspectorReader(jira)
  const original = await reader.readCard(card_id)
  const question = 'Did you enable the badge?'
  const reserve = (operation_id: string, criterion_id: string, text = question) =>
    jira.editAsMate({ kind: 'jira_edit', card_id, operation_id, reserve_for_owner: { criterion_id, question: text } }, 'Mate A')
  expect(await reserve('unknown', 'AC-03')).toMatchObject({ outcome: 'not-saved', message: expect.stringContaining('review plan') })
  for (const [index, request] of ['Please attach the missing screenshot?', 'Where is the test evidence?',
    'Where are the files?', 'Please send logs?', 'Where are the test results?', 'Where is the proof?'].entries()) {
    expect(await reserve(`proof-${index}`, 'AC-02', request)).toMatchObject({ outcome: 'not-saved', message: expect.stringContaining('missing proof') })
  }
  expect(await reserve('reserve-point', 'AC-02')).toMatchObject({ outcome: 'saved' })
  const beforeRepeat = f.requests.length
  expect(await reserve('repeat-point', 'AC-02')).toMatchObject({ outcome: 'saved' })
  expect(await reserve('other-point', 'AC-01')).toMatchObject({ outcome: 'not-saved', message: expect.stringContaining('already') })
  expect(await reserve('other-question', 'AC-02', 'Do you approve the badge color?')).toMatchObject({ outcome: 'not-saved' })
  expect(f.requests.slice(beforeRepeat).every(({ method }) => method === 'GET')).toBe(true)
  const packet = await reader.readCard(card_id)
  expect(packet.packet_version).not.toBe(original.packet_version)
  expect(packet.plan).toMatchObject([
    { criterion_id: 'AC-01', owner_reserved: null },
    { criterion_id: 'AC-02', owner_reserved: question, outcome: { expect: 'Identify who enabled it' } },
  ])
  const copy = packetFromCopy({ ...await jira.get(card_id, true), attachments: [], changelog: [],
    implementation_contract: { outcome: 'unavailable', reason: 'No completed contract with that version', versions: [] } })
  expect(copy.plan).toEqual(packet.plan)

  issue.fields.description = jiraText('Show the badge.')
  const unlisted = await reader.readCard(card_id)
  expect(unlisted.plan).toMatchObject([{ criterion_id: 'no-criteria', source_kind: 'placeholder', owner_reserved: null }])
  expect(await reserve('unlisted', 'AC-01')).toMatchObject({ outcome: 'not-saved' })
})

it('never transfers or revives an owner reservation when listed criteria shift', async () => {
  const f = await fixture()
  const original = 'Acceptance criteria\n- Show the badge\n- Identify who enabled it'
  const shifted = 'Acceptance criteria\n- Check the color\n- Show the badge\n- Identify who enabled it'
  const issue = f.make('60101', 'WORK-101', config.projectId, {
    status: { name: 'Ready for Review' }, [config.fields.owner]: { value: 'Mate A' }, description: jiraText(original),
  })
  f.issues.set(issue.id, issue)
  const card_id = `jira:sample.atlassian.net:${config.projectId}:${issue.id}`
  const jira = f.jira()
  const reader = new InspectorReader(jira)
  const reserve = (criterion_id: string, question: string) => jira.editAsMate({
    kind: 'jira_edit', operation_id: `mark-${criterion_id}`, card_id, reserve_for_owner: { criterion_id, question },
  }, 'Mate A')
  const question = 'Did you enable the badge?'
  expect(await reserve('AC-02', question)).toMatchObject({ outcome: 'saved', card: {
    owner_reservations: [{ criterion_id: 'AC-02', criterion_text: 'Identify who enabled it', question }],
  } })
  const changelog: { field: string; from: string; to: string; created_at: string }[] = []
  const readPlan = async () => {
    const live = await reader.readCard(card_id)
    const copy = packetFromCopy({ ...await jira.get(card_id, true), attachments: [], changelog,
      implementation_contract: { outcome: 'unavailable', reason: 'No completed contract with that version', versions: [] } })
    expect(copy.plan).toEqual(live.plan)
    return live.plan.map(item => item.owner_reserved)
  }
  expect(await readPlan()).toEqual([null, question])
  issue.fields.description = jiraText(shifted)
  expect(await readPlan()).toEqual([null, null, null])
  for (const [from, to] of [[original, shifted], [shifted, original]] as const) {
    const created_at = new Date(Date.now() + 1000 + changelog.length).toISOString()
    changelog.push({ field: 'description', from, to, created_at })
    f.appendHistory(issue.id, [{ fieldId: 'description', fromString: from, toString: to }])
    f.history.get(issue.id)!.at(-1)!.created = created_at
  }
  issue.fields.description = jiraText(original)
  expect(await readPlan()).toEqual([null, null])

  changelog.length = 0
  f.history.delete(issue.id)
  issue.fields.description = jiraText('Acceptance criteria\n- Show the badge')
  const replacement = 'Did you choose the badge?'
  expect(await reserve('AC-01', replacement)).toMatchObject({ outcome: 'saved' })
  issue.fields.description = jiraText(original)
  expect(await readPlan()).toEqual([replacement, null])
})

it('limits configured mate labels to attributed work edits and reports loss of access without writing', async () => {
  const f = await fixture()
  const issue = f.make('60101', 'WORK-101', config.projectId, { [config.fields.owner]: { value: 'Mate A' } })
  f.issues.set(issue.id, issue)
  const card_id = `jira:sample.atlassian.net:${config.projectId}:${issue.id}`
  const card = { card_id }
  const token = installToken(f.root)
  const settings = JSON.parse(await readFile(join(f.root, 'config.json'), 'utf8'))
  settings.mcp = { mateLabels: ['Mate A', 'Mate B'] }
  await writeFile(join(f.root, 'config.json'), JSON.stringify(settings))
  const { sources } = await f.connect()
  const mcp = new ReconciliationMcp(sources, f.root)
  const http = createServer((req, res) => { void mcp.handle(req, res) })
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve))
  const address = http.address()
  if (!address || typeof address === 'string') throw new Error('Expected fixture port')
  const base = `http://127.0.0.1:${address.port}/api/reconciliation`
  const request = (label: string | null, message: object, credential = token) => fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${credential}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
      ...(label === null ? {} : { 'X-Tinstar-Caller': label }) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, ...message }),
  })
  const message = (name: string, args: object = {}) => ({ method: 'tools/call', params: { name, arguments: args } })
  const call = async (name: string, args?: object, label: string | null = 'Mate A') => (await (await request(label, message(name, args))).json()).result
  const data = async (...args: Parameters<typeof call>) => JSON.parse((await call(...args)).content[0].text)
  try {
    const toolNames = async (label: string | null) => {
      const listed = await (await request(label, { method: 'tools/list' })).json()
      return listed.result.tools.map((tool: { name: string }) => tool.name)
    }
    const listedDefault = await (await request(null, { method: 'tools/list' })).json()
    const defaultTools = listedDefault.result.tools.map((tool: { name: string }) => tool.name)
    expect(defaultTools).toContain('transition_work')
    expect(defaultTools).toContain('check_write_access')
    expect(listedDefault.result.tools.find((tool: { name: string }) => tool.name === 'check_write_access')?.annotations?.readOnlyHint).toBe(true)
    expect(await toolNames('Unlisted Caller')).toEqual(defaultTools)
    expect(await toolNames('Mate A')).toEqual(['get_work', 'check_write_access', 'update_work', 'attach_work'])
    expect(await data('check_write_access')).toEqual({ outcome: 'available', caller: 'Mate A' })
    expect(await data('check_write_access', {}, null)).toEqual({ outcome: 'available', caller: 'Tin Star MCP' })
    expect(await data('check_write_access', {}, 'Unlisted Caller')).toEqual({ outcome: 'available', caller: 'Unlisted Caller' })
    const update = { ...card, kind: 'jira_edit', operation_id: 'fixture-mate-edit',
      note: 'Synthetic findings.\nWill: merge https://github.com/example/repo/pull/1', blocker: typedWait.blocker,
      add_questions: [{ id: 'D1', question: 'Which test option should we use?' }],
    }
    const before = f.requests.length
    for (const forbidden of [{ owner: 'Mate B' }, { assignee: 'Reviewer' }, { status: 'Done' }, { kind: 'complete' }]) {
      expect((await call('update_work', { ...update, ...forbidden })).isError).toBe(true)
    }
    expect((await call('transition_work', { ...card, verb: 'Cancel' })).isError).toBe(true)
    expect(f.requests).toHaveLength(before)
    const { blocker } = update
    expect(await data('update_work', update)).toMatchObject({ outcome: 'saved', card: { status: 'Decision', blocker,
      decision_questions: update.add_questions } })
    expect(await data('update_work', update)).toMatchObject({ outcome: 'saved', code: 'already-saved', card: { blocker } })
    expect(f.history.get(issue.id)?.flatMap(entry => entry.items)).toEqual([
      expect.objectContaining({ fieldId: 'status', fromString: 'Backlog', toString: 'To Do' }),
      expect.objectContaining({ fieldId: 'status', fromString: 'To Do', toString: 'Decision' }),
    ])
    const expected = '> Synthetic findings.\n> Will: merge https://github.com/example/repo/pull/1\n\nRecorded via Tin Star (Mate A)'
    expect(await data('get_work', { ...card, details: true })).toMatchObject({ outcome: 'available', card: { id: card_id, status: 'Decision',
      decision_questions: [{ id: 'D1', question: 'Which test option should we use?' }] },
      comments: expect.arrayContaining([expect.objectContaining({ body: expected }),
        expect.objectContaining({ body: expect.stringContaining('Request Decision') })]) })

    const writes = () => f.requests.filter(({ method }) => method === 'PUT').length
    expect(writes()).toBe(1)
    const blockerEdit = (operation_id: string, blocker: typeof update.blocker | null) =>
      ({ ...card, kind: 'jira_edit', operation_id, blocker })
    expect(await data('update_work', blockerEdit('replace', { ...update.blocker, target: 'team:other' })))
      .toMatchObject({ outcome: 'not-saved', message: expect.stringContaining('already has a blocker') })
    expect((await call('update_work', blockerEdit('clear', null))).isError).toBe(true)
    expect(await data('update_work', blockerEdit('set-unowned', update.blocker), 'Mate B'))
      .toMatchObject({ outcome: 'not-saved', message: expect.stringContaining('card you own') })
    expect(await data('update_work', blockerEdit('set-will', { ...update.blocker, target: 'wIlL' })))
      .toMatchObject({ outcome: 'not-saved', message: expect.stringContaining('Decision Questions') })
    expect(await data('get_work', card)).toMatchObject({ card: { status: 'Decision', blocker } })
    expect(writes()).toBe(1)

    const { note: _note, blocker: _blocker, ...questionEdit } = update
    const otherQuestions = { ...questionEdit, operation_id: 'other-questions', add_questions: [{ id: 'D2', question: 'Approve this?' }] }
    expect(await data('update_work', otherQuestions, 'Mate B'))
      .toMatchObject({ outcome: 'not-saved', message: expect.stringContaining('card you own') })
    expect(await data('update_work', { ...otherQuestions, operation_id: 'mixed-other-questions', note: 'Bundled note' }, 'Mate B'))
      .toMatchObject({ outcome: 'not-saved', message: expect.stringContaining('card you own') })
    const { add_questions: _questions, ...noteEdit } = otherQuestions
    expect(await data('update_work', { ...noteEdit, operation_id: 'empty-note' }, 'Mate B')).toMatchObject({ outcome: 'not-saved' })
    expect(writes()).toBe(1)
    expect(await data('update_work', { ...noteEdit, operation_id: 'mate-b-note', note: 'Second mate observation' }, 'Mate B'))
      .toMatchObject({ outcome: 'saved' })
    expect(await data('get_work', { ...card, details: true }, 'Mate B')).toMatchObject({
      card: { status: 'Decision', decision_questions: update.add_questions },
      comments: expect.arrayContaining([expect.objectContaining({ body: '> Second mate observation\n\nRecorded via Tin Star (Mate B)' })]),
    })

    for (const [id, status, verb] of [['60102', 'Backlog', 'Prioritize'], ['60103', 'To Do', 'Request Decision']] as const) {
      const refusedIssue = f.make(id, `WORK-${id}`, config.projectId, { status: { name: status } })
      f.issues.set(refusedIssue.id, refusedIssue)
      const card_id = `jira:sample.atlassian.net:${config.projectId}:${refusedIssue.id}`
      const refused = { ...questionEdit, card_id, operation_id: `refused-${id}` }
      const before = writes()
      expect(await data('update_work', refused)).toMatchObject({ outcome: 'not-saved', message: expect.stringContaining('Set Owner first') })
      expect(writes()).toBe(before)
      const refusedFields: Record<string, unknown> = refusedIssue.fields
      refusedFields[config.fields.owner] = { value: 'Mate A' }
      f.controls.refuseTransition = true
      expect(await data('update_work', refused)).toMatchObject({ outcome: 'partially-saved', code: 'decision-unconfirmed',
        status, message: expect.stringContaining(verb) })
      expect(await data('get_work', { card_id })).toMatchObject({ card: { status, decision_questions: update.add_questions } })
      f.controls.refuseTransition = false
      const beforeReplay = f.requests.filter(({ method }) => method === 'POST').length
      expect(await data('update_work', refused)).toMatchObject({ outcome: 'partially-saved', status })
      refusedIssue.fields.status = { name: 'Ready for Review' }
      expect(await data('update_work', refused)).toMatchObject({ outcome: 'partially-saved', status: 'Ready for Review' })
      expect(await data('get_work', { card_id })).toMatchObject({ card: { status: 'Ready for Review', decision_questions: update.add_questions } })
      expect(f.requests.filter(({ method }) => method === 'POST')).toHaveLength(beforeReplay)
      expect(writes()).toBe(before + 1)
    }
    for (const [id, status] of [['60104', 'Done'], ['60105', 'Canceled']] as const) {
      const terminal = f.make(id, `WORK-${id}`, config.projectId,
        { status: { name: status }, [config.fields.owner]: { value: 'Mate A' } })
      f.issues.set(id, terminal)
      const card_id = `jira:sample.atlassian.net:${config.projectId}:${id}`
      const before = writes()
      expect(await data('update_work', { ...update, card_id, operation_id: `terminal-${id}` }))
        .toMatchObject({ outcome: 'not-saved', message: expect.stringContaining(status) })
      expect(await data('get_work', { card_id })).toMatchObject({ card: { status, blocker: null, decision_questions: [] } })
      expect(writes()).toBe(before)
    }
    const review = f.make('60106', 'WORK-106', config.projectId,
      { status: { name: 'Ready for Review' }, [config.fields.owner]: { value: 'Mate A' },
        description: jiraText('Acceptance criteria\n- AC-02: Identify who enabled the badge') })
    f.issues.set(review.id, review)
    const reviewCard = { card_id: `jira:sample.atlassian.net:${config.projectId}:${review.id}` }
    const beforeReview = f.requests.length
    expect(await data('update_work', { ...update, ...reviewCard, operation_id: 'decision-on-review',
      add_questions: [{ id: 'D1', question: 'Approve this release?' }] }))
      .toMatchObject({ outcome: 'not-saved',
        message: 'Acceptance reviews stay in Ready for Review. Put a separate blocking decision on its own card.' })
    expect(await data('get_work', reviewCard)).toMatchObject({
      card: { status: 'Ready for Review', blocker: null, decision_questions: [] }, comments: [],
    })
    expect(f.requests.slice(beforeReview).every(({ method }) => method === 'GET')).toBe(true)
    const reserve = { kind: 'jira_edit', ...reviewCard, operation_id: 'reserve-switch',
      reserve_for_owner: { criterion_id: 'AC-02', question: 'Did you switch on the badge?' } }
    expect(await data('update_work', reserve, 'Mate B')).toMatchObject({ outcome: 'not-saved' })
    expect((await call('update_work', { ...reserve, reserve_for_owner: { criterion_id: 'AC-02', question: '  ' } })).isError).toBe(true)
    expect(await data('update_work', { ...reserve, ...card, operation_id: 'reserve-outside-review' })).toMatchObject({ outcome: 'not-saved' })
    expect(await data('update_work', { ...reserve, operation_id: 'reserve-proof',
      reserve_for_owner: { criterion_id: 'AC-02', question: 'Could you supply the missing screenshot?' } }))
      .toMatchObject({ outcome: 'not-saved' })
    expect(f.requests.slice(beforeReview).every(({ method }) => method === 'GET')).toBe(true)
    const saved = await data('update_work', reserve)
    expect(saved).toMatchObject({ outcome: 'saved', card: { status: 'Ready for Review',
      owner_reservations: [{ ...reserve.reserve_for_owner, set_by: 'Mate A', set_at: expect.any(String) }] } })
    expect(Date.parse(saved.card.owner_reservations[0].set_at)).toBeGreaterThan(0)
    expect(await data('update_work', reserve)).toMatchObject({ code: 'already-saved' })
    expect((await data('get_work', reviewCard)).card.owner_reservations).toEqual(saved.card.owner_reservations)

    const writesBeforeAccessChecks = writes()
    f.access.missing = 'EDIT_ISSUES'
    expect(await data('check_write_access')).toEqual({ outcome: 'denied', code: 'jira-project-permissions', missing: ['EDIT_ISSUES'], caller: 'Mate A' })
    expect(await data('check_write_access', {}, 'Unlisted Caller')).toEqual({ outcome: 'denied', code: 'jira-project-permissions', missing: ['EDIT_ISSUES'], caller: 'Unlisted Caller' })
    f.access.missing = 'TRANSITION_ISSUES'
    expect(await data('check_write_access')).toMatchObject({ outcome: 'denied', missing: ['TRANSITION_ISSUES'] })
    f.search.deniedRead = 'mypermissions'
    expect(await data('check_write_access')).toEqual({ outcome: 'denied', code: 'jira-http-auth', caller: 'Mate A' })
    expect(await data('check_write_access', {}, 'Unlisted Caller')).toEqual({ outcome: 'denied', code: 'jira-http-auth', caller: 'Unlisted Caller' })
    expect((await request('Mate A', message('check_write_access'), 'invalid-token')).status).toBe(401)
    expect((await request('Unlisted Caller', message('check_write_access'), 'invalid-token')).status).toBe(401)
    f.search.deniedRead = ''
    f.access.missing = ''
    expect(await data('check_write_access', {}, 'Mate B')).toEqual({ outcome: 'available', caller: 'Mate B' })
    expect(await data('check_write_access', {}, 'Unlisted Caller')).toEqual({ outcome: 'available', caller: 'Unlisted Caller' })
    expect(writes()).toBe(writesBeforeAccessChecks)

    const checkIn = { ...card, kind: 'jira_edit', operation_id: 'set-check-in', next_check_in: '2099-01-04' }
    expect(await data('update_work', checkIn)).toMatchObject({ outcome: 'not-saved', message: expect.stringContaining('Waiting For') })
    issue.fields.status = { name: 'Waiting For' }
    expect(await data('update_work', checkIn, 'Mate B')).toMatchObject({ outcome: 'not-saved', message: expect.stringContaining('card you own') })
    expect(await data('update_work', { ...checkIn, operation_id: 'past-check-in', next_check_in: '2000-01-04' }))
      .toMatchObject({ outcome: 'not-saved', message: expect.stringContaining('today or a later date') })
    expect(writes()).toBe(writesBeforeAccessChecks)
    expect(await data('update_work', checkIn)).toMatchObject({ outcome: 'saved', card: { status: 'Waiting For', blocker, due_date: '2099-01-04' } })
    const moved = { ...checkIn, operation_id: 'move-check-in', next_check_in: '2099-01-05' }
    expect(await data('update_work', moved)).toMatchObject({ outcome: 'saved', card: { status: 'Waiting For', blocker, due_date: '2099-01-05' } })
    expect(await data('get_work', card)).toMatchObject({ outcome: 'available', card: { status: 'Waiting For', blocker, due_date: '2099-01-05' } })
    expect(writes()).toBe(writesBeforeAccessChecks + 2)
  } finally {
    await new Promise<void>((resolve, reject) => http.close(error => error ? reject(error) : resolve()))
  }
}, 20_000)

it('includes matching Jira and legacy Notion cards with independent search coverage', async () => {
  const f = await fixture(config.projectId, true)
  const { call } = await f.connect('Clawson')
  const active = f.make('60101', 'WORK-101', config.projectId, { summary: 'Native pickup fixture', status: { name: 'In Progress' }, duedate: '2026-01-04', [config.fields.owner]: { value: 'Clawson' } })
  const other = f.make('60102', 'WORK-102', config.projectId, { status: { name: 'Queued' }, [config.fields.owner]: { value: 'Taylor' } })
  const canceled = f.make('60103', 'WORK-103', config.projectId, { status: { name: 'Canceled' }, [config.fields.owner]: { value: 'Clawson' } })
  for (const issue of [active, other, canceled]) f.issues.set(issue.id, issue)
  for (let id = 60104; id < 60124; id++) {
    const nonmatching = id % 2 ? other : canceled
    f.issues.set(String(id), f.make(String(id), `WORK-${id - 60000}`, config.projectId, nonmatching.fields))
  }
  const unsupported = f.make('60125', 'WORK-125', config.projectId, { issuetype: { id: '99999', name: 'Bug' }, status: { name: 'Queued' }, [config.fields.owner]: { value: 'Clawson' } })
  f.issues.set(unsupported.id, unsupported)
  const queued = f.make('60124', 'WORK-124', config.projectId, { status: { name: 'Queued' }, [config.fields.owner]: { value: 'Clawson' } })
  f.issues.set(queued.id, queued)
  f.search.pageSize = 1
  const args = { owner: 'Clawson', statuses: ['Queued', 'In Progress'], limit: 100, refresh: true }
  const work = await call('search_work', args)
  expect(work.total).toBe(3)
  expect(work.coverage.intentions).toMatchObject({ status: 'fresh', coverage: 'complete', sources: [
    { source: 'notion', status: 'fresh', coverage: 'complete' }, { source: 'jira', status: 'fresh', coverage: 'complete' },
  ] })
  expect(work.records.map((record: any) => record.card.source)).toMatchObject([
    { id: f.notionCard.id, url: f.notionCard.url, properties: { Owner: { value: 'Clawson' }, Status: { value: 'Queued' }, 'Last touched by': { value: 'Fixture writer' } } },
    { id: `jira:${new URL(config.url).hostname}:${config.projectId}:${active.id}`, url: `${config.url}/browse/${active.key}`, last_edited_time: active.fields.updated,
      archived: false, in_trash: false, properties: { Owner: { value: 'Clawson' }, Status: { value: 'In Progress' }, Name: { value: active.fields.summary },
        'Next check-in': { value: { start: '2026-01-04', end: null, time_zone: null } }, 'Last touched by': { value: null } } },
    { id: `jira:${new URL(config.url).hostname}:${config.projectId}:${queued.id}`, properties: { Status: { value: 'Queued' } } },
  ])
  expect(f.requests.filter(request => request.path === 'search/jql')).toHaveLength(2)
  f.search.pageSize = 100
  expect(await call('search_work', { owner: 'Clawson', history: true })).toMatchObject({ total: 3 })
  const selected = await call('search_work', { owner: 'Clawson', statuses: ['Canceled'] })
  expect(selected.records.find((record: any) => record.card.source.id === `jira:${new URL(config.url).hostname}:${config.projectId}:${canceled.id}`)?.card.source).toMatchObject({
    archived: true, in_trash: false, properties: { Status: { value: 'Canceled' } },
  })
  f.search.pageSize = 1
  f.search.failFrom = 1
  const partial = await call('search_work', args)
  expect(partial.total).toBe(3)
  expect(partial.coverage.intentions).toMatchObject({ status: 'partial', coverage: 'partial', sources: [
    { source: 'notion', coverage: 'complete' }, { source: 'jira', coverage: 'partial' },
  ] })
  f.search.failFrom = 0
  const { call: callCold } = await f.connect('Clawson')
  const unavailable = await callCold('search_work', args)
  expect(unavailable.total).toBe(1)
  expect(unavailable.coverage.intentions).toMatchObject({ status: 'partial', coverage: 'partial', sources: [
    { source: 'notion', coverage: 'complete' }, { source: 'jira', status: 'unknown', coverage: 'unknown' },
  ] })
})

it('redacts nested Jira URL credentials while preserving safe redirect encoding', () => {
  const inner = 'https://files.example.test/sample file?view=full'
  const signed = encodeURIComponent(`${inner}&X-Amz-Signature=fixture-signature`).replace('%20', '+')
  const safe = 'https%3a%2f%2fexample.test%2fsample+guide'
  const portal = 'https://example.test/portal'
  for (const separator of ['?', '#/download?']) {
    const prefix = portal + separator
    const url = `${prefix}redirect=${signed}&guide=${safe}&view=full`
    expect(adfText({ type: 'inlineCard', attrs: { url } }, false, true))
      .toBe(`${prefix}redirect=${encodeURIComponent('https://files.example.test/sample%20file?view=full')}&guide=${safe}&view=full`)
  }
})

it('redacts complete visible Jira URLs before expanding link destinations', () => {
  const first = 'https://example.test/first'
  const second = 'https://example.test/second'
  const prefix = `${first}?X-Amz-Sig`
  const suffix = 'nature=fixture-signature'
  const mark = { type: 'link', attrs: { href: prefix + suffix } }
  const paragraph = (content: unknown[]) => ({ type: 'paragraph', content })
  expect(adfText(paragraph([
    { type: 'text', text: prefix, marks: [mark] },
    { type: 'text', text: suffix },
    { type: 'text', text: `,${second}` },
  ]), false, true)).toBe(`${first},${second}`)
  expect(adfText(paragraph([
    { type: 'text', text: `${prefix}${suffix},${second}`, marks: [mark] },
  ]), false, true)).toBe(`${first},${second} (${first})`)
  expect(adfText(paragraph([
    { type: 'text', text: `${first}?api_`, marks: [{ type: 'link', attrs: { href: first } }] },
    { type: 'text', text: 'key=fixture-api-value' },
  ]), false, true)).toBe(first)
  expect(adfText({
    type: 'text', text: 'Open the portal', marks: [
      { type: 'link', attrs: { href: `${first}#?access%5Ftoken=fixture-token&view=full` } },
    ],
  }, false, true)).toBe(`Open the portal (${first}#?view=full)`)
  expect(adfText({
    type: 'inlineCard', attrs: { url: `${first}?mode=sample#/portal;mode=sample?api%5Fkey=fixture-key&view=full` },
  }, false, true)).toBe(`${first}?mode=sample#/portal;mode=sample?view=full`)
  expect(adfText({
    type: 'inlineCard', attrs: { url: `${first}#/portal?api%5Fkey=fixture-key` },
  }, false, true)).toBe(`${first}#/portal`)
  const portal = 'https://example.test:8443/portal?view=full#details'
  for (const userinfo of [':fixture-secret', 'fixture-user', 'fixture-user:', 'fixture-user:fixture-secret']) {
    const url = portal.replace('https://', `https://${userinfo}@`)
    expect(adfText({
      type: 'text', text: 'Open the portal', marks: [{ type: 'link', attrs: { href: url } }],
    }, false, true)).toBe(`Open the portal (${portal})`)
    expect(adfText({ type: 'inlineCard', attrs: { url } }, false, true)).toBe(portal)
    expect(adfText({ type: 'text', text: `See ${url}.` }, false, true)).toBe(`See ${portal}.`)
  }
})

it('shows native Jira Decisions and preserves existing Will waits in browser and MCP views', async () => {
  const f = await fixture(config.projectId)
  const { call, client, sources } = await f.connect()
  const owner = new IncomingMessage(new Socket())
  sources.authorizePulls = async request => request === owner
  const token = 'ATATT' + 'a'.repeat(24)
  const upload = 'https://example.test/upload?mode=sample'
  const guide = 'https://example.test/guide?name=sample(1)&view=full'
  const consoleUrl = 'https://example.test/console?policy=readonly'
  const help = 'https://example.test/help'
  const paste = "https://example.test/O'Brien/report?name=sample(1)"
  const markdown = '[guide](https://docs.example.test/guide#upload),[upload](https://files.example.test/report?name=sample(1)&view=full)'
  const signedMarkdown = markdown.replace('&view=full', '&X-Amz-Signature=fixture-markdown-signature&view=full')
  const sampleUrl = 'https://example.test/sample?view=full'
  const signedSamplePrefix = `${sampleUrl}&X-Amz-Sig`
  const signedSampleSuffix = 'nature=fixture-split-signature'
  const sampleLink = { type: 'link', attrs: { href: signedSamplePrefix + signedSampleSuffix } }
  const visibleSampleUrl = sampleUrl.replace('example.test', 'EXAMPLE.test')
  const visibleSamplePrefix = `${visibleSampleUrl}&X-Amz-Sig`
  const sampleDisplay = `${sampleUrl} and ${visibleSampleUrl} (${sampleUrl})`
  const decision = f.make('80101', 'WORK-101', config.projectId, { status: { name: 'Decision' },
    description: jiraText('Upload the sample and verify it.'),
    [config.fields.decisions]: { type: 'doc', version: 1, content: [
      { type: 'paragraph', content: [
        { type: 'text', text: 'D1 [Open]: ' },
        { type: 'status', attrs: { text: 'Sample ready', color: 'neutral' } },
        { type: 'text', text: ' Upload the sample at ' },
        { type: 'inlineCard', attrs: { url: `${upload}&x-amz-security-token=fixture-token&api%5Fkey=fixture-inline-key` } },
        { type: 'text', text: ' using the ' },
        { type: 'text', text: 'sample guide', marks: [{ type: 'link', attrs: { href: 'https://example.test/guide?name=sample(1)&X-Amz-Signature=fixture-signature&Policy=fixture-policy&api%5Fkey=fixture-guide-key&view=full#access%5Ftoken=fixture-fragment' } }] },
        { type: 'text', text: '. Sample: ' },
        { type: 'text', text: signedSamplePrefix, marks: [sampleLink, { type: 'strong' }] },
        { type: 'text', text: signedSampleSuffix, marks: [sampleLink] },
        { type: 'text', text: ' and ' },
        { type: 'text', text: visibleSamplePrefix, marks: [sampleLink, { type: 'strong' }] },
        { type: 'text', text: signedSampleSuffix, marks: [sampleLink] },
        { type: 'text', text: `. Reference: ${token}. See (https://example.test/guide#upload),('${paste}&sig=fixture-signed'). ${signedMarkdown}` },
      ] },
      { type: 'blockCard', attrs: { url: `${consoleUrl}&api+key=fixture-console-key` } },
      { type: 'embedCard', attrs: { url: `${help}#access%5Ftoken=fixture-embed-token&state=sample%20state` } },
      ...jiraText('  Option: Use the sample portal').content,
      { type: 'paragraph', content: [
        { type: 'text', text: 'https://example.test/samples', marks: [
          { type: 'link', attrs: { href: 'https://example.test/samples' } },
        ] },
      ] },
    ] },
  })
  const wait = f.make('80102', 'WORK-102', config.projectId, { status: { name: 'Waiting For' },
    [config.fields.blockerType]: { value: 'Actor' }, [config.fields.blockerTarget]: 'Will',
    [config.fields.blockerCondition]: `Upload the sample at ${upload}&X-Amz-Signature=fixture-wait-signature` })
  for (const issue of [decision, wait]) f.issues.set(issue.id, issue)

  const question = `[Rich content in Jira] Upload the sample at ${upload} using the sample guide (${guide}). Sample: ${sampleDisplay}. Reference: [credential omitted]. See (https://example.test/guide#upload),('${paste}'). ${markdown}\n${consoleUrl}\n${help}#state=sample%20state\nOption: Use the sample portal\nhttps://example.test/samples`
  const cardUrl = `${config.url}/browse/${decision.key}`
  const expected = [
    expect.objectContaining({ kind: 'decision', action: question, evidence: [{ kind: 'card', url: cardUrl }],
      sources: [expect.objectContaining({ generation: '["D1"]' })] }),
    expect.objectContaining({ kind: 'decision', action: `Upload the sample at ${upload}`,
      sources: [expect.objectContaining({ action: `Upload the sample at ${upload}` })],
      evidence: [{ kind: 'card', url: `${config.url}/browse/${wait.key}` }] }),
  ]
  expect((await sources.queue(owner, undefined, false, 'read', 'full')).needsWill).toEqual(expect.arrayContaining(expected))
  expect((await call('get_work_views', {})).needsWill).toEqual(expect.arrayContaining(expected))
  expect(await call('get_work', { card_id: `jira:sample.atlassian.net:${config.projectId}:${decision.id}` }))
    .toMatchObject({ card: { decision_text: expect.stringContaining(`Sample: ${sampleDisplay}. Reference:`),
      decision_questions: [{ id: 'D1', question: expect.stringContaining(`sample guide (${guide}). Sample: ${sampleDisplay}. Reference:`),
        options: ['Use the sample portal\nhttps://example.test/samples'] }] } })
  const search = await call('search_work', { statuses: ['Decision'] })
  expect(search.records).toMatchObject([{ card: { source: { url: cardUrl, properties: {
    'Decision Questions': { value: question },
  } } } }])
  expect(await call('search_work', { statuses: ['Waiting For'] })).toMatchObject({
    records: [{ card: { source: { properties: { 'Next action': { value: `Upload the sample at ${upload}` } } } } }],
  })
  expect(await call('update_work', { card_id: `jira:sample.atlassian.net:${config.projectId}:${decision.id}`,
    operation_id: 'answer-linked-option', kind: 'jira_edit', answers: [{ id: 'D1', answer: 'Use the portal.' }],
  })).toMatchObject({ outcome: 'saved', card: { decision_questions: [
    { id: 'D1', question: expect.stringContaining('[Rich content in Jira] Upload the sample'), answer: 'Use the portal.', options: ['Use the sample portal\nhttps://example.test/samples'] },
  ] } })
  const groupedDecisions = async () => (await sources.queue(owner, undefined, true, 'read', 'full'))
    .ownerReady?.repositories.flatMap(group => group.decisions)
  expect(await groupedDecisions()).toEqual([expect.objectContaining({
    question: `${question}\nAnswer recorded. Awaiting the Jira transition.`,
  })])
  const card_id = `jira:sample.atlassian.net:${config.projectId}:${decision.id}`
  expect(await call('update_work', { card_id, operation_id: 'assign-linked-decision', kind: 'jira_edit', owner: 'Avery' }))
    .toMatchObject({ outcome: 'saved' })
  expect((await client.callTool({
    name: 'transition_work',
    arguments: { card_id, operation_id: 'resolve-linked-decision-todo', verb: 'Answer Decision', to: 'To Do' },
  })).isError).toBe(true)
  expect(await call('transition_work', { card_id, operation_id: 'resolve-linked-decision', verb: 'Answer Decision', to: 'Queued' }))
    .toMatchObject({ outcome: 'saved', card: { status: 'Queued' } })
  expect(await groupedDecisions()).toEqual([])
  expect((await sources.queueDisplay()).needsWill).toEqual([])
})

it('keeps canonical Jira Decisions when links overlap workflow markers', async () => {
  const f = await fixture()
  const { call, sources } = await f.connect()
  const issue = f.make('80101', 'WORK-101', config.projectId, { status: { name: 'Decision' },
    [config.fields.decisions]: { type: 'doc', content: [
      ...jiraText('D1 [Open]: Choose a sample').content,
      { type: 'paragraph', content: [
        { type: 'text', text: '  Opt', marks: [{ type: 'link', attrs: { href: 'https://example.test/sample' } }] },
        { type: 'text', text: 'ion: Use the portal' },
      ] },
    ] },
  })
  f.issues.set(issue.id, issue)
  const card_id = `jira:sample.atlassian.net:${config.projectId}:${issue.id}`
  const question = { id: 'D1', question: 'Choose a sample', options: ['Use the portal'] }
  const prose = 'Choose a sample\nOption: Use the portal'
  expect(await call('get_work', { card_id })).toMatchObject({ outcome: 'available', card: {
    decision_questions: [question], decision_text: 'D1 [Open]: Choose a sample\n  Option: Use the portal',
  } })
  expect(await call('search_work', { statuses: ['Decision'] })).toMatchObject({ records: [{ card: { source: {
    properties: { 'Decision Questions': { value: prose } },
  } } }] })
  expect(await call('get_work_views', {})).toMatchObject({ needsWill: [{ action: prose }] })
  const ownerRead = await sources.jiraWork!.ownerRequests.get(true)
  expect(ownerRead.data).toMatchObject([{ decisions: [{ id: 'D1', question: prose }] }])
  const answer = { kind: 'jira_edit', card_id, operation_id: 'answer-marked-option', answers: [{ id: 'D1', answer: 'Use the portal.' }] }
  for (let attempt = 0; attempt < 2; attempt++) {
    expect(await call('update_work', answer)).toMatchObject({ outcome: 'saved', card: {
      decision_questions: [{ ...question, answer: 'Use the portal.' }],
    } })
  }
})

it.each([
  ['answer', 'In Progress', 'Avery', 'The owner approved the sample.'],
  ['delegate', 'Queued', 'Taylor', 'Taylor is assigned to process the sample.'],
])('records a native Jira Decision %s and advances it exactly once', async (_resolution, to, nextOwner, answer) => {
  const f = await fixture(config.projectId)
  const { call } = await f.connect()
  f.controls.trackDecisionChanges = true
  const { card: { id: cardId } } = await call('create_work', {
    operation_id: 'create-request', name: 'Process a sample', owner: 'Avery', description: 'Process the sample and record the result.',
  })
  const review = f.make('80103', 'WORK-103', config.projectId, { status: { name: 'In Progress' },
    [config.fields.owner]: { value: 'Avery' } })
  f.issues.set(review.id, review)
  const reviewId = `jira:${new URL(config.url).hostname}:${config.projectId}:${review.id}`
  expect(await call('transition_work', { card_id: reviewId, operation_id: 'submit-review', verb: 'Submit for Review',
    evidence: 'The completed work and test results are attached for review.',
  })).toMatchObject({ outcome: 'saved', card: { status: 'Ready for Review' } })
  expect(await call('update_work', { card_id: reviewId, operation_id: 'stage-review-question', kind: 'jira_edit',
    add_questions: [{ id: 'D1', question: 'Approve the alternate sample?' }],
  })).toMatchObject({ outcome: 'saved' })
  expect(await call('transition_work', { card_id: reviewId, operation_id: 'move-review-to-decision', verb: 'Request Decision' }))
    .toMatchObject({ outcome: 'not-saved', message: expect.stringContaining('unavailable from Ready for Review') })
  const question = 'Confirm the sample to unblock processing. The worker will record the result.'
  expect(await call('update_work', { card_id: cardId, operation_id: 'stage-question', kind: 'jira_edit',
    add_questions: [{ id: 'D1', question, options: ['Use the current sample (recommended)', 'Delegate processing'] }],
  })).toMatchObject({ outcome: 'saved' })
  expect(await call('transition_work', { card_id: cardId, operation_id: 'request-decision', verb: 'Request Decision' }))
    .toMatchObject({ outcome: 'saved', card: { status: 'Decision' } })
  const decisionAction = `${question}\nOption: Use the current sample (recommended)\nOption: Delegate processing`
  expect((await call('get_work_views', {})).needsWill).toEqual([
    expect.objectContaining({ kind: 'decision', action: decisionAction, cardIds: [cardId],
      evidence: [{ kind: 'card', url: `${config.url}/browse/WORK-1` }] }),
  ])

  const edit = { card_id: cardId, operation_id: 'record-answer', kind: 'jira_edit', owner: nextOwner, answers: [{ id: 'D1', answer }] }
  const transition = { card_id: cardId, operation_id: 'advance-decision', verb: 'Answer Decision', to, evidence: answer }
  expect(await call('update_work', edit)).toMatchObject({ outcome: 'saved' })
  const pending = [expect.objectContaining({ cardIds: [cardId],
    action: `${decisionAction}\nAnswer recorded. Awaiting the Jira transition.` })]
  expect((await call('get_work_views', {})).needsWill).toEqual(pending)
  const interrupted = await f.connect()
  expect((await interrupted.call('get_work_views', {})).needsWill).toEqual(pending)
  f.controls.refuseTransition = true
  expect(await interrupted.call('transition_work', { ...transition, operation_id: 'rejected-decision' }))
    .toMatchObject({ outcome: 'not-saved' })
  expect((await interrupted.call('get_work_views', {})).needsWill).toEqual(pending)
  f.controls.refuseTransition = false
  expect(await call('transition_work', transition)).toMatchObject({ outcome: 'saved', card: { status: 'Queued', owner: nextOwner } })
  expect((await call('get_work_views', {})).needsWill).toEqual([])
  const resumed = await f.connect()
  const writes = () => f.requests.filter(({ method, path }) => method !== 'GET' && path !== 'search/jql').map(({ method, path }) => [method, path])
  const beforeReplay = writes()
  expect(await resumed.call('update_work', edit)).toMatchObject({ outcome: 'saved', code: 'already-saved' })
  expect(await resumed.call('transition_work', transition)).toMatchObject({ outcome: 'saved', code: 'already-saved' })
  expect(writes()).toEqual(beforeReplay)
  expect((await resumed.call('search_work', { owner: nextOwner, statuses: ['Queued'] })).records)
    .toEqual([expect.objectContaining({ card: expect.objectContaining({ id: cardId }) })])
  const saved = await resumed.call('get_work', { card_id: cardId })
  expect(saved.card).toMatchObject({ status: 'Queued', owner: nextOwner, decision_questions: [{ id: 'D1', answer }] })
  expect((await resumed.call('get_work', { card_id: reviewId })).card.status).toBe('Ready for Review')

  if (to === 'In Progress') {
    expect(await resumed.call('transition_work', { card_id: cardId, operation_id: 'worker-pickup',
      verb: 'Start', evidence: 'The worker picked up the queued sample.' },
    )).toMatchObject({ outcome: 'saved', card: { status: 'In Progress' } })
    const afterPickup = writes()
    expect(await resumed.call('transition_work', transition))
      .toMatchObject({ outcome: 'saved', code: 'already-saved', card: { status: 'In Progress' } })
    expect(writes()).toEqual(afterPickup)
    const second = 'Which report format should be used?'
    expect(await call('update_work', { card_id: cardId, operation_id: 'second-question', kind: 'jira_edit',
      add_questions: [{ id: 'D2', question: second }],
    })).toMatchObject({ outcome: 'saved' })
    expect(await call('transition_work', { card_id: cardId, operation_id: 'second-decision', verb: 'Request Decision' }))
      .toMatchObject({ outcome: 'saved' })
    const reopened = await f.connect()
    expect((await reopened.call('get_work_views', {})).needsWill).toEqual([
      expect.objectContaining({ cardIds: [cardId], action: second }),
    ])
    f.controls.decisionHistoryUnavailable = true
    expect(await call('update_work', { card_id: cardId, operation_id: 'second-answer', kind: 'jira_edit',
      answers: [{ id: 'D2', answer: 'Use the sample format.' }],
    })).toMatchObject({ outcome: 'saved' })
    const verification = 'Verify the recorded answers and continuation in Jira. Decision history could not be confirmed.'
    const pendingVerification = [expect.objectContaining({ action: verification, cardIds: [cardId],
      evidence: [{ kind: 'card', url: `${config.url}/browse/WORK-1` }], readiness: 'needs-readiness-verification' })]
    expect((await call('get_work_views', {})).needsWill).toEqual(pendingVerification)
    const owner = new IncomingMessage(new Socket())
    reopened.sources.authorizePulls = async request => request === owner
    expect(await reopened.sources.queue(owner, undefined, true, 'read', 'full')).toMatchObject({
      needsWill: pendingVerification, coverage: { intentions: { coverage: 'complete', status: 'fresh' } },
    })
    expect(await reopened.call('search_work', { statuses: ['Decision'], refresh: true })).toMatchObject({
      records: [{ card: { source: { properties: { 'Decision Questions': { value: verification } } } } }],
      coverage: { intentions: { coverage: 'complete', status: 'fresh' } },
    })
    f.controls.decisionHistoryUnavailable = false
    const pendingSecond = second + '\nAnswer recorded. Awaiting the Jira transition.'
    expect((await call('get_work_views', {})).needsWill).toEqual([expect.objectContaining({ action: pendingSecond })])
    expect((await reopened.call('search_work', { statuses: ['Decision'], refresh: true })).records)
      .toMatchObject([{ card: { source: { properties: { 'Decision Questions': { value: pendingSecond } } } } }])
    const changes = f.history.get('60001')!.flatMap(entry => entry.items) as Array<{ fieldId: string; fromString: string; toString: string }>
    const secondQuestionEdit = changes.find(change => change.fieldId === config.fields.decisions && change.toString.includes('D2 [Open]'))!
    secondQuestionEdit.fromString += '\nhttps://example.test/previous-answer'
    expect((await reopened.call('search_work', { statuses: ['Decision'], refresh: true })).records)
      .toMatchObject([{ card: { source: { properties: { 'Decision Questions': { value: verification } } } } }])
  }
}, 30_000)

it('does not confirm Answer Decision when an owner moved the card after a lost dispatch', async () => {
  const f = await fixture(config.projectId)
  const { call } = await f.connect()
  const { card: { id: card_id } } = await call('create_work', {
    operation_id: 'create-manual-exit', name: 'Manual exit', owner: 'Avery', description: 'Process the sample.',
  })
  const issue = f.issues.get('60001')!
  issue.fields.status = { name: 'Decision' }
  issue.fields[config.fields.decisions] = jiraText('D1 [Answered]: Use the sample?\n  Answer: Yes.')
  f.controls.manualDecisionExit = true
  const input = { card_id, operation_id: 'ambiguous-answer', verb: 'Answer Decision', to: 'Queued', evidence: 'The sample was approved.' }
  expect(await call('transition_work', input)).toMatchObject({ outcome: 'partially-saved', code: 'unconfirmed' })
  expect(issue.fields.status.name).toBe('Queued')
  expect(issue.comments).toEqual([])
  const beforeReplay = f.requests.length
  expect(await (await f.connect()).call('transition_work', input))
    .toMatchObject({ outcome: 'partially-saved', code: 'unconfirmed' })
  expect(f.requests.slice(beforeReplay).every(({ method }) => method === 'GET')).toBe(true)
})

it.each(['before receipt', 'during audit', 'without audit'])('confirms Answer Decision after pickup %s', async timing => {
  const f = await fixture(config.projectId)
  const { call } = await f.connect()
  const { card: { id: card_id } } = await call('create_work', {
    operation_id: 'create-answer-race', name: 'Answer race', owner: 'Avery', description: 'Process the sample.',
  })
  const issue = f.issues.get('60001')!
  issue.fields.status = { name: 'Decision' }
  issue.fields[config.fields.decisions] = jiraText('D1 [Answered]: Use the sample?\n  Answer: Yes.')
  const input = { card_id, operation_id: 'answer-race', verb: 'Answer Decision', to: 'In Progress', evidence: 'The sample was approved.' }
  if (timing === 'before receipt') {
    f.controls.decisionHistoryUnavailable = true
    const before = f.requests.length
    expect(await call('transition_work', input)).toMatchObject({ outcome: 'not-saved', code: 'jira-unavailable' })
    expect(f.requests.slice(before).every(({ method }) => method === 'GET')).toBe(true)
    expect(issue.fields.status.name).toBe('Decision')
    f.controls.decisionHistoryUnavailable = false
  }
  if (timing !== 'during audit') {
    f.controls.loseDecisionConfirmation = timing === 'before receipt'
    if (timing === 'without audit') f.controls.commentResponse = 'unavailable'
    expect(await call('transition_work', input)).toMatchObject({ outcome: 'partially-saved' })
    f.controls.commentResponse = undefined
    expect(await call('transition_work', { card_id, operation_id: 'pickup-race', verb: 'Start', evidence: 'Worker picked up the sample.' }))
      .toMatchObject({ outcome: 'saved' })
  } else {
    f.controls.statusDuringCommentRead = 'In Progress'
    expect(await call('transition_work', input)).toMatchObject({ outcome: 'saved', card: { status: 'In Progress' } })
  }
  const resumed = await f.connect()
  const writes = () => f.requests.filter(({ method, path }) => method === 'POST' && path.startsWith('issue/60001/')).length
  const before = writes()
  const warning = timing === 'without audit' ? 'The audit note may be missing from Jira.' : ''
  for (let replay = 0; replay < 2; replay++) {
    expect(await resumed.call('transition_work', input)).toMatchObject({
      outcome: 'saved', code: 'already-saved', card: { status: 'In Progress' }, ...(warning ? { message: warning } : {}),
    })
  }
  for (const unavailable of ['transient', 'access-denied']) {
    if (unavailable === 'transient') f.controls.loseDecisionConfirmation = true
    else f.search.deniedRead = 'issue/60001'
    const result = await resumed.call('transition_work', input)
    expect(result).toMatchObject({ outcome: 'saved', code: 'already-saved', message: [warning, 'Current Jira card unavailable.'].filter(Boolean).join(' ') })
    expect(result).not.toHaveProperty('card')
  }
  expect(writes()).toBe(before)
})

it.each(['blockCard', 'embedCard'])('limits standalone %s handling to Decision ADF', type => {
  const document = { type: 'doc', content: [{ type, attrs: { url: 'https://example.test/sample' } }] }
  expect(() => adfText(document)).toThrow('Unsupported Jira document node')
  expect(adfText(document, true)).toBe('[Rich content in Jira]')
  expect(adfText(document, false, false, true)).toBe('    https://example.test/sample')
})

it('finishes Jira census pages and confirmed-card reads before slow Decision history', async () => {
  const f = await fixture(config.projectId)
  const { call } = await f.connect()
  const confirmed = await call('create_work', { operation_id: 'confirm-sample', name: 'Confirmed sample' })
  const first = f.make('59001', 'WORK-101', config.projectId, { status: { name: 'Decision' },
    [config.fields.decisions]: jiraText('D1 [Answered]: Use the sample?\n  Answer: Yes.') })
  const last = f.make('60101', 'WORK-102', config.projectId, { status: { name: 'Decision' },
    [config.fields.decisions]: jiraText('D1 [Answered]: Use the later sample?\n  Answer: Yes.') })
  for (const issue of [first, last]) f.issues.set(issue.id, issue)
  f.search.pageSize = 1
  f.controls.slowDecisionHistory = first.id
  const before = f.requests.length
  const search = await call('search_work', { refresh: true })
  expect(search).toMatchObject({ total: 3, coverage: { intentions: { coverage: 'complete', status: 'fresh' } } })
  expect(search.records).toEqual(expect.arrayContaining([
    expect.objectContaining({ card: expect.objectContaining({ id: confirmed.card.id }) }),
    expect.objectContaining({ card: expect.objectContaining({ source: expect.objectContaining({
      url: `${config.url}/browse/${first.key}`,
      properties: expect.objectContaining({ 'Decision Questions': { id: config.fields.decisions, type: 'rich_text', hasMore: false,
        value: 'Verify the recorded answers and continuation in Jira. Decision history could not be confirmed.' } }),
    }) }) }),
    expect.objectContaining({ card: expect.objectContaining({ id: `jira:sample.atlassian.net:${config.projectId}:${last.id}`,
      source: expect.objectContaining({ properties: expect.objectContaining({
        'Decision Questions': expect.objectContaining({ value: 'Use the later sample?\nAnswer recorded. Awaiting the Jira transition.' }),
      }) }),
    }) }),
  ]))
  const requests = f.requests.slice(before)
  const historyAt = requests.findIndex(({ path }) => path === `issue/${first.id}/changelog`)
  expect(requests.slice(0, historyAt).filter(({ path }) => path === 'search/jql')).toHaveLength(3)
  expect(requests.slice(0, historyAt)).toContainEqual(expect.objectContaining({
    method: 'GET', path: 'issue/60001', fields: expect.stringContaining(config.fields.decisions),
  }))
}, 10_000)

it.each(['search_work', 'get_work'])('discards a moved Jira Decision detected by %s', async tool => {
  const f = await fixture(config.projectId)
  const { call, sources } = await f.connect()
  const owner = new IncomingMessage(new Socket())
  sources.authorizePulls = async request => request === owner
  const issue = f.make('61001', 'WORK-1', config.projectId, { status: { name: 'Decision' },
    [config.fields.decisions]: jiraText('D1 [Answered]: Use the sample?\n  Answer: Yes.') })
  f.issues.set(issue.id, issue)
  expect((await call('search_work', { refresh: true })).total).toBe(1)

  const grouped = sources.jiraWork!.ownerRequests
  expect((await grouped.get(true)).data?.flatMap(row => row.decisions)).toMatchObject([{ id: 'D1' }])
  await expect.poll(() => sources.queueDisplay(owner)).toMatchObject({
    refreshing: false, needsWill: [expect.objectContaining({ action: expect.stringContaining('Use the sample?') })],
  })

  f.search.indexed.set(issue.id, { ...issue.fields })
  issue.fields.project = { id: '10002' }
  const before = f.requests.length
  if (tool === 'get_work') {
    const card_id = `jira:sample.atlassian.net:${config.projectId}:${issue.id}`
    expect(await call('get_work', { card_id })).toMatchObject({ outcome: 'unavailable' })
  } else {
    expect(await call('search_work', { refresh: true })).toMatchObject({ total: 0, records: [] })
  }
  expect(f.requests.slice(before)).toContainEqual({ method: 'GET', path: `issue/${issue.id}`, fields: 'project' })
  expect(f.requests.slice(before)).not.toContainEqual(expect.objectContaining({ path: `issue/${issue.id}/changelog` }))
  expect((await sources.queueDisplay(owner)).needsWill).toEqual([])
  expect((await grouped.get()).data).toEqual([])
  issue.fields.project = { id: config.projectId }
  issue.fields.issuetype = { id: '99999' }
  issue.fields[config.fields.decisions] = jiraText('D1 [Open]: Use the returned sample?')
  expect((await grouped.get(true)).data).toMatchObject([{ key: issue.key, decisions: [{ id: 'D1', question: 'Use the returned sample?' }] }])
  expect(await call('search_work', { refresh: true })).toMatchObject({ total: 0, records: [] })
})

it.each(['decisionHistoryUnavailable', 'decisionHistoryForbidden', 'changing total', 'overfull history'] as const)('keeps census coverage fresh and reports a per-card warning for %s', async failure => {
  const f = await fixture(config.projectId)
  const { call, sources } = await f.connect()
  const owner = new IncomingMessage(new Socket())
  sources.authorizePulls = async request => request === owner
  const moved = f.make('61001', 'WORK-1', config.projectId, { status: { name: 'Decision' },
    [config.fields.decisions]: jiraText('D1 [Open]: Removed project question?') })
  const kept = f.make('61002', 'WORK-2', config.projectId, { status: { name: 'Decision' },
    [config.fields.decisions]: jiraText('D1 [Answered]: Kept project question?\n  Answer: Yes.') })
  for (const issue of [moved, kept]) f.issues.set(issue.id, issue)
  expect((await call('search_work', { refresh: true })).total).toBe(2)
  moved.fields.project = { id: '10002' }
  if (failure === 'changing total' || failure === 'overfull history') {
    const entries = failure === 'changing total' ? 100 : 1
    for (let index = 0; index < entries; index++) f.appendHistory(kept.id, [])
    f.decisionHistory.firstPageTotal = failure === 'changing total' ? 101 : 0
  } else {
    f.controls[failure] = true
  }
  const result = await call('search_work', { refresh: true })
  expect(result).toMatchObject({ total: 1, coverage: { intentions: { status: 'fresh', coverage: 'complete' } },
    records: [{ card: { source: { url: `${config.url}/browse/WORK-2` } } }] })
  const pending = [expect.objectContaining({ evidence: [{ kind: 'card', url: `${config.url}/browse/WORK-2` }],
    action: expect.stringContaining('Decision history could not be confirmed') })]
  expect((await call('get_work_views', {})).needsWill).toEqual(pending)
  const queue = await sources.queue(owner, undefined, false, 'read', 'full')
  expect(queue.needsWill).toEqual(pending)
  expect(queue.ownerReady?.repositories.flatMap(group => group.decisions)).toEqual([])
  expect(queue.ownerReady?.warnings).toContain('WORK-2 · Verify the recorded answers and continuation in Jira. Decision history could not be confirmed.')
})

it('keeps full and scoped census coverage fresh when a Decision scope recheck times out', async () => {
  const f = await fixture(config.projectId)
  const { call } = await f.connect()
  const owner = { [config.fields.owner]: { value: 'Clawson' } }
  const issue = f.make('61001', 'WORK-1', config.projectId, { ...owner, status: { name: 'Decision' },
    [config.fields.decisions]: jiraText('D1 [Answered]: Use the sample?\n  Answer: Yes.\nD2 [Open]: Continue?') })
  const other = f.make('61002', 'WORK-2', config.projectId, owner)
  for (const row of [issue, other]) f.issues.set(row.id, row)
  f.decisionHistory.timeoutAfterForbidden = issue.id

  for (const scope of [{}, { owner: 'Clawson', statuses: ['Decision', 'Backlog'] }]) {
    expect(await call('search_work', { ...scope, refresh: true })).toMatchObject({
      total: 2, coverage: { intentions: { status: 'fresh', coverage: 'complete' } },
      records: expect.arrayContaining([expect.objectContaining({
        card: expect.objectContaining({ source: expect.objectContaining({
          url: `${config.url}/browse/WORK-1`,
          properties: expect.objectContaining({
            'Decision Questions': expect.objectContaining({
              value: 'Continue?\n\nVerify the recorded answers and continuation in Jira. Decision history could not be confirmed.',
            }),
          }),
        }) }),
      })]),
    })
  }
}, 10_000)

it.each(['moveOnForbidden', 'deleteBeforeHistory', 'deleteOnForbidden', 'deleteAfterHistory'] as const)('excludes an unavailable Decision during history enrichment (%s)', async failure => {
  const f = await fixture(config.projectId)
  const { call } = await f.connect()
  const issue = f.make('61001', 'WORK-1', config.projectId, { status: { name: 'Decision' },
    [config.fields.decisions]: jiraText('D1 [Answered]: Use the sample?\n  Answer: Yes.\nD2 [Open]: Continue?') })
  f.issues.set(issue.id, issue)
  expect((await call('search_work', { refresh: true })).total).toBe(1)
  f.decisionHistory[failure] = issue.id
  expect(await call('search_work', { refresh: true })).toMatchObject({ total: 0, records: [],
    coverage: { intentions: { status: 'fresh', coverage: 'complete' } } })
})

it.each([0, 1, 2])('rechecks project scope after the Answer Decision history head with %s entries', async count => {
  const f = await fixture(config.projectId)
  const { call } = await f.connect()
  const { card: { id: card_id } } = await call('create_work', {
    operation_id: 'create-moved-history-tail', name: 'History tail', owner: 'Avery', description: 'Process the sample.',
  })
  const issue = f.issues.get('60001')!
  issue.fields.status = { name: 'Decision' }
  issue.fields[config.fields.decisions] = jiraText('D1 [Answered]: Use the sample?\n  Answer: Yes.')
  for (let index = 0; index < count; index++) f.appendHistory(issue.id, [])
  f.controls.moveAfterHistoryHead = issue.id
  expect(await call('transition_work', { card_id, operation_id: 'answer-moved', verb: 'Answer Decision', to: 'Queued' }))
    .toMatchObject({ outcome: 'not-saved' })
  expect(f.historyPages).toEqual([{ startAt: 0, maxResults: 1 }])
  expect(f.requests).not.toContainEqual(expect.objectContaining({ method: 'POST', path: `issue/${issue.id}/transitions` }))
})

it('captures only the Jira history tail before dispatching Answer Decision', async () => {
  const f = await fixture(config.projectId)
  const { call } = await f.connect()
  const { card: { id: card_id } } = await call('create_work', {
    operation_id: 'create-history-tail', name: 'History tail', owner: 'Avery', description: 'Process the sample.',
  })
  const issue = f.issues.get('60001')!
  issue.fields.status = { name: 'Decision' }
  issue.fields[config.fields.decisions] = jiraText('D1 [Answered]: Use the sample?\n  Answer: Yes.')
  for (let index = 0; index < 600; index++) f.appendHistory(issue.id, [])
  expect(await call('transition_work', { card_id, operation_id: 'answer-history-tail', verb: 'Answer Decision', to: 'Queued' }))
    .toMatchObject({ outcome: 'saved', card: { status: 'Queued' } })
  expect(f.historyPages).toEqual([
    { startAt: 0, maxResults: 1 }, { startAt: 599, maxResults: 1 }, { startAt: 599, maxResults: 100 },
  ])
})

it.each([5, 16])('shares the Jira history budget across %s slow cards', async count => {
  const f = await fixture(config.projectId)
  const { call } = await f.connect()
  for (let index = 1; index <= count; index++) {
    const id = String(61000 + index)
    f.issues.set(id, f.make(id, `WORK-${index}`, config.projectId, { status: { name: 'Decision' },
      [config.fields.decisions]: jiraText(`D1 [Answered]: Use sample ${index}?\n  Answer: Yes.`) }))
  }
  f.controls.delayedDecisionHistory = 'all'
  const search = { statuses: ['Decision'], refresh: true }
  const projected = new Set<string>()
  for (let refresh = 0; refresh < 2; refresh++) {
    const result = await call('search_work', search)
    expect(result).toMatchObject({ total: count, coverage: { intentions: { coverage: 'complete', status: 'fresh' } } })
    const verified = result.records.map(({ card }: { card: { source: { properties: Record<string, { value: string }> } } }) =>
      card.source.properties['Decision Questions']?.value).filter((value: string) => value.endsWith('Awaiting the Jira transition.'))
    expect(verified.length).toBeGreaterThanOrEqual(count === 5 ? 5 : 4)
    for (const value of verified) projected.add(value)
  }
  expect(projected.size).toBeGreaterThanOrEqual(count === 5 ? 5 : 8)
}, 10_000)

it('rotates the grouped Jira history budget to later Decision cards', async () => {
  const f = await fixture(config.projectId)
  for (let index = 1; index <= 16; index++) {
    const id = String(61000 + index)
    f.issues.set(id, f.make(id, `WORK-${index}`, config.projectId, { status: { name: 'Decision' },
      [config.fields.decisions]: jiraText(`D1 [Answered]: Use sample ${index}?\n  Answer: Yes.`) }))
  }
  f.controls.delayedDecisionHistory = 'all'
  const jira = f.jira()
  const verified = async () => (await jira.ownerRequests.get(true)).data?.flatMap(issue =>
    issue.decisions.some(decision => decision.question.endsWith('Awaiting the Jira transition.')) ? [issue.key] : []) ?? []
  const first = await verified()
  expect(first).toContain('WORK-1')
  const second = await verified()
  expect(second).toContain('WORK-5')
  expect(second.some(key => !first.includes(key))).toBe(true)
}, 10_000)

it.each(['missing', 'malformed', 'unindented URL'])('reports a card-level error and keeps Jira coverage complete when Decision Questions are %s', async invalid => {
  const f = await fixture(config.projectId)
  const { call, sources } = await f.connect('Clawson')
  const owner = new IncomingMessage(new Socket())
  sources.authorizePulls = async request => request === owner
  const status = { name: 'Decision' }
  const broken = f.make('80101', 'WORK-101', config.projectId, { status })
  const fields: Record<string, unknown> = broken.fields
  if (invalid === 'missing') delete fields[config.fields.decisions]
  else fields[config.fields.decisions] = invalid === 'malformed' ? jiraText('D1 [Open]:')
    : 'D1 [Open]: Which sample?\n  Option: Use the portal\nhttps://example.test/samples'
  const valid = f.make('80102', 'WORK-102', config.projectId, { status,
    [config.fields.decisions]: jiraText('D1 [Open]: Which sample should we use?') })
  for (const issue of [broken, valid]) f.issues.set(issue.id, issue)

  const browser = await sources.queue(owner, undefined, false, 'read', 'full')
  const mcp = await call('get_work_views', {})
  for (const view of [browser, mcp]) {
    expect(view.coverage.intentions).toMatchObject({ coverage: 'complete', status: 'fresh' })
    expect(view.needsWill).toEqual([expect.objectContaining({ action: 'Which sample should we use?' })])
  }
  const search = await call('search_work', { statuses: ['Decision'] })
  expect(search).toMatchObject({ total: 2, coverage: { intentions: { coverage: 'complete', status: 'fresh' } } })
  expect(search.records).toContainEqual(expect.objectContaining({ card: expect.objectContaining({ source: expect.objectContaining({
    url: `${config.url}/browse/WORK-101`,
    properties: expect.objectContaining({ 'Decisions Error': expect.objectContaining({ value: invalid === 'missing' ? 'unavailable' : 'unreadable' }) }),
  }) }) }))

  fields[config.fields.decisions] = null
  expect(await call('search_work', { statuses: ['Decision'], refresh: true }))
    .toMatchObject({ total: 2, coverage: { intentions: { coverage: 'complete' } } })
})

it('includes a native Ready for Review issue in the owner drawer feed and MCP with fresh coverage', async () => {
  const f = await fixture(config.projectId, true)
  const { call, sources } = await f.connect()
  sources.authorizePulls = async req => req?.headers['x-fixture-owner'] === '1'
  const status = 'Ready for Review', title = 'Review the sample deliverable'
  const review = f.make('61001', 'WORK-1', config.projectId, { summary: title, status: { name: status } })
  const other = f.make('61002', 'WORK-2', config.projectId, { status: { name: 'Decision' },
    [config.fields.decisions]: jiraText('D1 [Answered]: Continue?\n  Answer: Yes.') })
  const alias = f.make('61003', 'WORK-3', config.projectId, { status: { name: 'In review' } })
  for (const issue of [review, other, alias]) f.issues.set(issue.id, issue)
  f.controls.decisionHistoryUnavailable = true

  const server = createServer((req, res) => { void handleReconciliationRequest(sources, req, res) })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/reconciliation/queue?view=reviews&refresh=1`
    const mcp = await call('get_work_views', {})
    const drawer = await (await fetch(endpoint, { headers: { 'X-Fixture-Owner': '1' } })).json()
    const anonymous = await (await fetch(endpoint)).json()
    expect(mcp.needsWill).toEqual([expect.objectContaining({ action: expect.stringContaining('Decision history could not be confirmed') })])
    const cardId = `jira:${new URL(config.url).hostname}:${config.projectId}:${review.id}`
    for (const { reviews } of [drawer.data, mcp]) {
      expect(reviews).toMatchObject({ complete: true, warning: null, items: [{
        cardId, title, status, cardUrl: `${config.url}/browse/${review.key}`, evidenceWarning: expect.any(String),
      }] })
    }
    expect(anonymous.data.reviews).toMatchObject({ items: [], complete: false, warning: 'Private Jira reviews require owner authorization.' })
    expect(f.requests.some(request => request.path === `issue/${review.id}/comment`)).toBe(false)
    expect(f.requests.every(request => request.method !== 'PUT' && request.path !== `issue/${review.id}/transitions`)).toBe(true)
  } finally {
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

it.each(['drawer', 'MCP', 'Desk'])('omits a Jira review evicted during and after the %s read', async surface => {
  const f = await fixture()
  const { call, sources } = await f.connect()
  const owner = new IncomingMessage(new Socket())
  sources.authorizePulls = async request => request === owner
  const status = { name: 'Ready for Review' }
  const moved = f.make('61001', 'WORK-1', config.projectId, { status })
  const kept = f.make('61002', 'WORK-2', config.projectId, { status })
  for (const issue of [moved, kept]) f.issues.set(issue.id, issue)
  const card_id = `jira:${new URL(config.url).hostname}:${config.projectId}:${moved.id}`
  const read = () => surface === 'drawer' ? sources.reviews(true, owner)
    : surface === 'MCP' ? call('get_work_views', {}) : sources.queue(owner, undefined, true, 'read', 'full')
  const expected = { complete: true, warning: null, items: [
    expect.objectContaining({ cardUrl: `${config.url}/browse/${kept.key}` }),
  ] }
  expect((await sources.reviews(true, owner)).reviews.items.map(item => item.cardUrl))
    .toEqual([moved, kept].map(issue => `${config.url}/browse/${issue.key}`))
  let exactOutcome: string | undefined
  const audit = vi.spyOn(sources.reviewAudit, 'exceptions').mockImplementationOnce(async () => {
    moved.fields.project = { id: '10002' }
    exactOutcome = (await call('get_work', { card_id })).outcome
    throw new Error('Fixture audit unavailable')
  })
  try {
    const response = await read()
    expect(exactOutcome).toBe('unavailable')
    expect(response.reviews).toMatchObject(expected)
    expect(response.warnings).toContainEqual(expect.stringMatching(/audit could not be read|recovery evidence is unavailable/))
  } finally {
    audit.mockRestore()
  }
  f.search.indexed.set(moved.id, { ...moved.fields, project: { id: config.projectId } })
  expect((await read()).reviews).toMatchObject(expected)
  f.search.deniedRead = `issue/${moved.id}`
  expect((await read()).reviews).toMatchObject(expected)
  f.search.deniedRead = ''
  moved.fields.project = { id: config.projectId }
  for (const failed of [() => Response.json({}, { status: 503 }), () => Response.json({ id: moved.id, fields: { project: moved.fields.project, issuetype: moved.fields.issuetype } })]) {
    f.holdIssueRead(async (id, result) => id === moved.id ? failed() : result)
    try {
      const response = await read()
      expect(response.reviews).toMatchObject({ ...expected, complete: false, warning: 'Could not confirm the review status of 1 Jira card.' })
      if (surface !== 'drawer') expect(response.coverage.intentions.coverage).toBe('complete')
    } finally {
      f.holdIssueRead(undefined)
    }
  }
  moved.fields.status = { name: 'Done' }
  expect((await read()).reviews).toMatchObject(expected)
  expect((await sources.jiraWork!.ownerRequests.get(true)).data?.map(issue => issue.key)).toEqual([kept.key])
  moved.fields.status = status
  moved.fields.issuetype = { id: '99999', name: 'Unsupported' }
  expect((await read()).reviews).toMatchObject(expected)
  moved.fields.issuetype = { id: config.issueTypes.Task, name: 'Task' }
  moved.fields.summary = 'Current sample review title'
  expect((await read()).reviews).toMatchObject({ complete: true, warning: null, items: [
    expect.objectContaining({ title: moved.fields.summary, cardUrl: `${config.url}/browse/${moved.key}` }),
    expect.objectContaining({ cardUrl: `${config.url}/browse/${kept.key}` }),
  ] })
  if (surface === 'drawer') {
    f.search.deniedRead = `issue/${moved.id}`
    f.access.missing = 'BROWSE_PROJECTS'
    expect((await read()).reviews).toMatchObject({ complete: false, items: [] })
    expect(sources.jiraWork!.ownerRequests.peek()?.data).toBeNull()
  }
}, 10_000)

it.each(['another move', 'a card denial', 'a missing issue'])('rejects a delayed positive readmission after %s', async reason => {
  const f = await fixture()
  const jira = f.jira()
  const review = f.make('61001', 'WORK-1', config.projectId, { status: { name: 'Ready for Review' } })
  const kept = f.make('61002', 'WORK-2', config.projectId, { status: { name: 'Ready for Review' } })
  f.issues.set(review.id, review)
  f.issues.set(kept.id, kept)
  f.search.indexed.set(review.id, { ...review.fields })
  const cardId = `jira:${new URL(config.url).hostname}:${config.projectId}:${review.id}`
  review.fields.project = { id: '10002' }
  expect(await jira.get(cardId, false)).toMatchObject({ outcome: 'unavailable' })
  review.fields.project = { id: config.projectId }
  if (reason !== 'another move') {
    expect((await jira.observation.get(true)).data?.cards.map(card => card.id)).toContain(cardId)
  }
  let entered!: () => void, resume!: () => void
  const started = new Promise<void>(resolve => { entered = resolve })
  const release = new Promise<void>(resolve => { resume = resolve })
  f.holdIssueRead(async (id, result) => {
    if (id !== review.id) return result
    f.holdIssueRead(undefined)
    entered()
    await release
    return result
  })
  const board = jira.observation.get(true)
  try {
    await started
    if (reason === 'a card denial') f.search.deniedRead = `issue/${review.id}`
    else if (reason === 'a missing issue') f.holdIssueRead(async (id, result) =>
      id === review.id ? Response.json({}, { status: 404 }) : result)
    else review.fields.project = { id: '10002' }
    expect((await jira.ownerRequests.get(true)).data?.map(issue => issue.key)).toEqual([kept.key])
    if (reason !== 'another move') {
      expect(jira.observation.peek()).toMatchObject({ coverage: 'complete', data: { cards: [
        expect.objectContaining({ url: `${config.url}/browse/${kept.key}` }),
      ] } })
    }
  } finally {
    resume()
  }
  expect(await board).toMatchObject({ coverage: 'complete', data: { cards: [
    expect.objectContaining({ url: `${config.url}/browse/${kept.key}` }),
  ] } })
})

it.each(['project', 'full fields'])('evicts a cached review after get_work returns a 404 for %s', async fields => {
  const f = await fixture()
  const { call, sources } = await f.connect()
  const owner = new IncomingMessage(new Socket())
  sources.authorizePulls = async request => request === owner
  const review = f.make('61001', 'WORK-1', config.projectId, { status: { name: 'Ready for Review' } })
  const kept = f.make('61002', 'WORK-2', config.projectId, { status: { name: 'Ready for Review' } })
  for (const issue of [review, kept]) f.issues.set(issue.id, issue)
  const card_id = `jira:${new URL(config.url).hostname}:${config.projectId}:${review.id}`
  review.fields.project = { id: '10002' }
  expect(await call('get_work', { card_id })).toMatchObject({ outcome: 'unavailable' })
  review.fields.project = { id: config.projectId }
  expect((await sources.reviews(true, owner)).reviews.items.map(item => item.cardId)).toContain(card_id)

  if (fields === 'project') f.issues.delete(review.id)
  else f.holdIssueRead(async (id, result) => id === review.id ? Response.json({}, { status: 404 }) : result)
  expect(await call('get_work', { card_id })).toMatchObject({ outcome: 'unavailable' })
  expect((await sources.reviews(false, owner)).reviews).toMatchObject({ complete: true, warning: null, items: [
    expect.objectContaining({ cardUrl: `${config.url}/browse/${kept.key}` }),
  ] })
})

it.each(['board', 'scoped'])('evicts a recently written review from both caches after a %s census 404', async refresh => {
  const f = await fixture()
  const { sources } = await f.connect()
  const jira = sources.jiraWork!
  const owner = new IncomingMessage(new Socket())
  sources.authorizePulls = async request => request === owner
  const assignment = { [config.fields.owner]: { value: 'Avery' } }
  const review = f.make('61001', 'WORK-1', config.projectId, { ...assignment, status: { name: 'In Progress' } })
  const kept = f.make('61002', 'WORK-2', config.projectId, { ...assignment, status: { name: 'Ready for Review' } })
  for (const issue of [review, kept]) f.issues.set(issue.id, issue)
  const card_id = `jira:${new URL(config.url).hostname}:${config.projectId}:${review.id}`
  const scoped = jira.observationFor({ owner: 'Avery', statuses: ['Ready for Review'] })
  await sources.reviews(true, owner)
  await scoped.get(true)
  f.search.indexed.set(review.id, { ...review.fields })
  expect(await jira.transition({ card_id, operation_id: 'review-before-delete', verb: 'Submit for Review',
    evidence: 'The sample is ready.' }, 'Firstmate')).toMatchObject({ outcome: 'saved' })
  expect((await sources.reviews(false, owner)).reviews.items.map(item => item.cardId)).toContain(card_id)
  expect(scoped.peek()?.data?.cards.map(card => card.id)).toContain(card_id)

  f.issues.delete(review.id)
  const started = f.requests.length
  await (refresh === 'board' ? jira.observation : scoped).get(true)
  expect(f.requests.slice(started)).toContainEqual(expect.objectContaining({ method: 'GET', path: `issue/${review.id}` }))
  const remaining = `${config.url}/browse/${kept.key}`
  expect((await sources.reviews(false, owner)).reviews).toMatchObject({ complete: true, warning: null, items: [
    expect.objectContaining({ cardUrl: remaining }),
  ] })
  expect(scoped.peek()).toMatchObject({ coverage: 'complete', data: { cards: [expect.objectContaining({ url: remaining })] } })
})

it('reports a saved Jira review transition without caching an evicted readback', async () => {
  const f = await fixture()
  const { sources } = await f.connect()
  const jira = sources.jiraWork!
  const owner = new IncomingMessage(new Socket())
  sources.authorizePulls = async request => request === owner
  const review = f.make('61001', 'WORK-1', config.projectId, { status: { name: 'In Progress' },
    [config.fields.owner]: { value: 'Avery' } })
  const kept = f.make('61002', 'WORK-2', config.projectId, { status: { name: 'Ready for Review' } })
  for (const issue of [review, kept]) f.issues.set(issue.id, issue)
  const card_id = `jira:${new URL(config.url).hostname}:${config.projectId}:${review.id}`
  const expected = { complete: true, items: [expect.objectContaining({ cardUrl: `${config.url}/browse/${kept.key}` })] }
  expect((await sources.reviews(true, owner)).reviews).toMatchObject(expected)
  const scoped = jira.observationFor({ owner: 'Avery', statuses: ['Ready for Review'] })
  await scoped.get(true)
  let entered!: () => void, resume!: () => void
  const started = new Promise<void>(resolve => { entered = resolve })
  const release = new Promise<void>(resolve => { resume = resolve })
  f.holdIssueRead(async (id, result) => {
    if (id !== review.id || !review.comments.length) return result
    f.holdIssueRead(undefined)
    entered()
    await release
    return result
  })
  const write = jira.transition({ card_id, operation_id: 'review-move', verb: 'Submit for Review',
    evidence: 'The sample is ready.' }, 'Firstmate')
  try {
    await started
    review.fields.project = { id: '10002' }
    expect(await jira.get(card_id, false)).toMatchObject({ outcome: 'unavailable' })
  } finally {
    resume()
  }
  expect(await write).toMatchObject({ outcome: 'saved', card: { status: 'Ready for Review' } })
  expect((await sources.reviews(false, owner)).reviews).toMatchObject(expected)
  expect(scoped.peek()).toMatchObject({ coverage: 'complete', data: { cards: [] } })
})

it('leaves native Jira pickup and Waiting For cards in their work views', async () => {
  const f = await fixture('10639', true)
  const { call, sources } = await f.connect('Clawson')
  const owner = new IncomingMessage(new Socket())
  owner.headers['tailscale-user-login'] = 'owner@example.test'
  sources.authorizePulls = async request => request === owner
  const issue = f.make('60101', 'TSW-101', '10639', { status: { name: 'In Progress' }, duedate: '2026-01-04',
    [config.fields.owner]: { value: 'Clawson' }, assignee: f.assignees[0] })
  const queued = f.make('60102', 'TSW-102', '10639', { status: { name: 'Queued' }, [config.fields.owner]: { value: 'Clawson' } })
  const waiting = f.make('60103', 'TSW-103', '10639', { status: { name: 'Waiting For' }, [config.fields.owner]: { value: 'Clawson' },
    [config.fields.blockerType]: { value: 'Actor' }, [config.fields.blockerTarget]: 'will', [config.fields.blockerCondition]: 'Approve the proposed change' })
  const review = f.make('60104', 'TSW-104', '10639', { status: { name: 'Ready for Review' }, [config.fields.owner]: { value: 'Clawson' },
    assignee: { displayName: 'Will', accountId: 'other-account' } })
  const event = f.make('60105', 'TSW-105', '10639', { status: { name: 'Waiting For' }, [config.fields.owner]: { value: 'Clawson' },
    [config.fields.blockerType]: { value: 'Event' }, [config.fields.blockerTarget]: 'deployment:complete', [config.fields.blockerCondition]: 'Will receives the deployment notification' })
  const anotherActor = f.make('60106', 'TSW-106', '10639', { status: { name: 'Waiting For' }, [config.fields.owner]: { value: 'Clawson' },
    [config.fields.blockerType]: { value: 'Actor' }, [config.fields.blockerTarget]: 'Will-Smith', [config.fields.blockerCondition]: 'Approve the proposed change' })
  for (const card of [issue, queued, waiting, review, event, anotherActor]) f.issues.set(card.id, card)
  f.search.directoryUnavailable = true
  const pickup = await call('search_work', { owner: 'Clawson', statuses: ['Queued', 'In Progress'] })
  expect(pickup.records.map((record: any) => record.card.source.url)).toEqual([f.notionCard.url, `${config.url}/browse/${issue.key}`, `${config.url}/browse/${queued.key}`])
  const reviewRow = expect.objectContaining({ cardUrl: `${config.url}/browse/${review.key}`, status: review.fields.status.name })
  expect(buildQueue(await sources.snapshot(false, {}, false, true)).reviews.items).toEqual([reviewRow])
  expect(pickup.coverage.intentions).toMatchObject({ status: 'fresh', coverage: 'complete' })
  expect((await call('search_work', { refresh: true })).total).toBe(7)
  expect(f.requests.some(request => request.path === 'user/assignable/search')).toBe(false)
  expect(pickup.records[1].card.source.properties).not.toHaveProperty('Assignee')
  const requests = await call('search_work', { owner: 'Clawson', statuses: ['Waiting For'] })
  expect(requests.records.find((record: any) => record.card.source.url.endsWith('/TSW-103'))).toMatchObject({
    waiting_for_exception: null, waiting_for_issues: [], waiting_for_work: [],
  })
  const authorized = await sources.queue(owner, undefined, false, 'read')
  const ownerWait = expect.objectContaining({ action: 'Approve the proposed change', oneTouch: false,
    evidence: [{ kind: 'card', url: `${config.url}/browse/${waiting.key}` }] })
  expect(authorized.items).toEqual([ownerWait])
  expect(authorized.needsWill).toEqual([ownerWait])
  expect(authorized.reviews.items).toEqual([reviewRow])
  expect(f.requests.some(request => request.path === 'user/assignable/search')).toBe(false)
  expect(authorized.coverage.intentions).toMatchObject({ status: 'fresh', coverage: 'complete', sources: [{ source: 'notion' }, { source: 'jira', coverage: 'complete' }] })
  f.search.directoryUnavailable = true
  const directoryReads = f.requests.filter(request => request.path === 'user/assignable/search').length
  expect(await call('update_work', { kind: 'jira_edit', operation_id: 'directory-outage-comment',
    card_id: 'jira:sample.atlassian.net:10639:60101', note: 'Pickup acknowledged.' })).toMatchObject({ outcome: 'saved' })
  expect(f.requests.filter(request => request.path === 'user/assignable/search')).toHaveLength(directoryReads)
  f.search.directoryUnavailable = false
  f.controls.rejectSearch = true
  const partial = await sources.queue(owner, undefined, false, 'read')
  expect(partial.coverage.intentions).toMatchObject({ status: 'partial', coverage: 'partial' })
  expect(partial.reviews).toMatchObject({ complete: false, warning: expect.any(String), items: [reviewRow] })
  expect(partial.needsWill).toEqual([ownerWait])
  expect(partial.needsWill?.[0]).toMatchObject({ readiness: 'needs-readiness-verification', sources: [{ status: 'stale' }] })
  f.controls.rejectSearch = false
  f.search.pageSize = 1
  f.search.failFrom = 1
  f.search.failureStatus = 403
  const denied = await sources.queue(owner, undefined, true, 'read')
  expect(denied.needsWill).toEqual([])
  expect((await sources.queueDisplay(owner)).needsWill).toEqual([])
  expect((await call('search_work', { owner: 'Clawson', statuses: ['Queued', 'In Progress'] })).total).toBe(1)
  const anonymous = await sources.queue(undefined, undefined, false, 'read')
  expect(anonymous.items).toEqual([])
  expect(anonymous.needsWill).toEqual([])
  expect(anonymous.reviews).toMatchObject({ complete: true, warning: null, items: [] })
})

it.each([
  { type: 'Actor', target: 'team:reviewers', condition: 'Review has been submitted', date: '2026-01-04' },
  { type: 'Event', target: 'deployment:complete', condition: 'Deployment has finished', date: '2026-01-04' },
  { type: null, target: null, condition: null, date: '2026-01-04' },
])('projects a native Waiting For card with blocker type $type in search', async ({ type, target, condition, date }) => {
  const f = await fixture()
  const { call } = await f.connect()
  const issue = f.make('60101', 'WORK-101', config.projectId, {
    status: { name: 'Waiting For' }, duedate: date,
    [config.fields.blockerType]: type ? { value: type } : null,
    [config.fields.blockerTarget]: target,
    [config.fields.blockerCondition]: condition ? jiraText(condition) : null,
  })
  f.issues.set(issue.id, issue)
  const card_id = `jira:${new URL(config.url).hostname}:${config.projectId}:${issue.id}`
  const properties = {
    'Waiting For': { type: 'rich_text', value: type ? `Dependency: ${target} | Unblocks when: ${condition} | Type: ${type} | ID: ${target}` : null },
    'Next check-in': { type: 'date', value: { start: date, end: null, time_zone: null } },
  }
  const search = await call('search_work', { statuses: ['Waiting For'] })
  expect(search).toMatchObject({ total: 1, coverage: { intentions: { coverage: 'complete' } }, records: [{ card: { source: { id: card_id, properties } } }] })
})

it('keeps partially populated native blockers readable with per-card warnings across search and confirmed edits', async () => {
  const f = await fixture()
  const { call } = await f.connect()
  const issue = f.make('60101', 'WORK-101', config.projectId, {
    status: { name: 'Waiting For' }, [config.fields.owner]: { value: 'Clawson' },
    [config.fields.blockerType]: { value: 'Event' },
    [config.fields.blockerTarget]: 'deployment:complete',
    [config.fields.blockerCondition]: jiraText('Deployment has finished'),
  })
  const normal = f.make('60102', 'WORK-102', config.projectId, {
    status: { name: 'Waiting For' }, [config.fields.owner]: { value: 'Clawson' },
    [config.fields.blockerType]: { value: 'Actor' },
    [config.fields.blockerTarget]: 'Reviewer-1',
    [config.fields.blockerCondition]: jiraText('Reviewer sign-off'),
  })
  f.issues.set(issue.id, issue)
  f.issues.set(normal.id, normal)
  const card_id = `jira:${new URL(config.url).hostname}:${config.projectId}:${issue.id}`
  const normal_id = `jira:${new URL(config.url).hostname}:${config.projectId}:${normal.id}`
  const search = { statuses: ['Waiting For'] }
  const scoped = { ...search, owner: 'Clawson' }
  expect(await call('search_work', search)).toMatchObject({ coverage: { intentions: { status: 'fresh', coverage: 'complete' } } })
  expect(await call('search_work', scoped)).toMatchObject({ coverage: { intentions: { status: 'fresh', coverage: 'complete' } } })
  const fields: Record<string, unknown> = issue.fields
  fields[config.fields.blockerCondition] = null
  const { call: callCold } = await f.connect()
  const checkPartialCard = (result: any) => {
    expect(result).toMatchObject({ total: 2, coverage: { intentions: { status: 'fresh', coverage: 'complete' } } })
    const badRec = result.records.find((r: any) => r.card.id === card_id)
    const okRec = result.records.find((r: any) => r.card.id === normal_id)
    expect(badRec.card.source.properties).not.toHaveProperty('Waiting For Error')
    expect(badRec).toMatchObject({
      card: { source: { id: card_id, properties: { 'Waiting For': { value: null } } } },
      waiting_for_exception: { card_id, field: 'Waiting For', coverage: 'complete', reason: expect.stringContaining('external blocker') },
    })
    expect(okRec).toMatchObject({
      card: { source: { id: normal_id, properties: { 'Waiting For': { value: expect.stringContaining('Reviewer-1') } } } },
      waiting_for_exception: null,
    })
  }
  checkPartialCard(await callCold('search_work', search))
  expect(await call('get_work', { card_id })).toMatchObject({
    outcome: 'available', card: { external_blocker_fields: { type: 'Event', target: 'deployment:complete', unblocks_when: '' } },
  })
  expect(await call('update_work', { kind: 'jira_edit', card_id, operation_id: 'acknowledge-blocker', note: 'Checking deployment status.' }))
    .toMatchObject({ outcome: 'saved' })
  checkPartialCard(await call('search_work', search))
  checkPartialCard(await call('search_work', scoped))
  checkPartialCard(await call('search_work', { ...search, refresh: true }))
  expect(await call('update_work', { kind: 'jira_edit', card_id, operation_id: 'clear-blocker', blocker: null }))
    .toMatchObject({ outcome: 'saved' })
  for (const query of [search, scoped]) {
    const cleared = await call('search_work', query)
    expect(cleared).toMatchObject({ total: 2, coverage: { intentions: { status: 'fresh', coverage: 'complete' } } })
    expect(cleared.records.find((r: any) => r.card.id === card_id)).toMatchObject({
      card: { source: { id: card_id, properties: { 'Waiting For': { value: null } } } },
      waiting_for_exception: null,
    })
  }
})

it('reports a per-card warning for a malformed blocker field shape while keeping board coverage complete and fresh', async () => {
  const f = await fixture()
  const { call } = await f.connect()
  const malformed = f.make('60101', 'WORK-101', config.projectId, {
    status: { name: 'Waiting For' }, [config.fields.owner]: { value: 'Clawson' },
    [config.fields.blockerType]: { value: 'InvalidType' },
    [config.fields.blockerTarget]: 'deployment:complete',
    [config.fields.blockerCondition]: jiraText('Wait condition'),
  })
  const normal = f.make('60102', 'WORK-102', config.projectId, {
    status: { name: 'In Progress' }, [config.fields.owner]: { value: 'Clawson' },
  })
  f.issues.set(malformed.id, malformed)
  f.issues.set(normal.id, normal)
  const malformedId = `jira:${new URL(config.url).hostname}:${config.projectId}:${malformed.id}`
  const normalId = `jira:${new URL(config.url).hostname}:${config.projectId}:${normal.id}`
  const search = await call('search_work', { limit: 50, refresh: true })
  expect(search).toMatchObject({
    total: 2,
    coverage: { intentions: { status: 'fresh', coverage: 'complete', sources: expect.arrayContaining([expect.objectContaining({ source: 'jira', status: 'fresh', coverage: 'complete' })]) } },
  })
  const record = search.records.find((r: any) => r.card.id === malformedId)
  expect(record.card.source.properties).not.toHaveProperty('Waiting For Error')
  expect(record).toMatchObject({
    card: { source: { properties: { 'Waiting For': { value: null } } } },
    waiting_for_exception: { card_id: malformedId, code: 'malformed-external-blocker', field: 'Waiting For', coverage: 'complete', reason: 'Incomplete or malformed external blocker fields' },
  })
  expect(record.waiting_for_issues).toEqual([record.waiting_for_exception])
  expect(search.records.find((r: any) => r.card.id === normalId)).toMatchObject({
    card: { source: { properties: { 'Waiting For': { value: null } } } },
    waiting_for_exception: null,
  })
})

it.each([
  ['Event', null, 'Correct the external blocker type, identifier and unblock condition'],
  ['InvalidType', jiraText('Wait condition'), 'Incomplete or malformed external blocker fields'],
])('keeps declared TSW target coverage complete with blocker type %s', async (type, condition, warning) => {
  const f = await fixture('10639', true)
  const { sources } = await f.connect()
  const issue = f.make('60101', 'TSW-101', '10639', {
    status: { name: 'Waiting For' },
    [config.fields.blockerType]: { value: type },
    [config.fields.blockerTarget]: 'deployment:complete',
    [config.fields.blockerCondition]: condition,
  })
  f.issues.set(issue.id, issue)
  const jira = sources.jiraWork!
  const result = await jira.readTswTargets([issue.key])
  expect(result).toMatchObject({
    coverage: 'complete', data: { hasMore: false, cards: [{ source: { displayKey: issue.key } }] },
  })
  const card = result.data!.cards[0]!
  expect(card.properties['Waiting For']?.value).toBeNull()
  expect(jira.blockerError(card)).toBe(warning)
})

const mergeSelection = { operation_id: '39f71a89-d20e-4846-bd37-590d69f25348', targets: Array.from({ length: 10 }, (_, i) => ({
  url: `https://github.com/example/fixture-project-with-a-long-name-${i}/pull/${i + 1}`, head: 'a'.repeat(40),
})) }
const mergeActor = 'owner@example.test'
function mergePlan() {
  const head = mergeSelection.targets[0]!.head
  const read = async (path: string) => {
    if (/\/pulls\/\d+$/.test(path)) return { head: { sha: head }, base: { ref: 'main' }, state: 'open', merged: false, draft: false, mergeable: true }
    if (path.includes('/rules/')) return []
    if (path.includes('/branches/')) return { protection: { required_status_checks: { contexts: ['CI'] } } }
    if (path.includes('/check-runs')) return { total_count: 1, check_runs: [{ name: 'CI', head_sha: head, status: 'completed', conclusion: 'success', app: { id: 1 } }] }
    if (path.includes('/status?')) return { total_count: 0, sha: head, statuses: [] }
    throw new Error('Unexpected fixture request')
  }
  return prepareClawsonMerge(mergeSelection, mergeActor, read, () => Date.parse('2026-01-05T02:00:00Z'))
}

it('queues one Jira admin-merge handoff and lets Clawson pick up, comment and return it by card ID', async () => {
  const f = await fixture()
  const { call, sources } = await f.connect('Clawson')
  const prepare = vi.fn(mergePlan)
  const submit = () => sources.workflow.createClawsonMerge(mergeSelection, mergeActor, prepare)
  const [first, second] = await Promise.all([submit(), submit()])
  expect(first).toMatchObject({ outcome: 'saved', operation_id: mergeSelection.operation_id, card: { owner: 'Clawson', status: 'Queued', name: 'Admin merge 10 PRs across 10 repositories', due_date: '2026-01-04' } })
  expect(second).toEqual(first)
  const card = first.card as { id: string; description: string }
  const plan = await mergePlan()
  expect(card.description).toContain(plan.brief)
  expect(card.description).toContain(plan.script)
  expect(card.description).toContain('Post one comment per PR')
  const lookup = { owner: 'Clawson', statuses: ['Queued', 'In Progress'], limit: 100 }
  f.controls.staleSearch = true
  const pickedUp = await call('search_work', lookup)
  f.controls.staleSearch = false
  expect(pickedUp).toMatchObject({ total: 1, coverage: { intentions: { status: 'fresh', coverage: 'complete' } }, records: [{ card: { source: { id: card.id } } }] })
  expect(await call('get_work', { card_id: card.id })).toMatchObject({ outcome: 'available', card: { description: card.description }, comments: [] })
  const work = { card_id: card.id }
  const queuedIssue = f.issues.get('60001')!
  queuedIssue.fields[config.fields.owner] = { value: 'Firstmate' }
  expect(await call('search_work', { ...lookup, refresh: true })).toMatchObject({ total: 0, coverage: { intentions: { coverage: 'complete' } } })
  queuedIssue.fields[config.fields.owner] = { value: 'Clawson' }
  expect(await call('transition_work', { ...work, operation_id: 'begin-fixture', verb: 'Start', evidence: 'Pickup acknowledged.' })).toMatchObject({ outcome: 'saved', card: { status: 'In Progress' } })
  expect(await call('update_work', { ...work, operation_id: 'report-fixture', kind: 'jira_edit', note: 'Fixture report for the requester.' })).toMatchObject({ outcome: 'saved' })
  const issue = [...f.issues.values()].find(issue => card.id.endsWith(`:${issue.id}`))!
  f.search.indexed.set(issue.id, { ...issue.fields })
  expect(await call('update_work', { ...work, operation_id: 'return-fixture', kind: 'jira_edit', owner: 'Firstmate' })).toMatchObject({ outcome: 'saved', card: { owner: 'Firstmate' } })
  expect(await call('search_work', { ...lookup, refresh: true })).toMatchObject({ total: 0 })
  expect(await call('get_work', work)).toMatchObject({ outcome: 'available', card: { owner: 'Firstmate', status: 'In Progress' }, comments: expect.arrayContaining([
    expect.objectContaining({ body: 'Fixture report for the requester.\n\nRecorded via Tin Star (Clawson)' }),
  ]) })
  expect(await call('update_work', { ...work, operation_id: 'requester-fixture', kind: 'jira_edit', owner: 'Taylor' })).toMatchObject({ outcome: 'saved', card: { owner: 'Taylor' } })
  const { sources: restarted } = await f.connect()
  expect(await restarted.workflow.createClawsonMerge(mergeSelection, mergeActor, prepare)).toMatchObject({ outcome: 'saved', code: 'already-saved', card: { id: card.id } })
  expect(prepare).toHaveBeenCalledTimes(2)
  expect(f.requests.filter(request => request.method === 'POST' && request.path === 'issue')).toHaveLength(1)
})

it('allows unrelated Jira writes while release preflight is waiting', async () => {
  const f = await fixture()
  const { call, sources } = await f.connect()
  const unrelated = f.make('60101', 'WORK-101', config.projectId)
  f.issues.set(unrelated.id, unrelated)
  let entered!: () => void, resume!: () => void
  const enteredPreflight = new Promise<void>(resolve => { entered = resolve })
  const paused = new Promise<void>(resolve => { resume = resolve })
  const prepare = vi.fn(mergePlan).mockImplementationOnce(mergePlan).mockImplementationOnce(async () => {
    entered()
    await paused
    return mergePlan()
  })
  const handoff = sources.workflow.createClawsonMerge(mergeSelection, mergeActor, prepare)
  try {
    await enteredPreflight
    expect(await call('update_work', { kind: 'jira_edit', operation_id: 'unrelated-note',
      card_id: 'jira:sample.atlassian.net:10001:60101', note: 'Unrelated pickup acknowledged.' })).toMatchObject({ outcome: 'saved' })
  } finally { resume() }
  expect(await handoff).toMatchObject({ outcome: 'saved', card: { status: 'Queued' } })
})

it('rechecks an undispatched merge handoff and rejects changed fields before Fast-track', async () => {
  const f = await fixture()
  const { sources } = await f.connect()
  vi.spyOn(sources.jiraWork!, 'create').mockRejectedValueOnce(new Error('Interrupted before dispatch'))
  const prepare = vi.fn(mergePlan)
  expect(await sources.workflow.createClawsonMerge(mergeSelection, mergeActor, prepare)).toMatchObject({ outcome: 'partially-saved' })
  prepare.mockRejectedValueOnce(new Error('Head changed'))
  expect(await sources.workflow.createClawsonMerge(mergeSelection, mergeActor, prepare)).toMatchObject({ outcome: 'not-saved', message: 'Head changed' })
  expect(f.requests.some(request => request.method === 'POST' && request.path === 'issue')).toBe(false)
  f.controls.beforeWrite = 'change-handoff-owner'
  expect(await sources.workflow.createClawsonMerge(mergeSelection, mergeActor, prepare)).toMatchObject({ outcome: 'partially-saved', code: 'queue-unconfirmed' })
  expect(f.requests.some(request => request.method === 'POST' && request.path.endsWith('/transitions'))).toBe(false)
  expect(f.issues.get('60001')?.fields.status.name).toBe('Backlog')
})

it('rejects a blocker added during the Fast-track offer read', async () => {
  const f = await fixture()
  const { sources } = await f.connect()
  f.controls.beforeWrite = 'change-handoff-blocker'
  expect(await sources.workflow.createClawsonMerge(mergeSelection, mergeActor, mergePlan)).toMatchObject({ outcome: 'partially-saved', code: 'queue-unconfirmed' })
  expect(f.requests.some(request => request.method === 'POST' && request.path.endsWith('/transitions'))).toBe(false)
})

it.each(['issue/60101', 'issue/60101/comment'])('purges cached pickup after a direct denial on %s', async path => {
  const f = await fixture()
  const { call } = await f.connect('Clawson')
  const issue = f.make('60101', 'WORK-101', config.projectId, { status: { name: 'Queued' }, [config.fields.owner]: { value: 'Clawson' } })
  f.issues.set(issue.id, issue)
  const lookup = { owner: 'Clawson', statuses: ['Queued'] }
  expect(await call('search_work', lookup)).toMatchObject({ total: 1 })
  f.search.deniedRead = path
  expect(await call('get_work', { card_id: 'jira:sample.atlassian.net:10001:60101' })).toMatchObject({ outcome: 'unavailable' })
  expect(await call('search_work', lookup)).toMatchObject({ total: 0 })
})

it.each(['creation', 'transition'])('recovers an admin-merge handoff after losing the Jira %s response', async phase => {
  const f = await fixture()
  f.issues.set('60101', f.make('60101', 'WORK-101', config.projectId))
  f.search.pageSize = 1
  const { sources } = await f.connect()
  const prepare = vi.fn(mergePlan)
  prepare.mockRejectedValueOnce(new Error('Head changed'))
  expect(await sources.workflow.createClawsonMerge(mergeSelection, mergeActor, prepare)).toMatchObject({ outcome: 'not-saved', code: 'merge-refused' })
  expect(f.requests).toEqual([])
  if (phase === 'creation') f.controls.loseCreate = true
  else f.controls.loseEdit = true
  const uncertain = await sources.workflow.createClawsonMerge(mergeSelection, mergeActor, prepare)
  expect(uncertain).toMatchObject({ outcome: 'partially-saved' })
  expect(uncertain.card).toBeUndefined()
  prepare.mockRejectedValue(new Error('Head no longer available'))
  const { sources: restarted } = await f.connect()
  expect(await restarted.workflow.createClawsonMerge({ ...mergeSelection, targets: [mergeSelection.targets[0]!] }, mergeActor, prepare)).toMatchObject({ code: 'operation-conflict' })
  if (phase === 'creation') {
    expect(await restarted.workflow.createClawsonMerge(mergeSelection, mergeActor, prepare)).toMatchObject({ code: 'queue-unconfirmed' })
    expect(f.issues.get('60001')?.fields.status.name).toBe('Backlog')
    prepare.mockImplementation(mergePlan)
  }
  expect(await restarted.workflow.createClawsonMerge(mergeSelection, mergeActor, prepare)).toMatchObject({
    outcome: 'saved', card: { status: 'Queued', owner: 'Clawson' },
  })
  expect(f.requests.filter(request => request.method === 'POST' && request.path === 'issue')).toHaveLength(1)
  expect(f.requests.filter(request => request.method === 'POST' && request.path.endsWith('/transitions'))).toHaveLength(1)
})

it.each(['Backlog', 'Queued', 'In Progress'])('keeps a handoff unconfirmed after a lost transition with %s readback', async status => {
  const f = await fixture()
  const { sources } = await f.connect()
  if (status === 'Backlog') f.controls.beforeWrite = 'POST issue/60001/transitions'
  else f.controls.loseEdit = true
  expect(await sources.workflow.createClawsonMerge(mergeSelection, mergeActor, mergePlan)).toMatchObject({ outcome: 'partially-saved' })
  const issue = f.issues.get('60001')!
  if (status !== 'Backlog') {
    issue.fields[config.fields.owner] = { value: 'Firstmate' }
    issue.fields.status = { name: status }
  }
  const { sources: restarted } = await f.connect()
  const prepare = vi.fn(mergePlan)
  expect(await restarted.workflow.createClawsonMerge(mergeSelection, mergeActor, prepare)).toMatchObject({
    outcome: 'partially-saved', code: 'queue-unconfirmed',
  })
  expect(prepare).not.toHaveBeenCalled()
  expect(f.requests.filter(request => request.method === 'POST' && request.path.endsWith('/transitions'))).toHaveLength(1)
})

it.each(['creation', 'transition'])('retries a rate-limited handoff %s with the same operation', async phase => {
  const f = await fixture()
  const { sources } = await f.connect()
  f.search.rateLimit = phase
  expect(await sources.workflow.createClawsonMerge(mergeSelection, mergeActor, mergePlan)).toMatchObject({ outcome: 'partially-saved' })
  f.search.rateLimit = ''
  const { sources: restarted } = await f.connect()
  expect(await restarted.workflow.createClawsonMerge(mergeSelection, mergeActor, mergePlan)).toMatchObject({ outcome: 'saved', card: { status: 'Queued' } })
  expect([...f.issues.values()].filter(issue => issue.fields.project.id === config.projectId)).toHaveLength(1)
})

it('publishes Jira IDs supported by each workflow handler in Jira work mode', async () => {
  const f = await fixture()
  const { client } = await f.connect()
  const { tools } = await client.listTools()
  const ajv = addFormats(new Ajv({ strict: false }))
  const schema = tools.find(tool => tool.name === 'update_work')!.inputSchema
  const update = ajv.compile(schema)
  const rootId = schema.properties?.card_id
  expect(rootId).toBeDefined()
  const validateId = ajv.compile(rootId as object)
  const notion = 'a'.repeat(32)
  const jira = `jira:${new URL(config.url).hostname}:${config.projectId}:60001`
  const pilot = `${jiraCardPrefix}60001`
  expect(validateId(pilot)).toBe(true)
  expect(validateId(notion)).toBe(false)
  expect(validateId(jira)).toBe(true)
  expect(validateId('invalid-card-id')).toBe(false)
  const operation_id = 'schema-proof'
  const observed_at = '2026-11-23T20:00:00Z'
  for (const fields of [
    { kind: 'complete', disposition: 'Completed fixture', evidence: 'Read back fixture' },
    { kind: 'park', disposition: 'Parked fixture' },
    { kind: 'edit', note: 'Fixture note' },
    { kind: 'not_for_me', reason: 'Fixture reason' },
    { kind: 'wait', type: 'Event', id: 'fixture', dependency: 'Fixture deployment',
      unblocks_when: 'Deployment verified', follow_up_by: 'Hulk', next_check_in: observed_at },
  ]) {
    expect(update({ card_id: pilot, operation_id, ...fields }), ajv.errorsText(update.errors)).toBe(true)
    expect(update({ card_id: jira, operation_id, ...fields })).toBe(false)
    expect(update({ card_id: notion, operation_id, ...fields })).toBe(false)
  }
  for (const [name, args] of [
    ['claim_card', { operation_id }],
    ['claim_prepared_decision', { operation_id }],
    ['not_for_me', { operation_id, lease_token: 'fixture', reason: 'Fixture reason' }],
  ] as const) {
    const validate = ajv.compile(tools.find(tool => tool.name === name)!.inputSchema)
    expect(validate({ ...args, card_id: pilot }), ajv.errorsText(validate.errors)).toBe(true)
    expect(validate({ ...args, card_id: jira })).toBe(false)
    expect(validate({ ...args, card_id: notion })).toBe(false)
  }
  const context = ajv.compile(tools.find(tool => tool.name === 'get_card_context')!.inputSchema)
  expect(context({ scene_id: cloudId, card_id: jira })).toBe(false)
  expect(context({ scene_id: cloudId, card_id: pilot })).toBe(true)
  expect(context({ scene_id: cloudId, card_id: notion })).toBe(false)
  const start = ajv.compile(tools.find(tool => tool.name === 'start_work')!.inputSchema)
  const worker = { kind: 'external', system: 'ci', run_id: 'run-1', reference: 'https://example.test/run/1',
    card_id: jira, observed_at, state: 'running', evidence: 'Confirmed running fixture' }
  expect(start({ card_id: jira, operation_id, worker })).toBe(true)
  expect(start({ card_id: jira, operation_id, worker: { ...worker, card_id: pilot } })).toBe(false)
  expect(start({ card_id: pilot, operation_id, worker })).toBe(false)
  const jiraEdit = { kind: 'jira_edit', operation_id, note: 'Fixture' }
  expect(update({ ...jiraEdit, card_id: jira })).toBe(true)
  expect(update({ ...jiraEdit, card_id: jira, next_check_in: '2026-11-23' }), ajv.errorsText(update.errors)).toBe(true)
  expect(update({ ...jiraEdit, card_id: jira, next_check_in: observed_at })).toBe(false)
  expect(update({ ...jiraEdit, card_id: jira, assignee: null })).toBe(false)
  expect(update({ ...jiraEdit, card_id: notion })).toBe(false)
  const before = f.requests.length
  const rejected = await client.callTool({ name: 'update_work', arguments: { kind: 'edit', card_id: notion, operation_id, note: 'Fixture' } })
  expect(rejected.isError).toBe(true)
  expect(f.requests).toHaveLength(before)
})

it('assigns only an exact Jira display name', async () => {
  const f = await fixture()
  const { call } = await f.connect()
  const created = await call('create_work', { provider: 'jira', operation_id: 'create', name: 'Assignee fixture', owner: 'Avery' })
  const edit = (operation_id: string, assignee: string) => call('update_work',
    { kind: 'jira_edit', card_id: created.card.id, operation_id, assignee })
  const writes = () => f.requests.filter(request => request.method === 'PUT')
  expect(await edit('ambiguous', 'Robyn')).toMatchObject({ outcome: 'not-saved', code: 'invalid-work' })
  expect(await edit('missing', 'Nobody')).toMatchObject({ outcome: 'not-saved', code: 'invalid-work' })
  expect(await edit('prefix', 'Will')).toMatchObject({ outcome: 'not-saved', code: 'invalid-work' })
  expect(writes()).toHaveLength(0)
  const assigned = await edit('assign', 'William Gathright')
  expect(assigned).toMatchObject({ outcome: 'saved', card: { assignee: 'William Gathright', owner: 'Avery' } })
  expect(await edit('assign', 'William Gathright')).toMatchObject({ outcome: 'saved', code: 'already-saved' })
  const card_id = created.card.id
  const reads = await Promise.all([
    call('get_work', { card_id, details: true }),
    call('get_work', { card_id, details: false }),
  ])
  const moved = await call('transition_work', { card_id, operation_id: 'prioritize-assigned', verb: 'Prioritize' })
  const linked = await call('link_work', { card_id, operation_id: 'link-assigned', action: 'add', target_key: 'OTHER-1', type: 'Blocks', direction: 'inward' })
  expect(created.card).not.toHaveProperty('assignee_id')
  for (const result of [assigned, ...reads, moved, linked]) {
    expect(result.card).toMatchObject({ assignee: 'William Gathright' })
    expect(result.card).not.toHaveProperty('assignee_id')
  }
  expect(writes()).toHaveLength(1)
})

async function tswFixture() {
  const f = await fixture('10639')
  const home = '/fixture/fm-unrelated-basename'
  const file = join(f.root, 'snapshot.json')
  const fleet = [
    { home, label: 'fleet', snapshotFile: file }, { home: '/fixture/fm-offline', label: 'backup', snapshotFile: join(f.root, 'missing.json') },
  ]
  const sources = new ReconciliationSources({ warnings: [], fleet })
  const { call } = await f.connect(undefined, fleet)
  const { call: ownerCall } = await f.connect('owner-chatgpt', fleet)
  const create = (type: string) => call('create_work', {
    provider: 'jira', operation_id: 'create-' + type, name: `Synthetic ${type}`, description: 'Complete this workflow test.',
  })
  const publish = async (tasks: unknown[], records: unknown[] = []) => {
    await writeFile(file, JSON.stringify({ schema: 'fm-fleet-snapshot.v1', fm_home: home, generated: new Date().toISOString(),
      main_inventory: { valid: true }, tasks, backlog: { present: true, records } }))
  }
  const publishBackup = async (tasks: unknown[]) => {
    await writeFile(join(f.root, 'missing.json'), JSON.stringify({ schema: 'fm-fleet-snapshot.v1',
      fm_home: '/fixture/fm-offline', generated: new Date().toISOString(),
      main_inventory: { valid: true }, tasks, backlog: { present: true, records: [] } }))
  }
  const run = async (apply: boolean, maxCards = 5, interruptSubmit: boolean | string = false,
    timing?: { now: () => number; beforeWrite: () => void }) => runTswStatusSync(await sources.fleetSnapshot(true), {
    jira: f.jira(), stateFile: join(f.root, 'status-checkpoints.json'), apply, maxCards, now: timing?.now, audit: async entry => {
      if (entry.result === 'write-planned') timing?.beforeWrite()
      if (interruptSubmit && entry.result === 'write-planned' && entry.operationId?.slice('tsw-'.length + 64) === (typeof interruptSubmit === 'string' ? interruptSubmit : '-ready-for-review')) throw new Error('Interrupted before write')
    },
  })
  return { ...f, call, ownerCall, create, publish, publishBackup, run }
}

async function followOnFixture(successorStatus = 'To Do', predecessorStatus = 'In Progress') {
  const f = await fixture(tswProjectId)
  const home = '/fixture/follow-on-fleet'
  const snapshotFile = join(f.root, 'follow-on-snapshot.json')
  const { call, sources } = await f.connect('Fixture agent', [{ home, label: 'main', snapshotFile }])
  const make = (id: string, key: string, status: string) => {
    const issue = f.make(id, key, tswProjectId, { status: { name: status }, description: jiraText('Complete the fixture and confirm its result.'), [config.fields.owner]: { value: 'Avery' } })
    f.issues.set(id, issue)
    return issue
  }
  const predecessor = make('60100', 'TSW-100', predecessorStatus)
  const successor = make('60101', 'TSW-101', successorStatus)
  const cardId = `jira:sample.atlassian.net:${tswProjectId}:${successor.id}`
  const link = () => call('link_work', { card_id: cardId, operation_id: 'follow-on-link', action: 'add', target_key: predecessor.key, type: 'Blocks', direction: 'inward' })
  const transition = (verb: string, id: string, evidence?: string) =>
    call('transition_work', { card_id: cardId, operation_id: id, verb, evidence })
  const sync = (apply = true, audit: Parameters<typeof runTswStatusSync>[1]['audit'] = async () => {}) => runTswStatusSync([], {
    jira: f.jira(), stateFile: join(f.root, 'follow-on-checkpoint.json'), apply, maxCards: 1, audit,
  })
  const workerSync = async (jira = f.jira(), now = Date.now) => {
    const spawn_gen = `s${((Date.now() - 100) / 1000).toFixed(3)}.1`
    await writeFile(snapshotFile, JSON.stringify({ schema: 'fm-fleet-snapshot.v1', fm_home: home, generated: new Date().toISOString(),
      main_inventory: { valid: true }, tasks: [tswTask(successor.key, '', 'off', { spawn_gen })], backlog: { present: true, records: [] } }))
    return runTswStatusSync(await sources.fleetSnapshot(true), {
      jira, now, stateFile: join(f.root, 'follow-on-worker-checkpoint.json'), apply: true, maxCards: 1, audit: async () => {},
    })
  }
  const read = () => call('get_work', { card_id: cardId })
  const searchCards = async (status: string) => (await call('search_work', { owner: 'Avery', statuses: [status], refresh: true }))
    .records.find((entry: { card: { id: string } }) => entry.card.id === cardId)
  const queueWrites = () => f.requests.filter(request => request.method === 'POST' && request.path === `issue/${successor.id}/transitions`)
  let now = Date.now()
  const bridge = () => new FirstmateUpdates(sources, f.root, async () => ({ deliveryEnabled: true }), () => now)
  const advance = () => { now += 10_001 }
  return { ...f, sources, cardId, predecessor, successor, link, transition, sync, workerSync, read, searchCards, queueWrites, bridge, advance }
}

it('checks current Jira evidence for native Queue, Start and pickup while retaining the link', async () => {
  const f = await followOnFixture()
  const linked = await f.link()
  const linkId = linked.card.links[0].id
  expect(await f.transition('Queue', 'blocked')).toMatchObject({ outcome: 'not-saved', code: 'invalid-work' })
  expect((await f.read()).card).toMatchObject({ prerequisite: { state: 'blocking', status: 'In Progress' } })
  f.predecessor.fields.status.name = 'Done'
  expect(await f.transition('Queue', 'manual-queue')).toMatchObject({ outcome: 'saved', card: {
    status: 'Queued', blocker: { type: 'Jira' }, links: [expect.objectContaining({ id: linkId })],
  } })
  expect(await f.searchCards('Queued')).toBeDefined()
  expect(await f.searchCards('Queued')).not.toHaveProperty('pickup_ready')
  expect(await f.searchCards('Queued')).not.toHaveProperty('prerequisite')

  f.predecessor.fields.status.name = 'To Do'
  expect((await f.read()).card).toMatchObject({ prerequisite: { state: 'blocking', status: 'To Do' } })
  expect(await f.transition('Start', 'reopened-early', 'Exact executing fixture worker')).toMatchObject({ outcome: 'not-saved' })
  expect(f.successor.fields.status.name).toBe('Queued')
  f.predecessor.fields.status.name = 'Done'
  expect(await f.transition('Start', 'no-worker')).toMatchObject({ outcome: 'not-saved' })
  expect(await f.transition('Start', 'real-start', 'Exact executing fixture worker')).toMatchObject({ outcome: 'saved', card: { status: 'In Progress' } })
  f.predecessor.fields.status.name = 'To Do'
  await f.sync()
  expect((await f.read()).card).toMatchObject({ status: 'In Progress', prerequisite: { state: 'blocking' } })
})

it('reconciles a completion and lost Jira response through one durable pickup across restart and lost bridge acknowledgments', async () => {
  const f = await followOnFixture()
  await f.link()
  expect((await f.sync()).audits).toContainEqual(expect.objectContaining({ result: 'follow-on-withheld' }))
  expect(f.queueWrites()).toHaveLength(0)
  f.predecessor.fields.status.name = 'Done'
  expect((await f.sync(false)).audits).toContainEqual(expect.objectContaining({ result: 'follow-on-planned', transitions: ['Queue'] }))
  expect(f.queueWrites()).toHaveLength(0)
  f.controls.loseEdit = true
  f.propertyWrite.outcome = 'lost-response'
  const applied = await f.sync(true, async entry => {
    if (entry.result === 'follow-on-queued') throw new Error('Coordinator audit sink unavailable after Jira accepted Queue')
  })
  expect(applied.audits).toContainEqual(expect.objectContaining({ result: 'follow-on-read-or-write-unavailable' }))
  const result = await f.read()
  const receipt = result.card.follow_on
  expect(result.card).toMatchObject({ status: 'Queued', owner: 'Avery', blocker: { type: 'Jira' }, prerequisite: { state: 'satisfied', status: 'Done' }, follow_on: {
    operation_id: expect.any(String), predecessor_key: f.predecessor.key, link_id: result.card.links[0].id, queued_at: expect.any(String),
  } })
  const propertyPath = `issue/${f.successor.id}/properties/${followOnProperty}`
  expect(f.requests.filter(request => request.path === propertyPath).map(request => request.method)).toEqual(['PUT', 'GET'])
  expect(f.successor.properties[followOnProperty]).toMatchObject({ operation_id: receipt.operation_id })
  expect(f.history.get(f.successor.id)?.at(-1)?.historyMetadata).toMatchObject({ type: 'tinstar:follow-on', extraData: { operationId: receipt.operation_id } })
  await f.sync()
  expect(f.queueWrites()).toHaveLength(1)

  const first = f.bridge()
  await first.sweep(true)
  f.advance()
  const restarted = f.bridge()
  await restarted.sweep(true)
  const [notice] = (await restarted.bridgeWork()).pending
  expect(notice).toBeDefined()
  expect(notice!.body).toContain(receipt.operation_id)
  expect(notice!.body).toContain('"Owner":"Avery"')
  expect((await f.bridge().bridgeWork()).pending).toEqual([notice])
  f.predecessor.fields.status.name = 'To Do'
  expect((await f.bridge().bridgeWork()).pending).toEqual([])
  await restarted.sweep(true)
  f.predecessor.fields.status.name = 'Done'
  await restarted.sweep(true)
  expect((await restarted.bridgeWork()).pending).toEqual([notice])

  await restarted.ingest({ request_id: notice!.request_id, note: { schema: 'fm-inbox-note.v1', outcome: 'created', saved: true, acknowledged: false,
    id: '42', request_id: inboxRequestId(notice!.request_id), announced: true } })
  expect(await restarted.deliveryStatus(f.cardId, receipt.operation_id)).toMatchObject({ state: 'confirmed', request_id: notice!.request_id, note_id: '42' })
  expect(await f.read()).not.toHaveProperty('follow_on_pickup')
  await f.bridge().sweep(true)
  expect((await f.bridge().bridgeWork()).pending).toEqual([])

  await f.transition('Dequeue', 'owner-dequeue')
  expect((await f.sync()).audits).toContainEqual(expect.objectContaining({ result: 'follow-on-withheld', detail: expect.stringContaining('return to To Do') }))
  expect((await f.read()).card.status).toBe('To Do')
  expect(f.queueWrites()).toHaveLength(2)
})

it('honors a Dequeue for the same Done episode and queues after a later completion and Prioritize', async () => {
  const f = await followOnFixture()
  const movePredecessor = (to: string) => {
    const from = f.predecessor.fields.status.name
    f.predecessor.fields.status.name = to
    f.appendHistory(f.predecessor.id, [{ field: 'status', fromString: from, toString: to }])
  }
  await f.link()
  movePredecessor('Done')
  await f.sync()
  const first = (await f.read()).card.follow_on.operation_id

  expect(await f.transition('Dequeue', 'dequeue-first')).toMatchObject({ outcome: 'saved' })
  await f.sync()
  expect((await f.read()).card).toMatchObject({ status: 'To Do', follow_on_hold: expect.stringContaining('Done episode') })
  expect(await f.transition('Deprioritize', 'park-successor')).toMatchObject({ outcome: 'saved' })
  movePredecessor('In Progress')
  movePredecessor('Done')
  await f.sync()
  expect((await f.read()).card.status).toBe('Backlog')

  expect(await f.transition('Prioritize', 'prioritize-again')).toMatchObject({ outcome: 'saved' })
  expect((await f.read()).card.follow_on_hold).toBeNull()
  await f.sync()
  const second = (await f.read()).card
  expect(second.status).toBe('Queued')
  expect(second.follow_on.operation_id).not.toBe(first)
})

it('offers a follow-on after Jira changes its assignee and retains eligibility after another change', async () => {
  const f = await followOnFixture('To Do', 'Done')
  await f.link()
  await f.sync()
  const assign = (to: string) => {
    const from = f.successor.fields.assignee?.accountId ?? null
    f.successor.fields.assignee = { accountId: to, displayName: to }
    f.appendHistory(f.successor.id, [{ field: 'assignee', from, to }])
  }
  assign('will-account')
  const bridge = f.bridge()
  await bridge.sweep(true)
  assign('rob-a')
  f.advance()
  await bridge.sweep(true)
  assign('rob-b')
  expect((await bridge.bridgeWork()).pending).toHaveLength(1)
})

it.each(['manual', 'automatic'])('supports %s Queue with a readable Done prerequisite in another project', async mode => {
  const f = await followOnFixture('To Do', 'Done')
  f.predecessor.key = 'OTHER-100'
  f.predecessor.fields.project = { id: '10002' }
  await f.link()
  const before = f.requests.length
  if (mode === 'manual') expect(await f.transition('Queue', 'cross-project-queue')).toMatchObject({ outcome: 'saved' })
  else await f.sync()
  const requests = f.requests.slice(before)
  expect(requests.some(request => request.path === `issue/${f.predecessor.id}/changelog`)).toBe(false)
  if (mode === 'manual') {
    expect(requests.filter(request => request.path === `issue/${f.predecessor.id}`)).toEqual([
      { method: 'GET', path: `issue/${f.predecessor.id}`, fields: 'status' },
    ])
  }
  expect((await f.read()).card).toMatchObject({ status: 'Queued', prerequisite: { state: 'satisfied' } })
  expect(await f.transition('Start', 'cross-project-start', 'Exact executing fixture worker')).toMatchObject({ outcome: 'saved' })
  expect(await f.transition('Submit for Review', 'cross-project-review', 'Review evidence')).toMatchObject({ outcome: 'not-saved', code: 'invalid-work' })
})

it('preserves the native blocker for Fast-track even after the prerequisite is Done', async () => {
  const f = await followOnFixture('Backlog', 'Done')
  await f.link()
  expect(await f.transition('Fast-track', 'blocked-fast-track', 'Expedite fixture')).toMatchObject({ outcome: 'not-saved', code: 'invalid-work' })
  expect(f.queueWrites()).toHaveLength(0)
})

it('recovers an interrupted Queue after an Assignee change on a link added after Done', async () => {
  const f = await followOnFixture('To Do', 'Done')
  await f.sync()
  expect(f.queueWrites()).toHaveLength(0)
  await f.link()
  f.controls.beforeWrite = `POST issue/${f.successor.id}/transitions`
  expect((await f.sync()).audits).toContainEqual(expect.objectContaining({ result: 'follow-on-unconfirmed' }))
  const receipt = f.successor.properties[followOnProperty] as { operation_id: string }
  expect(receipt).toMatchObject({ operation_id: expect.any(String) })
  const assignee = 'will-account'
  const previousAssignee = f.successor.fields.assignee?.accountId ?? null
  f.successor.fields.assignee = { accountId: assignee, displayName: assignee }
  f.appendHistory(f.successor.id, [{ field: 'assignee', from: previousAssignee, to: assignee }], 'owner-account')
  const prepared = (await f.read()).card
  expect(prepared).toMatchObject({ status: 'To Do', follow_on_hold: null })
  expect(prepared).not.toHaveProperty('follow_on')
  expect((await f.sync()).audits).toContainEqual(expect.objectContaining({ result: 'follow-on-queued', operationId: receipt.operation_id }))
  expect((await f.read()).card).toMatchObject({ status: 'Queued', follow_on: { operation_id: receipt.operation_id } })
  expect(f.successor.properties[followOnProperty]).toEqual(receipt)
  expect(f.requests.filter(request => request.method === 'PUT' && request.path.endsWith(followOnProperty))).toHaveLength(1)
  await f.sync()
  expect(f.queueWrites()).toHaveLength(2)
  const history = f.history.get(f.successor.id)
  expect(history).toHaveLength(2)
  expect(history?.at(-1)).toMatchObject({
    items: [expect.objectContaining({ fieldId: 'status', fromString: 'To Do', toString: 'Queued' })],
    historyMetadata: { extraData: { operationId: receipt.operation_id } },
  })
  const bridge = f.bridge()
  await bridge.sweep(true)
  f.advance()
  await bridge.sweep(true)
  const { pending } = await bridge.bridgeWork()
  expect(pending).toHaveLength(1)
  expect(pending[0]!.body).toContain(receipt.operation_id)
})

it('leaves the successor To Do when Jira does not confirm the prepared receipt', async () => {
  const f = await followOnFixture('To Do', 'Done')
  await f.link()
  f.propertyWrite.outcome = 'ignored'
  expect((await f.sync()).audits).toContainEqual(expect.objectContaining({ result: 'follow-on-unconfirmed' }))
  expect((await f.read()).card.status).toBe('To Do')
  expect(f.queueWrites()).toHaveLength(0)
  f.propertyWrite.outcome = undefined
  expect((await f.sync()).audits).toContainEqual(expect.objectContaining({ result: 'follow-on-queued' }))
  expect(f.queueWrites()).toHaveLength(1)
})

it('preserves a manual Queue and Dequeue after an interrupted automatic attempt', async () => {
  const f = await followOnFixture('To Do', 'Done')
  await f.link()
  f.controls.beforeWrite = `POST issue/${f.successor.id}/transitions`
  expect((await f.sync()).audits).toContainEqual(expect.objectContaining({ result: 'follow-on-unconfirmed' }))
  const manual = await f.transition('Queue', 'manual-queue-after-interruption')
  expect(manual).toMatchObject({ outcome: 'saved' })
  expect(manual.card).not.toHaveProperty('follow_on')
  expect((await f.read()).card).not.toHaveProperty('follow_on')
  const bridge = f.bridge()
  await bridge.sweep(true)
  f.advance()
  await bridge.sweep(true)
  expect((await bridge.bridgeWork()).pending).toEqual([])
  expect(await f.transition('Dequeue', 'manual-dequeue-after-interruption')).toMatchObject({ outcome: 'saved' })
  expect((await f.sync()).audits).toContainEqual(expect.objectContaining({
    result: 'follow-on-withheld', detail: expect.stringContaining('status or Owner changed'),
  }))
  expect((await f.read()).card).toMatchObject({ status: 'To Do', follow_on_hold: expect.stringContaining('status or Owner changed') })
  expect(f.queueWrites()).toHaveLength(3)
})

it('leaves room for an eligible successor after a definitive Queue rejection', async () => {
  const f = await followOnFixture('To Do', 'Done')
  await f.link()
  const next = f.make('60102', 'TSW-102', tswProjectId, structuredClone(f.successor.fields))
  f.issues.set(next.id, next)
  f.links.set('121212', { type: types[0]!, inwardIssue: f.predecessor.id, outwardIssue: next.id })
  f.controls.refuseTransitionFor = f.successor.id

  expect((await f.sync()).audits).toEqual(expect.arrayContaining([
    expect.objectContaining({ cardId: f.successor.key, result: 'follow-on-rejected' }),
    expect.objectContaining({ cardId: next.key, result: 'follow-on-queued' }),
  ]))
  expect(f.successor.fields.status.name).toBe('To Do')
  expect(next.fields.status.name).toBe('Queued')
})

it('starts a follow-on when current worker activity matches its automatic Queue cycle', async () => {
  const f = await followOnFixture('To Do', 'Done')
  await f.link()
  await f.sync()
  await f.workerSync()
  expect(f.successor.fields.status.name).toBe('In Progress')
})

it('withholds Start when worker evidence expires during final pickup verification', async () => {
  const f = await followOnFixture('To Do', 'Done')
  await f.link()
  await f.sync()
  const jira = f.jira()
  const verify = jira.followOnPickup.bind(jira)
  let verifications = 0
  let now = Date.now()
  vi.spyOn(jira, 'followOnPickup').mockImplementation(async (...args) => {
    const pickup = await verify(...args)
    if (++verifications === 2) now += 10 * 60_000
    return pickup
  })

  expect((await f.workerSync(jira, () => now)).audits).toContainEqual(expect.objectContaining({ result: 'start-worker-evidence-missing' }))
  expect(verifications).toBe(2)
  expect(f.successor.fields.status.name).toBe('Queued')
  expect(f.queueWrites()).toHaveLength(1)
})

it.each([
  ['issue/60101', 403],
  ['issue/60101/changelog', 403],
  ['issue/60101', 404],
  ['issue/60101/changelog', 404],
] as const)('withholds only the affected pickup when %s returns %i', async (path, status) => {
  const f = await followOnFixture('To Do', 'Done')
  await f.link()
  await f.sync()
  const bridge = f.bridge()
  await bridge.sweep(true)
  f.advance()
  await bridge.sweep(true)
  expect((await bridge.bridgeWork()).pending).toHaveLength(1)

  const jira = f.sources.jiraWork!
  const scoped = jira.observationFor({ owner: 'Avery', statuses: ['Queued'] })
  const projectBefore = await jira.observation.get()
  const scopedBefore = await scoped.get()
  expect(projectBefore.coverage).toBe('complete')
  expect(scopedBefore.coverage).toBe('complete')

  f.search.deniedRead = path
  f.search.deniedReadStatus = status
  const warning = vi.spyOn(log, 'warn').mockImplementation(() => {})
  try {
    expect((await bridge.bridgeWork()).pending).toEqual([])
    expect(warning).toHaveBeenCalledWith('workflow', 'Jira follow-on pickup evidence is unavailable', { cardId: f.cardId })
    f.controls.rejectSearch = true
    expect(await jira.observation.get()).toEqual(projectBefore)
    expect(await scoped.get()).toEqual(scopedBefore)
  } finally {
    warning.mockRestore()
  }
})

it('retires an offered follow-on when an owner starts a different Queue cycle before delivery', async () => {
  const f = await followOnFixture('To Do', 'Done')
  await f.link()
  await f.sync()
  const bridge = f.bridge()
  await bridge.sweep(true)
  f.advance()
  await bridge.sweep(true)
  expect((await bridge.bridgeWork()).pending).toHaveLength(1)

  expect(await f.transition('Dequeue', 'owner-dequeue')).toMatchObject({ outcome: 'saved' })
  expect(await f.transition('Queue', 'manual-requeue')).toMatchObject({ outcome: 'saved' })
  expect((await f.bridge().bridgeWork()).pending).toEqual([])
  await f.bridge().sweep(true)
  expect((await f.bridge().bridgeWork()).pending).toEqual([])
  const { card } = await f.read()
  expect(card).toMatchObject({ status: 'Queued', prerequisite: { state: 'satisfied' } })
  expect(card).not.toHaveProperty('follow_on')
  expect((await f.workerSync()).audits).toContainEqual(expect.objectContaining({ result: 'preserve-current-blocker' }))
  expect(f.successor.fields.status.name).toBe('Queued')
  expect(f.queueWrites()).toHaveLength(3)
})

it.each(['Backlog', 'Decision', 'Waiting For', 'Canceled', 'In Progress', 'Queued'])('leaves an owner-directed %s successor alone', async status => {
  const f = await followOnFixture(status, 'Done')
  await f.link()
  await f.sync()
  expect(f.queueWrites()).toHaveLength(0)
  expect((await f.read()).card.status).toBe(status)
})

it.each(['canceled', 'unavailable', 'multiple', 'external', 'decision', 'owner-edited', 'scope-edited', 'new-blocker'])('withholds automatic Queue on %s evidence', async scenario => {
  const f = await followOnFixture('To Do', 'Done')
  await f.link()
  const { blockerType, blockerTarget, blockerCondition, decisions } = config.fields
  if (scenario === 'canceled') {
    f.search.indexed.set(f.predecessor.id, structuredClone(f.predecessor.fields))
    f.predecessor.fields.status.name = 'Canceled'
  }
  if (scenario === 'unavailable') f.search.deniedRead = `issue/${f.predecessor.id}`
  if (scenario === 'multiple') {
    const second = f.make('60102', 'TSW-102', tswProjectId, { status: { name: 'Done' } })
    f.issues.set(second.id, second)
    f.links.set('121212', { type: types[0]!, inwardIssue: second.id, outwardIssue: f.successor.id })
  }
  if (scenario === 'external') Object.assign(f.successor.fields, {
    [blockerType]: { value: 'Actor' }, [blockerTarget]: 'Taylor', [blockerCondition]: jiraText('Review the fixture.'),
  })
  if (scenario === 'decision') f.successor.fields[decisions] = jiraText('D1 [Open]: Proceed?')
  if (scenario === 'owner-edited') f.controls.beforeWrite = 'change-handoff-owner'
  if (scenario === 'scope-edited') f.controls.beforeWrite = 'change-queue-scope'
  if (scenario === 'new-blocker') f.controls.beforeWrite = 'change-handoff-blocker'
  expect((await f.sync()).audits).toContainEqual(expect.objectContaining({ result: 'follow-on-withheld', detail: expect.any(String) }))
  expect(f.queueWrites()).toHaveLength(0)
  expect((await f.read()).card.status).toBe('To Do')
})

const fixturePull = 'https://github.com/fixture/project/pull/123'
const fixtureHead = 'a'.repeat(40)
const fixtureMerge = 'b'.repeat(40)
const tswTask = (key: string, detail = '', yolo = 'off', overrides: Record<string, unknown> = {}) => ({
  id: 'task-' + key, kind: 'crewmate', spawn_gen: 'attempt-1', yolo, endpoint: { exists: true },
  current_state: { state: detail ? 'done' : 'working', detail, freshness: 'fresh' },
  backlog: { id: 'task-' + key, body_lines: [`card: ${key}`] },
  pr: { url: detail ? fixturePull : null, head: fixtureHead },
  hints: { last_event_text: detail && yolo === 'off' ? `done: PR ${fixturePull} checks green at head ${fixtureHead}` : '' },
  ...overrides,
})

it.each(['status log', 'declared pause'])('queues an answered Decision with only %s evidence', async evidence => {
  const f = await tswFixture()
  const { card: { id: card_id, key } } = await f.create(evidence)
  const issue = f.issues.get('60001')!
  issue.fields.status = { name: 'Decision' }
  issue.fields[config.fields.owner] = { value: 'Avery' }
  issue.fields[config.fields.decisions] = jiraText('D1 [Answered]: Use the sample?\n  Answer: Yes.')
  const until = new Date(Date.now() + 15 * 60_000).toISOString().slice(0, 16) + 'Z'
  await f.publish([tswTask(key, '', 'off', evidence === 'declared pause' ? {
    harness: 'codex',
    codex: { turn_open: false, observed_at: new Date().toISOString() },
    paths: { status_log: { last_event: { state: 'paused' } } },
    current_state: { state: 'unknown', source: 'pane', freshness: 'fresh' },
    hints: { last_event_text: `paused [at=${Math.floor(Date.now() / 1000)}]: running tests until ${until}` },
  } : {
    current_state: { state: 'working', source: 'status-log', freshness: 'fresh' },
  })])
  const report = await f.call('get_worker_link_report', {})
  expect(report.homes.flatMap((home: { tiers: Record<string, unknown[]> }) => home.tiers['already confirmed'] ?? []))
    .toContainEqual(expect.objectContaining({ task_id: `task-${key}`, cardIds: [card_id] }))
  expect(await f.call('transition_work', {
    card_id, operation_id: 'answer-worker-evidence', verb: 'Answer Decision', to: 'In Progress', evidence: 'The sample was approved.',
  })).toMatchObject({ outcome: 'saved', card: { status: 'Queued' } })
})

it.each([
  { owner: 'Firstmate', outside: false, competitor: false },
  { owner: 'Hulk', outside: false, competitor: false },
  { owner: 'Firstmate cmsh', outside: false, competitor: false },
  { owner: 'Avery', outside: true, competitor: false },
  { owner: 'Avery', outside: true, competitor: true },
])('reports a live TSW dispatch with owner $owner before indexing (partial competitor: $competitor)', async ({ owner, outside, competitor }) => {
  const f = await fixture(tswProjectId)
  const key = 'TSW-987654321', id = '987654321', home = '/fixture/crew'
  f.issues.set(id, f.make(id, key, tswProjectId, { status: { name: 'In Progress' }, [config.fields.owner]: { value: owner } }))
  const unrelated = '987654322'
  f.issues.set(unrelated, f.make(unrelated, `TSW-${unrelated}`, tswProjectId, { status: { name: 'To Do' }, [config.fields.owner]: { value: 'Firstmate' } }))
  const file = join(f.root, 'worker-link-snapshot.json')
  await writeFile(file, JSON.stringify({ schema: 'fm-fleet-snapshot.v1', fm_home: home, generated: new Date().toISOString(),
    main_inventory: { valid: true }, tasks: [tswTask(key, '', 'off', { current_state: { state: 'working', source: 'pane', freshness: 'fresh' } })], backlog: { present: true, records: [] } }))
  const { call } = await f.connect('Fixture agent', [{ home, snapshotFile: file }])
  f.controls.staleSearch = true
  f.controls.rejectSearch = outside
  f.requests.length = 0
  const report = await call('get_worker_link_report', {})
  expect(f.requests.filter(({ path }) => path !== 'search/jql').map(({ path }) => path)).toEqual([`issue/${key}`, `issue/${id}`, `issue/${id}`])
  expect(report.homes[0].tiers['already confirmed']).toMatchObject([{ task_id: `task-${key}`, cardIds: [expect.stringMatching(new RegExp(`:${id}$`))] }])
  expect(report.findings).not.toContainEqual(expect.objectContaining({ detector: 'invalid-dispatch-card' }))
  expect(report.findings).not.toContainEqual(expect.objectContaining({ detector: 'historical-link' }))
  expect(report.findings.some((finding: { detector: string }) => finding.detector === 'outside-coverage')).toBe(outside)
  expect(report.merges).toEqual([])
  expect(JSON.stringify(report)).not.toContain(unrelated)
  if (outside) {
    const issue = f.issues.get(id)!
    issue.fields.status = { name: 'Decision' }
    issue.fields.description = jiraText('Process the sample and verify the result.')
    issue.fields[config.fields.decisions] = jiraText('D1 [Answered]: Proceed?\nAnswer: Yes.')
    let answer = call
    if (competitor) {
      const otherHome = '/fixture/other-crew'
      const otherFile = join(f.root, 'other-worker-link-snapshot.json')
      await writeFile(otherFile, JSON.stringify({
        schema: 'fm-fleet-snapshot.v1', fm_home: otherHome, generated: new Date().toISOString(),
        main_inventory: { valid: false }, tasks: [tswTask(key)], backlog: { present: true, records: [] },
      }))
      answer = (await f.connect('Fixture agent', [{ home, snapshotFile: file }, { home: otherHome, snapshotFile: otherFile }])).call
    }
    const resumed = await answer('transition_work', {
      card_id: `jira:${new URL(config.url).hostname}:${tswProjectId}:${id}`,
      operation_id: 'resume-exact-dispatch', verb: 'Answer Decision', to: 'In Progress', evidence: 'Proceed.',
    })
    expect(resumed, JSON.stringify(resumed)).toMatchObject({ outcome: 'saved', card: { status: competitor ? 'Queued' : 'In Progress' } })
  }
})

it('resolves a standalone backlog wait alongside a different live dispatch in search_work', async () => {
  const f = await tswFixture()
  const live = await f.create('live')
  const waiting = await f.create('waiting')
  for (const issue of f.issues.values()) {
    issue.fields.status = { name: 'In Progress' }
    issue.fields[config.fields.owner] = { value: 'Firstmate' }
  }
  await f.publish([tswTask(live.card.key)], [{ id: 'queued', state: 'queued', body_lines: [`card: ${waiting.card.key}`] }])
  const result = await f.call('search_work', { refresh: true })
  expect(result.records).toContainEqual(expect.objectContaining({
    card: expect.objectContaining({ id: waiting.card.id, expectation: 'expected-now' }),
    findings: expect.arrayContaining([expect.objectContaining({ kind: 'legitimate-wait-planned' })]),
  }))
})

it('looks up only current-task and named in-flight cards on a board read', async () => {
  const f = await tswFixture()
  const live = await f.create('live')
  const orphan = await f.create('orphan')
  for (const issue of f.issues.values()) {
    issue.fields.status = { name: 'In Progress' }
    issue.fields[config.fields.owner] = { value: 'Firstmate' }
  }
  const queued = Array.from({ length: 50 }, (_, i) => ({ id: `queued-${i}`, state: 'queued', body_lines: [`card: TSW-${91000 + i}`] }))
  const finished = Array.from({ length: 50 }, (_, i) => ({ id: `finished-${i}`, state: 'done', body_lines: [`card: TSW-${92000 + i}`] }))
  await writeFile(join(f.root, 'snapshot.json'), JSON.stringify({
    schema: 'fm-fleet-snapshot.v1', fm_home: '/fixture/fm-unrelated-basename', generated: new Date().toISOString(),
    main_inventory: { valid: false, reason: 'in-flight backlog item has no child metadata', orphan_in_flight: ['orphan-task', 'queued-0'] },
    tasks: [tswTask(live.card.key)],
    backlog: { present: true, records: [
      { id: 'task-' + live.card.key, state: 'in_flight', body_lines: [`card: ${live.card.key}`] },
      { id: 'orphan-task', state: 'in_flight', body_lines: [`card: ${orphan.card.key}`] },
      ...queued, ...finished,
    ] },
  }))
  const before = f.requests.length
  await f.call('search_work', { refresh: true })
  const lookedUp = [...new Set(f.requests.slice(before)
    .filter(request => request.method === 'GET' && /^issue\/TSW-/.test(request.path))
    .map(request => request.path.slice('issue/'.length)))]
  expect(lookedUp.sort()).toEqual([live.card.key, orphan.card.key].sort())
})

it('links a running worker from a remote backlog record and leaves undeclared work unlinked', async () => {
  const f = await fixture(tswProjectId)
  const key = 'TSW-70001', id = '987654321', home = '/fixture/remote-crew'
  const unlinkedKey = 'TSW-70002', unlinkedId = '987654322'
  f.issues.set(id, f.make(id, key, tswProjectId, { status: { name: 'In Progress' }, [config.fields.owner]: { value: 'Firstmate' } }))
  f.issues.set(unlinkedId, f.make(unlinkedId, unlinkedKey, tswProjectId, { status: { name: 'In Progress' }, [config.fields.owner]: { value: 'Firstmate' } }))
  const file = join(f.root, 'remote-snapshot.json')
  const worker = (taskId: string) => ({
    id: taskId, kind: 'crewmate', spawn_gen: 'attempt-1', endpoint: { exists: true },
    current_state: { state: 'working', source: 'run-step', freshness: 'fresh' }, backlog: { id: taskId, state: 'in_flight' },
  })
  await writeFile(file, JSON.stringify({ schema: 'fm-fleet-snapshot.v1', fm_home: home, generated: new Date().toISOString(),
    main_inventory: { valid: true }, tasks: [worker('linked-worker'), worker('independent-worker')],
    backlog: { present: true, records: [
      { id: 'linked-worker', state: 'in_flight', body_lines: [`card: ${key}`, 'Fixture note'] },
      { id: 'independent-worker', state: 'in_flight', body_lines: ['Independent fixture note'] },
    ] } }))
  const { call } = await f.connect('Fixture agent', [{ home, machine: 'remote-fixture', snapshotFile: file }])
  const cardId = `jira:${new URL(config.url).hostname}:${tswProjectId}:${id}`
  const report = await call('get_worker_link_report', {})
  expect(report.homes[0].tiers['already confirmed']).toMatchObject([
    { task_id: 'linked-worker', cardIds: [cardId], sources: ['backlog.body_lines'] },
  ])
  expect(report.findings.filter((finding: { cardIds: string[] }) => finding.cardIds.includes(cardId))).toMatchObject([
    { detector: 'confirmed-link', homeIds: [home] },
  ])
  f.search.indexedKeys.set(id, unlinkedKey)
  const result = await call('search_work', { query: key })
  expect(result.records).toMatchObject([{ card: { id: cardId }, health: { workerCount: 1, running: 1 } }])
  const unlinked = await call('search_work', { query: unlinkedKey })
  expect(unlinked.records).toMatchObject([{ links: [], health: { workerCount: 0, running: 0 } }])
  const target = f.issues.get(id)!
  target.fields.status = { name: 'Decision' }
  target.fields[config.fields.decisions] = jiraText('D1 [Open]: Continue with the sample?')
  f.search.indexed.set(id, { ...target.fields })
  target.fields.updated = new Date().toISOString()
  target.fields.summary = 'Updated sample'
  const decisions = await call('search_work', { statuses: ['Decision'], refresh: true })
  expect(decisions.records).toMatchObject([{ card: { id: cardId, source: { properties: {
    Name: { value: 'Updated sample' }, 'Decision Questions': { value: 'Continue with the sample?' }, 'Decision Question IDs': { value: '["D1"]' },
  } } } }])

})

it('blocks both card keys in conflicting dispatch copies even with separate live candidates', async () => {
  const f = await tswFixture()
  await f.create('first')
  await f.create('second')
  const candidates = [tswTask('TSW-1'), tswTask('TSW-2')]
  const conflicting = tswTask('TSW-1', '', 'off', {
    id: 'conflict', backlog: { id: 'conflict', body_lines: ['card: TSW-1'] },
  })
  await f.publish([...candidates, conflicting], [{ id: 'conflict', body_lines: ['card: TSW-2'] }])
  const blocked = await f.run(true)
  expect(blocked.plans).toEqual([])
  expect(blocked.audits.filter(entry => entry.result === 'conflicting-card-declarations').map(entry => entry.cardId))
    .toEqual(['TSW-1', 'TSW-2'])
  expect(f.issues.get('60001')!.fields.status.name).toBe('Backlog')
  expect(f.issues.get('60002')!.fields.status.name).toBe('Backlog')
  await f.publish(candidates)
  expect(await f.run(true)).toMatchObject({ stopped: false })
  expect(f.issues.get('60001')!.fields.status.name).toBe('In Progress')
  expect(f.issues.get('60002')!.fields.status.name).toBe('In Progress')
})

it('does not request review for an open PR without checks-green evidence', async () => {
  const f = await tswFixture()
  await f.create('open PR')
  await f.publish([tswTask('TSW-1', 'run passed: PR open', 'off', {
    hints: { last_event_text: 'done [at=1]: PR open' },
  })])
  const result = await f.run(true)
  expect(result.plans).toEqual([])
  expect(result.audits).toContainEqual(expect.objectContaining({ result: 'review-head-unverified' }))
  const issue = f.issues.get('60001')!
  expect(issue.fields.status.name).toBe('Backlog')
  expect(issue.comments).toEqual([])
})

it('walks TSW from Backlog through review and owner-driven release, preserving idempotence', async () => {
  const f = await tswFixture()
  await f.create('delivery')
  await f.publish([tswTask('TSW-1'), tswTask('OTHER-1')])
  const dry = await f.run(false)
  expect(dry.plans).toMatchObject([{ event: { target: 'In Progress', actor: 'Firstmate fleet' }, from: 'Backlog',
    steps: [{ owner: 'Firstmate fleet' }, { verb: 'Fast-track' }, { verb: 'Start' }] }])
  expect(dry.audits).toContainEqual(expect.objectContaining({ home: '/fixture/fm-offline', result: 'snapshot-unknown-unknown' }))
  expect(f.issues.get('60001')!.fields.status.name).toBe('Backlog')
  expect(await f.run(true)).toMatchObject({ stopped: false })
  expect(await f.run(true)).toMatchObject({ plans: [] })
  const issue = f.issues.get('60001')!
  expect(issue.fields.status.name).toBe('In Progress')

  const green = 'checks green: PR ready for review'
  await f.publish([tswTask('TSW-1', 'Checks green: PR ready for review')])
  expect(await f.run(true)).toMatchObject({ plans: [] })
  expect(issue.fields.status.name).toBe('In Progress')
  await f.publish([tswTask('TSW-1', green, 'on')])
  expect(await f.run(true)).toMatchObject({ plans: [] })
  expect(issue.fields.assignee).toBeNull()
  const head = 'a'.repeat(40)
  await f.publish([tswTask('TSW-1', green, 'off', {
    pr: { url: fixturePull, head },
    hints: { last_event_text: 'done [at=1]: checks green' },
  })])
  // Lose an edit response after Jira has committed it. A new adapter instance
  // reconciles the saved operation and submits once, without adding a duplicate note.
  f.controls.loseEdit = true
  expect(await f.run(true)).toMatchObject({ stopped: true })
  expect(await f.run(true)).toMatchObject({ stopped: false })
  expect(issue.fields.status.name).toBe('Ready for Review')
  expect(issue.fields.assignee.displayName).toBe('William Gathright')
  const mergeNotes = issue.comments.map(comment => adfText(comment.body)).filter(note => note.startsWith('Will: merge'))
  expect(mergeNotes).toHaveLength(1)
  expect(mergeNotes[0]?.split('\n')[0]).toBe(`Will: merge ${fixturePull} head ${head}`)
  expect(mergeNotes[0]).toContain('Recorded via Tin Star (Firstmate fleet)')

  await f.publish([], [{ id: 'task-TSW-1', body_lines: ['card: TSW-1'], completion: { verb: 'merged' }, pr_url: fixturePull }])
  expect(await f.run(true)).toMatchObject({ plans: [] })
  expect(issue.fields.status.name).toBe('Ready for Review')
  const { id: card_id } = await f.jira().readTswCard('TSW-1')
  expect(await f.ownerCall('transition_work', { card_id, operation_id: 'owner-release', verb: 'Accept Review',
    evidence: 'The owner accepted the DEV fixture result.' })).toMatchObject({ card: { status: 'Waiting for Prod Release' } })
  expect(await f.call('transition_work', { card_id, operation_id: 'owner-deployed', verb: 'Deployed',
    required_revision: fixtureMerge, live_revision: fixtureMerge, evidence: 'The fixture revision is live.' }))
    .toMatchObject({ card: { status: 'Verify in Prod' } })
  expect(await f.call('transition_work', { card_id, operation_id: 'owner-verified', verb: 'Verify Passed',
    evidence: 'The production fixture passed.' })).toMatchObject({ card: { status: 'Done' } })
  expect(f.requests.some(request => request.path.includes('OTHER-1') || request.path.includes('70001'))).toBe(false)
})

it.each(['late publisher', 'new head', 'new head after submit', 'publisher after submit', 'deleted note'] as const)('reconciles append-only review notes for %s', async scenario => {
  const f = await tswFixture()
  await f.create('delivery')
  await f.publish([tswTask('TSW-1')])
  await f.run(true)
  const original = 'a'.repeat(40), next = 'b'.repeat(40)
  const ready = (head: string) => tswTask('TSW-1', 'checks green: PR ready for review', 'off', {
    pr: { url: fixturePull, head }, hints: { last_event_text: `done: PR ${fixturePull} checks green at head ${head}` },
  })
  await f.publish([ready(original)])
  const submitted = scenario.endsWith('after submit')
  const replacement = scenario.startsWith('new head')
  expect(await f.run(true, 5, !submitted)).toMatchObject({ stopped: !submitted })
  const issue = f.issues.get('60001')!
  const mergeNotes = () => issue.comments.filter(comment => adfText(comment.body).startsWith('Will: merge'))
  expect(issue.fields.status.name).toBe(submitted ? 'Ready for Review' : 'In Progress')
  expect(mergeNotes()).toHaveLength(1)
  const id = mergeNotes()[0].id
  if (scenario === 'deleted note') {
    issue.comments.splice(issue.comments.indexOf(mergeNotes()[0]), 1)
    const result = await f.run(true)
    expect(result.audits).toContainEqual(expect.objectContaining({ result: 'review-note-needs-attention' }))
    expect(issue.fields.status.name).toBe('In Progress')
    expect(mergeNotes()).toHaveLength(0)
    return
  }
  if (replacement) await f.publish([ready(next)])
  else {
    await f.publishBackup([ready(original)])
    if (submitted) await f.publish([])
  }
  const result = await f.run(true)
  expect(result).toMatchObject({ stopped: false })
  if (submitted && replacement) {
    expect(result.plans[0]?.steps).toEqual([expect.objectContaining({ kind: 'jira_edit' })])
    expect(result.plans[0]?.steps?.[0]).not.toHaveProperty('assignee')
  }
  expect(issue.fields.status.name).toBe('Ready for Review')
  expect(mergeNotes()).toHaveLength(replacement ? 2 : 1)
  expect(mergeNotes()[0].id).toBe(id)
  expect(adfText(mergeNotes()[0].body)).toContain('Recorded via Tin Star (Firstmate fleet)')
  if (replacement) {
    expect(adfText(mergeNotes()[1].body).split('\n')[0]).toBe(`Will: merge ${fixturePull} head ${next}`)
    issue.comments.push({ id: '99', body: jiraText(`Will: merge ${fixturePull} head ${original}`), created: new Date().toISOString(),
      author: { accountId: 'fixture-mate' } })
    const jira = f.jira()
    const read = await jira.ownerRequests.get(true)
    expect(selectJiraMergeRequests(read).get('fixture/project#123')?.merge).toMatchObject({ head: next, coordinator: true })
    const { id: cardId } = await jira.readTswCard('TSW-1')
    expect(await jira.tswReviewNote(cardId, fixturePull)).toMatchObject({ current: next })
    const distinct = 'c'.repeat(40)
    issue.comments.push({ id: '100', body: jiraText(`Will: merge ${fixturePull} head ${distinct}`), created: new Date().toISOString(),
      author: { accountId: 'fixture-reviewer' } })
    const withDistinct = await f.jira().ownerRequests.get(true)
    expect(selectJiraMergeRequests(withDistinct).get('fixture/project#123')?.merge).toMatchObject({ head: distinct, coordinator: false })
    expect(await jira.tswReviewNote(cardId, fixturePull)).toMatchObject({ interveningInstruction: true })
  }
  expect(issue.comments.filter(comment => adfText(comment.body).startsWith('Submit for Review via Tin Star'))).toHaveLength(1)
})

it('appends a verified head to an in-review ticket with a legacy coordinator note', async () => {
  const f = await tswFixture()
  await f.create('legacy review')
  const issue = f.issues.get('60001')!
  issue.fields.status = { name: 'Ready for Review' }
  issue.fields.assignee = { displayName: 'William Gathright', accountId: 'will-account' }
  const legacyNote = jiraText(`Will: merge ${fixturePull}\nOperation: tsw-${'0'.repeat(64)}-edit-review\n\nRecorded via Tin Star (Firstmate fleet)`)
  issue.comments.push({ id: '1', body: legacyNote, created: jiraNow(), author: { accountId: 'fixture-service' } })
  await f.publish([tswTask('TSW-1', 'checks green: PR ready for review')])
  const result = await f.run(true)
  expect(result).toMatchObject({ stopped: false })
  expect(result.plans[0]?.steps).toEqual([expect.objectContaining({ kind: 'jira_edit' })])
  expect(result.plans[0]?.steps?.[0]).not.toHaveProperty('assignee')
  expect(issue.comments).toHaveLength(2)
  expect(issue.comments[0].body).toEqual(legacyNote)
  expect(adfText(issue.comments[1].body)).toContain(`Will: merge ${fixturePull} head ${fixtureHead}`)
  expect(adfText(issue.comments[1].body)).toContain('Recorded via Tin Star (Firstmate fleet)')
  expect(issue.fields.status.name).toBe('Ready for Review')
  expect(issue.fields.assignee.accountId).toBe('will-account')
  expect(await f.run(true)).toMatchObject({ plans: [] })
  expect(issue.comments).toHaveLength(2)
})

it('blocks review without overwriting an owner assignee', async () => {
  const f = await tswFixture()
  await f.create('owner protection')
  await f.publish([tswTask('TSW-1')])
  await f.run(true)
  const issue = f.issues.get('60001')!
  issue.fields.assignee = { displayName: 'Project Owner', accountId: 'owner-account' }
  f.appendHistory(issue.id, [{ fieldId: 'assignee', from: null, to: 'owner-account' }])
  await f.publish([tswTask('TSW-1', 'checks green: PR held for merge')])
  expect(await f.run(true)).toMatchObject({ stopped: false, plans: [], audits: expect.arrayContaining([
    expect.objectContaining({ result: 'reviewer-blocked' }),
  ]) })
  expect(issue.fields.status.name).toBe('In Progress')
  expect(issue.fields.assignee.accountId).toBe('owner-account')
})

it('preserves the owner’s Reject Review until First Mate supplies a new event', async () => {
  const f = await tswFixture()
  await f.create('Reject Review')
  const detail = 'checks green: PR ready for review'
  await f.publish([tswTask('TSW-1')])
  await f.run(true)
  await f.publish([tswTask('TSW-1', detail)])
  await f.run(true)
  const issue = f.issues.get('60001')!
  expect(issue.fields.status.name).toBe('Ready for Review')
  f.appendHistory(issue.id, [{ fieldId: 'status', fromString: 'Ready for Review', toString: 'Queued' }], 'owner-account')
  issue.fields.status = { name: 'Queued' }
  for (const apply of [false, true, true]) {
    expect(await f.run(apply)).toMatchObject({ plans: [], stopped: false })
    expect(issue.fields.status.name).toBe('Queued')
  }
  const nextHead = 'b'.repeat(40)
  await f.publish([tswTask('TSW-1', '', 'off', { spawn_gen: 'attempt-2' })])
  expect(await f.run(true)).toMatchObject({ stopped: false })
  await f.publish([tswTask('TSW-1', detail, 'off', {
    spawn_gen: 'attempt-2',
    pr: { url: fixturePull, head: nextHead }, hints: { last_event_text: `done: PR ${fixturePull} checks green at head ${nextHead}` },
  })])
  expect(await f.run(true)).toMatchObject({ stopped: false })
  expect(issue.fields.status.name).toBe('Ready for Review')
})

it('preserves Reject Review made via the shared Jira service account', async () => {
  const f = await tswFixture()
  await f.create('MCP Reject Review')
  await f.publish([tswTask('TSW-1')])
  await f.run(true)
  await f.publish([tswTask('TSW-1', 'checks green: PR ready for review')])
  await f.run(true)
  const card = await f.jira().readTswCard('TSW-1')
  expect(card.status).toBe('Ready for Review')
  expect(await f.call('transition_work', {
    card_id: card.id, operation_id: 'owner-action', verb: 'Reject Review', to: 'Queued', reason: 'Try again',
  })).toMatchObject({ outcome: 'saved', card: { status: 'Queued' } })
  expect(await f.run(true)).toMatchObject({ plans: [], stopped: false })
  expect((await f.jira().readTswCard('TSW-1')).status).toBe('Queued')
})

it('preserves the owner’s Park when the earlier worker event returns after review', async () => {
  const f = await tswFixture()
  await f.create('Park')
  await f.publish([tswTask('TSW-1')])
  await f.run(true)
  const issue = f.issues.get('60001')!
  expect(issue.fields.status.name).toBe('In Progress')
  await f.publish([tswTask('TSW-1', 'checks green: PR ready for review')])
  await f.run(true)
  expect(issue.fields.status.name).toBe('Ready for Review')
  f.appendHistory(issue.id, [{ fieldId: 'status', fromString: 'Ready for Review', toString: 'Backlog' }], 'owner-account')
  issue.fields.status = { name: 'Backlog' }
  await f.publish([tswTask('TSW-1')])
  expect(await f.run(true)).toMatchObject({ plans: [], stopped: false })
  expect(issue.fields.status.name).toBe('Backlog')
  await f.publish([tswTask('TSW-1', '', 'off', { spawn_gen: 'attempt-2' })])
  expect(await f.run(true)).toMatchObject({ stopped: false })
  expect(issue.fields.status.name).toBe('In Progress')
})

it.each([
  ['Queued', 'Backlog'],
  ['To Do', 'Backlog'],
  ['Decision', 'Backlog'],
  ['Waiting For', 'Backlog'],
  ['In Progress', 'Backlog'],
  ['Queued', 'To Do'],
  ['Decision', 'Queued'],
  ['Waiting For', 'To Do'],
])('preserves owner overrides from %s to %s before first apply', async (from, to) => {
  const f = await tswFixture()
  const { card: { key } } = await f.create('owner override before apply')
  const issue = f.issues.get('60001')!
  await f.publish([tswTask(key, '', 'off', { spawn_gen: `s${((Date.now() - 10_000) / 1000).toFixed(3)}.1` })])
  expect(await f.run(false)).toMatchObject({ plans: [{ event: { target: 'In Progress' } }] })
  f.appendHistory(issue.id, [{ fieldId: 'status', fromString: from, toString: to }], 'owner-account')
  issue.fields.status = { name: to }
  for (const apply of [false, true, true]) {
    expect(await f.run(apply)).toMatchObject({ plans: [], stopped: false })
    expect((await f.jira().readTswCard(key)).status).toBe(to)
  }
  await f.publish([tswTask(key, '', 'off', { spawn_gen: `s${((Date.now() - 100) / 1000).toFixed(3)}.2` })])
  expect(await f.run(true)).toMatchObject({ stopped: false, plans: [{ event: { target: 'In Progress' } }] })
  expect((await f.jira().readTswCard(key)).status).toBe('In Progress')
})

it.each([
  ['Backlog', 'To Do'],
  ['Backlog', 'Queued'],
  ['To Do', 'Queued'],
])('starts an active worker after a forward move from %s to %s', async (from, to) => {
  const f = await tswFixture()
  const { card: { key } } = await f.create('forward move before apply')
  const issue = f.issues.get('60001')!
  await f.publish([tswTask(key, '', 'off', { spawn_gen: `s${((Date.now() - 10_000) / 1000).toFixed(3)}.1` })])
  f.appendHistory(issue.id, [{ fieldId: 'status', fromString: from, toString: to }], 'owner-account')
  issue.fields.status = { name: to }
  expect(await f.run(true)).toMatchObject({ stopped: false, plans: [{ event: { target: 'In Progress' } }] })
  expect((await f.jira().readTswCard(key)).status).toBe('In Progress')
})

it('starts a genuinely new generation already running on first apply after an owner Park', async () => {
  const f = await tswFixture()
  const { card: { key } } = await f.create('new generation before apply')
  const issue = f.issues.get('60001')!
  f.appendHistory(issue.id, [{ fieldId: 'status', fromString: 'In Progress', toString: 'Backlog' }], 'owner-account')
  await f.publish([tswTask(key, '', 'off', { spawn_gen: `s${((Date.now() - 100) / 1000).toFixed(3)}.2` })])
  expect(await f.run(true)).toMatchObject({ stopped: false, plans: [{ event: { target: 'In Progress' } }] })
  expect((await f.jira().readTswCard(key)).status).toBe('In Progress')
})

it('replans a rejected Fast-track with a new operation ID on the next pass', async () => {
  const f = await tswFixture()
  await f.create('rejected Fast-track')
  await f.publish([tswTask('TSW-1')])
  f.controls.refuseTransition = true
  const first = await f.run(true)
  expect(first.stopped).toBe(true)
  const rejected = first.audits.find(entry => entry.result === 'write-rejected')!
  expect(rejected.operationId).toMatch(/-queued$/)
  expect((await f.jira().readTswCard('TSW-1')).status).toBe('Backlog')

  f.controls.refuseTransition = false
  const second = await f.run(true)
  expect(second.stopped).toBe(false)
  expect(second.audits).toContainEqual(expect.objectContaining({
    result: 'verified', operationId: `${rejected.operationId}-attempt-2`,
  }))
  expect((await f.jira().readTswCard('TSW-1')).status).toBe('In Progress')
})

it.each(['edit', 'transition'] as const)('retries an unapplied dispatched TSW %s once with a derived ID', async kind => {
  const f = await tswFixture()
  await f.create('dispatch gap')
  await f.publish([tswTask('TSW-1')])
  const [method, path] = kind === 'edit' ? ['PUT', 'issue/60001'] : ['POST', 'issue/60001/transitions']
  f.controls.beforeWrite = `${method} ${path}`
  const first = await f.run(true)
  expect(first.stopped).toBe(true)
  const original = first.audits.find(entry => entry.result === 'partially-saved')!.operationId
  const retry = await f.run(true)
  expect(retry.stopped).toBe(false)
  expect(retry.audits).toContainEqual(expect.objectContaining({ result: 'dispatch-retry', operationId: `${original}-retry-1` }))
  expect((await f.jira().readTswCard('TSW-1')).status).toBe('In Progress')
  const writes = () => f.requests.filter(request => request.method === method && request.path === path).length
  expect(writes()).toBe(kind === 'edit' ? 2 : 3)
  await f.run(true)
  expect(writes()).toBe(kind === 'edit' ? 2 : 3)
})

it.each(['review note', 'transition'] as const)('resumes the persisted TSW retry for a %s after losing confirmation', async kind => {
  const f = await tswFixture()
  await f.create('retry confirmation')
  await f.publish([tswTask('TSW-1')])
  await f.run(true)
  const issue = f.issues.get('60001')!
  const isReview = kind === 'review note'
  if (isReview) {
    issue.fields.assignee = f.assignees[0]
    await f.publish([tswTask('TSW-1', 'checks green: PR ready for review')])
  } else {
    issue.fields.assignee = f.assignees[0]
    await f.publish([tswTask('TSW-1', 'checks green: PR ready for review')])
  }
  if (!isReview) {
    issue.comments.push({ id: '9000', author: { accountId: 'fixture-service' }, created: jiraNow(),
      body: jiraText(`Will: merge ${fixturePull} head ${fixtureHead}\nOperation: tsw-${fixtureHead.padEnd(64, 'a')}-edit-review`) })
  }
  const [method, path] = isReview ? ['PUT', 'issue/60001'] : ['POST', 'issue/60001/transitions']
  f.controls.beforeWrite = `${method} ${path}`
  const first = await f.run(true)
  const original = first.audits.find(entry => entry.result === 'partially-saved')!.operationId
  if (isReview) f.controls.loseEdit = true
  else f.controls.commentResponse = 'wrong-id'
  const retry = await f.run(true)
  const operationId = `${original}-retry-1`
  expect(retry).toMatchObject({ stopped: isReview, audits: expect.arrayContaining([
    expect.objectContaining({ result: 'dispatch-retry', operationId }),
  ]) })
  issue.comments.unshift(...Array.from({ length: 51 }, (_, index) => ({ id: `newer-${index}`, body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Newer comment' }] }] } })))
  const writeCount = f.requests.filter(request => request.path === path && request.method === method ||
    request.path === 'issue/60001/comment' && request.method === 'POST').length
  f.controls.commentResponse = undefined
  expect(await f.run(true)).toMatchObject({ stopped: false, audits: expect.arrayContaining([
    expect.objectContaining({ result: isReview ? 'verified' : 'note-repaired', operationId }),
  ]) })
  expect(f.requests.filter(request => request.path === path && request.method === method ||
    request.path === 'issue/60001/comment' && request.method === 'POST'))
    .toHaveLength(writeCount + Number(isReview))
  expect(issue.fields.status.name).toBe('Ready for Review')
  expect(issue.comments.filter(comment => adfText(comment.body).includes(`Operation: ${operationId}`))).toHaveLength(1)
})

it('retries the review edit if Jira applied the assignee but omitted the merge note', async () => {
  const f = await tswFixture()
  await f.create('partial review')
  await f.publish([tswTask('TSW-1')])
  await f.run(true)
  await f.publish([tswTask('TSW-1', 'checks green: PR ready for review')])
  f.controls.omitComment = true
  expect(await f.run(true)).toMatchObject({ stopped: true })
  expect(await f.jira().readTswCard('TSW-1')).toMatchObject({ status: 'In Progress', assignee: 'William Gathright' })
  f.controls.omitComment = false
  expect(await f.run(true)).toMatchObject({ stopped: false, audits: expect.arrayContaining([
    expect.objectContaining({ result: 'dispatch-retry', operationId: expect.stringMatching(/-edit-review-retry-1$/) }),
  ]) })
  expect((await f.jira().readTswCard('TSW-1')).status).toBe('Ready for Review')
})

it('recovers evidence for a landed Fast-track without repeating the transition', async () => {
  const f = await tswFixture()
  await f.create('recover transition note')
  await f.publish([tswTask('TSW-1')])
  f.controls.commentResponse = 'rejected'
  const first = await f.run(true)
  expect(first.stopped).toBe(false)
  const operationId = first.audits.find(entry => entry.result === 'landed-note-pending')!.operationId
  expect((await f.jira().readTswCard('TSW-1')).status).toBe('In Progress')
  f.controls.commentResponse = undefined
  const resumed = await f.run(true)
  expect(resumed).toMatchObject({ stopped: false, audits: expect.arrayContaining([
    expect.objectContaining({ result: 'note-repaired', operationId }),
  ]) })
  const issue = f.issues.get('60001')!
  expect(issue.fields.status.name).toBe('In Progress')
  expect(f.requests.filter(request => request.method === 'POST' && request.path === 'issue/60001/transitions')).toHaveLength(2)
  const notes = issue.comments.map(comment => adfText(comment.body))
  expect(notes.filter(note => note.includes(`Operation: ${operationId}`))).toHaveLength(1)
})

it('skips a deferred Fast-track note after the owner cancels the card', async () => {
  const f = await tswFixture()
  await f.create('canceled after Fast-track')
  await f.publish([tswTask('TSW-1')])
  f.controls.commentResponse = 'rejected'
  const first = await f.run(true)
  const operationId = first.audits.find(entry => entry.result === 'landed-note-pending' && entry.operationId?.endsWith('-queued'))!.operationId
  const issue = f.issues.get('60001')!
  expect(issue.fields.status.name).toBe('In Progress')
  f.appendHistory(issue.id, [{ fieldId: 'status', fromString: issue.fields.status.name, toString: 'Canceled' }], 'workflow-admin')
  issue.fields.status = { name: 'Canceled' }
  f.controls.commentResponse = undefined
  const writesBefore = f.mutations().length

  const resumed = await f.run(true)
  expect(resumed.audits).toContainEqual(expect.objectContaining({
    result: 'note-repair-abandoned', detail: 'card-canceled', operationId,
  }))
  expect(issue.fields.status.name).toBe('Canceled')
  expect(f.mutations()).toHaveLength(writesBefore)
})

it('repairs the oldest note first without consuming the forward-write allowance', async () => {
  const f = await tswFixture()
  await f.create('forward')
  await f.create('newer repair')
  await f.create('older repair')
  f.issues.get('60002')!.fields.status = { name: 'Queued' }
  f.issues.get('60003')!.fields.status = { name: 'Queued' }
  f.controls.commentResponse = 'rejected'
  await f.publish([tswTask('TSW-3')])
  await f.run(true, 1)
  await f.publish([tswTask('TSW-2')])
  await f.run(true, 1)
  f.controls.commentResponse = undefined
  await f.publish([tswTask('TSW-1')])
  const first = await f.run(true, 1)
  expect(first.audits.filter(entry => entry.result === 'note-repaired').map(entry => entry.cardId)).toEqual(['TSW-3'])
  expect((await f.jira().readTswCard('TSW-1')).status).toBe('In Progress')
  const second = await f.run(true, 1)
  expect(second.audits.filter(entry => entry.result === 'note-repaired').map(entry => entry.cardId)).toEqual(['TSW-2'])
})

it.each(['issue/60001', 'issue/60001/comment'])('preserves a repair through repeated pre-write failures on %s', async path => {
  const f = await tswFixture()
  await f.create('transient repair read failure')
  await f.publish([tswTask('TSW-1')])
  f.issues.get('60001')!.fields.status = { name: 'Queued' }
  f.controls.commentResponse = 'rejected'
  const initial = await f.run(true)
  const operationId = initial.audits.find(entry => entry.result === 'landed-note-pending')!.operationId
  await f.publish([])
  f.controls.commentResponse = undefined
  const writes = () => f.requests.filter(request => request.path === 'issue/60001/comment' && request.method === 'POST').length
  const previousWrites = writes()
  for (let pass = 0; pass < 3; pass++) {
    f.controls.beforeWrite = `GET ${path}`
    expect((await f.run(true)).audits).toContainEqual(expect.objectContaining({ result: 'note-repair-pending', operationId }))
    expect(writes()).toBe(previousWrites)
  }
  expect((await f.run(true)).audits).toContainEqual(expect.objectContaining({ result: 'note-repaired', operationId }))
  expect(writes()).toBe(previousWrites + 1)
})

it.each(['rejected', 'unavailable'] as const)('bounds repair POSTs when the comment service is %s', async commentResponse => {
  const f = await tswFixture()
  await f.create('abandon unavailable note')
  await f.publish([tswTask('TSW-1')])
  f.controls.commentResponse = commentResponse
  await f.run(true)
  const issue = f.issues.get('60001')!
  expect(issue.fields.status.name).toBe('In Progress')
  const posts = () => f.requests.filter(request => request.method === 'POST' && request.path === 'issue/60001/comment').length
  for (let pass = 1; pass <= 3; pass++) {
    const run = await f.run(true)
    expect(run.stopped).toBe(false)
    expect(posts()).toBe(2 + pass * 2)
    expect(run.audits.filter(entry => entry.result === (pass === 3 ? 'note-repair-abandoned' : 'note-repair-pending'))).toHaveLength(2)
  }
  await f.run(true)
  expect(posts()).toBe(8)
})

it('preserves Backlog when a ready owner-merge PR has no live worker to Start', async () => {
  const f = await tswFixture()
  await f.create('ready PR')
  await f.publish([tswTask('TSW-1', 'checks green: PR ready for review', 'off', { endpoint: { exists: false, agent_alive: 'dead' } })])
  expect(await f.run(true)).toMatchObject({ stopped: false, plans: [] })
  expect(await f.jira().readTswCard('TSW-1')).toMatchObject({ status: 'Backlog', assignee: null })
})

it.each(['dead', 'unknown'] as const)('leaves a retained endpoint in Backlog with %s activity evidence', async activity => {
  const f = await tswFixture()
  await f.create('retained endpoint')
  await f.publish([tswTask('TSW-1', '', 'off', {
    endpoint: { exists: true, agent_alive: activity },
    current_state: { state: activity === 'dead' ? 'working' : 'unknown', freshness: 'fresh' },
    backlog: { id: 'task-TSW-1', state: 'in_flight', body_lines: ['card: TSW-1'] },
  })])
  expect(await f.run(true)).toMatchObject({ plans: [] })
  expect((await f.jira().readTswCard('TSW-1')).status).toBe('Backlog')
})

it('blocks review when only a similarly named user is assignable', async () => {
  const f = await tswFixture()
  f.assignees[0]!.displayName = 'William Gathright Jr'
  await f.create('review')
  await f.publish([tswTask('TSW-1')])
  await f.run(true)
  await f.publish([tswTask('TSW-1', 'checks green: PR ready for review')])
  expect(await f.run(true)).toMatchObject({ stopped: false, plans: [], audits: expect.arrayContaining([
    expect.objectContaining({ result: 'reviewer-blocked', cardId: 'TSW-1' }),
  ]) })
  expect(await f.jira().readTswCard('TSW-1')).toMatchObject({ status: 'In Progress', assignee: null })
})

it('starts a mate-merged green PR only with live worker evidence', async () => {
  const f = await tswFixture()
  await f.create('mate merge')
  const publish = (agent_alive: string) => f.publish([tswTask('TSW-1', 'checks green: PR ready for review', 'on', {
    endpoint: { exists: true, agent_alive },
    current_state: { state: 'working', detail: 'checks green: PR ready for review', freshness: 'fresh' },
  })])
  await publish('dead')
  expect(await f.run(true)).toMatchObject({ plans: [] })
  expect((await f.jira().readTswCard('TSW-1')).status).toBe('Backlog')
  await publish('alive')
  expect(await f.run(true)).toMatchObject({ stopped: false })
  expect(await f.jira().readTswCard('TSW-1')).toMatchObject({ status: 'In Progress', assignee: null })
})

it.each([
  ['operational cutover with follow-up still owed', 'In Progress'],
  ['queued release feature with a landed component', 'Queued'],
  ['reviewed infrastructure change with acceptance pending', 'Ready for Review'],
])('holds %s on a merge-only completion from %s', async (description, status) => {
  const f = await tswFixture()
  const { card: { key } } = await f.create(description)
  const issue = f.issues.get('60001')!
  issue.fields.status = { name: status }
  issue.fields[config.fields.owner] = { value: 'Firstmate fleet' }
  const writes = f.mutations().length
  await f.publish([], [{ id: 'landed', body_lines: [`card: ${key}`], completion: { verb: 'merged' }, pr_url: fixturePull }])
  for (const apply of [false, true]) {
    expect(await f.run(apply)).toMatchObject({ stopped: false, plans: [] })
  }
  expect((await f.jira().readTswCard(key)).status).toBe(status)
  expect(f.mutations()).toHaveLength(writes)
})

it('uses the current exact-head pull despite a retained completion for a different pull', async () => {
  const f = await tswFixture()
  const { card: { key, id: card_id } } = await f.create('replacement review')
  await f.publish([tswTask(key)])
  await f.run(true)
  const task = tswTask(key, 'checks green: PR ready for review')
  await f.publish([task], [{ id: task.id, body_lines: [`card: ${key}`], completion: { verb: 'done' },
    pr_url: 'https://github.com/fixture/project/pull/122' }])
  await f.publishBackup([task])
  expect(await f.run(true)).toMatchObject({ stopped: false, plans: [{
    event: { target: 'Ready for Review', pull: fixturePull, head: fixtureHead, actor: 'Firstmate backup, Firstmate fleet' },
  }] })
  expect((await f.jira().readTswCard(key)).status).toBe('Ready for Review')
  expect(await f.ownerCall('transition_work', { card_id, operation_id: 'owner-final', verb: 'Accept Final',
    evidence: 'The owner verified the completed fixture.' })).toMatchObject({ card: { status: 'Done' } })
})

it('keeps idle, long-running and externally waiting work in place without a liveness finding', async () => {
  const f = await tswFixture()
  const idle = await f.create('idle')
  const running = await f.create('long-running')
  const waiting = await f.create('external wait')
  f.issues.get('60002')!.fields.status = { name: 'In Progress' }
  f.issues.get('60003')!.fields.status = { name: 'Waiting For' }
  const waitingTask = { state: 'waiting', freshness: 'fresh' }
  await f.publish([
    tswTask(idle.card.key, '', 'off', { current_state: waitingTask }),
    tswTask(running.card.key, '', 'off', {
      current_state: { state: 'working', freshness: 'fresh', observed_at: new Date(Date.now() - 8 * 3600_000).toISOString() },
    }),
    tswTask(waiting.card.key, '', 'off', { current_state: waitingTask }),
  ])
  const writes = f.mutations().length
  const result = await f.run(true)
  expect(result.plans).toEqual([])
  expect(result.audits.filter(entry => entry.cardId).map(entry => entry.result)).toEqual(['already-at-target'])
  expect(f.mutations()).toHaveLength(writes)
  const cards = await Promise.all([idle, running, waiting].map(item => f.jira().readTswCard(item.card.key)))
  expect(cards.map(card => card.status)).toEqual(['Backlog', 'In Progress', 'Waiting For'])
})

it.each([
  ['Queued', { verb: 'Start', evidence: fixturePull }],
  ['Backlog', { verb: 'Fast-track', evidence: fixturePull }],
  ['To Do', { verb: 'Queue', evidence: fixturePull }],
  ['Backlog', { kind: 'jira_edit', owner: 'Firstmate fleet' }],
] as const)('drops legacy Start preparation in %s backed only by the exited worker’s review event (%j)', async (status, input) => {
  const f = await tswFixture()
  const { card: { id: cardId, key } } = await f.create('legacy staged Start')
  const issue = f.issues.get('60001')!
  issue.fields.status = { name: 'In Progress' }
  await f.publish([tswTask(key, 'checks green: PR ready for review', 'off', {
    endpoint: { exists: false, agent_alive: 'dead' },
  })])
  const report = await f.run(false)
  expect(report.plans[0]?.event.target).toBe('Ready for Review')
  const eventId = report.plans[0]!.event.id
  issue.fields.status = { name: status }
  const file = join(f.root, 'status-checkpoints.json')
  await writeFile(file, JSON.stringify({ [key]: {
    cardId, eventId, target: 'Ready for Review', cursor: { total: 0, last: null }, completed: [],
    pending: { eventId, target: 'Ready for Review', actor: 'Firstmate fleet',
      before: { status, assignee_id: null, owner: null },
      input: { card_id: cardId, operation_id: 'legacy-start', ...input } },
  } }))
  const writes = f.mutations().length
  expect((await f.run(true)).audits).toContainEqual(expect.objectContaining({ result: 'start-worker-evidence-missing' }))
  expect(JSON.parse(await readFile(file, 'utf8'))[key].pending).toBeUndefined()
  expect(f.mutations()).toHaveLength(writes)
  expect((await f.jira().readTswCard(key)).status).toBe(status)
})

it.each(['Backlog', 'In Progress'])('preserves a manual Owner assignment after staging an edit in %s', async status => {
  const f = await tswFixture()
  const { card: { key } } = await f.create('manual owner override')
  const issue = f.issues.get('60001')!
  issue.fields.status = { name: status }
  await f.publish([tswTask(key, status === 'In Progress' ? 'checks green: PR ready for review' : '')])
  expect((await f.run(true, 1, '-edit-owner')).stopped).toBe(true)
  issue.fields[config.fields.owner] = { value: 'Fixture Manual Owner' }
  expect((await f.run(true)).audits).toContainEqual(expect.objectContaining({ result: 'preserve-current-owner' }))
  expect(await f.jira().readTswCard(key)).toMatchObject({
    owner: 'Fixture Manual Owner', status: status === 'Backlog' ? 'In Progress' : 'Ready for Review',
  })
})

it.each(['Backlog', 'In Progress'])('recovers a dispatched Owner edit superseded by a manual assignment in %s', async status => {
  const f = await tswFixture()
  const { card: { key } } = await f.create('superseded dispatched owner edit')
  const issue = f.issues.get('60001')!
  issue.fields.status = { name: status }
  await f.publish([tswTask(key, status === 'In Progress' ? 'checks green: PR ready for review' : '')])
  f.controls.loseEdit = true
  expect((await f.run(true, 1)).stopped).toBe(true)
  expect((await f.jira().readTswCard(key)).owner).toBe('Firstmate fleet')

  issue.fields[config.fields.owner] = { value: 'Fixture Manual Owner' }
  expect(await f.run(true, 1)).toMatchObject({ stopped: false, audits: expect.arrayContaining([
    expect.objectContaining({ result: 'preserve-current-owner' }),
  ]) })
  expect(await f.jira().readTswCard(key)).toMatchObject({
    owner: 'Fixture Manual Owner', status: status === 'Backlog' ? 'In Progress' : 'Ready for Review',
  })
  const ownerWrites = f.requests.filter(request => request.method === 'PUT' && request.path === 'issue/60001')
  expect(ownerWrites).toHaveLength(status === 'Backlog' ? 1 : 2)
  const writes = f.mutations().length
  expect(await f.run(true, 1)).toMatchObject({ stopped: false, plans: [] })
  expect(f.mutations()).toHaveLength(writes)
})

it('discards the fresh review plan when a superseded Owner edit reveals a blocker', async () => {
  const f = await tswFixture()
  const { card: { key } } = await f.create('review blocked during owner readback')
  const issue = f.issues.get('60001')!
  issue.fields.status = { name: 'In Progress' }
  await f.publish([tswTask(key, 'checks green: PR ready for review')])
  f.controls.supersedeOwnerEdit = true
  const writes = f.requests.length
  expect((await f.run(true, 1)).audits).toContainEqual(expect.objectContaining({ result: 'preserve-current-owner' }))
  expect(await f.jira().readTswCard(key)).toMatchObject({
    owner: 'Fixture Manual Owner', blocker: typedWait.blocker, assignee_id: null, status: 'In Progress',
  })
  expect(issue.comments).toEqual([])
  expect(f.requests.slice(writes).filter(request => request.method !== 'GET')).toMatchObject([
    { method: 'PUT', path: 'issue/60001' },
  ])
  expect(await f.run(true, 1)).toMatchObject({ stopped: false, plans: [], audits: expect.arrayContaining([
    expect.objectContaining({ result: 'preserve-current-blocker' }),
  ]) })
})

it.each([[false, false], [true, false], [false, true], [true, true]])(
  'starts a live Codex worker with a current review (staged: %s, conflicting review: %s)', async (staged, conflictingReview) => {
  const f = await tswFixture()
  const { card: { key } } = await f.create('simultaneous start and review')
  const issue = f.issues.get('60001')!
  issue.fields.status = { name: 'Queued' }
  issue.fields[config.fields.owner] = { value: 'Firstmate fleet' }
  if (staged) {
    await f.publish([tswTask(key)])
    expect((await f.run(true, 1, '-in-progress')).stopped).toBe(true)
  }
  await f.publish([tswTask(key, 'checks green: PR ready for review', 'off', {
    harness: 'codex',
    current_state: { state: 'unknown', freshness: 'fresh', detail: 'checks green: PR ready for review' },
    codex: { observed_at: new Date().toISOString(), turn_open: true },
  })])
  if (conflictingReview) {
    const otherHead = 'c'.repeat(40)
    await f.publishBackup([tswTask(key, 'checks green: PR ready for review', 'off', {
      pr: { url: fixturePull, head: otherHead },
      hints: { last_event_text: `done: PR ${fixturePull} checks green at head ${otherHead}` },
      endpoint: { exists: false, agent_alive: 'dead' },
    })])
  }
  const result = await f.run(true, 1)
  expect(result.stopped).toBe(false)
  expect(result.audits).toContainEqual(expect.objectContaining({ result: 'verified', operationId: expect.stringMatching(/-in-progress$/) }))
  expect((await f.jira().readTswCard(key)).status).toBe(staged && !conflictingReview ? 'Ready for Review' : 'In Progress')
})

it('starts a replacement worker despite retained completion metadata', async () => {
  const f = await tswFixture()
  const { card: { key } } = await f.create('replacement worker')
  const issue = f.issues.get('60001')!
  issue.fields.status = { name: 'Queued' }
  issue.fields[config.fields.owner] = { value: 'Firstmate fleet' }
  const row = { id: `task-${key}`, body_lines: [`card: ${key}`], completion: { verb: 'merged' },
    pr_url: 'https://github.com/fixture/project/pull/122' }
  await f.publish([tswTask(key, '', 'off', {
    spawn_gen: 'replacement-attempt', harness: 'codex',
    backlog: row, current_state: { state: 'unknown', freshness: 'fresh' },
    codex: { observed_at: new Date().toISOString(), turn_open: true },
  })], [row])
  expect(await f.run(true, 1)).toMatchObject({ stopped: false, plans: [{ steps: [{ verb: 'Start' }] }] })
  expect((await f.jira().readTswCard(key)).status).toBe('In Progress')
})

it('holds Start when its Codex evidence expires before dispatch', async () => {
  const f = await tswFixture()
  const { card: { key } } = await f.create('expiring Codex evidence')
  const issue = f.issues.get('60001')!
  issue.fields.status = { name: 'Queued' }
  issue.fields[config.fields.owner] = { value: 'Firstmate fleet' }
  let time = Date.now()
  await f.publish([tswTask(key, '', 'off', {
    harness: 'codex', current_state: { state: 'unknown', freshness: 'fresh' },
    codex: { observed_at: new Date(time - 299_000).toISOString(), turn_open: true },
  })])
  time = Date.now()
  const result = await f.run(true, 1, false, { now: () => time, beforeWrite: () => { time += 2_000 } })
  expect(result.plans).toMatchObject([{ steps: [{ verb: 'Start' }] }])
  expect(result.audits).toContainEqual(expect.objectContaining({ result: 'start-worker-evidence-missing' }))
  expect((await f.jira().readTswCard(key)).status).toBe('Queued')
  expect(f.requests.filter(request => request.method === 'POST' && request.path === 'issue/60001/transitions')).toHaveLength(0)
})

it.each([false, true])('preserves an explicit Owner clear after a dispatched edit (confirmed: %s)', async confirmed => {
  const f = await tswFixture()
  const { card: { key, id: card_id } } = await f.create('cleared dispatched owner edit')
  await f.publish([tswTask(key)])
  f.controls.loseEdit = !confirmed
  expect((await f.run(true, 1, confirmed ? '-queued' : false)).stopped).toBe(true)
  expect((await f.jira().readTswCard(key)).owner).toBe('Firstmate fleet')
  expect(await f.call('update_work', { kind: 'jira_edit', card_id, operation_id: 'manual-clear', owner: null }))
    .toMatchObject({ outcome: 'saved', card: { owner: null } })
  f.appendHistory('60001', [{ fieldId: config.fields.owner, fromString: 'Firstmate fleet', toString: null }], 'owner-account')
  const writes = f.mutations().length
  expect((await f.run(true, 1)).audits).toContainEqual(expect.objectContaining({ result: 'preserve-current-owner' }))
  expect(await f.run(true, 1)).toMatchObject({ stopped: false, plans: [] })
  expect(await f.jira().readTswCard(key)).toMatchObject({ owner: null, status: 'Backlog' })
  expect(f.mutations()).toHaveLength(writes)
})

it('rechecks the reviewer after reading the note for a staged Submit', async () => {
  const f = await tswFixture()
  const { card: { key } } = await f.create('reviewer changed during note verification')
  await f.publish([tswTask(key)])
  await f.run(true)
  await f.publish([tswTask(key, 'checks green: PR ready for review')])
  expect((await f.run(true, 1, true)).stopped).toBe(true)
  f.controls.reassignDuringCommentRead = true
  const writes = f.mutations().length
  await f.run(true, 1)
  expect(await f.jira().readTswCard(key)).toMatchObject({ status: 'In Progress', assignee_id: 'fixture-manual' })
  expect(f.mutations()).toHaveLength(writes)
})

it('holds review for the same worker after a confirmed Start Owner is cleared', async () => {
  const f = await tswFixture()
  const { card: { key } } = await f.create('cleared Owner before review')
  await f.publish([tswTask(key)])
  await f.run(true)
  const issue = f.issues.get('60001')!
  issue.fields[config.fields.owner] = null
  f.appendHistory(issue.id, [{ fieldId: config.fields.owner, fromString: 'Firstmate fleet', toString: null }], 'owner-account')
  await f.publish([tswTask(key, 'checks green: PR ready for review')])
  const writes = f.mutations().length
  for (let pass = 0; pass < 2; pass++) {
    expect((await f.run(true)).audits).toContainEqual(expect.objectContaining({ result: 'preserve-current-owner' }))
  }
  expect(await f.jira().readTswCard(key)).toMatchObject({ owner: null, status: 'In Progress', assignee_id: null })
  expect(f.mutations()).toHaveLength(writes)
})

it('retires an undispatched Submit with a deleted note so another card can use the next slot', async () => {
  const f = await tswFixture()
  const { card: { key } } = await f.create('deleted review note')
  const { card: { key: other } } = await f.create('other live worker')
  await f.publish([tswTask(key)])
  await f.run(true, 1)
  const review = tswTask(key, 'checks green: PR ready for review')
  await f.publish([review])
  expect((await f.run(true, 1, true)).stopped).toBe(true)
  const issue = f.issues.get('60001')!
  issue.comments = issue.comments.filter(comment => !adfText(comment.body).startsWith('Will: merge'))
  await f.publish([review, tswTask(other)])
  for (let pass = 0; pass < 2; pass++) {
    expect((await f.run(true, 1)).audits).toContainEqual(expect.objectContaining({ result: 'review-note-needs-attention' }))
  }
  expect((await f.jira().readTswCard(key)).status).toBe('In Progress')
  expect((await f.jira().readTswCard(other)).status).toBe('In Progress')
})

it('retires an undispatched Submit retry after its original write fails to land and the note is deleted', async () => {
  const f = await tswFixture()
  const { card: { key } } = await f.create('deleted review note before retry')
  const { card: { key: other } } = await f.create('another active worker')
  await f.publish([tswTask(key)])
  await f.run(true, 1)
  const review = tswTask(key, 'checks green: PR ready for review')
  await f.publish([review])
  expect((await f.run(true, 1, true)).stopped).toBe(true)
  f.controls.beforeWrite = 'POST issue/60001/transitions'
  expect((await f.run(true, 1)).stopped).toBe(true)
  expect((await f.run(true, 1, '-ready-for-review-retry-1')).audits)
    .toContainEqual(expect.objectContaining({ result: 'dispatch-retry' }))
  const issue = f.issues.get('60001')!
  issue.comments = issue.comments.filter(comment => !adfText(comment.body).startsWith('Will: merge'))
  await f.publish([review, tswTask(other)])
  for (let pass = 0; pass < 2; pass++) {
    expect((await f.run(true, 1)).audits).toContainEqual(expect.objectContaining({ result: 'review-note-needs-attention' }))
  }
  expect((await f.jira().readTswCard(key)).status).toBe('In Progress')
  expect((await f.jira().readTswCard(other)).status).toBe('In Progress')
})

it('keeps retained completion and an exact-head publication without a current review disposition in progress', async () => {
  const f = await tswFixture()
  const { card: { key } } = await f.create('stale review disposition')
  await f.publish([tswTask(key)])
  await f.run(true)
  const task = tswTask(key, 'checks green: PR ready for review', 'off', {
    current_state: { state: 'done', detail: 'PR merged', freshness: 'fresh' },
  })
  await f.publish([task], [{ id: task.id, body_lines: [`card: ${key}`], completion: { verb: 'done' } }])
  expect(await f.run(true)).toMatchObject({ stopped: false, plans: [] })
  expect((await f.jira().readTswCard(key)).status).toBe('In Progress')
})

it.each([['Done', 'Complete Directly'], ['Waiting for Prod Release', 'Release Ready']])('drops an obsolete coordinator checkpoint targeting %s', async (target, verb) => {
  const f = await tswFixture()
  const { card: { id: cardId, key } } = await f.create('legacy staged completion')
  const issue = f.issues.get('60001')!
  issue.fields.status = { name: 'In Progress' }
  issue.fields[config.fields.owner] = { value: 'Firstmate fleet' }
  const eventId = 'legacy-completion'
  await writeFile(join(f.root, 'status-checkpoints.json'), JSON.stringify({ [key]: {
    cardId, eventId, target, cursor: { total: 0, last: null }, completed: [],
    pending: { eventId, target, actor: 'Firstmate fleet',
      before: { status: 'In Progress', assignee_id: null, owner: 'Firstmate fleet' },
      input: { card_id: cardId, operation_id: 'legacy-complete', verb, evidence: fixturePull } },
  } }))
  await f.publish([], [{ id: 'completed', body_lines: [`card: ${key}`], completion: { verb: 'merged' }, pr_url: fixturePull }])
  const writes = f.mutations().length
  expect(await f.run(true)).toMatchObject({ stopped: false, plans: [], audits: expect.arrayContaining([
    expect.objectContaining({ result: 'obsolete-coordinator-step' }),
  ]) })
  expect(f.mutations()).toHaveLength(writes)
  expect((await f.jira().readTswCard(key)).status).toBe('In Progress')
})

it('reads back a dispatched obsolete transition and repairs its audit without resending it', async () => {
  const f = await tswFixture()
  const { card: { id: cardId, key } } = await f.create('legacy dispatched completion')
  const issue = f.issues.get('60001')!
  issue.fields.status = { name: 'In Progress' }
  issue.fields[config.fields.owner] = { value: 'Firstmate fleet' }
  const eventId = 'legacy-completion'
  const actor = 'Firstmate fleet'
  const input = { card_id: cardId, operation_id: 'legacy-complete', verb: 'Complete Directly' as const, evidence: 'Fixture complete' }
  f.controls.commentResponse = 'rejected'
  await f.jira().transition({ ...input, evidence: `${input.evidence}\nOperation: ${input.operation_id}` }, actor, undefined, true)
  expect((await f.jira().readTswCard(key)).status).toBe('Done')
  await writeFile(join(f.root, 'status-checkpoints.json'), JSON.stringify({ [key]: {
    cardId, eventId, target: 'Done', cursor: { total: 0, last: null }, completed: [],
    pending: { eventId, target: 'Done', input, actor, before: { status: 'In Progress', assignee_id: null, owner: actor } },
  } }))
  f.controls.commentResponse = undefined
  expect((await f.run(true)).audits).toContainEqual(expect.objectContaining({ result: 'landed-note-pending' }))
  expect((await f.run(true)).audits).toContainEqual(expect.objectContaining({ result: 'note-repaired' }))
  expect(f.requests.filter(request => request.method === 'POST' && request.path === 'issue/60001/transitions')).toHaveLength(1)
})

it('creates Jira work by default through the advertised MCP tool', async () => {
  const f = await fixture()
  const { client, call } = await f.connect()
  const creation = (await client.listTools()).tools.find(tool => tool.name === 'create_work')!
  expect(creation.description).toContain('Jira TSW')
  expect(creation.description).not.toContain('Notion')
  expect(await call('create_work', { operation_id: 'default-provider', name: 'Review fixture coverage' }))
    .toMatchObject({ outcome: 'saved', card: { status: 'Backlog', name: 'Review fixture coverage' } })
  expect(f.requests.filter(({ method, path }) => method === 'POST' && path === 'issue')).toHaveLength(1)
})

const refusalMessage = 'Jira returned HTTP 400: Owner: Choose a valid option'

it('retries a refused create with corrected fields exactly once', async () => {
  const f = await fixture()
  const { call } = await f.connect()
  const input = { operation_id: 'correct-owner', name: 'Retry creation', owner: 'Firstmate' }
  const refused = await call('create_work', { ...input, owner: 'Unknown option' })
  expect(refused).toMatchObject({ outcome: 'not-saved', code: 'jira-unavailable' })
  expect(await call('create_work', input)).toMatchObject({ outcome: 'saved' })
  expect(await call('create_work', input)).toMatchObject({ code: 'already-saved' })
  expect(f.mutations()).toHaveLength(2)
  expect(refused.message).toBe(refusalMessage)
})

it.each(['', 'not JSON', '{}', JSON.stringify({ errorMessages: ['x'.repeat(9000)] })])('keeps the status alone for unusable refusal body %#', async body => {
  const f = await fixture()
  f.refusal.body = body
  const { call } = await f.connect()
  expect(await call('create_work', { operation_id: 'no-reason', name: 'Retry', owner: 'Unknown option' }))
    .toMatchObject({ outcome: 'not-saved', message: 'Jira returned HTTP 400' })
})

it('limits and redacts field and general refusal messages before displaying them', async () => {
  const f = await fixture()
  f.refusal.body = JSON.stringify({
    errors: { summary: 'Missing\nvalue', description: 'Invalid token=very-private' },
    errorMessages: ['Check https://example.invalid/private', 'x'.repeat(1000)],
  })
  const { call } = await f.connect()
  const { message } = await call('create_work', { operation_id: 'redact', name: 'Retry', owner: 'Unknown option' })
  expect(message).toContain('Title: Missing value; Description: Invalid token=[credential omitted]; Check [address omitted]')
  expect(message).toHaveLength('Jira returned HTTP 400: '.length + 300)
})

it.each([408, 503])('never repeats an uncertain HTTP %i create', async status => {
  const f = await fixture()
  f.refusal.status = status
  const { call } = await f.connect()
  const input = { operation_id: 'uncertain', name: 'Retry' }
  expect(await call('create_work', { ...input, owner: 'Unknown option' })).toMatchObject({ code: 'unconfirmed' })
  expect(await call('create_work', input)).toMatchObject({ code: 'unconfirmed' })
  expect(f.mutations()).toHaveLength(1)
})

it('retries a legacy refused create_work once with corrected input', async () => {
  const f = await fixture()
  const { call } = await f.connect()
  const operation_id = 'legacy-refusal'
  const store = new CreationReceipts(f.root)
  await store.putJiraWork(JSON.stringify(['jira-work', cloudId, config.projectId, 'Fixture agent', operation_id]), 'create', true,
    { operation_id, outcome: 'not-saved', code: 'jira-unavailable', message: 'Jira returned HTTP 400' })
  const input = { operation_id, name: 'Retry creation', owner: 'Firstmate' }
  expect(await call('create_work', input)).toMatchObject({ outcome: 'saved' })
  expect(await call('create_work', input)).toMatchObject({ code: 'already-saved' })
  expect(f.mutations()).toHaveLength(1)
})

it('retries a refused handoff with the same submission and external reference', async () => {
  const f = await fixture()
  const { call } = await f.connect()
  const input = {
    submission_id: 'retry', target: { external_ref: 'fixture:retry' }, title: 'Verify handoff', area: 'Engineering', owner: 'Firstmate',
    objective: 'Verify native handoff', spec_markdown: 'Approved spec',
    acceptance_criteria: ['Read back the contract'], decisions: [], forbidden_approaches: [], references: [],
  }
  const refused = await call('submit_handoff', { ...input, owner: 'Unknown option' })
  expect(refused.outcome).toBe('not-saved')
  expect(await call('submit_handoff', input)).toMatchObject({ outcome: 'saved' })
  expect(await call('submit_handoff', { ...input, title: 'Changed' })).toMatchObject({ recovery: { code: 'submission-conflict' } })
  expect(f.mutations().filter(request => request.path === 'issue')).toHaveLength(2)
  expect(refused.recovery.message).toBe(refusalMessage)
})

it.each([false, true])('records and queues a verified Jira handoff after create (lost reply: %s)', async loseCreate => {
  const f = await fixture()
  f.controls.loseCreate = loseCreate
  const first = await f.connect()
  const input = {
    submission_id: 'approval', target: { external_ref: 'fixture:approval' }, title: 'Verify handoff', area: 'Engineering', owner: 'Avery',
    objective: 'Verify native handoff', spec_markdown: '## Exact approved text\n\n| Words | Spacing |\n| A |   B |\n🧪'.repeat(200),
    acceptance_criteria: ['Read back every chunk'], decisions: [], forbidden_approaches: [], references: [],
  }
  const handoff = (await first.client.listTools()).tools.find(tool => tool.name === 'submit_handoff')!
  expect(handoff.description).toContain('create a Jira TSW ticket')
  expect(handoff.description).not.toContain('Notion')
  const validate = addFormats(new Ajv({ strict: false })).compile(handoff.inputSchema)
  expect(validate(input)).toBe(true)
  const nativeCandidate = { ...input, target: { ...input.target, candidate_ids: ['jira:sample.atlassian.net:10001:60001'] } }
  expect(validate(nativeCandidate)).toBe(false)
  expect(await first.client.callTool({ name: 'submit_handoff', arguments: nativeCandidate })).toMatchObject({ isError: true })
  const nativeId = nativeCandidate.target.candidate_ids[0]
  const existingTarget = { ...input, target: { card_id: nativeId } }
  expect(validate(existingTarget)).toBe(true)
  const notionId = 'a'.repeat(32)
  const retiredTarget = { ...input, target: { card_id: notionId } }
  expect(validate(retiredTarget)).toBe(false)
  expect(await first.client.callTool({ name: 'submit_handoff', arguments: retiredTarget })).toMatchObject({ isError: true })
  expect(validate({ ...input, target: { ...input.target, candidate_ids: [notionId] }, parent_card_id: notionId })).toBe(true)
  const nativeParent = { ...existingTarget, parent_card_id: nativeId }
  expect(validate(nativeParent)).toBe(false)
  expect(await first.client.callTool({ name: 'submit_handoff', arguments: nativeParent })).toMatchObject({ isError: true })
  for (const provider of ['jira', 'notion']) {
    const argumentsWithProvider = { ...input, target: { ...input.target, provider } }
    expect(validate(argumentsWithProvider)).toBe(false)
    const badTarget = await first.client.callTool({ name: 'submit_handoff', arguments: argumentsWithProvider })
    expect(badTarget).toMatchObject({ isError: true })
  }
  expect(f.requests.filter(({ method, path }) => method === 'POST' && path === 'issue')).toHaveLength(0)
  const firstAttempt = await first.call('submit_handoff', input)
  if (loseCreate) {
    expect(firstAttempt).toMatchObject({ outcome: 'partially-saved' })
    const offline = await f.connect(undefined, undefined, undefined, true)
    expect(await offline.call('submit_handoff', input)).toMatchObject({ outcome: 'not-saved', recovery: { code: 'unavailable' } })
    expect(await first.call('submit_handoff', { ...input, target: { external_ref: 'fixture:changed' } })).toMatchObject({ recovery: { code: 'submission-conflict' } })
    expect(await first.call('submit_handoff', { ...input, submission_id: 'another', title: 'Changed' })).toMatchObject({ recovery: { code: 'create-unconfirmed' } })
    expect(await first.call('submit_handoff', { ...input, title: 'Changed' })).toMatchObject({ recovery: { code: 'submission-conflict' } })
  } else {
    expect(firstAttempt).toMatchObject({ outcome: 'saved', record: { state: 'created' } })
    expect(f.requests.filter(({ path }) => path.startsWith('attachment/content/'))).toHaveLength(
      f.requests.filter(({ method, path }) => method === 'POST' && path.endsWith('/attachments')).length)
  }
  const { call } = await f.connect()
  const result = await call('submit_handoff', input)
  expect(result).toMatchObject({ outcome: 'saved', record: { full_spec_readback: 'verified' }, assignment: { status: 'Queued', owner: 'Avery' } })
  const read = await call('get_work', { card_id: result.record.card_id, implementation_contract: { limit: 20 } })
  expect(read.card.description).toBe('Read the verified implementation contract through Tin Star before starting work.')
  expect(read.implementation_contract).toMatchObject({ verified: true, manifest: { hash: result.record.spec_hash } })
  const exact = read.implementation_contract.chunks.map((chunk: { text: string }) => chunk.text).join('')
  expect(exact).toContain(`# Objective\n${input.objective}`)
  expect(exact).toContain(input.spec_markdown)
  expect(exact).toContain(input.area)
  expect(f.requests.filter(({ method, path }) => method === 'POST' && path === 'issue')).toHaveLength(1)
  const completion = f.requests.map(({ method, path }) => method === 'POST' && path.endsWith('/attachments')).lastIndexOf(true)
  const queue = f.requests.findIndex(({ method, path }) => method === 'POST' && path.endsWith('/transitions'))
  expect(completion).toBeGreaterThan(0)
  expect(queue).toBeGreaterThan(completion)
})

it('keeps the external reference claimed after a contradictory Jira creation readback', async () => {
  const f = await fixture()
  f.controls.wrongCreate = true
  const first = await f.connect()
  const input = {
    submission_id: 'approval', target: { external_ref: 'fixture:approval' }, title: 'Verify handoff', area: 'Engineering', owner: 'Avery',
    objective: 'Verify native handoff', spec_markdown: 'Approved spec',
    acceptance_criteria: ['Read back the contract'], decisions: [], forbidden_approaches: [], references: [],
  }
  expect(await first.call('submit_handoff', input)).toMatchObject({ outcome: 'partially-saved' })
  f.controls.wrongCreate = false
  const second = await f.connect('Other agent')
  expect(await second.call('submit_handoff', input)).toMatchObject({ recovery: { code: 'create-unconfirmed' } })
  expect(f.requests.filter(({ method, path }) => method === 'POST' && path === 'issue')).toHaveLength(1)
})

it('keeps the handoff in Backlog when the completion marker disappears before verification', async () => {
  const f = await fixture()
  const { call } = await f.connect()
  const input = {
    submission_id: 'approval', target: { external_ref: 'fixture:approval' }, title: 'Verify handoff', area: 'Engineering', owner: 'Avery',
    objective: 'Verify native handoff', spec_markdown: 'Approved spec',
    acceptance_criteria: ['Read back the contract'], decisions: [], forbidden_approaches: [], references: [],
  }
  f.dropCompletionOnRead()
  expect(await call('submit_handoff', input)).toMatchObject({
    outcome: 'partially-saved', recovery: { code: 'contract-incomplete' },
    record: { full_spec_readback: 'incomplete' }, assignment: { status: 'Backlog' },
  })
  expect(f.requests.filter(({ method, path }) => method === 'POST' && path.endsWith('/transitions'))).toHaveLength(0)
  expect(await call('submit_handoff', input)).toMatchObject({
    outcome: 'saved', record: { full_spec_readback: 'verified' }, assignment: { status: 'Queued' },
  })
  expect(f.requests.filter(({ method, path }) => method === 'POST' && path === 'issue')).toHaveLength(1)
})

it('uses the existing MCP tools for native ticket edits, decision history, blockers, links and disposition', async () => {
  const f = await fixture()
  const { client, call } = await f.connect()
  const { call: ownerCall } = await f.connect('owner-chatgpt')
  const names = (await client.listTools()).tools.map(tool => tool.name)
  for (const name of ['create_work', 'get_work', 'update_work', 'transition_work', 'link_work', 'attach_work']) expect(names.filter(tool => tool === name)).toHaveLength(1)
  const created = await call('create_work', { provider: 'jira', operation_id: 'create', name: 'Synthetic Jira Work' })
  expect(created).toMatchObject({ outcome: 'saved', card: { key: 'WORK-1', issue_id: '60001', owner: null, status: 'Backlog', issue_type: 'Task' } })
  const schema = (await client.listTools()).tools.find(tool => tool.name === 'create_work')!.inputSchema
  const validate = addFormats(new Ajv({ strict: false })).compile(schema)
  expect(validate({ provider: 'jira', operation_id: 'schema', name: 'Jira' })).toBe(true)
  expect(validate({ provider: 'jira', operation_id: 'schema', name: 'Jira', owner: 'Avery', area: 'CI', status: 'Queued' })).toBe(false)
  expect(validate({ operation_id: 'schema', name: 'Consolidate fixtures' })).toBe(true)
  expect(validate({ provider: 'notion', operation_id: 'schema', name: 'Consolidate fixtures' })).toBe(false)
  const rejected = await client.callTool({ name: 'create_work', arguments: { provider: 'notion', operation_id: 'legacy', name: 'Consolidate fixtures' } })
  expect(rejected).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('Jira is the only creation target') }] })
  const card_id = created.card.id
  const issue = f.issues.get('60001')!
  expect(issue.fields.assignee).toBeNull()
  expect(issue.fields).not.toHaveProperty('priority')
  const routed = (name: string, operation_id: string, args: Record<string, unknown>) => call(name, { card_id, operation_id, ...args })
  const move = (operation_id: string, verb: string, fields: Record<string, unknown> = {}) => routed('transition_work', operation_id, { verb, ...fields })
  const edit = (operation_id: string, fields: Record<string, unknown>) => routed('update_work', operation_id, { kind: 'jira_edit', ...fields })
  const link = (operation_id: string, fields: Record<string, unknown>) => routed('link_work', operation_id, fields)
  expect(await move('owner-required', 'Prioritize')).toMatchObject({ outcome: 'not-saved', message: expect.stringContaining('Owner') })
  expect(await edit('prepare', { owner: 'Avery', description: 'Run the fixture and confirm two question IDs.', note: 'Preparation evidence' })).toMatchObject({ outcome: 'saved' })
  expect(await move('select', 'Prioritize')).toMatchObject({ outcome: 'saved', card: { status: 'To Do' } })
  expect(await move('queue', 'Queue', { evidence: 'The fixture prints both IDs.' })).toMatchObject({ outcome: 'saved', card: { status: 'Queued' } })
  expect(await edit('clear-instructions', { description: null })).toMatchObject({ outcome: 'not-saved', message: expect.stringContaining('To Do') })
  expect(await edit('stage-blocker', { blocker: { type: 'Actor', target: 'actor:reviewer', unblocks_when: 'The reviewer responds.' } })).toMatchObject({ outcome: 'saved' })
  expect(await move('blocked-start', 'Start', { evidence: 'Fixture run is active.' })).toMatchObject({ outcome: 'not-saved' })
  expect(await edit('clear-staged', { blocker: null })).toMatchObject({ outcome: 'saved' })
  expect(await move('start', 'Start', { evidence: 'Fixture run is active.' })).toMatchObject({ outcome: 'saved', card: { status: 'In Progress' } })
  expect(await edit('ask', { add_questions: [
    { id: 'D1', question: 'Choose a region?', options: ['East', 'West'] },
    { id: 'D2', question: 'Choose a label?\nInclude the reason.' },
  ] })).toMatchObject({ outcome: 'saved' })
  expect(await move('ask-status', 'Request Decision')).toMatchObject({ outcome: 'saved', card: { status: 'Decision' } })
  expect(await edit('answer-one', { answers: [{ id: 'D1', answer: 'East.\nUse the nearest site.' }] })).toMatchObject({ outcome: 'saved', card: { status: 'Decision', decision_questions: [
    { id: 'D1', question: 'Choose a region?', options: ['East', 'West'], answer: 'East.\nUse the nearest site.' },
    { id: 'D2', question: 'Choose a label?\nInclude the reason.' },
  ] } })
  expect(await edit('rewrite', { answers: [{ id: 'D1', answer: 'West' }] })).toMatchObject({ outcome: 'not-saved' })
  expect(await move('premature-answer', 'Answer Decision', { to: 'In Progress' })).toMatchObject({ outcome: 'not-saved' })
  const firstAnswer = issue.fields[config.fields.decisions].content.find((node: any) => node.content[0]?.text.startsWith('  Answer:'))!
  firstAnswer.content[0].marks = [{ type: 'link', attrs: { href: 'https://example.test/evidence' } }]
  const answerLink = { type: 'blockCard', attrs: { url: 'https://example.test/answer' } }
  const decisionContent = issue.fields[config.fields.decisions].content
  decisionContent.splice(decisionContent.indexOf(firstAnswer) + 2, 0, answerLink)
  const nativeNode = structuredClone(firstAnswer)
  expect(await edit('answer-two', { answers: [{ id: 'D2', answer: 'Keep the current label.' }] })).toMatchObject({ outcome: 'saved' })
  expect(issue.fields[config.fields.decisions].content).toContainEqual(nativeNode)
  expect(issue.fields[config.fields.decisions].content).toContainEqual(answerLink)
  expect(await call('get_work', { card_id })).toMatchObject({
    card: { decision_questions: [
      { id: 'D1', answer: 'East. (https://example.test/evidence)\nUse the nearest site.\nhttps://example.test/answer' },
      { id: 'D2', answer: 'Keep the current label.' },
    ] },
  })
  expect(await move('answer-no-evidence', 'Answer Decision', { to: 'In Progress' })).toMatchObject({
    outcome: 'not-saved', message: expect.stringContaining('requires evidence'),
  })
  expect(await move('answer-status', 'Answer Decision', { to: 'In Progress', evidence: 'The owner approved the label.' }))
    .toMatchObject({ outcome: 'saved', card: { status: 'Queued' } })
  expect(await move('resume-queued', 'Start', { evidence: 'The worker picked up the queued card.' }))
    .toMatchObject({ outcome: 'saved', card: { status: 'In Progress' } })
  expect(await edit('external', { blocker: { type: 'Actor', target: 'team:reviewers', unblocks_when: 'A reviewer grants access.' } })).toMatchObject({ outcome: 'saved', card: { blocker: { type: 'Actor' } } })
  expect(await move('wait', 'Block', typedWait)).toMatchObject({ outcome: 'saved', card: {
    status: 'Waiting For', blocker: typedWait.blocker, due_date: typedWait.next_check_in,
  } })
  expect(await edit('change-blocker', { blocker: { type: 'Event', target: 'event:approval-1', unblocks_when: 'The approval event is recorded.' } })).toMatchObject({ outcome: 'saved', card: { blocker: { type: 'Event' } } })
  expect(await link('two-blockers', { action: 'add', target_key: 'OTHER-1', type: 'Blocks', direction: 'inward' })).toMatchObject({ outcome: 'not-saved' })
  expect(await edit('clear-external', { blocker: null })).toMatchObject({ outcome: 'saved', card: { blocker: null } })
  const linked = await link('jira-blocker', { action: 'add', target_key: 'OTHER-1', type: 'Blocks', direction: 'inward' })
  expect(linked, JSON.stringify(linked)).toMatchObject({ outcome: 'saved', card: { blocker: { type: 'Jira', link: { id: '8001', target_key: 'OTHER-1', label: 'is blocked by' } } } })
  expect(linked.card.blocker.link).not.toHaveProperty('target_id')
  expect(f.requests.filter(request => request.method === 'GET' && /issue\/(OTHER-1|70001)$/.test(request.path))
    .every(request => request.fields === 'project')).toBe(true)
  expect(await move('wait-too-early', 'Resolve Wait', { to: 'In Progress', evidence: 'Claimed clear' })).toMatchObject({ outcome: 'not-saved' })
  expect(await link('remove', { action: 'remove', link_id: '8001' })).toMatchObject({ outcome: 'saved', card: { blocker: null } })
  expect(await move('wait-no-evidence', 'Resolve Wait', { to: 'In Progress' })).toMatchObject({
    outcome: 'not-saved', message: expect.stringContaining('requires evidence'),
  })
  expect(await move('cleared', 'Resolve Wait', { to: 'In Progress', evidence: 'The blocker cleared and the worker resumed execution.' })).toMatchObject({ outcome: 'saved' })
  expect(await move('review', 'Submit for Review', { evidence: 'Fixture log is attached.' })).toMatchObject({ outcome: 'saved', card: { status: 'Ready for Review' } })
  expect(await ownerCall('transition_work', { card_id, operation_id: 'accept', verb: 'Accept Review', evidence: 'Fixture was reviewed. A release remains.' })).toMatchObject({ outcome: 'saved', card: { status: 'Waiting for Prod Release' } })
  expect(await move('wrong-revision', 'Deployed', { required_revision: 'rev-a', live_revision: 'rev-b', evidence: 'Observed release status.' })).toMatchObject({ outcome: 'not-saved' })
  expect(await move('deployed', 'Deployed', { required_revision: 'rev-a', live_revision: 'rev-a', evidence: 'Observed release status.' })).toMatchObject({ outcome: 'saved', card: { status: 'Verify in Prod' } })
  expect(await move('verify', 'Verify Passed', { evidence: 'Production fixture prints both question IDs.' })).toMatchObject({ outcome: 'saved', card: { status: 'Done' } })
  expect(await move('reopen', 'Reopen', { to: 'To Do', reason: 'A new acceptance requirement applies.' })).toMatchObject({ outcome: 'saved', card: { status: 'To Do' } })
  expect(await move('cancel', 'Cancel', { reason: 'Requirement was withdrawn.', disposition: 'No worker remains active.' })).toMatchObject({ outcome: 'saved', card: { status: 'Canceled' } })
  issue.comments.push({ id: 'restricted', body: 'Private note', visibility: { type: 'role', value: 'Administrator' } })
  const read = await call('get_work', { card_id })
  expect(read).toMatchObject({ outcome: 'available', card: { id: card_id, key: 'WORK-1' }, comments: expect.arrayContaining([expect.objectContaining({ body: expect.stringContaining('Requirement was withdrawn.') })]) })
  expect(read.comments.find((comment: { id: string }) => comment.id === 'restricted')).toEqual({ id: 'restricted' })
  expect(JSON.stringify(read)).not.toContain('Private note')
  const before = f.requests.length
  const denied = await call('get_work', { card_id: card_id.replace('10001', '10002') })
  expect(denied).toMatchObject({ outcome: 'unavailable' })
  expect(f.requests).toHaveLength(before)
}, 30_000)

it('reconciles lost writes after a new server instance and never repeats a pending or failed mutation', async () => {
  const f = await fixture()
  const first = await f.connect()
  const args = { provider: 'jira', name: 'Retry proof', operation_id: 'create-proof', issue_type: 'Epic' }
  f.controls.loseCreate = true
  const uncertain = await first.call('create_work', args)
  expect(uncertain).toMatchObject({ outcome: 'partially-saved' })
  expect(JSON.stringify(uncertain)).not.toContain(config.token)
  const second = await f.connect()
  f.controls.rejectSearch = true
  expect(await second.call('create_work', args)).toMatchObject({ outcome: 'partially-saved' })
  f.controls.rejectSearch = false
  f.controls.staleSearch = true
  expect(await second.call('create_work', args)).toMatchObject({ code: 'unconfirmed' })
  f.controls.staleSearch = false
  const issue = f.issues.get('60001')!
  const originalType = issue.fields.issuetype
  issue.fields.issuetype = { id: '99999', name: 'Story' }
  expect(await second.call('create_work', args)).toMatchObject({ outcome: 'partially-saved', code: 'unconfirmed' })
  issue.fields.issuetype = originalType
  f.issues.get('60001')!.fields.summary = 'Title changed natively'
  const confirmed = await second.call('create_work', args)
  expect(confirmed).toMatchObject({ outcome: 'saved', code: 'already-saved', card: { issue_type: 'Epic', issue_id: '60001', name: 'Title changed natively' } })
  expect(f.requests.filter(request => request.method === 'POST' && request.path === 'issue')).toHaveLength(1)
  const card_id = confirmed.card.id
  f.controls.loseEdit = true
  const edit = { kind: 'jira_edit', card_id, operation_id: 'edit-proof', owner: 'Taylor', description: 'Inspect the test output.', note: 'One comment only.' }
  expect(await second.call('update_work', edit)).toMatchObject({ outcome: 'partially-saved' })

  const third = await f.connect()
  expect(await third.call('update_work', edit)).toMatchObject({ outcome: 'saved', code: 'already-saved', card: { owner: 'Taylor' } })
  f.issues.get('60001')!.fields[config.fields.owner] = { value: 'Avery' }
  expect(await third.call('update_work', edit)).toMatchObject({ code: 'unconfirmed' })
  expect(f.issues.get('60001')!.comments).toHaveLength(1)
  f.controls.refuseTransition = true
  const move = { card_id, operation_id: 'fast-track', verb: 'Fast-track', evidence: 'Fixture checks are named.' }
  const rejected = await third.call('transition_work', move)
  expect(rejected).toMatchObject({ outcome: 'not-saved', message: expect.stringContaining('409') })
  expect((await third.call('get_work', { card_id })).card.status).toBe('Backlog')
  f.controls.refuseTransition = false
  f.controls.loseEdit = true
  const nextMove = { ...move, operation_id: 'accepted-fast-track' }
  expect(await third.call('transition_work', nextMove)).toMatchObject({
    outcome: 'saved', code: 'confirmed', card: { status: 'Queued' },
  })
  expect(await third.call('transition_work', nextMove)).toMatchObject({ code: 'already-saved', card: { status: 'Queued' } })
  expect(f.requests.filter(request => request.method === 'POST' && request.path === 'issue/60001/comment')).toHaveLength(1)
  const restarted = await f.connect()
  const beforeRetry = f.requests.length
  expect(await restarted.call('transition_work', move)).toEqual(rejected)
  expect(f.requests).toHaveLength(beforeRetry)
  f.controls.omitComment = true
  const omit = { kind: 'jira_edit', card_id, operation_id: 'omit', description: 'New instructions', note: 'Jira omitted this' }
  expect(await third.call('update_work', omit)).toMatchObject({ code: 'unconfirmed' })
  expect(await third.call('update_work', omit)).toMatchObject({ code: 'unconfirmed' })
  expect(f.requests.filter(request => request.method === 'PUT' && request.path === 'issue/60001')).toHaveLength(2)
  expect(await third.call('transition_work', { card_id, operation_id: 'dequeue', verb: 'Dequeue' })).toMatchObject({ outcome: 'saved', card: { status: 'To Do' } })
  f.controls.omitComment = false
  const moveAgain = (operation_id: string, verb: string, fields: Record<string, unknown> = {}) =>
    third.call('transition_work', { card_id, operation_id, verb, ...fields })
  expect(await moveAgain('queue-again', 'Queue')).toMatchObject({ outcome: 'saved' })
  expect(await moveAgain('start-work', 'Start', { evidence: 'The test is running.' })).toMatchObject({ outcome: 'saved' })
  const refused = { card_id, operation_id: 'stop-without-reconciling', verb: 'Stop and Requeue', evidence: 'Named test checks are ready.' }
  const invalid = await third.call('transition_work', refused)
  expect(invalid).toMatchObject({ outcome: 'not-saved', code: 'invalid-work' })
  const beforeRefusedRetry = f.requests.length
  expect(await restarted.call('transition_work', refused)).toEqual(invalid)
  expect(f.requests.slice(beforeRefusedRetry).map(request => [request.method, request.path])).toEqual([
    ['GET', 'issue/60001/transitions'], ['GET', 'issue/60001'], ['GET', 'issue/60001'],
  ])
  expect(await moveAgain('stop', 'Stop and Requeue', { disposition: 'The previous test process exited.', evidence: 'The reproduction and assertions are ready.' })).toMatchObject({ outcome: 'saved', card: { status: 'Queued' } })
  expect(await moveAgain('start-again', 'Start', { evidence: 'The reproduction started.' })).toMatchObject({ outcome: 'saved' })
  expect(await moveAgain('direct', 'Complete Directly', { evidence: 'The reproduction passed. No review or production change remains.' })).toMatchObject({ outcome: 'saved', card: { status: 'Done' } })
}, 30_000)


it('sends undispatched receipts, isolates callers, and keeps ambiguous dispatched receipts', async () => {
  const f = await fixture()
  const { call } = await f.connect()
  const create = { provider: 'jira', operation_id: 'shared', name: 'Retry', description: 'Verify the fixture runs.', owner: 'Avery' }
  const created = await call('create_work', create)
  expect(created).toMatchObject({ outcome: 'saved', card: { issue_id: '60001' } })
  const other = await f.connect('Other agent')
  expect(await other.call('create_work', create)).toMatchObject({ outcome: 'saved', card: { issue_id: '60002' } })
  const card_id = created.card.id
  const issue = f.issues.get('60001')!
  issue.fields[config.fields.owner] = null
  const prioritize = { card_id, operation_id: 'prioritize', verb: 'Prioritize' }
  expect(await call('transition_work', prioritize)).toMatchObject({
    outcome: 'not-saved', message: expect.stringContaining('Choose an Owner'),
  })
  issue.fields[config.fields.owner] = { value: 'Avery' }
  const resumed = await f.connect()
  expect(await resumed.call('transition_work', prioritize)).toMatchObject({ outcome: 'saved', card: { status: 'To Do' } })

  const edit = { card_id, operation_id: 'edit', kind: 'jira_edit', name: 'Retried edit' }
  f.controls.beforeWrite = 'GET issue/60001'
  expect(await call('update_work', edit)).toMatchObject({ outcome: 'not-saved' })
  expect(await other.call('get_work', { card_id })).toMatchObject({ card: { name: 'Retry' } })
  expect(await call('update_work', edit)).toMatchObject({ outcome: 'saved', card: { name: 'Retried edit' } })

  const add = { card_id, operation_id: 'add', action: 'add', target_key: 'OTHER-1', type: 'Blocks', direction: 'outward' }
  expect(await call('link_work', add)).toMatchObject({ outcome: 'saved', card: { links: [{ id: '8001', direction: 'outward' }] } })
  const remove = { card_id, operation_id: 'remove', action: 'remove', link_id: '8001' }
  f.controls.beforeWrite = 'DELETE issueLink/8001'
  expect(await call('link_work', remove)).toMatchObject({ code: 'unconfirmed' })
  expect(await call('link_work', remove)).toMatchObject({ code: 'unconfirmed' })
  f.links.delete('8001')
  expect(await call('link_work', { ...add, operation_id: 'replacement' })).toMatchObject({ outcome: 'saved' })
  expect(await call('link_work', { ...remove, operation_id: 'remove-replacement', link_id: '8002' })).toMatchObject({ outcome: 'saved' })
  expect(await call('link_work', remove)).toMatchObject({ code: 'already-saved' })
  expect(f.requests.filter(request => request.method === 'DELETE' && request.path === 'issueLink/8001')).toHaveLength(1)

  f.controls.loseLink = true
  const superseded = { ...add, operation_id: 'superseded' }
  expect(await call('link_work', superseded)).toMatchObject({ code: 'unconfirmed' })
  expect(await call('link_work', superseded)).toMatchObject({ code: 'already-saved' })
  f.links.delete('8003')
  expect(await call('link_work', superseded)).toMatchObject({ code: 'unconfirmed' })
  expect(f.links.size).toBe(0)

  f.controls.wrongCreate = true
  const wrong = { ...create, operation_id: 'wrong-create' }
  const contradicted = await call('create_work', wrong)
  expect(contradicted).toMatchObject({ code: 'unconfirmed' })
  const restarted = await f.connect()
  const beforeRetry = f.requests.length
  expect(await restarted.call('create_work', wrong)).toEqual(contradicted)
  expect(f.requests).toHaveLength(beforeRetry)
}, 30_000)

it('answers multiple entries in one native Jira code block', async () => {
  const f = await fixture()
  const { call } = await f.connect()
  const { card: { id: card_id } } = await call('create_work', {
    provider: 'jira', operation_id: 'create', name: 'Code block decisions',
  })
  const issue = f.issues.get('60001')!
  const code = {
    type: 'codeBlock', attrs: { language: 'text' },
    content: [{ type: 'text', text: 'D1 [Open]: First?\nD2 [Open]: Second?\nD3 [Open]: Leave intact?' }],
  }
  issue.fields[config.fields.decisions] = { type: 'doc', version: 1, content: [code] }
  expect(await call('update_work', { kind: 'jira_edit', card_id, operation_id: 'answer',
    answers: [{ id: 'D1', answer: 'Yes.\nKeep the formatting.' }, { id: 'D2', answer: 'No.' }],
  })).toMatchObject({ outcome: 'saved' })
  expect(issue.fields[config.fields.decisions].content).toEqual([{
    ...code, content: [{ type: 'text', text: 'D1 [Answered]: First?\n  Answer: Yes.\n    Keep the formatting.\nD2 [Answered]: Second?\n  Answer: No.\nD3 [Open]: Leave intact?' }],
  }])
})

it('refuses active destinations for a blocked Decision and allows Block', async () => {
  const f = await fixture()
  const { call } = await f.connect()
  const { card: { id: card_id } } = await call('create_work', {
    provider: 'jira', operation_id: 'create', name: 'Blocked decision', owner: 'Avery', description: 'Run the checks.',
  })
  const issue = f.issues.get('60001')!
  issue.fields.status = { name: 'Decision' }
  issue.fields[config.fields.decisions] = 'D1 [Answered]: Resume?\n  Answer: Yes.'
  const answer = (to: string, revisions = {}) => call('transition_work', {
    card_id, operation_id: to, verb: 'Answer Decision', to, evidence: 'Checks are complete.', ...revisions,
  })
  issue.fields[config.fields.blockerType] = { value: 'Actor' }
  issue.fields[config.fields.blockerTarget] = 'team:reviewers'
  issue.fields[config.fields.blockerCondition] = 'A reviewer grants access.'
  for (const to of ['Queued', 'In Progress', 'Ready for Review', 'Waiting for Prod Release', 'Verify in Prod']) {
    const revisions = to === 'Verify in Prod' ? { required_revision: 'rev-a', live_revision: 'rev-a' } : {}
    expect(await answer(to, revisions)).toMatchObject({ outcome: 'not-saved', message: expect.stringContaining('Clear the primary blocker') })
  }
  expect(await call('transition_work', { card_id, operation_id: 'block', verb: 'Block', ...typedWait }))
    .toMatchObject({ outcome: 'saved', card: { status: 'Waiting For', blocker: { type: 'Actor' } } })
})

it.each([false, true])('answers a Jira decision with native soft breaks=%s and preserves option marks', async softBreaks => {
  const f = await fixture()
  const { call } = await f.connect()
  const created = await call('create_work', { provider: 'jira', operation_id: 'create', name: 'Decision layouts' })
  const issue = f.issues.get('60001')!
  const line = (text: string) => ({ type: 'text', text })
  const option = { ...line('  Option: East '), marks: [{ type: 'link', attrs: { href: 'https://example.test/east' } }] }
  const d2 = line('D2 [Open]: Choose a label?')
  const br = { type: 'hardBreak' }
  const para = (...content: Record<string, unknown>[]) => ({ type: 'paragraph', content })
  const header = line('D1 [Open]: Choose a region?')
  issue.fields[config.fields.decisions] = { type: 'doc', version: 1,
    content: softBreaks ? [para(header, br, option, br, d2)] : [para(header), para(option), para(d2)] }
  const result = await call('update_work', { card_id: created.card.id, operation_id: 'answer', kind: 'jira_edit',
    answers: [{ id: 'D1', answer: 'East' }] })
  expect(result).toMatchObject({ outcome: 'saved', card: { decision_questions: [
    { id: 'D1', question: 'Choose a region?', options: ['East  (https://example.test/east)'], answer: 'East' }, { id: 'D2', question: 'Choose a label?' },
  ] } })
  expect(issue.fields[config.fields.decisions].content.flatMap((node: { content: unknown[] }) => node.content))
    .toEqual(expect.arrayContaining([option, d2]))
  const savedOption = issue.fields[config.fields.decisions].content.flatMap((node: { content: unknown[] }) => node.content)
    .find((node: { text?: string }) => node.text?.startsWith('  Option:'))
  expect(JSON.stringify(savedOption)).toBe(JSON.stringify(option))
}, 30_000)



it('checks the live project before fetching moved ticket content or comments', async () => {
  const f = await fixture()
  const { client, call } = await f.connect()
  const create = { provider: 'jira', operation_id: 'create', name: 'Moved ticket' }
  const { card: { id: card_id } } = await call('create_work', create)
  const schema = (await client.listTools()).tools.find(tool => tool.name === 'get_work')!.inputSchema
  const validate = addFormats(new Ajv({ strict: false })).compile(schema)
  expect(validate({ card_id, details: false })).toBe(true)
  for (const options of [{ lease_token: 'lease' }, { refresh: false }]) {
    expect(validate({ card_id, ...options })).toBe(false)
    const before = f.requests.length
    const result = await client.callTool({ name: 'get_work', arguments: { card_id, ...options } })
    expect(result.isError).toBe(true)
    expect(f.requests).toHaveLength(before)
  }
  const legacyId = { card_id: 'a'.repeat(32) }
  expect(validate(legacyId)).toBe(false)
  const beforeLegacyRead = f.requests.length
  expect((await client.callTool({ name: 'get_work', arguments: legacyId })).isError).toBe(true)
  expect(f.requests).toHaveLength(beforeLegacyRead)
  f.issues.get('60001')!.fields.project = { id: '10002' }
  const before = f.requests.length
  expect(await call('get_work', { card_id, implementation_contract: {} })).toMatchObject({ outcome: 'unavailable' })
  expect(await call('update_work', { card_id, kind: 'jira_edit', operation_id: 'edit', note: 'Note' })).toMatchObject({ outcome: 'not-saved' })
  expect(await call('transition_work', { card_id, operation_id: 'move', verb: 'Prioritize' })).toMatchObject({ outcome: 'not-saved' })
  expect(await call('link_work', { card_id, operation_id: 'link', action: 'remove', link_id: '8001' })).toMatchObject({ outcome: 'not-saved' })
  expect(await call('create_work', create)).toMatchObject({ code: 'unconfirmed' })
  const projectLookup = { method: 'GET', path: 'issue/60001', fields: 'project' }
  expect(f.requests.slice(before)).toEqual([
    projectLookup, // get_work
    projectLookup, // update_work
    { method: 'GET', path: 'issue/60001/transitions', fields: null },
    projectLookup, // transition_work checks the project before reading issue fields or dispatching
    projectLookup, // link_work
    { method: 'POST', path: 'search/jql', fields: null },
  ])
}, 30_000)


it('withholds a comment fetched while the issue moves projects', async () => {
  const f = await fixture()
  const { call } = await f.connect()
  const { card: { id: card_id } } = await call('create_work', { provider: 'jira', operation_id: 'create', name: 'Moving ticket' })
  f.controls.moveDuringComments = true
  const result = await call('get_work', { card_id })
  expect(result).toMatchObject({ warnings: expect.arrayContaining([expect.stringContaining('comments')]) })
  expect(result).not.toHaveProperty('comments')
  expect(JSON.stringify(result)).not.toContain('Destination project comment')
  expect(f.requests.slice(-2)).toEqual([
    { method: 'GET', path: 'issue/60001/comment', fields: null },
    { method: 'GET', path: 'issue/60001', fields: 'project' },
  ])
}, 30_000)


it.each([
  ['Answer Decision', 'Decision'],
  ['Resolve Wait', 'Waiting For'],
])('requires submission evidence when %s enters Ready for Review', async (verb, status) => {
  const f = await fixture()
  const { call } = await f.connect()
  const { card: { id: card_id } } = await call('create_work', {
    provider: 'jira', operation_id: 'create', name: 'Review entry', owner: 'Avery',
  })
  const issue = f.issues.get('60001')!
  issue.fields.status = { name: status }
  issue.fields[config.fields.decisions] = 'D1 [Answered]: Ship the change?\n  Answer: Yes.'
  const input = { card_id, operation_id: 'submit', verb, to: 'Ready for Review' }
  expect(await call('transition_work', input)).toMatchObject({
    outcome: 'not-saved', message: expect.stringContaining('requires evidence'),
  })
  expect(issue.fields.status.name).toBe(status)
  expect(await call('transition_work', { ...input, operation_id: 'submit-with-evidence', evidence: 'The completed work and test results are attached for review.' }))
    .toMatchObject({ outcome: 'saved', card: { status: 'Ready for Review' } })
})

it('requires source text for a native Jira blocker condition', async () => {
  const f = await fixture()
  const { call } = await f.connect()
  const { card: { id: card_id } } = await call('create_work', {
    provider: 'jira', operation_id: 'create', name: 'Native blocker', owner: 'Avery',
  })
  expect(await call('transition_work', { card_id, operation_id: 'prioritize', verb: 'Prioritize' }))
    .toMatchObject({ outcome: 'saved' })
  const issue = f.issues.get('60001')!
  issue.fields[config.fields.blockerType] = { value: 'Actor' }
  issue.fields[config.fields.blockerTarget] = 'team:reviewers'
  const content = [{ type: 'mediaInline' }, { type: 'emoji', attrs: { shortName: ':thumbsup:' } }]
  issue.fields[config.fields.blockerCondition] = { type: 'doc', version: 1, content: [{ type: 'paragraph', content }] }
  const read = await call('get_work', { card_id })
  expect(read.card).not.toHaveProperty('blocker')
  expect(read.card.external_blocker_fields.unblocks_when).toBe('[Rich content in Jira]:thumbsup:')
  issue.fields[config.fields.blockerCondition].content.push({
    type: 'paragraph', content: [{ type: 'text', text: 'A reviewer grants access.' }],
  })
  expect(await call('get_work', { card_id })).toMatchObject({ outcome: 'available', card: {
    status: 'To Do', blocker: { unblocks_when: '[Rich content in Jira]:thumbsup:\nA reviewer grants access.' },
  } })
})

it('requires typed Block arguments and confirms the Jira wait before and after the screenless move', async () => {
  const f = await fixture()
  const { client, call } = await f.connect()
  const { card: { id: card_id } } = await call('create_work', {
    provider: 'jira', operation_id: 'create', name: 'Typed Block fixture', owner: 'Avery',
  })
  const issue = f.issues.get('60001')!
  issue.fields.status = { name: 'In Progress' }
  const block = { card_id, operation_id: 'block', verb: 'Block' }
  const writes = () => f.requests.filter(request => request.method !== 'GET' && request.path.startsWith('issue/60001'))
  for (const invalid of [{}, { blocker: typedWait.blocker }, { ...typedWait, next_check_in: '2026-02-30' }]) {
    expect(await client.callTool({ name: 'transition_work', arguments: { ...block, ...invalid } })).toMatchObject({ isError: true })
  }
  expect(writes()).toHaveLength(0)
  f.controls.beforeWrite = 'PUT issue/60001'
  const input = { ...block, ...typedWait }
  expect(await call('transition_work', input)).toMatchObject({ outcome: 'partially-saved', code: 'unconfirmed' })
  expect(writes().map(request => request.path)).toEqual(['issue/60001'])
  expect(await call('transition_work', input)).toMatchObject({ outcome: 'partially-saved', code: 'invalid-work' })
  const fresh = { ...input, operation_id: 'fresh-block' }
  f.controls.loseEdit = true
  expect(await call('transition_work', fresh)).toMatchObject({ outcome: 'saved', card: { status: 'Waiting For' } })
  expect(writes().map(request => request.path)).toEqual(['issue/60001', 'issue/60001', 'issue/60001/transitions'])
  expect(await call('get_work', { card_id, details: false })).toMatchObject({ outcome: 'available', card: {
    status: 'Waiting For', blocker: typedWait.blocker, due_date: typedWait.next_check_in,
  } })
  expect(await call('transition_work', fresh)).toMatchObject({ outcome: 'saved', code: 'already-saved' })
  expect(writes()).toHaveLength(3)
})

it.each(['unchanged', 'blocker', 'date'])('reconciles a staged Block retry with Jira fields %s', async change => {
  const f = await fixture()
  const { call } = await f.connect()
  const { card: { id: card_id } } = await call('create_work', {
    provider: 'jira', operation_id: 'create', name: 'Staging retry fixture', owner: 'Avery',
  })
  const issue = f.issues.get('60001')!
  issue.fields.status = { name: 'In Progress' }
  const input = { card_id, operation_id: 'block', verb: 'Block', ...typedWait }
  f.controls.loseStagingRead = true
  expect(await call('transition_work', input)).toMatchObject({ outcome: 'partially-saved', code: 'unconfirmed' })
  const target = change === 'blocker' ? 'team:other' : typedWait.blocker.target
  const date = change === 'date' ? '2026-12-02' : typedWait.next_check_in
  issue.fields[config.fields.blockerTarget] = target
  issue.fields.duedate = date
  expect(await call('transition_work', input)).toMatchObject(change === 'unchanged'
    ? { outcome: 'saved' }
    : { outcome: 'partially-saved', code: 'invalid-work' })
  const writes = f.requests.filter(request => request.method !== 'GET' && request.path.startsWith('issue/60001'))
  expect(writes.map(request => request.path)).toEqual(change === 'unchanged'
    ? ['issue/60001', 'issue/60001/transitions'] : ['issue/60001'])
  expect(await call('get_work', { card_id, details: false })).toMatchObject({ card: {
    status: change === 'unchanged' ? 'Waiting For' : 'In Progress', blocker: { ...typedWait.blocker, target }, due_date: date,
  } })
})

it('requires actual description text for Queue and Start', async () => {
  const f = await fixture()
  const { call } = await f.connect()
  const { card: { id: card_id } } = await call('create_work', {
    provider: 'jira', operation_id: 'create', name: 'Rich content only', owner: 'Avery',
  })
  const issue = f.issues.get('60001')!
  const paragraph = { type: 'paragraph', content: [{ type: 'mediaInline' }, { type: 'mention', attrs: { text: '@Avery' } }, { type: 'inlineCard', attrs: { url: 'https://example.test' } }] }
  issue.fields.description = { type: 'doc', version: 1, content: [paragraph] }
  expect(await call('get_work', { card_id })).toMatchObject({ card: { description: '[Rich content in Jira]@Averyhttps://example.test' } })
  const move = (verb: string) => call('transition_work', { card_id, operation_id: verb, verb, evidence: 'Work began.' })
  expect(await move('Prioritize')).toMatchObject({ outcome: 'saved' })
  expect(await move('Queue')).toMatchObject({ outcome: 'not-saved', message: expect.stringContaining('require instructions') })
  issue.fields.status = { name: 'Queued' }
  expect(await move('Start')).toMatchObject({ outcome: 'not-saved', message: expect.stringContaining('require instructions') })
  issue.fields.description.content.push({ type: 'paragraph', content: [{ type: 'text', text: 'Run the checks and confirm they pass.' }] })
  expect(await move('Start')).toMatchObject({ outcome: 'saved', card: { status: 'In Progress' } })
})

it('scopes transition revisions and disposition to their supported paths', async () => {
  const f = await fixture()
  const { client, call } = await f.connect()
  const { card: { id: card_id } } = await call('create_work', { provider: 'jira', operation_id: 'create', name: 'Ticket' })
  const schema = (await client.listTools()).tools.find(tool => tool.name === 'transition_work')!.inputSchema
  const validate = addFormats(new Ajv({ strict: false })).compile(schema)
  const revisions = { required_revision: 'rev-a', live_revision: 'rev-a' }
  for (const verb of jiraVerbs) {
    expect(validate({ card_id, operation_id: 'check', verb, ...revisions })).toBe(verb === 'Deployed')
    const destinations = jiraTransitions[verb][1]
    const args = { card_id, operation_id: 'check', verb }
    expect(validate(args)).toBe(destinations.length === 1 && verb !== 'Block')
    if (verb === 'Block') expect(validate({ ...args, ...typedWait })).toBe(true)
    for (const to of destinations) expect(validate({ ...args, to })).toBe(destinations.length > 1)
  }
  const before = f.requests.length
  for (const field of ['required_revision', 'live_revision']) {
    const result = await client.callTool({ name: 'transition_work',
      arguments: { card_id, operation_id: field, verb: 'Queue', [field]: 'rev-a' } })
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result.content)).toContain('Revision arguments')
  }
  for (const verb of ['Answer Decision', 'Resolve Wait']) {
    const allowed = ['Queued', 'In Progress', 'Ready for Review', 'Waiting for Prod Release', 'Verify in Prod']
    if (verb === 'Resolve Wait') allowed.push('To Do', 'Decision')
    const forbidden = ['Backlog', 'Waiting For', ...(verb === 'Answer Decision' ? ['To Do', 'Decision'] : [])]
    for (const to of forbidden) {
      const args = { card_id, operation_id: 'interrupt', verb, to }
      expect(validate(args)).toBe(false)
      expect((await client.callTool({ name: 'transition_work', arguments: args })).isError).toBe(true)
    }
    for (const to of allowed) {
      expect(validate({ card_id, operation_id: 'interrupt', verb, to })).toBe(true)
    }
  }
  for (const verb of jiraVerbs) {
    const to = verb === 'Answer Decision' || verb === 'Resolve Wait' ? 'Verify in Prod' : undefined
    expect(validate({ card_id, operation_id: 'check', verb, ...(to ? { to } : {}), disposition: 'Work reconciled.' }))
      .toBe(['Park', 'Cancel', 'Stop and Requeue'].includes(verb))
    if (to) {
      expect(validate({ card_id, operation_id: 'check', verb, to, ...revisions })).toBe(true)
      expect(validate({ card_id, operation_id: 'check', verb, to: 'Waiting for Prod Release', ...revisions })).toBe(false)
    }
  }
  expect((await client.callTool({ name: 'transition_work',
    arguments: { card_id, operation_id: 'check', verb: 'Prioritize', disposition: 'Unrelated.' } })).isError).toBe(true)
  expect(f.requests).toHaveLength(before)
}, 30_000)



it.each([
  ['Answer Decision', 'Decision'],
  ['Resolve Wait', 'Waiting For'],
])('requires release evidence when resuming through %s', async (verb, status) => {
  const f = await fixture()
  const { call } = await f.connect()
  const { card: { id: card_id } } = await call('create_work', {
    provider: 'jira', operation_id: 'create', name: 'Resume release', owner: 'Avery',
  })
  const issue = f.issues.get('60001')!
  issue.fields[config.fields.decisions] = 'D1 [Answered]: Resume?\n  Answer: Yes.'
  const input = { card_id, verb }
  issue.fields.status = { name: status }
  const release = { ...input, operation_id: 'release', to: 'Waiting for Prod Release' }
  expect(await call('transition_work', release)).toMatchObject({ outcome: 'not-saved', message: expect.stringContaining('requires evidence') })
  expect(await call('transition_work', { ...release, evidence: 'The completed work is accepted for release.' }))
    .toMatchObject({ outcome: 'saved', card: { status: 'Waiting for Prod Release' } })

  issue.fields.status = { name: status }
  const verify = { ...input, operation_id: 'verify', to: 'Verify in Prod', evidence: 'Production is ready for verification.' }
  expect(await call('transition_work', verify)).toMatchObject({ outcome: 'not-saved', message: expect.stringContaining('exact required revision') })
  expect(await call('transition_work', { ...verify, required_revision: 'rev-a', live_revision: 'rev-b' }))
    .toMatchObject({ outcome: 'not-saved', message: expect.stringContaining('exact required revision') })
  expect(await call('transition_work', { ...verify, required_revision: 'rev-a', live_revision: 'rev-a' }))
    .toMatchObject({ outcome: 'saved', card: { status: 'Verify in Prod' } })
  expect(JSON.stringify(issue.comments.at(-1)?.body)).toContain('Live revision: rev-a')
})

it('uses immutable link target identity for historical keys, blockers, and recovery', async () => {
  const f = await fixture()
  const { call } = await f.connect()
  const create = (name: string) => call('create_work', { provider: 'jira', operation_id: name, name })
  const { card: { id: card_id } } = await create('Source')
  const { card: { id: target_id } } = await create('Target')
  f.historicalKeys.set('OLD-1', '60001')
  f.historicalKeys.set('OLD-2', '60002')
  const add = { card_id, action: 'add', direction: 'outward', type: 'Blocks', target_key: 'OLD-2' }
  expect(await call('link_work', { ...add, operation_id: 'self', target_key: 'OLD-1' })).toMatchObject({ outcome: 'not-saved' })
  const blocker = { type: 'Event', target: 'deploy', unblocks_when: 'Release completes' }
  expect(await call('update_work', { card_id: target_id, operation_id: 'block', kind: 'jira_edit', blocker })).toMatchObject({ outcome: 'saved' })
  expect(await call('link_work', { ...add, operation_id: 'blocked' })).toMatchObject({
    outcome: 'not-saved', message: expect.stringContaining('primary blocker'),
  })
  expect(await call('update_work', { card_id: target_id, operation_id: 'clear', kind: 'jira_edit', blocker: null })).toMatchObject({ outcome: 'saved' })
  f.controls.loseLink = true
  const pending = { ...add, operation_id: 'lost' }
  expect(await call('link_work', pending)).toMatchObject({ code: 'unconfirmed' })
  const saved = await call('link_work', pending)
  expect(saved).toMatchObject({ code: 'already-saved', card: { links: [{ target_key: 'WORK-2' }] } })
  expect(saved.card.links[0]).not.toHaveProperty('target_id')
  expect(await call('link_work', { ...add, operation_id: 'duplicate', target_key: 'WORK-2' })).toMatchObject({ outcome: 'saved' })
  expect(f.requests.filter(request => request.method === 'POST' && request.path === 'issueLink')).toHaveLength(1)
}, 30_000)


it.each([
  ['update_work', 'another author'], ['transition_work', 'another author'],
  ['update_work', 'before dispatch'], ['transition_work', 'before dispatch'],
])('rejects an identical comment during %s readback when it is from %s', async (tool, reason) => {
  const f = await fixture()
  const { call } = await f.connect()
  const { card: { id: card_id } } = await call('create_work', {
    provider: 'jira', operation_id: 'create', name: 'Ticket', owner: 'Avery', description: 'Ready for work',
  })
  f.controls.omitComment = true
  if (reason === 'another author') f.controls.delayedCommentAuthor = 'human-account'
  else f.controls.delayedCommentTime = '2020-01-01T00:00:00Z'
  const edit = tool === 'update_work'
  f.controls.delayedComment = edit
    ? 'Matching note\n\nRecorded via Tin Star (Fixture agent)'
    : 'Fast-track via Tin Star (Fixture agent)\nEvidence: Matching note'
  const args = edit ? { kind: 'jira_edit', name: 'New title', note: 'Matching note' }
    : { verb: 'Fast-track', evidence: 'Matching note' }
  expect(await call(tool, { card_id, operation_id: 'change', ...args })).toMatchObject({
    code: 'unconfirmed', message: expect.stringContaining('did not confirm the requested comment'),
  })
}, 30_000)


it.each([false, true])('recovers note-only writes without reposting (unchanged fields: %s)', async unchanged => {
  const f = await fixture()
  const { call } = await f.connect()
  const description = '{"password":"two word passphrase"} and password: "longfirstword secondword"\nATATTabcdefghijklmnop0123456789 ATCTTabcdefghijklmnop0123456789 github_pat_1234567890abcdef1234567890abcdef Basic Zml4dHVyZTpwYXNzd29yZA==\nEVENTS_JIRA_WEBHOOK_SECRET=fixtureWebhookValue Authorization=fixtureAuthValue\nEVENTS_JIRA_WEBHOOK_SECRET=\'quoted fixture value\'\nPASSWORD="first\nTOKEN=123\n\'TOKEN\'=\'inner\'\nprivate-tail"\nPASSWORD="first\nprivate-tail TOKEN=" trailing prose\n"ordinary quotation"\nEVENTS_JIRA_WEBHOOK_SECRET="clipped\nAUTHORIZATION="second fixture value"\nPASSWORD="clipped\nTOKEN="first\nprivate-tail")\nPASSWORD="clipped {"TOKEN":"opaque phrase"}\nTOKEN=4821 PASSWORD=a!b count=4821 "TOKEN": opaqueValue (PASSWORD=prefix]suffix) ["TOKEN": prefix)suffix]\nPASSWORD=]]}> TOKEN=opaque]] (PASSWORD=]]>) end\n{"password":123456789,"count":123456789,"token":-1.2e+3}\nPASSWORD=firstValue,TOKEN: secondValue, "API KEY" = thirdValue,"SECRET": fourthValue end\nAuthorization: Basic dTpw and Authorization=Basic YTpiYw== done\nAuthorization:\n  Basic dTpw\nBasic YTpiYw==\nAuthorization: Basic\n  dTpw\nBasic dTpw.\nBasic YTpiYw==, next\nBasic information\nBasic configuration is required\nAuthorization: Bearer a7X9\nAuthorization:\n  Bearer\n  b8Y0\nBearer witness\nPassword: admin rotated yesterday\nD2 [Open]: What follows?'
  const { card } = await call('create_work', { provider: 'jira', operation_id: 'create', name: 'Token: TTL tuning', description })
  const projectedDescription = '{"password":"[credential omitted]"} and password: [credential omitted]\n[credential omitted] [credential omitted] [credential omitted] [credential omitted]\nEVENTS_JIRA_WEBHOOK_SECRET=[credential omitted] Authorization=[credential omitted]\nEVENTS_JIRA_WEBHOOK_SECRET=[credential omitted]\nPASSWORD=[credential omitted]\nPASSWORD=[credential omitted] trailing prose\n"ordinary quotation"\nEVENTS_JIRA_WEBHOOK_SECRET=[credential omitted]\nAUTHORIZATION=[credential omitted]\nPASSWORD=[credential omitted]\nTOKEN=[credential omitted])\nPASSWORD=[credential omitted]{"TOKEN":"[credential omitted]"}\nTOKEN=[credential omitted] PASSWORD=[credential omitted] count=4821 "TOKEN": "[credential omitted]" (PASSWORD=[credential omitted]) ["TOKEN": "[credential omitted]"]\nPASSWORD=[credential omitted] TOKEN=[credential omitted] (PASSWORD=[credential omitted]) end\n{"password":"[credential omitted]","count":123456789,"token":"[credential omitted]"}\nPASSWORD=[credential omitted],TOKEN: [credential omitted], "API KEY" = "[credential omitted]","SECRET": "[credential omitted]" end\nAuthorization: [credential omitted] and Authorization=[credential omitted] done\nAuthorization:\n  [credential omitted]\n[credential omitted]\nAuthorization: [credential omitted]\n[credential omitted].\n[credential omitted], next\nBasic information\nBasic configuration is required\nAuthorization: [credential omitted]\nAuthorization:\n  [credential omitted]\nBearer witness\nPassword: [credential omitted] rotated yesterday\nD2 [Open]: What follows?'
  expect(card).toMatchObject({ name: 'Token: [credential omitted] tuning', description: projectedDescription })
  expect(await call('get_work', { card_id: card.id })).toMatchObject({ card: { description: projectedDescription } })
  expect(f.requests.some(request => request.path === 'serverInfo')).toBe(false)
  const edit = { kind: 'jira_edit', card_id: card.id, note: 'Confirm this comment', ...(unchanged ? { name: 'Token: TTL tuning' } : {}) }
  f.controls.loseEdit = true
  expect(await call('update_work', { ...edit, operation_id: 'saved-note' })).toMatchObject({ code: 'unconfirmed' })
  expect(await call('update_work', { ...edit, operation_id: 'saved-note' })).toMatchObject({ code: 'already-saved' })
  f.controls.omitComment = true
  f.controls.loseEdit = true
  const missing = { ...edit, note: 'Missing comment', operation_id: 'missing-note' }
  expect(await call('update_work', missing)).toMatchObject({ code: 'unconfirmed' })
  expect(await call('update_work', missing)).toMatchObject({ code: 'unconfirmed' })
  expect(f.requests.filter(request => request.method === 'PUT')).toHaveLength(2)
}, 30_000)


it('persists only Jira operation kinds and dispatch marks', async () => {
  const f = await fixture()
  const { call } = await f.connect()
  const { card: { id: card_id } } = await call('create_work', {
    provider: 'jira', operation_id: 'create', name: 'Original private title', description: 'Original private description', owner: 'Avery',
  })
  expect(await call('transition_work', { card_id, operation_id: 'prioritize', verb: 'Prioritize' })).toMatchObject({ outcome: 'saved' })
  expect(await call('update_work', { card_id, operation_id: 'all-fields', kind: 'jira_edit', name: 'Updated private title',
    description: 'Updated private description', owner: 'Taylor', add_questions: [{ id: 'D1', question: 'Private decision' }],
    blocker: { type: 'Event', target: 'private:event', unblocks_when: 'Private unblock condition' },
  })).toMatchObject({ outcome: 'saved' })
  const raw = await readFile(join(f.root, 'workflow-create-receipts.json'), 'utf8')
  for (const value of ['Original private title', 'Original private description', 'Updated private title', 'Updated private description',
    'Avery', 'Taylor', 'Private decision', 'Event', 'private:event', 'Private unblock condition', 'Backlog', 'To Do']) {
    expect(raw).not.toContain(value)
  }
  expect(Object.values(JSON.parse(raw))).toEqual([
    { input: 'create', jiraWork: { dispatched: true } },
    { input: 'transition', jiraWork: { dispatched: true } },
    { input: 'edit', jiraWork: { dispatched: true } },
  ])
}, 30_000)

it('resolves a named TSW transition when Jira translates the destination status', async () => {
  const f = await fixture()
  const { call } = await f.connect()
  const { card: { id: card_id } } = await call('create_work', {
    provider: 'jira', operation_id: 'create', name: 'TSW shape', owner: 'Avery',
    description: 'Run the listed transition.\nSuccess: the destination status matches.',
  })
  const issue = f.issues.get('60001')!
  // Live GET /issue/TSW-2/transitions while Backlog, plus one unavailable same-named row.
  const backlog = [
    { id: '99', name: 'Prioritize', to: { id: '10005', name: 'To Do' }, isAvailable: false },
    { id: '2', name: 'Prioritize', to: { id: '10997', name: 'To Do' }, isAvailable: true },
    { id: '4', name: 'Fast-track', to: { id: '10998', name: 'Queued' }, isAvailable: true },
    { id: '38', name: 'Cancel', to: { id: '11006', name: 'Canceled' }, isAvailable: true },
  ]
  f.controls.transitionList = backlog
  expect(await call('transition_work', { card_id, operation_id: 'prioritize', verb: 'Prioritize' })).toMatchObject({ outcome: 'saved', card: { status: 'To Do' } })
  expect(f.controls.lastTransitionId).toBe('2')
  const queued = [
    { id: '5', name: 'Start', to: { id: '10999', name: 'In Progress' }, isAvailable: true },
    { id: '13', name: 'Request Decision', to: { id: '11000', name: 'Decision' }, isAvailable: true },
    { id: '14', name: 'Block', to: { id: '11001', name: 'Waiting For' }, isAvailable: true },
    { id: '28', name: 'Dequeue', to: { id: '10997', name: 'To Do' }, isAvailable: true },
    { id: '31', name: 'Return for Preparation', to: { id: '10997', name: 'To Do' }, isAvailable: true },
    { id: '38', name: 'Cancel', to: { id: '11006', name: 'Canceled' }, isAvailable: true },
  ]
  issue.fields.status = { name: 'Queued' }
  f.controls.transitionList = queued
  expect(await call('transition_work', { card_id, operation_id: 'dequeue', verb: 'Dequeue' })).toMatchObject({ outcome: 'saved', card: { status: 'To Do' } })
  expect(f.controls.lastTransitionId).toBe('28')
  issue.fields.status = { name: 'Queued' }
  expect(await call('transition_work', { card_id, operation_id: 'start', verb: 'Start', evidence: 'The listed transition ran.' })).toMatchObject({ outcome: 'saved', card: { status: 'In Progress' } })
  expect(f.controls.lastTransitionId).toBe('5')
  issue.fields.status = { name: 'Queued' }
  issue.fields[config.fields.decisions] = 'D1 [Open]: Which option?'
  expect(await call('transition_work', { card_id, operation_id: 'decide', verb: 'Request Decision' })).toMatchObject({ outcome: 'saved', card: { status: 'Decision' } })
  expect(f.controls.lastTransitionId).toBe('13')
  issue.fields.status = { name: 'Backlog' }
  f.controls.transitionList = backlog.filter(transition => transition.id !== '2')
  expect(await call('transition_work', { card_id, operation_id: 'missing', verb: 'Prioritize' })).toMatchObject({
    outcome: 'not-saved', message: expect.stringContaining('does not offer the requested named transition'),
  })
})

it.each([undefined, 'lost', 'unreadable'] as const)('confirms the dedicated audit comment from Jira readback with response %s', async commentResponse => {
  const f = await fixture()
  const { call } = await f.connect()
  const { card: { id: card_id } } = await call('create_work', {
    provider: 'jira', operation_id: 'create', name: 'Audit comment', owner: 'Avery',
    description: 'Run the transition.\nSuccess: status and the audit comment are stored.',
  })
  const issue = f.issues.get('60001')!
  issue.fields.status = { name: 'Queued' }
  const evidence = 'The run finished.\n\nKept on TSW-1.'
  const input = { card_id, operation_id: 'start', verb: 'Start', evidence }
  f.controls.commentResponse = commentResponse
  expect(await call('transition_work', input)).toMatchObject({ outcome: 'saved', code: 'confirmed', card: { status: 'In Progress' } })
  expect(issue.comments).toHaveLength(1)
  const stored = issue.comments[0].body
  expect(stored.content).toContainEqual({ type: 'paragraph' })
  const writes = () => f.requests.filter(request => request.method === 'POST' && request.path.startsWith('issue/60001/'))
  expect(writes().map(request => request.path)).toEqual(['issue/60001/transitions', 'issue/60001/comment'])

  expect(await call('transition_work', input)).toMatchObject({ outcome: 'saved', code: 'already-saved' })
  issue.comments.unshift(...Array.from({ length: 50 }, (_, i) => ({ id: `new-${i}`, body: 'Newer comment' })))
  expect(await call('transition_work', input)).toMatchObject({
    outcome: 'saved', code: 'already-saved', card: { status: 'In Progress' },
  })
  expect(writes()).toHaveLength(2)

  issue.fields.status = { name: 'Queued' }
  f.controls.omitComment = true
  expect(await call('transition_work', { ...input, operation_id: 'start-missing' })).toMatchObject({
    code: 'unconfirmed', message: expect.stringContaining('did not confirm the requested comment'),
  })
  expect(writes()).toHaveLength(4)
})

it('records a rejected audit POST even when a matching note arrives during the transition', async () => {
  const f = await fixture()
  const { call } = await f.connect()
  const { card: { id: card_id } } = await call('create_work', {
    provider: 'jira', operation_id: 'create', name: 'Audit comment', owner: 'Avery', description: 'Ready for work',
  })
  const input = { card_id, operation_id: 'fast-track', verb: 'Fast-track', evidence: 'Ready for work' }
  f.controls.delayedComment = 'Fast-track via Tin Star (Fixture agent)\nEvidence: Ready for work'
  f.controls.commentResponse = 'rejected'
  const result = await call('transition_work', input)
  expect(result).toMatchObject({ outcome: 'partially-saved', message: expect.stringContaining('rejected the audit comment (HTTP 403)') })
  expect((await call('get_work', { card_id })).card.status).toBe('Queued')
  const beforeRetry = f.requests.length
  expect(await call('transition_work', input)).toEqual(result)
  expect(f.requests).toHaveLength(beforeRetry)
})

it.each(['initial', 'matching retry', 'missing retry'])('checks the destination after the audit read on a %s', async mode => {
  const f = await fixture()
  const { call } = await f.connect()
  const { card: { id: card_id } } = await call('create_work', {
    provider: 'jira', operation_id: 'create', name: 'Audit comment', owner: 'Avery', description: 'Ready for work',
  })
  const input = { card_id, operation_id: 'fast-track', verb: 'Fast-track', evidence: 'Ready for work' }
  if (mode !== 'initial') expect(await call('transition_work', input)).toMatchObject({ outcome: 'saved' })
  const issue = f.issues.get('60001')!
  if (mode === 'missing retry') issue.comments.length = 0
  f.controls.statusDuringCommentRead = 'Backlog'
  expect(await call('transition_work', input)).toMatchObject({
    outcome: 'partially-saved', code: 'unconfirmed', message: expect.stringContaining('destination status'),
  })
  expect(f.requests.filter(request => request.method === 'POST' && request.path === 'issue/60001/comment')).toHaveLength(1)
})

it.each(['acknowledged', 'wrong-id', 'lost'] as const)('distinguishes audit writes from an earlier matching note with a %s response', async mode => {
  const f = await fixture()
  const { call } = await f.connect()
  const { card: { id: card_id } } = await call('create_work', {
    provider: 'jira', operation_id: 'create', name: 'Audit comment', owner: 'Avery', description: 'Ready for work',
  })
  const evidence = 'Ready for work'
  f.controls.delayedComment = `Fast-track via Tin Star (Fixture agent)\nEvidence: ${evidence}`
  f.controls.commentResponse = mode === 'acknowledged' ? undefined : mode
  f.controls.omitComment = mode === 'lost'
  const result = await call('transition_work', { card_id, operation_id: 'fast-track', verb: 'Fast-track', evidence })
  expect(result).toMatchObject(mode === 'acknowledged'
    ? { outcome: 'saved', card: { status: 'Queued' } }
    : { outcome: 'partially-saved', code: 'unconfirmed', message: expect.stringContaining('did not confirm the requested comment') })
  expect(f.issues.get('60001')!.comments).toHaveLength(mode === 'lost' ? 1 : 2)
})

it('reconciles an unaudited transition with a lost response only on retry', async () => {
  const f = await fixture()
  const { call } = await f.connect()
  const { card: { id: card_id } } = await call('create_work', {
    provider: 'jira', operation_id: 'create', name: 'Prioritize', owner: 'Avery',
  })
  const input = { card_id, operation_id: 'prioritize', verb: 'Prioritize' }
  f.controls.loseEdit = true
  expect(await call('transition_work', input)).toMatchObject({ outcome: 'partially-saved', code: 'unconfirmed' })
  expect(await call('transition_work', input)).toMatchObject({ outcome: 'saved', code: 'already-saved', card: { status: 'To Do' } })
  expect(f.requests.filter(request => request.method === 'POST' && request.path.startsWith('issue/60001/'))
    .map(request => request.path)).toEqual(['issue/60001/transitions'])
})

it.each(['evicted', 'baseline unavailable', 'baseline and response unavailable', 'project changed during baseline'] as const)(
  'checks initial audit confirmation when the comment readback is %s', async mode => {
    const f = await fixture()
    const { call } = await f.connect()
    const { card: { id: card_id } } = await call('create_work', {
      provider: 'jira', operation_id: 'create', name: 'Audit comment', owner: 'Avery', description: 'Ready for work',
    })
    f.controls.newerCommentsAfterPost = mode === 'evicted'
    f.controls.loseBaselineTime = mode.startsWith('baseline')
    f.controls.moveDuringComments = mode === 'project changed during baseline'
    if (mode === 'baseline and response unavailable') f.controls.commentResponse = 'lost'

    const result = await call('transition_work', { card_id, operation_id: 'fast-track', verb: 'Fast-track', evidence: 'Ready for work' })
    expect(result).toMatchObject(mode === 'evicted' || mode === 'baseline unavailable'
      ? { outcome: 'saved', code: 'confirmed', card: { status: 'Queued' } }
      : { outcome: 'partially-saved', code: 'unconfirmed' })
    expect(f.requests.filter(request => request.method === 'POST' && request.path === 'issue/60001/comment'))
      .toHaveLength(mode === 'project changed during baseline' ? 0 : 1)
  },
)

it.each([
  ['ID', { id: '999' }],
  ['visibility', { visibility: { type: 'role', value: 'Administrators' } }],
  ['body', { body: 'Different note' }],
  ['author', { author: { accountId: 'another-account' } }],
] as const)('leaves the audit unconfirmed when a successful comment GET returns the wrong %s', async (_field, overrides) => {
  const f = await fixture()
  const { call } = await f.connect()
  const { card: { id: card_id } } = await call('create_work', {
    provider: 'jira', operation_id: 'create', name: 'Audit comment', owner: 'Avery', description: 'Ready for work',
  })
  f.controls.directCommentOverrides = overrides

  expect(await call('transition_work', { card_id, operation_id: 'fast-track', verb: 'Fast-track', evidence: 'Ready for work' }))
    .toMatchObject({ outcome: 'partially-saved', code: 'unconfirmed', message: expect.stringContaining('did not confirm the requested comment') })
  expect(f.issues.get('60001')!.comments.map(comment => comment.id)).toEqual(['1'])
  expect(f.requests).toContainEqual({ method: 'GET', path: 'issue/60001/comment/1', fields: null })
  expect((await call('get_work', { card_id })).card.status).toBe('Queued')
})

it('preserves an intervening Jira instruction instead of upgrading a legacy review note', async () => {
  const f = await tswFixture()
  await f.create('legacy review with instruction')
  const issue = f.issues.get('60001')!
  issue.fields.status = { name: 'Ready for Review' }
  issue.fields.assignee = { displayName: 'William Gathright', accountId: 'will-account' }
  const t0 = Date.now() - 120_000
  issue.comments.push(
    { id: '1', body: jiraText(`Will: merge ${fixturePull}\nOperation: tsw-${'0'.repeat(64)}-edit-review\n\nRecorded via Tin Star (Firstmate fleet)`), created: new Date(t0).toISOString(), author: { accountId: 'fixture-service' } },
    { id: '2', body: jiraText(`Will: merge ${fixturePull} wait for rollout`), created: new Date(t0 + 60_000).toISOString(), author: { accountId: 'will-account' } },
  )
  await f.publish([tswTask('TSW-1', 'checks green: PR ready for review')])
  const result = await f.run(true)
  expect(result.plans).toEqual([])
  expect(issue.comments).toHaveLength(2)
  const selected = selectJiraMergeRequests(await f.jira().ownerRequests.get(true)).get('fixture/project#123')
  expect(selected).toMatchObject({ fresh: false, unverifiedRequest: true, merge: { comment: '2', conditional: true } })
})

it.each(['', ' wait for rollout'])('honors the newest Jira instruction after interrupted Submit (%j)', async suffix => {
  const f = await tswFixture()
  await f.create('interrupted submit')
  await f.publish([tswTask('TSW-1')])
  await f.run(true)
  await f.publish([tswTask('TSW-1', 'checks green: PR ready for review')])
  expect(await f.run(true, 5, '-ready-for-review')).toMatchObject({ stopped: true })
  const issue = f.issues.get('60001')!
  expect(issue.fields.status.name).toBe('In Progress')
  expect(issue.fields.assignee?.accountId).toBe('will-account')
  await f.create('unrelated work')
  const unrelated = f.issues.get('60002')!
  unrelated.fields.status = { name: 'In Progress' }
  unrelated.fields.assignee = { displayName: 'William Gathright', accountId: 'another-account' }
  const jira = f.jira()
  const read = await jira.ownerRequests.get(true)
  expect(read.data?.map(card => card.key)).toEqual(['TSW-1'])
  expect(selectJiraMergeRequests(read).get('fixture/project#123')).toMatchObject({
    fresh: true, unverifiedRequest: false, merge: { head: fixtureHead, coordinator: true },
  })
  f.search.directoryUnavailable = true
  const omitted = await jira.ownerRequests.get(true)
  expect(omitted.coverage).toBe('partial')
  expect(selectJiraMergeRequests(omitted).get('fixture/project#123')).toMatchObject({
    fresh: false, unverifiedRequest: true, merge: { head: fixtureHead },
  })
  issue.fields[config.fields.decisions] = 'D1 [Open]: Confirm rollout'
  const incomplete = await jira.ownerRequests.get(true)
  expect(incomplete).toMatchObject({ coverage: 'partial', data: [{ decisions: [{ question: 'Confirm rollout' }] }] })
  expect(selectJiraMergeRequests(incomplete).get('fixture/project#123')).toMatchObject({
    fresh: false, unverifiedRequest: true, merge: { head: fixtureHead },
  })
  f.search.directoryUnavailable = false
  const coordinator = issue.comments.find(comment => adfText(comment.body).startsWith('Will: merge'))!
  const human = { id: '100', body: jiraText(`Will: merge ${fixturePull}${suffix}`), created: coordinator.created,
    author: { accountId: 'will-account' } }
  issue.comments.unshift(human)
  const request = async () => selectJiraMergeRequests(await jira.ownerRequests.get(true)).get('fixture/project#123')
  expect(await request()).toMatchObject({ unverifiedRequest: true, merge: { comment: human.id } })
  expect((await f.run(true)).audits).toContainEqual(expect.objectContaining({ result: 'review-note-needs-attention' }))
  expect(issue.fields.status.name).toBe('In Progress')
  const coordinatorIndex = issue.comments.indexOf(coordinator)
  issue.comments.splice(coordinatorIndex, 1)
  expect(await request()).toMatchObject({ unverifiedRequest: true, merge: { comment: human.id } })
  issue.comments.splice(coordinatorIndex, 0, coordinator)
  human.created = new Date(Date.parse(coordinator.created) - 1).toISOString()
  expect(await request()).toMatchObject({ unverifiedRequest: false, merge: { comment: coordinator.id } })
  await f.run(true)
  expect(issue.fields.status.name).toBe('Ready for Review')
}, 15_000)

it('does not let an In Progress worker from another home suppress a verified review publication', async () => {
  const f = await tswFixture()
  await f.create('progress vs review')
  await f.publish([tswTask('TSW-1')])
  await f.run(true)
  await f.publish([tswTask('TSW-1', 'checks green: PR ready for review')])
  await f.publishBackup([tswTask('TSW-1', '', 'off', {
    id: 'task-TSW-1-backup', backlog: { id: 'task-TSW-1-backup', body_lines: ['card: TSW-1'] },
    current_state: { state: 'working', detail: '', freshness: 'fresh' },
    codex: { observed_at: new Date().toISOString(), turn_active: true },
  })])
  const result = await f.run(true)
  expect(result.plans).toHaveLength(1)
  expect(result.plans[0]?.event).toMatchObject({ target: 'Ready for Review', head: fixtureHead })
  expect(f.issues.get('60001')!.fields.status.name).toBe('Ready for Review')
})

it.each([fixturePull, 'https://github.com/fixture/project/pull/456'])('keeps a verified review alongside a headless publication for %s', async headlessPull => {
  const f = await tswFixture()
  await f.create('headless vs verified')
  await f.publish([tswTask('TSW-1')])
  await f.run(true)
  await f.publish([tswTask('TSW-1', 'checks green: PR ready for review')])
  await f.publishBackup([tswTask('TSW-1', 'checks green: PR ready for review', 'off', {
    id: 'task-TSW-1-backup', backlog: { id: 'task-TSW-1-backup', body_lines: ['card: TSW-1'] },
    pr: { url: headlessPull },
    hints: { last_event_text: 'done: checks green' },
  })])
  const result = await f.run(true)
  expect(result.plans).toHaveLength(1)
  expect(result.plans[0]?.event).toMatchObject({ target: 'Ready for Review', head: fixtureHead })
  expect(f.issues.get('60001')!.fields.status.name).toBe('Ready for Review')
})

it('projects Open Decisions and Answered Decisions summaries onto search_work records', async () => {
  const f = await fixture()
  const { call } = await f.connect()
  const { card: { id: openId } } = await call('create_work', {
    provider: 'jira', operation_id: 'create-open-dec', name: 'Hidden decision card', owner: 'Avery', description: 'Work',
  })
  await call('update_work', {
    card_id: openId, operation_id: 'add-q', kind: 'jira_edit',
    add_questions: [{ id: 'D1', question: 'Approve path?' }],
  })
  const { card: { id: answeredId } } = await call('create_work', {
    provider: 'jira', operation_id: 'create-ans-dec', name: 'Answered decision card', owner: 'Avery', description: 'Work',
  })
  await call('update_work', {
    card_id: answeredId, operation_id: 'add-q2', kind: 'jira_edit',
    add_questions: [{ id: 'D1', question: 'Which option?' }],
  })
  await call('transition_work', { card_id: answeredId, operation_id: 'req-dec', verb: 'Request Decision', evidence: 'Need decision' })
  await call('update_work', {
    card_id: answeredId, operation_id: 'ans-q2', kind: 'jira_edit',
    answers: [{ id: 'D1', answer: 'Option A' }],
  })

  const { card: { id: actorId } } = await call('create_work', {
    provider: 'jira', operation_id: 'create-actor-wait', name: 'Actor wait card', owner: 'Avery', description: 'Work',
  })
  const actorIssue = f.issues.get(actorId.split(':').at(-1)!)!
  actorIssue.fields.status = { name: 'Waiting For' }
  actorIssue.fields[config.fields.blockerType] = { value: 'Actor' }
  actorIssue.fields[config.fields.blockerTarget] = 'Reviewer-2'
  actorIssue.fields[config.fields.blockerCondition] = 'Awaiting sign-off'
  delete actorIssue.fields[config.fields.decisions]

  const search = await call('search_work', { limit: 50, refresh: true })
  const openRec = search.records.find((r: any) => r.card.id === openId)
  const ansRec = search.records.find((r: any) => r.card.id === answeredId)
  const actorRec = search.records.find((r: any) => r.card.id === actorId)
  expect(openRec.card.source.properties['Open Decisions'].value).toBe('D1')
  expect(openRec.card.source.properties['Answered Decisions'].value).toBeNull()
  expect(openRec.card.source.properties['Decisions Error'].value).toBeNull()
  expect(ansRec.card.source.properties['Open Decisions'].value).toBeNull()
  expect(ansRec.card.source.properties['Answered Decisions'].value).toBe('D1')
  expect(actorRec.card.source.properties['Waiting For Type'].value).toBe('Actor')
  expect(actorRec.card.source.properties['Waiting For ID'].value).toBe('Reviewer-2')
  expect(actorRec.card.source.properties['Next action'].value).toBeNull()
  expect(actorRec.card.source.properties['Decisions Error'].value).toBe('unavailable')
})

it.each(['start-rejected', 'transition', 'start-discovery-unoffered', 'start-discovery-429', 'start-discovery-status-changed', 'start-status-changed', 'start-unavailable', 'start-property-rejected', 'start-property-pending', 'start-property-subset', 'start-property-408', 'start-property-response-lost', 'start-property-unconfirmed', 'start-property-ignored', 'start-project-check:503', 'start-project-check:429', 'start-project-check:timeout', 'independent-worker'])('handles native Start failures and retries after %s', async failure => {
  const f = await fixture()
  const home = '/fixture/work-crew'
  const snapshotFile = join(f.root, 'work-crew-snapshot.json')
  const task = 'worker-task-1'
  const spawnGen = 'spawn-gen-1'
  const now = new Date().toISOString()
  await writeFile(snapshotFile, JSON.stringify({
    schema: 'fm-fleet-snapshot.v1', fm_home: home, generated: now, main_inventory: { valid: true },
    tasks: [{
      id: task, kind: 'crewmate', spawn_gen: spawnGen, title: 'Work item',
      current_state: { state: 'working', source: 'pane', observed_at: now, freshness: 'fresh' },
      endpoint: { exists: true, agent_alive: true, status: 'alive', observed_at: now, freshness: 'fresh' },
      ...(failure === 'independent-worker' ? { backlog: { id: task, body_lines: ['card: none'] } } : {}),
      paths: {},
    }],
    backlog: { present: true, records: [] },
  }))
  const { client, call, sources } = await f.connect('Fixture agent', [{ home, label: 'crew', snapshotFile }])
  const { card: { id: queuedId } } = await call('create_work', {
    provider: 'jira', operation_id: 'create-start-target', name: 'Start work target', owner: 'Avery',
    description: 'Execute the configured work card.',
  })
  await call('transition_work', { card_id: queuedId, operation_id: 'queue-target', verb: 'Fast-track' })

  const startInput = {
    card_id: queuedId, operation_id: 'start-native-worker',
    expected: { owner: 'Avery', status: 'Queued', worker_links: '' },
    worker: { kind: 'firstmate', fm_home: home, task_id: task, first_observed_spawn_gen: spawnGen },
  }
  const issueId = queuedId.split(':').at(-1)!
  if (failure.startsWith('start-discovery-') || failure === 'start-property-pending') {
    f.issues.get(issueId)!.properties[jiraPropertyKey('Last touched by')] = { type: 'rich_text', value: 'Fixture agent' }
    if (failure === 'start-discovery-unoffered') f.controls.transitionList = []
    else if (failure === 'start-discovery-429') {
      f.search.deniedRead = `issue/${issueId}/transitions`
      f.search.deniedReadStatus = 429
    }
  }
  if (failure === 'start-rejected') f.controls.refuseTransitionFor = issueId
  f.search.rateLimit = failure
  const beforeStart = f.requests.length
  const staged = await call('start_work', startInput)
  if (failure.startsWith('start-discovery-')) {
    const status = failure === 'start-discovery-status-changed' ? 'Decision' : 'Queued'
    expect(staged).toMatchObject({
      outcome: 'partially-saved', code: 'readback-mismatch', saved_fields: ['Last touched by'],
      card: { properties: { Status: { value: status } } },
      message: expect.stringMatching(failure === 'start-discovery-status-changed'
        ? /Status is Decision.*discovery.*does not offer.*First Mate tasks was not confirmed/
        : failure === 'start-discovery-unoffered'
          ? /Status remained Queued.*discovery.*does not offer.*First Mate tasks was not confirmed/
          : /Status remained Queued.*discovery.*HTTP 429.*First Mate tasks was not confirmed/),
    })
    expect(f.requests.slice(beforeStart).every(({ method }) => method === 'GET')).toBe(true)
    return
  }
  if (failure === 'start-property-rejected') {
    expect(staged).toMatchObject({ outcome: 'not-saved', code: 'readback-mismatch', message: expect.stringContaining(refusalMessage) })
    return
  }
  if (failure === 'start-unavailable' || failure === 'start-property-pending') {
    expect(staged).toMatchObject({
      outcome: 'partially-saved', code: 'readback-mismatch',
      saved_fields: failure === 'start-unavailable' ? ['Last touched by', 'First Mate tasks'] : ['Last touched by'],
    })
    expect(sources.leases.pendingWrites()).toHaveLength(1)
    const beforeRetry = f.mutations().length
    expect(await call('start_work', startInput)).toMatchObject({ outcome: 'not-saved', code: 'source-write-pending' })
    expect(f.mutations()).toHaveLength(beforeRetry)
    return
  }
  if (failure === 'start-status-changed') {
    expect(staged).toMatchObject({
      outcome: 'partially-saved', code: 'readback-mismatch', saved_fields: ['Last touched by', 'First Mate tasks'],
      message: expect.stringMatching(/Status is Decision.*Start transition.*HTTP 409/),
      card: { id: queuedId, properties: { Status: { value: 'Decision' } } },
    })
    expect(sources.leases.pendingWrites()).toEqual([])
    return
  }
  if (failure === 'independent-worker') {
    expect(staged).toMatchObject({ outcome: 'not-saved', code: 'worker-dispatch-conflict' })
    expect(f.requests.slice(beforeStart).every(({ method }) => method === 'GET')).toBe(true)
    return
  }
  if (failure === 'start-property-ignored') {
    expect(staged).toMatchObject({
      outcome: 'partially-saved', saved_fields: [], card: { properties: { Status: { value: 'Queued' } } },
      message: expect.stringContaining('Status remained Queued (Tin Star withheld Start because worker or attribution readback did not match)'),
    })
    expect(f.requests.slice(beforeStart).some(({ method, path }) => method === 'POST' && path.endsWith('/transitions'))).toBe(false)
    return
  }
  if (failure === 'start-property-unconfirmed') {
    expect(staged).toMatchObject({ outcome: 'partially-saved', code: 'save-unconfirmed', saved_fields: [] })
    expect(sources.leases.pendingWrites()).toHaveLength(1)
    return
  }
  if (failure === 'start-property-subset') {
    expect(staged).toMatchObject({ outcome: 'partially-saved', saved_fields: ['First Mate tasks'] })
  }
  expect(staged).toMatchObject({
    outcome: 'partially-saved', saved_fields: expect.arrayContaining(['First Mate tasks']),
  })
  expect(f.requests.slice(beforeStart).some(({ method, path }) => method === 'POST' && path.endsWith('/transitions')))
    .toBe(['start-rejected', 'transition'].includes(failure))
  if (failure.startsWith('start-project-check:')) {
    expect(staged.message).toContain('the project and worker checks before Start')
  }
  if (failure === 'start-rejected' || failure === 'transition') {
    const partial = {
      outcome: 'partially-saved', code: 'readback-mismatch',
      saved_fields: ['Last touched by', 'First Mate tasks'],
      message: expect.stringMatching(new RegExp(`Status remained Queued.*Start transition.*HTTP ${failure === 'start-rejected' ? 409 : 429}`)),
      card: { id: queuedId, properties: { Status: { value: 'Queued' } } },
    }
    expect(staged).toMatchObject(partial)
    if (failure === 'start-rejected') {
      const beforeRetry = f.requests.length
      expect(await call('start_work', startInput)).toMatchObject(partial)
      const retry = f.requests.slice(beforeRetry)
      expect(retry.filter(({ method }) => method !== 'GET')).toMatchObject([
        { method: 'POST', path: expect.stringMatching(/\/transitions$/) },
      ])
      f.controls.refuseTransitionFor = ''
      f.controls.transitionList = []
      const beforeDiscovery = f.mutations().length
      expect(await call('start_work', startInput)).toMatchObject({
        ...partial,
        message: expect.stringMatching(/Status remained Queued.*Start transition discovery.*does not offer the Start transition/),
      })
      f.controls.transitionList = undefined
      f.search.deniedRead = `issue/${issueId}/transitions`
      f.search.deniedReadStatus = 429
      expect(await call('start_work', startInput)).toMatchObject({
        ...partial,
        message: expect.stringMatching(/Status remained Queued.*Start transition discovery.*HTTP 429/),
      })
      expect(f.mutations()).toHaveLength(beforeDiscovery)
      f.search.deniedRead = ''
    }
  }
  expect(sources.leases.pendingWrites()).toEqual([])
  f.search.rateLimit = ''
  f.search.deniedRead = `issue/${issueId}`
  f.search.deniedReadStatus = 503
  expect(await call('start_work', startInput)).toMatchObject({ outcome: 'not-saved', code: 'source-unavailable' })
  f.search.deniedRead = ''
  f.search.rateLimit = 'start-lost-response'
  const started = await call('start_work', startInput)
  f.search.rateLimit = ''
  expect(sources.leases.pendingWrites()).toEqual([])
  expect(started).toMatchObject({
    outcome: 'saved', code: 'saved',
    card: { id: queuedId, properties: { Status: { value: 'In Progress' }, 'Last touched by': { value: 'Fixture agent' } } },
  })
  expect(started.card.properties['First Mate tasks'].workerLinks).toEqual({
    status: 'valid', tasks: [{ fm_home: home, task_id: task, first_observed_spawn_gen: spawnGen }],
  })
  const search = await call('search_work', { statuses: ['In Progress'] })
  expect(search.records).toContainEqual(expect.objectContaining({
    card: expect.objectContaining({ id: queuedId }),
    links: [expect.objectContaining({ verification: 'confirmed', state: 'current' })],
    findings: expect.arrayContaining([expect.objectContaining({ kind: 'confirmed-link' })]),
  }))
  const report = await call('get_worker_link_report', {})
  expect(report.homes[0].tiers['already confirmed']).toMatchObject([{ task_id: task, cardIds: [queuedId] }])
  const ui = new ReconciliationMcp(sources, f.root)
  const sceneId = ui.sessions.register({ arrangement: 'initiative', revision: 0, selection: null, collapsed: [], exceptionsOnly: false, roadmapExpanded: false, flash: null, assistantChangedView: false }).scene_id
  const sceneClient = new Client({ name: 'scene-check', version: '1' })
  clients.push(sceneClient)
  const [remote, local] = InMemoryTransport.createLinkedPair()
  await ui.createServer('Fixture agent').connect(local)
  await sceneClient.connect(remote)
  const issue = f.issues.get(started.card.source.itemId)!
  await expect(sources.currentCard(queuedId)).rejects.toThrow()
  const beforeReplay = f.mutations().length
  expect(await call('start_work', startInput)).toEqual(started)
  f.search.deniedRead = `issue/${issue.id}`
  f.search.deniedReadStatus = 404
  expect(await call('start_work', startInput)).toMatchObject({ outcome: 'not-saved', code: 'source-unavailable' })
  expect(f.mutations()).toHaveLength(beforeReplay)
  f.search.deniedRead = ''

  const legacyScene = await sceneClient.callTool({ name: 'get_scene', arguments: { scene_id: sceneId } })
  expect(JSON.stringify(legacyScene.content)).not.toContain(queuedId)
  const createIssue = async (operation_id: string, description: string, owner?: string) => {
    const { card } = await call('create_work', { operation_id, name: description, description, owner })
    return { id: card.id, issue: f.issues.get(card.issue_id)! }
  }
  const { id: activeId, issue: activeIssue } = await createIssue('create-active-target', 'Already in progress.', 'Taylor')
  activeIssue.fields.status = { name: 'In Progress' }
  expect(await call('start_work', {
    card_id: activeId, operation_id: 'attach-already-active',
    worker: { kind: 'firstmate', fm_home: home, task_id: task, first_observed_spawn_gen: spawnGen },
  })).toMatchObject({ outcome: 'saved', card: { id: activeId, properties: { Status: { value: 'In Progress' } } } })

  const scoped = await call('search_work', { owner: 'Taylor', statuses: ['In Progress'], refresh: true })
  expect(scoped.records).toMatchObject([{ card: { id: activeId }, links: [{ verification: 'conflicting' }] }])
  issue.fields.status = { name: 'Done' }
  const history = await call('search_work', { statuses: ['Done', 'In Progress'], refresh: true })
  expect(history.records).toEqual(expect.arrayContaining([
    expect.objectContaining({ card: expect.objectContaining({ id: queuedId }), links: [expect.objectContaining({ state: 'historical' })] }),
    expect.objectContaining({ card: expect.objectContaining({ id: activeId }), links: [expect.objectContaining({ state: 'current', verification: 'confirmed' })] }),
  ]))

  activeIssue.fields.status = { name: 'Decision' }
  activeIssue.fields[config.fields.decisions] = jiraText('D1 [Answered]: Proceed?\nAnswer: Yes.')
  expect(await call('transition_work', {
    card_id: activeId, operation_id: 'resume-linked-worker', verb: 'Answer Decision', to: 'In Progress', evidence: 'Proceed.',
  })).toMatchObject({ outcome: 'saved', card: { status: 'In Progress' } })

  await writeFile(snapshotFile, JSON.stringify({ schema: 'fm-fleet-snapshot.v1', fm_home: home,
    generated: new Date().toISOString(), main_inventory: { valid: true }, tasks: [], backlog: { present: true, records: [] } }))
  const { call: missingCall } = await f.connect('Fixture agent', [{ home, snapshotFile }])
  const missing = await missingCall('get_worker_link_report', {})
  expect(missing.homes[0].tiers.conflicts).toContainEqual(expect.objectContaining({ kind: 'declaration', task_id: task, cardIds: [activeId] }))

  const { id: externalId, issue: externalIssue } = await createIssue('create-external-target', 'Run external job.', 'Avery')
  externalIssue.fields.status = { name: 'Queued' }
  const marker = 'fixture-signed-value'
  const reference = `https://example.test/runs/42?sig=${marker}`
  externalIssue.fields.description = jiraText(`Run the job at ${reference}`)
  const externalStarted = await call('start_work', {
    card_id: externalId, operation_id: 'start-external-worker',
    worker: { kind: 'external', system: 'ci', run_id: 'run-42', reference,
      card_id: externalId, observed_at: new Date().toISOString(), state: 'running', evidence: 'External worker is running.' },
  })
  expect(externalStarted).toMatchObject({ outcome: 'saved', card: { properties: { Status: { value: 'In Progress' } } } })
  const delegation = jiraPropertyKey('Delegated To')
  expect(JSON.stringify(externalIssue.properties[delegation])).toContain(marker)
  expect(JSON.stringify(externalStarted)).not.toContain(marker)
  const found = (await call('search_work', { statuses: ['In Progress'], refresh: true })).records.find((row: any) => row.card.id === externalId)
  expect(found.external_workers).toMatchObject([{ run_id: 'run-42', freshness: 'current-report' }])
  expect(JSON.stringify(found)).not.toContain(marker)
  externalIssue.properties[delegation] = { type: 'rich_text', value: [] }
  expect(await call('start_work', {
    card_id: externalId, operation_id: 'refuse-unreadable-delegation',
    worker: { kind: 'external', system: 'ci', run_id: 'run-43', reference: 'https://example.test/runs/43',
      card_id: externalId, observed_at: new Date().toISOString(), state: 'running', evidence: 'External worker is running.' },
  })).toMatchObject({ outcome: 'not-saved', code: 'external-evidence-property' })
  expect(externalIssue.properties[delegation]).toEqual({ type: 'rich_text', value: [] })

  const { id: missingOwner } = await createIssue('create-unowned-target', 'No owner.')
  expect(await call('start_work', {
    card_id: missingOwner, operation_id: 'start-no-owner',
    worker: { kind: 'firstmate', fm_home: home, task_id: task, first_observed_spawn_gen: spawnGen },
  })).toMatchObject({ outcome: 'not-saved', code: 'required-fields' })

  expect((await client.callTool({
    name: 'start_work',
    arguments: { card_id: `${jiraCardPrefix}${issue.id}`, operation_id: 'pilot-id-refused',
      worker: { kind: 'firstmate', fm_home: home, task_id: task, first_observed_spawn_gen: spawnGen } },
  })).isError).toBe(true)
}, 30_000)

it('accepts letter-prefixed add_questions options and names offending Decision Questions lines when malformed', async () => {
  const f = await fixture()
  const { call } = await f.connect()
  const { card: { id: card_id } } = await call('create_work', {
    provider: 'jira', operation_id: 'create-options', name: 'Lettered options', owner: 'Avery', description: 'Check options.',
  })
  const options = ['A: Use primary option', 'B: Use fallback option']
  const edited = await call('update_work', {
    kind: 'jira_edit', card_id, operation_id: 'add-lettered-options',
    add_questions: [{ id: 'D1', question: 'Choose an approach?', options }],
  })
  expect(edited).toMatchObject({ outcome: 'saved', card: { decision_questions: [{ id: 'D1', question: 'Choose an approach?', options }] } })
  expect(await call('get_work', { card_id })).toMatchObject({
    outcome: 'available', card: { decision_questions: [{ id: 'D1', question: 'Choose an approach?', options }] },
  })

  const mateIssue = f.make('60101', 'WORK-101', config.projectId, { [config.fields.owner]: { value: 'Mate A' } })
  f.issues.set(mateIssue.id, mateIssue)
  const mateCardId = `jira:${new URL(config.url).hostname}:${config.projectId}:${mateIssue.id}`
  expect(await f.jira().editAsMate({
    kind: 'jira_edit', card_id: mateCardId, operation_id: 'mate-lettered-options',
    add_questions: [{ id: 'D1', question: 'Choose a mate approach?', options }],
  }, 'Mate A')).toMatchObject({ outcome: 'saved', card: { status: 'Decision', decision_questions: [{ id: 'D1', question: 'Choose a mate approach?', options }] } })

  const issue = f.issues.get('60001')!
  const stored = 'D1 [Answered]: Choose an approach?\nOption: (A) First option\nOption: (B) Second option\nRecommendation: (A) First option\nAnswer: (A) First option'
  issue.fields[config.fields.decisions] = jiraText(stored)
  expect(await call('update_work', {
    kind: 'jira_edit', card_id, operation_id: 'add-after-answered',
    add_questions: [{ id: 'D2', question: 'Follow-up?', options: ['A: Continue', 'B: Stop'] }],
  })).toMatchObject({ outcome: 'saved', card: { decision_questions: [
    { id: 'D1', options: ['(A) First option', '(B) Second option'], recommendation: '(A) First option', answer: '(A) First option' },
    { id: 'D2', options: ['A: Continue', 'B: Stop'] },
  ] } })

  issue.fields[config.fields.decisions] = jiraText(stored.replace('Option: (A) First option', 'Unexpected: First option'))
  const failed = await call('update_work', {
    kind: 'jira_edit', card_id, operation_id: 'add-after-malformed',
    add_questions: [{ id: 'D2', question: 'Follow-up?', options: ['A: Continue', 'B: Stop'] }],
  })
  expect(failed).toMatchObject({
    outcome: 'not-saved',
    message: expect.stringContaining('Invalid Decision Questions line in D1: "Unexpected: First option"'),
  })
  expect(failed.message).toContain('Expected "Option: ..."')
})

it.each(['', '\u200C', '\n\u200B\n', ' \u200C\t\u00A0'])('adds the first Jira decision to an empty ADF field %j', async value => {
  const f = await fixture()
  const { call } = await f.connect()
  const created = await call('create_work', { provider: 'jira', operation_id: 'create', name: 'Empty decisions' })
  const issue = f.issues.get('60001')!
  issue.fields[config.fields.decisions] = jiraText(value)
  expect(await call('update_work', { kind: 'jira_edit', card_id: created.card.id, operation_id: 'add',
    add_questions: [{ id: 'D1', question: 'Proceed?' }],
  })).toMatchObject({ outcome: 'saved' })
  expect(issue.fields[config.fields.decisions]).toEqual(jiraText('D1 [Open]: Proceed?'))
})

it('distinguishes Decision paragraph breaks from field and question separators', () => {
  const text = [
    'D1 [Answered]: Which?', '  Answer: Gradual', '', '\u200C', '  Option: First',
    ' \u200C', '\u00A0', 'D2 [Answered]: Why?', '  Answer: Safe', '    \u200C',
    '      ', '    Details', '\t\t\t\t', '  Recommendation: Wait', '    \u200C', '    Until ready',
    'D3 [Answered]: When?', '  Answer: Later', ' \u200C',
  ].join('\n')
  const expected = [
    { id: 'D1', question: 'Which?', answer: 'Gradual', options: ['First'] },
    { id: 'D2', question: 'Why?', answer: 'Safe\n\n  \nDetails', recommendation: 'Wait\n\nUntil ready' },
    { id: 'D3', question: 'When?', answer: 'Later' },
  ]
  expect(readJiraDecisions(text)).toEqual(expected)
  expect(readJiraDecisions(formatJiraDecisions(expected))).toEqual(expected)
})

it('places Jira answers after continuations and before CRLF and code block separators', async () => {
  const f = await fixture()
  const { call } = await f.connect()
  const created = await call('create_work', { provider: 'jira', operation_id: 'create', name: 'Decision separators' })
  const issue = f.issues.get('60001')!
  const code = { type: 'codeBlock', attrs: { language: 'text' }, content: [{ type: 'text', text: '\u200C' }] }
  issue.fields[config.fields.decisions] = { type: 'doc', version: 1, content: [
    ...jiraText('D1 [Open]: First?\n\u200C    \nD2 [Open]: Second?\r\n \u200C\n\u00A0\n\t\t\t\t\n\u200C\r').content,
    code, ...jiraText('D3 [Open]: Third?').content,
  ] }
  expect(await call('update_work', { kind: 'jira_edit', card_id: created.card.id, operation_id: 'answer',
    answers: [{ id: 'D1', answer: 'Yes' }, { id: 'D2', answer: 'No' }],
  })).toMatchObject({ outcome: 'saved' })
  const written = issue.fields[config.fields.decisions]
  expect(adfText(written)).toBe('D1 [Answered]: First?\n    \n  Answer: Yes\nD2 [Answered]: Second?\r\n  Answer: No\n \u200C\n\u00A0\n\t\t\t\t\n\r\n\nD3 [Open]: Third?')
  expect(written.content).toContainEqual({ ...code, content: [] })
})

it('cleans zero-width prefixes while preserving Jira decision links, cards and code blocks', async () => {
  const f = await fixture()
  const { call } = await f.connect()
  const created = await call('create_work', { provider: 'jira', operation_id: 'create', name: 'Rich decisions' })
  const issue = f.issues.get('60001')!
  const line = (text: string) => ({ type: 'text', text })
  const link = { ...line('  Option: East'), marks: [{ type: 'link', attrs: { href: 'https://example.test/east' } }] }
  const card = { type: 'blockCard', attrs: { url: 'https://example.test/details' } }
  const code = { type: 'codeBlock', attrs: { language: 'text' }, content: [line('\u200CD2 [Answered]: Why?\n\n    Details.\n\u2060  Answer: Keep it.')] }
  issue.fields[config.fields.decisions] = { type: 'doc', version: 1, content: [
    { type: 'paragraph', content: [line('\u200BD1 [Open]: Where?'), { type: 'hardBreak' },
      { type: 'hardBreak' }, line('\u200C'), { ...link, text: '\u200D' + link.text }] },
    card, ...jiraText('\uFEFF').content, code,
  ] }
  expect(await call('update_work', { kind: 'jira_edit', card_id: created.card.id, operation_id: 'edit',
    answers: [{ id: 'D1', answer: 'East' }], add_questions: [{ id: 'D3', question: 'When?' }],
  })).toMatchObject({ outcome: 'saved' })
  const [first, ...rest] = issue.fields[config.fields.decisions].content
  expect(adfText(first)).toBe('D1 [Answered]: Where?\n    \n  Option: East')
  expect(first.content).toContainEqual(link)
  expect(rest).toEqual([
    card, ...jiraText('  Answer: East\n').content,
    { ...code, content: [line('D2 [Answered]: Why?\n    \n    Details.\n  Answer: Keep it.')] },
    ...jiraText('\nD3 [Open]: When?').content,
  ])
})

it('parses Decision Questions lines with leading zero-width format characters and rewrites them clean', async () => {
  const f = await fixture()
  const { call } = await f.connect()
  const { card: { id: card_id } } = await call('create_work', {
    provider: 'jira', operation_id: 'create-zw-decisions', name: 'Zero-width decisions', owner: 'Avery', description: 'Check parser.',
  })
  const issue = f.issues.get('60001')!
  const storedWithInvisiblePrefix = [
    '\u200BD1 [Answered]: Choose an approach?',
    '\u200C    Clarify scope across modules.',
    '\u200D  Option: (A) Primary path',
    '\u2060    Keep existing schema.',
    '\uFEFF  Recommendation: (A) Primary path',
    '\u200C  Answer: (A) Primary path',
    '\u200C    First continuation line.',
    '\u200C    Second continuation line.',
    '',
    '\u200CD2 [Open]: Confirm rollout window?',
    '\u200C  Option: Standard window',
  ].join('\n')
  issue.fields[config.fields.decisions] = jiraText(storedWithInvisiblePrefix)

  const edited = await call('update_work', {
    kind: 'jira_edit', card_id, operation_id: 'add-after-zw-answered',
    answers: [{ id: 'D2', answer: 'Standard window' }],
    add_questions: [{ id: 'D3', question: 'Follow-up check?', options: ['A: Proceed', 'B: Hold'] }],
  })
  expect(edited).toMatchObject({
    outcome: 'saved',
    card: {
      decision_questions: [
        {
          id: 'D1',
          question: 'Choose an approach?\nClarify scope across modules.',
          options: ['(A) Primary path\nKeep existing schema.'],
          recommendation: '(A) Primary path',
          answer: '(A) Primary path\nFirst continuation line.\nSecond continuation line.',
        },
        {
          id: 'D2',
          question: 'Confirm rollout window?',
          options: ['Standard window'],
          answer: 'Standard window',
        },
        { id: 'D3', question: 'Follow-up check?', options: ['A: Proceed', 'B: Hold'] },
      ],
    },
  })

  const written = adfText(issue.fields[config.fields.decisions])
  expect(written).not.toMatch(/[\u200B\u200C\u200D\u2060\uFEFF]/)
  expect(written).toBe([
    'D1 [Answered]: Choose an approach?',
    '    Clarify scope across modules.',
    '  Option: (A) Primary path',
    '    Keep existing schema.',
    '  Recommendation: (A) Primary path',
    '  Answer: (A) Primary path',
    '    First continuation line.',
    '    Second continuation line.',
    '',
    'D2 [Answered]: Confirm rollout window?',
    '  Option: Standard window',
    '  Answer: Standard window',
    '',
    'D3 [Open]: Follow-up check?',
    '  Option: A: Proceed',
    '  Option: B: Hold',
  ].join('\n'))

  expect(await call('get_work', { card_id })).toMatchObject({
    outcome: 'available',
    card: { decision_questions: edited.card.decision_questions },
  })

  issue.fields[config.fields.decisions] = jiraText([
    'D1 [Answered]: Choose an approach?',
    '  Option: (A) Primary path',
    '\u200C  Invalid: Not a field line',
    '  Answer: (A) Primary path',
  ].join('\n'))
  const invalid = await call('update_work', {
    kind: 'jira_edit', card_id, operation_id: 'add-after-still-invalid',
    add_questions: [{ id: 'D2', question: 'Follow-up check?' }],
  })
  expect(invalid).toMatchObject({
    outcome: 'not-saved',
    message: expect.stringContaining('Invalid Decision Questions line in D1: "  Invalid: Not a field line"'),
  })
  expect(invalid.message).toContain('Expected "Option: ...", "Recommendation: ...", or "Answer: ..." at column 0 or indented 2 spaces, or a 4-space indented continuation line.')
})

it('preserves blank and zero-width-only paragraph break lines inside Decision Questions and round-trips cleanly', async () => {
  const f = await fixture()
  const { call } = await f.connect()
  const { card: { id: card_id } } = await call('create_work', {
    provider: 'jira', operation_id: 'create-paragraph-breaks', name: 'Decision paragraph breaks', owner: 'Avery', description: 'Check paragraphs.',
  })
  const issue = f.issues.get('60001')!
  const storedWithParagraphs = [
    'D1 [Open]: Confirm first step?',
    '  Option: Keep current schedule',
    ' \u200C',
    '    Applies to stage one.',
    '  Recommendation: Keep current schedule',
    '  ',
    '    No migration needed.',
    '',
    'D2 [Answered]: Choose rollout scope?',
    '    First paragraph of question.',
    '\u200C',
    '    Second paragraph of question.',
    '',
    '    Third paragraph of question.',
    '  Option: (A) Gradual rollout',
    '  Option: (B) Single cutover',
    '  Answer: (A) Gradual rollout',
    '\u200C',
    '    Start with group one.',
    '    \u200C ',
    '    \t',
    '      ',
    '    \u00A0',
    '    Expand after verification.',
  ].join('\n')
  issue.fields[config.fields.decisions] = jiraText(storedWithParagraphs)

  const edited = await call('update_work', {
    kind: 'jira_edit', card_id, operation_id: 'add-after-paragraph-breaks',
    add_questions: [{ id: 'D3', question: 'Follow-up check?\n\nVerify logs after rollout.', options: ['A: Proceed', 'B: Hold'] }],
  })
  const expectedD1 = {
    id: 'D1',
    question: 'Confirm first step?',
    options: ['Keep current schedule\n\nApplies to stage one.'],
    recommendation: 'Keep current schedule\n\nNo migration needed.',
  }
  const expectedD2 = {
    id: 'D2',
    question: 'Choose rollout scope?\nFirst paragraph of question.\n\nSecond paragraph of question.\n\nThird paragraph of question.',
    options: ['(A) Gradual rollout', '(B) Single cutover'],
    answer: '(A) Gradual rollout\n\nStart with group one.\n\n\n  \n\nExpand after verification.',
  }
  const expectedD3 = {
    id: 'D3',
    question: 'Follow-up check?\n\nVerify logs after rollout.',
    options: ['A: Proceed', 'B: Hold'],
  }
  expect(edited).toMatchObject({
    outcome: 'saved',
    card: { decision_questions: [expectedD1, expectedD2, expectedD3] },
  })

  const written = adfText(issue.fields[config.fields.decisions])
  expect(written).toBe(formatJiraDecisions([expectedD1, expectedD2, expectedD3]))
  expect(readJiraDecisions(written)).toEqual([expectedD1, expectedD2, expectedD3])
  expect(written).not.toMatch(/[\u200B\u200C\u200D\u2060\uFEFF]/)
  expect(await call('get_work', { card_id })).toMatchObject({
    outcome: 'available',
    card: { decision_questions: [expectedD1, expectedD2, expectedD3] },
  })

  const formatted = formatJiraDecisions(edited.card.decision_questions)
  expect(formatted).not.toMatch(/[\u200B\u200C\u200D\u2060\uFEFF]/)
  expect(readJiraDecisions(formatted)).toEqual([expectedD1, expectedD2, expectedD3])

  issue.fields[config.fields.decisions] = jiraText([
    'D1 [Answered]: Choose rollout scope?',
    '    First paragraph.',
    '\u200C',
    'Unindented invalid continuation.',
    '  Answer: Proceed',
  ].join('\n'))
  const invalid = await call('update_work', {
    kind: 'jira_edit', card_id, operation_id: 'add-after-invalid-paragraph-line',
    add_questions: [{ id: 'D2', question: 'Follow-up?' }],
  })
  expect(invalid).toMatchObject({
    outcome: 'not-saved',
    message: expect.stringContaining('Invalid Decision Questions line in D1: "Unindented invalid continuation."'),
  })
})

it('validates repair IDs and rejects repair through ordinary decision edits', () => {
  expect(() => editJiraDecisions('D5: Missing?', { repair_open_marker: 'D5' })).toThrow(/repair_open_marker/)
  expect(jiraEditSchema.safeParse({ kind: 'jira_edit', card_id: `${jiraCardPrefix}1`, operation_id: 'op-1', repair_open_marker: 'D5' }).success).toBe(true)
  expect(jiraEditSchema.safeParse({ kind: 'jira_edit', card_id: `${jiraCardPrefix}1`, operation_id: 'op-1', repair_open_marker: 'D0' }).success).toBe(false)
})

it('repairs one missing [Open] marker in place with backup comment, structure preservation, and post-repair edits', async () => {
  const f = await fixture()
  const { call, client } = await f.connect('Worker A')
  const { tools } = await client.listTools()
  expect(tools.find(t => t.name === 'update_work')?.description).toContain('repair_open_marker')

  const { card: { id: card_id } } = await call('create_work', {
    provider: 'jira', operation_id: 'create-repair-card', name: 'Demo repair card', owner: 'Avery', description: 'Check repair.',
  })
  const issue = f.issues.get('60001')!
  issue.fields.status = { name: 'To Do' }

  const linkNode = { type: 'text', text: 'DEMO-10', marks: [{ type: 'link', attrs: { href: 'https://example.test/browse/DEMO-10' } }] }
  const inlineCardNode = { type: 'inlineCard', attrs: { url: 'https://example.test/browse/DEMO-11' } }
  const line = (text: string) => ({ type: 'text', text })
  const originalDoc = {
    type: 'doc',
    version: 1,
    content: [
      { type: 'paragraph', content: [line('D1 [Answered A, 03 Feb 04:15Z]: Avery merged '), { ...linkNode, text: 'https://example.test/org/demo/pull/101', marks: [{ type: 'link', attrs: { href: 'https://example.test/org/demo/pull/101' } }] }, line(' (history fix).')] },
      { type: 'paragraph', content: [line('D2 [Answered]: Ship the health check route update in v2.1? Recommendation: A')] },
      { type: 'paragraph', content: [line('Option: A: ship now')] },
      { type: 'paragraph', content: [line('  Option: B: hold')] },
      { type: 'paragraph', content: [line('Answer: A: merged and shipped in v2.1.')] },
      { type: 'paragraph', content: [line('D4 [Answered]: Approve the rollout checklist? Recommendation A.')] },
      { type: 'paragraph', content: [line('  Option: A (recommended): approve now')] },
      { type: 'paragraph', content: [line('Option: B: defer')] },
      { type: 'paragraph', content: [line('Answer: A: approved by Avery.')] },
      { type: 'paragraph', content: [line('D5: OK to clean up three leftover local demo branches? (1) the '), linkNode, line(' branch; (2) '), inlineCardNode, line(' branch. Recommendation A.')] },
      { type: 'paragraph', content: [line('Option: (A) Clean up all three branches (recommended)')] },
      { type: 'paragraph', content: [line('  Option: (B) Keep them')] },
    ],
  }
  issue.fields[config.fields.decisions] = structuredClone(originalDoc)
  const expectedOldText = adfText(originalDoc, true, false, true)

  expect(await call('update_work', {
    kind: 'jira_edit', card_id, operation_id: 'blocked-add', add_questions: [{ id: 'D6', question: 'Follow-up?' }],
  })).toMatchObject({ outcome: 'not-saved', message: expect.stringContaining('Invalid Decision Questions line in D4') })
  expect(await call('transition_work', {
    card_id, operation_id: 'blocked-decision', verb: 'Request Decision', evidence: 'Need D5.',
  })).toMatchObject({ outcome: 'not-saved', message: expect.stringContaining('Invalid Decision Questions line in D4') })

  const reqStart = f.requests.length
  const repaired = await call('update_work', {
    kind: 'jira_edit', card_id, operation_id: 'repair-d5-op', repair_open_marker: 'D5',
  })
  expect(repaired).toMatchObject({ outcome: 'saved', code: 'confirmed' })

  // Verify exact order: backup comment POST -> comment readback GET -> pre-write field GET -> field PUT -> post-write field GET.
  const repairRequests = f.requests.slice(reqStart)
  const commentPostIdx = repairRequests.findIndex(r => r.method === 'POST' && r.path === 'issue/60001/comment')
  const commentReadIdx = repairRequests.findIndex((r, i) => i > commentPostIdx && r.method === 'GET' && r.path.startsWith('issue/60001/comment/'))
  const preWriteReadIdx = repairRequests.findIndex((r, i) => i > commentReadIdx && r.method === 'GET' && r.path === 'issue/60001' && r.fields?.includes(config.fields.decisions))
  const fieldPutIdx = repairRequests.findIndex(r => r.method === 'PUT' && r.path === 'issue/60001')
  const postWriteReadIdx = repairRequests.findIndex((r, i) => i > fieldPutIdx && r.method === 'GET' && r.path === 'issue/60001' && r.fields?.includes(config.fields.decisions))
  expect(commentPostIdx).toBeGreaterThanOrEqual(0)
  expect(commentReadIdx).toBeGreaterThan(commentPostIdx)
  expect(preWriteReadIdx).toBeGreaterThan(commentReadIdx)
  expect(fieldPutIdx).toBeGreaterThan(preWriteReadIdx)
  expect(postWriteReadIdx).toBeGreaterThan(fieldPutIdx)

  expect(issue.comments).toHaveLength(1)
  const backupBody = adfText(issue.comments[0]!.body)
  expect(backupBody).toContain('Decision Questions backup before repairing [Open] marker on D5 via Tin Star (Worker A)')
  expect(backupBody).toContain(`Operation: repair-d5-op\n\n${expectedOldText}`)

  // Only the one text piece in D5 changed; links, inlineCard, mixed indents, and [Answered A, 03 Feb 04:15Z] stayed identical.
  const expectedDoc = structuredClone(originalDoc)
  expectedDoc.content[9]!.content[0] = line('D5 [Open]: OK to clean up three leftover local demo branches? (1) the ')
  expect(issue.fields[config.fields.decisions]).toEqual(expectedDoc)

  // Retry with the same operation_id does not add a second comment or a second [Open] marker.
  const mutationsBeforeRetry = f.mutations().length
  expect(await call('update_work', {
    kind: 'jira_edit', card_id, operation_id: 'repair-d5-op', repair_open_marker: 'D5',
  })).toMatchObject({ outcome: 'saved', code: 'already-saved' })
  expect(f.mutations()).toHaveLength(mutationsBeforeRetry)
  expect(issue.comments).toHaveLength(1)
  expect(issue.fields[config.fields.decisions]).toEqual(expectedDoc)

  // After repair, card can enter Decision, add a new question, and answer both open questions.
  expect(await call('transition_work', {
    card_id, operation_id: 'enter-decision', verb: 'Request Decision', evidence: 'D5 is now open.',
  })).toMatchObject({ outcome: 'saved', card: { status: 'Decision' } })
  expect(await call('update_work', {
    kind: 'jira_edit', card_id, operation_id: 'add-d6', add_questions: [{ id: 'D6', question: 'Confirm cleanup completed?' }],
  })).toMatchObject({ outcome: 'saved' })
  expect(await call('update_work', {
    kind: 'jira_edit', card_id, operation_id: 'answer-d5-d6',
    answers: [{ id: 'D5', answer: 'A' }, { id: 'D6', answer: 'Yes' }],
  })).toMatchObject({ outcome: 'saved' })
  const finalDecisions = (await call('get_work', { card_id })).card.decision_questions
  expect(finalDecisions.find((q: { id: string }) => q.id === 'D5')?.answer).toBe('A')
  expect(finalDecisions.find((q: { id: string }) => q.id === 'D6')?.answer).toBe('Yes')
})

it('refuses invalid repair_open_marker requests, protects against failures/races, masks only tool readback, and handles interrupted retries', async () => {
  const f = await fixture()
  const { call } = await f.connect('Worker A')
  const { card: { id: card_id } } = await call('create_work', {
    provider: 'jira', operation_id: 'create-refusals', name: 'Demo repair guards', owner: 'Avery', description: 'Check guards.',
  })
  const issue = f.issues.get('60001')!

  const validBroken = 'D1 [Answered]: Prior?\n  Answer: Yes\nD5: Missing open marker?\n  Option: (A) Yes\n  Option: (B) No'
  issue.fields[config.fields.decisions] = validBroken

  const reqBeforeMix = f.requests.length
  for (const extra of [
    { note: 'Repair note' },
    { name: 'Other name' },
    { description: 'Other desc' },
    { owner: 'Taylor' },
    { assignee: 'Robyn A' },
    { blocker: typedWait.blocker },
    { next_check_in: '2099-01-04' },
    { add_questions: [{ id: 'D6', question: 'Extra?' }] },
    { answers: [{ id: 'D1', answer: 'No' }] },
  ]) {
    expect(await call('update_work', {
      kind: 'jira_edit', card_id, operation_id: `mix-${Object.keys(extra)[0]}`, repair_open_marker: 'D5', ...extra,
    })).toMatchObject({ outcome: 'not-saved', code: 'invalid-work', message: expect.stringContaining('cannot be combined') })
  }
  expect(f.requests).toHaveLength(reqBeforeMix)

  // Already has [Open] or [Answered] marker, has an Answer line, missing ID, duplicate ID, or another broken entry.
  const refusals: Array<{ label: string; stored: string; target: string; expectMsg: RegExp }> = [
    { label: 'already-open', stored: 'D5 [Open]: Already open?', target: 'D5', expectMsg: /already has a \[Open\] marker/ },
    { label: 'already-answered', stored: 'D5 [Answered]: Done?\n  Answer: Yes', target: 'D5', expectMsg: /already has a \[Answered\] marker/ },
    { label: 'has-answer-line', stored: 'D5: Unmarked but answered?\n  Option: A\n  Answer: A', target: 'D5', expectMsg: /Answer line/ },
    { label: 'missing-id', stored: validBroken, target: 'D9', expectMsg: /was not found/ },
    { label: 'duplicate-unmarked', stored: 'D5: First?\nD5: Second?', target: 'D5', expectMsg: /appears multiple times/ },
    { label: 'duplicate-mixed', stored: 'D5 [Open]: First?\nD5: Second?', target: 'D5', expectMsg: /appears multiple times/ },
    { label: 'other-entry-broken', stored: 'D1 [Answered]: Prior?\n  Bogus: line\nD5: Missing?', target: 'D5', expectMsg: /Invalid Decision Questions line in D1/ },
  ]
  for (const { label, stored, target, expectMsg } of refusals) {
    issue.fields[config.fields.decisions] = jiraText(stored)
    const mutationsBefore = f.mutations().length
    expect(await call('update_work', {
      kind: 'jira_edit', card_id, operation_id: `refuse-${label}`, repair_open_marker: target,
    })).toMatchObject({ outcome: 'not-saved', code: 'invalid-work', message: expect.stringMatching(expectMsg) })
    expect(f.mutations()).toHaveLength(mutationsBefore)
    expect(issue.comments).toHaveLength(0)
  }

  // Old text too long for one comment -> refused before any write.
  issue.fields[config.fields.decisions] = jiraText(`D5: ${'x'.repeat(32_800)}`)
  const mutationsBeforeLong = f.mutations().length
  expect(await call('update_work', {
    kind: 'jira_edit', card_id, operation_id: 'refuse-too-long', repair_open_marker: 'D5',
  })).toMatchObject({ outcome: 'not-saved', code: 'invalid-work', message: expect.stringContaining('too long') })
  expect(f.mutations()).toHaveLength(mutationsBeforeLong)

  // Comment save fails -> field untouched.
  issue.fields[config.fields.decisions] = jiraText(validBroken)
  f.controls.commentResponse = 'rejected'
  expect(await call('update_work', {
    kind: 'jira_edit', card_id, operation_id: 'comment-rejected', repair_open_marker: 'D5',
  })).toMatchObject({ outcome: 'not-saved' })
  expect(adfText(issue.fields[config.fields.decisions])).toBe(validBroken)
  f.controls.commentResponse = undefined

  f.controls.omitComment = true
  expect(await call('update_work', {
    kind: 'jira_edit', card_id, operation_id: 'comment-omitted', repair_open_marker: 'D5',
  })).toMatchObject({ outcome: 'partially-saved', code: 'unconfirmed' })
  expect(adfText(issue.fields[config.fields.decisions])).toBe(validBroken)
  f.controls.omitComment = false

  // Field changed between reading and writing -> stops and leaves concurrent edit untouched.
  const concurrentEdit = 'D1 [Answered]: Prior?\n  Answer: Yes\nD5: Concurrent update?'
  f.controls.changeDecisionsOnCommentReadback = concurrentEdit
  const putsBeforeRace = f.requests.filter(r => r.method === 'PUT').length
  expect(await call('update_work', {
    kind: 'jira_edit', card_id, operation_id: 'race-changed', repair_open_marker: 'D5',
  })).toMatchObject({ outcome: 'partially-saved', code: 'invalid-work', message: expect.stringContaining('changed between reading and writing') })
  expect(f.requests.filter(r => r.method === 'PUT')).toHaveLength(putsBeforeRace)
  expect(adfText(issue.fields[config.fields.decisions])).toBe(concurrentEdit)

  issue.comments.length = 0
  const withSecret = 'D1 [Open]: Keep?\nD5: Rotate token=fixtureSecretValue123?'
  issue.fields[config.fields.decisions] = jiraText(withSecret)
  const repaired = await call('update_work', {
    kind: 'jira_edit', card_id, operation_id: 'repair-exact', repair_open_marker: 'D5',
  })
  expect(repaired).toMatchObject({
    outcome: 'saved', code: 'confirmed', card: { decision_text: expect.stringContaining('token=[credential omitted]') },
  })
  expect(JSON.stringify(repaired)).not.toContain('fixtureSecretValue123')
  expect(issue.comments).toHaveLength(1)
  expect(adfText(issue.comments[0]!.body)).toBe(
    `Decision Questions backup before repairing [Open] marker on D5 via Tin Star (Worker A)\nOperation: repair-exact\n\n${withSecret}`,
  )
  expect(adfText(issue.fields[config.fields.decisions])).toBe('D1 [Open]: Keep?\nD5 [Open]: Rotate token=fixtureSecretValue123?')

  // Interrupted PUT (loseEdit) + interrupted comment POST (commentResponse = 'unavailable' then retry) never duplicate comments or markers.
  issue.comments.length = 0
  issue.fields[config.fields.decisions] = jiraText(validBroken)
  f.controls.commentResponse = 'unavailable'
  expect(await call('update_work', {
    kind: 'jira_edit', card_id, operation_id: 'retry-after-comment-503', repair_open_marker: 'D5',
  })).toMatchObject({ outcome: 'partially-saved', code: 'unconfirmed' })
  expect(issue.comments).toHaveLength(0)
  f.controls.commentResponse = undefined
  f.controls.loseEdit = true
  expect(await call('update_work', {
    kind: 'jira_edit', card_id, operation_id: 'retry-after-comment-503', repair_open_marker: 'D5',
  })).toMatchObject({ outcome: 'partially-saved', code: 'unconfirmed' })
  expect(issue.comments).toHaveLength(1)
  expect(await call('update_work', {
    kind: 'jira_edit', card_id, operation_id: 'retry-after-comment-503', repair_open_marker: 'D5',
  })).toMatchObject({ outcome: 'saved', code: 'already-saved' })
  expect(issue.comments).toHaveLength(1)
  expect(adfText(issue.fields[config.fields.decisions])).toBe('D1 [Answered]: Prior?\n  Answer: Yes\nD5 [Open]: Missing open marker?\n  Option: (A) Yes\n  Option: (B) No')

  // Reusing the same operation_id with different repair arguments is refused.
  expect(await call('update_work', {
    kind: 'jira_edit', card_id, operation_id: 'retry-after-comment-503', repair_open_marker: 'D1',
  })).toMatchObject({ outcome: 'not-saved', code: 'invalid-work', message: expect.stringContaining('Operation ID') })
})

it('attaches a native First Mate worker on In Progress and Decision without false partial readback', async () => {
  const f = await fixture()
  const home = '/fixture/work-crew'
  const snapshotFile = join(f.root, 'work-crew-snapshot.json')
  const now = new Date().toISOString()
  const taskIds = ['worker-task-active', 'worker-task-decision', 'worker-task-todo']
  await writeFile(snapshotFile, JSON.stringify({
    schema: 'fm-fleet-snapshot.v1', fm_home: home, generated: now, main_inventory: { valid: true },
    tasks: taskIds.map(id => ({
      id, kind: 'crewmate', spawn_gen: `${id}-gen`, title: 'Attach fixture',
      current_state: { state: 'working', source: 'pane', observed_at: now, freshness: 'fresh' },
      endpoint: { exists: true, agent_alive: true, status: 'alive', observed_at: now, freshness: 'fresh' },
      paths: {},
    })),
    backlog: { present: true, records: [] },
  }))
  const { call } = await f.connect('Firstmate', [{ home, label: 'Firstmate', snapshotFile }])
  const workerFor = (id: string) => ({ kind: 'firstmate' as const, fm_home: home, task_id: id, first_observed_spawn_gen: `${id}-gen` })

  const activeWorker = workerFor('worker-task-active')
  const { card: activeCard } = await call('create_work', {
    provider: 'jira', operation_id: 'create-active-same-owner', name: 'Already active work',
    owner: 'Firstmate', description: 'Execute active item.',
  })
  f.issues.get(activeCard.issue_id)!.fields.status = { name: 'In Progress' }

  const activeAttach = await call('start_work', {
    card_id: activeCard.id, operation_id: 'attach-active-same-owner', worker: activeWorker,
  })
  expect(activeAttach).toMatchObject({
    outcome: 'saved', code: 'saved',
    saved_fields: ['Status', 'Last touched by', 'First Mate tasks'],
    card: {
      id: activeCard.id,
      properties: {
        Status: { value: 'In Progress' },
        Owner: { value: 'Firstmate' },
        'Last touched by': { value: 'Firstmate' },
      },
    },
  })
  expect(activeAttach.card.properties['First Mate tasks'].workerLinks).toEqual({
    status: 'valid', tasks: [{ fm_home: home, task_id: activeWorker.task_id, first_observed_spawn_gen: activeWorker.first_observed_spawn_gen }],
  })
  expect(await call('start_work', {
    card_id: activeCard.id, operation_id: 'reattach-active-same-owner', worker: activeWorker,
  })).toMatchObject({
    outcome: 'saved', code: 'already-saved',
    card: { id: activeCard.id, properties: { Status: { value: 'In Progress' } } },
  })

  const status = 'Decision'
  const heldWorker = workerFor('worker-task-decision')
  const { card } = await call('create_work', {
    provider: 'jira', operation_id: `create-${status}`, name: `Held in ${status}`,
    owner: 'Firstmate', description: `Work currently in ${status}.`,
  })
  f.issues.get(card.issue_id)!.fields.status = { name: status }
  let issueReads = 0
  f.holdIssueRead(async (id, response) => {
    if (id === card.issue_id && ++issueReads === 2) f.issues.get(id)!.fields.status = { name: 'Done' }
    return response
  })
  const beforeRace = f.mutations().length
  expect(await call('start_work', {
    card_id: card.id, operation_id: 'attach-after-decision-changed', worker: heldWorker,
  })).toMatchObject({
    outcome: 'not-saved', code: 'invalid-work', saved_fields: [],
    message: expect.stringContaining('Expected Status Decision, but Jira shows Done'),
  })
  expect(f.mutations()).toHaveLength(beforeRace)
  f.holdIssueRead(undefined)
  f.issues.get(card.issue_id)!.fields.status = { name: status }

  const beforeTransitions = f.requests.filter(r => r.method === 'POST' && r.path.endsWith('/transitions')).length
  const attached = await call('start_work', {
    card_id: card.id, operation_id: `attach-${status}`, worker: heldWorker,
  })
  expect(attached).toMatchObject({
    outcome: 'saved', code: 'saved',
    saved_fields: ['Status', 'Last touched by', 'First Mate tasks'],
    message: expect.stringContaining(status),
    card: {
      id: card.id,
      properties: {
        Status: { value: status },
        Owner: { value: 'Firstmate' },
        'Last touched by': { value: 'Firstmate' },
      },
    },
  })
  expect(attached.card.properties['First Mate tasks'].workerLinks).toEqual({
    status: 'valid', tasks: [{ fm_home: home, task_id: heldWorker.task_id, first_observed_spawn_gen: heldWorker.first_observed_spawn_gen }],
  })
  expect(f.requests.filter(r => r.method === 'POST' && r.path.endsWith('/transitions'))).toHaveLength(beforeTransitions)
  expect(await call('start_work', {
    card_id: card.id, operation_id: `reattach-${status}`, worker: heldWorker,
  })).toMatchObject({
    outcome: 'saved', code: 'already-saved',
    message: expect.stringContaining(status),
    card: { id: card.id, properties: { Status: { value: status } } },
  })

  const search = await call('search_work', { statuses: ['In Progress', 'Decision'], refresh: true })
  expect(search.records.find((r: any) => r.card.id === activeCard.id)?.links).toMatchObject([
    { verification: 'confirmed', state: 'current' },
  ])
  expect(search.records.find((r: any) => r.card.source?.properties?.Status?.value === 'Decision')?.links).toMatchObject([
    { verification: 'confirmed', state: 'current' },
  ])

  const { card: todoCard } = await call('create_work', {
    provider: 'jira', operation_id: 'create-todo', name: 'Unqueued work',
    owner: 'Firstmate', description: 'Not queued yet.',
  })
  f.issues.get(todoCard.issue_id)!.fields.status = { name: 'To Do' }
  const beforeTodo = f.mutations().length
  expect(await call('start_work', {
    card_id: todoCard.id, operation_id: 'refuse-todo', worker: workerFor('worker-task-todo'),
  })).toMatchObject({
    outcome: 'not-saved', code: 'invalid-work',
    saved_fields: [],
    message: expect.stringContaining('Start is unavailable from To Do'),
  })
  expect(f.mutations()).toHaveLength(beforeTodo)
})

it('validates optional fields.nextCheckInAt configuration and preserves unconfigured check-in behavior', async () => {
  const root = await mkdtemp(join(tmpdir(), 'jira-work-checkin-cfg-'))
  roots.push(root)
  const duplicate = { ...config, fields: { ...config.fields, nextCheckInAt: config.fields.owner } }
  await writeFile(join(root, 'config.json'), JSON.stringify({ reconciliation: { jira: duplicate } }))
  expect(loadReconciliationConfig(root).jiraWork).toBeUndefined()

  const configured = { ...config, fields: { ...config.fields, nextCheckInAt: 'customfield_10000' } }
  await writeFile(join(root, 'config.json'), JSON.stringify({ reconciliation: { jira: configured } }))
  expect(loadReconciliationConfig(root).jiraWork?.fields.nextCheckInAt).toBe('customfield_10000')

  const f = await fixture()
  const { call } = await f.connect()
  const { card } = await call('create_work', { provider: 'jira', operation_id: 'create-unconfigured', name: 'Unconfigured check-in', owner: 'Avery' })
  expect(card).not.toHaveProperty('next_check_in_at')
  expect(card).not.toHaveProperty('next_check_in')
  const issue = f.issues.get(card.issue_id)!
  issue.fields.status = { name: 'Waiting For' }
  const writesBefore = f.mutations().length
  expect(await call('update_work', {
    kind: 'jira_edit', card_id: card.id, operation_id: 'reject-ts-unconfigured',
    next_check_in: '2099-01-04T15:00:00Z',
  })).toMatchObject({ outcome: 'not-saved', code: 'invalid-work', message: expect.stringContaining('fields.nextCheckInAt') })
  issue.fields.status = { name: 'In Progress' }
  expect(await call('transition_work', {
    card_id: card.id, operation_id: 'reject-block-ts-unconfigured', verb: 'Block',
    blocker: typedWait.blocker, next_check_in: '2099-01-04T15:00:00Z',
  })).toMatchObject({ outcome: 'not-saved', code: 'invalid-work', message: expect.stringContaining('fields.nextCheckInAt') })
  expect(f.mutations()).toHaveLength(writesBefore)
})

it.each([false, true])('reads, writes, clears, and validates ISO 8601 date-time check-ins when fields.nextCheckInAt is configured (withNotion=%s)', async withNotion => {
  vi.useFakeTimers({ toFake: ['Date'] })
  onTestFinished(() => { vi.useRealTimers() })
  const nextCheckInAt = 'customfield_10000'
  const f = await fixture(config.projectId, withNotion, config.url, { nextCheckInAt })
  const { client, call, sources } = await f.connect(undefined, undefined, 0)
  const { tools } = await client.listTools()
  const ajv = addFormats(new Ajv({ strict: false }))
  const validateUpdate = ajv.compile(tools.find(tool => tool.name === 'update_work')!.inputSchema)
  const validateTransition = ajv.compile(tools.find(tool => tool.name === 'transition_work')!.inputSchema)
  const cardIdFormat = `jira:${new URL(config.url).hostname}:${config.projectId}:60001`
  expect(validateUpdate({ kind: 'jira_edit', card_id: cardIdFormat, operation_id: 's1', next_check_in: '2099-01-04T19:14:00Z' })).toBe(true)
  expect(validateUpdate({ kind: 'jira_edit', card_id: cardIdFormat, operation_id: 's2', next_check_in: '2099-01-04T14:14:00-05:00' })).toBe(true)
  expect(validateUpdate({ kind: 'jira_edit', card_id: cardIdFormat, operation_id: 's3', next_check_in: '2099-01-04' })).toBe(true)
  expect(validateUpdate({ kind: 'jira_edit', card_id: cardIdFormat, operation_id: 's4', next_check_in: '2099-01-04T14:14:00' })).toBe(false)
  expect(validateTransition({ card_id: cardIdFormat, operation_id: 's5', verb: 'Block', blocker: typedWait.blocker, next_check_in: '2099-01-04T19:14:00Z' })).toBe(true)

  const { card } = await call('create_work', { provider: 'jira', operation_id: 'create-dt', name: 'Timed check-in', owner: 'Firstmate' })
  const issue = f.issues.get(card.issue_id)!
  issue.fields.status = { name: 'In Progress' }

  // Block with an ISO 8601 date-time whose UTC date (Jan 5 03:30Z) is Jan 4 22:30 in America/New_York.
  const blocked = await call('transition_work', {
    card_id: card.id, operation_id: 'block-dt', verb: 'Block',
    blocker: typedWait.blocker, next_check_in: '2099-01-05T03:30:00Z',
  })
  expect(blocked).toMatchObject({
    outcome: 'saved',
    card: {
      status: 'Waiting For',
      due_date: '2099-01-04',
      next_check_in_at: '2099-01-05T03:30:00.000+0000',
      next_check_in: '2099-01-05T03:30:00.000Z',
    },
  })
  expect(issue.fields.duedate).toBe('2099-01-04')
  expect(issue.fields[nextCheckInAt]).toBe('2099-01-05T03:30:00.000+0000')

  // Reject past moment even on today's calendar date.
  const pastMoment = new Date(Date.now() - 60_000).toISOString()
  expect(await call('update_work', {
    kind: 'jira_edit', card_id: card.id, operation_id: 'past-moment', next_check_in: pastMoment,
  })).toMatchObject({ outcome: 'not-saved', code: 'invalid-work', message: expect.stringContaining('future') })

  // Update via update_work with an offset timestamp (-05:00) and verify readback + search_work + checkInWatchdog.
  const edited = await call('update_work', {
    kind: 'jira_edit', card_id: card.id, operation_id: 'edit-dt', next_check_in: '2099-01-04T14:14:00-05:00',
  })
  expect(edited).toMatchObject({
    outcome: 'saved',
    card: {
      due_date: '2099-01-04',
      next_check_in_at: '2099-01-04T19:14:00.000+0000',
      next_check_in: '2099-01-04T19:14:00.000Z',
    },
  })
  expect(await call('get_work', { card_id: card.id, details: false })).toMatchObject({
    outcome: 'available',
    card: {
      due_date: '2099-01-04',
      next_check_in_at: '2099-01-04T19:14:00.000+0000',
      next_check_in: '2099-01-04T19:14:00.000Z',
    },
  })

  const searchTimed = await call('search_work', { owner: 'Firstmate', statuses: ['Waiting For'], refresh: true })
  expect(searchTimed.records.find((record: { card: { id: string } }) => record.card.id === card.id)?.card).toMatchObject({
    checkpoint: { at: '2099-01-04T19:14:00.000+0000', state: 'upcoming' },
    source: { properties: { 'Next check-in': { id: nextCheckInAt, value: { start: '2099-01-04T19:14:00.000+0000' } } } },
  })
  const { checkInDecisions, CheckInWatchdog } = await import('../checkInWatchdog')
  const nativeCheckInSnapshot = async (at: number) => {
    vi.setSystemTime(at)
    return sources.checkInSnapshot(true)
  }
  const timedBefore = Date.parse('2099-01-04T14:30:00Z')
  expect(checkInDecisions(await nativeCheckInSnapshot(timedBefore), timedBefore).find(d => d.cardId === card.id)).toMatchObject({
    due: false,
    dueAt: '2099-01-04T19:14:00.000Z',
  })
  const timedAfter = Date.parse('2099-01-04T19:15:00Z')
  expect(checkInDecisions(await nativeCheckInSnapshot(timedAfter), timedAfter).find(d => d.cardId === card.id)).toMatchObject({
    due: true,
    dueAt: '2099-01-04T19:14:00.000Z',
  })

  const watchdog = new CheckInWatchdog(sources, f.root, async () => ({ deliveryEnabled: true }))
  await watchdog.sweep(true)
  await watchdog.sweep(true)
  expect(await watchdog.rows()).toMatchObject([{ cardId: card.id, dueAt: '2099-01-04T19:14:00.000Z' }])
  expect((await watchdog.bridgeWork()).pending).toMatchObject([{ body: expect.stringContaining(`${config.url}/browse/${issue.key}`) }])

  // Plain date write clears the date-time field and restores 09:00 America/New_York behavior.
  const cleared = await call('update_work', {
    kind: 'jira_edit', card_id: card.id, operation_id: 'clear-dt', next_check_in: '2099-01-06',
  })
  expect(cleared).toMatchObject({
    outcome: 'saved',
    card: {
      due_date: '2099-01-06',
      next_check_in_at: null,
      next_check_in: '2099-01-06T14:00:00.000Z',
    },
  })
  expect(issue.fields[nextCheckInAt]).toBeNull()
  const searchDateOnly = await call('search_work', { owner: 'Firstmate', statuses: ['Waiting For'], refresh: true })
  expect(searchDateOnly.records.find((record: { card: { id: string } }) => record.card.id === card.id)?.card).toMatchObject({
    checkpoint: { at: '2099-01-06', state: 'upcoming' },
    source: { properties: { 'Next check-in': { id: 'duedate', value: { start: '2099-01-06' } } } },
  })
  const dateOnlyAtNineEt = Date.parse('2099-01-06T14:00:00Z')
  expect(checkInDecisions(await nativeCheckInSnapshot(dateOnlyAtNineEt), dateOnlyAtNineEt).find(d => d.cardId === card.id)).toMatchObject({
    due: false,
    dueAt: '2099-01-06T14:00:00.000Z',
  })
  const dateOnlyAfterNineEt = Date.parse('2099-01-06T14:01:00Z')
  expect(checkInDecisions(await nativeCheckInSnapshot(dateOnlyAfterNineEt), dateOnlyAfterNineEt).find(d => d.cardId === card.id)).toMatchObject({
    due: true,
    dueAt: '2099-01-06T14:00:00.000Z',
  })

  // Plain date via transition_work Block also clears an existing nextCheckInAt.
  expect(await call('update_work', {
    kind: 'jira_edit', card_id: card.id, operation_id: 'rearm-dt', next_check_in: '2099-01-07T15:00:00Z',
  })).toMatchObject({ outcome: 'saved', card: { next_check_in_at: '2099-01-07T15:00:00.000+0000' } })
  issue.fields.status = { name: 'In Progress' }
  expect(await call('transition_work', {
    card_id: card.id, operation_id: 'block-plain-clears-dt', verb: 'Block',
    blocker: typedWait.blocker, next_check_in: '2099-01-08',
  })).toMatchObject({
    outcome: 'saved',
    card: { status: 'Waiting For', due_date: '2099-01-08', next_check_in_at: null, next_check_in: '2099-01-08T14:00:00.000Z' },
  })
  expect(issue.fields[nextCheckInAt]).toBeNull()
})

it('attaches files via attach_work with multipart upload, provenance comment, idempotent retries, size and base64 guards, and Jira error surfacing', async () => {
  const f = await fixture()
  const issue = f.make('60101', 'WORK-101', config.projectId, { [config.fields.owner]: { value: 'Mate A' } })
  f.issues.set(issue.id, issue)
  const card_id = `jira:sample.atlassian.net:${config.projectId}:${issue.id}`
  const token = installToken(f.root)
  const settings = JSON.parse(await readFile(join(f.root, 'config.json'), 'utf8'))
  settings.mcp = { mateLabels: ['Mate A', 'Mate B'] }
  await writeFile(join(f.root, 'config.json'), JSON.stringify(settings))

  const { sources } = await f.connect()
  const mcp = new ReconciliationMcp(sources, f.root)
  const http = createServer((req, res) => { void mcp.handle(req, res) })
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve))
  const address = http.address()
  if (!address || typeof address === 'string') throw new Error('Expected fixture port')
  const base = `http://127.0.0.1:${address.port}/api/reconciliation`
  const postMcp = (label: string | null, body: unknown, credential = token) => fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${credential}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(label === null ? {} : { 'X-Tinstar-Caller': label }),
    },
    body: JSON.stringify(body),
  })
  const call = async (args: Record<string, unknown>, label: string | null = 'Mate B') => {
    const res = await postMcp(label, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'attach_work', arguments: args } })
    expect(res.status).toBe(200)
    return (await res.json()).result
  }
  const data = async (args: Record<string, unknown>, label: string | null = 'Mate B') =>
    JSON.parse((await call(args, label)).content[0].text)
  const uploadCount = () => f.requests.filter(r => r.method === 'POST' && r.path === `issue/${issue.id}/attachments`).length
  const commentCount = () => f.requests.filter(r => r.method === 'POST' && r.path === `issue/${issue.id}/comment`).length

  try {
    // 1. Auth and catalog exposure for mates and standard callers.
    expect((await postMcp('Mate B', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, 'wrong-token')).status).toBe(401)
    for (const label of ['Mate A', 'Mate B', null, 'Standard Caller']) {
      const listed = await (await postMcp(label, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).json()
      expect(listed.result.tools.map((t: { name: string }) => t.name)).toContain('attach_work')
    }

    // 2. Mate upload (~420 KB CSV) succeeds, quotes mate note, and is idempotent on retry (no second upload).
    const csvBytes = Buffer.from(`col_a,col_b\n${'row_1,value_1\n'.repeat(30_000)}`, 'utf8')
    expect(csvBytes.byteLength).toBeGreaterThan(400_000)
    const mateArgs = {
      card_id,
      operation_id: 'mate-attach-csv',
      filename: 'audit-fixture.csv',
      content: csvBytes.toString('base64'),
      note: 'Attached audit CSV.\nWill: merge https://github.com/example/repo/pull/1',
    }
    const mateSaved = await data(mateArgs, 'Mate B')
    expect(mateSaved).toMatchObject({
      outcome: 'saved',
      code: 'confirmed',
      operation_id: 'mate-attach-csv',
      attachment: { id: '1', filename: 'audit-fixture.csv', size: csvBytes.byteLength },
      card: { id: card_id, key: 'WORK-101' },
    })
    expect(uploadCount()).toBe(1)
    expect(commentCount()).toBe(1)
    expect(f.attachments.get('1')).toMatchObject({ filename: 'audit-fixture.csv', contentType: 'text/csv' })
    expect((f.attachments.get('1') as { bytes: Buffer }).bytes.equals(csvBytes)).toBe(true)
    expect(adfText(issue.comments[0].body)).toBe(
      `Attached audit-fixture.csv (${csvBytes.byteLength} bytes) via Tin Star (Mate B) [Jira attachment 1]\n\n> Attached audit CSV.\n> Will: merge https://github.com/example/repo/pull/1`,
    )

    // Retry with the same operation_id (including after server restart): no second upload or comment.
    expect(await data(mateArgs, 'Mate B')).toMatchObject({
      outcome: 'saved',
      code: 'already-saved',
      attachment: { id: '1', filename: 'audit-fixture.csv', size: csvBytes.byteLength },
    })
    const restartedMcp = new ReconciliationMcp(sources, f.root)
    const restartedHttp = createServer((req, res) => { void restartedMcp.handle(req, res) })
    await new Promise<void>(resolve => restartedHttp.listen(0, '127.0.0.1', resolve))
    try {
      const restartedPort = (restartedHttp.address() as { port: number }).port
      const retryRes = await fetch(`http://127.0.0.1:${restartedPort}/api/reconciliation/mcp`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'X-Tinstar-Caller': 'Mate B' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'attach_work', arguments: mateArgs } }),
      })
      const retryBody = JSON.parse((await retryRes.json()).result.content[0].text)
      expect(retryBody).toMatchObject({ outcome: 'saved', code: 'already-saved', attachment: { id: '1' } })
    } finally {
      await new Promise<void>((resolve, reject) => restartedHttp.close(err => err ? reject(err) : resolve()))
    }
    expect(uploadCount()).toBe(1)
    expect(commentCount()).toBe(1)

    // Reusing the same operation_id with different inputs is refused.
    expect(await data({ ...mateArgs, filename: 'different.csv' }, 'Mate B')).toMatchObject({
      outcome: 'not-saved',
      code: 'invalid-work',
      message: expect.stringContaining('Operation ID'),
    })
    expect(uploadCount()).toBe(1)

    // 3. Standard caller upload succeeds and attributes caller cleanly.
    const summaryBytes = Buffer.from('summary\nok\n', 'utf8')
    const stdSaved = await data({
      card_id,
      operation_id: 'std-attach',
      filename: 'summary.txt',
      content: summaryBytes.toString('base64'),
      note: 'Standard caller artifact.',
    }, 'Standard Caller')
    expect(stdSaved).toMatchObject({
      outcome: 'saved',
      code: 'confirmed',
      attachment: { id: '2', filename: 'summary.txt', size: summaryBytes.byteLength },
    })
    expect(adfText(issue.comments[1].body)).toBe(
      `Attached summary.txt (${summaryBytes.byteLength} bytes) via Tin Star (Standard Caller) [Jira attachment 2]\n\nStandard caller artifact.`,
    )
    expect(uploadCount()).toBe(2)

    // 4. Bad base64 and invalid filenames are rejected before any Jira request.
    const requestsBeforeInvalid = f.requests.length
    for (const badContent of ['', '====', 'not valid base64!', 'abc', 'AB==', 'SGVsbG8', 'AA=A']) {
      expect(await data({
        card_id,
        operation_id: `bad-b64-${badContent}`,
        filename: 'bad.txt',
        content: badContent,
      })).toMatchObject({
        outcome: 'not-saved',
        code: 'invalid-work',
        message: expect.stringContaining('base64'),
      })
    }
    expect((await call({
      card_id,
      operation_id: 'bad-path',
      filename: '../escape.txt',
      content: summaryBytes.toString('base64'),
    })).isError).toBe(true)
    for (const label of ['Mate B', 'Standard Caller']) {
      for (const filename of ['tinstar-contract-deadbeef.json', ' TinStar-Contract-other.csv']) {
        expect((await call({ ...mateArgs, filename, operation_id: 'reserved-name' }, label)).isError).toBe(true)
      }
    }
    expect(f.requests).toHaveLength(requestsBeforeInvalid)

    // 5. Oversize (> 10 MiB decoded) fits inside the 16 MiB MCP route body limit and returns a clear decoded-limit error.
    const oversizeBase64 = Buffer.alloc(10 * 1024 * 1024 + 1, 0x61).toString('base64')
    expect(await data({
      card_id,
      operation_id: 'oversize-decoded',
      filename: 'too-big.bin',
      content: oversizeBase64,
    })).toMatchObject({
      outcome: 'not-saved',
      code: 'invalid-work',
      message: expect.stringContaining('10 MiB'),
    })
    expect(f.requests).toHaveLength(requestsBeforeInvalid)

    // Workflow route keeps its 2 MiB limit while MCP rejects > 16 MiB bodies.
    const postRawStatus = (path: string, headers: Record<string, string>, payload: string) => new Promise<number>((resolve, reject) => {
      const req = createHttpRequest({
        hostname: '127.0.0.1',
        port: address.port,
        path: `/api/reconciliation${path}`,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), ...headers },
      }, res => {
        res.resume()
        resolve(res.statusCode ?? 0)
      })
      req.on('error', reject)
      req.end(payload)
    })
    expect(await postRawStatus('/workflow', { 'X-Tinstar-UI': '1' }, JSON.stringify({ operation: 'get', input: { card_id, pad: 'x'.repeat(2 * 1024 * 1024 + 1024) } }))).toBe(400)
    expect(await postRawStatus('/mcp', { Authorization: `Bearer ${token}` }, JSON.stringify({ jsonrpc: '2.0', id: 99, pad: 'x'.repeat(16 * 1024 * 1024 + 1024) }))).toBe(400)

    // 6. Jira errors surfaced (4xx definite rejection + retry, 5xx unconfirmed + lost-response recovery, comment failure recovery).
    f.controls.attachmentStatus = 403
    const denied = await data({
      card_id,
      operation_id: 'jira-denied',
      filename: 'denied.csv',
      content: summaryBytes.toString('base64'),
    })
    expect(denied).toMatchObject({
      outcome: 'not-saved',
      code: 'jira-unavailable',
      message: 'Jira returned HTTP 403',
    })
    f.controls.attachmentStatus = 0
    const uploadsBeforeDeniedRetry = uploadCount()
    expect(await data({
      card_id,
      operation_id: 'jira-denied',
      filename: 'denied.csv',
      content: summaryBytes.toString('base64'),
    })).toEqual(denied)
    expect(uploadCount()).toBe(uploadsBeforeDeniedRetry)

    f.controls.loseAttachment = true
    const lostArgs = {
      card_id,
      operation_id: 'lost-upload',
      filename: 'lost.csv',
      content: summaryBytes.toString('base64'),
    }
    expect(await data(lostArgs)).toMatchObject({
      outcome: 'partially-saved',
      code: 'unconfirmed',
    })
    const uploadsBeforeLostRetry = uploadCount()
    expect(await data(lostArgs)).toMatchObject({
      outcome: 'saved',
      code: 'already-saved',
      attachment: { filename: 'lost.csv', size: summaryBytes.byteLength },
    })
    expect(uploadCount()).toBe(uploadsBeforeLostRetry)

    const commentsBeforeCorrection = commentCount()
    f.controls.commentResponse = 'rejected'
    const commentFailArgs = {
      ...lostArgs,
      operation_id: 'comment-fail',
      content: Buffer.from('summary\nno\n').toString('base64'),
    }
    expect(await data(commentFailArgs)).toMatchObject({
      outcome: 'partially-saved',
      code: 'unconfirmed',
      attachment: { filename: 'lost.csv', size: summaryBytes.byteLength },
      message: expect.stringContaining('HTTP 403'),
    })
    f.controls.commentResponse = undefined
    const uploadsBeforeCommentRetry = uploadCount()
    expect(await data(commentFailArgs)).toMatchObject({
      outcome: 'saved',
      code: 'already-saved',
      attachment: { filename: 'lost.csv', size: summaryBytes.byteLength },
    })
    expect(uploadCount()).toBe(uploadsBeforeCommentRetry)
    expect(commentCount()).toBe(commentsBeforeCorrection + 2)

    f.controls.commentResponse = 'wrong-id'
    const ambiguousArgs = { ...lostArgs, operation_id: 'comment-ambiguous' }
    expect(await data(ambiguousArgs)).toMatchObject({ outcome: 'partially-saved' })
    f.controls.commentResponse = undefined
    const commentsBeforeRetry = commentCount()
    expect(await data(ambiguousArgs)).toMatchObject({ outcome: 'saved', code: 'already-saved' })
    expect(commentCount()).toBe(commentsBeforeRetry)
  } finally {
    await new Promise<void>((resolve, reject) => http.close(error => error ? reject(error) : resolve()))
  }
}, 20_000)

it('restricts Accept Review and Accept Final to owner caller paths while keeping Submit for Review and Reject Review open', async () => {
  const f = await fixture()
  const issue = f.make('60901', 'DEMO-1', config.projectId, {
    status: { name: 'In Progress' },
    description: jiraText('Run the demo checks and verify they pass.'),
    [config.fields.owner]: { value: 'Firstmate' },
  })
  f.issues.set(issue.id, issue)
  const card_id = `jira:${new URL(config.url).hostname}:${config.projectId}:${issue.id}`
  const { call: pmCall, client: pmClient, sources } = await f.connect('Firstmate')

  const { tools } = await pmClient.listTools()
  expect(tools.find(t => t.name === 'transition_work')?.description).toContain('the owner-chatgpt caller name and the owner connection’s credential proof')
  expect(tools.find(t => t.name === 'update_work')?.description).toContain('the owner-chatgpt caller name and the owner connection’s credential proof')

  // Agent callers can still Submit for Review and Reject Review.
  expect(await pmCall('transition_work', {
    card_id,
    operation_id: 'demo-submit-review',
    verb: 'Submit for Review',
    evidence: 'Demo checks passed.',
  })).toMatchObject({ outcome: 'saved', card: { status: 'Ready for Review' } })

  // Non-owner callers (3 agents, PM agent, and unlabelled HTTP MCP -> Tin Star MCP)
  // are refused for both Accept Review and Accept Final before any Jira write or receipt.
  const mcp = new ReconciliationMcp(sources, f.root)
  const http = createServer((req, res) => { void mcp.handle(req, res) })
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve))
  const jira = f.jira()
  try {
    const address = http.address()
    if (!address || typeof address === 'string') throw new Error('Expected fixture port')
    const token = installToken(f.root)
    const callOverHttp = async (name: string, args: Record<string, unknown>, callerHeader?: string, proof?: string) => {
      const res = await fetch(`http://127.0.0.1:${address.port}/api/reconciliation/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Authorization: `Bearer ${token}`,
          ...(callerHeader ? { 'X-Tinstar-Caller': callerHeader } : {}),
          ...(proof ? { 'X-Tinstar-Caller-Authorization': proof } : {}),
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      })
      const payload = await res.json() as { result: { content: Array<{ text: string }> } }
      return JSON.parse(payload.result.content[0]!.text)
    }

    const ownerToken = randomBytes(32).toString('hex')
    const ownerTokenFile = join(f.root, 'owner-caller-token')
    await writeFile(ownerTokenFile, `Bearer ${ownerToken}\n`, { mode: 0o600 })
    const baseSettings = JSON.parse(await readFile(join(f.root, 'config.json'), 'utf8'))
    const saveGrant = async (granted: boolean) => {
      await writeFile(join(f.root, 'config.json'), JSON.stringify({
        ...baseSettings,
        ask: { ownerLogins: ['owner@example.test'], bridgeToken: randomBytes(32).toString('hex') },
        mcp: { ...(baseSettings.mcp ?? {}), prReadGrants: granted ? [{ callerId: 'owner-chatgpt', callerTokenFile: ownerTokenFile, ownerLogin: 'owner@example.test' }] : [] },
      }))
    }

    const refusedCallers: Array<{ label: string; header?: string }> = [
      { label: 'Agent Alpha', header: 'Agent Alpha' },
      { label: 'Agent Beta', header: 'Agent Beta' },
      { label: 'Agent Gamma', header: 'Agent Gamma' },
      { label: 'Firstmate', header: 'Firstmate' },
      { label: 'Tin Star UI', header: 'Tin Star UI' },
      { label: 'Tin Star MCP', header: undefined },
    ]
    const requestsBefore = f.requests.length
    const mutationsBefore = f.mutations().length
    for (const { label, header } of refusedCallers) {
      for (const verb of ['Accept Review', 'Accept Final'] as const) {
        const opId = `refuse-${label}-${verb}`
        expect(await callOverHttp('transition_work', {
          card_id,
          operation_id: opId,
          verb,
          evidence: 'Demo evidence',
        }, header)).toMatchObject({
          outcome: 'not-saved',
          code: 'owner-only',
          operation_id: opId,
          card_id,
          message: expect.stringContaining('Only the owner'),
        })
        expect(await jira.writeDispatched(label, opId)).toBe(false)
      }
      expect(await callOverHttp('update_work', {
        kind: 'accept_review',
        card_id: `${jiraCardPrefix}60901`,
        operation_id: `refuse-accept-review-${label}`,
        submission_key: 'demo-sub',
        feedback: 'Agent tried to accept',
        remaining_scope: [],
        scope_complete: true,
      }, header)).toMatchObject({
        outcome: 'not-saved',
        code: 'owner-only',
        message: expect.stringContaining('Only the owner'),
      })
    }

    // Without a matching grant or valid proof, owner-chatgpt is treated as unlabelled (Tin Star MCP) and refused.
    const checkOwnerRefused = async (tag: string, proof?: string) => {
      for (const verb of ['Accept Review', 'Accept Final'] as const) {
        const opId = `refuse-owner-${tag}-${verb}`
        expect(await callOverHttp('transition_work', {
          card_id,
          operation_id: opId,
          verb,
          evidence: 'Demo evidence',
        }, 'owner-chatgpt', proof)).toMatchObject({
          outcome: 'not-saved',
          code: 'owner-only',
          operation_id: opId,
          card_id,
          message: expect.stringContaining('Only the owner'),
        })
        expect(await jira.writeDispatched('owner-chatgpt', opId)).toBe(false)
        expect(await jira.writeDispatched('Tin Star MCP', opId)).toBe(false)
      }
      expect(await callOverHttp('update_work', {
        kind: 'accept_review',
        card_id: `${jiraCardPrefix}60901`,
        operation_id: `refuse-owner-accept-review-${tag}`,
        submission_key: 'demo-sub',
        feedback: 'Unverified owner tried to accept',
        remaining_scope: [],
        scope_complete: true,
      }, 'owner-chatgpt', proof)).toMatchObject({
        outcome: 'not-saved',
        code: 'owner-only',
        message: expect.stringContaining('Only the owner'),
      })
    }
    await checkOwnerRefused('no-grant-no-proof')
    await checkOwnerRefused('no-grant-with-proof', `Bearer ${ownerToken}`)
    await saveGrant(true)
    await checkOwnerRefused('missing-proof')
    await checkOwnerRefused('wrong-proof', 'Bearer wrong-owner-proof')

    for (const verb of ['Accept Review', 'Accept Final'] as const) {
      const operation_id = `ui-direct-${verb}`
      expect(await jira.transition({
        card_id,
        operation_id,
        verb,
        evidence: 'Demo evidence',
      }, 'Tin Star UI')).toMatchObject({ outcome: 'not-saved', code: 'owner-only' })
      expect(await jira.writeDispatched('Tin Star UI', operation_id)).toBe(false)
    }
    expect(f.requests).toHaveLength(requestsBefore)
    expect(f.mutations()).toHaveLength(mutationsBefore)

    // Reject Review remains allowed for an agent caller.
    expect(await pmCall('transition_work', {
      card_id,
      operation_id: 'demo-reject-review',
      verb: 'Reject Review',
      to: 'Queued',
      reason: 'Missing a check in demo.',
    })).toMatchObject({ outcome: 'saved', card: { status: 'Queued' } })

    // Re-enter Ready for Review and verify owner-chatgpt succeeds for Accept Review with valid proof.
    issue.fields.status = { name: 'Ready for Review' }
    expect(await callOverHttp('transition_work', {
      card_id,
      operation_id: 'owner-accept-review',
      verb: 'Accept Review',
      evidence: 'Owner accepted demo output.',
    }, 'owner-chatgpt', `Bearer ${ownerToken}`)).toMatchObject({ outcome: 'saved', card: { status: 'Waiting for Prod Release' } })

    // Reset to Ready for Review and verify owner-chatgpt succeeds for Accept Final with valid proof.
    issue.fields.status = { name: 'Ready for Review' }
    expect(await callOverHttp('transition_work', {
      card_id,
      operation_id: 'owner-accept-final',
      verb: 'Accept Final',
      evidence: 'Owner verified demo output.',
    }, 'owner-chatgpt', `Bearer ${ownerToken}`)).toMatchObject({ outcome: 'saved', card: { status: 'Done' } })
  } finally {
    await new Promise<void>((resolve, reject) => http.close(error => error ? reject(error) : resolve()))
  }
})
