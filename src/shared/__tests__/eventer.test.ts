import { strictEqual } from 'node:assert'
import { chmodSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Journal } from '../../../event-publisher/journal.js'
import { restrictedComment } from '../../../event-publisher/jira.js'
import { manualStateConfig } from '../../../event-publisher/manualState.js'
import fixtureBundle from '../eventer.fixture.json'
import {
  EVENTER_CONTRACT_SCHEMA,
  eventerConditionSchema,
  eventerCoverageSummarySchema,
  eventerDeliverySchema,
  eventerHistoryEntrySchema,
  eventerHistoryResumeSchema,
  eventerLifetimeSchema,
  eventerListenerActionSchema,
  eventerListenerSchema,
  eventerPredicateFilterSchema,
  eventerReplayFixtureBundleSchema,
  eventerRetentionSchema,
  eventerStateObservationSchema,
  eventerSnapshotSchema,
  reconcileJournalAccounting,
  type EventerHistoryEntry,
  type EventerSnapshot,
  type EventerSourceHealth,
  type EventerStateObservation,
} from '../eventer'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('eventer v1 contract schemas and replay fixture', () => {
  const bundle = eventerReplayFixtureBundleSchema.parse(fixtureBundle)

  it('validates the replay fixture bundle and all five required scenarios', () => {
    expect(bundle.schema).toBe(EVENTER_CONTRACT_SCHEMA)
    const { snapshot, deltas, resume_examples } = bundle

    // Case 1: PR #412 update matches nothing, followed by its merge matching DEMO-101 -> worker target
    const prUpdate = snapshot.recent_history.find(e => e.event?.event_id === 'evt-pr-412-update')
    const prMerge = snapshot.recent_history.find(e => e.event?.event_id === 'evt-pr-412-merge')
    expect(prUpdate?.evaluation_status).toBe('complete')
    expect(prUpdate?.outcome_summary).toBe('no_match')
    expect(prUpdate?.outcomes).toEqual([])
    expect(prMerge?.outcome_summary).toBe('matched')
    expect(prMerge?.affected_card_keys).toEqual(['DEMO-101'])

    const mergeDelivery = snapshot.deliveries.find(d => d.delivery_id === 'del-demo-101')
    expect(mergeDelivery?.owner).toBe('mate-alpha')
    expect(mergeDelivery?.waiting_on).toEqual({
      kind: 'system',
      label: 'GitHub PR merge',
      id: 'acme-iot/field-controller#412',
    })
    expect(mergeDelivery?.recipient).toMatchObject({
      kind: 'worker',
      home: '/srv/example-mates/mate-alpha',
      task_id: 'demo-task-401',
      spawn_gen: 's1797900000.1001.1',
    })
    expect(mergeDelivery?.acceptance.accepted).toBe(true)
    expect(mergeDelivery?.execution.status).toBe('carried_out')

    // Case 2: Device coming online does not satisfy unrelated wait DEMO-102
    const deviceOnline = snapshot.recent_history.find(e => e.event?.event_id === 'state:gw-demo-0412:1')
    expect(deviceOnline?.kind).toBe('state')
    expect(deviceOnline?.evaluation_status).toBe('complete')
    expect(deviceOnline?.outcome_summary).toBe('no_match')
    expect(snapshot.listeners.find(l => l.listener_id === 'sub-demo-102')?.status).toBe('armed')

    // Case 3: One result satisfies DEMO-103 and leaves DEMO-104 waiting for its other condition
    const batchEvent = snapshot.recent_history.find(e => e.event?.event_id === 'evt-nightly-batch-1')
    expect(batchEvent?.outcomes).toEqual([
      expect.objectContaining({ listener_id: 'sub-demo-103', result: 'matched', card_key: 'DEMO-103' }),
      expect.objectContaining({
        listener_id: 'sub-demo-104',
        result: 'partial',
        satisfied_parts: ['nightly-pass'],
        pending_parts: ['staging-approved'],
        card_key: 'DEMO-104',
        delivery_id: null,
      }),
    ])

    // Case 4: One answer satisfies two cards (DEMO-105 and DEMO-106)
    const fwAnswer = snapshot.recent_history.find(e => e.event?.event_id === 'evt-fw-release-240')
    expect(fwAnswer?.affected_card_keys).toEqual(['DEMO-105', 'DEMO-106'])
    expect(fwAnswer?.outcomes.map(o => o.card_key)).toEqual(['DEMO-105', 'DEMO-106'])

    // Case 5: One failed destination retried without a second action, acceptance != carried out
    const retriedDelivery = snapshot.deliveries.find(d => d.delivery_id === 'del-direct-201')
    expect(retriedDelivery?.card_id).toBeNull()
    expect(retriedDelivery?.attempts).toHaveLength(2)
    expect(retriedDelivery?.attempts[0]?.outcome).toBe('failed_transient')
    expect(retriedDelivery?.attempts[1]?.outcome).toBe('accepted')
    expect(new Set(retriedDelivery?.attempts.map(a => a.action_id)).size).toBe(1)
    expect(retriedDelivery?.acceptance.accepted).toBe(true)
    expect(retriedDelivery?.execution.status).toBe('not_started')

    // Replay delta and cursor resume states
    expect(deltas[0]?.replay_side_effects).toBe(false)
    expect(deltas[0]?.changes[0]).toMatchObject({
      kind: 'event_evaluated',
      entry: { evaluation_status: 'not_evaluated', outcome_summary: 'not_evaluated' },
    })
    expect(resume_examples.map(r => r.status)).toEqual(['ok', 'history_gap', 'expired_cursor'])
  })

  it('reports unhealthy sources independently of their last checkpoint', () => {
    const { coverage, server_time } = bundle.snapshot
    const source = coverage.sources[0]!
    for (const health of ['partial', 'unknown', 'unavailable', 'stale', 'unconnected'] as const) {
      for (const journal_accounting of [source.journal_accounting, null]) {
        const sources = [{ ...source, health, journal_accounting }]
        const total = journal_accounting?.forwarded ?? 0
        const { status, gaps, accountedTotal } = reconcileJournalAccounting(sources, total, server_time)
        expect(accountedTotal).toBe(total)
        expect(status).toBe('coverage_gap')
        expect(gaps).toMatchObject([{ source_id: source.source_id, missing_count: null }])
        expect(eventerCoverageSummarySchema.safeParse({ ...coverage, sources, status, gaps }).success).toBe(true)
        expect(eventerCoverageSummarySchema.safeParse({ ...coverage, sources }).success).toBe(false)
      }
    }
    const { gaps } = reconcileJournalAccounting([source], 1, server_time)
    expect(gaps).toMatchObject([{ reason: 'over_accounted', accounted_count: 2, expected_count: 1, missing_count: null }])
    expect(eventerCoverageSummarySchema.safeParse({ ...coverage, gaps }).success).toBe(false)
    expect(eventerCoverageSummarySchema.safeParse({ ...coverage, status: 'coverage_gap' }).success).toBe(false)
  })

  it('keeps unavailable state and unevaluated outcomes distinct from known results', () => {
    const state = bundle.snapshot.current_states[0]!
    for (const freshness of ['unknown', 'missing', 'expired']) {
      expect(eventerStateObservationSchema.safeParse({ ...state, freshness, state: null }).success).toBe(true)
      expect(eventerStateObservationSchema.safeParse({ ...state, freshness, state: { online: false, count: 0 } }).success).toBe(false)
    }
    const fact = bundle.snapshot.recent_history[0]!
    const match = bundle.snapshot.recent_history[1]!
    for (const result of ['unknown', 'not_evaluated']) {
      const outcomes = [{ ...match.outcomes[0]!, result }]
      for (const entry of [fact, match]) {
        expect(eventerHistoryEntrySchema.safeParse({ ...entry, outcomes }).success).toBe(false)
      }
    }
    const gap = fixtureBundle.resume_examples[1]!.gap
    const boundary = {
      ...fact, kind: 'coverage_gap', event: null, gap,
      evaluation_status: 'partial_coverage', outcome_summary: 'coverage_gap',
    }
    expect(eventerHistoryEntrySchema.safeParse(boundary).success).toBe(true)
    for (const invalid of [
      { ...fact, evaluation_status: 'not_evaluated', outcome_summary: 'partial' },
      { ...fact, kind: 'state' }, { ...fact, event: state }, { ...fact, gap },
      { ...fact, outcome_summary: 'coverage_gap' }, { ...boundary, event: fact.event },
      { ...boundary, evaluation_status: 'complete', outcome_summary: 'no_match' },
    ]) expect(eventerHistoryEntrySchema.safeParse(invalid).success).toBe(false)
  })

  it('resumes with the delta entry and requires coherent continuation and retention bounds', () => {
    const page = bundle.resume_examples[0]!
    const change = bundle.deltas[0]!.changes[0]!
    if (page.status !== 'ok' || change.kind !== 'event_evaluated') throw new Error('Expected event replay')
    expect(page.entries).toEqual([change.entry])
    expect(page.next_cursor).toBe(change.entry.cursor)
    for (const invalid of [
      { ...page, entries: [] }, { ...page, next_cursor: null, has_more: true },
      { ...page, next_cursor: page.cursor }, { ...page, entries: [change.entry, change.entry] },
    ]) expect(eventerHistoryResumeSchema.safeParse(invalid).success).toBe(false)
    expect(eventerHistoryResumeSchema.safeParse({ ...page, entries: [], next_cursor: page.cursor }).success).toBe(true)
    for (const key of ['oldest_cursor', 'newest_cursor', 'oldest_sequence', 'newest_sequence']) {
      expect(eventerRetentionSchema.safeParse({ ...page.retention, [key]: null }).success).toBe(false)
    }
    expect(eventerRetentionSchema.safeParse({ ...page.retention, oldest_sequence: 8 }).success).toBe(false)
  })

  it('preserves retry identity, attempt order and acceptance across delivery statuses', () => {
    const delivery = bundle.snapshot.deliveries.find(d => d.attempts.length === 2)!
    const first = delivery.attempts[0]!
    const second = delivery.attempts[1]!
    for (const attempts of [
      [first, { ...second, idempotency_key: 'other-key' }],
      [first, { ...second, action_id: 'other-action' }],
      [first, { ...second, attempt: first.attempt }], [second, first],
    ]) expect(eventerDeliverySchema.safeParse({ ...delivery, attempts }).success).toBe(false)
    for (const status of ['pending', 'retrying', 'parked', 'obsolete']) {
      expect(eventerDeliverySchema.safeParse({ ...delivery, status, parked_reason: 'Unavailable' }).success).toBe(false)
    }
    const failed = { ...delivery, attempts: [first], acceptance: { accepted: false, accepted_at: null, receipt_id: null, via: null } }
    expect(eventerDeliverySchema.safeParse(failed).success).toBe(false)
    expect(eventerDeliverySchema.safeParse({ ...failed, status: 'parked' }).success).toBe(false)
    expect(eventerDeliverySchema.safeParse({ ...failed, status: 'parked', parked_reason: 'Unavailable' }).success).toBe(true)
  })

  it('validates filter operands and unique composite part IDs', () => {
    const valid = (op: string, value: unknown) => eventerPredicateFilterSchema.safeParse({ field: 'sample', op, value }).success
    for (const op of ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'contains']) expect(valid(op, [1])).toBe(false)
    for (const op of ['gt', 'gte', 'lt', 'lte']) {
      expect(valid(op, true)).toBe(false)
      expect(valid(op, 1)).toBe(true)
    }
    expect(valid('in', [1])).toBe(true)
    expect(valid('contains', 1)).toBe(false)
    expect(valid('contains', 'demo')).toBe(true)
    const part = { kind: 'event_in_window', part_id: 'demo', window_ms: 1000, filters: [] }
    for (const type of ['all_of', 'any_of']) {
      expect(eventerConditionSchema.safeParse({ type, parts: [part, part] }).success).toBe(false)
    }
  })

  it('validates all seven condition types and all four lifetimes separately', () => {
    const conditions = [
      { type: 'next_occurrence', family: 'github', event_type: 'pr.merged', filters: [{ field: 'base_branch', op: 'eq', value: 'main' }] },
      { type: 'current_state', topic: 'tinstar.state.lab.bench-north', filters: [{ field: 'online', op: 'eq', value: true }] },
      {
        type: 'all_of',
        parts: [
          { kind: 'event_in_window', part_id: 'a', window_ms: 60_000, event_type: 'ci.passed', filters: [] },
          { kind: 'current_truth', part_id: 'b', topic: 'tinstar.state.deploy.prod', filters: [{ field: 'ready', op: 'eq', value: true }] },
        ],
      },
      {
        type: 'any_of',
        parts: [
          { kind: 'event_in_window', part_id: 'a', window_ms: 60_000, event_type: 'ci.passed', filters: [] },
          { kind: 'current_truth', part_id: 'b', topic: 'tinstar.state.deploy.prod', filters: [{ field: 'override', op: 'eq', value: true }] },
        ],
      },
      { type: 'date_time', at: '2026-10-20T09:00:00-04:00', timezone: 'America/New_York', mode: 'not_before' },
      {
        type: 'missing_expected_event',
        family: 'ci',
        event_type: 'nightly.completed',
        filters: [],
        window_ms: 86_400_000,
        deadline_at: '2026-10-21T06:00:00Z',
        require_complete_coverage: true,
      },
      {
        type: 'count',
        mode: 'consecutive',
        target_count: 7,
        timezone: 'America/New_York',
        calendar_period: 'day',
        family: 'lab',
        event_type: 'round.completed',
        filters: [{ field: 'clean', op: 'eq', value: true }],
        reset_on: [{ field: 'clean', op: 'eq', value: false }],
      },
    ].map(c => (c.family === 'lab' ? { ...c, family: 'resource' } : c))

    for (const condition of conditions) {
      expect(eventerConditionSchema.parse(condition).type).toBe(condition.type)
    }

    const lifetimes = [
      { kind: 'once' },
      { kind: 'once_with_deadline', deadline_at: '2026-10-22T14:00:00Z', notify_on_timeout: true },
      { kind: 'until_date', expires_at: '2026-10-30T00:00:00Z' },
      { kind: 'until_cancelled' },
    ]
    for (const lifetime of lifetimes) {
      expect(eventerLifetimeSchema.parse(lifetime).kind).toBe(lifetime.kind)
    }
  })

  it('rejects conflating unknown/not_evaluated with no_match or acceptance with execution', () => {
    expect(() => eventerHistoryEntrySchema.parse({
      cursor: 'ev:seq:99',
      sequence: 99,
      recorded_at: '2026-10-15T14:05:00Z',
      kind: 'fact',
      event: bundle.snapshot.recent_history[0]!.event,
      evaluation_status: 'not_evaluated',
      outcome_summary: 'no_match',
      outcomes: [],
      affected_card_keys: [],
      delivery_ids: [],
      gap: null,
    })).toThrow()

    expect(() => eventerHistoryResumeSchema.parse({
      status: 'expired_cursor',
      schema: EVENTER_CONTRACT_SCHEMA,
      server_time: '2026-10-15T14:05:00Z',
      requested_cursor: 'ev:seq:1',
      retention: bundle.snapshot.retention,
      rebuild_required: false,
      reason: 'expired',
    })).toThrow()

    const badDelivery = structuredClone(bundle.snapshot.deliveries[0]!)
    badDelivery.acceptance = { accepted: false, accepted_at: null, receipt_id: null, via: null }
    expect(() => eventerDeliverySchema.parse(badDelivery)).toThrow()
  })

  it('requires message on wake_me, notify, and webhook actions, but leaves it optional on resolve_wait', () => {
    for (const kind of ['wake_me', 'notify', 'webhook'] as const) {
      expect(() => eventerListenerActionSchema.parse({ kind, target_id: 'target:mate:mate-alpha' })).toThrow()
      expect(eventerListenerActionSchema.parse({
        kind,
        target_id: 'target:mate:mate-alpha',
        message: 'Resume the demo verification check',
      }).message).toBe('Resume the demo verification check')
    }
    expect(eventerListenerActionSchema.parse({
      kind: 'resolve_wait',
      target_id: 'target:mate:mate-alpha',
    }).kind).toBe('resolve_wait')
  })

  it('requires status_reason when a listener is failed_to_arm', () => {
    const base = structuredClone(bundle.snapshot.listeners[0]!)
    base.status = 'failed_to_arm'
    expect(() => eventerListenerSchema.parse({ ...base, status_reason: null })).toThrow()
    expect(eventerListenerSchema.parse({
      ...base,
      status_reason: 'Caller identity is not authorized to wake mate-alpha',
    }).status_reason).toBe('Caller identity is not authorized to wake mate-alpha')
  })

  it('requires proven caller verification for wake_me and resolve_wait', () => {
    const wakeListener = structuredClone(bundle.snapshot.listeners[0]!)
    wakeListener.caller = { id: 'mate-alpha', kind: 'mate', verification: 'declared' }
    expect(() => eventerListenerSchema.parse(wakeListener)).toThrow()

    const resolveListener = structuredClone(bundle.snapshot.listeners.find(l => l.action.kind === 'resolve_wait')!)
    resolveListener.caller = { id: 'mate-beta', kind: 'mate', verification: 'declared' }
    expect(() => eventerListenerSchema.parse(resolveListener)).toThrow()
  })

  it('allows pending and obsolete deliveries with zero attempts, while requiring attempts for other statuses', () => {
    const pendingDelivery = {
      delivery_id: 'del-pending-1',
      action_id: 'act-pending-1',
      listener_id: 'sub-demo-102',
      listener_revision: 1,
      cause: 'match' as const,
      match_event_id: 'evt-match-pending-1',
      card_id: null,
      card_key: null,
      owner: null,
      waiting_on: null,
      recipient: bundle.snapshot.targets[1]!,
      status: 'pending' as const,
      parked_reason: null,
      attempts: [],
      acceptance: { accepted: false, accepted_at: null, receipt_id: null, via: null },
      execution: { status: 'not_started' as const, observed_at: null, evidence_pointer: null, summary: null },
    }
    expect(eventerDeliverySchema.parse(pendingDelivery).status).toBe('pending')
    expect(eventerDeliverySchema.parse({ ...pendingDelivery, status: 'obsolete' }).status).toBe('obsolete')
    for (const status of ['retrying', 'accepted', 'parked'] as const) {
      expect(() => eventerDeliverySchema.parse({ ...pendingDelivery, status })).toThrow()
    }
  })

  it('allows null match_event_id only for timeout deliveries', () => {
    const timeoutDelivery = {
      delivery_id: 'del-timeout-1',
      action_id: 'act-timeout-1',
      listener_id: 'sub-demo-101',
      listener_revision: 1,
      cause: 'timeout' as const,
      match_event_id: null,
      card_id: 'jira:demo.atlassian.invalid:10001:90101',
      card_key: 'DEMO-101',
      owner: 'mate-alpha',
      waiting_on: bundle.snapshot.cards[0]!.waiting_on,
      recipient: bundle.snapshot.targets[1]!,
      status: 'accepted' as const,
      parked_reason: null,
      attempts: [
        {
          attempt: 1,
          action_id: 'act-timeout-1',
          idempotency_key: 'idem-timeout-1',
          attempted_at: '2026-10-22T14:00:01Z',
          outcome: 'accepted' as const,
          http_status: null,
          receipt_id: 'note-timeout-1',
          error: null,
        },
      ],
      acceptance: {
        accepted: true,
        accepted_at: '2026-10-22T14:00:01Z',
        receipt_id: 'note-timeout-1',
        via: 'fm-inbox',
      },
      execution: { status: 'not_started' as const, observed_at: null, evidence_pointer: null, summary: null },
    }
    expect(eventerDeliverySchema.parse(timeoutDelivery).cause).toBe('timeout')
    expect(() => eventerDeliverySchema.parse({ ...timeoutDelivery, cause: 'match' })).toThrow()
  })

  it('requires distinct_by when count condition uses mode distinct', () => {
    expect(() => eventerConditionSchema.parse({
      type: 'count',
      mode: 'distinct',
      target_count: 3,
      family: 'ci',
      event_type: 'build.passed',
      filters: [],
    })).toThrow()

    expect(eventerConditionSchema.parse({
      type: 'count',
      mode: 'distinct',
      target_count: 3,
      distinct_by: 'subject.id',
      family: 'ci',
      event_type: 'build.passed',
      filters: [],
    })).toMatchObject({ type: 'count', mode: 'distinct', distinct_by: 'subject.id' })
  })
})

describe('eventer coverage accounting against SQLite Journal', () => {
  it('accounts for unselected journal facts, zero-match events, private state observations, and detects dropped events', () => {
    const dir = mkdtempSync(join(tmpdir(), 'eventer-journal-'))
    chmodSync(dir, 0o700)
    tempDirs.push(dir)

    const journal = new Journal(join(dir, 'journal.sqlite'))
    try {
      const jiraSource = {
        source_id: 'jira:cloud:11111111-2222-4333-8444-555555555555:project:10001',
        provider: 'jira',
        cloud_id: '11111111-2222-4333-8444-555555555555',
        site: 'https://demo.atlassian.invalid',
        project_id: '10001',
        home_path: null,
        type: 'ticket',
        mode: 'fixture',
        coverage: 'signed-project-webhooks',
        command: 'jira-admin-webhook',
      }
      const prSource = {
        source_id: 'github:linked-pulls',
        provider: 'github',
        type: 'pr',
        mode: 'fixture',
        home_path: null,
        coverage: 'allowlisted pull requests',
        command: 'github-rest',
      }
      journal.registerSources([jiraSource, prSource])

      // 1-3: Jira delivery with one selected event, one unselected event, and one restricted comment
      const RESTRICTED_SECRET = 'RESTRICTED_SECRET_PAYLOAD_999'
      journal.recordJiraDelivery(jiraSource.source_id, 'deliv-1', {
        native: 'changelog:90101:1001',
        reason: null,
        unrouted: 0,
        observedAt: '2026-10-15T14:00:00Z',
        events: [
          {
            schema: 'event-publisher.event.v1',
            event_type: 'ticket.status.changed',
            source: { provider: 'jira', source_id: jiraSource.source_id, mode: 'fixture' },
            subject: { type: 'ticket', id: 'jira:ticket:11111111-2222-4333-8444-555555555555:90101' },
            observed_at: '2026-10-15T14:00:00Z',
            occurred_at: '2026-10-15T13:59:58Z',
            change: { field: 'status', before: 'In Progress', after: 'Waiting For' },
            evidence: { source_reference: { issue_key: 'DEMO-101', changelog_id: '1001' } },
          },
          {
            schema: 'event-publisher.event.v1',
            event_type: 'ticket.owner.changed',
            source: { provider: 'jira', source_id: jiraSource.source_id, mode: 'fixture' },
            subject: { type: 'ticket', id: 'jira:ticket:11111111-2222-4333-8444-555555555555:90101' },
            observed_at: '2026-10-15T14:00:00Z',
            occurred_at: '2026-10-15T13:59:58Z',
            change: { field: 'owner', before: 'mate-beta', after: 'mate-alpha' },
            evidence: { source_reference: { issue_key: 'DEMO-101', changelog_id: '1001' } },
          },
          {
            schema: 'event-publisher.event.v1',
            event_type: 'ticket.comment.created',
            source: { provider: 'jira', source_id: jiraSource.source_id, mode: 'fixture' },
            subject: { type: 'ticket', id: 'jira:ticket:11111111-2222-4333-8444-555555555555:90101' },
            observed_at: '2026-10-15T14:00:00Z',
            occurred_at: '2026-10-15T13:59:59Z',
            change: { after: RESTRICTED_SECRET },
            evidence: { source_reference: { issue_key: 'DEMO-101', comment_id: '5001', comment_visibility_restricted: true } },
          },
        ],
      })

      // 4: GitHub PR update (selected, matches zero listeners)
      journal.recordProviderPoll(prSource, {
        startedAt: '2026-10-15T14:00:05Z',
        observedAt: '2026-10-15T14:00:10Z',
        generatedAt: null,
        health: 'ok',
        reason: null,
        counts: { observed: 1 },
        entries: [
          {
            id: 'github:pr:acme-iot/field-controller#412',
            startedAt: '2026-10-15T14:00:05Z',
            observedAt: '2026-10-15T14:00:10Z',
            fields: { state: 'open', head_sha: 'a'.repeat(40) },
            related: [],
            evidence: { source_reference: { url: 'https://github.com/acme-iot/field-controller/pull/412' } },
          },
        ],
      }, () => ({
        changes: [{ event_type: 'pr.updated', change: { field: 'head_sha', before: 'b'.repeat(40), after: 'a'.repeat(40) } }],
      }))

      // 5: Private state observation (reason/operator stay redacted from public projection)
      const PRIVATE_NOTE = 'PRIVATE_BENCH_NOTE_888'
      const cfg = manualStateConfig({
        topics: ['tinstar.state.lab.demo-bench'],
        operators: ['internal-lab-operator'],
        defaultTtlSeconds: 3600,
        maxTtlSeconds: 86400,
      })!
      const observedAt = '2026-10-15T14:00:20Z'
      const freshUntil = '2026-10-15T15:00:20Z'
      journal.publishManualState({
        topic: 'tinstar.state.lab.demo-bench',
        field: 'online',
        value: true,
        reason: PRIVATE_NOTE,
        operationId: 'op-private-bench-1',
        requestSignature: 'sig-1',
        operator: cfg.operators[0],
        interfaceName: 'cli',
        ttlSeconds: 3600,
        observedAt,
        freshUntil,
      })

      const tail = journal.tail()
      strictEqual(tail, 5)
      const rawEvents = journal.events({ after: 0, limit: 100 })
      expect(rawEvents).toHaveLength(5)

      // Simulate relay selection + Eventer accounting without exposing restricted or private text
      const selectedFactTypes = new Set(['ticket.status.changed', 'pr.updated'])
      const accounting = new Map<string, {
        provider: string
        family: EventerSourceHealth['family']
        from_position: number
        journal_position: number
        forwarded: number
        not_selected: number
        restricted: number
      }>()

      const historyEntries: EventerHistoryEntry[] = []
      const states: EventerStateObservation[] = []

      for (const row of rawEvents) {
        const srcId = row.source.source_id
        const family: EventerSourceHealth['family'] =
          row.source.provider === 'jira' ? 'jira' : row.source.provider === 'github' ? 'github' : 'resource'
        const current = accounting.get(srcId) ?? {
          provider: row.source.provider,
          family,
          from_position: row.sequence - 1,
          journal_position: row.sequence,
          forwarded: 0,
          not_selected: 0,
          restricted: 0,
        }
        current.journal_position = row.sequence

        if (restrictedComment(row)) {
          current.restricted += 1
          accounting.set(srcId, current)
          continue
        }
        if (row.stateObservation) {
          current.forwarded += 1
          accounting.set(srcId, current)
          const stateObs: EventerStateObservation = {
            kind: 'state',
            event_id: row.event_id,
            source_id: srcId,
            environment: 'lab',
            family: 'resource',
            topic: row.stateObservation.topic,
            subject: row.subject,
            observed_at: row.stateObservation.observed_at,
            fresh_until: row.stateObservation.fresh_until,
            revision: row.stateObservation.revision ?? null,
            freshness: 'fresh',
            state: row.stateObservation.state,
            // Project a sanitized summary; private operator reason is omitted
            summary: `State observed on ${row.stateObservation.topic}`,
            evidence_pointer: `journal:${row.sequence}`,
          }
          states.push(stateObs)
          historyEntries.push({
            cursor: `ev:seq:${row.sequence}`,
            sequence: row.sequence,
            recorded_at: row.observed_at,
            kind: 'state',
            event: stateObs,
            evaluation_status: 'complete',
            outcome_summary: 'no_match',
            outcomes: [],
            affected_card_keys: [],
            delivery_ids: [],
            gap: null,
          })
          continue
        }
        if (!selectedFactTypes.has(row.event_type)) {
          current.not_selected += 1
          accounting.set(srcId, current)
          continue
        }

        current.forwarded += 1
        accounting.set(srcId, current)
        historyEntries.push({
          cursor: `ev:seq:${row.sequence}`,
          sequence: row.sequence,
          recorded_at: row.observed_at,
          kind: 'fact',
          event: {
            kind: 'fact',
            event_id: row.event_id,
            source_id: srcId,
            environment: 'fixture',
            family,
            event_type: row.event_type,
            subject: row.subject,
            observed_at: row.observed_at,
            occurred_at: row.occurred_at,
            timing_honesty: row.occurred_at ? 'source_occurred' : 'observed_only',
            summary: `${row.event_type} on ${row.subject.id}`,
            evidence_pointer: `journal:${row.sequence}`,
          },
          evaluation_status: 'complete',
          outcome_summary: 'no_match',
          outcomes: [],
          affected_card_keys: [],
          delivery_ids: [],
          gap: null,
        })
      }

      const sources: EventerSourceHealth[] = [...accounting.entries()].map(([source_id, acc]) => ({
        source_id,
        provider: acc.provider,
        family: acc.family,
        health: 'ok',
        reason: null,
        last_observed_at: '2026-10-15T14:00:20Z',
        last_success_at: '2026-10-15T14:00:20Z',
        fresh_until: null,
        journal_accounting: {
          from_position: acc.from_position,
          journal_position: acc.journal_position,
          forwarded: acc.forwarded,
          not_selected: acc.not_selected,
          restricted: acc.restricted,
        },
      }))

      const reconciled = reconcileJournalAccounting(sources, tail, '2026-10-15T14:00:25Z')
      expect(reconciled).toEqual({
        status: 'complete',
        accountedTotal: 5,
        forwardedTotal: 3,
        notSelectedTotal: 1,
        restrictedTotal: 1,
        gaps: [],
      })

      const snapshot: EventerSnapshot = eventerSnapshotSchema.parse({
        schema: EVENTER_CONTRACT_SCHEMA,
        server_time: '2026-10-15T14:00:25Z',
        snapshot_watermark: {
          cursor: `ev:seq:${tail}`,
          sequence: tail,
          captured_at: '2026-10-15T14:00:25Z',
        },
        retention: {
          oldest_cursor: 'ev:seq:1',
          oldest_sequence: 1,
          newest_cursor: `ev:seq:${tail}`,
          newest_sequence: tail,
          max_events: 1000,
          max_age_ms: 604_800_000,
        },
        coverage: {
          status: reconciled.status,
          lag_ms: 50,
          gaps: reconciled.gaps,
          sources,
        },
        listeners: [],
        cards: [],
        targets: [],
        current_states: states,
        recent_history: historyEntries,
        deliveries: [],
      })

      // Restricted comment text and private state note never leak into the snapshot
      const serialized = JSON.stringify(snapshot)
      expect(serialized).not.toContain(RESTRICTED_SECRET)
      expect(serialized).not.toContain(PRIVATE_NOTE)
      expect(serialized).not.toContain('internal-lab-operator')

      // Zero-match pr.updated event is retained as a full record
      expect(snapshot.recent_history.some(e =>
        e.event?.kind === 'fact' &&
        e.event.event_type === 'pr.updated' &&
        e.evaluation_status === 'complete' &&
        e.outcome_summary === 'no_match'
      )).toBe(true)

      // Dropping one event must fail accounting and report a coverage gap
      const droppedSources = structuredClone(sources)
      droppedSources[0]!.journal_accounting!.not_selected -= 1
      const withDrop = reconcileJournalAccounting(droppedSources, tail, '2026-10-15T14:00:26Z')
      expect(withDrop.status).toBe('coverage_gap')
      expect(withDrop.accountedTotal).toBe(4)
      expect(withDrop.gaps).toHaveLength(1)
      expect(withDrop.gaps[0]).toMatchObject({
        reason: 'dropped_events',
        expected_count: 5,
        accounted_count: 4,
        missing_count: 1,
      })
    } finally {
      journal.close()
    }
  })
})
