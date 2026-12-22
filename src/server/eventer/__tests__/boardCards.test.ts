import { afterEach, describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync as SqliteDatabase } from 'node:sqlite'
import { eventerSnapshotSchema } from '../../../shared/eventer'
import { NotionApi } from '../../reconciliation/notionApi'
import type { Observation } from '../../reconciliation/observation'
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

describe('EventerStore waiting cards sync & freshness', () => {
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

  it('wires WorkReader normal read cycles into EventerService without extra requests', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eventer-reader-hook-'))
    dirs.push(dir)
    const service = new EventerService({
      dbPath: join(dir, 'eventer.sqlite'),
      retention: { maxEvents: 100, maxDeltas: 500, maxAgeMs: 86_400_000, processedRetentionMs: 86_400_000, closedWatchRetentionMs: 86_400_000 },
      targets: [],
      delivery: { maxAttempts: 3, initialBackoffMs: 100, maxBackoffMs: 1000, timeoutMs: 1000 },
    }, { configRoot: dir, now: () => T0 })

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

    const reader = new WorkReader({ dataSourceId: 'ds-demo', token: 'demo-token' }, new NotionApi(fetcher))
    reader.onBoardObservation = obs => service.syncBoardObservation(obs)
    await reader.query()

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
