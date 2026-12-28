import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readRelayConfig } from '../../../../event-publisher/jetstream.js'
import { extractTendWakeWebhookFields, tendWakeEventType, tendWakeTopic } from '../../../../event-publisher/tendWake.js'
import { loadReconciliationConfig, type JiraWorkConfig, type TswTendConfig } from '../config'
import { ReconciliationSources } from '../index'
import { JiraWork, type TendIssue } from '../jiraWork'
import { jiraText } from '../jira'
import { TendReviewList, type TendReviewListFact } from '../tendReviewList'
import {
  classifyDependentMatch,
  isInConfiguredProject,
  parseTendEvent,
  TswTendDebouncer,
  TswTendHandler,
  type SettledStatusBurst,
  type TendJiraAdapter,
  type TendWakeFact,
  type TendEvent,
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
    missingUnblockLabel: 'missing-unblock-condition',
    fields: {
      flagged: flaggedField,
    },
    transitions: {
      epicClose: { name: 'Close', id: '99', to: 'Done' },
      resolveWait: { name: 'Resolve Wait', id: '22' },
    },
    teammates: ['teammate-a', 'teammate-b'],
    ownerReviewers: ['Owner Name'],
    reviewListHourUtc: 13,
    neverQueue: ['PROJ-999'],
    holdOwners: [],
    holdPhrases: [],
    ...overrides,
  }
}

function makeIssue(overrides: Partial<TendIssue> = {}): TendIssue {
  const issueId = overrides.issueId ?? '101'
  const key = overrides.key ?? 'PROJ-101'
  return {
    unsupportedReason: null,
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
    description: 'Run the import. Verify all ten rows appear.',
    instructionText: 'Run the import. Verify all ten rows appear.',
    externalBlocker: { type: null, target: '', unblocks_when: '' },
    externalPresent: false,
    dueDate: '2026-12-25',
    nextCheckInAt: null,
    labels: [],
    flagged: false,
    parent: null,
    links: [],
    decisionSummary: { open: [], answered: [], error: null },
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
  overrides: Pick<TendEvent, 'source'> = {},
): TendEvent {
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
  {
    epicChildrenMap = new Map<string, Array<{ id: string; key: string; status: string; issueTypeId: string | null }>>(),
    commentsMap = new Map<string, string[]>(),
  } = {},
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
    async readTendComments(issueId) {
      return commentsMap.get(issueId) ?? []
    },
    async writeDispatched() { return false },
    async setTendLabel(cardId, operationId, label, present, actor) {
      const issue = [...issues.values()].find(item => item.cardId === cardId)
      if (issue?.labels.includes(label) === present) return { outcome: 'saved', code: 'already-saved' }
      calls.push({ method: 'setTendLabel', args: [cardId, operationId, label, present, actor] })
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
    async offersResolveWait() { return true },
    async clearWaitForTend(cardId, operationId, options, actor) {
      calls.push({ method: 'clearWaitForTend', args: [cardId, operationId, options, actor] })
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
      reviewListHourUtc: 13,
      server: 'nats://127.0.0.1:4222',
      stream: 'TINSTAR_FACTS',
      durable: 'tsw-tend',
      debounceMs: 20_000,
      missingUnblockLabel: 'missing-unblock-condition',
      projectKeys: ['PROJ'],
      teammates: ['teammate-a'],
      neverQueue: ['PROJ-999'],
      holdOwners: [],
      holdPhrases: [],
    })
  })

  it('loads custom missingUnblockLabel and rejects whitespace in label names', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tsw-tend-cfg-label-'))
    tempDirs.push(dir)
    writeFileSync(join(dir, 'config.json'), JSON.stringify({
      reconciliation: {
        workWaits: { server: 'nats://127.0.0.1:4222', routes: [{ mate: 'alpha', home: '/srv/alpha' }] },
        tswTend: {
          projectKeys: ['PROJ'],
          missingUnblockLabel: 'needs-unblock-text',
        },
      },
    }))
    expect(loadReconciliationConfig(dir).tswTend?.missingUnblockLabel).toBe('needs-unblock-text')

    writeFileSync(join(dir, 'config.json'), JSON.stringify({
      reconciliation: {
        workWaits: { server: 'nats://127.0.0.1:4222', routes: [{ mate: 'alpha', home: '/srv/alpha' }] },
        tswTend: {
          projectKeys: ['PROJ'],
          missingUnblockLabel: 'invalid label',
        },
      },
    }))
    const bad = loadReconciliationConfig(dir)
    expect(bad.tswTend).toBeUndefined()
    expect(bad.warnings.some(w => w.includes('Invalid Jira tend settings'))).toBe(true)
  })

  it('loads holdOwners and holdPhrases when configured', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tsw-tend-cfg-holds-'))
    tempDirs.push(dir)
    writeFileSync(join(dir, 'config.json'), JSON.stringify({
      reconciliation: {
        workWaits: { server: 'nats://127.0.0.1:4222', routes: [{ mate: 'alpha', home: '/srv/alpha' }] },
        tswTend: {
          projectKeys: ['PROJ'],
          holdOwners: ['Hold Owner'],
          holdPhrases: ['park', 'not today'],
        },
      },
    }))
    const cfg = loadReconciliationConfig(dir)
    expect(cfg.tswTend).toMatchObject({
      holdOwners: ['Hold Owner'],
      holdPhrases: ['park', 'not today'],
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

  it('relays blocker edits and validates the live label without disturbing the status timer', async () => {
    const config = await readRelayConfig('event-publisher/deploy/hulk-jira-relay.json')
    expect(config.eventTypes).toEqual(new Set(['ticket.status.changed', 'ticket.blockerCondition.changed']))
    vi.useFakeTimers()
    const issue = makeIssue({ status: 'Waiting For', externalBlocker: { type: 'Actor', target: 'teammate-a', unblocks_when: '' } })
    const { adapter, calls } = makeAdapter(new Map([[issue.issueId, issue]]))
    const publishWake = vi.fn()
    const handler = new TswTendHandler({ recordReviewArrival: () => {}, jira: adapter, config: makeConfig(), publishWake })
    const settled: SettledStatusBurst[] = []
    const debouncer = new TswTendDebouncer(2000, async burst => {
      settled.push(burst)
      await handler.evaluateAndHandle(burst)
    })
    const status = makeStatusEvent(issue.issueId, issue.key, 'Queued', issue.status)
    debouncer.enqueue(status)
    await vi.advanceTimersByTimeAsync(1000)
    const edit = (after: string | null) => parseTendEvent({
      ...status, event_id: `edit-${after}`, event_type: 'ticket.blockerCondition.changed', change: { field: 'blockerCondition', after },
    })!
    debouncer.enqueue(edit(null))
    await vi.advanceTimersByTimeAsync(100)
    expect(publishWake).toHaveBeenCalledTimes(1)
    expect(publishWake.mock.calls[0]![0].change.after.reason).toBe('missing_unblock_condition')
    issue.labels = ['missing-unblock-condition']
    issue.externalBlocker.unblocks_when = 'Ready'
    debouncer.enqueue(edit('Ready'))
    await vi.advanceTimersByTimeAsync(100)
    expect(calls.map(call => [call.method, call.args[2], call.args[3]])).toEqual([
      ['setTendLabel', 'missing-unblock-condition', true],
      ['setTendLabel', 'missing-unblock-condition', false],
    ])
    expect(publishWake).toHaveBeenCalledTimes(1)
    issue.labels = []
    await vi.advanceTimersByTimeAsync(800)
    expect(settled.filter(item => item.toStatus !== null)).toMatchObject([{ eventCount: 1, lastEventId: status.event_id }])
    expect(publishWake).toHaveBeenCalledTimes(2)
    expect(publishWake.mock.calls[1]![0].change.after.reason).toBe('teammate_wait')
    const scan = vi.spyOn(adapter, 'waitingForTendCards')
    issue.status = 'Ready for Review'
    issue.labels = ['missing-unblock-condition']
    debouncer.enqueue(edit('Later'))
    await debouncer.flushAll()
    expect(scan).not.toHaveBeenCalled()
    expect(calls.at(-1)).toMatchObject({ method: 'setTendLabel', args: [issue.cardId, expect.any(String), 'missing-unblock-condition', false, 'Tin Star Tend'] })
    expect(publishWake).toHaveBeenCalledTimes(2)
    await debouncer.close()
  })

  it('heartbeats through slow processing, serializes a ticket and tolerates lost broker connections', async () => {
    vi.useFakeTimers()
    let finish!: () => void
    const slow = new Promise<void>(resolve => { finish = resolve })
    const run = vi.fn(async () => slow)
    const debouncer = new TswTendDebouncer(100, run)
    const working = vi.fn(() => { throw new Error('disconnected') })
    const handle = { working, nak: working, ack: async () => {} }
    const event = makeStatusEvent('101', 'PROJ-101', 'To Do', 'Queued')
    debouncer.enqueue(event, handle)
    await vi.advanceTimersByTimeAsync(1100)
    expect(working).toHaveBeenCalled()
    debouncer.enqueue(event)
    await vi.advanceTimersByTimeAsync(200)
    expect(run).toHaveBeenCalledTimes(1)
    finish()
    await debouncer.flushAll()
    expect(run).toHaveBeenCalledTimes(2)
    debouncer.enqueue(event, handle)
    await debouncer.close()
    expect(working).toHaveBeenCalledWith(1000)
  })

  it('ignores non-configured projects and unrelated events', () => {
    const jira = { cloudId, projectId }
    expect(parseTendEvent({ schema: 'event-publisher.event.v1', event_type: 'ticket.comment.created' })).toBeNull()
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
  it('Waiting For validation adds label and wakes when Unblocks When is blank, removes label without waking when filled, and removes label on leaving Waiting For', async () => {
    const blankWait = makeIssue({
      status: 'Waiting For',
      flagged: false,
      labels: ['keep-existing'],
      externalBlocker: { type: 'Event', target: 'PROJ-10', unblocks_when: '' },
    })
    const filledLabelled = makeIssue({
      issueId: '102',
      key: 'PROJ-102',
      status: 'Waiting For',
      flagged: true,
      labels: ['keep-existing', 'missing-unblock-condition'],
      externalBlocker: { type: 'Event', target: 'PROJ-10', unblocks_when: 'Wait until PROJ-10 is Done.' },
    })
    const leftWaiting = makeIssue({
      issueId: '103',
      key: 'PROJ-103',
      status: 'In Progress',
      flagged: true,
      labels: ['keep-existing', 'missing-unblock-condition'],
      externalBlocker: { type: 'Event', target: 'PROJ-10', unblocks_when: '' },
    })
    const { adapter, calls } = makeAdapter(new Map([
      [blankWait.issueId, blankWait],
      [filledLabelled.issueId, filledLabelled],
      [leftWaiting.issueId, leftWaiting],
    ]))
    const wakes: TendWakeFact[] = []
    const handler = new TswTendHandler({
      recordReviewArrival: () => {},
      jira: adapter,
      config: makeConfig(),
      publishWake: async wake => { wakes.push(wake) },
    })

    const res1 = await handler.evaluateAndHandle(makeBurst(blankWait, 'In Progress', 'Waiting For'))
    expect(res1.dropped).toBeNull()
    expect(res1.actions).toEqual([
      expect.objectContaining({ action: 'add_label', key: 'PROJ-101', dryRun: false }),
      expect.objectContaining({ action: 'emit_wake', key: 'PROJ-101', dryRun: false, detail: expect.stringContaining('missing_unblock_condition') }),
    ])
    expect(calls[0]).toMatchObject({ method: 'setTendLabel', args: [blankWait.cardId, expect.any(String), 'missing-unblock-condition', true, 'Tin Star Tend'] })
    expect(wakes).toHaveLength(1)
    expect(wakes[0]!.change.after).toMatchObject({
      key: 'PROJ-101',
      from_status: 'In Progress',
      to_status: 'Waiting For',
      reason: 'missing_unblock_condition',
      detail: expect.stringContaining('missing-unblock-condition'),
    })

    // Already-labelled card does not re-write or re-wake
    blankWait.labels.push('missing-unblock-condition')
    const freshHandler = new TswTendHandler({
      recordReviewArrival: () => {},
      jira: adapter,
      config: makeConfig(),
      publishWake: async wake => { wakes.push(wake) },
    })
    const res1b = await freshHandler.evaluateAndHandle(makeBurst(blankWait, 'In Progress', 'Waiting For', 'evt-repeat'))
    expect(res1b.actions).toEqual([])
    expect(wakes).toHaveLength(1)

    const res2 = await handler.evaluateAndHandle(makeBurst(filledLabelled, 'In Progress', 'Waiting For'))
    expect(res2.actions).toEqual([expect.objectContaining({ action: 'remove_label', key: 'PROJ-102', dryRun: false })])
    expect(calls[1]).toMatchObject({ method: 'setTendLabel', args: [filledLabelled.cardId, expect.any(String), 'missing-unblock-condition', false, 'Tin Star Tend'] })
    expect(wakes).toHaveLength(1)

    const res3 = await handler.evaluateAndHandle(makeBurst(leftWaiting, 'Waiting For', 'In Progress'))
    expect(res3.dropped).toBe('routine_in_progress')
    expect(res3.actions).toEqual([expect.objectContaining({ action: 'remove_label', key: 'PROJ-103', dryRun: false })])
    expect(calls[2]).toMatchObject({ method: 'setTendLabel', args: [leftWaiting.cardId, expect.any(String), 'missing-unblock-condition', false, 'Tin Star Tend'] })
    expect(wakes).toHaveLength(1)
    expect(calls.every(c => c.method === 'setTendLabel')).toBe(true)
  })

  it.each([false, true])('rejects unconfirmed label changes from labelled=%s', async labelled => {
    const issue = makeIssue({ status: 'Waiting For', labels: labelled ? ['missing-unblock-condition'] : [],
      externalBlocker: { type: 'Event', target: 'PROJ-10', unblocks_when: labelled ? 'Ready' : '' } })
    const { adapter } = makeAdapter(new Map([[issue.issueId, issue]]))
    adapter.setTendLabel = async () => ({ outcome: 'partially-saved', code: 'unconfirmed' })
    const handler = new TswTendHandler({ recordReviewArrival: () => {}, jira: adapter, config: makeConfig(), publishWake: vi.fn() })
    await expect(handler.evaluateAndHandle(makeBurst(issue, 'Queued', issue.status))).rejects.toThrow('unconfirmed')
  })

  it.each([true, false])('continues to teammate wakes after a permanent label rejection (labelled=%s)', async labelled => {
    const issue = makeIssue({ status: 'Waiting For', labels: labelled ? ['missing-unblock-condition'] : [],
      externalBlocker: { type: 'Actor', target: 'teammate-a', unblocks_when: labelled ? 'Ready' : '' } })
    const { adapter } = makeAdapter(new Map([[issue.issueId, issue]]))
    adapter.setTendLabel = async () => ({ outcome: 'not-saved', code: 'invalid-work', message: 'Rejected' })
    const log = vi.fn()
    const handler = new TswTendHandler({ recordReviewArrival: () => {}, jira: adapter, config: makeConfig(), publishWake: vi.fn(), log })
    const result = await handler.evaluateAndHandle(makeBurst(issue, 'Queued', issue.status))
    expect(result.actions.map(action => action.action)).toEqual(['emit_wake'])
    expect(result.wakes.map(w => w.change.after.reason)).toEqual(['teammate_wait'])
    expect(log).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ key: issue.key, detail: 'Rejected' }))
  })

  it('Waiting For validation logs both add and remove in dry-run mode without writing Jira or publishing wakes', async () => {
    const blankWait = makeIssue({
      status: 'Waiting For',
      labels: [],
      externalBlocker: { type: 'Event', target: 'PROJ-10', unblocks_when: '   ' },
    })
    const filledLabelled = makeIssue({
      issueId: '102',
      key: 'PROJ-102',
      status: 'Waiting For',
      labels: ['missing-unblock-condition'],
      externalBlocker: { type: 'Event', target: 'PROJ-10', unblocks_when: 'PROJ-10 Done' },
    })
    const { adapter, calls } = makeAdapter(new Map([[blankWait.issueId, blankWait], [filledLabelled.issueId, filledLabelled]]))
    const wakes: TendWakeFact[] = []
    const logs: string[] = []
    const handler = new TswTendHandler({
      recordReviewArrival: () => {},
      jira: adapter,
      config: makeConfig({ dryRun: true }),
      publishWake: async wake => { wakes.push(wake) },
      log: msg => { logs.push(msg) },
    })
    const resAdd = await handler.evaluateAndHandle(makeBurst(blankWait, 'In Progress', 'Waiting For'))
    expect(calls).toHaveLength(0)
    expect(wakes).toHaveLength(0)
    expect(resAdd.actions).toEqual([
      expect.objectContaining({ action: 'add_label', key: 'PROJ-101', dryRun: true }),
      expect.objectContaining({ action: 'emit_wake', key: 'PROJ-101', dryRun: true, detail: expect.stringContaining('missing_unblock_condition') }),
    ])
    expect(logs.some(line => line.includes('dry-run: would add validation label'))).toBe(true)

    const resRemove = await handler.evaluateAndHandle(makeBurst(filledLabelled, 'In Progress', 'Waiting For'))
    expect(calls).toHaveLength(0)
    expect(wakes).toHaveLength(0)
    expect(resRemove.actions).toEqual([expect.objectContaining({ action: 'remove_label', key: 'PROJ-102', dryRun: true })])
    expect(logs.some(line => line.includes('dry-run: would remove validation label'))).toBe(true)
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
      recordReviewArrival: () => {},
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

    adapter.closeTendEpic = async () => ({ outcome: 'not-saved', message: 'Unavailable' })
    const retryHandler = new TswTendHandler({
      recordReviewArrival: () => {},
      jira: adapter,
      config: makeConfig(),
      publishWake: async () => {},
    })
    await expect(retryHandler.evaluateAndHandle(makeBurst(childDone, 'In Progress', 'Done'))).rejects.toThrow('Unavailable')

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
    const handler2 = new TswTendHandler({ recordReviewArrival: () => {}, jira: adapter2, config: makeConfig(), publishWake: async () => {} })
    const res2 = await handler2.evaluateAndHandle(makeBurst(childNotFinished, 'In Progress', 'Done'))
    expect(calls2).toHaveLength(0)
    expect(res2.actions).toHaveLength(0)
  })

  it('skips foreign epic keys and continues to dependents after a rejected close', async () => {
    const parent = { id: '50', key: 'OTHER-50', projectId: null, issueTypeId: '10101', issueTypeName: 'Epic', status: 'In Progress' }
    const trigger = makeIssue({ status: 'Done', parent })
    const { adapter } = makeAdapter(new Map([[trigger.issueId, trigger]]))
    const children = vi.spyOn(adapter, 'epicChildren').mockResolvedValue([{ id: trigger.issueId, key: trigger.key, status: 'Done', issueTypeId: null }])
    const close = vi.spyOn(adapter, 'closeTendEpic').mockResolvedValue({ outcome: 'not-saved', code: 'invalid-work' })
    const scan = vi.spyOn(adapter, 'waitingForTendCards')
    const handler = new TswTendHandler({ recordReviewArrival: () => {}, jira: adapter, config: makeConfig(), publishWake: vi.fn() })
    const burst = makeBurst(trigger, 'In Progress', 'Done')
    await handler.evaluateAndHandle(burst)
    expect(children).not.toHaveBeenCalled()
    parent.key = 'PROJ-50'
    const handlerAfterKeyFix = new TswTendHandler({ recordReviewArrival: () => {}, jira: adapter, config: makeConfig(), publishWake: vi.fn() })
    expect((await handlerAfterKeyFix.evaluateAndHandle(burst)).actions).toEqual([])
    expect(close).toHaveBeenCalledTimes(1)
    expect(scan).toHaveBeenCalledTimes(2)
  })

  it('preserves an independent external wait when a native prerequisite finishes', async () => {
    const trigger = makeIssue({ status: 'Done' })
    const wait = makeIssue({
      issueId: '102', key: 'PROJ-102', status: 'Waiting For', externalPresent: true, flagged: true,
      externalBlocker: { type: 'Event', target: 'release-window', unblocks_when: 'Wait for vendor signoff' },
      links: [{ id: '1', type_id: blocksLinkTypeId, type: 'Blocks', label: 'is blocked by', direction: 'inward',
        target_key: trigger.key, target_id: trigger.issueId }],
    })
    const { adapter, calls } = makeAdapter(new Map([trigger, wait].map(item => [item.issueId, item])))
    const handler = new TswTendHandler({ recordReviewArrival: () => {}, jira: adapter, config: makeConfig(), publishWake: vi.fn() })
    const result = await handler.evaluateAndHandle(makeBurst(trigger, 'In Progress', 'Done'))
    expect(result.wakes.map(wake => wake.change.after)).toMatchObject([{
      reason: 'ambiguous_dependent', key: wait.key, related_key: trigger.key, waiting_for_target_id: 'release-window',
    }])
    expect(calls).toEqual([])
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
      flagged: false,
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
      recordReviewArrival: () => {},
      jira: adapter,
      config: makeConfig(),
      publishWake: async wake => { wakes.push(wake) },
    })

    const res = await handler.evaluateAndHandle(makeBurst(triggerDone, 'Verify in Prod', 'Done'))
    expect(res.actions).toContainEqual(expect.objectContaining({ action: 'resolve_wait', key: 'PROJ-11', dryRun: false }))
    expect(res.actions).toContainEqual(expect.objectContaining({ action: 'resolve_wait', key: 'PROJ-12', dryRun: false }))
    expect(res.actions).toContainEqual(expect.objectContaining({ action: 'resolve_wait', key: 'PROJ-13', dryRun: false }))
    expect(res.actions).toContainEqual(expect.objectContaining({ action: 'emit_wake', key: 'PROJ-999', detail: 'held_dependent: never-Queue' }))
    // Never queued PROJ-999 and never called Accept Final
    expect(calls.some(c => JSON.stringify(c.args).includes('PROJ-999') || JSON.stringify(c.args).includes(':999'))).toBe(false)
    expect(calls.some(c => JSON.stringify(c.args).includes('Accept Final'))).toBe(false)
    // Cleared external blocker before Resolve Wait on PROJ-11 and PROJ-12
    expect(calls.filter(c => c.method === 'clearWaitForTend')).toHaveLength(2)
    expect(calls.filter(c => c.method === 'transition')).toHaveLength(3)
    // Woke PM Bot for never-Queue PROJ-999 and ambiguous PROJ-14
    expect(wakes).toHaveLength(2)
    expect(wakes.map(w => w.change.after)).toMatchObject([
      { key: 'PROJ-999', related_key: 'PROJ-10', reason: 'held_dependent', detail: 'never-Queue' },
      { key: 'PROJ-14', related_key: 'PROJ-10', reason: 'ambiguous_dependent' },
    ])
  })

  it('keeps unversioned dependent wakes and propagates failed generation reads', async () => {
    const trigger = makeIssue({ issueId: '10', key: 'PROJ-10', status: 'Done' })
    const wait = makeIssue({
      issueId: '11', key: 'PROJ-11', status: 'Waiting For', flagged: true, externalPresent: true,
      externalBlocker: { type: 'Event', target: 'PROJ-10', unblocks_when: 'PROJ-10 Done' },
    })
    const { adapter } = makeAdapter(new Map([trigger, wait].map(issue => [issue.issueId, issue])))
    const claimed = vi.fn(() => true)
    const publishWake = vi.fn(async () => {})
    const run = () => new TswTendHandler({
      recordReviewArrival: () => {},
      jira: adapter, config: makeConfig(), publishWake, isCardWaitClaimedByEventer: claimed,
    }).evaluateAndHandle(makeBurst(trigger, 'In Progress', 'Done'))
    await run()
    adapter.readWaitGeneration = async () => undefined
    await run()
    expect(publishWake).toHaveBeenCalledTimes(2)
    expect(claimed).not.toHaveBeenCalled()
    adapter.readWaitGeneration = async () => { throw new Error('Jira unavailable') }
    await expect(run()).rejects.toThrow('Jira unavailable')
    adapter.readWaitGeneration = async () => '23'
    await run()
    expect(claimed).toHaveBeenCalledWith(wait.cardId, '23')
    expect(publishWake).toHaveBeenCalledTimes(2)
  })

  it('holds flagged satisfied dependents even with filled Unblocks When, emitting one held_dependent wake naming Flag and writing nothing', async () => {
    const trigger = makeIssue({ issueId: '10', key: 'PROJ-10', status: 'Done' })
    const flaggedWait = makeIssue({
      issueId: '11',
      key: 'PROJ-11',
      status: 'Waiting For',
      flagged: true,
      externalBlocker: { type: 'Event', target: 'PROJ-10', unblocks_when: 'PROJ-10 Done' },
      externalPresent: true,
    })
    const { adapter, calls } = makeAdapter(new Map([trigger, flaggedWait].map(i => [i.issueId, i])))
    const readComments = vi.spyOn(adapter, 'readTendComments')
    const wakes: TendWakeFact[] = []
    const handler = new TswTendHandler({
      recordReviewArrival: () => {},
      jira: adapter,
      config: makeConfig({ holdPhrases: ['park'] }),
      publishWake: async wake => { wakes.push(wake) },
    })
    const res = await handler.evaluateAndHandle(makeBurst(trigger, 'In Progress', 'Done'))
    expect(calls).toEqual([])
    expect(readComments).not.toHaveBeenCalled()
    expect(res.actions).toEqual([{ action: 'emit_wake', key: 'PROJ-11', dryRun: false, detail: 'held_dependent: Jira Flag is set' }])
    expect(wakes).toHaveLength(1)
    expect(wakes[0]!.change.after).toMatchObject({
      key: 'PROJ-11',
      related_key: 'PROJ-10',
      reason: 'held_dependent',
      detail: expect.stringContaining('Flag'),
    })
  })

  it('emits held_dependent with detail never-Queue and performs no Jira writes for neverQueue dependents', async () => {
    const trigger = makeIssue({ issueId: '10', key: 'PROJ-10', status: 'Done' })
    const neverQueueWait = makeIssue({
      issueId: '999',
      key: 'PROJ-999',
      status: 'Waiting For',
      externalBlocker: { type: 'Event', target: 'PROJ-10', unblocks_when: 'PROJ-10 Done' },
      externalPresent: true,
    })
    const { adapter, calls } = makeAdapter(new Map([trigger, neverQueueWait].map(i => [i.issueId, i])))
    const readComments = vi.spyOn(adapter, 'readTendComments')
    const wakes: TendWakeFact[] = []
    const handler = new TswTendHandler({
      recordReviewArrival: () => {},
      jira: adapter,
      config: makeConfig({ holdPhrases: ['park'] }),
      publishWake: async wake => { wakes.push(wake) },
    })
    const res = await handler.evaluateAndHandle(makeBurst(trigger, 'In Progress', 'Done'))
    expect(calls).toEqual([])
    expect(readComments).not.toHaveBeenCalled()
    expect(res.actions).toEqual([{ action: 'emit_wake', key: 'PROJ-999', dryRun: false, detail: 'held_dependent: never-Queue' }])
    expect(wakes).toHaveLength(1)
    expect(wakes[0]!.change.after).toMatchObject({
      key: 'PROJ-999',
      related_key: 'PROJ-10',
      reason: 'held_dependent',
      detail: 'never-Queue',
    })
  })

  it('holds satisfied dependents owned by holdOwners with no Jira write and one held_dependent wake', async () => {
    const trigger = makeIssue({ issueId: '10', key: 'PROJ-10', status: 'Done' })
    const heldByOwner = makeIssue({
      issueId: '11',
      key: 'PROJ-11',
      status: 'Waiting For',
      owner: 'hold-owner',
      externalBlocker: { type: 'Event', target: 'PROJ-10', unblocks_when: 'PROJ-10 Done' },
      externalPresent: true,
    })
    const { adapter, calls } = makeAdapter(new Map([trigger, heldByOwner].map(i => [i.issueId, i])))
    const readComments = vi.spyOn(adapter, 'readTendComments')
    const wakes: TendWakeFact[] = []
    const handler = new TswTendHandler({
      recordReviewArrival: () => {},
      jira: adapter,
      config: makeConfig({ holdOwners: ['Hold Owner'], holdPhrases: ['park'] }),
      publishWake: async wake => { wakes.push(wake) },
    })
    await handler.evaluateAndHandle(makeBurst(trigger, 'In Progress', 'Done'))
    expect(calls).toEqual([])
    expect(readComments).not.toHaveBeenCalled()
    expect(wakes).toHaveLength(1)
    expect(wakes[0]!.change.after).toMatchObject({
      key: 'PROJ-11',
      related_key: 'PROJ-10',
      reason: 'held_dependent',
      detail: expect.stringContaining('hold-owner'),
    })
  })

  it('holds Event waits with no check-in date and resolves Event waits with nextCheckInAt', async () => {
    const trigger = makeIssue({ issueId: '10', key: 'PROJ-10', status: 'Done' })
    const noCheckIn = makeIssue({
      issueId: '11',
      key: 'PROJ-11',
      status: 'Waiting For',
      dueDate: null,
      nextCheckInAt: null,
      externalBlocker: { type: 'Event', target: 'PROJ-10', unblocks_when: 'PROJ-10 Done' },
      externalPresent: true,
    })
    const { adapter, calls } = makeAdapter(new Map([trigger, noCheckIn].map(i => [i.issueId, i])))
    const wakes: TendWakeFact[] = []
    const handler = new TswTendHandler({
      recordReviewArrival: () => {},
      jira: adapter,
      config: makeConfig(),
      publishWake: async wake => { wakes.push(wake) },
    })
    await handler.evaluateAndHandle(makeBurst(trigger, 'In Progress', 'Done'))
    expect(calls).toEqual([])
    expect(wakes).toHaveLength(1)
    expect(wakes[0]!.change.after).toMatchObject({
      key: 'PROJ-11',
      related_key: 'PROJ-10',
      reason: 'held_dependent',
      detail: expect.stringContaining('check-in'),
    })

    // With nextCheckInAt present (even when dueDate is null), the wait resolves normally.
    noCheckIn.nextCheckInAt = '2026-12-26T15:00:00+0000'
    wakes.length = 0
    const handlerWithCheckIn = new TswTendHandler({
      recordReviewArrival: () => {},
      jira: adapter,
      config: makeConfig(),
      publishWake: async wake => { wakes.push(wake) },
    })
    const res = await handlerWithCheckIn.evaluateAndHandle(makeBurst(trigger, 'In Progress', 'Done', 'evt-2'))
    expect(wakes).toHaveLength(0)
    expect(res.actions).toContainEqual(expect.objectContaining({ action: 'resolve_wait', key: 'PROJ-11' }))
  })

  it('holds Epic dependents with no Jira write and one held_dependent wake', async () => {
    const trigger = makeIssue({ issueId: '10', key: 'PROJ-10', status: 'Done' })
    const epicWait = makeIssue({
      issueId: '11',
      key: 'PROJ-11',
      issueTypeId: '10101',
      issueType: 'Epic',
      status: 'Waiting For',
      externalBlocker: { type: 'Event', target: 'PROJ-10', unblocks_when: 'PROJ-10 Done' },
      externalPresent: true,
    })
    const { adapter, calls } = makeAdapter(new Map([trigger, epicWait].map(i => [i.issueId, i])))
    const wakes: TendWakeFact[] = []
    const handler = new TswTendHandler({
      recordReviewArrival: () => {},
      jira: adapter,
      config: makeConfig(),
      publishWake: async wake => { wakes.push(wake) },
    })
    await handler.evaluateAndHandle(makeBurst(trigger, 'In Progress', 'Done'))
    expect(calls).toEqual([])
    expect(wakes).toHaveLength(1)
    expect(wakes[0]!.change.after).toMatchObject({
      key: 'PROJ-11',
      related_key: 'PROJ-10',
      reason: 'held_dependent',
      detail: expect.stringContaining('Epic'),
    })
  })

  it('holds dependents with open inward or outward Relates links and allows Done/Canceled Relates links', async () => {
    const trigger = makeIssue({ issueId: '10', key: 'PROJ-10', status: 'Done' })
    const openInwardRelates = makeIssue({
      issueId: '11',
      key: 'PROJ-11',
      status: 'Waiting For',
      externalBlocker: { type: 'Event', target: 'PROJ-10', unblocks_when: 'PROJ-10 Done' },
      externalPresent: true,
      links: [{ id: '6001', type_id: '10001', type: 'Relates', label: 'relates to', direction: 'inward', target_key: 'PROJ-88', target_id: '88', target_status: 'In Progress' }],
    })
    const openOutwardRelates = makeIssue({
      issueId: '12',
      key: 'PROJ-12',
      status: 'Waiting For',
      externalBlocker: { type: 'Event', target: 'PROJ-10', unblocks_when: 'PROJ-10 Done' },
      externalPresent: true,
      links: [{ id: '6002', type_id: '10001', type: 'Relates', label: 'relates to', direction: 'outward', target_key: 'PROJ-89', target_id: '89', target_status: 'Queued' }],
    })
    const closedRelates = makeIssue({
      issueId: '13',
      key: 'PROJ-13',
      status: 'Waiting For',
      externalBlocker: { type: 'Event', target: 'PROJ-10', unblocks_when: 'PROJ-10 Done' },
      externalPresent: true,
      links: [
        { id: '6003', type_id: '10001', type: 'Relates', label: 'relates to', direction: 'inward', target_key: 'PROJ-90', target_id: '90', target_status: 'Done' },
        { id: '6004', type_id: '10001', type: 'Relates', label: 'relates to', direction: 'outward', target_key: 'PROJ-91', target_id: '91', target_status: 'Canceled' },
      ],
    })
    const { adapter, calls } = makeAdapter(new Map([trigger, openInwardRelates, openOutwardRelates, closedRelates].map(i => [i.issueId, i])))
    const wakes: TendWakeFact[] = []
    const handler = new TswTendHandler({
      recordReviewArrival: () => {},
      jira: adapter,
      config: makeConfig(),
      publishWake: async wake => { wakes.push(wake) },
    })
    const res = await handler.evaluateAndHandle(makeBurst(trigger, 'In Progress', 'Done'))
    expect(calls.filter(c => JSON.stringify(c.args).includes(':11') || JSON.stringify(c.args).includes(':12'))).toEqual([])
    expect(res.actions).toContainEqual(expect.objectContaining({ action: 'resolve_wait', key: 'PROJ-13' }))
    expect(wakes).toHaveLength(2)
    expect(wakes.map(w => w.change.after)).toMatchObject([
      { key: 'PROJ-11', related_key: 'PROJ-10', reason: 'held_dependent', detail: expect.stringContaining('PROJ-88') },
      { key: 'PROJ-12', related_key: 'PROJ-10', reason: 'held_dependent', detail: expect.stringContaining('PROJ-89') },
    ])
  })

  it.each([
    ['description', { description: 'Please PARK this until next sprint.' }],
    ['Unblocks When', { externalBlocker: { type: 'Event', target: 'PROJ-10', unblocks_when: 'PROJ-10 Done (not today)' } }],
    ['comment', {}],
  ])('holds satisfied dependents matching holdPhrases in %s and only reads comments when otherwise satisfied', async (source, overrides) => {
    const trigger = makeIssue({ issueId: '10', key: 'PROJ-10', status: 'Done' })
    const heldCard = makeIssue({
      issueId: '11',
      key: 'PROJ-11',
      status: 'Waiting For',
      externalBlocker: { type: 'Event', target: 'PROJ-10', unblocks_when: 'PROJ-10 Done' },
      externalPresent: true,
      ...overrides,
    })
    const unsatisfiedCard = makeIssue({
      issueId: '12',
      key: 'PROJ-12',
      status: 'Waiting For',
      externalBlocker: { type: 'Event', target: 'PROJ-99', unblocks_when: 'PROJ-99 Done' },
      externalPresent: true,
    })
    const commentsMap = source === 'comment'
      ? new Map([['11', ['Hold check: NOT   TODAY until verified.']]])
      : new Map<string, string[]>()
    const { adapter, calls } = makeAdapter(new Map([trigger, heldCard, unsatisfiedCard].map(i => [i.issueId, i])), { commentsMap })
    const readComments = vi.spyOn(adapter, 'readTendComments')
    const wakes: TendWakeFact[] = []
    const handler = new TswTendHandler({
      recordReviewArrival: () => {},
      jira: adapter,
      config: makeConfig({ holdPhrases: ['park', 'not today'] }),
      publishWake: async wake => { wakes.push(wake) },
    })
    await handler.evaluateAndHandle(makeBurst(trigger, 'In Progress', 'Done'))
    expect(calls).toEqual([])
    expect(wakes).toHaveLength(1)
    expect(wakes[0]!.change.after).toMatchObject({
      key: 'PROJ-11',
      related_key: 'PROJ-10',
      reason: 'held_dependent',
      detail: expect.stringContaining(source),
    })
    if (source === 'comment') {
      expect(readComments).toHaveBeenCalledTimes(1)
      expect(readComments).toHaveBeenCalledWith('11')
    } else {
      expect(readComments).not.toHaveBeenCalled()
    }
  })

  it('resolves an unheld satisfied dependent even when holdOwners, holdPhrases, closed Relates links, and partial-word matches are present', async () => {
    const prUrl = 'https://github.com/org/design-system/pull/77'
    const trigger = makeIssue({ issueId: '10', key: 'PROJ-10', status: 'Done', prUrls: [prUrl] })
    const unheld = makeIssue({
      issueId: '11',
      key: 'PROJ-11',
      status: 'Waiting For',
      owner: 'team-alpha',
      description: 'Update parking signage after PROJ-10 finishes.',
      externalBlocker: { type: 'Event', target: prUrl, unblocks_when: 'PROJ-10 Done' },
      externalPresent: true,
      links: [{ id: '6005', type_id: '10001', type: 'Relates', label: 'relates to', direction: 'outward', target_key: 'PROJ-90', target_id: '90', target_status: 'Done' }],
    })
    const { adapter, calls } = makeAdapter(new Map([trigger, unheld].map(i => [i.issueId, i])), {
      commentsMap: new Map([['11', ['This was redesigned earlier and is ready to proceed.']]]),
    })
    const wakes: TendWakeFact[] = []
    const handler = new TswTendHandler({
      recordReviewArrival: () => {},
      jira: adapter,
      config: makeConfig({ holdOwners: ['Hold Owner'], holdPhrases: ['park', 'design', 'not today'] }),
      publishWake: async wake => { wakes.push(wake) },
    })
    const res = await handler.evaluateAndHandle(makeBurst(trigger, 'In Progress', 'Done'))
    expect(wakes).toHaveLength(0)
    expect(res.actions).toContainEqual(expect.objectContaining({ action: 'resolve_wait', key: 'PROJ-11' }))
    expect(calls.some(c => c.method === 'transition')).toBe(true)
  })

  it.each(['unavailable', 'rejected', 'thrown', 'clear failure'])('handles Resolve Wait failure (%s)', async failure => {
    const trigger = makeIssue({ status: 'Done' })
    const wait = makeIssue({
      issueId: '102', key: 'PROJ-102', status: 'Waiting For', flagged: false, externalPresent: true,
      externalBlocker: { type: 'Event', target: trigger.key, unblocks_when: 'Done' },
    })
    const { adapter, calls } = makeAdapter(new Map([trigger, wait].map(item => [item.issueId, item])))
    adapter.offersResolveWait = async () => failure !== 'unavailable'
    if (failure === 'clear failure') adapter.clearWaitForTend = async () => ({ outcome: 'not-saved', code: 'jira-unavailable' })
    const transition = vi.spyOn(adapter, 'transition').mockImplementation(async () => {
      if (failure === 'thrown') throw new Error('timeout')
      return { outcome: 'not-saved', code: 'invalid-work', message: 'rejected' }
    })
    const wakes: TendWakeFact[] = []
    const handler = new TswTendHandler({ recordReviewArrival: () => {}, jira: adapter, config: makeConfig(), publishWake: async wake => { wakes.push(wake) } })
    const result = handler.evaluateAndHandle(makeBurst(trigger, 'In Progress', 'Done'))
    if (failure === 'clear failure') {
      await expect(result).rejects.toThrow('jira-unavailable')
      expect(transition).not.toHaveBeenCalled()
      return
    }
    expect((await result).actions.map(action => action.action)).toEqual(['emit_wake'])
    expect(calls.filter(call => call.method === 'clearWaitForTend')).toHaveLength(failure === 'unavailable' ? 0 : 1)
    expect(transition).toHaveBeenCalledTimes(failure === 'unavailable' ? 0 : 1)
    expect(extractTendWakeWebhookFields(wakes[0]!)).toMatchObject({
      reason: 'resolve_failed', key: wait.key, related_key: trigger.key, flagged: false,
      waiting_for_target_id: trigger.key, waiting_for_type: 'Event', unblocks_when: 'Done',
      detail: expect.stringContaining(failure === 'thrown' ? 'timeout' : failure),
    })
  })

  it('publishes a redacted recovery wake with the original wait when clearing is unconfirmed', async () => {
    const trigger = makeIssue({ status: 'Done' })
    const wait = makeIssue({
      issueId: '102', key: 'PROJ-102', status: 'Waiting For', flagged: false, externalPresent: true,
      owner: 'token=sample-owner', assignee: 'token=sample-assignee',
      externalBlocker: {
        type: 'Event', target: 'https://example.test/proof?sig=sample-signature&token=sample-target',
        unblocks_when: `${trigger.key} Done token=sample-condition https://example.test/result#sig=sample-result`,
      },
    })
    const { adapter, calls } = makeAdapter(new Map([trigger, wait].map(item => [item.issueId, item])))
    adapter.clearWaitForTend = async () => ({
      outcome: 'partially-saved', code: 'unconfirmed',
      message: 'Readback failed token=sample-error https://example.test/log?signature=sample-log',
    })
    const wakes: TendWakeFact[] = []
    const handler = new TswTendHandler({ recordReviewArrival: () => {}, jira: adapter, config: makeConfig(), publishWake: async wake => { wakes.push(wake) } })
    const result = await handler.evaluateAndHandle(makeBurst(trigger, 'In Progress', 'Done'))
    expect(calls.some(call => call.method === 'transition')).toBe(false)
    expect(result.actions.map(action => action.action)).toEqual(['emit_wake'])
    expect(wakes).toHaveLength(1)
    const expected = {
      reason: 'resolve_failed', key: wait.key, related_key: trigger.key, flagged: false,
      owner: 'token=[credential omitted]', assignee: 'token=[credential omitted]',
      waiting_for_type: 'Event', waiting_for_target_id: 'https://example.test/proof',
      unblocks_when: `${trigger.key} Done token=[credential omitted] https://example.test/result`,
      detail: expect.stringContaining('Readback failed token=[credential omitted] https://example.test/log'),
    }
    expect(wakes[0]!.change.after).toMatchObject(expected)
    expect(extractTendWakeWebhookFields(wakes[0]!)).toMatchObject(expected)
    expect(JSON.stringify(result)).not.toContain('sample-')
  })

  it('isolates invalid native transitions while retrying transient failures', async () => {
    const trigger = makeIssue({ status: 'Done' })
    const waits = ['102', '103'].map(issueId => makeIssue({
      issueId, key: `PROJ-${issueId}`, status: 'Waiting For',
      links: [{ id: '1', type_id: blocksLinkTypeId, type: 'Blocks', label: 'is blocked by', direction: 'inward',
        target_key: trigger.key, target_id: trigger.issueId }],
    }))
    const { adapter } = makeAdapter(new Map([trigger, ...waits].map(item => [item.issueId, item])))
    const transition = vi.spyOn(adapter, 'transition').mockResolvedValueOnce({ outcome: 'not-saved', code: 'invalid-work' })
    const handler = new TswTendHandler({ recordReviewArrival: () => {}, jira: adapter, config: makeConfig(), publishWake: vi.fn() })
    const burst = makeBurst(trigger, 'In Progress', 'Done')
    const result = await handler.evaluateAndHandle(burst)
    expect(result.actions.map(action => action.action)).toEqual(['emit_wake', 'resolve_wait'])
    transition.mockResolvedValueOnce({ outcome: 'partially-saved', code: 'unconfirmed' })
    const retryHandler = new TswTendHandler({ recordReviewArrival: () => {}, jira: adapter, config: makeConfig(), publishWake: vi.fn() })
    await expect(retryHandler.evaluateAndHandle(burst)).rejects.toThrow('unconfirmed')
  })

  it('leaves structured waits to WorkWaits and requires Done for native blockers', () => {
    const trigger = makeIssue()
    const wait = makeIssue({ issueId: '102', key: 'PROJ-102', status: 'Waiting For',
      externalBlocker: { type: 'Event', target: 'tinstar.state.jira.ticket.example', unblocks_when: '' } })
    for (const suffix of ['', '\n' + trigger.key]) {
      wait.externalBlocker.unblocks_when = 'tinstar-wait-v1 {"field":"status","equals":"Done"}' + suffix
      expect(classifyDependentMatch(wait, trigger, 'Done', site, blocksLinkTypeId).kind).toBe('unsatisfied')
    }
    wait.links = [{ id: '1', type_id: blocksLinkTypeId, type: 'Blocks', label: 'is blocked by', direction: 'inward',
      target_key: trigger.key, target_id: trigger.issueId }]
    for (const status of ['Ready for Review', 'Verify in Prod', 'Waiting for Prod Release']) {
      wait.externalBlocker = { type: 'Event', target: trigger.key, unblocks_when: trigger.key + ' ' + status }
      expect(classifyDependentMatch(wait, trigger, status, site, blocksLinkTypeId).kind).toBe('unsatisfied')
    }
    expect(classifyDependentMatch(wait, trigger, 'Canceled', site, blocksLinkTypeId).kind).toBe('ambiguous')
  })

  it('wakes for a canceled native prerequisite without clearing or queueing the dependent', async () => {
    const trigger = makeIssue({ status: 'Canceled' })
    const wait = makeIssue({
      issueId: '102', key: 'PROJ-102', status: 'Waiting For',
      links: [{ id: '1', type_id: blocksLinkTypeId, type: 'Blocks', label: 'is blocked by', direction: 'inward',
        target_key: trigger.key, target_id: trigger.issueId }],
    })
    const { adapter, calls } = makeAdapter(new Map([trigger, wait].map(item => [item.issueId, item])))
    const publishWake = vi.fn()
    const handler = new TswTendHandler({ recordReviewArrival: () => {}, jira: adapter, config: makeConfig(), publishWake })
    await handler.evaluateAndHandle(makeBurst(trigger, 'In Progress', 'Canceled'))
    expect(calls).toEqual([])
    expect(publishWake).toHaveBeenCalledWith(expect.objectContaining({
      change: { field: 'tend', after: expect.objectContaining({ reason: 'ambiguous_dependent', key: wait.key, related_key: trigger.key }) },
    }))
  })

  it.each([
    ['merged and deployed', 'Ready for Review', 'Waiting for Prod Release'],
    ['accepted and Done', 'Ready for Review', 'Waiting for Prod Release'],
    ['merged', 'Ready for Review', 'Waiting for Prod Release'],
    ['deployed', 'Waiting for Prod Release', 'Verify in Prod'],
    ['Done', 'Verify in Prod', 'Done'],
  ])('defers judgment on compound waits until %s', (stage, earlier, reached) => {
    const trigger = makeIssue({ prUrls: ['https://github.com/org/repo/pull/77'] })
    for (const target of [trigger.key, 'org/repo#77']) {
      const wait = makeIssue({ issueId: '102', key: 'PROJ-102', status: 'Waiting For',
        externalBlocker: { type: 'Event', target, unblocks_when: `When ${stage} and smoke tests pass` } })
      expect(classifyDependentMatch(wait, trigger, earlier, site, blocksLinkTypeId).kind).toBe('unsatisfied')
      expect(classifyDependentMatch(wait, trigger, reached, site, blocksLinkTypeId).kind).toBe('ambiguous')
    }
  })

  it('defers Actor and multi-blocker judgment until the requested stage', () => {
    const trigger = makeIssue({ prUrls: ['https://github.com/org/repo/pull/77'] })
    const waiting = { issueId: '102', key: 'PROJ-102', status: 'Waiting For', externalPresent: true }
    const waits = [
      makeIssue({ ...waiting, externalBlocker: { type: 'Actor', target: 'Will', unblocks_when: 'Will to sign off after PROJ-101 is Done' } }),
      makeIssue({
        ...waiting,
        externalBlocker: { type: 'Event', target: trigger.key, unblocks_when: 'Wait until Done' },
        links: [{ id: '5001', type_id: blocksLinkTypeId, type: 'Blocks', label: 'is blocked by', direction: 'inward', target_key: 'PROJ-99', target_id: '99' }],
      }),
      makeIssue({ ...waiting, externalBlocker: { type: 'Event', target: trigger.key, unblocks_when: 'Wait for PROJ-101 and PROJ-99 to be Done' } }),
    ]
    for (const wait of waits) {
      for (const status of ['Ready for Review', 'Waiting for Prod Release', 'Verify in Prod']) {
        expect(classifyDependentMatch(wait, trigger, status, site, blocksLinkTypeId).kind).toBe('unsatisfied')
      }
      expect(classifyDependentMatch(wait, trigger, 'Done', site, blocksLinkTypeId).kind).toBe('ambiguous')
    }
    const pulls = makeIssue({ ...waiting, externalBlocker: { type: 'Event', target: 'org/repo#77', unblocks_when: 'Both org/repo#77 and org/repo#78 merged' } })
    expect(classifyDependentMatch(pulls, trigger, 'Ready for Review', site, blocksLinkTypeId).kind).toBe('unsatisfied')
    expect(classifyDependentMatch(pulls, trigger, 'Waiting for Prod Release', site, blocksLinkTypeId).kind).toBe('ambiguous')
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
    expect(classifyDependentMatch(wantsReview, triggerReview, 'Ready for Review', site, blocksLinkTypeId).kind).toBe('satisfied')
    expect(classifyDependentMatch(wantsDone, triggerReview, 'Ready for Review', site, blocksLinkTypeId).kind).toBe('unsatisfied')
  })

  it.each([
    ['In Progress', 'routine_in_progress'],
    ['Decision', 'routine_decision'],
    ['To Do', 'routine_todo'],
  ])('drops %s unconditionally', async (status, dropped) => {
    const issue = makeIssue({ status })
    const { adapter, calls } = makeAdapter(new Map([[issue.issueId, issue]]))
    const publishWake = vi.fn()
    const handler = new TswTendHandler({ recordReviewArrival: () => {}, jira: adapter, config: makeConfig(), publishWake })
    expect((await handler.evaluateAndHandle(makeBurst(issue, 'Queued', status))).dropped).toBe(dropped)
    expect(calls).toEqual([])
    expect(publishWake).not.toHaveBeenCalled()
  })

  it('records reviews without a named reviewer and wakes PM Bot with enriched payload for teammate Queued/Waiting For', async () => {
    const reviewNoAssignee = makeIssue({
      issueId: '301',
      key: 'PROJ-301',
      status: 'Ready for Review',
      owner: 'team-alpha',
      assignee: null,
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
      parent: { id: '50', key: 'PROJ-50', projectId, issueTypeId: '10101', issueTypeName: 'Epic', status: 'In Progress' },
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
    const arrivals: string[] = []
    const handler = new TswTendHandler({
      recordReviewArrival: at => { arrivals.push(at) },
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
    expect(arrivals).toHaveLength(2)
    expect(wakes).toHaveLength(2)
    expect(wakes[0]).toMatchObject({
      schema: 'event-publisher.event.v1',
      kind: 'fact',
      event_type: tendWakeEventType,
      topic: tendWakeTopic(`jira:ticket:${cloudId}:304`),
      change: {
        field: 'tend',
        after: {
          key: 'PROJ-304',
          from_status: 'In Progress',
          to_status: 'Waiting For',
          owner: 'team-alpha',
          assignee: null,
          parent_epic: { key: 'PROJ-50', status: 'In Progress' },
          reason: 'teammate_wait',
          waiting_for_type: 'Actor',
          waiting_for_target_id: 'Teammate A',
          unblocks_when: 'Waiting for Teammate A to verify.',
        },
      },
    })
    expect(wakes[1]!.change.after).toMatchObject({
      key: 'PROJ-305',
      from_status: 'To Do',
      to_status: 'Queued',
      owner: 'Teammate-B',
      reason: 'teammate_queued',
    })
  })

  it('drops a late status burst ending at the same effective status after a live override with already_evaluated', async () => {
    vi.useFakeTimers()
    const issue = makeIssue({
      issueId: '310',
      key: 'PROJ-310',
      status: 'Ready for Review',
      owner: 'team-alpha',
      assignee: null,
    })
    const { adapter, calls } = makeAdapter(new Map([[issue.issueId, issue]]))
    const scan = vi.spyOn(adapter, 'waitingForTendCards')
    const setLabel = vi.spyOn(adapter, 'setTendLabel')
    const wakes: TendWakeFact[] = []
    const recordReviewArrival = vi.fn()
    const results: Array<Awaited<ReturnType<TswTendHandler['evaluateAndHandle']>>> = []
    const handler = new TswTendHandler({
      recordReviewArrival,
      jira: adapter,
      config: makeConfig(),
      publishWake: async wake => { wakes.push(wake) },
    })
    const debouncer = new TswTendDebouncer(20_000, async burst => {
      results.push(await handler.evaluateAndHandle(burst))
    })

    // First burst settles at In Progress while Jira has already moved to Ready for Review.
    debouncer.enqueue(makeStatusEvent('310', 'PROJ-310', 'Queued', 'In Progress', 'evt-1'))
    await vi.advanceTimersByTimeAsync(20_000)

    // The late In Progress -> Ready for Review event arrives after the flush and forms a second burst.
    debouncer.enqueue(makeStatusEvent('310', 'PROJ-310', 'In Progress', 'Ready for Review', 'evt-2'))
    await vi.advanceTimersByTimeAsync(20_000)

    expect(results).toHaveLength(2)
    expect(results[0]!.dropped).toBe('review_listed')
    expect(results[0]!.effectiveToStatus).toBe('Ready for Review')
    expect(results[1]).toMatchObject({
      key: 'PROJ-310',
      fromStatus: 'In Progress',
      toStatus: 'Ready for Review',
      effectiveToStatus: 'Ready for Review',
      actions: [],
      wakes: [],
      dropped: 'already_evaluated',
    })
    expect(wakes).toHaveLength(0)
    expect(recordReviewArrival).toHaveBeenCalledTimes(1)
    expect(scan).toHaveBeenCalledTimes(1)
    expect(setLabel).not.toHaveBeenCalled()
    expect(calls).toEqual([])
    await debouncer.close()
  })

  it('re-evaluates a card after a real move away and back (A -> B, then B -> C -> B)', async () => {
    vi.useFakeTimers()
    const issue = makeIssue({
      issueId: '311',
      key: 'PROJ-311',
      status: 'Ready for Review',
      owner: 'team-alpha',
      assignee: null,
    })
    const { adapter } = makeAdapter(new Map([[issue.issueId, issue]]))
    const wakes: TendWakeFact[] = []
    const recordReviewArrival = vi.fn()
    const results: Array<Awaited<ReturnType<TswTendHandler['evaluateAndHandle']>>> = []
    const handler = new TswTendHandler({
      recordReviewArrival,
      jira: adapter,
      config: makeConfig(),
      publishWake: async wake => { wakes.push(wake) },
    })
    const debouncer = new TswTendDebouncer(20_000, async burst => {
      results.push(await handler.evaluateAndHandle(burst))
    })

    // A -> B (Queued -> Ready for Review)
    debouncer.enqueue(makeStatusEvent('311', 'PROJ-311', 'Queued', 'Ready for Review', 'evt-ab'))
    await vi.advanceTimersByTimeAsync(20_000)

    // B -> C (Ready for Review -> In Progress)
    issue.status = 'In Progress'
    debouncer.enqueue(makeStatusEvent('311', 'PROJ-311', 'Ready for Review', 'In Progress', 'evt-bc'))
    await vi.advanceTimersByTimeAsync(20_000)

    // C -> B (In Progress -> Ready for Review)
    issue.status = 'Ready for Review'
    debouncer.enqueue(makeStatusEvent('311', 'PROJ-311', 'In Progress', 'Ready for Review', 'evt-cb'))
    await vi.advanceTimersByTimeAsync(20_000)

    expect(results.map(r => r.dropped)).toEqual(['review_listed', 'routine_in_progress', 'review_listed'])
    expect(wakes).toHaveLength(0)
    expect(recordReviewArrival).toHaveBeenCalledTimes(2)
    await debouncer.close()
  })

  it.each([
    ['Ready for Review', 2, []],
    ['Waiting For', 0, ['teammate_wait', 'teammate_wait']],
  ])('handles a live return to %s once before the return event arrives', async (status, arrivals, reasons) => {
    const config = makeConfig()
    const issue = makeIssue({
      status,
      externalBlocker: { type: 'Actor', target: config.teammates[0]!, unblocks_when: 'Approved' },
    })
    const { adapter } = makeAdapter(new Map([[issue.issueId, issue]]))
    const wakes: TendWakeFact[] = []
    const recordReviewArrival = vi.fn()
    const handler = new TswTendHandler({ recordReviewArrival, jira: adapter, config, publishWake: async wake => { wakes.push(wake) } })

    await handler.evaluateAndHandle(makeBurst(issue, 'Queued', status, 'entry'))
    const returned = await handler.evaluateAndHandle(makeBurst(issue, status, 'In Progress', 'departure'))
    const late = await handler.evaluateAndHandle(makeBurst(issue, 'In Progress', status, 'return'))

    expect(returned.dropped).not.toBe('already_evaluated')
    expect(late.dropped).toBe('already_evaluated')
    expect(wakes.map(wake => wake.change.after.reason)).toEqual(reasons)
    expect(recordReviewArrival).toHaveBeenCalledTimes(arrivals)
  })

  it('removes the label added by a blocker edit during a brief wait', async () => {
    const issue = makeIssue()
    const config = makeConfig()
    const { adapter, calls } = makeAdapter(new Map([[issue.issueId, issue]]))
    const handler = new TswTendHandler({ recordReviewArrival: () => {}, jira: adapter, config, publishWake: async () => {} })
    const debouncer = new TswTendDebouncer(config.debounceMs, async burst => {
      await handler.evaluateAndHandle(burst)
    })
    await handler.evaluateAndHandle(makeBurst(issue, 'Queued', issue.status))
    const departure = makeStatusEvent(issue.issueId, issue.key, issue.status, 'Waiting For')
    issue.status = 'Waiting For'
    debouncer.enqueue(departure)
    const edited = await handler.evaluateAndHandle({ ...makeBurst(issue, null, issue.status, 'edit'), toStatus: null })
    expect(edited.actions[0]?.action).toBe('add_label')
    issue.labels = [config.missingUnblockLabel]
    issue.status = 'In Progress'
    debouncer.enqueue(makeStatusEvent(issue.issueId, issue.key, 'Waiting For', issue.status))
    await debouncer.flushAll()
    await debouncer.close()

    expect(calls.filter(call => call.method === 'setTendLabel').map(call => call.args[3])).toEqual([true, false])
  })

  it('keeps separate Unblocks When edits running the label rule while dropping duplicate status bursts', async () => {
    vi.useFakeTimers()
    const issue = makeIssue({
      issueId: '312',
      key: 'PROJ-312',
      status: 'Waiting For',
      labels: [],
      externalBlocker: { type: 'Actor', target: 'teammate-a', unblocks_when: '' },
    })
    const { adapter, calls } = makeAdapter(new Map([[issue.issueId, issue]]))
    const wakes: TendWakeFact[] = []
    const results: Array<Awaited<ReturnType<TswTendHandler['evaluateAndHandle']>>> = []
    const handler = new TswTendHandler({
      recordReviewArrival: () => {},
      jira: adapter,
      config: makeConfig(),
      publishWake: async wake => { wakes.push(wake) },
    })
    const debouncer = new TswTendDebouncer(20_000, async burst => {
      results.push(await handler.evaluateAndHandle(burst))
    })

    // First status burst evaluates Waiting For: adds label + missing_unblock_condition + teammate_wait.
    debouncer.enqueue(makeStatusEvent('312', 'PROJ-312', 'In Progress', 'Waiting For', 'evt-status-1'))
    await vi.advanceTimersByTimeAsync(20_000)
    expect(wakes).toHaveLength(2)
    issue.labels = ['missing-unblock-condition']

    // Duplicate status burst ending at Waiting For is dropped with no rules, wakes, or writes.
    debouncer.enqueue(makeStatusEvent('312', 'PROJ-312', 'In Progress', 'Waiting For', 'evt-status-2'))
    await vi.advanceTimersByTimeAsync(20_000)
    expect(results.at(-1)?.dropped).toBe('already_evaluated')
    expect(wakes).toHaveLength(2)
    expect(calls).toHaveLength(1)

    // Separate Unblocks When edit still runs the label rule.
    issue.externalBlocker.unblocks_when = 'PROJ-10 Done'
    const fillEdit = parseTendEvent({
      ...makeStatusEvent('312', 'PROJ-312', 'In Progress', 'Waiting For', 'evt-edit-fill'),
      event_type: 'ticket.blockerCondition.changed',
      change: { field: 'blockerCondition', after: 'PROJ-10 Done' },
    })!
    debouncer.enqueue(fillEdit)
    await debouncer.flushAll()
    expect(calls).toHaveLength(2)
    expect(calls[1]).toMatchObject({ method: 'setTendLabel', args: [issue.cardId, expect.any(String), 'missing-unblock-condition', false, 'Tin Star Tend'] })
    issue.labels = []

    // Clearing Unblocks When again still runs the label rule and wakes missing_unblock_condition.
    issue.externalBlocker.unblocks_when = ''
    const clearEdit = parseTendEvent({
      ...makeStatusEvent('312', 'PROJ-312', 'In Progress', 'Waiting For', 'evt-edit-clear'),
      event_type: 'ticket.blockerCondition.changed',
      change: { field: 'blockerCondition', after: null },
    })!
    debouncer.enqueue(clearEdit)
    await debouncer.flushAll()
    expect(calls).toHaveLength(3)
    expect(calls[2]).toMatchObject({ method: 'setTendLabel', args: [issue.cardId, expect.any(String), 'missing-unblock-condition', true, 'Tin Star Tend'] })
    expect(wakes).toHaveLength(3)
    expect(wakes[2]!.change.after.reason).toBe('missing_unblock_condition')

    // Another duplicate status burst for Waiting For is still dropped as already_evaluated.
    debouncer.enqueue(makeStatusEvent('312', 'PROJ-312', 'In Progress', 'Waiting For', 'evt-status-3'))
    await vi.advanceTimersByTimeAsync(20_000)
    expect(results.at(-1)?.dropped).toBe('already_evaluated')
    expect(wakes).toHaveLength(3)
    expect(calls).toHaveLength(3)
    await debouncer.close()
  })
})

describe('missing unblock condition waits five minutes', () => {
  const start = Date.parse('2026-12-19T12:00:00Z')

  /** A broker double: unacknowledged messages come back after their delay, also to a new handler. */
  function setup(overrides: Partial<TendIssue> = {}) {
    vi.useFakeTimers()
    vi.setSystemTime(start)
    const issue = makeIssue({ status: 'Waiting For', externalBlocker: { type: 'Event', target: 'PROJ-10', unblocks_when: '' }, ...overrides })
    const { adapter, calls } = makeAdapter(new Map([[issue.issueId, issue]]))
    const receipts = new Set<string>()
    adapter.writeDispatched = async (_actor, id) => receipts.has(id)
    adapter.setTendLabel = async (_card, id, label, present) => {
      const replay = receipts.has(id)
      if (issue.labels.includes(label) === present) return { outcome: 'saved', code: replay ? 'confirmed' : 'already-saved' }
      receipts.add(id)
      issue.labels = present ? [...issue.labels, label] : issue.labels.filter(item => item !== label)
      calls.push({ method: present ? 'add' : 'remove', args: [id] })
      return { outcome: 'saved' }
    }
    const wakes: TendWakeFact[] = []
    const publishWake = vi.fn(async (wake: TendWakeFact) => { wakes.push(wake) })
    const open = new Set<string>()
    const naks: number[] = []
    let handler: TswTendHandler
    let debouncer: TswTendDebouncer
    const boot = () => {
      handler = new TswTendHandler({ jira: adapter, config: makeConfig(), publishWake, recordReviewArrival: () => {} })
      const current = handler
      debouncer = new TswTendDebouncer(20_000, async burst => (await current.evaluateAndHandle(burst)).recheckInMs)
    }
    boot()
    const events = new Map<string, TendEvent>()
    const deliver = async (event: TendEvent) => {
      events.set(event.event_id, event)
      open.add(event.event_id)
      debouncer.enqueue(event, {
        ack: async () => { open.delete(event.event_id) },
        nak: (delay = 0) => { naks.push(delay); setTimeout(() => { void deliver(event) }, delay) },
      }, await handler.isRecheck(event))
    }
    const at = () => new Date().toISOString()
    const move = (before: string, after: string, id: string) => {
      issue.status = after
      return deliver({ ...makeStatusEvent(issue.issueId, issue.key, before, after, id), occurred_at: at() })
    }
    const edit = (condition: string, id: string) => {
      issue.externalBlocker.unblocks_when = condition
      return deliver(parseTendEvent({ ...makeStatusEvent(issue.issueId, issue.key, '', '', id), occurred_at: at(),
        event_type: 'ticket.blockerCondition.changed', change: { field: 'blockerCondition', after: condition } })!)
    }
    const minutes = (count: number) => vi.advanceTimersByTimeAsync(count * 60_000)
    const reasons = () => wakes.map(wake => wake.change.after.reason)
    const restart = async () => { await debouncer.close(); boot() }
    const redeliver = (id: string) => deliver(events.get(id)!)
    return { crash: boot, redeliver, issue, adapter, calls, wakes, publishWake, open, naks, move, edit, minutes, reasons, restart }
  }

  it('labels at once and wakes exactly once when the condition is still blank', async () => {
    const t = setup()
    await t.move('In Progress', 'Waiting For', 'enter')
    await t.minutes(1)
    expect(t.issue.labels).toEqual(['missing-unblock-condition'])
    expect(t.wakes).toEqual([])
    expect(t.open).toEqual(new Set(['enter']))
    await t.minutes(3.9)
    expect(t.wakes).toEqual([])
    await t.minutes(0.2)
    expect(t.wakes.map(wake => wake.change.after)).toMatchObject([
      { key: 'PROJ-101', from_status: 'In Progress', to_status: 'Waiting For', reason: 'missing_unblock_condition' },
    ])
    await t.minutes(60)
    expect(t.wakes).toHaveLength(1)
    expect(t.open.size).toBe(0)
    expect(t.naks).toHaveLength(1)
  })

  it('sends no wake when the condition is filled or the card has left Waiting For', async () => {
    const filled = setup()
    await filled.move('In Progress', 'Waiting For', 'enter')
    await filled.minutes(2)
    await filled.edit('PROJ-10 is Done', 'fill')
    await filled.minutes(10)
    expect(filled.wakes).toEqual([])
    expect(filled.issue.labels).toEqual([])
    expect(filled.open.size).toBe(0)

    const left = setup()
    await left.move('In Progress', 'Waiting For', 'enter')
    await left.minutes(2)
    await left.move('Waiting For', 'In Progress', 'leave')
    await left.minutes(10)
    expect(left.wakes).toEqual([])
    expect(left.issue.labels).toEqual([])
    expect(left.open.size).toBe(0)
  })

  it('checks only the condition on the second look', async () => {
    const t = setup({ externalBlocker: { type: 'Actor', target: 'teammate-a', unblocks_when: '' } })
    await t.move('In Progress', 'Waiting For', 'enter')
    await t.minutes(1)
    expect(t.reasons()).toEqual(['teammate_wait'])
    const scan = vi.spyOn(t.adapter, 'waitingForTendCards')
    const epic = vi.spyOn(t.adapter, 'epicChildren')
    t.issue.status = 'Done'
    await t.minutes(5)
    expect(t.reasons()).toEqual(['teammate_wait'])
    expect(scan).not.toHaveBeenCalled()
    expect(epic).not.toHaveBeenCalled()
    // The move itself is still evaluated in full.
    await t.move('Waiting For', 'Done', 'finish')
    await t.minutes(1)
    expect(scan).toHaveBeenCalledTimes(1)
  })

  it.each([false, true])('comes once after a restart in between (teammate target: %s)', async teammate => {
    const t = setup(teammate ? { externalBlocker: { type: 'Actor', target: 'teammate-a', unblocks_when: '' } } : {})
    await t.move('In Progress', 'Waiting For', 'enter')
    await t.minutes(2)
    await t.restart()
    await t.minutes(30)
    expect(t.reasons()).toEqual([...(teammate ? ['teammate_wait'] : []), 'missing_unblock_condition'])
    expect(t.open.size).toBe(0)
  })

  it('comes once at five minutes when the process stops after the label write', async () => {
    const t = setup()
    const save = t.adapter.setTendLabel
    // The label is saved, but the first look never gets to hand the event back.
    t.adapter.setTendLabel = async (...args) => { await save(...args); return new Promise(() => {}) }
    await t.move('In Progress', 'Waiting For', 'enter')
    await t.minutes(1)
    expect(t.issue.labels).toEqual(['missing-unblock-condition'])
    t.adapter.setTendLabel = save
    t.crash()
    await t.redeliver('enter')
    await t.minutes(3.9)
    expect(t.wakes).toEqual([])
    await t.minutes(0.2)
    expect(t.reasons()).toEqual(['missing_unblock_condition'])
    await t.minutes(30)
    expect(t.wakes).toHaveLength(1)
    expect(t.open.size).toBe(0)
  })

  it.each([false, true])('leaves one wake when the card leaves and returns before the check (restart: %s)', async restart => {
    const t = setup()
    await t.move('In Progress', 'Waiting For', 'enter')
    await t.minutes(1)
    await t.move('Waiting For', 'In Progress', 'leave')
    await t.minutes(1)
    await t.move('In Progress', 'Waiting For', 'return')
    await t.minutes(1)
    if (restart) await t.restart()
    await t.minutes(30)
    expect(t.reasons()).toEqual(['missing_unblock_condition'])
    expect(t.open.size).toBe(0)
  })

  it('keeps the wake when the check falls into a short absence', async () => {
    const t = setup()
    await t.move('In Progress', 'Waiting For', 'enter')
    await t.minutes(4.9)
    await t.move('Waiting For', 'In Progress', 'leave')
    await vi.advanceTimersByTimeAsync(10_000)
    await t.move('In Progress', 'Waiting For', 'return')
    await t.minutes(30)
    expect(t.reasons()).toEqual(['missing_unblock_condition'])
    expect(t.wakes[0]!.occurred_at).toBe('2026-12-19T12:05:04.000Z')
  })

  it('keeps the wake when a condition is filled at the check and cleared again', async () => {
    const t = setup()
    await t.move('In Progress', 'Waiting For', 'enter')
    await t.minutes(4.9)
    t.issue.externalBlocker.unblocks_when = 'PROJ-10 is Done'
    await t.minutes(0.2)
    await t.edit('', 'clear')
    await t.minutes(30)
    expect(t.reasons()).toEqual(['missing_unblock_condition'])
  })

  it('retries a failed wake with the same event ID and wakes at once for an event that is already old', async () => {
    const t = setup()
    t.publishWake.mockRejectedValueOnce(new Error('publish failed'))
    await t.move('In Progress', 'Waiting For', 'enter')
    await t.minutes(6)
    expect(t.publishWake.mock.calls.map(([wake]) => wake.event_id)).toEqual([t.wakes[0]!.event_id, t.wakes[0]!.event_id])

    const old = setup()
    old.issue.status = 'Waiting For'
    const pending = old.move('In Progress', 'Waiting For', 'enter')
    vi.setSystemTime(start + 10 * 60_000)
    await pending
    await vi.advanceTimersByTimeAsync(20_000)
    expect(old.reasons()).toEqual(['missing_unblock_condition'])
    expect(old.naks).toEqual([])
  })

  it('returns only the last event of a burst to the broker', async () => {
    const t = setup()
    await t.move('To Do', 'In Progress', 'first')
    await t.move('In Progress', 'Waiting For', 'last')
    await t.minutes(1)
    expect(t.open).toEqual(new Set(['last']))
    await t.minutes(5)
    expect(t.reasons()).toEqual(['missing_unblock_condition'])
  })
})

describe('daily review list', () => {
  function setup(config: Partial<TswTendConfig> = {}) {
    vi.useFakeTimers()
    const configRoot = mkdtempSync(join(tmpdir(), 'tsw-tend-list-'))
    tempDirs.push(configRoot)
    const path = join(configRoot, 'tsw-tend-review-list.json')
    const issues = new Map<string, TendIssue>()
    const add = (issueId: string, overrides: Partial<TendIssue> = {}) => {
      const issue = makeIssue({ issueId, key: `PROJ-${issueId}`, status: 'Ready for Review', ...overrides })
      issues.set(issueId, issue)
      return issue
    }
    const read = vi.fn(async (options?: { waitingStatus?: string }) =>
      [...issues.values()].filter(issue => issue.status === options?.waitingStatus))
    const { adapter } = makeAdapter(issues)
    const jira = { ...adapter, waitingForTendCards: read }
    const publish = vi.fn<(list: TendReviewListFact) => Promise<void>>().mockResolvedValue(undefined)
    const warn = vi.fn()
    const log = vi.fn()
    const boot = () => new TendReviewList({ jira, config: makeConfig(config), configRoot, publish, warn, log })
    let list = boot()
    const arrive = (issue: TendIssue) => new TswTendHandler({
      jira: adapter, config: makeConfig(config), publishWake: async () => { throw new Error('No single wake expected') },
      recordReviewArrival: at => list.recordArrival(at),
    }).evaluateAndHandle({ ...makeBurst(issue, 'In Progress', issue.status), occurredAt: new Date().toISOString() })
    const look = (time: string) => { vi.setSystemTime(new Date(time)); return list.sendIfDue() }
    const keys = () => publish.mock.calls.map(([wake]) => wake.change.after.cards.map(card => card.key))
    return { path, add, read, publish, warn, log, arrive, look, keys, restart: () => { list = boot() }, at: (time: string) => vi.setSystemTime(new Date(time)) }
  }

  it('sends several arrivals as one list of the live cards that still need a reviewer', async () => {
    const t = setup()
    t.at('2026-12-19T09:00:00Z')
    const reviewed = t.add('3'), moved = t.add('4')
    for (const issue of [t.add('12'), t.add('2', { assignee: 'Owner Name' }), reviewed, moved, t.add('5', { projectKey: 'OTHER' })]) await t.arrive(issue)
    reviewed.assignee = 'Peer Reviewer'
    moved.status = 'Done'
    await t.look('2026-12-19T12:59:00Z')
    expect(t.read).not.toHaveBeenCalled()
    await t.look('2026-12-19T13:00:00Z')
    await t.look('2026-12-19T13:01:00Z')
    expect(t.read).toHaveBeenCalledTimes(1)
    expect(t.publish).toHaveBeenCalledTimes(1)
    const wake = t.publish.mock.calls[0]![0]
    expect(wake.change.after).toEqual({
      to_status: 'Ready for Review', reason: 'review_list',
      detail: '2 cards are Ready for Review without a named reviewer',
      cards: [
        { key: 'PROJ-2', url: `${site}/browse/PROJ-2`, owner: 'team-alpha', assignee: 'Owner Name' },
        { key: 'PROJ-12', url: `${site}/browse/PROJ-12`, owner: 'team-alpha', assignee: null },
      ],
    })
    expect(wake).toMatchObject({ schema: 'event-publisher.event.v1', event_type: tendWakeEventType, topic: tendWakeTopic(wake.subject.id) })
    expect(wake.topic).toMatch(/^tinstar\.fact\.jira\.tend\.[\w-]+$/)
    expect(statSync(t.path).mode & 0o777).toBe(0o600)
  })

  it('holds a second arrival of the same day for the next day and stays silent without arrivals', async () => {
    const t = setup()
    await t.look('2026-12-19T13:05:00Z')
    expect(t.read).not.toHaveBeenCalled()
    await t.arrive(t.add('1'))
    await t.look('2026-12-19T23:59:00Z')
    await t.look('2026-12-20T12:59:00Z')
    expect(t.publish).not.toHaveBeenCalled()
    await t.look('2026-12-20T13:00:00Z')
    t.at('2026-12-20T14:00:00Z')
    await t.arrive(t.add('2'))
    await t.look('2026-12-20T18:00:00Z')
    expect(t.publish).toHaveBeenCalledTimes(1)
    await t.look('2026-12-21T13:00:00Z')
    await t.look('2026-12-22T13:00:00Z')
    expect(t.keys()).toEqual([['PROJ-1'], ['PROJ-1', 'PROJ-2']])
    const ids = t.publish.mock.calls.map(([wake]) => wake.event_id)
    expect(new Set(ids).size).toBe(2)
  })

  it('uses the configured hour and sends nothing when no card is left', async () => {
    const t = setup({ reviewListHourUtc: 6 })
    t.at('2026-12-19T05:00:00Z')
    const issue = t.add('1')
    await t.arrive(issue)
    issue.status = 'Done'
    await t.look('2026-12-19T06:00:00Z')
    await t.look('2026-12-19T06:01:00Z')
    expect(t.read).toHaveBeenCalledTimes(1)
    expect(t.publish).not.toHaveBeenCalled()
  })

  it('keeps the arrival when Jira or the broker fails and retries with the same event ID', async () => {
    const t = setup()
    t.at('2026-12-19T12:00:00Z')
    await t.arrive(t.add('1'))
    t.read.mockRejectedValueOnce(new Error('Jira unavailable'))
    await expect(t.look('2026-12-19T13:00:00Z')).rejects.toThrow('Jira unavailable')
    t.publish.mockRejectedValueOnce(new Error('publish failed'))
    await expect(t.look('2026-12-19T13:01:00Z')).rejects.toThrow('publish failed')
    t.restart()
    await t.look('2026-12-20T00:01:00Z')
    expect(t.publish).toHaveBeenCalledTimes(2)
    expect(t.publish.mock.calls[1]![0].event_id).toBe(t.publish.mock.calls[0]![0].event_id)
  })

  it('survives a restart before the hour, catches up after a missed hour, and still sends one list a day', async () => {
    const t = setup()
    t.at('2026-12-19T12:00:00Z')
    await t.arrive(t.add('1'))
    t.restart()
    await t.look('2026-12-19T12:30:00Z')
    expect(t.publish).not.toHaveBeenCalled()
    t.restart()
    await t.look('2026-12-20T02:00:00Z')
    expect(t.publish).toHaveBeenCalledTimes(1)
    await t.arrive(t.add('2'))
    t.restart()
    await t.look('2026-12-20T13:00:00Z')
    await t.look('2026-12-21T00:00:00Z')
    expect(t.publish).toHaveBeenCalledTimes(1)
    await t.look('2026-12-21T13:00:00Z')
    expect(t.publish).toHaveBeenCalledTimes(2)
  })

  it('keeps a review that arrives while the list is being read', async () => {
    const t = setup()
    t.at('2026-12-19T12:00:00Z')
    const first = t.add('1')
    await t.arrive(first)
    t.read.mockImplementationOnce(async () => { await t.arrive(t.add('2')); return [first] })
    await t.look('2026-12-19T13:00:00Z')
    await t.look('2026-12-20T13:00:00Z')
    expect(t.keys()).toEqual([['PROJ-1'], ['PROJ-1', 'PROJ-2']])
  })

  it.each(['{', '{"arrived":true}', 'null'])('treats a damaged record as empty with a warning: %s', async content => {
    const t = setup()
    writeFileSync(t.path, content)
    t.restart()
    expect(t.warn).toHaveBeenCalledTimes(1)
    await t.look('2026-12-19T13:00:00Z')
    expect(t.read).not.toHaveBeenCalled()
    await t.arrive(t.add('1'))
    expect(JSON.parse(readFileSync(t.path, 'utf8'))).toEqual({ arrived: '2026-12-19T13:00:00.000Z', lastListDate: null })
  })

  it('does not finish the event when the arrival cannot be recorded', async () => {
    const t = setup()
    mkdirSync(t.path)
    t.restart()
    await expect(t.arrive(t.add('1'))).rejects.toThrow()
  })

  it('only logs the list in dry-run mode', async () => {
    const t = setup({ dryRun: true })
    t.at('2026-12-19T12:00:00Z')
    await t.arrive(t.add('1'))
    await t.look('2026-12-19T13:00:00Z')
    expect(t.publish).not.toHaveBeenCalled()
    expect(t.log).toHaveBeenCalledWith(expect.stringContaining('dry-run'), { cards: 1 })
  })
})

describe('JiraWork tend integration', () => {
  function setup(resolveNames: string[] = [], labelResponseError?: number | Error) {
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
          description: jiraText('Run the import. Success means all ten rows appear.'),
          issuelinks: [],
          parent: null,
          customfield_11001: { value: 'team-alpha' },
          customfield_11002: jiraText(''),
          customfield_11003: { value: 'Event' },
          customfield_11004: 'https://github.com/org/repo/pull/77/checks',
          customfield_11005: jiraText('Wait until merged'),
          labels: ['keep-other-label'],
          [flaggedField]: null,
        },
        properties: {},
      },
    }

    const rejections = new Map<string, number | Error>()
    const transitionMetadata = new Map<string, unknown>()
    const requests: string[] = []
    const fetcher = async (input: string, init?: RequestInit): Promise<Response> => {
      const url = new URL(input)
      const path = url.pathname.replace(`/ex/jira/${cloudId}/rest/api/3/`, '')
      const method = init?.method ?? 'GET'
      const body = init?.body ? JSON.parse(String(init.body)) : undefined
      const jsonRes = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } })

      const request = `${method} ${path}`
      requests.push(request)
      const rejection = rejections.get(request)
      if (rejection) {
        rejections.delete(request)
        if (rejection instanceof Error) throw rejection
        return jsonRes({}, rejection)
      }
      if (path === 'search/jql' && method === 'POST') {
        if (String(body.jql).includes('parent = "PROJ-50"')) {
          return jsonRes({ issues: [db['101']], isLast: true })
        }
        if (String(body.jql).includes('status = "Waiting For"')) {
          return jsonRes({ issues: Object.values(db).filter(row => row.fields.status.name === 'Waiting For'), isLast: true })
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
          if (Array.isArray(body.update?.labels)) {
            let labels = [...(record.fields.labels ?? [])]
            for (const op of body.update.labels) {
              if (typeof op.add === 'string' && !labels.includes(op.add)) labels.push(op.add)
              if (typeof op.remove === 'string') labels = labels.filter((l: string) => l !== op.remove)
            }
            record.fields.labels = labels
            if (labelResponseError instanceof Error) throw labelResponseError
            if (labelResponseError) return jsonRes({}, labelResponseError)
          }
          return new Response(null, { status: 204 })
        }
      }
      const transMatch = /^issue\/([^/]+)\/transitions$/.exec(path)
      if (transMatch) {
        const record = db[transMatch[1]!]
        if (method === 'GET') {
          if (transMatch[1] === '50') return jsonRes({ transitions: [{ id: '99', name: 'Close', to: { name: 'Done' }, isAvailable: true }] })
          if (transMatch[1] === '102') return jsonRes({ transitions: [{ id: '22', name: resolveNames.shift() ?? 'Resolve Wait', to: { name: 'Queued' }, isAvailable: true }] })
        }
        if (method === 'POST') {
          transitionMetadata.set(transMatch[1]!, body.historyMetadata)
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

    db['101'].comments = [{ body: jiraText('https://github.com/org/repo/pull/77/files') }]
    const jiraWork = new JiraWork(jiraConfig, dir, fetcher)
    const wakes: TendWakeFact[] = []
    const handler = new TswTendHandler({
      recordReviewArrival: () => {},
      jira: jiraWork,
      config: makeConfig({ dryRun: false }),
      publishWake: async wake => { wakes.push(wake) },
    })

    const burst = makeBurst(makeIssue({ issueId: '101', key: 'PROJ-101', status: 'Done' }), 'Queued', 'In Progress', 'evt-done-101')
    return { handler, jiraWork, burst, db, wakes, rejections, requests, transitionMetadata }
  }

  it.each(['preflight', 'dispatch'])('rejects an Accept Final collision at %s', async phase => {
    const { handler, burst, db, requests, wakes } = setup(phase === 'preflight' ? ['Accept Final'] : ['Resolve Wait', 'Accept Final'])
    await handler.evaluateAndHandle(burst)
    expect(db['102'].fields.status.name).toBe('Waiting For')
    expect(requests).not.toContain('POST issue/102/transitions')
    expect(requests).not.toContain('POST issue/102/comment')
    if (phase === 'preflight') expect(requests).not.toContain('PUT issue/102')
    expect(wakes.map(wake => wake.change.after.reason)).toEqual(['resolve_failed'])
  })

  it('retries transient label, epic and native Resolve Wait requests with the same operation IDs', async () => {
    const { handler, jiraWork, db, burst, rejections, requests } = setup()
    const wait = db['102'].fields
    Object.assign(wait, { customfield_11003: null, customfield_11004: null, customfield_11005: null })
    wait.issuelinks = [{ id: '1', type: { id: blocksLinkTypeId, name: 'Blocks', inward: 'is blocked by' },
      inwardIssue: { id: '101', key: 'PROJ-101' } }]
    wait.labels = ['keep-other-label', 'missing-unblock-condition']
    const removeLabel = () => jiraWork.setTendLabel(makeIssue({ issueId: '102' }).cardId, 'retry-remove-label', 'missing-unblock-condition', false, 'test')
    for (const failure of [503, 408, new Error('connection lost')]) {
      rejections.set('PUT issue/102', failure)
      expect(await removeLabel()).toMatchObject({ outcome: 'not-saved', code: 'jira-unavailable' })
    }
    expect((await removeLabel()).outcome).toBe('saved')
    expect(wait.labels).toEqual(['keep-other-label'])
    rejections.set('POST issue/50/transitions', 503)
    await expect(handler.evaluateAndHandle(burst)).rejects.toThrow('503')
    rejections.set('POST issue/102/transitions', 503)
    await expect(handler.evaluateAndHandle(burst)).rejects.toThrow('503')
    expect(db['50'].fields.status.name).toBe('Done')
    expect(wait.status.name).toBe('Waiting For')
    await handler.evaluateAndHandle(burst)
    expect(wait.status.name).toBe('Queued')
    for (const id of ['50', '102']) {
      expect(requests.filter(request => request === `POST issue/${id}/transitions`)).toHaveLength(2)
    }
  })

  it('retries a clear only when the request could not have reached Jira', async () => {
    const { jiraWork, rejections, requests } = setup()
    const clear = () => jiraWork.clearWaitForTend(makeIssue({ issueId: '102' }).cardId,
      'retry-clear', { clearBlocker: true }, 'test')
    rejections.set('PUT issue/102', Object.assign(new Error('connect failed'), { code: 'ECONNREFUSED' }))
    expect(await clear()).toMatchObject({ outcome: 'not-saved', code: 'jira-unavailable' })
    rejections.set('PUT issue/102', new Error('response timed out'))
    expect(await clear()).toMatchObject({ outcome: 'partially-saved', code: 'unconfirmed' })
    expect((await clear()).outcome).toBe('partially-saved')
    expect(requests.filter(request => request === 'PUT issue/102')).toHaveLength(2)
  })

  it('isolates unsupported matching waits before preflight and continues to valid dependents and review', async () => {
    const { db, handler, burst, wakes, requests } = setup()
    db['101'].fields.status = { name: 'Ready for Review' }
    const fields = { ...db['102'].fields, customfield_11004: 'PROJ-101', customfield_11005: 'Ready for Review' }
    db['102'].fields = fields
    const unsupported = [
      { issuetype: { id: '10109', name: 'Bug' } },
      { customfield_11003: { value: 'Vendor' } },
      { customfield_11004: jiraText('PROJ-101') },
      { assignee: { displayName: 'teammate-a' } },
    ]
    for (const [index, overrides] of unsupported.entries()) {
      const id = String(90 + index)
      db[id] = { id, key: `PROJ-${id}`, fields: { ...fields, ...overrides } }
    }
    db['94'] = { id: '94', key: 'PROJ-94', fields: {
      ...fields, issuetype: { id: '10109', name: 'Bug' }, customfield_11005: 'Wait until PROJ-101 is Done',
    } }
    await handler.evaluateAndHandle(burst)
    expect(wakes.map(wake => wake.change.after.reason)).toEqual(unsupported.map(() => 'ambiguous_dependent'))
    expect(requests.filter(request => /issue\/9\d(?:\/|$)/.test(request))).toEqual([])
    expect(fields.status.name).toBe('Queued')
  })

  it.each(['Done', 'Canceled'])('defers unsupported native and PR waits until %s', async terminal => {
    const { db, handler, burst, wakes, requests } = setup()
    const fields = { ...db['102'].fields, issuetype: { id: '10109', name: 'Bug' } }
    db['102'].fields = { ...fields, customfield_11005: 'Done' }
    db['103'] = { id: '103', key: 'PROJ-103', fields: {
      ...fields, customfield_11003: null, customfield_11004: null, customfield_11005: null,
      issuelinks: [{ id: '1', type: { id: blocksLinkTypeId, name: 'Blocks', inward: 'is blocked by' },
        inwardIssue: { id: '101', key: 'PROJ-101' } }],
    } }
    db['101'].fields.parent = null
    for (const status of ['Ready for Review', 'Waiting for Prod Release', 'Verify in Prod', terminal]) {
      db['101'].fields.status = { name: status }
      await handler.evaluateAndHandle({ ...burst, lastEventId: status, toStatus: status })
      const dependents = wakes.filter(wake => wake.change.after.reason === 'ambiguous_dependent')
      expect(dependents.map(wake => wake.change.after.key)).toEqual(status === terminal ? ['PROJ-102', 'PROJ-103'] : [])
    }
    expect(requests.filter(request => /issue\/10[23](?:\/|$)/.test(request))).toEqual([])
  })

  it('executes setTendLabel, closeTendEpic, and Resolve Wait through JiraWork provenance and receipts without touching Flag', async () => {
    const { handler, jiraWork, db, burst, wakes, rejections, requests, transitionMetadata } = setup()
    rejections.set('POST issue/50/transitions', 429)
    await expect(handler.evaluateAndHandle(burst)).rejects.toThrow('429')
    const res = await handler.evaluateAndHandle(burst)
    expect(db['50'].fields.status.name).toBe('Done')
    expect(transitionMetadata.get('50')).toEqual({ type: 'tinstar.caller', extraData: { caller: 'Tin Star Tend' } })
    expect(db['50'].comments[0].body.content[0].content[0].text).toContain('PROJ-101 (Done)')
    expect(db['102'].fields.status.name).toBe('Queued')
    expect(db['102'].fields.customfield_11003).toBeNull()
    expect(db['102'].fields[flaggedField]).toBeNull()
    expect(res.actions.map(a => `${a.action}:${a.key}`)).toEqual(['close_epic:PROJ-50', 'resolve_wait:PROJ-102'])
    expect(wakes).toHaveLength(0)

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
        labels: ['keep-other-label'],
        [flaggedField]: [{ value: 'Impediment' }],
      },
    }
    const edit = { ...makeBurst(makeIssue({ issueId: '103', key: 'PROJ-103' }), null, 'Waiting For', 'evt-wait-103'), toStatus: null }
    rejections.set('PUT issue/103', 403)
    expect((await handler.evaluateAndHandle({ ...edit, lastEventId: 'forbidden' })).actions).toEqual([])
    expect(db['103'].fields.labels).toEqual(['keep-other-label'])
    expect(db['103'].fields[flaggedField]).toEqual([{ value: 'Impediment' }])
    rejections.set('PUT issue/103', 429)
    await expect(handler.evaluateAndHandle(edit)).rejects.toThrow('429')
    const labelRes = await handler.evaluateAndHandle(edit)
    expect(db['103'].fields.labels).toEqual(['keep-other-label', 'missing-unblock-condition'])
    expect(db['103'].fields[flaggedField]).toEqual([{ value: 'Impediment' }])
    expect(labelRes.actions).toEqual([
      expect.objectContaining({ action: 'add_label', key: 'PROJ-103' }),
      expect.objectContaining({ action: 'emit_wake', key: 'PROJ-103', detail: expect.stringContaining('missing_unblock_condition') }),
    ])
    expect(wakes.map(w => w.change.after)).toMatchObject([
      { key: 'PROJ-103', reason: 'missing_unblock_condition' },
    ])
    db['103'].fields.customfield_11005 = jiraText('Ready')
    await handler.evaluateAndHandle({ ...edit, lastEventId: 'edit-filled' })
    expect(db['103'].fields.labels).toEqual(['keep-other-label'])
    // Existing yellow Flag was never touched by adding or removing the validation label
    expect(db['103'].fields[flaggedField]).toEqual([{ value: 'Impediment' }])
    expect(wakes).toHaveLength(1)
    expect(requests.some(r => r.includes(flaggedField))).toBe(false)
    const retryClear = () => jiraWork.clearWaitForTend(makeIssue({ issueId: '103' }).cardId,
      'retry-clear-blocker', { clearBlocker: true }, 'test')
    rejections.set('PUT issue/103', 429)
    expect(await retryClear()).toMatchObject({ outcome: 'not-saved', code: 'jira-unavailable' })
    expect((await retryClear()).outcome).toBe('saved')
    expect(db['103'].fields[flaggedField]).toEqual([{ value: 'Impediment' }])
    db['102'].fields.status = { name: 'Waiting For' }
    const resolve = (operation_id: string) => jiraWork.transition({
      card_id: makeIssue({ issueId: '102' }).cardId, operation_id, verb: 'Resolve Wait', to: 'Queued', evidence: 'Dependency completed',
    }, 'test', undefined, false, undefined, makeConfig().transitions.resolveWait)
    rejections.set('POST issue/102/transitions', 400)
    expect(await resolve('invalid-transition')).toMatchObject({ outcome: 'not-saved', code: 'invalid-work' })
    rejections.set('POST issue/102/transitions', 429)
    expect(await resolve('retry-transition')).toMatchObject({ outcome: 'not-saved', code: 'jira-unavailable' })
    expect((await resolve('retry-transition')).outcome).toBe('saved')
    db['103'].fields.project = { id: '99999', key: 'OTHER' }
    expect((await handler.evaluateAndHandle(edit)).dropped).toBe('non_project')
    expect((await handler.evaluateAndHandle({ ...edit, issueId: '404' })).dropped).toBe('non_project')
  })

  it.each([undefined, 'malformed'])('leaves wait fields intact when Flag is unreadable (%s)', async value => {
    const { db, handler, burst, wakes, requests } = setup()
    db['101'].fields.parent = null
    if (value === undefined) delete db['102'].fields[flaggedField]
    else db['102'].fields[flaggedField] = value
    await handler.evaluateAndHandle(burst)
    expect(requests.some(r => r.startsWith('PUT ') || r.startsWith('POST issue/102'))).toBe(false)
    expect(wakes.map(w => w.change.after)).toMatchObject([
      { key: 'PROJ-102', reason: 'ambiguous_dependent', detail: expect.stringContaining('Flag') },
    ])
  })

  it.each([408, 503, new Error('connection lost')])('confirms applied label changes after a lost PUT response (%s)', async failure => {
    const { handler, db, requests, wakes } = setup([], failure)
    const edit = { ...makeBurst(makeIssue({ issueId: '102', key: 'PROJ-102' }), null, 'Waiting For'), toStatus: null }
    for (const present of [true, false]) {
      db['102'].fields.customfield_11005 = present ? null : jiraText('Ready')
      const event = { ...edit, lastEventId: present ? 'blank' : 'filled' }
      await expect(handler.evaluateAndHandle(event)).rejects.toThrow()
      expect(db['102'].fields.labels.includes('missing-unblock-condition')).toBe(present)
      const replay = await handler.evaluateAndHandle(event)
      expect(replay.actions.map(action => action.action)).toEqual(present ? ['add_label', 'emit_wake'] : ['remove_label'])
      expect((await handler.evaluateAndHandle({ ...event, lastEventId: 'fresh-' + event.lastEventId })).actions).toEqual([])
    }
    expect(requests.filter(r => r === 'PUT issue/102')).toHaveLength(2)
    expect(wakes.map(wake => wake.change.after.reason)).toEqual(['missing_unblock_condition'])
  })

  it('retries a failed label wake with the same ID without rewriting or waking for a fresh event', async () => {
    const { jiraWork, db, requests } = setup()
    db['102'].fields.customfield_11005 = null
    const publishWake = vi.fn<(wake: TendWakeFact) => Promise<void>>().mockResolvedValue(undefined).mockRejectedValueOnce(new Error('publish failed'))
    const handler = new TswTendHandler({ recordReviewArrival: () => {}, jira: jiraWork, config: makeConfig({ dryRun: false }), publishWake })
    const edit = { ...makeBurst(makeIssue({ issueId: '102', key: 'PROJ-102' }), null, 'Waiting For'), toStatus: null }
    await expect(handler.evaluateAndHandle(edit)).rejects.toThrow('publish failed')
    await handler.evaluateAndHandle(edit)
    await handler.evaluateAndHandle({ ...edit, lastEventId: 'fresh' })
    expect(requests.filter(r => r.startsWith('PUT issue/102'))).toHaveLength(1)
    expect(publishWake).toHaveBeenCalledTimes(2)
    expect(publishWake.mock.calls[1]![0].event_id).toBe(publishWake.mock.calls[0]![0].event_id)
  })

  it('keeps a flagged dependent held in JiraWork integration even after Unblocks When is filled, and never writes Flag', async () => {
    const { db, handler, burst, wakes, requests } = setup()
    db['101'].fields.parent = null
    db['102'].fields[flaggedField] = [{ value: 'Impediment' }]
    db['102'].fields.customfield_11005 = jiraText('Wait until merged')
    await handler.evaluateAndHandle(burst)

    expect(db['102'].fields.status.name).toBe('Waiting For')
    expect(db['102'].fields[flaggedField]).toEqual([{ value: 'Impediment' }])
    expect(requests.some(r => r.startsWith('PUT ') || r.startsWith('POST issue/102'))).toBe(false)
    expect(wakes.map(w => w.change.after)).toMatchObject([
      { key: 'PROJ-102', related_key: 'PROJ-101', reason: 'held_dependent', detail: expect.stringContaining('Flag') },
    ])
  })

  it.each([
    {
      type: 'doc', version: 1,
      content: [
        ...jiraText('Instructions: Run the import.\nSuccess criteria:').content,
        { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Notes (PM only)' }] },
        ...jiraText('Contact the PM.').content,
      ],
    },
    'Instructions: Run the import.\nSuccess criteria:\n## Notes (PM only)!\nContact the PM.',
    'Instructions: Run the import.\nSuccess criteria:\nNotes (PM only)\nContact the PM.',
    'Instructions: Run the import.\nSuccess criteria:\nWhat happens next?\n---\nContact the PM.',
    'Instructions:\nNotes (PM only)!\n===\nContact the PM.\nSuccess criteria: Ten rows appear.',
    'Investigate the import.',
    'Success criteria: ten rows appear.',
    'Instructions: Investigate the import. Success criteria: TBD',
    'Instructions: TBD. Success criteria: All ten rows appear.',
    'Instructions: Run import. Success criteria: missing',
    'Instructions: None. Success criteria: Ten rows appear.',
    'Instructions: Run import. Success criteria: N/A',
    'Instructions\nSuccess criteria: Ten rows appear.',
    'Instructions: Run import. Success criteria: Not provided.',
    'Instructions: Not yet defined. Success criteria: Ten rows appear.',
    'Instructions: Run import. Success criteria: [missing]',
    'Context: monthly import.\nInstructions:\nSuccess criteria: Ten rows appear.',
    'Instructions: Run import. Success criteria: None yet.',
    'Context: The monthly import runs at midnight.\nSuccess criteria: All ten rows appear.',
    'Instructions: Run the import.\nSuccess criteria:\nNotes: Contact the PM.',
    'Instructions: Run the import.\nSuccess criteria:\nNotes\nContact the PM.',
    'Instructions: Run the import.\nSuccess criteria: Pending.',
    'Instructions\nAdditional information\nContact the PM.\nSuccess criteria: Ten rows appear.',
    'Instructions: Run the import.\nSuccess criteria: To be determined.',
    'Instructions: Run the import.\nSuccess criteria: No success criteria supplied.',
  ])('defers incomplete work to PM before writing Jira: %s', async description => {
    const { db, handler, burst, requests, wakes } = setup()
    db['101'].fields.parent = null
    db['102'].fields.description = typeof description === 'string' ? jiraText(description) : description
    await handler.evaluateAndHandle(burst)

    expect(db['102'].fields.status.name).toBe('Waiting For')
    expect(requests.filter(r => !r.startsWith('GET ') && r.includes('issue/102'))).toEqual([])
    expect(wakes.map(w => w.change.after)).toMatchObject([
      { key: 'PROJ-102', reason: 'ambiguous_dependent', detail: expect.stringContaining('instructions or success criteria') },
    ])
  })

  it.each([
    'Instructions: Run the import.\nSuccess criteria: All ten rows appear.',
    '## Instructions\nRun the import.\n## Success criteria\nAll ten rows appear.',
    'Instructions\nRun the import.\nSuccess criteria\nAll ten rows appear.\nNotes\nContact the PM.',
    'Instructions\n===\nRun the import.\nSuccess criteria\n---\nAll ten rows appear.\nWhat happens next?\n---\nContact the PM.',
    'Run the import. Verify all ten rows appear.',
    'Run the import. Success means all ten rows appear.',
  ])('queues complete work: %s', async description => {
    const { db, handler, burst } = setup()
    db['101'].fields.parent = null
    db['102'].fields.description = jiraText(description)
    await handler.evaluateAndHandle(burst)

    expect(db['102'].fields.status.name).toBe('Queued')
  })

  it('defers restricted comments to PM without disclosing their contents', async () => {
    const { db, jiraWork, burst, requests, wakes } = setup()
    db['101'].fields.parent = null
    db['102'].comments = [{ body: jiraText('Park this card.'), visibility: { type: 'role', value: 'Managers' } }]
    const handler = new TswTendHandler({
      recordReviewArrival: () => {},
      jira: jiraWork,
      config: makeConfig({ dryRun: false, holdPhrases: ['park'] }),
      publishWake: async wake => { wakes.push(wake) },
    })
    await handler.evaluateAndHandle(burst)

    expect(db['102'].fields.status.name).toBe('Waiting For')
    expect(requests.filter(r => !r.startsWith('GET ') && r.includes('issue/102'))).toEqual([])
    expect(wakes.map(w => w.change.after)).toMatchObject([
      { key: 'PROJ-102', reason: 'ambiguous_dependent', detail: 'Cannot check restricted Jira comments for hold phrases' },
    ])
    expect(JSON.stringify(wakes)).not.toContain('Park this card.')
  })

  it('reads Relates target status, blank Event check-in, and comments through JiraWork for hold checks', async () => {
    const { db, jiraWork, burst, requests } = setup()
    db['101'].fields.parent = null
    // Card 102 has a comment matching holdPhrases
    db['102'].comments = [{ body: jiraText('Hold note: park until review.') }]
    // Card 103 is an Event wait with no duedate
    db['103'] = {
      ...db['102'],
      id: '103',
      key: 'PROJ-103',
      fields: {
        ...db['102'].fields,
        duedate: null,
        customfield_11004: 'PROJ-101',
        customfield_11005: jiraText('Done'),
      },
      comments: [],
    }
    // Card 104 has an open Relates link
    db['104'] = {
      ...db['102'],
      id: '104',
      key: 'PROJ-104',
      fields: {
        ...db['102'].fields,
        customfield_11004: 'PROJ-101',
        customfield_11005: jiraText('Done'),
        issuelinks: [{
          id: '7001',
          type: { id: '10001', name: 'Relates', inward: 'relates to', outward: 'relates to' },
          outwardIssue: { id: '105', key: 'PROJ-105', fields: { status: { name: 'In Progress' } } },
        }],
      },
      comments: [],
    }

    const wakes: TendWakeFact[] = []
    const handler = new TswTendHandler({
      recordReviewArrival: () => {},
      jira: jiraWork,
      config: makeConfig({ dryRun: false, holdPhrases: ['park'] }),
      publishWake: async wake => { wakes.push(wake) },
    })
    await handler.evaluateAndHandle(burst)

    expect(requests.some(r => r.startsWith('PUT ') || r.startsWith('POST issue/102') || r.startsWith('POST issue/103') || r.startsWith('POST issue/104'))).toBe(false)
    // Only 102 needed comment readback because 103 and 104 were already held before reading comments
    expect(requests).toContain('GET issue/102/comment')
    expect(requests).not.toContain('GET issue/103/comment')
    expect(requests).not.toContain('GET issue/104/comment')
    expect(wakes.map(w => w.change.after)).toMatchObject([
      { key: 'PROJ-102', reason: 'held_dependent', detail: 'Hold phrase "park" found in comment' },
      { key: 'PROJ-103', reason: 'held_dependent', detail: 'Event wait has no check-in date' },
      { key: 'PROJ-104', reason: 'held_dependent', detail: 'Open Relates link to PROJ-105 (In Progress)' },
    ])
  })

  it('surfaces a labelled Waiting For JiraWork card in ReconciliationSources operationalExceptions', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tsw-tend-exc-'))
    tempDirs.push(dir)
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
    const waitingIssue = {
      id: '102',
      key: 'PROJ-102',
      fields: {
        project: { id: projectId, key: projectKey },
        issuetype: { id: '10100', name: 'Task' },
        status: { name: 'Waiting For' },
        summary: 'Waiting card without unblock condition',
        updated: '2026-12-19T12:00:00.000Z',
        duedate: '2026-12-25',
        labels: ['missing-unblock-condition'],
        customfield_11001: { value: 'team-alpha' },
        customfield_11002: jiraText(''),
        customfield_11003: { value: 'Event' },
        customfield_11004: 'external-wait',
        customfield_11005: null,
      },
      properties: {},
    }
    const cleanIssue = {
      ...waitingIssue,
      id: '103',
      key: 'PROJ-103',
      fields: {
        ...waitingIssue.fields,
        summary: 'Waiting card with unblock condition',
        labels: ['unrelated-label'],
        customfield_11005: jiraText('Condition is filled'),
      },
    }
    const fetcher: typeof fetch = async (input, init) => {
      const url = new URL(String(input))
      const path = url.pathname.replace(`/ex/jira/${cloudId}/rest/api/3/`, '')
      const jsonRes = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } })
      if (path === 'mypermissions') {
        const requested = (url.searchParams.get('permissions') ?? '').split(',').filter(Boolean)
        return jsonRes({ permissions: Object.fromEntries(requested.map(key => [key, { havePermission: true }])) })
      }
      if (path === 'search/jql' && (init?.method ?? 'GET') === 'POST') {
        const body = JSON.parse(String(init?.body))
        if (String(body.jql).includes('issuetype IN')) {
          return jsonRes({ issues: [waitingIssue, cleanIssue], isLast: true })
        }
        return jsonRes({ issues: [], isLast: true })
      }
      return jsonRes({}, 404)
    }
    const sources = new ReconciliationSources(
      { fleet: [], jiraWork: jiraConfig, tswTend: makeConfig(), warnings: [] },
      fetcher,
      undefined,
      dir,
    )
    const queue = await sources.queue(undefined, undefined, true, 'read', 'summary')
    expect(queue.operationalExceptions).toEqual([
      {
        cardId: `jira:example.atlassian.net:${projectId}:102`,
        title: 'Waiting card without unblock condition',
        state: 'missing_unblock_condition',
        reasons: ['Waiting For card is missing Unblocks When (label: missing-unblock-condition)'],
        sources: [],
      },
    ])
  })
})
