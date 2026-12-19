import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { tendWakeEventType, tendWakeTopic } from '../../../../event-publisher/tendWake.js'
import { loadReconciliationConfig, type JiraWorkConfig, type TswTendConfig } from '../config'
import { JiraWork, type TendIssue } from '../jiraWork'
import { jiraText } from '../jira'
import {
  classifyDependentMatch,
  isInConfiguredProject,
  parseTicketStatusEvent,
  TswTendDebouncer,
  TswTendHandler,
  type SettledStatusBurst,
  type TendJiraAdapter,
  type TendWakeFact,
  type TicketStatusEvent,
} from '../tswTend'

const cloudId = '11111111-2222-4333-8444-555555555555'
const site = 'https://example.atlassian.net'
const projectId = '10001'
const projectKey = 'PROJ'
const blocksLinkTypeId = '10000'
const flaggedField = 'customfield_11007'

const tempDirs: string[] = []
afterEach(() => {
  vi.useRealTimers()
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeConfig(overrides: Partial<TswTendConfig> = {}): TswTendConfig {
  return {
    enabled: true,
    dryRun: false,
    server: 'nats://127.0.0.1:4222',
    stream: 'TINSTAR_FACTS',
    durable: 'tsw-tend',
    filterSubject: 'tinstar.fact.jira.ticket.>',
    projectKeys: [projectKey],
    debounceMs: 20_000,
    fields: {
      flagged: flaggedField,
      flaggedValue: 'Impediment',
      parent: 'parent',
    },
    transitions: {
      epicClose: { name: 'Close', id: '99', to: 'Done' },
      resolveWait: { name: 'Resolve Wait', id: '22', to: 'Queued' },
    },
    teammates: ['teammate-a', 'teammate-b'],
    ownerReviewers: ['Owner Name'],
    neverQueue: ['PROJ-999'],
    deferredLabels: ['deferred', 'defer', 'on-hold'],
    ...overrides,
  }
}

function makeIssue(overrides: Partial<TendIssue> = {}): TendIssue {
  const issueId = overrides.issueId ?? '101'
  const key = overrides.key ?? 'PROJ-101'
  return {
    cardId: `jira:example.atlassian.net:${projectId}:${issueId}`,
    issueId,
    key,
    url: `${site}/browse/${key}`,
    projectId,
    projectKey,
    issueTypeId: '10100',
    issueType: 'Task',
    status: 'In Progress',
    summary: 'Example work item',
    owner: 'team-alpha',
    assignee: null,
    assigneeId: null,
    labels: [],
    dueDate: null,
    nextCheckInAt: null,
    description: 'Complete the task and attach verification.',
    instructionText: 'Complete the task and attach verification.',
    externalBlocker: { type: null, target: '', unblocks_when: '' },
    externalPresent: false,
    flagged: false,
    parent: null,
    links: [],
    decisionSummary: { open: [], answered: [], error: null },
    firstMateTasks: { value: '', workerLinks: { status: 'unknown', reason: 'No declared First Mate tasks' } },
    lastTouchedBy: null,
    prUrls: [],
    ...overrides,
  }
}

function makeStatusEvent(
  issueId: string,
  issueKey: string,
  before: string,
  after: string,
  eventId = `event:${issueId}:${before}:${after}`,
  overrides: Partial<TicketStatusEvent> = {},
): TicketStatusEvent {
  return {
    schema: 'event-publisher.event.v1',
    event_id: eventId,
    event_type: 'ticket.status.changed',
    observed_at: '2026-12-19T12:00:00Z',
    occurred_at: '2026-12-19T11:59:59Z',
    source: { provider: 'jira', cloud_id: cloudId, site, project_id: projectId },
    subject: { type: 'ticket', id: `jira:ticket:${cloudId}:${issueId}` },
    change: { field: 'status', before, after },
    evidence: { source_reference: { issue_id: issueId, issue_key: issueKey } },
    ...overrides,
  }
}

function makeBurst(issue: TendIssue, fromStatus: string | null, toStatus: string, lastEventId = 'evt-1'): SettledStatusBurst {
  return {
    subjectId: `jira:ticket:${cloudId}:${issue.issueId}`,
    issueId: issue.issueId,
    issueKey: issue.key,
    fromStatus,
    toStatus,
    lastEventId,
    occurredAt: '2026-12-19T11:59:59Z',
    eventCount: 1,
  }
}

function makeAdapter(
  issues: Map<string, TendIssue>,
  { epicChildrenMap = new Map<string, Array<{ id: string; key: string; status: string; issueTypeId: string | null }>>() } = {},
) {
  const calls: Array<{ method: string; args: unknown[] }> = []
  const adapter: TendJiraAdapter = {
    projectId,
    cloudId,
    jiraSite: site,
    epicIssueTypeId: '10101',
    blocksLinkTypeId,
    async readTendIssue(identifier) {
      const found = issues.get(identifier) ?? [...issues.values()].find(item => item.key === identifier)
      if (!found) throw new Error(`Missing issue ${identifier}`)
      return found
    },
    async setTendFlag(cardId, operationId, flagged, field, value, actor) {
      calls.push({ method: 'setTendFlag', args: [cardId, operationId, flagged, field, value, actor] })
      return { outcome: 'saved' }
    },
    async epicChildren(epicKey) {
      return epicChildrenMap.get(epicKey) ?? []
    },
    async closeTendEpic(cardId, operationId, transition, comment, actor) {
      calls.push({ method: 'closeTendEpic', args: [cardId, operationId, transition, comment, actor] })
      return { outcome: 'saved' }
    },
    async waitingForTendCards() {
      return [...issues.values()].filter(item => item.status === 'Waiting For')
    },
    async clearWaitAndFlagForTend(cardId, operationId, options, actor) {
      calls.push({ method: 'clearWaitAndFlagForTend', args: [cardId, operationId, options, actor] })
      return { outcome: 'saved' }
    },
    async transition(input, actor, _before, _defer, _preflight, preferred) {
      calls.push({ method: 'transition', args: [input, actor, preferred] })
      return { outcome: 'saved' }
    },
  }
  return { adapter, calls }
}

describe('tswTend config', () => {
  it('defaults to dryRun=true and falls back to workWaits.server', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tsw-tend-cfg-'))
    tempDirs.push(dir)
    writeFileSync(join(dir, 'config.json'), JSON.stringify({
      reconciliation: {
        workWaits: { server: 'nats://127.0.0.1:4222', routes: [{ mate: 'alpha', home: '/srv/alpha' }] },
        tswTend: {
          projectKeys: ['PROJ'],
          fields: { flagged: flaggedField },
          teammates: ['teammate-a'],
          neverQueue: ['PROJ-999'],
        },
      },
    }))
    const cfg = loadReconciliationConfig(dir)
    expect(cfg.tswTend).toMatchObject({
      enabled: true,
      dryRun: true,
      server: 'nats://127.0.0.1:4222',
      stream: 'TINSTAR_FACTS',
      durable: 'tsw-tend',
      debounceMs: 20_000,
      projectKeys: ['PROJ'],
      teammates: ['teammate-a'],
      neverQueue: ['PROJ-999'],
    })
  })

  it('warns and disables tswTend when neither tswTend.server nor workWaits.server is set', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tsw-tend-cfg-'))
    tempDirs.push(dir)
    writeFileSync(join(dir, 'config.json'), JSON.stringify({
      reconciliation: {
        tswTend: { projectKeys: ['PROJ'], dryRun: false },
      },
    }))
    const cfg = loadReconciliationConfig(dir)
    expect(cfg.tswTend).toBeUndefined()
    expect(cfg.warnings.some(w => w.includes('Invalid Jira tend settings'))).toBe(true)
  })
})

describe('TswTendDebouncer and project filtering', () => {
  it('coalesces multi-hop bursts per issue to pre-burst fromStatus and settled toStatus', async () => {
    vi.useFakeTimers()
    const settled: SettledStatusBurst[] = []
    const acked: string[] = []
    const debouncer = new TswTendDebouncer(20_000, async burst => {
      settled.push(burst)
    })

    const e1 = makeStatusEvent('101', 'PROJ-101', 'Backlog', 'To Do', 'evt-1')
    const e2 = makeStatusEvent('101', 'PROJ-101', 'To Do', 'Queued', 'evt-2')
    const e3 = makeStatusEvent('101', 'PROJ-101', 'Queued', 'In Progress', 'evt-3')
    const other = makeStatusEvent('202', 'PROJ-202', 'To Do', 'Queued', 'evt-other')

    debouncer.enqueue(e1, { ack: async () => { acked.push('evt-1') }, nak: () => {} })
    await vi.advanceTimersByTimeAsync(5_000)
    debouncer.enqueue(e2, { ack: async () => { acked.push('evt-2') }, nak: () => {} })
    await vi.advanceTimersByTimeAsync(5_000)
    debouncer.enqueue(other, { ack: async () => { acked.push('evt-other') }, nak: () => {} })
    await vi.advanceTimersByTimeAsync(5_000)
    debouncer.enqueue(e3, { ack: async () => { acked.push('evt-3') }, nak: () => {} })

    expect(settled).toHaveLength(0)
    expect(acked).toHaveLength(0)

    await vi.advanceTimersByTimeAsync(15_000)
    expect(settled).toHaveLength(1)
    expect(settled[0]!.issueId).toBe('202')

    await vi.advanceTimersByTimeAsync(5_000)
    expect(settled).toHaveLength(2)
    expect(settled[1]).toMatchObject({
      issueId: '101',
      issueKey: 'PROJ-101',
      fromStatus: 'Backlog',
      toStatus: 'In Progress',
      lastEventId: 'evt-3',
      eventCount: 3,
    })
    expect(acked).toEqual(['evt-other', 'evt-1', 'evt-2', 'evt-3'])
    await debouncer.close()
  })

  it('naks all events in a burst if evaluation fails', async () => {
    vi.useFakeTimers()
    const naks: string[] = []
    const debouncer = new TswTendDebouncer(1000, async () => {
      throw new Error('Jira unavailable')
    })
    debouncer.enqueue(makeStatusEvent('101', 'PROJ-101', 'To Do', 'Queued', 'evt-1'), {
      ack: async () => {},
      nak: () => { naks.push('evt-1') },
    })
    debouncer.enqueue(makeStatusEvent('101', 'PROJ-101', 'Queued', 'In Progress', 'evt-2'), {
      ack: async () => {},
      nak: () => { naks.push('evt-2') },
    })
    await vi.advanceTimersByTimeAsync(1000)
    expect(naks).toEqual(['evt-1', 'evt-2'])
    await debouncer.close()
  })

  it('ignores non-configured projects and non-status events', () => {
    const jira = { cloudId, projectId }
    expect(parseTicketStatusEvent({ schema: 'event-publisher.event.v1', event_type: 'ticket.comment.created' })).toBeNull()
    const foreignKey = makeStatusEvent('900', 'OTHER-900', 'Backlog', 'To Do', 'evt-foreign')
    expect(isInConfiguredProject(foreignKey, jira, [projectKey])).toBe(false)
    const foreignProject = makeStatusEvent('901', 'PROJ-901', 'Backlog', 'To Do', 'evt-fp', {
      source: { provider: 'jira', cloud_id: cloudId, site, project_id: '99999' },
    })
    expect(isInConfiguredProject(foreignProject, jira, [projectKey])).toBe(false)
    const valid = makeStatusEvent('101', 'PROJ-101', 'Backlog', 'To Do')
    expect(isInConfiguredProject(valid, jira, [projectKey])).toBe(true)
  })
})

describe('TswTendHandler mechanical rules, drops, and wakes', () => {
  it('Waiting For validation sets yellow Flag when Unblocks When is blank and clears when filled', async () => {
    const blankWait = makeIssue({
      status: 'Waiting For',
      flagged: false,
      externalBlocker: { type: 'Event', target: 'PROJ-10', unblocks_when: '' },
    })
    const filledFlagged = makeIssue({
      issueId: '102',
      key: 'PROJ-102',
      status: 'Waiting For',
      flagged: true,
      externalBlocker: { type: 'Event', target: 'PROJ-10', unblocks_when: 'Wait until PROJ-10 is Done.' },
    })
    const { adapter, calls } = makeAdapter(new Map([[blankWait.issueId, blankWait], [filledFlagged.issueId, filledFlagged]]))
    const wakes: TendWakeFact[] = []
    const handler = new TswTendHandler({
      jira: adapter,
      config: makeConfig(),
      publishWake: async wake => { wakes.push(wake) },
    })

    const res1 = await handler.evaluateAndHandle(makeBurst(blankWait, 'In Progress', 'Waiting For'))
    expect(res1.actions).toContainEqual(expect.objectContaining({ action: 'set_flag', key: 'PROJ-101', dryRun: false }))
    expect(calls[0]).toMatchObject({ method: 'setTendFlag', args: [blankWait.cardId, expect.any(String), true, flaggedField, 'Impediment', 'Tin Star Tend'] })
    expect(wakes).toHaveLength(0)

    const res2 = await handler.evaluateAndHandle(makeBurst(filledFlagged, 'In Progress', 'Waiting For'))
    expect(res2.actions).toContainEqual(expect.objectContaining({ action: 'clear_flag', key: 'PROJ-102', dryRun: false }))
    expect(calls[1]).toMatchObject({ method: 'setTendFlag', args: [filledFlagged.cardId, expect.any(String), false, flaggedField, 'Impediment', 'Tin Star Tend'] })
  })

  it('Waiting For validation logs intended write without mutating in dry-run mode', async () => {
    const blankWait = makeIssue({
      status: 'Waiting For',
      flagged: false,
      externalBlocker: { type: 'Event', target: 'PROJ-10', unblocks_when: '   ' },
    })
    const { adapter, calls } = makeAdapter(new Map([[blankWait.issueId, blankWait]]))
    const wakes: TendWakeFact[] = []
    const logs: string[] = []
    const handler = new TswTendHandler({
      jira: adapter,
      config: makeConfig({ dryRun: true }),
      publishWake: async wake => { wakes.push(wake) },
      log: msg => { logs.push(msg) },
    })
    const res = await handler.evaluateAndHandle(makeBurst(blankWait, 'In Progress', 'Waiting For'))
    expect(calls).toHaveLength(0)
    expect(wakes).toHaveLength(0)
    expect(res.actions).toContainEqual(expect.objectContaining({ action: 'set_flag', key: 'PROJ-101', dryRun: true }))
    expect(logs.some(line => line.includes('dry-run'))).toBe(true)
  })

  it('closes parent Epic with Close transition and summary comment only when all children are Done or Canceled', async () => {
    const childDone = makeIssue({
      issueId: '101',
      key: 'PROJ-101',
      status: 'Done',
      parent: { id: '50', key: 'PROJ-50', projectId, issueTypeId: '10101', issueTypeName: 'Epic', status: 'In Progress' },
    })
    const { adapter, calls } = makeAdapter(new Map([[childDone.issueId, childDone]]), {
      epicChildrenMap: new Map([
        ['PROJ-50', [
          { id: '101', key: 'PROJ-101', status: 'Done', issueTypeId: '10100' },
          { id: '102', key: 'PROJ-102', status: 'Canceled', issueTypeId: '10100' },
        ]],
      ]),
    })
    const handler = new TswTendHandler({
      jira: adapter,
      config: makeConfig(),
      publishWake: async () => {},
    })
    const res = await handler.evaluateAndHandle(makeBurst(childDone, 'In Progress', 'Done'))
    expect(res.actions).toContainEqual(expect.objectContaining({ action: 'close_epic', key: 'PROJ-50', dryRun: false }))
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({
      method: 'closeTendEpic',
      args: [
        `jira:example.atlassian.net:${projectId}:50`,
        expect.any(String),
        { name: 'Close', id: '99', to: 'Done' },
        expect.stringContaining('PROJ-101 (Done), PROJ-102 (Canceled)'),
        'Tin Star Tend',
      ],
    })

    // Skip when another child is still active
    const childNotFinished = makeIssue({
      issueId: '103',
      key: 'PROJ-103',
      status: 'Done',
      parent: { id: '51', key: 'PROJ-51', projectId, issueTypeId: '10101', issueTypeName: 'Epic', status: 'In Progress' },
    })
    const { adapter: adapter2, calls: calls2 } = makeAdapter(new Map([[childNotFinished.issueId, childNotFinished]]), {
      epicChildrenMap: new Map([
        ['PROJ-51', [
          { id: '103', key: 'PROJ-103', status: 'Done', issueTypeId: '10100' },
          { id: '104', key: 'PROJ-104', status: 'In Progress', issueTypeId: '10100' },
        ]],
      ]),
    })
    const handler2 = new TswTendHandler({ jira: adapter2, config: makeConfig(), publishWake: async () => {} })
    const res2 = await handler2.evaluateAndHandle(makeBurst(childNotFinished, 'In Progress', 'Done'))
    expect(calls2).toHaveLength(0)
    expect(res2.actions).toHaveLength(0)
  })

  it('resolves unambiguous satisfied dependents by key, PR URL, and native Blocks link, while guarding neverQueue', async () => {
    const triggerDone = makeIssue({
      issueId: '10',
      key: 'PROJ-10',
      status: 'Done',
      prUrls: ['https://github.com/org/repo/pull/77'],
    })
    const waitByTarget = makeIssue({
      issueId: '11',
      key: 'PROJ-11',
      status: 'Waiting For',
      flagged: true,
      externalBlocker: { type: 'Event', target: 'PROJ-10', unblocks_when: 'Unblocks when PROJ-10 is Done.' },
      externalPresent: true,
    })
    const waitByPr = makeIssue({
      issueId: '12',
      key: 'PROJ-12',
      status: 'Waiting For',
      externalBlocker: { type: 'Event', target: 'https://github.com/org/repo/pull/77', unblocks_when: 'After PR https://github.com/org/repo/pull/77 is merged.' },
      externalPresent: true,
    })
    const waitByLink = makeIssue({
      issueId: '13',
      key: 'PROJ-13',
      status: 'Waiting For',
      links: [{ id: '5001', type_id: blocksLinkTypeId, type: 'Blocks', label: 'is blocked by', direction: 'inward', target_key: 'PROJ-10', target_id: '10' }],
    })
    const neverQueueCard = makeIssue({
      issueId: '999',
      key: 'PROJ-999',
      status: 'Waiting For',
      externalBlocker: { type: 'Event', target: 'PROJ-10', unblocks_when: 'PROJ-10 Done' },
      externalPresent: true,
    })
    const ambiguousMulti = makeIssue({
      issueId: '14',
      key: 'PROJ-14',
      status: 'Waiting For',
      externalBlocker: { type: 'Event', target: 'PROJ-10', unblocks_when: 'Wait for PROJ-10 and PROJ-99.' },
      externalPresent: true,
    })

    const map = new Map([triggerDone, waitByTarget, waitByPr, waitByLink, neverQueueCard, ambiguousMulti].map(i => [i.issueId, i]))
    const { adapter, calls } = makeAdapter(map)
    const wakes: TendWakeFact[] = []
    const handler = new TswTendHandler({
      jira: adapter,
      config: makeConfig(),
      publishWake: async wake => { wakes.push(wake) },
    })

    const res = await handler.evaluateAndHandle(makeBurst(triggerDone, 'Verify in Prod', 'Done'))
    expect(res.actions).toContainEqual(expect.objectContaining({ action: 'resolve_wait', key: 'PROJ-11', dryRun: false }))
    expect(res.actions).toContainEqual(expect.objectContaining({ action: 'resolve_wait', key: 'PROJ-12', dryRun: false }))
    expect(res.actions).toContainEqual(expect.objectContaining({ action: 'resolve_wait', key: 'PROJ-13', dryRun: false }))
    expect(res.actions).toContainEqual(expect.objectContaining({ action: 'skip_never_queue', key: 'PROJ-999' }))
    // Never queued PROJ-999 and never called Accept Final
    expect(calls.some(c => JSON.stringify(c.args).includes('PROJ-999') || JSON.stringify(c.args).includes(':999'))).toBe(false)
    expect(calls.some(c => JSON.stringify(c.args).includes('Accept Final'))).toBe(false)
    // Cleared external blocker/flag before Resolve Wait on PROJ-11 and PROJ-12
    expect(calls.filter(c => c.method === 'clearWaitAndFlagForTend')).toHaveLength(2)
    expect(calls.filter(c => c.method === 'transition')).toHaveLength(3)
    // Woke PM Bot only for ambiguous PROJ-14
    expect(wakes).toHaveLength(1)
    expect(wakes[0]!.change.after).toMatchObject({
      key: 'PROJ-14',
      related_key: 'PROJ-10',
      reason: 'ambiguous_dependent',
    })
  })

  it('classifies Ready for Review satisfied waits vs Done-only waits accurately', () => {
    const triggerReview = makeIssue({ issueId: '10', key: 'PROJ-10', status: 'Ready for Review' })
    const wantsReview = makeIssue({
      issueId: '11',
      key: 'PROJ-11',
      status: 'Waiting For',
      externalBlocker: { type: 'Event', target: 'PROJ-10', unblocks_when: 'Unblocks when PROJ-10 reaches Ready for Review.' },
    })
    const wantsDone = makeIssue({
      issueId: '12',
      key: 'PROJ-12',
      status: 'Waiting For',
      externalBlocker: { type: 'Event', target: 'PROJ-10', unblocks_when: 'Wait until PROJ-10 is Done.' },
    })
    expect(classifyDependentMatch(wantsReview, triggerReview, 'Ready for Review', cloudId, site, blocksLinkTypeId).kind).toBe('satisfied')
    expect(classifyDependentMatch(wantsDone, triggerReview, 'Ready for Review', cloudId, site, blocksLinkTypeId).kind).toBe('unsatisfied')
  })

  it('silently drops routine In Progress (live worker), worker-opened Decision, and deferred To Do transitions', async () => {
    const inProgressLive = makeIssue({
      issueId: '201',
      key: 'PROJ-201',
      status: 'In Progress',
      owner: 'team-alpha',
      firstMateTasks: { value: 'alpha/task-1', workerLinks: { status: 'valid', tasks: [{ fm_home: 'alpha', task_id: 'task-1', first_observed_spawn_gen: 's1.0.1' }] } },
    })
    const workerDecision = makeIssue({
      issueId: '202',
      key: 'PROJ-202',
      status: 'Decision',
      owner: 'team-alpha',
      decisionSummary: { open: ['D1'], answered: [], error: null },
      lastTouchedBy: 'Firstmate',
    })
    const deferredTodo = makeIssue({
      issueId: '203',
      key: 'PROJ-203',
      status: 'To Do',
      labels: ['deferred'],
    })
    const map = new Map([inProgressLive, workerDecision, deferredTodo].map(i => [i.issueId, i]))
    const { adapter } = makeAdapter(map)
    const wakes: TendWakeFact[] = []
    const handler = new TswTendHandler({
      jira: adapter,
      config: makeConfig(),
      hasLiveWorker: async () => false,
      publishWake: async wake => { wakes.push(wake) },
    })

    const r1 = await handler.evaluateAndHandle(makeBurst(inProgressLive, 'Queued', 'In Progress'))
    const r2 = await handler.evaluateAndHandle(makeBurst(workerDecision, 'In Progress', 'Decision'))
    const r3 = await handler.evaluateAndHandle(makeBurst(deferredTodo, 'Backlog', 'To Do'))
    expect(r1.dropped).toBe('in_progress_live_worker')
    expect(r2.dropped).toBe('worker_opened_decision')
    expect(r3.dropped).toBe('deferred_todo')
    expect(wakes).toHaveLength(0)
  })

  it('wakes PM Bot with enriched payload for Ready for Review (no reviewer or owner reviewer) and teammate Queued/Waiting For', async () => {
    const reviewNoAssignee = makeIssue({
      issueId: '301',
      key: 'PROJ-301',
      status: 'Ready for Review',
      owner: 'team-alpha',
      assignee: null,
      parent: { id: '50', key: 'PROJ-50', projectId, issueTypeId: '10101', issueTypeName: 'Epic', status: 'In Progress' },
    })
    const reviewOwnerReviewer = makeIssue({
      issueId: '302',
      key: 'PROJ-302',
      status: 'Ready for Review',
      owner: 'team-alpha',
      assignee: 'Owner Name',
    })
    const reviewPeerReviewer = makeIssue({
      issueId: '303',
      key: 'PROJ-303',
      status: 'Ready for Review',
      owner: 'team-alpha',
      assignee: 'Peer Reviewer',
    })
    const teammateWait = makeIssue({
      issueId: '304',
      key: 'PROJ-304',
      status: 'Waiting For',
      owner: 'team-alpha',
      externalBlocker: { type: 'Actor', target: 'Teammate A', unblocks_when: 'Waiting for Teammate A to verify.' },
      externalPresent: true,
    })
    const teammateQueued = makeIssue({
      issueId: '305',
      key: 'PROJ-305',
      status: 'Queued',
      owner: 'Teammate-B',
    })

    const map = new Map([reviewNoAssignee, reviewOwnerReviewer, reviewPeerReviewer, teammateWait, teammateQueued].map(i => [i.issueId, i]))
    const { adapter } = makeAdapter(map)
    const wakes: TendWakeFact[] = []
    const handler = new TswTendHandler({
      jira: adapter,
      config: makeConfig(),
      publishWake: async wake => { wakes.push(wake) },
    })

    await handler.evaluateAndHandle(makeBurst(reviewNoAssignee, 'In Progress', 'Ready for Review', 'e-301'))
    await handler.evaluateAndHandle(makeBurst(reviewOwnerReviewer, 'In Progress', 'Ready for Review', 'e-302'))
    const peerRes = await handler.evaluateAndHandle(makeBurst(reviewPeerReviewer, 'In Progress', 'Ready for Review', 'e-303'))
    await handler.evaluateAndHandle(makeBurst(teammateWait, 'In Progress', 'Waiting For', 'e-304'))
    await handler.evaluateAndHandle(makeBurst(teammateQueued, 'To Do', 'Queued', 'e-305'))

    expect(peerRes.dropped).toBe('review_assigned')
    expect(wakes).toHaveLength(4)
    expect(wakes[0]).toMatchObject({
      schema: 'event-publisher.event.v1',
      kind: 'fact',
      event_type: tendWakeEventType,
      topic: tendWakeTopic(`jira:ticket:${cloudId}:301`),
      change: {
        field: 'tend',
        after: {
          key: 'PROJ-301',
          from_status: 'In Progress',
          to_status: 'Ready for Review',
          owner: 'team-alpha',
          assignee: null,
          parent_epic: { key: 'PROJ-50', status: 'In Progress' },
          reason: 'review_needed',
        },
      },
    })
    expect(wakes[1]!.change.after.reason).toBe('review_needed')
    expect(wakes[2]!.change.after).toMatchObject({
      key: 'PROJ-304',
      reason: 'teammate_wait',
      waiting_for_type: 'Actor',
      waiting_for_target_id: 'Teammate A',
      unblocks_when: 'Waiting for Teammate A to verify.',
    })
    expect(wakes[3]!.change.after).toMatchObject({
      key: 'PROJ-305',
      from_status: 'To Do',
      to_status: 'Queued',
      owner: 'Teammate-B',
      reason: 'teammate_queued',
    })
  })
})

describe('JiraWork tend integration', () => {
  it('executes setTendFlag, closeTendEpic, and Resolve Wait through JiraWork provenance and receipts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tsw-tend-jw-'))
    tempDirs.push(dir)
    mkdirSync(dir, { recursive: true })

    const jiraConfig: JiraWorkConfig = {
      mode: 'work',
      url: site,
      cloudId,
      projectId,
      issueTypes: { Task: '10100', Epic: '10101' },
      fields: {
        owner: 'customfield_11001',
        decisions: 'customfield_11002',
        blockerType: 'customfield_11003',
        blockerTarget: 'customfield_11004',
        blockerCondition: 'customfield_11005',
      },
      blocksLinkTypeId,
      token: 'test-jira-token',
    }

    const db: Record<string, any> = {
      '50': {
        id: '50',
        key: 'PROJ-50',
        fields: {
          project: { id: projectId, key: projectKey },
          issuetype: { id: '10101', name: 'Epic' },
          status: { name: 'In Progress' },
          summary: 'Parent Epic',
          updated: '2026-12-19T12:00:00.000Z',
        },
        comments: [],
      },
      '101': {
        id: '101',
        key: 'PROJ-101',
        fields: {
          project: { id: projectId, key: projectKey },
          issuetype: { id: '10100', name: 'Task' },
          status: { name: 'Done' },
          summary: 'Finished child',
          updated: '2026-12-19T12:00:00.000Z',
          duedate: null,
          assignee: null,
          labels: [],
          description: jiraText('Done work'),
          issuelinks: [],
          parent: { id: '50', key: 'PROJ-50', fields: { project: { id: projectId }, issuetype: { id: '10101', name: 'Epic' }, status: { name: 'In Progress' } } },
          customfield_11001: { value: 'team-alpha' },
          customfield_11002: jiraText(''),
          customfield_11003: null,
          customfield_11004: null,
          customfield_11005: null,
          [flaggedField]: null,
        },
        properties: {},
      },
      '102': {
        id: '102',
        key: 'PROJ-102',
        fields: {
          project: { id: projectId, key: projectKey },
          issuetype: { id: '10100', name: 'Task' },
          status: { name: 'Waiting For' },
          summary: 'Dependent wait',
          updated: '2026-12-19T12:00:00.000Z',
          duedate: '2026-12-25',
          assignee: null,
          labels: [],
          description: jiraText('Resume after PROJ-101'),
          issuelinks: [],
          parent: null,
          customfield_11001: { value: 'team-alpha' },
          customfield_11002: jiraText(''),
          customfield_11003: { value: 'Event' },
          customfield_11004: 'PROJ-101',
          customfield_11005: jiraText('Wait until PROJ-101 is Done'),
          [flaggedField]: [{ value: 'Impediment' }],
        },
        properties: {},
      },
    }

    const fetcher = async (input: string, init?: RequestInit): Promise<Response> => {
      const url = new URL(input)
      const path = url.pathname.replace(`/ex/jira/${cloudId}/rest/api/3/`, '')
      const method = init?.method ?? 'GET'
      const body = init?.body ? JSON.parse(String(init.body)) : undefined
      const jsonRes = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } })

      if (path === 'search/jql' && method === 'POST') {
        if (String(body.jql).includes('parent = "PROJ-50"')) {
          return jsonRes({ issues: [db['101']], isLast: true })
        }
        if (String(body.jql).includes('status = "Waiting For"')) {
          return jsonRes({ issues: db['102'].fields.status.name === 'Waiting For' ? [db['102']] : [], isLast: true })
        }
        return jsonRes({ issues: [], isLast: true })
      }
      const issueMatch = /^issue\/([^/]+)$/.exec(path)
      if (issueMatch) {
        const record = db[issueMatch[1]!]
        if (!record) return jsonRes({}, 404)
        if (method === 'GET') return jsonRes(record)
        if (method === 'PUT') {
          Object.assign(record.fields, body.fields ?? {})
          return new Response(null, { status: 204 })
        }
      }
      const transMatch = /^issue\/([^/]+)\/transitions$/.exec(path)
      if (transMatch) {
        const record = db[transMatch[1]!]
        if (method === 'GET') {
          if (transMatch[1] === '50') return jsonRes({ transitions: [{ id: '99', name: 'Close', to: { name: 'Done' }, isAvailable: true }] })
          if (transMatch[1] === '102') return jsonRes({ transitions: [{ id: '22', name: 'Resolve Wait', to: { name: 'Queued' }, isAvailable: true }] })
        }
        if (method === 'POST') {
          if (transMatch[1] === '50' && body.transition?.id === '99') record.fields.status = { name: 'Done' }
          if (transMatch[1] === '102' && body.transition?.id === '22') record.fields.status = { name: 'Queued' }
          return new Response(null, { status: 204 })
        }
      }
      const commentMatch = /^issue\/([^/]+)\/comment$/.exec(path)
      if (commentMatch) {
        const record = db[commentMatch[1]!]
        if (method === 'GET') return jsonRes({ startAt: 0, total: (record.comments ?? []).length, comments: record.comments ?? [] })
        if (method === 'POST') {
          const comment = { id: String(1000 + (record.comments?.length ?? 0)), body: body.body, created: '2026-12-19T12:00:05.000Z', author: { accountId: 'svc-1' } }
          record.comments = [comment, ...(record.comments ?? [])]
          return jsonRes(comment, 201)
        }
      }
      const oneComment = /^issue\/([^/]+)\/comment\/([^/]+)$/.exec(path)
      if (oneComment) {
        const record = db[oneComment[1]!]
        const found = (record.comments ?? []).find((c: any) => c.id === oneComment[2])
        return found ? jsonRes(found) : jsonRes({}, 404)
      }
      if (path === 'myself') return jsonRes({ accountId: 'svc-1' })
      return jsonRes({}, 404)
    }

    const jiraWork = new JiraWork(jiraConfig, dir, fetcher)
    const wakes: TendWakeFact[] = []
    const handler = new TswTendHandler({
      jira: jiraWork,
      config: makeConfig({ dryRun: false }),
      publishWake: async wake => { wakes.push(wake) },
    })

    const res = await handler.evaluateAndHandle(makeBurst(makeIssue({ issueId: '101', key: 'PROJ-101', status: 'Done' }), 'In Progress', 'Done', 'evt-done-101'))
    expect(db['50'].fields.status.name).toBe('Done')
    expect(db['50'].comments[0].body.content[0].content[0].text).toContain('PROJ-101 (Done)')
    expect(db['102'].fields.status.name).toBe('Queued')
    expect(db['102'].fields.customfield_11003).toBeNull()
    expect(db['102'].fields[flaggedField]).toBeNull()
    expect(res.actions.map(a => `${a.action}:${a.key}`)).toEqual(['close_epic:PROJ-50', 'resolve_wait:PROJ-102'])
    expect(wakes).toHaveLength(0)

    // Test setTendFlag directly on a Waiting For card with blank Unblocks When
    db['103'] = {
      ...db['102'],
      id: '103',
      key: 'PROJ-103',
      fields: {
        ...db['102'].fields,
        status: { name: 'Waiting For' },
        customfield_11003: { value: 'Event' },
        customfield_11004: 'external-wait',
        customfield_11005: null,
        [flaggedField]: null,
      },
    }
    const flagRes = await handler.evaluateAndHandle(makeBurst(makeIssue({ issueId: '103', key: 'PROJ-103', status: 'Waiting For' }), 'In Progress', 'Waiting For', 'evt-wait-103'))
    expect(db['103'].fields[flaggedField]).toEqual([{ value: 'Impediment' }])
    expect(flagRes.actions).toContainEqual(expect.objectContaining({ action: 'set_flag', key: 'PROJ-103' }))
  })
})
