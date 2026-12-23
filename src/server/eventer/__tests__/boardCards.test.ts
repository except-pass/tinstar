import { afterEach, describe, expect, it, vi } from 'vitest'
import { createRequire } from 'node:module'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync as SqliteDatabase } from 'node:sqlite'
import { eventerDeltaSchema, eventerSnapshotSchema } from '../../../shared/eventer'
import { log } from '../../logger'
import { ReconciliationSources } from '../../reconciliation'
import { JiraWork } from '../../reconciliation/jiraWork'
import { NotionApi } from '../../reconciliation/notionApi'
import { CachedObservation, type Observation } from '../../reconciliation/observation'
import { WorkReader, type WorkCard, type WorkData } from '../../reconciliation/workReader'
import { boardObservationToSync } from '../boardCards'
import { EventerService } from '../service'
import { EventerStore } from '../store'

const req = createRequire(import.meta.url)
const { DatabaseSync } = req('node:sqlite') as typeof import('node:sqlite')

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const T0 = Date.parse('2026-10-15T14:00:00Z')
const iso = (ms: number) => new Date(ms).toISOString()

function makeJiraWorkCard(overrides: {
  issueId?: string
  key?: string
  title?: string
  status?: string
  project?: string
  waitType?: 'Actor' | 'Event' | 'Work' | null
  waitId?: string | null
  waitText?: string | null
  owner?: string | null
  nextCheckIn?: string | null
  archived?: boolean
} = {}): WorkCard {
  const issueId = overrides.issueId ?? '90101'
  const key = overrides.key ?? `DEMO-${issueId.slice(-3)}`
  const status = overrides.status ?? 'Waiting For'
  const waitType = overrides.waitType === undefined ? 'Event' : overrides.waitType
  const waitId = overrides.waitId === undefined ? 'acme-iot/field-controller#412' : overrides.waitId
  const waitText = overrides.waitText === undefined ? 'PR #412 merges into main' : overrides.waitText
  const owner = overrides.owner === undefined ? 'mate-alpha' : overrides.owner
  const nextCheckIn = overrides.nextCheckIn === undefined ? '2026-10-16T14:00:00Z' : overrides.nextCheckIn

  return {
    id: `jira:demo.atlassian.invalid:10001:${issueId}`,
    url: `https://demo.atlassian.invalid/browse/${key}`,
    last_edited_time: iso(T0),
    archived: overrides.archived ?? false,
    in_trash: false,
    source: {
      provider: 'jira',
      instanceId: 'https://demo.atlassian.invalid',
      collectionId: '10001',
      itemId: issueId,
      displayKey: key,
      synthetic: false,
    },
    properties: {
      Name: { id: 'summary', type: 'title', value: overrides.title ?? `Task ${key}`, hasMore: false },
      Status: { id: 'status', type: 'status', value: status, hasMore: false },
      Project: { id: 'project', type: 'select', value: overrides.project ?? 'Field Controller', hasMore: false },
      Owner: { id: 'owner', type: 'select', value: owner, hasMore: false },
      'Waiting For': { id: 'wait', type: 'rich_text', value: waitText, hasMore: false },
      'Waiting For Type': { id: 'wait_type', type: 'select', value: waitType, hasMore: false },
      'Waiting For ID': { id: 'wait_id', type: 'rich_text', value: waitId, hasMore: false },
      'Next check-in': {
        id: 'next_check_in',
        type: 'date',
        value: nextCheckIn ? { start: nextCheckIn, end: null, time_zone: null } : null,
        hasMore: false,
      },
    },
  }
}

function makeBoardObservation(
  cards: WorkCard[],
  opts: {
    status?: Observation<WorkData>['status']
    coverage?: Observation<WorkData>['coverage']
    hasMore?: boolean
    observedAt?: string | null
    expiresAt?: string | null
    error?: string | null
    withSources?: boolean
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
        scope: 'Configured Jira work project',
      }
  return {
    status,
    coverage,
    observedAt,
    attemptedAt: iso(T0),
    expiresAt,
    error,
    data,
    ...(opts.withSources
      ? {
          sources: [
            {
              source: 'jira',
              status,
              coverage,
              observedAt,
              attemptedAt: iso(T0),
              expiresAt,
              error,
              hasMore,
            },
          ],
        }
      : {}),
  }
}

function makeService(dir: string, now = () => T0) {
  return new EventerService({
    dbPath: join(dir, 'eventer.sqlite'),
    requireWaitRegistration: false,
    retention: { maxEvents: 100, maxDeltas: 500, maxAgeMs: 86_400_000, processedRetentionMs: 86_400_000, closedWatchRetentionMs: 86_400_000 },
    targets: [],
    delivery: { maxAttempts: 3, initialBackoffMs: 100, maxBackoffMs: 1000, timeoutMs: 1000 },
  }, { configRoot: dir, now })
}

const afterPublish = () => new Promise<void>(resolve => setImmediate(resolve))

const jiraConfig = {
  mode: 'work', url: 'https://sample.atlassian.net', cloudId: '5bac40b8-c168-4931-90d1-2c8dfe15c6ea',
  projectId: '10001', token: 'fixture', issueTypes: { Task: '10100', Epic: '10101' },
  fields: { owner: 'customfield_11001', decisions: 'customfield_11002', blockerType: 'customfield_11003',
    blockerTarget: 'customfield_11004', blockerCondition: 'customfield_11005' }, blocksLinkTypeId: '10000',
} as const

describe('Eventer board refresh', () => {
  function setup(enabled = true, project = true) {
    vi.useFakeTimers({ now: T0 })
    const dir = mkdtempSync(join(tmpdir(), 'eventer-refresh-'))
    dirs.push(dir)
    const service = makeService(dir, Date.now)
    const fetcher = vi.fn(async () => Response.json({ issues: [], isLast: true }))
    const sources = new ReconciliationSources({
      fleet: [], warnings: [], eventer: enabled ? service.config : undefined,
      jiraWork: project ? jiraConfig : undefined,
    }, fetcher, undefined, dir)
    sources.onBoardObservation = obs => service.syncBoardObservation(obs)
    const stop = sources.startEventerBoardRefresh()
    const board = () => service.store.getSnapshot().coverage.sources.find(s => s.source_id === 'board:jira')
    return { fetcher, board, stop, service }
  }

  afterEach(() => vi.useRealTimers())

  it('keeps an idle board fresh for ten minutes using the shared cache and stops polling', async () => {
    const { fetcher, board, stop, service } = setup()
    await vi.advanceTimersByTimeAsync(1000)
    expect(board()?.health).toBe('ok')
    for (let tick = 0; tick < 20; tick++) {
      await vi.advanceTimersByTimeAsync(30_000)
      expect(board()?.health).toBe('ok')
    }
    expect(fetcher).toHaveBeenCalledTimes(11)
    stop?.()
    service.stop()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(fetcher).toHaveBeenCalledTimes(11)
  })

  it('reports a failed Jira read until automatic recovery', async () => {
    const { fetcher, board, stop, service } = setup()
    await vi.advanceTimersByTimeAsync(1000)
    fetcher.mockRejectedValueOnce(new Error('offline'))
    await vi.advanceTimersByTimeAsync(60_000)
    expect(board()).toMatchObject({ health: 'stale', reason: expect.stringContaining('Jira') })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(board()?.health).toBe('ok')
    stop?.()
    service.stop()
  })

  it.each([[false, true], [true, false]])('skips polling with enabled=%s and project=%s', async (enabled, project) => {
    const { fetcher, stop, service } = setup(enabled, project)
    await vi.advanceTimersByTimeAsync(120_000)
    expect(stop).toBeUndefined()
    expect(fetcher).not.toHaveBeenCalled()
    service.stop()
  })
})

describe('EventerStore waiting cards sync & freshness', () => {
  it.each([
    { status: 401, ended: 0 },
    { status: 403, ended: 0 },
    { status: 404, ended: 0 },
    { status: 200, ended: 0 },
    { status: 401, ended: 1 },
    { status: 403, ended: 2 },
    { status: 404, ended: 1 },
    { status: 200, ended: 2 },
  ])('removes inaccessible Jira cards after restart (HTTP $status, $ended ended)', async ({ status, ended }) => {
    const dir = mkdtempSync(join(tmpdir(), 'eventer-access-'))
    dirs.push(dir)
    const service = makeService(dir)
    const jira = new JiraWork(jiraConfig, dir, async () => Response.json({ id: '90101', fields: { project: { id: '10002' } } }, { status }))
    const reader = new WorkReader(undefined, new NotionApi(fetch), undefined, jira)
    const cards = ['90101', '90102'].map(issueId => ({
      ...makeJiraWorkCard({ issueId }), id: `jira:sample.atlassian.net:10001:${issueId}`,
    }))
    const unrelated = { ...makeJiraWorkCard(), id: 'jira:sample.atlassian.net:100010:90101' }
    service.syncBoardObservation(makeBoardObservation([...cards, unrelated], { withSources: true }))
    service.syncBoardObservation(makeBoardObservation(cards.slice(ended), { withSources: true }))
    reader.onBoardObservation = (obs, removed) => service.syncBoardObservation(obs, removed)
    expect(service.store.getSnapshot().cards.map(card => card.freshness)).toEqual(cards.slice(ended).map(() => 'stale'))
    const removedIds: string[] = []
    service.store.subscribeDeltas(delta => {
      for (const change of delta.changes) if (change.kind === 'card_removed') removedIds.push(change.card_id)
    })
    await expect(jira.readCard(cards[0]!.id)).rejects.toThrow()
    const denied = status === 401 || status === 403
    const remaining = denied || ended === 2 ? [] : [cards[1]!.id]
    expect(removedIds.sort()).toEqual(cards.slice(0, denied ? 2 : 1).map(card => card.id))
    expect(service.store.getSnapshot().cards.map(card => card.card_id)).toEqual(remaining)
    service.stop()
    const reopened = makeService(dir)
    expect(reopened.store.getSnapshot().cards.map(card => card.card_id)).toEqual(remaining)
    const replay = reopened.store.getDeltasAfter('ev:seq:0')
    expect(replay.ok).toBe(true)
    if (replay.ok) {
      const replayed = replay.deltas.flatMap(delta => delta.changes.flatMap(change =>
        change.kind === 'card_wait_changed' ? [change.card.card_id] : []))
      expect(replayed.some(id => removedIds.includes(id))).toBe(false)
      expect(replayed).toContain(unrelated.id)
    }
    reopened.stop()
  })

  it('sends an explicit eviction even when no card or replay remains', () => {
    const dir = mkdtempSync(join(tmpdir(), 'eventer-evicted-'))
    dirs.push(dir)
    const service = makeService(dir)
    const cardId = 'jira:sample.atlassian.net:10001:90101'
    const changes: unknown[] = []
    service.store.subscribeDeltas(delta => changes.push(...delta.changes))
    service.store.removeJiraCards({ cardId })
    expect(changes).toEqual([{ kind: 'card_removed', card_id: cardId }])
    service.stop()
  })

  it.each(['jira', undefined] as const)('separates board health from %s event absence and journal coverage', family => {
    const dir = mkdtempSync(join(tmpdir(), 'eventer-coverage-'))
    dirs.push(dir)
    const service = makeService(dir)
    const { store } = service
    service.syncBoardObservation(makeBoardObservation([], { withSources: true }))
    const arm = (operation_id: string, now: number) => store.registerWatch({
      operation_id, label: 'Missing event',
      condition: { type: 'missing_expected_event', family, event_type: 'heartbeat', filters: [],
        window_ms: 10000, deadline_at: iso(now + 10000), require_complete_coverage: true },
      lifetime: { kind: 'once' },
      action: { kind: 'wake_me', target_id: 'target:mate:mate-alpha', message: 'Missing heartbeat' },
      caller: { id: 'mate-alpha', kind: 'mate', verification: 'proven' },
      target: { recipient: { target_id: 'target:mate:mate-alpha', kind: 'mate', mate: 'mate-alpha',
        home: '/tmp/mate-alpha', display_name: 'mate-alpha' } },
    }, now)
    arm('board-only', T0)
    expect(store.processTicks(T0 + 10000).deliveries).toHaveLength(0)
    store.syncJournalAccounting([{
      source_id: 'jira:events', family: 'jira', provider: 'jira', health: 'ok', reason: null,
      last_observed_at: iso(T0), last_success_at: iso(T0), fresh_until: iso(T0 + 200000),
      journal_accounting: { from_position: 0, journal_position: 0, forwarded: 0, not_selected: 0, restricted: 0 },
    }], 0, T0 + 110000)
    arm('with-stream', T0 + 110000)
    expect(store.processTicks(T0 + 120000).deliveries).toHaveLength(1)
    const coverage = store.getCoverageSummary(T0 + 120000)
    expect(coverage.sources.find(source => source.source_id === 'board:jira')).toMatchObject({ health: 'stale', journal_accounting: null })
    expect(coverage.gaps).toEqual([])
    arm('with-board-gap', T0 + 130000)
    store.recordCoverageGap({
      gap_id: 'gap:source:board:jira', source_id: 'board:jira', reason: 'source_stale',
      expected_count: null, accounted_count: null, missing_count: null, from_cursor: null, to_cursor: null,
      detected_at: iso(T0 + 135000), detail: 'Board expired',
    }, T0 + 135000)
    expect(store.processTicks(T0 + 140000).deliveries).toHaveLength(1)
    service.stop()
  })

  it('ages each source before deciding whether missing cards may be removed', () => {
    const dir = mkdtempSync(join(tmpdir(), 'eventer-expiry-'))
    dirs.push(dir)
    const service = makeService(dir)
    service.syncBoardObservation(makeBoardObservation([makeJiraWorkCard(), makeJiraWorkCard({ issueId: '90102' })], { withSources: true }))
    const next = makeBoardObservation([makeJiraWorkCard()], { withSources: true })
    next.sources!.push({ ...next.sources![0]!, source: 'notion' })
    next.sources![0]!.expiresAt = iso(T0)
    service.syncBoardObservation(next)
    const snapshot = service.store.getSnapshot()
    expect(snapshot.cards.map(card => card.freshness)).toEqual(['stale', 'stale'])
    expect(snapshot.coverage.sources.find(source => source.source_id === 'board:notion')?.health).toBe('ok')
    service.stop()
  })

  it('keeps a cached board query usable when collecting the page observation fails', async () => {
    const reader = new WorkReader(undefined, new NotionApi(fetch))
    const result = await reader.query()
    const observer = vi.fn()
    reader.onBoardObservation = observer
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {})
    const peek = vi.spyOn(CachedObservation.prototype, 'peek').mockImplementationOnce(() => { throw new Error('cache unavailable') })
    try {
      expect(await reader.query()).toEqual(result)
      await afterPublish()
      expect(warn).toHaveBeenCalledTimes(1)
      expect(observer).toHaveBeenCalledTimes(1)
    } finally {
      peek.mockRestore()
      warn.mockRestore()
    }
  })

  it('defers failing observers until after reads and confirmations and warns once per failure', async () => {
    const reader = new WorkReader(undefined, new NotionApi(fetch))
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {})
    try {
      const observer = vi.fn(() => { throw new Error('busy') })
      reader.onBoardObservation = observer
      expect(warn).toHaveBeenCalledTimes(1)
      await reader.query()
      reader.confirm(makeJiraWorkCard())
      expect(observer).toHaveBeenCalledTimes(1)
      await afterPublish()
      expect(observer).toHaveBeenCalledTimes(3)
      expect(warn).toHaveBeenCalledTimes(3)
      reader.onBoardObservation = async () => { throw new Error('rejected') }
      await reader.workerLinkQuery(Promise.resolve([]))
      await afterPublish()
      expect(warn).toHaveBeenCalledTimes(5)
    } finally { warn.mockRestore() }
  })

  it('fills snapshot.cards from waiting board cards, marks unwired vs wired, and redacts credentials', () => {
    const dir = mkdtempSync(join(tmpdir(), 'eventer-cards-'))
    dirs.push(dir)
    const dbPath = join(dir, 'eventer.sqlite')
    let now = T0
    const store = new EventerStore({ dbPath, now: () => now })

    store.registerWatch({
      operation_id: 'op-card-101',
      label: 'PR 412 merged',
      condition: { type: 'next_occurrence', family: 'github', event_type: 'pr.merged', filters: [] },
      lifetime: { kind: 'once' },
      action: { kind: 'wake_me', target_id: 'target:mate:mate-alpha', message: 'Resume DEMO-101' },
      caller: { id: 'mate-alpha', kind: 'mate', verification: 'proven' },
      target: {
        recipient: {
          target_id: 'target:mate:mate-alpha',
          kind: 'mate',
          mate: 'mate-alpha',
          home: '/tmp/mate-alpha',
          display_name: 'mate-alpha',
        },
      },
    }, now)
    const db = new DatabaseSync(dbPath) as SqliteDatabase
    db.prepare('UPDATE eventer_listeners SET card_binding_json = ? WHERE operation_id = ?').run(
      JSON.stringify({ card_id: 'jira:demo.atlassian.invalid:10001:90101', card_key: 'DEMO-101', wait_generation: 'gen-1' }),
      'op-card-101',
    )
    db.close()

    const obs = makeBoardObservation([
      makeJiraWorkCard({ issueId: '90101', key: 'DEMO-101', title: 'Controller retry', owner: 'mate-alpha' }),
      makeJiraWorkCard({
        issueId: '90102',
        key: 'DEMO-102',
        title: 'Bench calibration',
        project: 'Lab Ops',
        waitType: 'Actor',
        waitId: 'tech-north',
        waitText: 'Confirm token=secret_abcdef01234567890123 on bench',
        owner: 'mate-beta',
      }),
      makeJiraWorkCard({ issueId: '90103', key: 'DEMO-103', status: 'In Progress' }),
    ], { withSources: true })

    store.syncBoardCards(boardObservationToSync(obs, now), now)
    const snap = eventerSnapshotSchema.parse(store.getSnapshot(now))
    expect(snap.coverage.status).toBe('complete')
    expect(snap.cards).toHaveLength(2)

    const wired = snap.cards.find(c => c.card_key === 'DEMO-101')!
    expect(wired).toMatchObject({
      card_key: 'DEMO-101',
      url: 'https://demo.atlassian.invalid/browse/DEMO-101',
      project: 'Field Controller',
      status: 'Waiting For',
      wait_type: 'Event',
      owner: 'mate-alpha',
      wiring_status: 'wired',
      freshness: 'fresh',
    })
    expect(wired.listener_ids).toHaveLength(1)

    const unwired = snap.cards.find(c => c.card_key === 'DEMO-102')!
    expect(unwired).toMatchObject({
      card_key: 'DEMO-102',
      project: 'Lab Ops',
      status: 'Waiting For',
      wait_type: 'Actor',
      owner: 'mate-beta',
      wiring_status: 'unwired',
      listener_ids: [],
      freshness: 'fresh',
      waiting_on: { kind: 'person', label: 'tech-north', id: 'tech-north' },
    })
    expect(unwired.wait_text).not.toContain('secret_abcdef')
    expect(unwired.wait_text).toContain('[credential omitted]')
    store.close()
  })

  it('emits ordered card_wait_changed deltas on start, edit, stop, and avoids restart floods', () => {
    const dir = mkdtempSync(join(tmpdir(), 'eventer-cards-restart-'))
    dirs.push(dir)
    const dbPath = join(dir, 'eventer.sqlite')
    let now = T0
    let store = new EventerStore({ dbPath, now: () => now })

    const initialObs = makeBoardObservation([
      makeJiraWorkCard({ issueId: '90201', key: 'DEMO-201', waitText: 'Wait A' }),
      makeJiraWorkCard({ issueId: '90202', key: 'DEMO-202', waitText: 'Wait B' }),
    ], { withSources: true })
    const first = store.syncBoardCards(boardObservationToSync(initialObs, now), now)
    expect(first.changedCards).toBe(2)
    const seqAfterFirst = store.getSnapshot(now).snapshot_watermark.sequence

    // Close and reopen store: snapshot keeps stored cards and identical sync emits 0 deltas
    store.close()
    now += 10_000
    store = new EventerStore({ dbPath, now: () => now })
    expect(store.getSnapshot(now).cards.map(c => c.card_key)).toEqual(['DEMO-201', 'DEMO-202'])
    const unchangedObs = makeBoardObservation([
      makeJiraWorkCard({ issueId: '90201', key: 'DEMO-201', waitText: 'Wait A' }),
      makeJiraWorkCard({ issueId: '90202', key: 'DEMO-202', waitText: 'Wait B' }),
    ], { observedAt: iso(now), expiresAt: iso(now + 120_000), withSources: true })
    const noChange = store.syncBoardCards(boardObservationToSync(unchangedObs, now), now)
    expect(noChange.delta).toBeNull()
    expect(noChange.changedCards).toBe(0)
    expect(store.getSnapshot(now).snapshot_watermark.sequence).toBe(seqAfterFirst)

    // DEMO-201 changes wait, DEMO-202 stops waiting (Queued), DEMO-203 starts waiting
    now += 10_000
    const nextObs = makeBoardObservation([
      makeJiraWorkCard({ issueId: '90201', key: 'DEMO-201', waitText: 'Wait A updated' }),
      makeJiraWorkCard({ issueId: '90202', key: 'DEMO-202', status: 'Queued' }),
      makeJiraWorkCard({ issueId: '90203', key: 'DEMO-203', waitText: 'Wait C' }),
    ], { observedAt: iso(now), expiresAt: iso(now + 120_000), withSources: true })
    const diff = store.syncBoardCards(boardObservationToSync(nextObs, now), now)
    expect(diff.changedCards).toBe(3)
    expect(diff.delta?.previous_cursor).toBe(`ev:seq:${seqAfterFirst}`)
    expect(diff.delta?.sequence).toBe(seqAfterFirst + 1)

    const cardChanges = diff.delta!.changes.filter(c => c.kind === 'card_wait_changed')
    expect(cardChanges).toHaveLength(3)
    expect(cardChanges.find(c => c.card.card_key === 'DEMO-201')?.card.wait_text).toBe('Wait A updated')
    expect(cardChanges.find(c => c.card.card_key === 'DEMO-202')?.card.status).toBe('Queued')
    expect(cardChanges.find(c => c.card.card_key === 'DEMO-203')?.card.status).toBe('Waiting For')

    // Future snapshot contains only active waiting cards
    const snapAfter = store.getSnapshot(now)
    expect(snapAfter.cards.map(c => c.card_key)).toEqual(['DEMO-201', 'DEMO-203'])
    store.close()
  })

  it.each([true, false])('streams source and card changes across expiry before a tick (recovered=%s)', async recovered => {
    const dir = mkdtempSync(join(tmpdir(), 'eventer-expiry-stream-'))
    dirs.push(dir)
    let now = T0
    const service = makeService(dir, () => now)
    const server = createServer((req, res) => {
      void service.handleHttp(req, res, { authorizePulls: async () => true })
    })
    const abort = new AbortController()
    try {
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('Missing test server address')
      const base = `http://127.0.0.1:${address.port}/api/reconciliation/eventer`
      const cards = [makeJiraWorkCard()]
      const initial = makeBoardObservation(cards, { withSources: true })
      service.syncBoardObservation(initial)
      now = T0 + (recovered ? 120_200 : 119_800)
      const response = await fetch(`${base}/snapshot`)
      const snapshot = eventerSnapshotSchema.parse((await response.json()).data)
      expect(snapshot.coverage.sources[0]?.health).toBe(recovered ? 'stale' : 'ok')
      expect(snapshot.cards[0]?.freshness).toBe(recovered ? 'stale' : 'fresh')
      const { cursor, sequence } = snapshot.snapshot_watermark
      const stream = await fetch(`${base}/stream?after=${cursor}`, { signal: abort.signal })
      expect(stream.status).toBe(200)
      now = T0 + 120_400
      const next = recovered
        ? makeBoardObservation(cards, { withSources: true, observedAt: iso(now), expiresAt: iso(now + 120_000) })
        : initial
      service.syncBoardObservation(next)
      expect(service.store.getSnapshot().snapshot_watermark.sequence).toBe(sequence + 1)
      service.syncBoardObservation(next)
      service.store.processTicks(now)
      expect(service.store.getSnapshot().snapshot_watermark.sequence).toBe(sequence + 1)
      const reader = stream.body!.getReader()
      const decoder = new TextDecoder()
      let frame = ''
      while (!/data: [^\n]*\n\n/.test(frame)) {
        const { value, done } = await reader.read()
        if (done) throw new Error('Stream ended before the board delta')
        frame += decoder.decode(value, { stream: true })
      }
      const delta = eventerDeltaSchema.parse(JSON.parse(frame.split('data: ')[1]!))
      expect(delta.previous_cursor).toBe(cursor)
      expect(delta.changes).toMatchObject([
        { kind: 'source_health_changed', source: { source_id: 'board:jira', health: recovered ? 'ok' : 'stale' } },
        { kind: 'card_wait_changed', card: { card_id: cards[0]!.id, freshness: recovered ? 'fresh' : 'stale' } },
      ])
    } finally {
      abort.abort()
      server.close()
      server.closeAllConnections()
      service.stop()
    }
  })

  it('retains last known cards marked stale when board data is old, incomplete, or unavailable', () => {
    const dir = mkdtempSync(join(tmpdir(), 'eventer-cards-stale-'))
    dirs.push(dir)
    const dbPath = join(dir, 'eventer.sqlite')
    let now = T0
    const store = new EventerStore({ dbPath, now: () => now })

    const freshObs = makeBoardObservation([
      makeJiraWorkCard({ issueId: '90301', key: 'DEMO-301' }),
      makeJiraWorkCard({ issueId: '90302', key: 'DEMO-302' }),
    ], { observedAt: iso(T0), expiresAt: iso(T0 + 60_000), withSources: true })
    store.syncBoardCards(boardObservationToSync(freshObs, now), now)

    // Partial board read drops DEMO-302 from the page: DEMO-302 must be kept and marked stale, never removed
    now += 20_000
    const partialObs = makeBoardObservation([
      makeJiraWorkCard({ issueId: '90301', key: 'DEMO-301' }),
    ], {
      status: 'partial',
      coverage: 'partial',
      hasMore: true,
      observedAt: iso(now),
      expiresAt: iso(now + 60_000),
      error: 'Page 2 failed',
      withSources: true,
    })
    const partialRes = store.syncBoardCards(boardObservationToSync(partialObs, now), now)
    expect(partialRes.delta?.changes.some(c => c.kind === 'source_health_changed' && c.source.health === 'partial')).toBe(true)
    const partialSnap = store.getSnapshot(now)
    expect(partialSnap.coverage.status).toBe('partial')
    expect(partialSnap.cards).toHaveLength(2)
    expect(partialSnap.cards.every(c => c.freshness === 'stale')).toBe(true)

    // Board completely unavailable (data: null): keeps both cards marked stale
    now += 20_000
    const unavailableObs = makeBoardObservation([], {
      status: 'unknown',
      coverage: 'unknown',
      observedAt: null,
      expiresAt: null,
      error: 'Board unavailable',
      withSources: true,
    })
    store.syncBoardCards(boardObservationToSync(unavailableObs, now), now)
    const unavailableSnap = store.getSnapshot(now)
    expect(unavailableSnap.coverage.status).toBe('unknown')
    expect(unavailableSnap.coverage.sources.find(s => s.source_id === 'board:jira')?.health).toBe('unavailable')
    expect(unavailableSnap.cards).toHaveLength(2)
    expect(unavailableSnap.cards.every(c => c.freshness === 'stale')).toBe(true)

    // Board recovers -> fresh again; then expires via fresh_until on tick without extra requests
    now += 10_000
    const recoveredObs = makeBoardObservation([
      makeJiraWorkCard({ issueId: '90301', key: 'DEMO-301' }),
      makeJiraWorkCard({ issueId: '90302', key: 'DEMO-302' }),
    ], { observedAt: iso(now), expiresAt: iso(now + 30_000), withSources: true })
    store.syncBoardCards(boardObservationToSync(recoveredObs, now), now)
    expect(store.getSnapshot(now).cards.every(c => c.freshness === 'fresh')).toBe(true)

    now += 35_000
    const emitted: Array<{ changes: Array<{ kind: string }> }> = []
    store.subscribeDeltas(d => emitted.push(d))
    store.processTicks(now)
    expect(emitted).toHaveLength(1)
    expect(store.getSnapshot(now).coverage.sources.find(s => s.source_id === 'board:jira')?.health).toBe('stale')
    expect(store.getSnapshot(now).cards.every(c => c.freshness === 'stale')).toBe(true)
    store.close()
  })

  it.each([
    { workerLink: false, pilot: false },
    { workerLink: true, pilot: false },
    { workerLink: true, pilot: true },
  ])('publishes Notion reads without extra requests (workerLink=$workerLink, pilot=$pilot)', async ({ workerLink, pilot }) => {
    const dir = mkdtempSync(join(tmpdir(), 'eventer-reader-hook-'))
    dirs.push(dir)
    const service = makeService(dir)

    let fetchCount = 0
    const fetcher: typeof fetch = async (input) => {
      fetchCount++
      const url = String(input)
      if (url.endsWith('/data_sources/ds-demo')) {
        return new Response(JSON.stringify({
          object: 'data_source',
          properties: {
            Name: { id: 'name', type: 'title' },
            Status: { id: 'status', type: 'status', status: { options: [{ name: 'Waiting For' }] } },
            Owner: { id: 'owner', type: 'select', select: { options: [{ name: 'mate-alpha' }] } },
            'Waiting For': { id: 'wf', type: 'rich_text' },
            'Waiting For Type': { id: 'wft', type: 'select', select: { options: [{ name: 'Event' }] } },
            'Waiting For ID': { id: 'wfid', type: 'rich_text' },
            Area: { id: 'area', type: 'select', select: { options: [{ name: 'Firmware' }] } },
          },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      return new Response(JSON.stringify({
        results: [
          {
            object: 'page',
            id: '11111111222233334444555566667777',
            url: 'https://www.notion.so/11111111222233334444555566667777',
            last_edited_time: iso(T0),
            archived: false,
            in_trash: false,
            properties: {
              Name: { id: 'name', type: 'title', title: [{ plain_text: 'Demo waiting item' }] },
              Status: { id: 'status', type: 'status', status: { name: 'Waiting For' } },
              Owner: { id: 'owner', type: 'select', select: { name: 'mate-alpha' } },
              Area: { id: 'area', type: 'select', select: { name: 'Firmware' } },
              'Waiting For': { id: 'wf', type: 'rich_text', rich_text: [{ plain_text: 'Firmware tag pushed' }] },
              'Waiting For Type': { id: 'wft', type: 'select', select: { name: 'Event' } },
              'Waiting For ID': { id: 'wfid', type: 'rich_text', rich_text: [{ plain_text: 'repo#tag' }] },
            },
          },
        ],
        has_more: false,
        next_cursor: null,
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }

    const reader = new WorkReader({ dataSourceId: 'ds-demo', token: 'demo-token' }, new NotionApi(fetcher),
      pilot ? { url: 'https://fortresspower-jira.atlassian.net', projectId: '10638', email: 'demo', token: 'demo' } : undefined)
    reader.onBoardObservation = obs => service.syncBoardObservation(obs)
    const initial = service.store.getSnapshot().coverage
    expect(initial.status).toBe('unknown')
    expect(initial.lag_ms).toBeNull()
    expect(initial.sources).toHaveLength(pilot ? 2 : 1)
    for (const source of initial.sources) {
      expect(source).toMatchObject({ health: 'unknown', reason: 'Board coverage is unknown', last_observed_at: null })
    }
    expect(fetchCount).toBe(0)
    if (workerLink) await reader.workerLinkQuery(Promise.resolve([]))
    else await reader.query()
    await afterPublish()

    if (pilot) {
      const db = new DatabaseSync(service.store.dbPath)
      const version = () => db.prepare('PRAGMA data_version').get()
      const before = version()
      await reader.workerLinkQuery(Promise.resolve([]))
      await afterPublish()
      expect(version()).toEqual(before)
      db.close()
      expect(service.store.getCoverageSummary().sources.find(s => s.source_id === 'board:jira-pilot'))
        .toMatchObject({ health: 'unknown', last_observed_at: null })
    }
    expect(fetchCount).toBe(2) // schema + single query page; zero extra requests from Eventer
    const snap = service.store.getSnapshot(T0)
    expect(snap.cards).toHaveLength(1)
    expect(snap.cards[0]).toMatchObject({
      card_id: '11111111222233334444555566667777',
      title: 'Demo waiting item',
      project: 'Firmware',
      status: 'Waiting For',
      wait_type: 'Event',
      wait_text: 'Firmware tag pushed',
      owner: 'mate-alpha',
      wiring_status: 'unwired',
      freshness: 'fresh',
    })
    service.stop()
  })
})
