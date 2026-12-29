import { classifyNotice, holdNotice, noticeSchema, prepareNotices, recipientNames } from '../../../event-publisher/cardNotices.js'
import { Journal } from '../../../event-publisher/journal.js'
import type { EventerConfig } from '../reconciliation/config'
import { workflowInterval } from '../../../event-publisher/workflowRuns.js'
import { workflowScanTopic } from '../../../event-publisher/ownerRouting.js'
import { isDeepStrictEqual } from 'node:util'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import type { DatabaseSync as SqliteDatabase } from 'node:sqlite'
import {
  EVENTER_CONTRACT_SCHEMA,
  eventerCardWaitSchema,
  eventerSourceHealthSchema,
  eventerWaitComparisonReportSchema,
  hasIncompleteCoverage,
  isBoardSource,
  reconcileJournalAccounting,
  type EventerCaller,
  type EventerCardWait,
  type EventerChange,
  type EventerCondition,
  type EventerCoverageGap,
  type EventerCoverageSummary,
  type EventerDelivery,
  type EventerDeliveryAttempt,
  type EventerDelta,
  type EventerEvaluationStatus,
  type EventerFact,
  type EventerFamily,
  type EventerFreshness,
  type EventerHistoryEntry,
  type EventerHistoryResume,
  type EventerLifetime,
  type EventerListener,
  type EventerListenerAction,
  type EventerListenerOutcome,
  type EventerRecipientTarget,
  type EventerRetention,
  type EventerSnapshot,
  type EventerSourceAccounting,
  type EventerSourceHealth,
  type EventerStateObservation,
  type EventerWaitComparisonEntry,
  type EventerWaitComparisonException,
  type EventerWaitComparisonProposal,
  type EventerWaitComparisonReport,
  type EventerWaitComparisonSource,
  type EventerWaitRegistrationState,
  type EventerWaitingOn,
} from '../../shared/eventer'
import { workflowBranchTopic } from '../../../event-publisher/ownerRouting.js'
import { parseWaitLine } from '../../shared/waitingForPolicy'
import type { JiraRemoval } from '../reconciliation/jiraWork'
import { parseWaitCondition, type WaitCondition } from '../reconciliation/waitProtocol'
import type { Observer, PublisherType, PublishMutation } from './publish'
import type { BoardSourceSync } from './boardCards'
import { checkListenerCondition, matchesValue } from './predicates'
import { absenceCoverageFailure, buildPartialState, computeNextDueAtMs, evaluateWatch, isValidIanaTimezone, stateTopics } from './evaluator'
import {
  createInitialProgress,
  type CardWaitBlocker,
  type CardWaitIntent,
  type CardWaitIntentPhase,
  type ManualWaitExceptionRecord,
  type ResolvedTargetBinding,
  type StoredWatch,
  type TickCatchupContext,
  type WatchProgress,
  type WatchRegistrationInput,
} from './types'

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')

export class PublishStop {
  constructor(readonly limit: string, readonly untilMs: number, readonly started: boolean) {}
}

export class EventerOperationConflictError extends Error {}
export class EventerValidationError extends Error {}
export class EventerNotFoundError extends Error {}
export class EventerAuthorizationError extends Error {}
export class EventerStateTransitionError extends Error {}

export interface EventerStoreOptions {
  cardNotices?: EventerConfig['cardNotices']
  journalPath?: string
  readOnly?: boolean
  dbPath?: string
  configRoot?: string
  maxEvents?: number
  maxDeltas?: number
  maxAgeMs?: number | null
  processedRetentionMs?: number | null
  closedWatchRetentionMs?: number | null
  maxStreamGaps?: number
  now?: () => number
}

export interface BrokerInboxReceipt {
  sequence: number
  streamCreated: string
  consumerCreated: string
}

export interface StoredDeliveryRecord {
  delivery: EventerDelivery
  cycle_attempts: number
  cycle_start: number
  idempotency_key: string
  action_kind: EventerListenerAction['kind']
  message: string
  webhook_token_file: string | null
  broker_receipt: BrokerInboxReceipt | null
  next_attempt_at_ms: number | null
  resolve_stage: string | null
}

function cursorForSeq(seq: number): string {
  return `ev:seq:${seq}`
}

export function parseCursorSeq(cursor: string): number | null {
  const match = /^ev:seq:(0|[1-9]\d*)$/.exec(cursor.trim())
  if (!match) return null
  const value = Number(match[1])
  return Number.isSafeInteger(value) ? value : null
}

function inferFamily(condition: EventerCondition): EventerFamily {
  switch (condition.type) {
    case 'next_occurrence':
    case 'missing_expected_event':
    case 'count':
      return condition.family ?? 'resource'
    case 'date_time':
      return 'timer'
    case 'current_state': {
      if (condition.topic.includes('.guardian.')) return 'guardian'
      if (condition.topic.includes('.release.')) return 'release'
      if (condition.topic.includes('.deployment.')) return 'deployment'
      if (condition.topic.includes('.workflow')) return 'ci'
      return 'resource'
    }
    case 'all_of':
    case 'any_of': {
      for (const part of condition.parts) {
        if (part.kind === 'event_in_window' && part.family) return part.family
      }
      return 'resource'
    }
  }
}

function deterministicId(prefix: string, ...parts: unknown[]): string {
  return `${prefix}-${createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24)}`
}

function summaryFromOutcomes(
  evaluationStatus: EventerEvaluationStatus,
  outcomes: readonly EventerListenerOutcome[],
): EventerHistoryEntry['outcome_summary'] {
  if (evaluationStatus === 'not_evaluated') return 'not_evaluated'
  if (evaluationStatus !== 'complete') {
    if (outcomes.some(o => o.result === 'matched')) return 'matched'
    if (outcomes.some(o => o.result === 'partial')) return 'partial'
    return 'unknown'
  }
  if (outcomes.some(o => o.result === 'matched')) return 'matched'
  if (outcomes.some(o => o.result === 'partial')) return 'partial'
  return 'no_match'
}

function stateValuesEqual(
  a: EventerStateObservation['state'],
  b: EventerStateObservation['state'],
): boolean {
  if (a === b) return true
  if (a === null || b === null) return false
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  for (const key of keysA) {
    if (!Object.hasOwn(b, key) || !Object.is(a[key], b[key])) return false
  }
  return true
}

function canonicalConditionSignature(input: WatchRegistrationInput): string {
  return JSON.stringify({
    label: input.label,
    family: input.family ?? inferFamily(input.condition),
    condition: input.condition,
    lifetime: input.lifetime,
    action: {
      kind: input.action.kind,
      target_id: input.target.recipient.target_id,
      message: input.action.message ?? null,
    },
    caller_id: input.caller.id,
  })
}

function canonicalSourceSignature(source: EventerSourceHealth): string {
  return JSON.stringify({
    source_id: source.source_id,
    provider: source.provider,
    family: source.family,
    health: source.health,
    workflow_scan: source.workflow_scan,
    hasSucceeded: source.health === 'unknown' && source.last_success_at !== null,
    reason: source.reason,
    fresh_until: source.fresh_until,
    journal_accounting: source.journal_accounting,
  })
}

function canonicalCardSignature(card: EventerCardWait): string {
  return JSON.stringify({
    card_id: card.card_id,
    card_key: card.card_key,
    title: card.title,
    url: card.url,
    project: card.project,
    status: card.status,
    wait_type: card.wait_type,
    wait_generation: card.wait_generation,
    wait_text: card.wait_text,
    owner: card.owner,
    waiting_on: card.waiting_on,
    wiring_status: card.wiring_status,
    listener_ids: card.listener_ids,
    next_check_in: card.next_check_in,
    freshness: card.freshness ?? null,
  })
}

const sourceTimeoutReason = 'The source has not reported in time'

function quietCiSource(source: EventerSourceHealth): EventerSourceHealth {
  return { ...source, health: 'unknown', reason: 'Reports only when a CI run finishes' }
}

function stateSourceHealth(
  state: EventerStateObservation,
  existingSource: EventerSourceHealth | undefined,
  nowMs: number,
): EventerSourceHealth {
  const isFutureObservation = Date.parse(state.observed_at) > nowMs
  // A run describes one attempt and cannot renew or recover the scan.
  if (existingSource?.workflow_scan) return isFutureObservation ? existingSource : effectiveSourceHealth(existingSource, nowMs)
  const freshUntilMs = Date.parse(state.fresh_until)
  const sourceHealthValue: EventerSourceHealth['health'] =
    isFutureObservation
      ? (existingSource?.health ?? 'unknown')
      : state.freshness === 'fresh' && nowMs < freshUntilMs ? 'ok'
        : state.freshness === 'stale' || (state.freshness === 'fresh' && nowMs >= freshUntilMs) ? 'stale'
          : state.freshness === 'missing' ? 'unavailable'
            : 'unknown'
  const sourceHealth: EventerSourceHealth = {
    source_id: state.source_id,
    provider: state.source_id.split(':')[0] ?? state.family,
    family: state.family,
    health: sourceHealthValue,
    reason: isFutureObservation
      ? (existingSource?.reason ?? 'State observation timestamp is ahead of clock')
      : sourceHealthValue === 'ok' ? null : `State ${state.topic} is ${state.freshness}`,
    last_observed_at: state.observed_at,
    last_success_at: !isFutureObservation && sourceHealthValue === 'ok' ? state.observed_at : (existingSource?.last_success_at ?? null),
    fresh_until: isFutureObservation ? (existingSource?.fresh_until ?? null) : state.fresh_until,
    journal_accounting: existingSource?.journal_accounting ?? null,
  }
  if (!isFutureObservation && state.source_id === 'github:workflow-completion' &&
      sourceHealthValue === 'stale' && nowMs >= freshUntilMs) {
    if (existingSource && existingSource.health !== 'ok' && existingSource.health !== 'unknown') {
      return effectiveSourceHealth(existingSource, nowMs)
    }
    return quietCiSource(sourceHealth)
  }
  return sourceHealth
}

function effectiveSourceHealth(source: EventerSourceHealth, nowMs: number): EventerSourceHealth {
  if (source.fresh_until === null) return source
  if (source.health === 'stale' && !source.workflow_scan && source.source_id === 'github:workflow-completion' &&
      Date.parse(source.fresh_until) <= nowMs &&
      (source.reason === sourceTimeoutReason || /^State \S+ is (fresh|stale)$/.test(source.reason ?? ''))) {
    return quietCiSource(source)
  }
  if (source.health !== 'ok') return source
  const board = isBoardSource(source)
  const deadline = Date.parse(source.fresh_until)
  // Absence listeners count coverage through the deadline itself. Boards expire at the boundary.
  if (deadline < nowMs || (board && deadline === nowMs)) {
    if (!source.workflow_scan && source.source_id === 'github:workflow-completion') {
      return quietCiSource(source)
    }
    return {
      ...source,
      health: 'stale',
      reason: board ? 'Board data is older than its freshness window' : sourceTimeoutReason,
    }
  }
  return source
}

function effectiveBoardCard(card: EventerCardWait, source: EventerSourceHealth | undefined): EventerCardWait {
  return source && source.health !== 'ok' && card.freshness === 'fresh'
    ? { ...card, freshness: 'stale' }
    : card
}

function canonicalGapSignature(gap: EventerCoverageGap): string {
  return JSON.stringify({
    gap_id: gap.gap_id,
    source_id: gap.source_id,
    reason: gap.reason,
    expected_count: gap.expected_count,
    accounted_count: gap.accounted_count,
    missing_count: gap.missing_count,
    from_cursor: gap.from_cursor,
    to_cursor: gap.to_cursor,
    detail: gap.detail,
  })
}

function hasWakeClaim(alias: 'l' | 'newer'): string {
  return `(${alias}.status = 'matched' OR (${alias}.status = 'timed_out' AND EXISTS (
    SELECT 1 FROM eventer_reservations r WHERE r.listener_id = ${alias}.listener_id
  )) OR (${alias}.status IN ('cancelled', 'expired') AND EXISTS (
    SELECT 1 FROM eventer_deliveries d WHERE d.listener_id = ${alias}.listener_id
      AND d.status IN ('pending', 'retrying', 'accepted')
  )))`
}

function hasCardClaim(alias: 'l' | 'newer'): string {
  return `(${alias}.status IN ('armed', 'paused') OR ${hasWakeClaim(alias)})`
}

export class EventerStore {
  readonly dbPath: string
  private readonly maxEvents: number
  private readonly maxDeltas: number
  private readonly maxAgeMs: number | null
  private readonly processedRetentionMs: number | null
  private readonly closedWatchRetentionMs: number | null
  private readonly maxStreamGaps: number
  private readonly now: () => number
  private db: SqliteDatabase
  private listeners = new Set<(delta: EventerDelta) => void>()

  constructor(private readonly options: EventerStoreOptions = {}) {
    this.dbPath = options.dbPath ?? join(options.configRoot ?? process.cwd(), 'eventer.sqlite')
    this.maxEvents = options.maxEvents ?? 1000
    this.maxDeltas = options.maxDeltas ?? Math.max(this.maxEvents * 5, 5000)
    this.maxAgeMs = options.maxAgeMs === undefined ? 7 * 24 * 3600_000 : options.maxAgeMs
    this.processedRetentionMs = options.processedRetentionMs === undefined ? 35 * 24 * 3600_000 : options.processedRetentionMs
    this.closedWatchRetentionMs = options.closedWatchRetentionMs === undefined ? 35 * 24 * 3600_000 : options.closedWatchRetentionMs
    this.maxStreamGaps = options.maxStreamGaps ?? 1000
    this.now = options.now ?? Date.now
    // A standalone report must never create the database, migrate it, or change its permissions.
    if (options.readOnly) {
      this.db = new DatabaseSync(this.dbPath, { readOnly: true })
      return
    }
    mkdirSync(dirname(this.dbPath), { recursive: true, mode: 0o700 })
    this.db = new DatabaseSync(this.dbPath)
    this.db.exec('PRAGMA busy_timeout = 5000')
    const deadline = Date.now() + 5000
    for (;;) {
      try {
        this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL')
        break
      } catch (err) {
        if ((((err as { errcode?: number }).errcode ?? 0) & 0xff) !== 5 || Date.now() >= deadline) throw err
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
      }
    }
    this.initSchema()
    try { chmodSync(this.dbPath, 0o600) } catch { /* ignore on special fs */ }
  }

  private initSchema(): void {
    this.db.exec(noticeSchema)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS eventer_feed_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        last_seq INTEGER NOT NULL DEFAULT 0,
        evicted_through_seq INTEGER NOT NULL DEFAULT 0,
        deltas_evicted_through_seq INTEGER NOT NULL DEFAULT 0,
        expected_journal_total INTEGER,
        pre_accounting_reported_seq INTEGER NOT NULL DEFAULT 0
      );
      INSERT INTO eventer_feed_meta (id, last_seq, evicted_through_seq, deltas_evicted_through_seq, expected_journal_total, pre_accounting_reported_seq)
      VALUES (1, 0, 0, 0, NULL, 0)
      ON CONFLICT(id) DO NOTHING;

      CREATE TABLE IF NOT EXISTS eventer_publish_types (
        event_type TEXT PRIMARY KEY, definition TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS eventer_seen_types (
        name TEXT PRIMARY KEY,
        last_seen_at TEXT NOT NULL,
        last_seen_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS eventer_observers (
        observer_id TEXT PRIMARY KEY, record TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS eventer_publish_operations (
        owner TEXT NOT NULL, operation_id TEXT NOT NULL, input TEXT NOT NULL, result TEXT NOT NULL,
        posted_ms INTEGER,
        PRIMARY KEY (owner, operation_id)
      );
      CREATE TABLE IF NOT EXISTS eventer_publish_stops (
        owner TEXT PRIMARY KEY, reason TEXT NOT NULL, until_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS eventer_listeners (
        listener_id TEXT PRIMARY KEY,
        revision INTEGER NOT NULL DEFAULT 1,
        operation_id TEXT NOT NULL UNIQUE,
        request_signature TEXT NOT NULL,
        caller_json TEXT NOT NULL,
        family TEXT NOT NULL,
        label TEXT NOT NULL,
        condition_json TEXT NOT NULL,
        lifetime_json TEXT NOT NULL,
        armed_at TEXT NOT NULL,
        armed_at_ms INTEGER NOT NULL,
        armed_after_seq INTEGER NOT NULL,
        status TEXT NOT NULL,
        status_reason TEXT,
        action_json TEXT NOT NULL,
        card_binding_json TEXT,
        partial_state_json TEXT,
        progress_json TEXT NOT NULL,
        due_at_ms INTEGER,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS eventer_reservations (
        listener_id TEXT NOT NULL,
        listener_revision INTEGER NOT NULL,
        reservation_key TEXT NOT NULL,
        cause TEXT NOT NULL,
        match_event_id TEXT,
        delivery_id TEXT NOT NULL,
        reserved_at TEXT NOT NULL,
        PRIMARY KEY (listener_id, listener_revision, reservation_key)
      );

      CREATE TABLE IF NOT EXISTS eventer_deliveries (
        delivery_id TEXT PRIMARY KEY,
        action_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        listener_id TEXT NOT NULL,
        listener_revision INTEGER NOT NULL,
        cause TEXT NOT NULL,
        match_event_id TEXT,
        card_id TEXT,
        card_key TEXT,
        owner TEXT,
        waiting_on_json TEXT,
        recipient_json TEXT NOT NULL,
        action_kind TEXT NOT NULL,
        message TEXT NOT NULL,
        webhook_token_file TEXT,
        broker_receipt_json TEXT,
        resolve_stage TEXT,
        status TEXT NOT NULL,
        parked_reason TEXT,
        next_attempt_at_ms INTEGER,
        attempts_json TEXT NOT NULL,
        cycle_attempts INTEGER NOT NULL DEFAULT 0,
        cycle_start INTEGER NOT NULL DEFAULT 0,
        acceptance_json TEXT NOT NULL,
        execution_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS eventer_targets (
        target_id TEXT PRIMARY KEY,
        recipient_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS eventer_states (
        topic TEXT PRIMARY KEY,
        event_id TEXT NOT NULL,
        observed_at_ms INTEGER NOT NULL,
        fresh_until_ms INTEGER NOT NULL,
        revision INTEGER,
        pending_future_eval INTEGER NOT NULL DEFAULT 0,
        state_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS eventer_sources (
        source_id TEXT PRIMARY KEY,
        health_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS eventer_gaps (
        gap_id TEXT PRIMARY KEY,
        owner TEXT NOT NULL DEFAULT 'stream',
        detected_at_ms INTEGER NOT NULL,
        gap_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS eventer_processed_events (
        event_id TEXT PRIMARY KEY,
        processed_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS eventer_history (
        sequence INTEGER PRIMARY KEY,
        cursor TEXT NOT NULL UNIQUE,
        recorded_at TEXT NOT NULL,
        recorded_at_ms INTEGER NOT NULL,
        kind TEXT NOT NULL,
        event_id TEXT,
        entry_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS eventer_deltas (
        sequence INTEGER PRIMARY KEY,
        cursor TEXT NOT NULL UNIQUE,
        previous_cursor TEXT NOT NULL,
        recorded_at TEXT NOT NULL,
        recorded_at_ms INTEGER NOT NULL,
        delta_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS eventer_cards (
        card_id TEXT PRIMARY KEY,
        card_key TEXT NOT NULL,
        source_id TEXT NOT NULL,
        card_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS eventer_card_wait_intents (
        operation_id TEXT PRIMARY KEY,
        jira_actor TEXT,
        request_signature TEXT NOT NULL,
        card_id TEXT NOT NULL,
        issue_id TEXT NOT NULL,
        card_key TEXT NOT NULL,
        expected_from_status TEXT NOT NULL,
        expected_owner TEXT,
        pre_wait_generation TEXT,
        wait_generation TEXT,
        blocker_json TEXT NOT NULL,
        next_check_in TEXT NOT NULL,
        listener_id TEXT NOT NULL,
        caller_json TEXT NOT NULL,
        family TEXT NOT NULL,
        label TEXT NOT NULL,
        condition_json TEXT NOT NULL,
        lifetime_json TEXT NOT NULL,
        action_json TEXT NOT NULL,
        target_json TEXT NOT NULL,
        waiting_on_json TEXT NOT NULL,
        phase TEXT NOT NULL,
        status_reason TEXT,
        armed_after_seq INTEGER,
        armed_at_ms INTEGER,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS eventer_manual_wait_exceptions (
        operation_id TEXT PRIMARY KEY,
        card_id TEXT NOT NULL,
        card_key TEXT NOT NULL,
        wait_generation TEXT NOT NULL,
        blocker_json TEXT NOT NULL,
        condition_text TEXT NOT NULL,
        reason TEXT NOT NULL,
        owner TEXT NOT NULL,
        next_check_in TEXT NOT NULL,
        recorded_by TEXT NOT NULL,
        recorded_at TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 1
      );
    `)
    // Serialize the column check with ALTER when the CLI and server open an old file together.
    this.inTx(() => {
      if (!this.db.prepare('PRAGMA table_info(eventer_publish_operations)').all().some(c => c.name === 'posted_ms')) {
        this.db.exec('ALTER TABLE eventer_publish_operations ADD COLUMN posted_ms INTEGER')
      }
      this.db.exec(`CREATE INDEX IF NOT EXISTS eventer_publish_posts
        ON eventer_publish_operations(owner, posted_ms) WHERE posted_ms IS NOT NULL`)
    })
    if (!this.db.prepare('PRAGMA table_info(eventer_card_wait_intents)').all().some(column => column.name === 'jira_actor')) {
      this.db.exec('ALTER TABLE eventer_card_wait_intents ADD COLUMN jira_actor TEXT')
    }
    const delCols = new Set(this.db.prepare('PRAGMA table_info(eventer_deliveries)').all().map(c => String(c.name)))
    if (!delCols.has('broker_receipt_json')) {
      this.db.exec('ALTER TABLE eventer_deliveries ADD COLUMN broker_receipt_json TEXT')
    }
    if (!delCols.has('resolve_stage')) {
      this.db.exec('ALTER TABLE eventer_deliveries ADD COLUMN resolve_stage TEXT')
    }
    if (!delCols.has('cycle_attempts')) {
      this.db.exec('ALTER TABLE eventer_deliveries ADD COLUMN cycle_attempts INTEGER NOT NULL DEFAULT 0')
    }
    if (!delCols.has('cycle_start')) {
      this.db.exec('ALTER TABLE eventer_deliveries ADD COLUMN cycle_start INTEGER NOT NULL DEFAULT 0')
    }
    const metaCols = new Set(this.db.prepare('PRAGMA table_info(eventer_feed_meta)').all().map(c => String(c.name)))
    if (!metaCols.has('pre_accounting_reported_seq')) {
      this.db.exec('ALTER TABLE eventer_feed_meta ADD COLUMN pre_accounting_reported_seq INTEGER NOT NULL DEFAULT 0')
    }
    if (!metaCols.has('deltas_evicted_through_seq')) {
      this.db.exec('ALTER TABLE eventer_feed_meta ADD COLUMN deltas_evicted_through_seq INTEGER NOT NULL DEFAULT 0')
      this.db.exec('UPDATE eventer_feed_meta SET deltas_evicted_through_seq = evicted_through_seq WHERE id = 1')
    }
    const stateCols = new Set(this.db.prepare('PRAGMA table_info(eventer_states)').all().map(c => String(c.name)))
    if (!stateCols.has('pending_future_eval')) {
      this.db.exec('ALTER TABLE eventer_states ADD COLUMN pending_future_eval INTEGER NOT NULL DEFAULT 0')
    }
    const gapCols = new Set(this.db.prepare('PRAGMA table_info(eventer_gaps)').all().map(c => String(c.name)))
    if (!gapCols.has('owner')) {
      this.db.exec("ALTER TABLE eventer_gaps ADD COLUMN owner TEXT NOT NULL DEFAULT 'stream'")
      this.db.exec("UPDATE eventer_gaps SET owner = 'accounting' WHERE gap_id LIKE 'gap:source:%' OR gap_id LIKE 'gap:journal-mismatch:%'")
      this.db.exec("UPDATE eventer_gaps SET owner = 'system' WHERE gap_id = 'gap:stream:evicted-before'")
    }
    this.fillSeenTypesFromHistory()
  }

  private fillSeenTypesFromHistory(): void {
    this.inTx(() => {
      const count = this.db.prepare('SELECT COUNT(*) AS n FROM eventer_seen_types').get() as { n: number }
      if (count.n > 0) return
      const rows = this.db.prepare('SELECT recorded_at, recorded_at_ms, entry_json FROM eventer_history').all() as Array<{
        recorded_at: string
        recorded_at_ms: number
        entry_json: string
      }>
      for (const row of rows) {
        const entry = JSON.parse(row.entry_json) as EventerHistoryEntry
        if (entry.event?.kind === 'fact') this.noteSeenType(entry.event.event_type, row.recorded_at, row.recorded_at_ms)
        else if (entry.event?.kind === 'state') {
          const observedMs = Date.parse(entry.event.observed_at)
          this.noteSeenType(entry.event.topic, Number.isFinite(observedMs) ? entry.event.observed_at : row.recorded_at, Number.isFinite(observedMs) ? observedMs : row.recorded_at_ms)
        }
      }
      for (const row of this.db.prepare('SELECT topic, observed_at_ms FROM eventer_states').all() as Array<{ topic: string; observed_at_ms: number }>) {
        this.noteSeenType(row.topic, new Date(row.observed_at_ms).toISOString(), row.observed_at_ms)
      }
    })
  }

  private noteSeenType(name: string, lastSeenAt: string, lastSeenMs: number): void {
    this.db.prepare(`
      INSERT INTO eventer_seen_types (name, last_seen_at, last_seen_ms) VALUES (?, ?, ?)
      ON CONFLICT(name) DO UPDATE SET
        last_seen_at = CASE WHEN excluded.last_seen_ms >= eventer_seen_types.last_seen_ms THEN excluded.last_seen_at ELSE eventer_seen_types.last_seen_at END,
        last_seen_ms = MAX(eventer_seen_types.last_seen_ms, excluded.last_seen_ms)
    `).run(name, lastSeenAt, lastSeenMs)
  }

  lastSeenAt(name: string): string | null {
    try {
      const row = this.db.prepare('SELECT last_seen_at FROM eventer_seen_types WHERE name = ?').get(name) as { last_seen_at: string } | undefined
      return row?.last_seen_at ?? null
    } catch {
      return null
    }
  }

  lastSeenAtForType(eventType: string): string | null {
    const row = this.db.prepare('SELECT last_seen_at FROM eventer_seen_types WHERE name = ? OR instr(name, ? || \':\') = 1 ORDER BY last_seen_ms DESC LIMIT 1').get(eventType, eventType) as { last_seen_at: string } | undefined
    return row?.last_seen_at ?? null
  }

  close(): void {
    this.listeners.clear()
    this.db.close()
  }

  subscribeDeltas(listener: (delta: EventerDelta) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  // Publishing, intake, reservations and the replay receipt must commit together.
  // Hold stream notifications until the outer write succeeds.
  private publishDeltas?: EventerDelta[]

  publishTransaction<T>(write: () => T): T {
    const pending: EventerDelta[] = []
    const result = this.inTx(() => {
      this.publishDeltas = pending
      try { return write() } finally { this.publishDeltas = undefined }
    })
    this.emitDeltas(pending)
    return result
  }

  publishOnce(owner: string, input: PublishMutation, write: (now: number) => object) {
    return this.publishTransaction(() => {
      const row = this.db.prepare('SELECT input, result FROM eventer_publish_operations WHERE owner = ? AND operation_id = ?')
        .get(owner, input.operation_id) as { input: string; result: string } | undefined
      if (row) {
        if (!isDeepStrictEqual(JSON.parse(row.input), input)) throw new EventerOperationConflictError('Use a new operation ID for a different publication.')
        return { ...JSON.parse(row.result) as object, duplicate_operation: true }
      }
      const now = this.now()
      if (input.action !== 'pause' && input.action !== 'cancel') {
        const stop = this.db.prepare('SELECT reason, until_ms FROM eventer_publish_stops WHERE owner = ? AND until_ms > ?')
          .get(owner, now)
        if (stop) return new PublishStop(String(stop.reason), Number(stop.until_ms), false)
      }
      const result = write(now)
      // Commit the stop without recording a successful operation or consuming the refused ID.
      if (result instanceof PublishStop) return result
      const posted = input.action === 'fact' || input.action === 'state'
      this.db.prepare(`INSERT INTO eventer_publish_operations (owner, operation_id, input, result, posted_ms)
        VALUES (?, ?, ?, ?, ?)`)
        .run(owner, input.operation_id, JSON.stringify(input), JSON.stringify(result), posted ? now : null)
      return result
    })
  }

  // Called after validation, inside publishOnce's immediate transaction. Only accepted
  // manual posts have timestamps, so retries, old receipts and scheduled reads are excluded.
  checkPostLimit(owner: string, now: number): PublishStop | undefined {
    const perTenMinutes = 20
    const perDay = 100
    const dayMs = 86_400_000
    const counts = this.db.prepare(`
      SELECT COUNT(*) FILTER (WHERE posted_ms > ?) AS recent, COUNT(*) AS daily
      FROM eventer_publish_operations WHERE owner = ? AND posted_ms > ?
    `).get(now - 600_000, owner, now - dayMs) as { recent: number; daily: number }
    const limit = counts.recent >= perTenMinutes ? `${perTenMinutes} posts in 10 minutes`
      : counts.daily >= perDay ? `${perDay} posts in 24 hours` : undefined
    if (!limit) return
    const until = now + dayMs
    this.db.prepare(`INSERT INTO eventer_publish_stops (owner, reason, until_ms) VALUES (?, ?, ?)
      ON CONFLICT(owner) DO UPDATE SET reason = excluded.reason, until_ms = excluded.until_ms`)
      .run(owner, limit, until)
    return new PublishStop(limit, until, true)
  }

  publisherTypes(): PublisherType[] {
    return this.db.prepare('SELECT definition FROM eventer_publish_types').all()
      .map(row => JSON.parse(String(row.definition)) as PublisherType)
  }

  registerPublisher(type: PublisherType): void {
    this.db.prepare('INSERT INTO eventer_publish_types VALUES (?, ?)').run(type.event_type, JSON.stringify(type))
  }

  observers(): Observer[] {
    return this.db.prepare('SELECT record FROM eventer_observers').all()
      .map(row => JSON.parse(String(row.record)) as Observer)
  }

  saveObserver(observer: Observer): void {
    this.db.prepare('INSERT INTO eventer_observers VALUES (?, ?) ON CONFLICT(observer_id) DO UPDATE SET record = excluded.record')
      .run(observer.observer_id, JSON.stringify(observer))
  }

  publisherHealth(id: string): EventerSourceHealth | undefined {
    const row = this.db.prepare('SELECT health_json FROM eventer_sources WHERE source_id = ?').get(id)
    return row && JSON.parse(String(row.health_json)) as EventerSourceHealth
  }

  removeObservation(topic: string, nowMs: number): void {
    const source_id = 'publish:' + topic
    const nowIso = new Date(nowMs).toISOString()
    this.latchExpiredSource(this.publisherHealth(source_id), nowMs)
    this.db.prepare('DELETE FROM eventer_states WHERE topic = ?').run(topic)
    this.db.prepare('DELETE FROM eventer_sources WHERE source_id = ?').run(source_id)
    this.latchAbsenceGaps(nowMs)
    const changes: EventerChange[] = [{ kind: 'source_removed', source_id, coverage: this.getCoverageSummary(nowMs) }]
    const states = this.readStatesMap()
    for (const row of this.db.prepare("SELECT * FROM eventer_listeners WHERE status = 'armed'").all()) {
      const { listener, progress } = this.rowToStoredWatch(row)
      const condition = listener.condition
      if (!stateTopics(condition).includes(topic)) continue
      listener.status_reason = `Source for ${topic} is unavailable`
      listener.partial_state = buildPartialState(condition, progress, nowMs, states)
      this.db.prepare('UPDATE eventer_listeners SET status_reason = ?, partial_state_json = ?, updated_at = ? WHERE listener_id = ?')
        .run(listener.status_reason, listener.partial_state && JSON.stringify(listener.partial_state), nowIso, listener.listener_id)
      changes.push({ kind: 'listener_changed', listener })
    }
    this.emitDeltas([this.appendDelta(changes, nowIso, nowMs)])
    this.pruneRetention(nowMs)
  }

  invalidateObservation(topic: string, nowMs: number): void {
    const row = this.db.prepare('SELECT state_json FROM eventer_states WHERE topic = ?').get(topic)
    if (!row) return
    const state = JSON.parse(String(row.state_json)) as EventerStateObservation
    if (state.freshness === 'stale') return
    state.freshness = 'stale'
    this.db.prepare('UPDATE eventer_states SET state_json = ? WHERE topic = ?').run(JSON.stringify(state), topic)
    this.emitDeltas([this.appendDelta([{ kind: 'state_updated', state }], new Date(nowMs).toISOString(), nowMs)])
  }

  private emitDeltas(deltas: readonly EventerDelta[]): void {
    if (this.publishDeltas) {
      this.publishDeltas.push(...deltas)
      return
    }
    for (const delta of deltas) {
      for (const listener of this.listeners) {
        try { listener(delta) } catch { /* stream subscriber error does not stop store */ }
      }
    }
  }

  private inTx<T>(fn: () => T, mode: 'IMMEDIATE' | 'DEFERRED' = 'IMMEDIATE'): T {
    if (this.publishDeltas) return fn()
    this.db.exec('BEGIN ' + mode)
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      try { this.db.exec('ROLLBACK') } catch { /* already rolled back */ }
      throw error
    }
  }

  private nextFeedSeq(): { seq: number; cursor: string; prevCursor: string } {
    const row = this.db.prepare('SELECT last_seq FROM eventer_feed_meta WHERE id = 1').get() as { last_seq: number }
    const seq = row.last_seq + 1
    this.db.prepare('UPDATE eventer_feed_meta SET last_seq = ? WHERE id = 1').run(seq)
    return { seq, cursor: cursorForSeq(seq), prevCursor: cursorForSeq(seq - 1) }
  }

  private appendDelta(changes: EventerChange[], nowIso: string, nowMs: number): EventerDelta {
    const { seq, cursor, prevCursor } = this.nextFeedSeq()
    const delta: EventerDelta = {
      schema: EVENTER_CONTRACT_SCHEMA,
      server_time: nowIso,
      previous_cursor: prevCursor,
      cursor,
      sequence: seq,
      replay_side_effects: false,
      changes,
    }
    this.db.prepare(`
      INSERT INTO eventer_deltas (sequence, cursor, previous_cursor, recorded_at, recorded_at_ms, delta_json)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(seq, cursor, prevCursor, nowIso, nowMs, JSON.stringify(delta))
    return delta
  }

  private appendMatchDelta(
    eventId: string | null,
    outcomes: EventerListenerOutcome[],
    changes: EventerChange[],
    nowIso: string,
    nowMs: number,
  ): EventerDelta {
    const row = eventId && this.db.prepare(`
      SELECT state_json FROM eventer_states WHERE event_id = ?
      AND NOT EXISTS (SELECT 1 FROM eventer_history WHERE event_id = ?)
    `).get(eventId, eventId) as { state_json: string } | undefined
    if (!row) return this.appendDelta(changes, nowIso, nowMs)
    return this.appendHistoryAndDelta({
      recorded_at: nowIso,
      kind: 'state',
      event: JSON.parse(row.state_json) as EventerStateObservation,
      evaluation_status: 'complete',
      outcome_summary: 'matched',
      outcomes,
      affected_card_keys: [...new Set(outcomes.flatMap(o => o.card_key ? [o.card_key] : []))],
      delivery_ids: outcomes.flatMap(o => o.delivery_id ? [o.delivery_id] : []),
      gap: null,
    }, changes, nowIso, nowMs).delta
  }

  private timeHistoryEntry(
    listener: EventerListener,
    decision: ReturnType<typeof evaluateWatch>,
    delivery: EventerDelivery,
    nowIso: string,
  ): Omit<EventerHistoryEntry, 'cursor' | 'sequence'> | null {
    const { condition, lifetime } = listener
    let dueAt: string
    let eventId: string
    if (delivery.cause === 'timeout' && lifetime.kind === 'once_with_deadline') {
      dueAt = lifetime.deadline_at
      eventId = `timeout:${listener.listener_id}:${listener.revision}:${dueAt}`
    } else if (delivery.match_event_id && (condition.type === 'date_time' || condition.type === 'missing_expected_event')) {
      dueAt = condition.type === 'date_time' ? condition.at : condition.deadline_at
      eventId = delivery.match_event_id
    } else {
      return null
    }
    const outcome = { ...decision.outcome!, delivery_id: delivery.delivery_id }
    return {
      recorded_at: nowIso,
      kind: 'fact',
      event: {
        kind: 'fact',
        event_id: eventId,
        source_id: 'eventer:timer',
        environment: 'prod',
        family: 'timer',
        event_type: delivery.cause === 'match' && condition.type === 'date_time' ? 'timer.fired' : 'timer.deadline_missed',
        subject: { type: 'listener', id: listener.listener_id },
        observed_at: nowIso,
        occurred_at: dueAt,
        timing_honesty: 'source_occurred',
        summary: listener.label,
        evidence_pointer: null,
      },
      evaluation_status: decision.evaluationStatus,
      outcome_summary: summaryFromOutcomes(decision.evaluationStatus, [outcome]),
      outcomes: [outcome],
      affected_card_keys: outcome.card_key ? [outcome.card_key] : [],
      delivery_ids: [delivery.delivery_id],
      gap: null,
    }
  }

  private appendOutcomeDelta(
    listener: EventerListener,
    decision: ReturnType<typeof evaluateWatch>,
    delivery: EventerDelivery | null,
    changes: EventerChange[],
    nowIso: string,
    nowMs: number,
  ): EventerDelta {
    const entry = delivery && this.timeHistoryEntry(listener, decision, delivery, nowIso)
    if (entry) return this.appendHistoryAndDelta(entry, changes, nowIso, nowMs).delta
    return this.appendMatchDelta(
      delivery?.match_event_id ?? null,
      delivery && decision.outcome ? [{ ...decision.outcome, delivery_id: delivery.delivery_id }] : [],
      changes, nowIso, nowMs,
    )
  }

  private appendHistoryAndDelta(
    entryInput: Omit<EventerHistoryEntry, 'cursor' | 'sequence'>,
    extraChanges: EventerChange[],
    nowIso: string,
    nowMs: number,
  ): { entry: EventerHistoryEntry; delta: EventerDelta } {
    const { seq, cursor, prevCursor } = this.nextFeedSeq()
    const entry: EventerHistoryEntry = {
      ...entryInput,
      cursor,
      sequence: seq,
    }
    this.db.prepare(`
      INSERT INTO eventer_history (sequence, cursor, recorded_at, recorded_at_ms, kind, event_id, entry_json)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(seq, cursor, entry.recorded_at, nowMs, entry.kind, entry.event?.event_id ?? null, JSON.stringify(entry))

    const delta: EventerDelta = {
      schema: EVENTER_CONTRACT_SCHEMA,
      server_time: nowIso,
      previous_cursor: prevCursor,
      cursor,
      sequence: seq,
      replay_side_effects: false,
      changes: [{ kind: 'event_evaluated', entry }, ...extraChanges],
    }
    this.db.prepare(`
      INSERT INTO eventer_deltas (sequence, cursor, previous_cursor, recorded_at, recorded_at_ms, delta_json)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(seq, cursor, prevCursor, nowIso, nowMs, JSON.stringify(delta))
    return { entry, delta }
  }

  private pruneRetention(nowMs: number): void {
    const cutoffMs = this.maxAgeMs === null ? null : nowMs - this.maxAgeMs

    // Prune eventer_history independently by maxEvents and maxAgeMs.
    const historyCount = (this.db.prepare('SELECT COUNT(*) AS n FROM eventer_history').get() as { n: number }).n
    let historyEvictSeq = 0
    if (historyCount > this.maxEvents) {
      const excess = historyCount - this.maxEvents
      const row = this.db.prepare('SELECT sequence FROM eventer_history ORDER BY sequence ASC LIMIT 1 OFFSET ?').get(excess - 1) as { sequence: number } | undefined
      if (row) historyEvictSeq = Math.max(historyEvictSeq, row.sequence)
    }
    if (cutoffMs !== null) {
      const row = this.db.prepare('SELECT MAX(sequence) AS seq FROM eventer_history WHERE recorded_at_ms < ?').get(cutoffMs) as { seq: number | null } | undefined
      if (row?.seq) historyEvictSeq = Math.max(historyEvictSeq, row.seq)
    }
    if (historyEvictSeq > 0) {
      this.db.prepare('DELETE FROM eventer_history WHERE sequence <= ?').run(historyEvictSeq)
      this.db.prepare('UPDATE eventer_feed_meta SET evicted_through_seq = MAX(evicted_through_seq, ?) WHERE id = 1').run(historyEvictSeq)
    }

    // Prune eventer_deltas independently by maxDeltas and maxAgeMs so delta bursts never crowd out history.
    const deltaCount = (this.db.prepare('SELECT COUNT(*) AS n FROM eventer_deltas').get() as { n: number }).n
    let deltaEvictSeq = 0
    if (deltaCount > this.maxDeltas) {
      const excess = deltaCount - this.maxDeltas
      const row = this.db.prepare('SELECT sequence FROM eventer_deltas ORDER BY sequence ASC LIMIT 1 OFFSET ?').get(excess - 1) as { sequence: number } | undefined
      if (row) deltaEvictSeq = Math.max(deltaEvictSeq, row.sequence)
    }
    if (cutoffMs !== null) {
      const row = this.db.prepare('SELECT MAX(sequence) AS seq FROM eventer_deltas WHERE recorded_at_ms < ?').get(cutoffMs) as { seq: number | null } | undefined
      if (row?.seq) deltaEvictSeq = Math.max(deltaEvictSeq, row.seq)
    }
    if (deltaEvictSeq > 0) {
      this.db.prepare('DELETE FROM eventer_deltas WHERE sequence <= ?').run(deltaEvictSeq)
      this.db.prepare('UPDATE eventer_feed_meta SET deltas_evicted_through_seq = MAX(deltas_evicted_through_seq, ?) WHERE id = 1').run(deltaEvictSeq)
    }

    // Prune processed-event dedupe keys and closed watches beyond a window safely longer than stream retention.
    if (this.processedRetentionMs !== null) {
      const processedCutoffIso = new Date(nowMs - this.processedRetentionMs).toISOString()
      this.db.prepare('DELETE FROM eventer_processed_events WHERE processed_at < ?').run(processedCutoffIso)
    }
    if (this.closedWatchRetentionMs !== null) {
      const closedCutoffIso = new Date(nowMs - this.closedWatchRetentionMs).toISOString()
      this.db.prepare(`
        DELETE FROM card_notices WHERE batch IS NULL AND id IN (
          SELECT delivery_id FROM eventer_deliveries WHERE status = 'obsolete'
        )
      `).run()
      this.db.prepare(`
        DELETE FROM eventer_deliveries WHERE status IN ('accepted', 'obsolete') AND updated_at < ?
          AND EXISTS (
            SELECT 1 FROM eventer_listeners l
            WHERE l.listener_id = eventer_deliveries.listener_id
              AND l.card_binding_json IS NOT NULL AND ${hasWakeClaim('l')}
              AND (eventer_deliveries.status = 'obsolete' OR l.status NOT IN ('cancelled', 'expired'))
          )
      `).run(closedCutoffIso)
      const prunable = this.db.prepare(`
        SELECT l.listener_id FROM eventer_listeners l
        WHERE l.status IN ('matched', 'timed_out', 'expired', 'cancelled', 'failed_to_arm')
          AND l.updated_at < ?
          AND NOT (l.card_binding_json IS NOT NULL AND ${hasWakeClaim('l')} AND NOT EXISTS (
            SELECT 1 FROM eventer_listeners newer
            WHERE json_extract(newer.card_binding_json, '$.card_id') = json_extract(l.card_binding_json, '$.card_id')
              AND (newer.armed_at_ms, newer.rowid) > (l.armed_at_ms, l.rowid)
              AND (json_extract(newer.card_binding_json, '$.wait_generation') <> json_extract(l.card_binding_json, '$.wait_generation')
                OR ${hasCardClaim('newer')})
          ))
          AND NOT EXISTS (
            SELECT 1 FROM eventer_deliveries d
            WHERE d.listener_id = l.listener_id
              AND d.status IN ('pending', 'retrying', 'parked')
          )
      `).all(closedCutoffIso) as Array<{ listener_id: string }>
      for (const row of prunable) {
        this.db.prepare('DELETE FROM eventer_deliveries WHERE listener_id = ?').run(row.listener_id)
        this.db.prepare('DELETE FROM eventer_reservations WHERE listener_id = ?').run(row.listener_id)
        this.db.prepare('DELETE FROM eventer_listeners WHERE listener_id = ?').run(row.listener_id)
      }
    }

    // Stream gaps remain until both outside maxAgeMs AND older than any live watch's window.
    if (this.maxAgeMs !== null) {
      const liveRows = this.db.prepare(
        "SELECT armed_at_ms, condition_json FROM eventer_listeners WHERE status IN ('armed', 'paused')",
      ).all() as Array<{ armed_at_ms: number; condition_json: string }>
      let earliestLiveNeedMs = Infinity
      for (const row of liveRows) {
        earliestLiveNeedMs = Math.min(earliestLiveNeedMs, Number(row.armed_at_ms))
        const cond = JSON.parse(row.condition_json) as EventerCondition
        if (cond.type === 'missing_expected_event') {
          earliestLiveNeedMs = Math.min(earliestLiveNeedMs, Date.parse(cond.deadline_at) - cond.window_ms)
        }
      }
      const streamAgeCutoffMs = Math.min(nowMs - this.maxAgeMs, earliestLiveNeedMs)
      this.db.prepare("DELETE FROM eventer_gaps WHERE owner = 'stream' AND detected_at_ms < ?").run(streamAgeCutoffMs)
    }

    // Enforce bounded stream-gap storage; if truncated, record an unknown-before coverage floor.
    const streamGapCount = (this.db.prepare("SELECT COUNT(*) AS n FROM eventer_gaps WHERE owner = 'stream'").get() as { n: number }).n
    if (streamGapCount > this.maxStreamGaps) {
      const excess = streamGapCount - this.maxStreamGaps
      const oldest = this.db.prepare(
        "SELECT gap_id, detected_at_ms FROM eventer_gaps WHERE owner = 'stream' ORDER BY detected_at_ms ASC, gap_id ASC LIMIT ?",
      ).all(excess) as Array<{ gap_id: string; detected_at_ms: number }>
      if (oldest.length > 0) {
        const evictedThroughMs = Math.max(...oldest.map(r => Number(r.detected_at_ms)))
        const delStmt = this.db.prepare('DELETE FROM eventer_gaps WHERE gap_id = ?')
        for (const r of oldest) delStmt.run(r.gap_id)

        const prevFloor = this.db.prepare("SELECT detected_at_ms FROM eventer_gaps WHERE gap_id = 'gap:stream:evicted-before'")
          .get() as { detected_at_ms: number } | undefined
        const nextFloorMs = Math.max(evictedThroughMs, prevFloor?.detected_at_ms ?? -Infinity)
        const floorIso = new Date(nextFloorMs).toISOString()
        const floorGap: EventerCoverageGap = {
          gap_id: 'gap:stream:evicted-before',
          source_id: null,
          reason: 'history_evicted',
          expected_count: null,
          accounted_count: null,
          missing_count: null,
          from_cursor: null,
          to_cursor: floorIso,
          detected_at: floorIso,
          detail: `Stream coverage before ${floorIso} is unknown (stream gap limit reached)`,
        }
        this.db.prepare(`
          INSERT INTO eventer_gaps (gap_id, owner, detected_at_ms, gap_json)
          VALUES ('gap:stream:evicted-before', 'system', ?, ?)
          ON CONFLICT(gap_id) DO UPDATE SET owner = 'system', detected_at_ms = excluded.detected_at_ms, gap_json = excluded.gap_json
        `).run(nextFloorMs, JSON.stringify(floorGap))
      }
    }
  }

  private rowToStoredWatch(row: Record<string, unknown>): StoredWatch {
    const listener: EventerListener = {
      listener_id: String(row.listener_id),
      revision: Number(row.revision),
      operation_id: String(row.operation_id),
      caller: JSON.parse(String(row.caller_json)) as EventerCaller,
      family: String(row.family) as EventerFamily,
      label: String(row.label),
      condition: JSON.parse(String(row.condition_json)) as EventerCondition,
      lifetime: JSON.parse(String(row.lifetime_json)) as EventerLifetime,
      armed_at: String(row.armed_at),
      status: String(row.status) as EventerListener['status'],
      status_reason: row.status_reason === null ? null : String(row.status_reason),
      action: JSON.parse(String(row.action_json)) as EventerListenerAction,
      card_binding: row.card_binding_json === null ? null : JSON.parse(String(row.card_binding_json)) as EventerListener['card_binding'],
      partial_state: row.partial_state_json === null ? null : JSON.parse(String(row.partial_state_json)) as EventerListener['partial_state'],
    }
    return {
      listener,
      armed_at_ms: Number(row.armed_at_ms),
      armed_after_seq: Number(row.armed_after_seq),
      progress: JSON.parse(String(row.progress_json)) as WatchProgress,
      due_at_ms: row.due_at_ms === null ? null : Number(row.due_at_ms),
    }
  }

  private rowToDelivery(row: Record<string, unknown>): StoredDeliveryRecord {
    const delivery: EventerDelivery = {
      delivery_id: String(row.delivery_id),
      action_id: String(row.action_id),
      listener_id: String(row.listener_id),
      listener_revision: Number(row.listener_revision),
      cause: String(row.cause) as 'match' | 'timeout',
      match_event_id: row.match_event_id === null ? null : String(row.match_event_id),
      card_id: row.card_id === null ? null : String(row.card_id),
      card_key: row.card_key === null ? null : String(row.card_key),
      owner: row.owner === null ? null : String(row.owner),
      waiting_on: row.waiting_on_json === null ? null : JSON.parse(String(row.waiting_on_json)) as EventerDelivery['waiting_on'],
      recipient: JSON.parse(String(row.recipient_json)) as EventerRecipientTarget,
      status: String(row.status) as EventerDelivery['status'],
      parked_reason: row.parked_reason === null ? null : String(row.parked_reason),
      attempts: JSON.parse(String(row.attempts_json)) as EventerDeliveryAttempt[],
      acceptance: JSON.parse(String(row.acceptance_json)) as EventerDelivery['acceptance'],
      execution: JSON.parse(String(row.execution_json)) as EventerDelivery['execution'],
    }
    return {
      delivery,
      cycle_attempts: Number(row.cycle_attempts),
      cycle_start: Number(row.cycle_start),
      idempotency_key: String(row.idempotency_key),
      action_kind: String(row.action_kind) as EventerListenerAction['kind'],
      message: String(row.message),
      webhook_token_file: row.webhook_token_file === null ? null : String(row.webhook_token_file),
      next_attempt_at_ms: row.next_attempt_at_ms === null ? null : Number(row.next_attempt_at_ms),
      broker_receipt: row.broker_receipt_json ? JSON.parse(String(row.broker_receipt_json)) as BrokerInboxReceipt : null,
      resolve_stage: row.resolve_stage === null || row.resolve_stage === undefined ? null : String(row.resolve_stage),
    }
  }

  private rowToCardWaitIntent(row: Record<string, unknown>): CardWaitIntent {
    const caller = JSON.parse(String(row.caller_json)) as EventerCaller
    return {
      operation_id: String(row.operation_id),
      jira_actor: String(row.jira_actor ?? caller.id),
      request_signature: String(row.request_signature),
      card_id: String(row.card_id),
      issue_id: String(row.issue_id),
      card_key: String(row.card_key),
      expected_from_status: String(row.expected_from_status),
      expected_owner: row.expected_owner === null ? null : String(row.expected_owner),
      pre_wait_generation: row.pre_wait_generation === null ? null : String(row.pre_wait_generation),
      wait_generation: row.wait_generation === null ? null : String(row.wait_generation),
      blocker: JSON.parse(String(row.blocker_json)) as CardWaitBlocker,
      next_check_in: String(row.next_check_in),
      listener_id: String(row.listener_id),
      caller,
      family: String(row.family) as EventerFamily,
      label: String(row.label),
      condition: JSON.parse(String(row.condition_json)) as EventerCondition,
      lifetime: JSON.parse(String(row.lifetime_json)) as EventerLifetime,
      action: JSON.parse(String(row.action_json)) as EventerListenerAction,
      target: JSON.parse(String(row.target_json)) as ResolvedTargetBinding,
      waiting_on: JSON.parse(String(row.waiting_on_json)) as EventerWaitingOn,
      phase: String(row.phase) as CardWaitIntentPhase,
      status_reason: row.status_reason === null ? null : String(row.status_reason),
      armed_after_seq: row.armed_after_seq === null ? null : Number(row.armed_after_seq),
      armed_at_ms: row.armed_at_ms === null ? null : Number(row.armed_at_ms),
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
    }
  }

  private readStatesMap(): Map<string, EventerStateObservation> {
    const rows = this.db.prepare('SELECT topic, state_json FROM eventer_states').all() as Array<{ topic: string; state_json: string }>
    return new Map(rows.map(r => [r.topic, JSON.parse(r.state_json) as EventerStateObservation]))
  }

  private readSourcesMap(nowMs?: number): Map<string, EventerSourceHealth> {
    const rows = this.db.prepare('SELECT source_id, health_json FROM eventer_sources').all() as Array<{ source_id: string; health_json: string }>
    return new Map(rows.map(r => {
      const parsed = JSON.parse(r.health_json) as EventerSourceHealth
      return [r.source_id, nowMs === undefined ? parsed : effectiveSourceHealth(parsed, nowMs)]
    }))
  }

  private boundListenersByCard(): Map<string, string[]> {
    const rows = this.db.prepare(`
      SELECT listener_id, card_binding_json FROM eventer_listeners
      WHERE card_binding_json IS NOT NULL AND status IN ('armed', 'paused', 'matched')
    `).all() as Array<{ listener_id: string; card_binding_json: string }>
    const byRef = new Map<string, Set<string>>()
    const add = (ref: string, listenerId: string) => {
      let set = byRef.get(ref)
      if (!set) {
        set = new Set()
        byRef.set(ref, set)
      }
      set.add(listenerId)
    }
    for (const row of rows) {
      const binding = JSON.parse(row.card_binding_json) as NonNullable<EventerListener['card_binding']>
      add(binding.card_id, row.listener_id)
      add(binding.card_key, row.listener_id)
    }
    return new Map([...byRef.entries()].map(([ref, ids]) => [ref, [...ids].sort()]))
  }

  private readGaps(owner?: 'stream' | 'accounting' | 'system'): EventerCoverageGap[] {
    const rows = (owner
      ? this.db.prepare('SELECT gap_json FROM eventer_gaps WHERE owner = ? ORDER BY detected_at_ms ASC').all(owner)
      : this.db.prepare('SELECT gap_json FROM eventer_gaps ORDER BY detected_at_ms ASC').all()) as Array<{ gap_json: string }>
    return rows.map(r => JSON.parse(r.gap_json) as EventerCoverageGap)
  }

  private reserveNotice(delivery: EventerDelivery, target: ResolvedTargetBinding, now: number) {
    const { journalPath, cardNotices } = this.options
    const recipient = target.recipient
    const route = recipient.kind === 'mate' ? recipient.mate
      : recipient.kind === 'worker' ? recipient.home.split('/').filter(Boolean).pop()
      : recipient.kind === 'bot' && !target.webhookUrl && recipient.route.startsWith('inbox.mate.')
        ? recipient.route.slice('inbox.mate.'.length) : undefined
    if (!route || !journalPath || !delivery.match_event_id || !recipientNames(cardNotices, route, now)) return
    // The broker intentionally strips comment bodies and authors. Only trust the local journal.
    let event
    try {
      const journal = new Journal(journalPath, { readOnly: true, busyTimeoutMs: 0 })
      try { event = journal.inspect(delivery.match_event_id) } finally { journal.close() }
    } catch {
      return // Missing attribution must never delay a wake.
    }
    if (event?.source?.provider !== 'jira') return
    const { rule, notice } = classifyNotice(cardNotices, route, event, now)
    if (rule === 'self') {
      delivery.status = 'obsolete'
      delivery.parked_reason = 'Own card activity'
    }
    if (notice) holdNotice(this.db, delivery.delivery_id, 'listener', route, notice, now)
  }

  noticeFor(id: string, now: number) {
    const row = this.db.prepare('SELECT batch, body, route, due FROM card_notices WHERE id=?').get(id)
    if (!row) return
    if (row.batch) return row.body ? { body: String(row.body) } : { ready: false }
    return { ready: Number(row.due) <= now || !recipientNames(this.options.cardNotices, row.route, now) }
  }

  prepareNoticeDeliveries(ids: Set<string>, now: number): string[] {
    if (!ids.size) return []
    return this.inTx(() => {
      prepareNotices(this.db, 'listener', this.options.cardNotices, now, ids)
      return (this.db.prepare('SELECT id FROM card_notices WHERE body IS NOT NULL').all() as { id: string }[])
        .map(row => row.id).filter(id => ids.has(id))
    })
  }

  private insertDeliveryForReservation(
    listener: EventerListener,
    reservation: NonNullable<ReturnType<typeof evaluateWatch>['reservation']>,
    target: { recipient: EventerRecipientTarget; webhookTokenFile?: string },
    nowIso: string,
    nowMs: number,
  ): EventerDelivery | null {
    const inserted = this.db.prepare(`
      INSERT INTO eventer_reservations (listener_id, listener_revision, reservation_key, cause, match_event_id, delivery_id, reserved_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(listener_id, listener_revision, reservation_key) DO NOTHING
    `)
    const deliveryId = deterministicId('del', listener.listener_id, listener.revision, reservation.cause, reservation.matchEventId ?? 'timeout')
    const actionId = deterministicId('act', listener.listener_id, listener.revision, reservation.cause, reservation.matchEventId ?? 'timeout')
    const idempotencyKey = deterministicId('tinstar-ev', deliveryId, actionId)
    const res = inserted.run(
      listener.listener_id,
      listener.revision,
      reservation.reservationKey,
      reservation.cause,
      reservation.matchEventId,
      deliveryId,
      nowIso,
    )
    if (res.changes === 0) return null

    const intentRow = listener.card_binding
      ? this.db.prepare('SELECT expected_owner, waiting_on_json FROM eventer_card_wait_intents WHERE listener_id = ? LIMIT 1')
          .get(listener.listener_id) as { expected_owner: string | null; waiting_on_json: string } | undefined
      : undefined
    const delivery: EventerDelivery = {
      delivery_id: deliveryId,
      action_id: actionId,
      listener_id: listener.listener_id,
      listener_revision: listener.revision,
      cause: reservation.cause,
      match_event_id: reservation.matchEventId,
      card_id: listener.card_binding?.card_id ?? null,
      card_key: listener.card_binding?.card_key ?? null,
      owner: intentRow?.expected_owner ?? null,
      waiting_on: intentRow?.waiting_on_json ? JSON.parse(intentRow.waiting_on_json) as EventerWaitingOn : null,
      recipient: target.recipient,
      status: 'pending',
      parked_reason: null,
      attempts: [],
      acceptance: { accepted: false, accepted_at: null, receipt_id: null, via: null },
      execution: { status: 'not_started', observed_at: null, evidence_pointer: null, summary: null },
    }
    const includeReasonInMessage =
      reservation.cause === 'timeout' ||
      listener.condition.type === 'date_time' ||
      listener.condition.type === 'missing_expected_event'
    if (!includeReasonInMessage && listener.action.kind !== 'resolve_wait' && listener.action.kind !== 'webhook') {
      this.reserveNotice(delivery, target, nowMs)
    }
    const baseMessage = listener.action.message
      ? (includeReasonInMessage ? `${listener.action.message} (${reservation.reason})` : listener.action.message)
      : `${listener.label}: ${reservation.reason}`
    const message = baseMessage.slice(0, 4000)
    this.db.prepare(`
      INSERT INTO eventer_deliveries (
        delivery_id, action_id, idempotency_key, listener_id, listener_revision, cause,
        match_event_id, card_id, card_key, owner, waiting_on_json, recipient_json,
        action_kind, message, webhook_token_file, status, parked_reason, next_attempt_at_ms,
        attempts_json, acceptance_json, execution_json, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      delivery.delivery_id,
      delivery.action_id,
      idempotencyKey,
      delivery.listener_id,
      delivery.listener_revision,
      delivery.cause,
      delivery.match_event_id,
      delivery.card_id,
      delivery.card_key,
      delivery.owner,
      delivery.waiting_on ? JSON.stringify(delivery.waiting_on) : null,
      JSON.stringify(delivery.recipient),
      listener.action.kind,
      message,
      target.webhookTokenFile ?? null,
      delivery.status,
      delivery.parked_reason,
      nowMs,
      JSON.stringify(delivery.attempts),
      JSON.stringify(delivery.acceptance),
      JSON.stringify(delivery.execution),
      nowIso,
    )
    this.db.prepare(`
      INSERT INTO eventer_targets (target_id, recipient_json) VALUES (?, ?)
      ON CONFLICT(target_id) DO UPDATE SET recipient_json = excluded.recipient_json
    `).run(target.recipient.target_id, JSON.stringify(target.recipient))
    return delivery
  }

  upsertTarget(recipient: EventerRecipientTarget): void {
    this.db.prepare(`
      INSERT INTO eventer_targets (target_id, recipient_json) VALUES (?, ?)
      ON CONFLICT(target_id) DO UPDATE SET recipient_json = excluded.recipient_json
    `).run(recipient.target_id, JSON.stringify(recipient))
  }

  recordCoverageGap(gap: EventerCoverageGap, nowMs = this.now()): { entry: EventerHistoryEntry; delta: EventerDelta } {
    const nowIso = new Date(nowMs).toISOString()
    const res = this.inTx(() => {
      this.db.prepare(`
        INSERT INTO eventer_gaps (gap_id, owner, detected_at_ms, gap_json)
        VALUES (?, 'stream', ?, ?)
        ON CONFLICT(gap_id) DO UPDATE SET owner = 'stream', detected_at_ms = excluded.detected_at_ms, gap_json = excluded.gap_json
      `).run(gap.gap_id, Date.parse(gap.detected_at), JSON.stringify(gap))
      this.latchAbsenceGaps(nowMs)
      const built = this.appendHistoryAndDelta({
        recorded_at: nowIso,
        kind: 'coverage_gap',
        event: null,
        evaluation_status: 'partial_coverage',
        outcome_summary: 'coverage_gap',
        outcomes: [],
        affected_card_keys: [],
        delivery_ids: [],
        gap,
      }, [{ kind: 'coverage_gap_recorded', gap }], nowIso, nowMs)
      this.pruneRetention(nowMs)
      return built
    })
    this.emitDeltas([res.delta])
    return res
  }

  recordPreAccountingNoticeOnce(
    accountingFromSeq: number,
    startedAt: string,
    nowMs = this.now(),
  ): { recorded: boolean } {
    if (accountingFromSeq <= 0) return { recorded: false }
    const nowIso = new Date(nowMs).toISOString()
    let emitDelta: EventerDelta | null = null
    const recorded = this.inTx(() => {
      const meta = this.db.prepare('SELECT pre_accounting_reported_seq FROM eventer_feed_meta WHERE id = 1')
        .get() as { pre_accounting_reported_seq: number }
      if (meta.pre_accounting_reported_seq >= accountingFromSeq) return false
      this.db.prepare('UPDATE eventer_feed_meta SET pre_accounting_reported_seq = ? WHERE id = 1').run(accountingFromSeq)
      const gap: EventerCoverageGap = {
        gap_id: `gap:pre-accounting:${accountingFromSeq}`,
        source_id: null,
        reason: 'unobserved_window',
        expected_count: null,
        accounted_count: null,
        missing_count: null,
        from_cursor: '0',
        to_cursor: String(accountingFromSeq),
        detected_at: nowIso,
        detail: `not observed before ${startedAt}`,
      }
      const built = this.appendHistoryAndDelta({
        recorded_at: nowIso,
        kind: 'coverage_gap',
        event: null,
        evaluation_status: 'partial_coverage',
        outcome_summary: 'coverage_gap',
        outcomes: [],
        affected_card_keys: [],
        delivery_ids: [],
        gap,
      }, [{ kind: 'coverage_gap_recorded', gap }], nowIso, nowMs)
      this.pruneRetention(nowMs)
      emitDelta = built.delta
      return true
    })
    if (emitDelta) this.emitDeltas([emitDelta])
    return { recorded }
  }

  private latchExpiredSource(source: EventerSourceHealth | undefined, nowMs: number): void {
    if (source && !isBoardSource(source) && (source.health === 'stale' || effectiveSourceHealth(source, nowMs).health !== source.health)) {
      this.latchAbsenceGaps(nowMs)
    }
  }

  private latchAbsenceGaps(nowMs: number, lateFailure?: EventerSourceHealth & { untilMs: number }): void {
    const rows = this.db.prepare(`
      SELECT * FROM eventer_listeners WHERE status = 'armed'
        AND json_extract(condition_json, '$.type') = 'missing_expected_event'
        AND NOT json_extract(progress_json, '$.missing_had_gap')
    `).all() as Array<Record<string, unknown>>
    if (!rows.length) return
    const sources = this.readSourcesMap()
    const gaps = this.readGaps()
    for (const row of rows) {
      const watch = this.rowToStoredWatch(row)
      if (lateFailure) {
        const { condition } = watch.listener
        if (condition.type !== 'missing_expected_event' || (condition.family && condition.family !== lateFailure.family) ||
            condition.filters.some(f => f.field === 'source_id' && !matchesValue(f, lateFailure.source_id))) continue
        const deadline = Date.parse(condition.deadline_at)
        const start = Math.max(watch.armed_at_ms, deadline - condition.window_ms)
        if (nowMs > deadline || (nowMs < start && lateFailure.untilMs <= start)) continue
      }
      const reason = lateFailure ? lateFailure.reason : absenceCoverageFailure(watch, sources, gaps, nowMs)
      if (!reason) continue
      watch.progress.missing_had_gap = true
      watch.progress.missing_gap_reason = reason
      this.db.prepare('UPDATE eventer_listeners SET progress_json = ? WHERE listener_id = ?')
        .run(JSON.stringify(watch.progress), watch.listener.listener_id)
    }
  }

  private scanReport(report: EventerSourceHealth, prev: EventerSourceHealth | undefined, nowMs: number) {
    const observed = Date.parse(report.last_observed_at ?? '')
    const freshUntil = Date.parse(report.fresh_until ?? '')
    if (!(observed <= nowMs + workflowInterval * 1000 && freshUntil > observed)) return null
    const reason = eventerSourceHealthSchema.shape.reason.safeParse(report.reason)
    const scan = { ...report, reason: report.health === 'ok' ? null : reason.data ?? 'Could not read all CI runs' }
    const latest = prev?.workflow_scan && prev.last_observed_at ? Date.parse(prev.last_observed_at) : null
    if (latest !== null && latest >= observed) {
      if (scan.health === 'partial' || scan.health === 'unavailable') {
        this.latchAbsenceGaps(observed, { ...scan, untilMs: Math.min(latest, freshUntil) })
      }
      return null
    }
    return scan
  }

  syncJournalAccounting(
    sources: readonly EventerSourceHealth[],
    expectedJournalTotal: number,
    nowMs = this.now(),
    deconfigured: readonly { source_id: string; expected: number; accounted: number }[] = [],
  ): ReturnType<typeof reconcileJournalAccounting> {
    const nowIso = new Date(nowMs).toISOString()
    const deltas: EventerDelta[] = []
    const reconciliation = this.inTx(() => {
      const existingSources = this.readSourcesMap()
      const effectiveSources = sources.map(report => {
        const prev = existingSources.get(report.source_id)
        if (report.workflow_scan) {
          const scan = this.scanReport(report, prev, nowMs)
          if (scan) return effectiveSourceHealth(scan, nowMs)
          if (prev) return effectiveSourceHealth({ ...prev, journal_accounting: report.journal_accounting }, nowMs)
          return { ...report, health: 'unknown' as const, reason: null, last_observed_at: null, last_success_at: null, fresh_until: null }
        }
        // Journal accounting can repeat the same poll without the state frame's deadline.
        const samePoll = report.health === 'ok' && report.fresh_until === null && prev?.fresh_until &&
          report.last_success_at === prev.last_success_at
        return effectiveSourceHealth(samePoll ? { ...report, fresh_until: prev.fresh_until } : report, nowMs)
      })
      const reconciliation = reconcileJournalAccounting(effectiveSources, expectedJournalTotal, nowIso)
      let removed = false
      for (const { source_id, expected, accounted } of deconfigured) {
        if (existingSources.has(source_id)) {
          this.latchExpiredSource(existingSources.get(source_id), nowMs)
          this.db.prepare('DELETE FROM eventer_sources WHERE source_id = ?').run(source_id)
          removed = true
        }
        if (accounted >= expected) continue
        reconciliation.status = 'coverage_gap'
        reconciliation.gaps.push({
          gap_id: `gap:retired:${source_id}`, source_id, reason: 'dropped_events',
          expected_count: expected, accounted_count: accounted, missing_count: expected - accounted,
          from_cursor: null, to_cursor: null, detected_at: nowIso,
          detail: `Accounted ${accounted} of ${expected} journal events for deconfigured source ${source_id}`,
        })
      }
      const existingGaps = new Map(this.readGaps('accounting').map(g => [g.gap_id, g]))
      const meta = this.db.prepare('SELECT expected_journal_total FROM eventer_feed_meta WHERE id = 1')
        .get() as { expected_journal_total: number | null }
      if (meta.expected_journal_total !== expectedJournalTotal) {
        this.db.prepare('UPDATE eventer_feed_meta SET expected_journal_total = ? WHERE id = 1').run(expectedJournalTotal)
      }

      const changes: EventerChange[] = []
      for (const source of effectiveSources) {
        const prev = existingSources.get(source.source_id)
        const changed = !prev || canonicalSourceSignature(prev) !== canonicalSourceSignature(source)
        if (changed) {
          changes.push({ kind: 'source_health_changed', source })
        }
        // Keep stored source timestamps fresh even when no semantic health change occurred.
        if (
          changed ||
          prev?.last_observed_at !== source.last_observed_at ||
          prev?.last_success_at !== source.last_success_at
        ) {
          this.latchExpiredSource(prev, nowMs)
          this.db.prepare(`
            INSERT INTO eventer_sources (source_id, health_json, updated_at)
            VALUES (?, ?, ?)
            ON CONFLICT(source_id) DO UPDATE SET health_json = excluded.health_json, updated_at = excluded.updated_at
          `).run(source.source_id, JSON.stringify(source), nowIso)
        }
      }

      const nextGapIds = new Set(reconciliation.gaps.map(g => g.gap_id))
      let gapsModified = existingGaps.size !== reconciliation.gaps.length ||
        [...existingGaps.keys()].some(id => !nextGapIds.has(id))
      for (const gap of reconciliation.gaps) {
        const prevGap = existingGaps.get(gap.gap_id)
        if (!prevGap || canonicalGapSignature(prevGap) !== canonicalGapSignature(gap)) {
          changes.push({ kind: 'coverage_gap_recorded', gap })
          gapsModified = true
        }
      }
      if (gapsModified) {
        this.db.prepare("DELETE FROM eventer_gaps WHERE owner = 'accounting'").run()
        for (const gap of reconciliation.gaps) {
          const existingSame = existingGaps.get(gap.gap_id)
          const persisted = existingSame && canonicalGapSignature(existingSame) === canonicalGapSignature(gap)
            ? existingSame
            : gap
          this.db.prepare("INSERT INTO eventer_gaps (gap_id, owner, detected_at_ms, gap_json) VALUES (?, 'accounting', ?, ?)")
            .run(persisted.gap_id, Date.parse(persisted.detected_at), JSON.stringify(persisted))
        }
      }

      if (removed || changes.length) this.latchAbsenceGaps(nowMs)
      if (changes.length) {
        deltas.push(this.appendDelta(changes, nowIso, nowMs))
        this.pruneRetention(nowMs)
      }
      return reconciliation
    })
    this.emitDeltas(deltas)
    return reconciliation
  }

  private validateConditionAndLifetime(condition: EventerCondition, lifetime: EventerLifetime, nowMs: number): void {
    const issue = checkListenerCondition(condition)
    if (issue) throw new EventerValidationError(issue)
    if (
      (condition.type === 'missing_expected_event' || condition.type === 'date_time') &&
      (lifetime.kind === 'until_date' || lifetime.kind === 'until_cancelled')
    ) {
      throw new EventerValidationError(
        `Condition "${condition.type}" happens once and cannot use repeating lifetime "${lifetime.kind}"; use "once" or "once_with_deadline".`,
      )
    }
    if (condition.type === 'date_time') {
      if (!isValidIanaTimezone(condition.timezone)) {
        throw new EventerValidationError(`Invalid IANA timezone: ${condition.timezone}`)
      }
      if (condition.mode === 'at' && Date.parse(condition.at) < nowMs) {
        throw new EventerValidationError(`Target date_time ${condition.at} is in the past for mode "at"`)
      }
    }
    if (condition.type === 'count' && condition.timezone && !isValidIanaTimezone(condition.timezone)) {
      throw new EventerValidationError(`Invalid IANA timezone: ${condition.timezone}`)
    }
    if (lifetime.kind === 'once_with_deadline' && Date.parse(lifetime.deadline_at) <= nowMs) {
      throw new EventerValidationError(`Deadline ${lifetime.deadline_at} must be in the future`)
    }
    if (lifetime.kind === 'until_date' && Date.parse(lifetime.expires_at) <= nowMs) {
      throw new EventerValidationError(`Expiry ${lifetime.expires_at} must be in the future`)
    }
  }

  registerWatch(
    input: WatchRegistrationInput,
    nowMs = this.now(),
  ): {
    duplicate: boolean
    listener: EventerListener
    delivery: EventerDelivery | null
    target: EventerRecipientTarget
  } {
    const signature = canonicalConditionSignature(input)
    const nowIso = new Date(nowMs).toISOString()
    const family = input.family ?? inferFamily(input.condition)

    let emitDelta: EventerDelta | null = null
    const outcome = this.inTx(() => {
      if (this.db.prepare('SELECT 1 FROM eventer_manual_wait_exceptions WHERE operation_id = ?').get(input.operation_id)) {
        throw new EventerOperationConflictError('Operation ID was already used for a manual exception')
      }
      if (this.db.prepare('SELECT 1 FROM eventer_card_wait_intents WHERE operation_id = ?').get(input.operation_id)) {
        throw new EventerOperationConflictError('Operation ID was already used for a card wait')
      }
      const existing = this.db.prepare('SELECT * FROM eventer_listeners WHERE operation_id = ?').get(input.operation_id) as Record<string, unknown> | undefined
      if (existing) {
        if (String(existing.request_signature) !== signature) {
          throw new EventerOperationConflictError(`operation_id "${input.operation_id}" was already used for a different subscription`)
        }
        const stored = this.rowToStoredWatch(existing)
        const delRow = this.db.prepare('SELECT * FROM eventer_deliveries WHERE listener_id = ? AND listener_revision = ? LIMIT 1')
          .get(stored.listener.listener_id, stored.listener.revision) as Record<string, unknown> | undefined
        return {
          duplicate: true,
          listener: stored.listener,
          delivery: delRow ? this.rowToDelivery(delRow).delivery : null,
          target: input.target.recipient,
        }
      }

      this.validateConditionAndLifetime(input.condition, input.lifetime, nowMs)

      const feedMeta = this.db.prepare('SELECT last_seq FROM eventer_feed_meta WHERE id = 1').get() as { last_seq: number }
      const listenerId = deterministicId('sub', input.operation_id)
      const initialProgress = createInitialProgress()
      const normalizedAction: EventerListenerAction = {
        kind: input.action.kind,
        target_id: input.target.recipient.target_id,
        ...(input.action.message ? { message: input.action.message } : {}),
      }
      const listener: EventerListener = {
        listener_id: listenerId,
        revision: 1,
        operation_id: input.operation_id,
        caller: input.caller,
        family,
        label: input.label,
        condition: input.condition,
        lifetime: input.lifetime,
        armed_at: nowIso,
        status: 'armed',
        status_reason: null,
        action: normalizedAction,
        card_binding: null,
        partial_state: null,
      }
      const watch: StoredWatch = {
        listener,
        armed_at_ms: nowMs,
        armed_after_seq: feedMeta.last_seq,
        progress: initialProgress,
        due_at_ms: computeNextDueAtMs(input.condition, input.lifetime, initialProgress, null),
      }
      const currentStates = this.readStatesMap()
      const sourceHealth = this.readSourcesMap()
      const decision = evaluateWatch(watch, {
        kind: 'registration_check',
        currentStates,
        sourceHealth,
      }, nowMs)

      listener.status = decision.nextStatus
      listener.status_reason = decision.nextStatusReason
      listener.partial_state = decision.nextPartialState

      this.db.prepare(`
        INSERT INTO eventer_listeners (
          listener_id, revision, operation_id, request_signature, caller_json, family, label,
          condition_json, lifetime_json, armed_at, armed_at_ms, armed_after_seq,
          status, status_reason, action_json, card_binding_json, partial_state_json,
          progress_json, due_at_ms, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        listener.listener_id,
        listener.revision,
        listener.operation_id,
        signature,
        JSON.stringify(listener.caller),
        listener.family,
        listener.label,
        JSON.stringify(listener.condition),
        JSON.stringify(listener.lifetime),
        listener.armed_at,
        watch.armed_at_ms,
        watch.armed_after_seq,
        listener.status,
        listener.status_reason,
        JSON.stringify(listener.action),
        null,
        listener.partial_state === null ? null : JSON.stringify(listener.partial_state),
        JSON.stringify(decision.progress),
        decision.nextDueAtMs,
        nowIso,
      )
      this.upsertTarget(input.target.recipient)

      const changes: EventerChange[] = [{ kind: 'listener_changed', listener }]
      let delivery: EventerDelivery | null = null
      if (decision.reservation) {
        delivery = this.insertDeliveryForReservation(listener, decision.reservation, input.target, nowIso, nowMs)
        if (delivery) changes.push({ kind: 'delivery_updated', delivery })
      }
      emitDelta = this.appendOutcomeDelta(listener, decision, delivery, changes, nowIso, nowMs)
      this.pruneRetention(nowMs)

      return { duplicate: false, listener, delivery, target: input.target.recipient }
    })

    if (emitDelta) this.emitDeltas([emitDelta])
    return outcome
  }

  getTarget(targetId: string): EventerRecipientTarget | undefined {
    const targetRow = this.db.prepare('SELECT recipient_json FROM eventer_targets WHERE target_id = ?').get(targetId) as { recipient_json: string } | undefined
    return targetRow ? JSON.parse(targetRow.recipient_json) as EventerRecipientTarget : undefined
  }

  private resolveTargetForListener(listener: EventerListener): { recipient: EventerRecipientTarget; webhookTokenFile?: string } {
    const recipient = this.getTarget(listener.action.target_id)
    if (recipient) return { recipient }
    return {
      recipient: {
        target_id: listener.action.target_id,
        kind: 'bot',
        bot_id: listener.caller.id,
        route: 'unconfigured',
        display_name: listener.caller.id,
      },
    }
  }

  setBrokerReceipt(deliveryId: string, receipt: BrokerInboxReceipt | null): void {
    this.db.prepare('UPDATE eventer_deliveries SET broker_receipt_json = ?, updated_at = ? WHERE delivery_id = ?')
      .run(receipt ? JSON.stringify(receipt) : null, new Date(this.now()).toISOString(), deliveryId)
  }

  markDeliveryResolveStage(deliveryId: string, stage: string, nowMs = this.now()): void {
    this.db.prepare('UPDATE eventer_deliveries SET resolve_stage = ?, updated_at = ? WHERE delivery_id = ?')
      .run(stage, new Date(nowMs).toISOString(), deliveryId)
  }

  private cancelCardWaitListenersInTx(
    cardId: string,
    reason: string,
    nowIso: string,
    options: { exceptListenerId?: string; cancelMatchedPending?: boolean } = {},
  ): { changes: EventerChange[]; cancelledIds: string[] } {
    const changes: EventerChange[] = []
    const cancelledIds: string[] = []
    const rows = this.db.prepare(`
      SELECT * FROM eventer_listeners
      WHERE json_extract(card_binding_json, '$.card_id') = ?
        AND (? IS NULL OR listener_id != ?)
        AND status IN ('armed', 'paused', 'matched', 'timed_out', 'expired')
    `).all(cardId, options.exceptListenerId ?? null, options.exceptListenerId ?? null) as Array<Record<string, unknown>>

    for (const row of rows) {
      const listener = this.rowToStoredWatch(row).listener
      const pendingDeliveries = this.db.prepare(`
        SELECT * FROM eventer_deliveries
        WHERE listener_id = ? AND status IN ('pending', 'retrying')
      `).all(listener.listener_id) as Array<Record<string, unknown>>

      if (['matched', 'timed_out', 'expired'].includes(listener.status) && (!options.cancelMatchedPending || pendingDeliveries.length === 0)) {
        continue
      }

      const nextListener: EventerListener = {
        ...listener,
        status: 'cancelled',
        status_reason: reason,
        partial_state: null,
      }
      this.db.prepare('UPDATE eventer_listeners SET status = ?, status_reason = ?, partial_state_json = NULL, due_at_ms = NULL, updated_at = ? WHERE listener_id = ?')
        .run('cancelled', reason, nowIso, listener.listener_id)
      changes.push({ kind: 'listener_changed', listener: nextListener })
      cancelledIds.push(listener.listener_id)

      for (const delRow of pendingDeliveries) {
        const currentDel = this.rowToDelivery(delRow).delivery
        const nextDel: EventerDelivery = {
          ...currentDel,
          status: 'obsolete',
          parked_reason: reason,
        }
        this.db.prepare('UPDATE eventer_deliveries SET status = ?, parked_reason = ?, next_attempt_at_ms = NULL, updated_at = ? WHERE delivery_id = ?')
          .run('obsolete', reason, nowIso, currentDel.delivery_id)
        changes.push({ kind: 'delivery_updated', delivery: nextDel })
      }
    }

    this.db.prepare(`
      UPDATE eventer_card_wait_intents
      SET phase = 'cancelled', status_reason = ?, updated_at = ?
      WHERE card_id = ?
        AND (? IS NULL OR listener_id != ?)
        AND phase IN ('intent_written', 'listener_pending', 'card_written')
    `).run(reason, nowIso, cardId, options.exceptListenerId ?? null, options.exceptListenerId ?? null)

    this.db.prepare(`
      UPDATE eventer_manual_wait_exceptions
      SET active = 0
      WHERE card_id = ? AND active = 1
    `).run(cardId)

    return { changes, cancelledIds }
  }

  writeCardWaitIntent(
    input: {
      operation_id: string
      jira_actor: string
      card_id: string
      issue_id: string
      card_key: string
      expected_from_status: string
      expected_owner: string | null
      pre_wait_generation: string | null
      blocker: CardWaitBlocker
      next_check_in: string
      label: string
      family?: EventerFamily
      condition: EventerCondition
      lifetime: EventerLifetime
      action: EventerListenerAction
      caller: EventerCaller
      target: ResolvedTargetBinding
      waiting_on: EventerWaitingOn
    },
    nowMs = this.now(),
  ): {
    duplicate: boolean
    intent: CardWaitIntent
    listener: EventerListener | null
    delivery: EventerDelivery | null
  } {
    const family = input.family ?? inferFamily(input.condition)
    const signature = JSON.stringify({
      card_id: input.card_id,
      blocker: input.blocker,
      next_check_in: input.next_check_in,
      label: input.label,
      family,
      condition: input.condition,
      lifetime: input.lifetime,
      action: {
        kind: input.action.kind,
        target_id: input.target.recipient.target_id,
        message: input.action.message ?? null,
      },
      caller_id: input.caller.id,
    })
    const nowIso = new Date(nowMs).toISOString()

    return this.inTx(() => {
      if (this.db.prepare('SELECT 1 FROM eventer_manual_wait_exceptions WHERE operation_id = ?').get(input.operation_id)) {
        throw new EventerOperationConflictError('Operation ID was already used for a manual exception')
      }
      const existingListener = this.db.prepare('SELECT * FROM eventer_listeners WHERE operation_id = ?')
        .get(input.operation_id) as Record<string, unknown> | undefined
      const existingIntentRow = this.db.prepare('SELECT * FROM eventer_card_wait_intents WHERE operation_id = ?')
        .get(input.operation_id) as Record<string, unknown> | undefined

      if (existingIntentRow) {
        const intent = this.rowToCardWaitIntent(existingIntentRow)
        if (intent.request_signature !== signature || (intent.phase === 'intent_written' && existingListener)) {
          throw new EventerOperationConflictError(`operation_id "${input.operation_id}" was already used for a different card wait`)
        }
        const listener = existingListener ? this.rowToStoredWatch(existingListener).listener : null
        const delRow = listener
          ? this.db.prepare('SELECT * FROM eventer_deliveries WHERE listener_id = ? AND listener_revision = ? LIMIT 1')
              .get(listener.listener_id, listener.revision) as Record<string, unknown> | undefined
          : undefined
        return {
          duplicate: true,
          intent,
          listener,
          delivery: delRow ? this.rowToDelivery(delRow).delivery : null,
        }
      }

      if (existingListener) {
        throw new EventerOperationConflictError(`operation_id "${input.operation_id}" was already used for a non-card subscription`)
      }

      this.validateConditionAndLifetime(input.condition, input.lifetime, nowMs)

      const listenerId = deterministicId('sub', input.operation_id)
      const normalizedAction: EventerListenerAction = {
        kind: input.action.kind,
        target_id: input.target.recipient.target_id,
        ...(input.action.message ? { message: input.action.message } : {}),
      }

      this.db.prepare(`
        INSERT INTO eventer_card_wait_intents (
          operation_id, jira_actor, request_signature, card_id, issue_id, card_key,
          expected_from_status, expected_owner, pre_wait_generation, wait_generation,
          blocker_json, next_check_in, listener_id, caller_json, family, label,
          condition_json, lifetime_json, action_json, target_json, waiting_on_json,
          phase, status_reason, armed_after_seq, armed_at_ms, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'intent_written', NULL, NULL, NULL, ?, ?)
      `).run(
        input.operation_id,
        input.jira_actor,
        signature,
        input.card_id,
        input.issue_id,
        input.card_key,
        input.expected_from_status,
        input.expected_owner,
        input.pre_wait_generation,
        JSON.stringify(input.blocker),
        input.next_check_in,
        listenerId,
        JSON.stringify(input.caller),
        family,
        input.label,
        JSON.stringify(input.condition),
        JSON.stringify(input.lifetime),
        JSON.stringify(normalizedAction),
        JSON.stringify(input.target),
        JSON.stringify(input.waiting_on),
        nowIso,
        nowIso,
      )

      const inserted = this.rowToCardWaitIntent(
        this.db.prepare('SELECT * FROM eventer_card_wait_intents WHERE operation_id = ?').get(input.operation_id) as Record<string, unknown>,
      )
      return { duplicate: false, intent: inserted, listener: null, delivery: null }
    })
  }

  registerPendingCardWaitListener(
    operationId: string,
    nowMs = this.now(),
  ): { intent: CardWaitIntent; listener: EventerListener } {
    const nowIso = new Date(nowMs).toISOString()
    let emitDelta: EventerDelta | null = null
    const res = this.inTx(() => {
      const intentRow = this.db.prepare('SELECT * FROM eventer_card_wait_intents WHERE operation_id = ?').get(operationId) as Record<string, unknown> | undefined
      if (!intentRow) throw new EventerNotFoundError(`Card wait intent "${operationId}" not found`)
      const intent = this.rowToCardWaitIntent(intentRow)

      const existingListenerRow = this.db.prepare('SELECT * FROM eventer_listeners WHERE listener_id = ?').get(intent.listener_id) as Record<string, unknown> | undefined
      if (existingListenerRow || intent.phase !== 'intent_written') {
        if (!existingListenerRow) {
          throw new EventerStateTransitionError(`Card wait intent "${operationId}" is in phase ${intent.phase} without a listener`)
        }
        return { intent, listener: this.rowToStoredWatch(existingListenerRow).listener }
      }

      const feedMeta = this.db.prepare('SELECT last_seq FROM eventer_feed_meta WHERE id = 1').get() as { last_seq: number }
      const initialProgress = createInitialProgress()
      const pendingWaitGen = intent.pre_wait_generation ?? `pending:${operationId}`
      const pendingReason = `Pending Jira Block card write (operation_id: ${operationId}); retry the same Block operation to complete arming`
      const listener: EventerListener = {
        listener_id: intent.listener_id,
        revision: 1,
        operation_id: intent.operation_id,
        caller: intent.caller,
        family: intent.family,
        label: intent.label,
        condition: intent.condition,
        lifetime: intent.lifetime,
        armed_at: nowIso,
        status: 'paused',
        status_reason: pendingReason,
        action: intent.action,
        card_binding: {
          card_id: intent.card_id,
          card_key: intent.card_key,
          wait_generation: pendingWaitGen,
        },
        partial_state: null,
      }

      const signature = canonicalConditionSignature({
        operation_id: intent.operation_id,
        label: intent.label,
        family: intent.family,
        condition: intent.condition,
        lifetime: intent.lifetime,
        action: intent.action,
        caller: intent.caller,
        target: intent.target,
      })

      this.db.prepare(`
        INSERT INTO eventer_listeners (
          listener_id, revision, operation_id, request_signature, caller_json, family, label,
          condition_json, lifetime_json, armed_at, armed_at_ms, armed_after_seq,
          status, status_reason, action_json, card_binding_json, partial_state_json,
          progress_json, due_at_ms, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?)
      `).run(
        listener.listener_id,
        listener.revision,
        listener.operation_id,
        signature,
        JSON.stringify(listener.caller),
        listener.family,
        listener.label,
        JSON.stringify(listener.condition),
        JSON.stringify(listener.lifetime),
        listener.armed_at,
        nowMs,
        feedMeta.last_seq,
        listener.status,
        listener.status_reason,
        JSON.stringify(listener.action),
        JSON.stringify(listener.card_binding),
        JSON.stringify(initialProgress),
        nowIso,
      )
      this.upsertTarget(intent.target.recipient)

      this.db.prepare(`
        UPDATE eventer_card_wait_intents
        SET phase = 'listener_pending', status_reason = ?, armed_after_seq = ?, armed_at_ms = ?, updated_at = ?
        WHERE operation_id = ?
      `).run(pendingReason, feedMeta.last_seq, nowMs, nowIso, operationId)

      emitDelta = this.appendDelta([{ kind: 'listener_changed', listener }], nowIso, nowMs)
      this.pruneRetention(nowMs)
      const updatedIntent = this.rowToCardWaitIntent(
        this.db.prepare('SELECT * FROM eventer_card_wait_intents WHERE operation_id = ?').get(operationId) as Record<string, unknown>,
      )
      return { intent: updatedIntent, listener }
    })
    if (emitDelta) this.emitDeltas([emitDelta])
    return res
  }

  markCardWaitWritten(
    operationId: string,
    waitGeneration: string,
    cardKey: string,
    nowMs = this.now(),
  ): { intent: CardWaitIntent; listener: EventerListener } {
    const nowIso = new Date(nowMs).toISOString()
    let emitDelta: EventerDelta | null = null
    const res = this.inTx(() => {
      const intentRow = this.db.prepare('SELECT * FROM eventer_card_wait_intents WHERE operation_id = ?').get(operationId) as Record<string, unknown> | undefined
      if (!intentRow) throw new EventerNotFoundError(`Card wait intent "${operationId}" not found`)
      const intent = this.rowToCardWaitIntent(intentRow)
      const listenerRow = this.db.prepare('SELECT * FROM eventer_listeners WHERE listener_id = ?').get(intent.listener_id) as Record<string, unknown> | undefined
      if (!listenerRow) throw new EventerNotFoundError(`Pending listener "${intent.listener_id}" not found`)
      const watch = this.rowToStoredWatch(listenerRow)

      if (intent.phase !== 'listener_pending') {
        return { intent, listener: watch.listener }
      }

      const binding = { card_id: intent.card_id, card_key: cardKey, wait_generation: waitGeneration }
      const reason = `Jira card wait written (wait_generation: ${waitGeneration}); pending listener arm (operation_id: ${operationId})`
      const nextListener: EventerListener = {
        ...watch.listener,
        status_reason: reason,
        card_binding: binding,
      }
      this.db.prepare(`
        UPDATE eventer_listeners
        SET status_reason = ?, card_binding_json = ?, updated_at = ?
        WHERE listener_id = ?
      `).run(reason, JSON.stringify(binding), nowIso, intent.listener_id)

      this.db.prepare(`
        UPDATE eventer_card_wait_intents
        SET phase = 'card_written', wait_generation = ?, card_key = ?, status_reason = ?, updated_at = ?
        WHERE operation_id = ?
      `).run(waitGeneration, cardKey, reason, nowIso, operationId)

      emitDelta = this.appendDelta([{ kind: 'listener_changed', listener: nextListener }], nowIso, nowMs)
      const updatedIntent = this.rowToCardWaitIntent(
        this.db.prepare('SELECT * FROM eventer_card_wait_intents WHERE operation_id = ?').get(operationId) as Record<string, unknown>,
      )
      return { intent: updatedIntent, listener: nextListener }
    })
    if (emitDelta) this.emitDeltas([emitDelta])
    return res
  }

  armCardWaitListener(
    operationId: string,
    nowMs = this.now(),
    targetResolver?: (targetId: string) => ResolvedTargetBinding | undefined,
  ): { intent: CardWaitIntent; listener: EventerListener; deliveries: EventerDelivery[] } {
    const nowIso = new Date(nowMs).toISOString()
    let emitDelta: EventerDelta | null = null
    const res = this.inTx(() => {
      const intentRow = this.db.prepare('SELECT * FROM eventer_card_wait_intents WHERE operation_id = ?').get(operationId) as Record<string, unknown> | undefined
      if (!intentRow) throw new EventerNotFoundError(`Card wait intent "${operationId}" not found`)
      const intent = this.rowToCardWaitIntent(intentRow)
      const listenerRow = this.db.prepare('SELECT * FROM eventer_listeners WHERE listener_id = ?').get(intent.listener_id) as Record<string, unknown> | undefined
      if (!listenerRow) throw new EventerNotFoundError(`Listener "${intent.listener_id}" not found`)
      const stored = this.rowToStoredWatch(listenerRow)

      if (intent.phase === 'armed' || intent.phase === 'failed' || intent.phase === 'cancelled' ||
          stored.listener.status !== 'paused') {
        return { intent, listener: stored.listener, deliveries: [] }
      }
      if (intent.phase !== 'card_written' || !intent.wait_generation) {
        throw new EventerStateTransitionError(`Cannot arm listener "${intent.listener_id}" without verified wait_generation`)
      }

      // Criterion 5: end any previous active/paused/pending listeners on this card.
      const retired = this.cancelCardWaitListenersInTx(
        intent.card_id,
        `Superseded by new card wait (operation_id: ${operationId})`,
        nowIso,
        { exceptListenerId: intent.listener_id, cancelMatchedPending: true },
      )
      const changes: EventerChange[] = [...retired.changes]

      const binding = {
        card_id: intent.card_id,
        card_key: intent.card_key,
        wait_generation: intent.wait_generation,
      }
      let watch: StoredWatch = {
        ...stored,
        listener: {
          ...stored.listener,
          status: 'armed',
          status_reason: null,
          card_binding: binding,
        },
        due_at_ms: computeNextDueAtMs(stored.listener.condition, stored.listener.lifetime, stored.progress, null),
      }

      const currentStates = this.readStatesMap()
      const sourceHealth = this.readSourcesMap()

      // Criterion 4 (part A): check current state / not_before timer already true at arming.
      const deliveries: EventerDelivery[] = []
      let timeEntry: Omit<EventerHistoryEntry, 'cursor' | 'sequence'> | null = null
      const target = targetResolver?.(watch.listener.action.target_id) ?? intent.target
      const applyDecision = (decision: ReturnType<typeof evaluateWatch>) => {
        watch = {
          ...watch,
          listener: {
            ...watch.listener,
            status: decision.nextStatus,
            status_reason: decision.nextStatusReason,
            partial_state: decision.nextPartialState,
          },
          progress: decision.progress,
          due_at_ms: decision.nextDueAtMs,
        }
        if (!decision.reservation) return
        const delivery = this.insertDeliveryForReservation(watch.listener, decision.reservation, target, nowIso, nowMs)
        if (delivery) {
          deliveries.push(delivery)
          changes.push({ kind: 'delivery_updated', delivery })
          timeEntry = this.timeHistoryEntry(watch.listener, decision, delivery, nowIso)
        }
      }
      applyDecision(evaluateWatch(watch, { kind: 'registration_check', currentStates, sourceHealth }, nowMs))

      // Criterion 4 (part B): replay any facts that arrived between Step 2 (pending) and Step 5 (arm).
      if (watch.listener.status === 'armed') {
        const missedRows = this.db.prepare(`
          SELECT sequence, entry_json FROM eventer_history
          WHERE kind = 'fact' AND sequence > ?
          ORDER BY sequence ASC
        `).all(watch.armed_after_seq) as Array<{ sequence: number; entry_json: string }>
        for (const row of missedRows) {
          if (watch.listener.status !== 'armed') break
          const entry = JSON.parse(row.entry_json) as EventerHistoryEntry
          if (entry.kind !== 'fact' || !entry.event || entry.event.kind !== 'fact') continue
          // Timer/deadline history entries are synthetic audit rows, never incoming facts to match on.
          if (entry.event.source_id === 'eventer:timer' &&
              !this.db.prepare('SELECT 1 FROM eventer_processed_events WHERE event_id = ?').get(entry.event.event_id)) continue
          applyDecision(evaluateWatch(watch, {
            kind: 'fact',
            event: entry.event,
            sequence: row.sequence,
            currentStates,
            sourceHealth: sourceHealth.get(entry.event.source_id),
          }, nowMs))
        }
      }

      // Check overdue timers/deadlines if still armed and due_at_ms <= nowMs.
      if (watch.listener.status === 'armed' && watch.due_at_ms !== null && watch.due_at_ms <= nowMs) {
        applyDecision(evaluateWatch(watch, {
          kind: 'tick',
          currentStates,
          sourceHealth,
          coverageGaps: this.readGaps(),
        }, nowMs))
      }

      this.db.prepare(`
        UPDATE eventer_listeners
        SET status = ?, status_reason = ?, card_binding_json = ?, partial_state_json = ?, progress_json = ?, due_at_ms = ?, updated_at = ?
        WHERE listener_id = ?
      `).run(
        watch.listener.status,
        watch.listener.status_reason,
        JSON.stringify(binding),
        watch.listener.partial_state === null ? null : JSON.stringify(watch.listener.partial_state),
        JSON.stringify(watch.progress),
        watch.due_at_ms,
        nowIso,
        watch.listener.listener_id,
      )

      this.db.prepare(`
        UPDATE eventer_card_wait_intents
        SET phase = 'armed', status_reason = NULL, updated_at = ?
        WHERE operation_id = ?
      `).run(nowIso, operationId)

      changes.push({ kind: 'listener_changed', listener: watch.listener })
      emitDelta = timeEntry
        ? this.appendHistoryAndDelta(timeEntry, changes, nowIso, nowMs).delta
        : this.appendDelta(changes, nowIso, nowMs)
      this.pruneRetention(nowMs)
      const updatedIntent = this.rowToCardWaitIntent(
        this.db.prepare('SELECT * FROM eventer_card_wait_intents WHERE operation_id = ?').get(operationId) as Record<string, unknown>,
      )
      return { intent: updatedIntent, listener: watch.listener, deliveries }
    })
    if (emitDelta) this.emitDeltas([emitDelta])
    return res
  }

  recordCardWaitPendingError(operationId: string, reason: string, nowMs = this.now()): { intent: CardWaitIntent | null; listener: EventerListener | null } {
    const nowIso = new Date(nowMs).toISOString()
    let emitDelta: EventerDelta | null = null
    const res = this.inTx(() => {
      const intentRow = this.db.prepare('SELECT * FROM eventer_card_wait_intents WHERE operation_id = ?').get(operationId) as Record<string, unknown> | undefined
      if (!intentRow) return { intent: null, listener: null }
      const intent = this.rowToCardWaitIntent(intentRow)
      if (intent.phase === 'armed' || intent.phase === 'failed' || intent.phase === 'cancelled') {
        const listener = this.getListener(intent.listener_id)
        return { intent, listener }
      }
      this.db.prepare('UPDATE eventer_card_wait_intents SET status_reason = ?, updated_at = ? WHERE operation_id = ?')
        .run(reason, nowIso, operationId)
      const listenerRow = this.db.prepare('SELECT * FROM eventer_listeners WHERE listener_id = ?').get(intent.listener_id) as Record<string, unknown> | undefined
      let listener: EventerListener | null = null
      if (listenerRow) {
        const current = this.rowToStoredWatch(listenerRow).listener
        if (current.status === 'paused') {
          listener = { ...current, status_reason: reason }
          this.db.prepare('UPDATE eventer_listeners SET status_reason = ?, updated_at = ? WHERE listener_id = ?')
            .run(reason, nowIso, current.listener_id)
          emitDelta = this.appendDelta([{ kind: 'listener_changed', listener }], nowIso, nowMs)
        } else {
          listener = current
        }
      }
      const updatedIntent = this.rowToCardWaitIntent(
        this.db.prepare('SELECT * FROM eventer_card_wait_intents WHERE operation_id = ?').get(operationId) as Record<string, unknown>,
      )
      return { intent: updatedIntent, listener }
    })
    if (emitDelta) this.emitDeltas([emitDelta])
    return res
  }

  failCardWaitIntent(operationId: string, reason: string, nowMs = this.now()): { intent: CardWaitIntent | null; listener: EventerListener | null } {
    const nowIso = new Date(nowMs).toISOString()
    let emitDelta: EventerDelta | null = null
    const res = this.inTx(() => {
      const intentRow = this.db.prepare('SELECT * FROM eventer_card_wait_intents WHERE operation_id = ?').get(operationId) as Record<string, unknown> | undefined
      if (!intentRow) return { intent: null, listener: null }
      const intent = this.rowToCardWaitIntent(intentRow)
      let listener = this.getListener(intent.listener_id)
      if (intent.phase === 'armed' || intent.phase === 'failed' || intent.phase === 'cancelled' ||
          (listener && listener.status !== 'paused')) {
        return { intent, listener }
      }
      this.db.prepare("UPDATE eventer_card_wait_intents SET phase = 'failed', status_reason = ?, updated_at = ? WHERE operation_id = ?")
        .run(reason, nowIso, operationId)
      if (listener) {
        listener = { ...listener, status: 'failed_to_arm', status_reason: reason }
        this.db.prepare('UPDATE eventer_listeners SET status = ?, status_reason = ?, due_at_ms = NULL, updated_at = ? WHERE listener_id = ?')
          .run('failed_to_arm', reason, nowIso, listener.listener_id)
        emitDelta = this.appendDelta([{ kind: 'listener_changed', listener }], nowIso, nowMs)
      }
      const updatedIntent = this.rowToCardWaitIntent(
        this.db.prepare('SELECT * FROM eventer_card_wait_intents WHERE operation_id = ?').get(operationId) as Record<string, unknown>,
      )
      return { intent: updatedIntent, listener }
    })
    if (emitDelta) this.emitDeltas([emitDelta])
    return res
  }

  retireCardWaitListeners(
    cardId: string,
    reason: string,
    options: { exceptListenerId?: string; cancelMatchedPending?: boolean } = {},
    nowMs = this.now(),
  ): string[] {
    const nowIso = new Date(nowMs).toISOString()
    let emitDelta: EventerDelta | null = null
    const cancelledIds = this.inTx(() => {
      const retired = this.cancelCardWaitListenersInTx(cardId, reason, nowIso, {
        exceptListenerId: options.exceptListenerId,
        cancelMatchedPending: options.cancelMatchedPending ?? true,
      })
      if (retired.changes.length) {
        emitDelta = this.appendDelta(retired.changes, nowIso, nowMs)
      }
      return retired.cancelledIds
    })
    if (emitDelta) this.emitDeltas([emitDelta])
    return cancelledIds
  }

  obsoleteCardWaitDeliveryAndCancelListener(deliveryId: string, reason: string, nowMs = this.now()): EventerDelivery | null {
    const nowIso = new Date(nowMs).toISOString()
    let emitDelta: EventerDelta | null = null
    const updated = this.inTx(() => {
      const delRow = this.db.prepare('SELECT * FROM eventer_deliveries WHERE delivery_id = ?').get(deliveryId) as Record<string, unknown> | undefined
      if (!delRow) return null
      const currentDel = this.rowToDelivery(delRow).delivery
      const changes: EventerChange[] = []
      const nextDel: EventerDelivery = {
        ...currentDel,
        status: 'obsolete',
        parked_reason: reason,
      }
      this.db.prepare('UPDATE eventer_deliveries SET status = ?, parked_reason = ?, next_attempt_at_ms = NULL, updated_at = ? WHERE delivery_id = ?')
        .run('obsolete', reason, nowIso, deliveryId)
      changes.push({ kind: 'delivery_updated', delivery: nextDel })

      const listenerRow = this.db.prepare('SELECT * FROM eventer_listeners WHERE listener_id = ?').get(currentDel.listener_id) as Record<string, unknown> | undefined
      if (listenerRow) {
        const currentListener = this.rowToStoredWatch(listenerRow).listener
        if (currentListener.status !== 'cancelled') {
          const nextListener: EventerListener = {
            ...currentListener,
            status: 'cancelled',
            status_reason: reason,
            partial_state: null,
          }
          this.db.prepare('UPDATE eventer_listeners SET status = ?, status_reason = ?, partial_state_json = NULL, due_at_ms = NULL, updated_at = ? WHERE listener_id = ?')
            .run('cancelled', reason, nowIso, currentListener.listener_id)
          changes.push({ kind: 'listener_changed', listener: nextListener })
        }
      }

      emitDelta = this.appendDelta(changes, nowIso, nowMs)
      return nextDel
    })
    if (emitDelta) this.emitDeltas([emitDelta])
    return updated
  }

  hasOtherActiveCardWaits(cardId: string, excludeListenerId: string): boolean {
    return Boolean(this.db.prepare(`
      SELECT 1 FROM eventer_listeners
      WHERE json_extract(card_binding_json, '$.card_id') = ?
        AND listener_id != ?
        AND status IN ('armed', 'paused')
      LIMIT 1
    `).get(cardId, excludeListenerId))
  }

  listRecoverableCardWaitIntents(): CardWaitIntent[] {
    const rows = this.db.prepare(`
      SELECT * FROM eventer_card_wait_intents
      WHERE phase IN ('intent_written', 'listener_pending', 'card_written')
      ORDER BY created_at ASC, operation_id ASC
    `).all() as Array<Record<string, unknown>>
    return rows.map(r => this.rowToCardWaitIntent(r))
  }

  getCardWaitIntent(operationId: string): CardWaitIntent | null {
    const row = this.db.prepare('SELECT * FROM eventer_card_wait_intents WHERE operation_id = ?').get(operationId) as Record<string, unknown> | undefined
    return row ? this.rowToCardWaitIntent(row) : null
  }

  manualWaitConflict(input: {
    operation_id: string
    card_id: string
    blocker?: CardWaitBlocker | null
    next_check_in?: string
    manual_exception?: { condition: string; reason: string; owner: string }
  }, actor: string, generation?: string) {
    const row = this.db.prepare('SELECT * FROM eventer_manual_wait_exceptions WHERE operation_id = ?')
      .get(input.operation_id) as Record<string, unknown> | undefined
    const exception = input.manual_exception
    if (row ? !exception || !row.active || row.card_id !== input.card_id || row.recorded_by !== actor ||
      row.condition_text !== exception.condition || row.reason !== exception.reason || row.owner !== exception.owner ||
      row.next_check_in !== input.next_check_in || !isDeepStrictEqual(JSON.parse(String(row.blocker_json)), input.blocker) ||
      (generation !== undefined && row.wait_generation !== generation)
      : exception && (this.getCardWaitIntent(input.operation_id) ||
        this.db.prepare('SELECT 1 FROM eventer_listeners WHERE operation_id = ?').get(input.operation_id))) {
      return {
        outcome: 'not-saved' as const, code: 'operation_conflict' as const,
        operation_id: input.operation_id, card_id: input.card_id,
        message: 'Operation ID was already used for another wait. Use a new operation_id.',
      }
    }
  }

  recordManualWaitException(record: ManualWaitExceptionRecord, nowMs = this.now()) {
    const nowIso = new Date(nowMs).toISOString()
    let emitDelta: EventerDelta | null = null
    const saved = this.inTx(() => {
      const conflict = this.manualWaitConflict({ ...record, manual_exception: record }, record.recorded_by, record.wait_generation)
      if (conflict) return conflict
      const existing = this.db.prepare('SELECT recorded_at FROM eventer_manual_wait_exceptions WHERE operation_id = ?')
        .get(record.operation_id) as { recorded_at: string } | undefined
      if (existing) return { ...record, recorded_at: existing.recorded_at }
      const retired = this.cancelCardWaitListenersInTx(
        record.card_id,
        `Replaced by explicit manual wait exception (operation_id: ${record.operation_id})`,
        nowIso,
        { cancelMatchedPending: true },
      )
      this.db.prepare(`
        INSERT INTO eventer_manual_wait_exceptions (
          operation_id, card_id, card_key, wait_generation, blocker_json,
          condition_text, reason, owner, next_check_in, recorded_by, recorded_at, active
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        record.operation_id,
        record.card_id,
        record.card_key,
        record.wait_generation,
        JSON.stringify(record.blocker),
        record.condition,
        record.reason,
        record.owner,
        record.next_check_in,
        record.recorded_by,
        record.recorded_at,
        record.active ? 1 : 0,
      )
      if (retired.changes.length) {
        emitDelta = this.appendDelta(retired.changes, nowIso, nowMs)
      }
      return record
    })
    if (emitDelta) this.emitDeltas([emitDelta])
    return saved
  }

  ingestFact(
    event: EventerFact,
    nowMs = this.now(),
    targetResolver?: (targetId: string) => { recipient: EventerRecipientTarget; webhookTokenFile?: string } | undefined,
  ): { duplicate: boolean; entry: EventerHistoryEntry | null; deliveries: EventerDelivery[] } {
    const nowIso = new Date(nowMs).toISOString()
    let emitDelta: EventerDelta | null = null

    const result = this.inTx(() => {
      const seen = this.db.prepare('SELECT 1 FROM eventer_processed_events WHERE event_id = ?').get(event.event_id)
      if (seen) return { duplicate: true, entry: null, deliveries: [] as EventerDelivery[] }
      this.db.prepare('INSERT INTO eventer_processed_events (event_id, processed_at) VALUES (?, ?)').run(event.event_id, nowIso)
      this.noteSeenType(event.event_type, nowIso, nowMs)

      // An incoming fact updates last_observed_at only; it does not prove source health or fresh polling.
      const sourcesMap = this.readSourcesMap()
      const existingSource = sourcesMap.get(event.source_id)
      const updatedSource: EventerSourceHealth = existingSource
        ? { ...existingSource, last_observed_at: event.observed_at }
        : {
            source_id: event.source_id,
            provider: event.source_id.split(':')[0] ?? event.family,
            family: event.family,
            health: 'unknown',
            reason: 'No source health report yet',
            last_observed_at: event.observed_at,
            last_success_at: null,
            fresh_until: null,
            journal_accounting: null,
          }
      this.db.prepare(`
        INSERT INTO eventer_sources (source_id, health_json, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(source_id) DO UPDATE SET health_json = excluded.health_json, updated_at = excluded.updated_at
      `).run(updatedSource.source_id, JSON.stringify(updatedSource), nowIso)

      const currentStates = this.readStatesMap()
      const feedMeta = this.db.prepare('SELECT last_seq FROM eventer_feed_meta WHERE id = 1').get() as { last_seq: number }
      const evalSeq = feedMeta.last_seq + 1

      const armedRows = this.db.prepare("SELECT * FROM eventer_listeners WHERE status = 'armed' ORDER BY armed_at_ms ASC, listener_id ASC").all() as Array<Record<string, unknown>>
      const outcomes: EventerListenerOutcome[] = []
      const deliveries: EventerDelivery[] = []
      const extraChanges: EventerChange[] = []
      let worstEvalStatus: EventerEvaluationStatus = 'complete'

      for (const row of armedRows) {
        const watch = this.rowToStoredWatch(row)
        const decision = evaluateWatch(watch, {
          kind: 'fact',
          event,
          sequence: evalSeq,
          currentStates,
          sourceHealth: updatedSource,
        }, nowMs)

        if (decision.evaluationStatus !== 'complete' && worstEvalStatus === 'complete') {
          worstEvalStatus = decision.evaluationStatus
        }

        const updatedListener: EventerListener = {
          ...watch.listener,
          status: decision.nextStatus,
          status_reason: decision.nextStatusReason,
          partial_state: decision.nextPartialState,
        }

        let createdDelivery: EventerDelivery | null = null
        if (decision.reservation) {
          const target = targetResolver?.(updatedListener.action.target_id) ?? this.resolveTargetForListener(updatedListener)
          createdDelivery = this.insertDeliveryForReservation(updatedListener, decision.reservation, target, nowIso, nowMs)
          if (createdDelivery) {
            deliveries.push(createdDelivery)
            extraChanges.push({ kind: 'delivery_updated', delivery: createdDelivery })
          }
        }

        const changed =
          updatedListener.status !== watch.listener.status ||
          updatedListener.status_reason !== watch.listener.status_reason ||
          JSON.stringify(updatedListener.partial_state) !== JSON.stringify(watch.listener.partial_state) ||
          JSON.stringify(decision.progress) !== JSON.stringify(watch.progress) ||
          decision.nextDueAtMs !== watch.due_at_ms

        if (changed) {
          this.db.prepare(`
            UPDATE eventer_listeners
            SET status = ?, status_reason = ?, partial_state_json = ?, progress_json = ?, due_at_ms = ?, updated_at = ?
            WHERE listener_id = ?
          `).run(
            updatedListener.status,
            updatedListener.status_reason,
            updatedListener.partial_state === null ? null : JSON.stringify(updatedListener.partial_state),
            JSON.stringify(decision.progress),
            decision.nextDueAtMs,
            nowIso,
            updatedListener.listener_id,
          )
          if (
            updatedListener.status !== watch.listener.status ||
            updatedListener.status_reason !== watch.listener.status_reason ||
            JSON.stringify(updatedListener.partial_state) !== JSON.stringify(watch.listener.partial_state)
          ) {
            extraChanges.push({ kind: 'listener_changed', listener: updatedListener })
          }
        }

        if (decision.outcome && (decision.outcome.result !== 'no_match' || createdDelivery)) {
          outcomes.push({
            ...decision.outcome,
            delivery_id: createdDelivery?.delivery_id ?? null,
          })
        }
      }

      const affectedCardKeys = [...new Set(outcomes.map(o => o.card_key).filter((k): k is string => k !== null))]
      const deliveryIds = deliveries.map(d => d.delivery_id)
      const built = this.appendHistoryAndDelta({
        recorded_at: nowIso,
        kind: 'fact',
        event,
        evaluation_status: worstEvalStatus,
        outcome_summary: summaryFromOutcomes(worstEvalStatus, outcomes),
        outcomes,
        affected_card_keys: affectedCardKeys,
        delivery_ids: deliveryIds,
        gap: null,
      }, extraChanges, nowIso, nowMs)
      this.pruneRetention(nowMs)
      emitDelta = built.delta
      return { duplicate: false, entry: built.entry, deliveries }
    })

    if (emitDelta) this.emitDeltas([emitDelta])
    return result
  }

  ingestState(
    state: EventerStateObservation,
    nowMs = this.now(),
    targetResolver?: (targetId: string) => { recipient: EventerRecipientTarget; webhookTokenFile?: string } | undefined,
  ): { duplicate: boolean; entry: EventerHistoryEntry | null; deliveries: EventerDelivery[] } {
    if (state.topic === workflowScanTopic && state.source_id === 'github:workflow-completion') {
      const health = state.state?.health
      if (health !== 'ok' && health !== 'partial' && health !== 'unavailable') {
        return { duplicate: false, entry: null, deliveries: [] }
      }
      return this.publishTransaction(() => {
        const receipt = this.db.prepare('INSERT OR IGNORE INTO eventer_processed_events (event_id, processed_at) VALUES (?, ?)')
          .run(state.event_id, new Date(nowMs).toISOString())
        if (!receipt.changes) return { duplicate: true, entry: null, deliveries: [] }
        const previous = this.readSourcesMap().get(state.source_id)
        const scan = this.scanReport({
          source_id: state.source_id, provider: 'github', family: state.family, workflow_scan: true,
          health, reason: typeof state.state?.reason === 'string' ? state.state.reason : null,
          last_observed_at: state.observed_at,
          last_success_at: health === 'ok' ? state.observed_at
            : previous?.workflow_scan ? previous.last_success_at : null,
          fresh_until: state.fresh_until, journal_accounting: previous?.journal_accounting ?? null,
        }, previous, nowMs)
        if (scan) this.upsertSourceHealth(scan, nowMs)
        return { duplicate: false, entry: null, deliveries: [] }
      })
    }
    const nowIso = new Date(nowMs).toISOString()
    let emitDelta: EventerDelta | null = null

    const result = this.inTx(() => {
      const seen = this.db.prepare('SELECT 1 FROM eventer_processed_events WHERE event_id = ?').get(state.event_id)
      if (seen) return { duplicate: true, entry: null, deliveries: [] as EventerDelivery[] }
      this.db.prepare('INSERT INTO eventer_processed_events (event_id, processed_at) VALUES (?, ?)').run(state.event_id, nowIso)
      this.noteSeenType(state.topic, nowIso, nowMs)

      const observedMs = Date.parse(state.observed_at)
      const freshUntilMs = Date.parse(state.fresh_until)
      const existingStateRow = this.db.prepare('SELECT * FROM eventer_states WHERE topic = ?').get(state.topic) as Record<string, unknown> | undefined
      const prevState = existingStateRow
        ? JSON.parse(String(existingStateRow.state_json)) as EventerStateObservation
        : null
      const isUnchangedRepeat = prevState !== null && stateValuesEqual(prevState.state, state.state)
      const isNewerState = !existingStateRow || (
        (state.revision === null || existingStateRow.revision === null || state.revision >= Number(existingStateRow.revision)) &&
        observedMs >= Number(existingStateRow.observed_at_ms)
      )
      const isFutureObservation = observedMs > nowMs
      if (isNewerState) {
        this.db.prepare(`
          INSERT INTO eventer_states (topic, event_id, observed_at_ms, fresh_until_ms, revision, pending_future_eval, state_json)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(topic) DO UPDATE SET
            event_id = excluded.event_id,
            observed_at_ms = excluded.observed_at_ms,
            fresh_until_ms = excluded.fresh_until_ms,
            revision = excluded.revision,
            pending_future_eval = excluded.pending_future_eval,
            state_json = excluded.state_json
        `).run(state.topic, state.event_id, observedMs, freshUntilMs, state.revision, isFutureObservation ? 1 : 0, JSON.stringify(state))
      }

      const existingSource = this.readSourcesMap().get(state.source_id)
      this.latchExpiredSource(existingSource, nowMs)
      const sourceHealth = stateSourceHealth(state, existingSource, nowMs)
      this.db.prepare(`
        INSERT INTO eventer_sources (source_id, health_json, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(source_id) DO UPDATE SET health_json = excluded.health_json, updated_at = excluded.updated_at
      `).run(sourceHealth.source_id, JSON.stringify(sourceHealth), nowIso)

      const currentStates = this.readStatesMap()
      const feedMeta = this.db.prepare('SELECT last_seq FROM eventer_feed_meta WHERE id = 1').get() as { last_seq: number }
      const evalSeq = feedMeta.last_seq + 1
      const armedRows = this.db.prepare("SELECT * FROM eventer_listeners WHERE status = 'armed' ORDER BY armed_at_ms ASC, listener_id ASC").all() as Array<Record<string, unknown>>
      const outcomes: EventerListenerOutcome[] = []
      const deliveries: EventerDelivery[] = []
      const extraChanges: EventerChange[] = isNewerState ? [{ kind: 'state_updated', state }] : []
      if (!isFutureObservation && (!existingSource || canonicalSourceSignature(existingSource) !== canonicalSourceSignature(sourceHealth))) {
        extraChanges.push({ kind: 'source_health_changed', source: sourceHealth })
      }
      let worstEvalStatus: EventerEvaluationStatus = 'complete'

      for (const row of armedRows) {
        const watch = this.rowToStoredWatch(row)
        const decision = evaluateWatch(watch, {
          kind: 'state',
          state,
          sequence: evalSeq,
          currentStates,
          sourceHealth,
        }, nowMs)

        if (decision.evaluationStatus !== 'complete' && worstEvalStatus === 'complete') {
          worstEvalStatus = decision.evaluationStatus
        }

        const updatedListener: EventerListener = {
          ...watch.listener,
          status: decision.nextStatus,
          status_reason: decision.nextStatusReason,
          partial_state: decision.nextPartialState,
        }

        let createdDelivery: EventerDelivery | null = null
        if (decision.reservation) {
          const target = targetResolver?.(updatedListener.action.target_id) ?? this.resolveTargetForListener(updatedListener)
          createdDelivery = this.insertDeliveryForReservation(updatedListener, decision.reservation, target, nowIso, nowMs)
          if (createdDelivery) {
            deliveries.push(createdDelivery)
            extraChanges.push({ kind: 'delivery_updated', delivery: createdDelivery })
          }
        }

        const changed =
          updatedListener.status !== watch.listener.status ||
          updatedListener.status_reason !== watch.listener.status_reason ||
          JSON.stringify(updatedListener.partial_state) !== JSON.stringify(watch.listener.partial_state) ||
          JSON.stringify(decision.progress) !== JSON.stringify(watch.progress) ||
          decision.nextDueAtMs !== watch.due_at_ms

        if (changed) {
          this.db.prepare(`
            UPDATE eventer_listeners
            SET status = ?, status_reason = ?, partial_state_json = ?, progress_json = ?, due_at_ms = ?, updated_at = ?
            WHERE listener_id = ?
          `).run(
            updatedListener.status,
            updatedListener.status_reason,
            updatedListener.partial_state === null ? null : JSON.stringify(updatedListener.partial_state),
            JSON.stringify(decision.progress),
            decision.nextDueAtMs,
            nowIso,
            updatedListener.listener_id,
          )
          if (
            updatedListener.status !== watch.listener.status ||
            updatedListener.status_reason !== watch.listener.status_reason ||
            JSON.stringify(updatedListener.partial_state) !== JSON.stringify(watch.listener.partial_state)
          ) {
            extraChanges.push({ kind: 'listener_changed', listener: updatedListener })
          }
        }

        if (decision.outcome && (decision.outcome.result !== 'no_match' || createdDelivery)) {
          outcomes.push({
            ...decision.outcome,
            delivery_id: createdDelivery?.delivery_id ?? null,
          })
        }
      }

      const hasMatch = deliveries.length > 0 || outcomes.some(o => o.result === 'matched')
      if (isUnchangedRepeat && !hasMatch) {
        if (extraChanges.length > 0) {
          emitDelta = this.appendDelta(extraChanges, nowIso, nowMs)
        }
        this.pruneRetention(nowMs)
        return { duplicate: false, entry: null, deliveries }
      }

      const affectedCardKeys = [...new Set(outcomes.map(o => o.card_key).filter((k): k is string => k !== null))]
      const deliveryIds = deliveries.map(d => d.delivery_id)
      const built = this.appendHistoryAndDelta({
        recorded_at: nowIso,
        kind: 'state',
        event: state,
        evaluation_status: worstEvalStatus,
        outcome_summary: summaryFromOutcomes(worstEvalStatus, outcomes),
        outcomes,
        affected_card_keys: affectedCardKeys,
        delivery_ids: deliveryIds,
        gap: null,
      }, extraChanges, nowIso, nowMs)
      this.pruneRetention(nowMs)
      emitDelta = built.delta
      return { duplicate: false, entry: built.entry, deliveries }
    })

    if (emitDelta) this.emitDeltas([emitDelta])
    return result
  }

  processTicks(
    nowMs = this.now(),
    targetResolver?: (targetId: string) => { recipient: EventerRecipientTarget; webhookTokenFile?: string } | undefined,
    catchup?: TickCatchupContext,
  ): { updatedListeners: EventerListener[]; deliveries: EventerDelivery[] } {
    const nowIso = new Date(nowMs).toISOString()
    const deltas: EventerDelta[] = []

    const result = this.inTx(() => {
      const dueFutureStateRows = this.db.prepare(
        'SELECT topic, state_json FROM eventer_states WHERE pending_future_eval = 1 AND observed_at_ms <= ? ORDER BY observed_at_ms ASC, topic ASC',
      ).all(nowMs) as Array<{ topic: string; state_json: string }>

      const changes: EventerChange[] = []
      const updatedListeners: EventerListener[] = []
      const deliveries: EventerDelivery[] = []

      if (dueFutureStateRows.length > 0) {
        const currentStates = this.readStatesMap()
        const feedMeta = this.db.prepare('SELECT last_seq FROM eventer_feed_meta WHERE id = 1').get() as { last_seq: number }
        const evalSeq = feedMeta.last_seq + 1
        for (const stateRow of dueFutureStateRows) {
          const state = JSON.parse(stateRow.state_json) as EventerStateObservation
          const existingSource = this.readSourcesMap().get(state.source_id)
          this.latchExpiredSource(existingSource, nowMs)
          const sourceHealth = stateSourceHealth(state, existingSource, nowMs)
          this.db.prepare(`
            INSERT INTO eventer_sources (source_id, health_json, updated_at) VALUES (?, ?, ?)
            ON CONFLICT(source_id) DO UPDATE SET health_json = excluded.health_json, updated_at = excluded.updated_at
          `).run(sourceHealth.source_id, JSON.stringify(sourceHealth), nowIso)

          if (!existingSource || canonicalSourceSignature(existingSource) !== canonicalSourceSignature(sourceHealth)) {
            changes.push({ kind: 'source_health_changed', source: sourceHealth })
          }
          const outcomes: EventerListenerOutcome[] = []
          const armedRows = this.db.prepare(
            "SELECT * FROM eventer_listeners WHERE status = 'armed' ORDER BY armed_at_ms ASC, listener_id ASC",
          ).all() as Array<Record<string, unknown>>
          for (const row of armedRows) {
            const watch = this.rowToStoredWatch(row)
            const decision = evaluateWatch(watch, {
              kind: 'state',
              state,
              sequence: evalSeq,
              currentStates,
              sourceHealth,
            }, nowMs)
            const updatedListener: EventerListener = {
              ...watch.listener,
              status: decision.nextStatus,
              status_reason: decision.nextStatusReason,
              partial_state: decision.nextPartialState,
            }
            if (decision.reservation) {
              const target = targetResolver?.(updatedListener.action.target_id) ?? this.resolveTargetForListener(updatedListener)
              const createdDelivery = this.insertDeliveryForReservation(updatedListener, decision.reservation, target, nowIso, nowMs)
              if (createdDelivery) {
                deliveries.push(createdDelivery)
                if (decision.outcome) outcomes.push({ ...decision.outcome, delivery_id: createdDelivery.delivery_id })
                changes.push({ kind: 'delivery_updated', delivery: createdDelivery })
              }
            }
            const changed =
              updatedListener.status !== watch.listener.status ||
              updatedListener.status_reason !== watch.listener.status_reason ||
              JSON.stringify(updatedListener.partial_state) !== JSON.stringify(watch.listener.partial_state) ||
              JSON.stringify(decision.progress) !== JSON.stringify(watch.progress) ||
              decision.nextDueAtMs !== watch.due_at_ms
            if (changed) {
              this.db.prepare(`
                UPDATE eventer_listeners
                SET status = ?, status_reason = ?, partial_state_json = ?, progress_json = ?, due_at_ms = ?, updated_at = ?
                WHERE listener_id = ?
              `).run(
                updatedListener.status,
                updatedListener.status_reason,
                updatedListener.partial_state === null ? null : JSON.stringify(updatedListener.partial_state),
                JSON.stringify(decision.progress),
                decision.nextDueAtMs,
                nowIso,
                updatedListener.listener_id,
              )
              if (
                updatedListener.status !== watch.listener.status ||
                updatedListener.status_reason !== watch.listener.status_reason ||
                JSON.stringify(updatedListener.partial_state) !== JSON.stringify(watch.listener.partial_state)
              ) {
                updatedListeners.push(updatedListener)
                changes.push({ kind: 'listener_changed', listener: updatedListener })
              }
            }
          }
          if (outcomes.length) {
            deltas.push(this.appendMatchDelta(state.event_id, outcomes, changes.splice(0), nowIso, nowMs))
          }
          this.db.prepare('UPDATE eventer_states SET pending_future_eval = 0 WHERE topic = ?').run(stateRow.topic)
        }
      }

      let agedNonBoardSource = false
      const rawSources = this.readSourcesMap()
      for (const [sourceId, source] of rawSources) {
        const effective = effectiveSourceHealth(source, nowMs)
        if (effective.health === source.health) continue
        this.db.prepare('UPDATE eventer_sources SET health_json = ?, updated_at = ? WHERE source_id = ?')
          .run(JSON.stringify(effective), nowIso, sourceId)
        changes.push({ kind: 'source_health_changed', source: effective })
        if (!isBoardSource(source)) {
          agedNonBoardSource = true
          continue
        }
        const cardRows = this.db.prepare('SELECT card_id, card_json FROM eventer_cards WHERE source_id = ? ORDER BY card_key ASC, card_id ASC')
          .all(sourceId) as Array<{ card_id: string; card_json: string }>
        for (const cardRow of cardRows) {
          const parsed = JSON.parse(cardRow.card_json) as EventerCardWait
          if (parsed.freshness === 'stale') continue
          const agedCard: EventerCardWait = { ...parsed, freshness: 'stale' }
          this.db.prepare('UPDATE eventer_cards SET card_json = ?, updated_at = ? WHERE card_id = ?')
            .run(JSON.stringify(agedCard), nowIso, cardRow.card_id)
          changes.push({ kind: 'card_wait_changed', card: agedCard })
        }
      }

      if (agedNonBoardSource) this.latchAbsenceGaps(nowMs)
      const dueRows = this.db.prepare(
        "SELECT * FROM eventer_listeners WHERE status = 'armed' AND (due_at_ms IS NOT NULL AND due_at_ms <= ?) ORDER BY due_at_ms ASC, listener_id ASC",
      ).all(nowMs) as Array<Record<string, unknown>>

      if (!dueRows.length && !changes.length && !deltas.length) {
        return { updatedListeners: [] as EventerListener[], deliveries: [] as EventerDelivery[] }
      }

      const currentStates = this.readStatesMap()
      const sourceHealth = this.readSourcesMap(nowMs)
      const coverageGaps = this.readGaps()

      for (const row of dueRows) {
        const watch = this.rowToStoredWatch(row)
        const decision = evaluateWatch(watch, {
          kind: 'tick',
          currentStates,
          sourceHealth,
          coverageGaps,
          catchup,
        }, nowMs)

        const updatedListener: EventerListener = {
          ...watch.listener,
          status: decision.nextStatus,
          status_reason: decision.nextStatusReason,
          partial_state: decision.nextPartialState,
        }

        let createdDelivery: EventerDelivery | null = null
        if (decision.reservation) {
          const target = targetResolver?.(updatedListener.action.target_id) ?? this.resolveTargetForListener(updatedListener)
          createdDelivery = this.insertDeliveryForReservation(updatedListener, decision.reservation, target, nowIso, nowMs)
          if (createdDelivery) {
            deliveries.push(createdDelivery)
            changes.push({ kind: 'delivery_updated', delivery: createdDelivery })
          }
        }

        this.db.prepare(`
          UPDATE eventer_listeners
          SET status = ?, status_reason = ?, partial_state_json = ?, progress_json = ?, due_at_ms = ?, updated_at = ?
          WHERE listener_id = ? AND status = 'armed'
        `).run(
          updatedListener.status,
          updatedListener.status_reason,
          updatedListener.partial_state === null ? null : JSON.stringify(updatedListener.partial_state),
          JSON.stringify(decision.progress),
          decision.nextDueAtMs,
          nowIso,
          updatedListener.listener_id,
        )

        if (
          updatedListener.status !== watch.listener.status ||
          updatedListener.status_reason !== watch.listener.status_reason ||
          JSON.stringify(updatedListener.partial_state) !== JSON.stringify(watch.listener.partial_state) ||
          decision.outcome !== null
        ) {
          updatedListeners.push(updatedListener)
          changes.push({ kind: 'listener_changed', listener: updatedListener })
        }

        const entry = createdDelivery && this.timeHistoryEntry(updatedListener, decision, createdDelivery, nowIso)
        if (entry) deltas.push(this.appendHistoryAndDelta(entry, changes.splice(0), nowIso, nowMs).delta)
      }

      if (changes.length) deltas.push(this.appendDelta(changes, nowIso, nowMs))
      if (deltas.length) this.pruneRetention(nowMs)
      return { updatedListeners, deliveries }
    })

    this.emitDeltas(deltas)
    return result
  }

  private assertCanManageListener(listener: EventerListener, caller: EventerCaller): void {
    if (caller.verification !== 'proven') {
      throw new EventerAuthorizationError(`Caller "${caller.id}" must have a proven identity to manage watch ${listener.listener_id}`)
    }
    const isOperator = caller.kind === 'operator' || caller.kind === 'owner_session' || caller.kind === 'cli'
    if (isOperator) return
    if (caller.id !== listener.caller.id) {
      throw new EventerAuthorizationError(`Caller "${caller.id}" (${caller.verification}) is not authorized to manage watch ${listener.listener_id} owned by ${listener.caller.id}`)
    }
  }

  pauseListener(listenerId: string, caller: EventerCaller, reason?: string, nowMs = this.now()): EventerListener {
    const nowIso = new Date(nowMs).toISOString()
    let emitDelta: EventerDelta | null = null
    const updated = this.inTx(() => {
      const row = this.db.prepare('SELECT * FROM eventer_listeners WHERE listener_id = ?').get(listenerId) as Record<string, unknown> | undefined
      if (!row) throw new EventerNotFoundError(`Subscription ${listenerId} not found`)
      const watch = this.rowToStoredWatch(row)
      this.assertCanManageListener(watch.listener, caller)
      if (watch.listener.status === 'paused') return watch.listener
      if (watch.listener.status !== 'armed') {
        throw new EventerStateTransitionError(`Cannot pause subscription ${listenerId} in status ${watch.listener.status}`)
      }
      const next: EventerListener = {
        ...watch.listener,
        status: 'paused',
        status_reason: reason ?? 'Paused by caller',
      }
      this.db.prepare('UPDATE eventer_listeners SET status = ?, status_reason = ?, updated_at = ? WHERE listener_id = ?')
        .run(next.status, next.status_reason, nowIso, listenerId)
      emitDelta = this.appendDelta([{ kind: 'listener_changed', listener: next }], nowIso, nowMs)
      return next
    })
    if (emitDelta) this.emitDeltas([emitDelta])
    return updated
  }

  resumeListener(
    listenerId: string,
    caller: EventerCaller,
    nowMs = this.now(),
    targetResolver?: (targetId: string) => { recipient: EventerRecipientTarget; webhookTokenFile?: string } | undefined,
  ): { listener: EventerListener; delivery: EventerDelivery | null } {
    const nowIso = new Date(nowMs).toISOString()
    let emitDelta: EventerDelta | null = null
    const result = this.inTx(() => {
      const row = this.db.prepare('SELECT * FROM eventer_listeners WHERE listener_id = ?').get(listenerId) as Record<string, unknown> | undefined
      if (!row) throw new EventerNotFoundError(`Subscription ${listenerId} not found`)
      const watch = this.rowToStoredWatch(row)
      this.assertCanManageListener(watch.listener, caller)
      if (watch.listener.status === 'armed') return { listener: watch.listener, delivery: null }
      if (watch.listener.status !== 'paused') {
        throw new EventerStateTransitionError(`Cannot resume subscription ${listenerId} in status ${watch.listener.status}`)
      }
      const pendingIntent = this.db.prepare(
        "SELECT phase FROM eventer_card_wait_intents WHERE listener_id = ? AND phase IN ('intent_written', 'listener_pending', 'card_written') LIMIT 1",
      ).get(listenerId) as { phase: string } | undefined
      if (pendingIntent) {
        throw new EventerStateTransitionError(`Card wait listener ${listenerId} is pending Jira card write confirmation (${pendingIntent.phase}); retry the Block operation instead of resuming directly`)
      }
      if (watch.listener.condition.type === 'missing_expected_event') {
        watch.progress.missing_had_gap = true
        watch.progress.missing_gap_reason = 'Watch was paused during the observation window'
      }
      const armedWatch: StoredWatch = {
        ...watch,
        listener: { ...watch.listener, status: 'armed', status_reason: null },
      }
      // Check if deadline/expiry passed while paused, otherwise run registration_check.
      const tickDecision = evaluateWatch(armedWatch, {
        kind: 'tick',
        currentStates: this.readStatesMap(),
        sourceHealth: this.readSourcesMap(),
        coverageGaps: this.readGaps(),
      }, nowMs)
      const decision = tickDecision.nextStatus === 'armed'
        ? evaluateWatch(armedWatch, {
            kind: 'registration_check',
            currentStates: this.readStatesMap(),
            sourceHealth: this.readSourcesMap(),
          }, nowMs)
        : tickDecision

      const next: EventerListener = {
        ...armedWatch.listener,
        status: decision.nextStatus,
        status_reason: decision.nextStatusReason,
        partial_state: decision.nextPartialState,
      }
      this.db.prepare(`
        UPDATE eventer_listeners
        SET status = ?, status_reason = ?, partial_state_json = ?, progress_json = ?, due_at_ms = ?, updated_at = ?
        WHERE listener_id = ?
      `).run(
        next.status,
        next.status_reason,
        next.partial_state === null ? null : JSON.stringify(next.partial_state),
        JSON.stringify(decision.progress),
        decision.nextDueAtMs,
        nowIso,
        listenerId,
      )
      const changes: EventerChange[] = [{ kind: 'listener_changed', listener: next }]
      let delivery: EventerDelivery | null = null
      if (decision.reservation) {
        const target = targetResolver?.(next.action.target_id) ?? this.resolveTargetForListener(next)
        delivery = this.insertDeliveryForReservation(next, decision.reservation, target, nowIso, nowMs)
        if (delivery) changes.push({ kind: 'delivery_updated', delivery })
      }
      emitDelta = this.appendOutcomeDelta(next, decision, delivery, changes, nowIso, nowMs)
      return { listener: next, delivery }
    })
    if (emitDelta) this.emitDeltas([emitDelta])
    return result
  }

  cancelListener(listenerId: string, caller: EventerCaller, reason?: string, nowMs = this.now()): EventerListener {
    const nowIso = new Date(nowMs).toISOString()
    let emitDelta: EventerDelta | null = null
    const updated = this.inTx(() => {
      const row = this.db.prepare('SELECT * FROM eventer_listeners WHERE listener_id = ?').get(listenerId) as Record<string, unknown> | undefined
      if (!row) throw new EventerNotFoundError(`Subscription ${listenerId} not found`)
      const watch = this.rowToStoredWatch(row)
      this.assertCanManageListener(watch.listener, caller)
      if (watch.listener.status === 'cancelled') return watch.listener
      if (watch.listener.status !== 'armed' && watch.listener.status !== 'paused') {
        throw new EventerStateTransitionError(`Cannot cancel subscription ${listenerId} in status ${watch.listener.status}; an already matched or completed watch cannot be cancelled`)
      }
      const next: EventerListener = {
        ...watch.listener,
        status: 'cancelled',
        status_reason: reason ?? 'Cancelled by caller',
      }
      this.db.prepare('UPDATE eventer_listeners SET status = ?, status_reason = ?, due_at_ms = NULL, updated_at = ? WHERE listener_id = ?')
        .run(next.status, next.status_reason, nowIso, listenerId)
      this.db.prepare(`
        UPDATE eventer_card_wait_intents
        SET phase = 'cancelled', status_reason = ?, updated_at = ?
        WHERE listener_id = ? AND phase IN ('intent_written', 'listener_pending', 'card_written')
      `).run(next.status_reason, nowIso, listenerId)
      const pendingDeliveries = this.db.prepare(
        "SELECT * FROM eventer_deliveries WHERE listener_id = ? AND status IN ('pending', 'retrying')",
      ).all(listenerId) as Array<Record<string, unknown>>
      const changes: EventerChange[] = [{ kind: 'listener_changed', listener: next }]
      for (const delRow of pendingDeliveries) {
        const del = this.rowToDelivery(delRow).delivery
        const nextDel: EventerDelivery = { ...del, status: 'obsolete', parked_reason: next.status_reason }
        this.db.prepare('UPDATE eventer_deliveries SET status = ?, parked_reason = ?, next_attempt_at_ms = NULL, updated_at = ? WHERE delivery_id = ?')
          .run('obsolete', next.status_reason, nowIso, del.delivery_id)
        changes.push({ kind: 'delivery_updated', delivery: nextDel })
      }
      emitDelta = this.appendDelta(changes, nowIso, nowMs)
      return next
    })
    if (emitDelta) this.emitDeltas([emitDelta])
    return updated
  }

  getListener(listenerId: string): EventerListener | null {
    const row = this.db.prepare('SELECT * FROM eventer_listeners WHERE listener_id = ?').get(listenerId) as Record<string, unknown> | undefined
    return row ? this.rowToStoredWatch(row).listener : null
  }

  listListeners(filter: { status?: EventerListener['status']; family?: EventerFamily; caller_id?: string; limit?: number } = {}): EventerListener[] {
    const rows = this.db.prepare(`
      SELECT * FROM eventer_listeners
      WHERE (? IS NULL OR status = ?)
        AND (? IS NULL OR family = ?)
        AND (? IS NULL OR json_extract(caller_json, '$.id') = ?)
      ORDER BY armed_at_ms DESC, listener_id ASC
      LIMIT ?
    `).all(
      filter.status ?? null, filter.status ?? null,
      filter.family ?? null, filter.family ?? null,
      filter.caller_id ?? null, filter.caller_id ?? null,
      Math.min(500, Math.max(1, filter.limit ?? 100)),
    ) as Array<Record<string, unknown>>
    return rows.map(r => this.rowToStoredWatch(r).listener)
  }

  getDelivery(deliveryId: string): StoredDeliveryRecord | null {
    const row = this.db.prepare('SELECT * FROM eventer_deliveries WHERE delivery_id = ?').get(deliveryId) as Record<string, unknown> | undefined
    return row ? this.rowToDelivery(row) : null
  }

  listDeliveriesForListener(listenerId: string): EventerDelivery[] {
    const rows = this.db.prepare('SELECT * FROM eventer_deliveries WHERE listener_id = ? ORDER BY updated_at DESC').all(listenerId) as Array<Record<string, unknown>>
    return rows.map(r => this.rowToDelivery(r).delivery)
  }

  getDueDeliveries(nowMs = this.now()): StoredDeliveryRecord[] {
    const settings = this.options.cardNotices
    const active = Object.keys(settings?.recipients ?? {}).filter(route => recipientNames(settings, route, nowMs))
    const rows = this.db.prepare(`
      SELECT d.* FROM eventer_deliveries d LEFT JOIN card_notices n ON n.id = d.delivery_id
      WHERE d.status IN ('pending', 'retrying')
        AND (n.batch IS NULL OR n.body IS NOT NULL)
        AND (n.id IS NULL OR n.body IS NOT NULL OR n.due <= ? OR n.route NOT IN (SELECT value FROM json_each(?)))
        AND (d.next_attempt_at_ms IS NULL OR d.next_attempt_at_ms <= ?)
      ORDER BY next_attempt_at_ms ASC, delivery_id ASC
    `).all(nowMs, JSON.stringify(active), nowMs) as Array<Record<string, unknown>>
    return rows.map(r => this.rowToDelivery(r))
  }

  recordDeliveryAttempt(
    deliveryId: string,
    attemptResult: {
      outcome: EventerDeliveryAttempt['outcome']
      http_status: number | null
      receipt_id: string | null
      error: string | null
      via: string | null
      waitingForReceiver?: boolean
      nextStatus: EventerDelivery['status']
      parked_reason: string | null
      next_attempt_at_ms: number | null
      execution?: EventerDelivery['execution']
    },
    nowMs = this.now(),
  ): EventerDelivery {
    const nowIso = new Date(nowMs).toISOString()
    const deltas: EventerDelta[] = []
    const record = (deliveryId: string) => {
      const row = this.db.prepare('SELECT * FROM eventer_deliveries WHERE delivery_id = ?').get(deliveryId) as Record<string, unknown> | undefined
      if (!row) throw new EventerNotFoundError(`Delivery ${deliveryId} not found`)
      const current = this.rowToDelivery(row)
      const { delivery } = current
      const idempotencyKey = String(row.idempotency_key)
      const nextAttemptNum = (delivery.attempts[delivery.attempts.length - 1]?.attempt ?? 0) + 1
      const attempt: EventerDeliveryAttempt = {
        attempt: nextAttemptNum,
        action_id: delivery.action_id,
        idempotency_key: idempotencyKey,
        attempted_at: nowIso,
        outcome: attemptResult.outcome,
        http_status: attemptResult.http_status,
        receipt_id: attemptResult.receipt_id,
        error: attemptResult.error,
      }
      const attempts = [...delivery.attempts, attempt]
      const accepted = attemptResult.nextStatus === 'accepted'
      const nextDelivery: EventerDelivery = {
        ...delivery,
        status: attemptResult.nextStatus,
        parked_reason: attemptResult.parked_reason,
        attempts,
        acceptance: accepted
          ? {
              accepted: true,
              accepted_at: delivery.acceptance.accepted_at ?? nowIso,
              receipt_id: attemptResult.receipt_id ?? delivery.acceptance.receipt_id,
              via: attemptResult.via ?? delivery.acceptance.via,
            }
          : delivery.acceptance,
        execution: attemptResult.execution ?? delivery.execution,
      }
      this.db.prepare(`
        UPDATE eventer_deliveries
        SET cycle_attempts = cycle_attempts + ?, status = ?, parked_reason = ?, next_attempt_at_ms = ?, attempts_json = ?, acceptance_json = ?, execution_json = ?, updated_at = ?
        WHERE delivery_id = ?
      `).run(
        attemptResult.waitingForReceiver ? 0 : 1,
        nextDelivery.status,
        nextDelivery.parked_reason,
        attemptResult.next_attempt_at_ms,
        JSON.stringify(nextDelivery.attempts),
        JSON.stringify(nextDelivery.acceptance),
        JSON.stringify(nextDelivery.execution),
        nowIso,
        deliveryId,
      )
      deltas.push(this.appendDelta([{ kind: 'delivery_updated', delivery: nextDelivery }], nowIso, nowMs))
      return nextDelivery
    }
    const updated = this.inTx(() => {
      const primary = record(deliveryId)
      const members = this.db.prepare('SELECT id FROM card_notices WHERE batch=? AND id<>?').all(deliveryId, deliveryId)
      for (const member of members) record(String(member.id))
      if (attemptResult.nextStatus === 'accepted') {
        this.db.prepare('DELETE FROM card_notices WHERE batch=?').run(deliveryId)
      }
      return primary
    })
    this.emitDeltas(deltas)
    return updated
  }

  requeueDeliveryForRedeliver(
    deliveryId: string,
    caller: EventerCaller,
    nowMs = this.now(),
  ): EventerDelivery {
    if (caller.verification !== 'proven') {
      throw new EventerAuthorizationError('Redelivery requires a proven caller identity')
    }
    const nowIso = new Date(nowMs).toISOString()
    let emitDelta: EventerDelta | null = null
    const updated = this.inTx(() => {
      const delRow = this.db.prepare('SELECT * FROM eventer_deliveries WHERE delivery_id = ?').get(deliveryId) as Record<string, unknown> | undefined
      if (!delRow) throw new EventerNotFoundError(`Delivery ${deliveryId} not found`)
      const current = this.rowToDelivery(delRow)
      const listenerRow = this.db.prepare('SELECT * FROM eventer_listeners WHERE listener_id = ?').get(current.delivery.listener_id) as Record<string, unknown> | undefined
      if (!listenerRow) throw new EventerAuthorizationError(`Cannot verify ownership of delivery ${deliveryId}`)
      this.assertCanManageListener(this.rowToStoredWatch(listenerRow).listener, caller)
      if (current.delivery.status === 'accepted') {
        throw new EventerStateTransitionError(`Delivery ${deliveryId} was already accepted (receipt: ${current.delivery.acceptance.receipt_id ?? 'recorded'})`)
      }
      if (current.delivery.status === 'obsolete') {
        throw new EventerStateTransitionError(`Delivery ${deliveryId} is obsolete`)
      }
      const nextDelivery: EventerDelivery = {
        ...current.delivery,
        status: 'pending',
        parked_reason: null,
      }
      this.db.prepare(`
        UPDATE eventer_deliveries
        SET cycle_attempts = 0, cycle_start = json_array_length(attempts_json), status = 'pending', parked_reason = NULL, next_attempt_at_ms = ?, updated_at = ?
        WHERE delivery_id = ?
      `).run(nowMs, nowIso, deliveryId)
      emitDelta = this.appendDelta([{ kind: 'delivery_updated', delivery: nextDelivery }], nowIso, nowMs)
      return nextDelivery
    })
    if (emitDelta) this.emitDeltas([emitDelta])
    return updated
  }

  recordExecutionObserved(
    deliveryId: string,
    execution: EventerDelivery['execution'],
    nowMs = this.now(),
  ): EventerDelivery {
    const nowIso = new Date(nowMs).toISOString()
    let emitDelta: EventerDelta | null = null
    const updated = this.inTx(() => {
      const delRow = this.db.prepare('SELECT * FROM eventer_deliveries WHERE delivery_id = ?').get(deliveryId) as Record<string, unknown> | undefined
      if (!delRow) throw new EventerNotFoundError(`Delivery ${deliveryId} not found`)
      const current = this.rowToDelivery(delRow)
      if (!current.delivery.acceptance.accepted && execution.status === 'carried_out') {
        throw new EventerStateTransitionError('Cannot mark execution carried_out before receiver acceptance')
      }
      const nextDelivery: EventerDelivery = { ...current.delivery, execution }
      this.db.prepare('UPDATE eventer_deliveries SET execution_json = ?, updated_at = ? WHERE delivery_id = ?')
        .run(JSON.stringify(execution), nowIso, deliveryId)
      emitDelta = this.appendDelta([{ kind: 'delivery_updated', delivery: nextDelivery }], nowIso, nowMs)
      return nextDelivery
    })
    if (emitDelta) this.emitDeltas([emitDelta])
    return updated
  }

  upsertSourceHealth(report: EventerSourceHealth, nowMs = this.now()): void {
    const source = effectiveSourceHealth(report, nowMs)
    const nowIso = new Date(nowMs).toISOString()
    let emitDelta: EventerDelta | null = null
    this.inTx(() => {
      const prev = this.readSourcesMap().get(source.source_id)
      const changed = !prev || canonicalSourceSignature(prev) !== canonicalSourceSignature(source)
      this.latchExpiredSource(prev, nowMs)
      this.db.prepare(`
        INSERT INTO eventer_sources (source_id, health_json, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(source_id) DO UPDATE SET health_json = excluded.health_json, updated_at = excluded.updated_at
      `).run(source.source_id, JSON.stringify(source), nowIso)
      if (changed) {
        this.latchAbsenceGaps(nowMs)
        emitDelta = this.appendDelta([{ kind: 'source_health_changed', source }], nowIso, nowMs)
        this.pruneRetention(nowMs)
      }
    })
    if (emitDelta) this.emitDeltas([emitDelta])
  }

  clearSourceHealth(sourceId: string, nowMs = this.now()): void {
    const nowIso = new Date(nowMs).toISOString()
    const delta = this.inTx(() => {
      const prev = this.readSourcesMap().get(sourceId)
      if (!prev) return
      this.latchExpiredSource(prev, nowMs)
      this.db.prepare('DELETE FROM eventer_sources WHERE source_id = ?').run(sourceId)
      const source: EventerSourceHealth = {
        ...prev, health: 'ok', reason: null, last_observed_at: nowIso, last_success_at: nowIso,
      }
      const recovery = this.appendDelta([{ kind: 'source_health_changed', source }], nowIso, nowMs)
      this.pruneRetention(nowMs)
      return recovery
    })
    if (delta) this.emitDeltas([delta])
  }

  isCardWaitClaimed(cardId: string, generation: string): boolean {
    if (this.db.prepare(`
      SELECT 1 FROM eventer_listeners l
      WHERE ${hasCardClaim('l')}
        AND json_extract(card_binding_json, '$.card_id') = ?
        AND json_extract(card_binding_json, '$.wait_generation') = ?
      LIMIT 1
    `).get(cardId, generation)) {
      return true
    }
    return Boolean(this.db.prepare(`
      SELECT 1 FROM eventer_card_wait_intents
      WHERE card_id = ?
        AND phase IN ('listener_pending', 'card_written')
        AND (wait_generation = ? OR wait_generation IS NULL)
      LIMIT 1
    `).get(cardId, generation))
  }

  getRetention(): EventerRetention {
    const bounds = this.db.prepare('SELECT MIN(sequence) AS oldest_seq, MAX(sequence) AS newest_seq FROM eventer_history').get() as {
      oldest_seq: number | null
      newest_seq: number | null
    }
    return {
      oldest_cursor: bounds.oldest_seq === null ? null : cursorForSeq(bounds.oldest_seq),
      oldest_sequence: bounds.oldest_seq,
      newest_cursor: bounds.newest_seq === null ? null : cursorForSeq(bounds.newest_seq),
      newest_sequence: bounds.newest_seq,
      max_events: this.maxEvents,
      max_age_ms: this.maxAgeMs,
    }
  }

  removeJiraCards(removed: JiraRemoval, nowMs = this.now()) {
    const pattern = 'cardId' in removed ? removed.cardId : `${removed.projectPrefix}*`
    const delta = this.inTx(() => {
      const rows = this.db.prepare(`
        DELETE FROM eventer_cards WHERE source_id = 'board:jira' AND card_id GLOB ?
        RETURNING card_id
      `).all(pattern) as Array<{ card_id: string }>
      const retained = this.db.prepare(`
        SELECT d.sequence, c.key, json_extract(c.value, '$.card.card_id') AS card_id
        FROM eventer_deltas d, json_each(d.delta_json, '$.changes') c
        WHERE json_extract(c.value, '$.kind') = 'card_wait_changed'
          AND json_extract(c.value, '$.card.card_id') GLOB ?
      `).all(pattern) as Array<{ sequence: number; key: number; card_id: string }>
      const ids = new Set(rows.map(row => row.card_id))
      if ('cardId' in removed) ids.add(removed.cardId)
      const redact = this.db.prepare(`
        UPDATE eventer_deltas SET delta_json = json_set(delta_json, ?, json_object('kind', 'card_removed', 'card_id', ?))
        WHERE sequence = ?
      `)
      for (const row of retained) {
        ids.add(row.card_id)
        redact.run(`$.changes[${row.key}]`, row.card_id, row.sequence)
      }
      if (!ids.size) return null
      const changes: EventerChange[] = Array.from(ids, card_id => ({ kind: 'card_removed', card_id }))
      const built = this.appendDelta(changes, new Date(nowMs).toISOString(), nowMs)
      this.pruneRetention(nowMs)
      return built
    })
    if (delta) this.emitDeltas([delta])
  }

  syncBoardCards(
    sources: readonly BoardSourceSync[],
    nowMs = this.now(),
  ): { delta: EventerDelta | null; changedCards: number } {
    const nowIso = new Date(nowMs).toISOString()
    let changedCards = 0
    const delta = this.inTx(() => {
      const existingSources = this.readSourcesMap()
      const listenersByCard = this.boundListenersByCard()
      const existingRows = this.db.prepare('SELECT card_id, source_id, card_json FROM eventer_cards').all() as Array<{
        card_id: string
        source_id: string
        card_json: string
      }>
      const existingCards = new Map(existingRows.map(r => [
        r.card_id,
        { source_id: r.source_id, card: JSON.parse(r.card_json) as EventerCardWait },
      ]))
      const changes: EventerChange[] = []

      for (const src of sources) {
        const prevSource = existingSources.get(src.source_id)
        const effectiveSource = prevSource && effectiveSourceHealth(prevSource, nowMs)
        const sourceHealth: EventerSourceHealth = {
          source_id: src.source_id,
          provider: src.provider,
          family: 'jira',
          health: src.health,
          reason: src.reason,
          last_observed_at: src.last_observed_at,
          last_success_at: src.last_success_at ?? prevSource?.last_success_at ?? null,
          fresh_until: src.fresh_until,
          journal_accounting: null,
        }
        const sourceChanged = !prevSource ||
          prevSource.health !== sourceHealth.health ||
          effectiveSource?.health !== sourceHealth.health ||
          prevSource.reason !== sourceHealth.reason ||
          JSON.stringify(prevSource.journal_accounting) !== JSON.stringify(sourceHealth.journal_accounting)
        if (
          sourceChanged ||
          prevSource.fresh_until !== sourceHealth.fresh_until ||
          prevSource.last_observed_at !== sourceHealth.last_observed_at ||
          prevSource.last_success_at !== sourceHealth.last_success_at
        ) {
          this.db.prepare(`
            INSERT INTO eventer_sources (source_id, health_json, updated_at)
            VALUES (?, ?, ?)
            ON CONFLICT(source_id) DO UPDATE SET health_json = excluded.health_json, updated_at = excluded.updated_at
          `).run(sourceHealth.source_id, JSON.stringify(sourceHealth), nowIso)
        }
        if (sourceChanged) {
          changes.push({ kind: 'source_health_changed', source: sourceHealth })
        }

        const seenIds = new Set<string>()
        for (const rawCard of src.cards) {
          seenIds.add(rawCard.card_id)
          const matchedListeners = [...new Set([
            ...(listenersByCard.get(rawCard.card_id) ?? []),
            ...(listenersByCard.get(rawCard.card_key) ?? []),
          ])].sort()
          const nextCard = eventerCardWaitSchema.parse({
            ...rawCard,
            wiring_status: matchedListeners.length > 0 ? 'wired' : 'unwired',
            listener_ids: matchedListeners,
          })
          const prev = existingCards.get(nextCard.card_id)
          if (!prev || prev.source_id !== src.source_id ||
            effectiveBoardCard(prev.card, effectiveSource).freshness !== nextCard.freshness ||
            canonicalCardSignature(prev.card) !== canonicalCardSignature(nextCard)) {
            this.db.prepare(`
              INSERT INTO eventer_cards (card_id, card_key, source_id, card_json, updated_at)
              VALUES (?, ?, ?, ?, ?)
              ON CONFLICT(card_id) DO UPDATE SET
                card_key = excluded.card_key,
                source_id = excluded.source_id,
                card_json = excluded.card_json,
                updated_at = excluded.updated_at
            `).run(nextCard.card_id, nextCard.card_key, src.source_id, JSON.stringify(nextCard), nowIso)
            changes.push({ kind: 'card_wait_changed', card: nextCard })
            changedCards++
          }
        }

        for (const [cardId, existing] of existingCards) {
          if (existing.source_id !== src.source_id || seenIds.has(cardId)) continue
          const nonWaitingStatus = src.nonWaitingStatuses.get(cardId)
          if (nonWaitingStatus !== undefined || src.complete) {
            const stoppedCard = eventerCardWaitSchema.parse({
              ...existing.card,
              status: nonWaitingStatus || 'No longer waiting',
              ...(src.complete ? { freshness: 'fresh' as const } : { freshness: 'stale' as const }),
            })
            this.db.prepare('DELETE FROM eventer_cards WHERE card_id = ?').run(cardId)
            changes.push({ kind: 'card_wait_changed', card: stoppedCard })
            changedCards++
          } else {
            const oldCard = eventerCardWaitSchema.parse({
              ...existing.card,
              freshness: 'stale' as const,
            })
            if (canonicalCardSignature(existing.card) !== canonicalCardSignature(oldCard)) {
              this.db.prepare('UPDATE eventer_cards SET card_json = ?, updated_at = ? WHERE card_id = ?')
                .run(JSON.stringify(oldCard), nowIso, cardId)
              changes.push({ kind: 'card_wait_changed', card: oldCard })
              changedCards++
            }
          }
        }
      }

      if (!changes.length) return null
      const built = this.appendDelta(changes, nowIso, nowMs)
      this.pruneRetention(nowMs)
      return built
    })
    if (delta) this.emitDeltas([delta])
    return { delta, changedCards }
  }

  getCoverageSummary(nowMs = this.now()): EventerCoverageSummary {
    const nowIso = new Date(nowMs).toISOString()
    const sources = [...this.readSourcesMap(nowMs).values()]
    const allGaps = this.readGaps()
    const meta = this.db.prepare('SELECT expected_journal_total FROM eventer_feed_meta WHERE id = 1').get() as {
      expected_journal_total: number | null
    }
    if (meta.expected_journal_total !== null) {
      // The upstream journal checkpoint excludes the service's own intake.
      const upstream = sources.filter(source => !source.source_id.startsWith('publish:'))
      const local = sources.filter(source => source.source_id.startsWith('publish:'))
      const localTotal = local.reduce((n, source) => n + (source.journal_accounting?.journal_position ?? 0), 0)
      const journal = reconcileJournalAccounting(upstream, meta.expected_journal_total, nowIso)
      const published = reconcileJournalAccounting(local, localTotal, nowIso)
      const existingIds = new Set(allGaps.map(g => g.gap_id))
      for (const g of [...journal.gaps, ...published.gaps]) {
        if (existingIds.has(g.gap_id)) continue
        existingIds.add(g.gap_id)
        allGaps.push(g)
      }
    }
    let status: EventerCoverageSummary['status'] = 'complete'
    if (allGaps.length > 0) status = 'coverage_gap'
    else if (sources.some(s => s.health === 'partial')) status = 'partial'
    else if (sources.some(hasIncompleteCoverage)) status = 'unknown'

    const latestObservedMs = sources
      .map(s => s.last_observed_at ? Date.parse(s.last_observed_at) : NaN)
      .filter(Number.isFinite)
    const lagMs = latestObservedMs.length ? Math.max(0, nowMs - Math.max(...latestObservedMs)) : null

    return {
      status,
      lag_ms: lagMs,
      gaps: allGaps,
      sources,
    }
  }

  getSnapshot(nowMs = this.now(), historyLimit = 100): EventerSnapshot {
    const nowIso = new Date(nowMs).toISOString()
    const meta = this.db.prepare('SELECT last_seq FROM eventer_feed_meta WHERE id = 1').get() as { last_seq: number }
    const effectiveSources = this.readSourcesMap(nowMs)
    const listeners = (this.db.prepare('SELECT * FROM eventer_listeners ORDER BY armed_at_ms ASC, listener_id ASC').all() as Array<Record<string, unknown>>)
      .map(r => this.rowToStoredWatch(r).listener)
    const cards = (this.db.prepare('SELECT source_id, card_json FROM eventer_cards ORDER BY card_key ASC, card_id ASC').all() as Array<{ source_id: string; card_json: string }>)
      .map(r => effectiveBoardCard(JSON.parse(r.card_json) as EventerCardWait, effectiveSources.get(r.source_id)))
    const targets = (this.db.prepare('SELECT recipient_json FROM eventer_targets ORDER BY target_id ASC').all() as Array<{ recipient_json: string }>)
      .map(r => JSON.parse(r.recipient_json) as EventerRecipientTarget)
    const currentStates = (this.db.prepare('SELECT state_json FROM eventer_states ORDER BY topic ASC').all() as Array<{ state_json: string }>)
      .map(r => JSON.parse(r.state_json) as EventerStateObservation)
    const recentHistoryRows = (this.db.prepare('SELECT entry_json FROM eventer_history ORDER BY sequence DESC LIMIT ?').all(historyLimit) as Array<{ entry_json: string }>)
      .reverse()
    const recentHistory = recentHistoryRows.map(r => JSON.parse(r.entry_json) as EventerHistoryEntry)
    const deliveries = (this.db.prepare('SELECT * FROM eventer_deliveries ORDER BY updated_at ASC, delivery_id ASC').all() as Array<Record<string, unknown>>)
      .map(r => this.rowToDelivery(r).delivery)

    return {
      schema: EVENTER_CONTRACT_SCHEMA,
      server_time: nowIso,
      snapshot_watermark: {
        cursor: cursorForSeq(meta.last_seq),
        sequence: meta.last_seq,
        captured_at: nowIso,
      },
      retention: this.getRetention(),
      coverage: this.getCoverageSummary(nowMs),
      listeners,
      cards,
      targets,
      current_states: currentStates,
      recent_history: recentHistory,
      deliveries,
    }
  }

  inspectHistoryEntry(eventIdOrCursor: string): EventerHistoryEntry | null {
    const row = this.db.prepare('SELECT entry_json FROM eventer_history WHERE event_id = ? OR cursor = ? LIMIT 1')
      .get(eventIdOrCursor, eventIdOrCursor) as { entry_json: string } | undefined
    return row ? JSON.parse(row.entry_json) as EventerHistoryEntry : null
  }

  getDeltasAfter(afterCursor: string, nowMs = this.now()):
    | { ok: true; deltas: EventerDelta[] }
    | { ok: false; resume: EventerHistoryResume } {
    const nowIso = new Date(nowMs).toISOString()
    const seq = parseCursorSeq(afterCursor)
    const meta = this.db.prepare('SELECT last_seq, deltas_evicted_through_seq FROM eventer_feed_meta WHERE id = 1').get() as {
      last_seq: number
      deltas_evicted_through_seq: number
    }
    const retention = this.getRetention()
    if (seq === null || seq > meta.last_seq) {
      return {
        ok: false,
        resume: {
          status: 'unknown',
          schema: EVENTER_CONTRACT_SCHEMA,
          server_time: nowIso,
          reason: `Cursor ${afterCursor} is unknown or ahead of server sequence ${meta.last_seq}`,
        },
      }
    }
    if (seq < meta.deltas_evicted_through_seq) {
      return {
        ok: false,
        resume: {
          status: 'expired_cursor',
          schema: EVENTER_CONTRACT_SCHEMA,
          server_time: nowIso,
          requested_cursor: afterCursor,
          retention,
          rebuild_required: true,
          reason: `Cursor ${afterCursor} precedes evicted feed floor ev:seq:${meta.deltas_evicted_through_seq}; rebuild from a fresh snapshot`,
        },
      }
    }
    const rows = this.db.prepare('SELECT delta_json FROM eventer_deltas WHERE sequence > ? ORDER BY sequence ASC')
      .all(seq) as Array<{ delta_json: string }>
    const deltas = rows.map(r => JSON.parse(r.delta_json) as EventerDelta)
    if (deltas.length > 0 && deltas[0]!.sequence > seq + 1) {
      const gap: EventerCoverageGap = {
        gap_id: `gap:feed:${seq}:${deltas[0]!.sequence}`,
        source_id: null,
        reason: 'dropped_events',
        expected_count: deltas[0]!.sequence - seq,
        accounted_count: 1,
        missing_count: deltas[0]!.sequence - seq - 1,
        from_cursor: afterCursor,
        to_cursor: deltas[0]!.cursor,
        detected_at: nowIso,
        detail: `Feed sequence gap between ${afterCursor} and ${deltas[0]!.cursor}`,
      }
      return {
        ok: false,
        resume: {
          status: 'history_gap',
          schema: EVENTER_CONTRACT_SCHEMA,
          server_time: nowIso,
          requested_cursor: afterCursor,
          gap,
          retention,
          rebuild_required: true,
          entries: [],
        },
      }
    }
    return {
      ok: true,
      deltas,
    }
  }

  getHistory(
    options: { after?: string; limit?: number } = {},
    nowMs = this.now(),
  ): EventerHistoryResume {
    const nowIso = new Date(nowMs).toISOString()
    const limit = Math.min(500, Math.max(1, options.limit ?? 100))
    const meta = this.db.prepare('SELECT last_seq, evicted_through_seq FROM eventer_feed_meta WHERE id = 1').get() as {
      last_seq: number
      evicted_through_seq: number
    }
    const retention = this.getRetention()
    const coverage = this.getCoverageSummary(nowMs)

    const afterCursor = options.after ?? cursorForSeq(meta.evicted_through_seq)
    const afterSeq = parseCursorSeq(afterCursor)
    if (afterSeq === null || afterSeq > meta.last_seq) {
      return {
        status: 'unknown',
        schema: EVENTER_CONTRACT_SCHEMA,
        server_time: nowIso,
        reason: `Cursor ${afterCursor} is unknown or ahead of server sequence ${meta.last_seq}`,
      }
    }
    if (afterSeq < meta.evicted_through_seq) {
      return {
        status: 'expired_cursor',
        schema: EVENTER_CONTRACT_SCHEMA,
        server_time: nowIso,
        requested_cursor: afterCursor,
        retention,
        rebuild_required: true,
        reason: `Cursor ${afterCursor} precedes retention floor ${retention.oldest_cursor ?? cursorForSeq(meta.evicted_through_seq)}; rebuild from a fresh snapshot`,
      }
    }

    const rows = this.db.prepare('SELECT entry_json FROM eventer_history WHERE sequence > ? ORDER BY sequence ASC LIMIT ?')
      .all(afterSeq, limit + 1) as Array<{ entry_json: string }>
    const hasMore = rows.length > limit
    const entries = rows.slice(0, limit).map(r => JSON.parse(r.entry_json) as EventerHistoryEntry)
    const nextCursor = entries.length > 0 ? entries[entries.length - 1]!.cursor : afterCursor

    return {
      status: 'ok',
      schema: EVENTER_CONTRACT_SCHEMA,
      server_time: nowIso,
      cursor: afterCursor,
      next_cursor: nextCursor,
      has_more: hasMore,
      retention,
      coverage,
      entries,
    }
  }

  private toReportSource(
    sourceId: string,
    source: EventerSourceHealth | undefined,
    cardFreshness?: EventerFreshness,
  ): EventerWaitComparisonSource {
    if (!source) {
      return {
        source_id: sourceId,
        provider: sourceId.split(':')[1] ?? 'work',
        health: 'unknown',
        freshness: cardFreshness ?? 'unknown',
        reason: 'Board source has not been observed yet',
        last_observed_at: null,
        last_success_at: null,
        fresh_until: null,
      }
    }
    const freshness: EventerFreshness = source.health === 'ok'
      ? (cardFreshness === 'stale' ? 'stale' : 'fresh')
      : source.health === 'partial' || source.health === 'stale' ||
          (source.health === 'unavailable' && cardFreshness === 'stale')
        ? 'stale'
        : 'unknown'
    return {
      source_id: source.source_id,
      provider: source.provider,
      health: source.health,
      freshness,
      reason: source.reason,
      last_observed_at: source.last_observed_at,
      last_success_at: source.last_success_at,
      fresh_until: source.fresh_until,
    }
  }

  private deriveWaitCondition(card: EventerCardWait): {
    targetId: string | null
    typed: WaitCondition | null
    parseError: string | null
  } {
    const parsedLine = parseWaitLine(card.wait_text)
    const unblocksWhen = (parsedLine ? parsedLine.unblocks_when : card.wait_text).trimStart()
    const targetId = card.waiting_on.id ?? parsedLine?.id.slice(0, 256) ?? null
    if (card.wait_type !== 'Event' || !/^tinstar-wait-v1\b/i.test(unblocksWhen)) {
      return { targetId, typed: null, parseError: null }
    }
    try {
      const typed = parseWaitCondition(card.wait_type, targetId ?? '', unblocksWhen)
      if (typed && typed.field.length > 256) {
        return { targetId, typed: null, parseError: 'The field exceeds the listener field length limit' }
      }
      return typed
        ? { targetId, typed, parseError: null }
        : { targetId, typed: null, parseError: 'Expected a JSON equality condition after tinstar-wait-v1' }
    } catch (error) {
      return {
        targetId,
        typed: null,
        parseError: (error instanceof Error ? error.message : String(error)).slice(0, 4000) || 'Invalid wait marker',
      }
    }
  }

  private buildProposedListener(card: EventerCardWait, typed: WaitCondition | null): EventerWaitComparisonProposal | null {
    if (!typed) return null
    const field = ['environment', 'source_id', 'family', 'event_type', 'topic'].includes(typed.field)
      ? `state.${typed.field}` : typed.field
    const condition: EventerCondition = {
      type: 'current_state',
      topic: typed.topic,
      filters: [{ field, op: 'eq', value: typed.equals }],
    }
    const family = inferFamily(condition)
    const lifetime: EventerLifetime = card.next_check_in
      ? { kind: 'once_with_deadline', deadline_at: card.next_check_in, notify_on_timeout: true }
      : { kind: 'once' }
    return {
      status: 'proposal',
      basis: 'deterministic_wait_marker',
      family,
      label: `Proposed wait on ${card.card_key}: ${typed.field} = ${String(typed.equals)}`.slice(0, 256),
      condition,
      lifetime,
      action: { kind: 'wake_me' },
      note: 'Proposal derived from structured wait marker only; not verified or armed. Review owner, check-in, and condition before registering.',
    }
  }

  // Keep cards, registrations and source health on one snapshot without taking a write lock.
  getWaitComparisonReport(nowMs = this.now()): EventerWaitComparisonReport {
    return this.inTx(() => this.readWaitComparison(nowMs), 'DEFERRED')
  }

  private readWaitComparison(nowMs: number) {
    const states = this.readStatesMap()
    const nowIso = new Date(nowMs).toISOString()
    const effectiveSources = this.readSourcesMap(nowMs)
    const cardRows = this.db.prepare('SELECT source_id, card_json FROM eventer_cards ORDER BY card_key ASC, card_id ASC')
      .all() as Array<{ source_id: string; card_json: string }>

    const listenersByCard = new Map<string, (EventerListener & { updated_at: string })[]>()
    const addByCard = <T>(map: Map<string, T[]>, ref: string, value: T) => {
      let list = map.get(ref)
      if (!list) {
        list = []
        map.set(ref, list)
      }
      list.push(value)
    }

    const listenerRows = this.db.prepare(`
      SELECT * FROM eventer_listeners
      WHERE card_binding_json IS NOT NULL
      ORDER BY armed_at_ms DESC, revision DESC, listener_id ASC
    `).all() as Array<Record<string, unknown>>
    for (const row of listenerRows) {
      const listener = this.rowToStoredWatch(row).listener
      if (!listener.card_binding) continue
      addByCard(listenersByCard, listener.card_binding.card_id, { ...listener, updated_at: String(row.updated_at) })
    }

    const exceptionsByCard = new Map<string, { exception: EventerWaitComparisonException; blocker: CardWaitBlocker }[]>()
    const exceptionRows = this.db.prepare(`
      SELECT * FROM eventer_manual_wait_exceptions
      WHERE active = 1
      ORDER BY recorded_at DESC, operation_id ASC
    `).all() as Array<Record<string, unknown>>
    for (const row of exceptionRows) {
      const exc: EventerWaitComparisonException = {
        operation_id: String(row.operation_id),
        wait_generation: String(row.wait_generation),
        condition: String(row.condition_text),
        reason: String(row.reason),
        owner: String(row.owner),
        next_check_in: String(row.next_check_in),
        recorded_by: String(row.recorded_by),
        recorded_at: String(row.recorded_at),
      }
      addByCard(exceptionsByCard, String(row.card_id), {
        exception: exc, blocker: JSON.parse(String(row.blocker_json)) as CardWaitBlocker,
      })
    }

    const intentsByCard = new Map<string, CardWaitIntent[]>()
    const intentRows = this.db.prepare(`
      SELECT * FROM eventer_card_wait_intents
      ORDER BY created_at DESC, operation_id ASC
    `).all() as Array<Record<string, unknown>>
    for (const row of intentRows) {
      const intent = this.rowToCardWaitIntent(row)
      addByCard(intentsByCard, intent.card_id, intent)
    }

    const entries: EventerWaitComparisonEntry[] = []
    const boardSourcesById = new Map<string, EventerWaitComparisonSource>()
    for (const source of effectiveSources.values()) {
      if (isBoardSource(source)) boardSourcesById.set(source.source_id, this.toReportSource(source.source_id, source))
    }

    // eventer_cards has one row per stable card ID. Display keys can be reused across projects.
    for (const row of cardRows) {
      const parsed = JSON.parse(row.card_json) as EventerCardWait
      const effectiveSource = effectiveSources.get(row.source_id)
      const card = effectiveBoardCard(parsed, effectiveSource)

      const sourceEntry = this.toReportSource(row.source_id, effectiveSource, card.freshness)
      if (!boardSourcesById.has(sourceEntry.source_id)) boardSourcesById.set(sourceEntry.source_id, sourceEntry)

      // Board observations may lack a generation. In that case compare the actual blocker
      // so that a listener left armed for an earlier wait cannot prove a different wait.
      const parsedLine = parseWaitLine(card.wait_text)
      const conditionText = (parsedLine?.unblocks_when ?? card.wait_text).trim()
      const target = card.waiting_on.id ?? parsedLine?.id
      const matchesWait = (generation: string | null, blocker: CardWaitBlocker) =>
        card.wait_generation ? generation === card.wait_generation :
          blocker.type === card.wait_type && blocker.target === target && blocker.unblocks_when.trim() === conditionText
      const matchingIntents = (intentsByCard.get(card.card_id) ?? []).filter(i =>
        matchesWait(i.wait_generation ?? i.pre_wait_generation, i.blocker))
      const matchingListeners = (listenersByCard.get(card.card_id) ?? []).filter(listener =>
        card.wait_generation ? listener.card_binding?.wait_generation === card.wait_generation :
          matchingIntents.some(i => i.listener_id === listener.listener_id))
      const activeException = (exceptionsByCard.get(card.card_id) ?? [])
        .find(e => matchesWait(e.exception.wait_generation, e.blocker))?.exception ?? null

      const armedListeners = matchingListeners.filter(l => l.status === 'armed')
      const pendingIntents = matchingIntents.filter(i =>
        i.phase === 'intent_written' || i.phase === 'listener_pending' || i.phase === 'card_written')
      const pausedListeners = matchingListeners.filter(l =>
        l.status === 'paused' && !pendingIntents.some(i => i.listener_id === l.listener_id))
      const ended = matchingListeners.filter(l => ['matched', 'timed_out', 'expired', 'cancelled'].includes(l.status))
        .sort((a, b) => b.updated_at.localeCompare(a.updated_at))[0]
      const failed = [
        ...matchingIntents.filter(i => i.phase === 'failed'),
        ...matchingListeners.filter(l => l.status === 'failed_to_arm'),
      ].sort((a, b) => b.updated_at.localeCompare(a.updated_at))[0]

      const { targetId, typed, parseError } = this.deriveWaitCondition(card)
      let proposedListener = this.buildProposedListener(card, typed)
      const proposalIssue = typed?.field === 'revision' && workflowBranchTopic.test(typed.topic)
        ? 'A workflow revision marker names a commit. Use its hashed revision token in a listener.'
        : proposedListener && checkListenerCondition(proposedListener.condition)
      if (proposalIssue) proposedListener = null

      let registrationState: EventerWaitRegistrationState = 'unregistered'
      let proofOfRegistration: EventerWaitComparisonEntry['proof_of_registration'] = null
      let needsPersonReason: string | null = null
      let waitGeneration = card.wait_generation
      const conditions = armedListeners.map(l => l.condition)

      const intentIsNewerThanException = (intent: CardWaitIntent | undefined) =>
        Boolean(intent && (!activeException || intent.created_at >= activeException.recorded_at))
      const pausedIntent = pausedListeners.length > 0
        ? matchingIntents.find(i => i.listener_id === pausedListeners[0]!.listener_id)
        : undefined

      const armed = armedListeners.length === 1 ? armedListeners[0] : undefined
      const checked = armed && checkListenerCondition(armed.condition)
      if (armed && checked) {
        registrationState = 'failed_registration'
        needsPersonReason = `Armed listener ${armed.listener_id} needs a person to replace its condition. ${checked}`
        proposedListener = null
        waitGeneration = waitGeneration ?? armed.card_binding!.wait_generation
      } else if (armed) {
        const binding = armed.card_binding!
        registrationState = 'registered'
        proofOfRegistration = {
          listener_id: armed.listener_id,
          revision: armed.revision,
          operation_id: armed.operation_id,
          status: 'armed',
          armed_at: armed.armed_at,
          family: armed.family,
          label: armed.label,
          condition: armed.condition,
          lifetime: armed.lifetime,
          action: armed.action,
          target_id: armed.action.target_id,
          card_binding: binding,
        }
        proposedListener = null
        waitGeneration = waitGeneration ?? binding.wait_generation
      } else if (armedListeners.length > 1) {
        registrationState = 'unregistered'
        needsPersonReason = `needs a person, because multiple active listeners (${armedListeners.map(l => l.listener_id).join(', ')}) are bound to this card; retire stale registrations`
        waitGeneration = waitGeneration ?? armedListeners[0]!.card_binding?.wait_generation ?? null
      } else if (pendingIntents.length > 0 && (!activeException || intentIsNewerThanException(pendingIntents[0]))) {
        const pending = pendingIntents[0]!
        conditions.push(pending.condition)
        registrationState = 'pending_registration'
        needsPersonReason = `needs a person, because wait registration ${pending.operation_id} is pending in phase ${pending.phase}${pending.status_reason ? ` (${pending.status_reason})` : ''}; repeat the operation to complete or repair it`
        waitGeneration = waitGeneration ?? pending.wait_generation
      } else if (pausedListeners.length > 0 && (!activeException || intentIsNewerThanException(pausedIntent))) {
        const paused = pausedListeners[0]!
        conditions.push(paused.condition)
        registrationState = 'paused_registration'
        needsPersonReason = `needs a person, because listener ${paused.listener_id} is paused (${paused.status_reason ?? 'manually paused'}) and not actively armed`
        waitGeneration = waitGeneration ?? paused.card_binding?.wait_generation ?? null
      } else if (activeException) {
        registrationState = 'manual_exception'
        needsPersonReason = `needs a person, because explicit manual exception is active (${activeException.reason}); owner ${activeException.owner}, next check-in ${activeException.next_check_in}`
        waitGeneration = waitGeneration ?? activeException.wait_generation
      } else if (ended && (!failed || ended.updated_at >= failed.updated_at)) {
        registrationState = 'unregistered'
        conditions.push(ended.condition)
        needsPersonReason = `needs a person, because listener ${ended.listener_id} already reached status ${ended.status} while the card remains in ${card.status}; clear the wait or register the next wait`
      } else if (failed) {
        conditions.push(failed.condition)
        registrationState = 'failed_registration'
        const detail = failed.status_reason ?? 'failed to arm'
        needsPersonReason = `needs a person, because wait registration failed (${detail}); inspect and register a new wait`
        waitGeneration = waitGeneration ?? ('wait_generation' in failed ? failed.wait_generation : failed.card_binding?.wait_generation) ?? null
      } else {
        registrationState = 'unregistered'
        if (card.wait_type === 'Actor') {
          needsPersonReason = 'needs a person, because this wait is blocked on an Actor (person) and cannot be auto-observed by Eventer'
        } else if (card.wait_type === 'Work') {
          needsPersonReason = 'needs a person, because this wait depends on other Work and has no Eventer listener registered'
        } else if (proposedListener) {
          needsPersonReason = 'needs a person, because no active Eventer listener is registered for this Event wait; review the proposed listener and register it or record a manual exception'
        } else if (proposalIssue) {
          needsPersonReason = 'needs a person to define an equivalent listener'
        } else if (parseError) {
          needsPersonReason = `needs a person, because no typed condition could be derived from the malformed wait marker (${parseError})`
        } else {
          needsPersonReason = 'needs a person, because no typed condition can be derived from the free-text wait description'
        }
      }

      if (!armed && proposalIssue && needsPersonReason) needsPersonReason = `${proposalIssue} ${needsPersonReason}`
      const eventSources = new Map<string, EventerWaitComparisonSource>()
      const ageSource = (source: EventerWaitComparisonSource): EventerWaitComparisonSource => {
        const future = source.last_observed_at !== null && Date.parse(source.last_observed_at) > nowMs
        const expired = source.fresh_until !== null && Date.parse(source.fresh_until) <= nowMs
        if (!future && !expired) return source
        const aged = future ? 'unknown' : 'stale'
        return {
          ...source,
          health: source.health === 'ok' ? aged : source.health,
          freshness: source.freshness === 'fresh' ? aged : source.freshness,
          reason: source.health !== 'ok' ? source.reason
            : future ? 'Observation timestamp is in the future' : 'Observation freshness expired',
        }
      }
      const addTopic = (topic: string) => {
        const state = states.get(topic)
        if (!state) {
          eventSources.set(topic, {
            source_id: topic, provider: 'unknown', health: 'unknown', freshness: 'missing',
            reason: 'No observation for this topic', last_observed_at: null, last_success_at: null, fresh_until: null,
          })
          return
        }
        const source = effectiveSources.get(state.source_id)
        eventSources.set(topic, ageSource({
          source_id: state.source_id, provider: source?.provider ?? state.family,
          health: source?.health ?? 'unknown', freshness: state.freshness, reason: source?.reason ?? null,
          last_observed_at: state.observed_at, last_success_at: source?.last_success_at ?? null,
          fresh_until: state.fresh_until,
        }))
      }
      const addFamily = (family: EventerFamily | undefined) => {
        for (const source of effectiveSources.values()) {
          if (isBoardSource(source) || (family && source.family !== family)) continue
          eventSources.set(source.source_id, ageSource(this.toReportSource(source.source_id, source)))
        }
      }
      for (const condition of conditions) {
        if (condition.type === 'current_state') addTopic(condition.topic)
        else if (condition.type === 'all_of' || condition.type === 'any_of') {
          for (const part of condition.parts) {
            if (part.kind === 'current_truth') addTopic(part.topic)
            else addFamily(part.family)
          }
        } else if ('filters' in condition) addFamily(condition.family)
      }
      if (!conditions.length && typed) addTopic(typed.topic)
      else if (!conditions.length && card.wait_type === 'Event' && targetId && states.has(targetId)) addTopic(targetId)

      const entry: EventerWaitComparisonEntry = {
        wait: {
          card_id: card.card_id,
          card_key: card.card_key,
          title: card.title,
          url: card.url,
          project: card.project,
          status: card.status,
          wait_generation: waitGeneration,
          next_check_in: card.next_check_in,
          waiting_on: card.waiting_on,
        },
        type: card.wait_type,
        condition: {
          raw_text: card.wait_text,
          target_id: targetId,
          typed: typed ? { topic: typed.topic, field: typed.field, equals: typed.equals, reason: typed.reason } : null,
          parse_error: parseError,
        },
        source: sourceEntry,
        event_sources: [...eventSources.values()],
        owner: card.owner,
        proposed_listener: proposedListener,
        registration_state: registrationState,
        proof_of_registration: proofOfRegistration,
        manual_exception: activeException,
        needs_person_reason: needsPersonReason?.slice(0, 4000) ?? null,
      }

      entries.push(entry)
    }

    const boardSources = [...boardSourcesById.values()].sort((a, b) => a.source_id.localeCompare(b.source_id))
    let boardCoverageStatus: EventerCoverageSummary['status'] = 'unknown'
    if (boardSources.length > 0) {
      if (boardSources.every(s => s.health === 'ok')) boardCoverageStatus = 'complete'
      else if (boardSources.some(s => s.health === 'partial')) boardCoverageStatus = 'partial'
      else boardCoverageStatus = 'unknown'
    }

    return eventerWaitComparisonReportSchema.parse({
      schema: EVENTER_CONTRACT_SCHEMA,
      read_only: true,
      generated_at: nowIso,
      board_coverage: {
        status: boardCoverageStatus,
        sources: boardSources,
      },
      summary: {
        total_waiting_cards: entries.length,
        registered_count: entries.filter(e => e.registration_state === 'registered').length,
        manual_exception_count: entries.filter(e => e.registration_state === 'manual_exception').length,
        paused_count: entries.filter(e => e.registration_state === 'paused_registration').length,
        pending_count: entries.filter(e => e.registration_state === 'pending_registration').length,
        failed_count: entries.filter(e => e.registration_state === 'failed_registration').length,
        unregistered_count: entries.filter(e => e.registration_state === 'unregistered').length,
        needs_person_count: entries.filter(e => e.needs_person_reason !== null).length,
        with_proposal_count: entries.filter(e => e.proposed_listener !== null).length,
      },
      cards: entries,
    })
  }
}

export type { EventerSourceAccounting }
