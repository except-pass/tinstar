import { expectedSnipTime } from './snipProgress'
import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import type { DatabaseSync as SqliteDatabase } from 'node:sqlite'
import { getConfigRoot } from '../configRoot'
import type { EvidenceRequest, ReviewPacket, ReviewerVerdictRef } from '../../shared/reviewPacket'
import type { CardFacts } from './source'
import type { TinsnipsMediaDescriptor, TinsnipsFollowUpItem, TinsnipsFollowUpKind, TinsnipsReviewRun, TinsnipsChapter, TinsnipsOperationAnswer, TinsnipsSkipRequest, TinsnipsSnipAnswer, TinsnipsSnipState } from '../../shared/tinsnipsApi'
import { secondLookPassed, type BulkRuleClassification } from './bulkRule'
import type { SecondLookResult } from './secondLook'
import { rewriteVerdictAttachmentLinksJson } from './verdictMedia'
import { textVersion } from './savedInput'
import { sanitize } from './corpus'
import { hasAllComments } from './topics'

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')

export function tinsnipsStorePath(root = getConfigRoot()): string {
  return join(root, 'tinsnips', 'tinsnips.sqlite')
}

const DAY_MS = 24 * 60 * 60 * 1000

export type IntakeJobState = 'queued' | 'running' | 'retry_wait' | 'completed' | 'follow_up' | 'superseded'

export type ClipJobState = 'queued' | 'running' | 'waiting_quota' | 'completed' | 'written_fallback'

export interface ClipJobRecord {
  job_key: string
  card_key: string
  review_cycle_id: string
  packet_version: string
  result_version: string
  day_key: string
  priority: number
  state: ClipJobState
  attempts: number
  quota_pauses?: number
  next_retry_at?: string | null
  kind: 'before_after' | 'walkthrough' | null
  fallback_line: string | null
  planner_model: string | null
  duration_s: number | null
  error: string | null
  created_at: string
  updated_at: string
}

export interface IntakeJobRecord {
  version_key: string
  card_key: string
  review_cycle_id: string
  packet_version: string
  text_version: string
  comments_hash: string
  last_edited: string | null
  state: IntakeJobState
  attempts: number
  quota_pauses?: number
  follow_up_day?: string | null
  next_retry_at: string | null
  last_error: string | null
  created_at: string
  updated_at: string
}

export type AiUsageKind = 'inspector' | 'second_look' | 'clip_plan' | 'clip_verify'

export interface AiUsageRow {
  id: number
  day: string
  card_key: string
  kind: AiUsageKind
  prompt_chars: number | null
  tokens_input: number
  tokens_output: number
  cached_tokens: number
  tokens_total: number
  measured: number
  recorded_at: string
}

interface PlacementSnapshot {
  packet: ReviewPacket
  facts: CardFacts
  media: TinsnipsMediaDescriptor[]
}

export interface IntakeVerdictRecord {
  version_key: string
  card_key: string
  review_cycle_id: string
  packet_version: string
  text_version: string
  comments_hash: string
  logged_at: string
  model: string
  topic: string | null
  line: string | null
  card_kind: 'visual' | 'hard' | 'simple' | null
  inspector_tokens: { input: number; output: number; cached?: number; total: number } | null
  verdict: ReviewerVerdictRef
  second_look: SecondLookResult | null
  snapshot: PlacementSnapshot | null
}

export function commentsMarksHash(packet: ReviewPacket): string {
  const marks = [...(packet.comment_marks ?? [])]
    .map(item => [item.id, item.at, item.hash])
    .sort((a, b) => a[0]!.localeCompare(b[0]!) || a[1]!.localeCompare(b[1]!))
  return createHash('sha256')
    .update(JSON.stringify({ marks, complete: hasAllComments(packet) }))
    .digest('hex')
}

// A result from the all-points rule needs the normal changed-card recheck, even on an unchanged card.
const INTAKE_VERSION = 'explicit:'
export const isCurrentIntakeVersion = (key: string) => key.startsWith(INTAKE_VERSION)

export function hasPlacement(verdict: unknown): boolean {
  const place = verdict && typeof verdict === 'object'
    ? (verdict as { placement?: { place?: unknown } }).placement?.place
    : undefined
  return place === 'individual' || place === 'bulk'
}

export function intakeVersionKey(packet: ReviewPacket): string {
  return INTAKE_VERSION + createHash('sha256').update(JSON.stringify([
    packet.card_key,
    packet.review_cycle_id,
    packet.packet_version,
    textVersion(packet),
    commentsMarksHash(packet),
  ])).digest('hex')
}

function placementRecord(packet: ReviewPacket, facts: CardFacts | undefined, verdict: ReviewerVerdictRef,
  version: string, attempt: string | null, request: string | null) {
  const { topic, line, owner_note, recommendation, placement } = verdict
  return JSON.stringify(sanitize({
    schema: 1, id: 'placement:' + version, kind: 'event', card: packet.card_key,
    parent: attempt, version, at: verdict.logged_at, stage: 'placement', outcome: 'placed',
    quality: attempt ? 'unrated' : 'generation missing', omissions: [...(attempt ? [] : ['generation missing']), 'source proof'],
    payload: { partial: true, revision: packet.packet_version, cycle: packet.review_cycle_id,
      final: { topic, line, owner_note, recommendation, placement }, request, facts,
      evidence: packet.evidence, related: packet.related_cards?.map(card => card.key) },
  }, false))
}

export class TinsnipsStore {
  readonly db: SqliteDatabase
  clipDigest?: (path: string) => string | undefined
  clipParts?: (digest: string, hashes: string[], paths: string[]) => void
  manualSnips = false
  private snapshotsRemovedAt = 0

  constructor(readonly path = tinsnipsStorePath()) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    this.db = new DatabaseSync(path)
    this.db.exec(`
      PRAGMA busy_timeout = 100;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS snip_versions (
        id TEXT PRIMARY KEY, subject TEXT NOT NULL, created TEXT NOT NULL, shown TEXT, parent TEXT
      );
      CREATE TABLE IF NOT EXISTS snip_feedback_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT UNIQUE NOT NULL,
        feedback_id TEXT NOT NULL, at TEXT NOT NULL, actor TEXT NOT NULL,
        subject_type TEXT NOT NULL, subject_id TEXT NOT NULL, card_key TEXT,
        kind TEXT NOT NULL, payload TEXT NOT NULL, schema_version INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS snip_feedback_current ON snip_feedback_events(feedback_id, kind, seq);
      CREATE TABLE IF NOT EXISTS posters (version TEXT PRIMARY KEY, bytes BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS verdicts (
        card_key TEXT NOT NULL,
        review_cycle_id TEXT NOT NULL,
        packet_version TEXT NOT NULL,
        logged_at TEXT NOT NULL,
        payload TEXT NOT NULL,
        PRIMARY KEY (card_key, review_cycle_id, packet_version)
      );
      CREATE TABLE IF NOT EXISTS review_runs (
        card_key TEXT PRIMARY KEY,
        payload TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS skips (
        card_key TEXT PRIMARY KEY,
        payload TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS evidence_requests (
        request_id TEXT PRIMARY KEY,
        card_key TEXT NOT NULL,
        review_cycle_id TEXT NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS submissions (selection_id TEXT PRIMARY KEY, operation_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS selections (
        selection_id TEXT PRIMARY KEY,
        payload TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS operations (
        operation_id TEXT PRIMARY KEY,
        payload TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS chapters (
        card_key TEXT NOT NULL,
        chapter_id TEXT NOT NULL,
        packet_version TEXT NOT NULL,
        payload TEXT NOT NULL,
        PRIMARY KEY (card_key, chapter_id)
      );
      CREATE TABLE IF NOT EXISTS snapshots (
        snapshot_id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        taken_at TEXT NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS placement_history (
        seq INTEGER PRIMARY KEY, payload TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS snip_history (
        seq INTEGER PRIMARY KEY, operation_id TEXT UNIQUE, card_key TEXT,
        review_cycle_id TEXT, snip_version TEXT, packet_version TEXT, requested_at TEXT
      );
      CREATE TABLE IF NOT EXISTS snip_requests (
        card_key TEXT NOT NULL,
        review_cycle_id TEXT NOT NULL,
        result_version TEXT NOT NULL,
        packet_version TEXT,
        operation_id TEXT NOT NULL,
        requested_at TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('preparing', 'ready', 'fallback')),
        fallback_line TEXT,
        PRIMARY KEY (card_key, review_cycle_id, result_version)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS snip_requests_op ON snip_requests (operation_id);
      CREATE TABLE IF NOT EXISTS clip_jobs (
        job_key TEXT PRIMARY KEY,
        card_key TEXT NOT NULL,
        review_cycle_id TEXT NOT NULL,
        packet_version TEXT NOT NULL,
        result_version TEXT NOT NULL,
        day_key TEXT NOT NULL,
        priority INTEGER NOT NULL DEFAULT 0,
        state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'waiting_quota', 'completed', 'written_fallback')),
        attempts INTEGER NOT NULL DEFAULT 0,
        quota_pauses INTEGER NOT NULL DEFAULT 0,
        next_retry_at TEXT,
        kind TEXT,
        fallback_line TEXT,
        planner_model TEXT,
        duration_s REAL,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS clip_jobs_card ON clip_jobs (card_key, updated_at);
      CREATE TABLE IF NOT EXISTS intake_jobs (
        version_key TEXT PRIMARY KEY,
        card_key TEXT NOT NULL,
        review_cycle_id TEXT NOT NULL,
        packet_version TEXT NOT NULL,
        text_version TEXT NOT NULL,
        comments_hash TEXT NOT NULL,
        last_edited TEXT,
        state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'retry_wait', 'completed', 'follow_up', 'superseded')),
        attempts INTEGER NOT NULL DEFAULT 0,
        quota_pauses INTEGER NOT NULL DEFAULT 0,
        priority INTEGER NOT NULL DEFAULT 0,
        follow_up_day TEXT,
        next_retry_at TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ai_usage (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        day TEXT NOT NULL,
        card_key TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('inspector', 'second_look', 'clip_plan', 'clip_verify')),
        tokens_input INTEGER NOT NULL,
        tokens_output INTEGER NOT NULL,
        cached_tokens INTEGER NOT NULL DEFAULT 0,
        tokens_total INTEGER NOT NULL,
        measured INTEGER NOT NULL DEFAULT 1,
        recorded_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ai_usage_day ON ai_usage (day, card_key);
      CREATE INDEX IF NOT EXISTS intake_jobs_card ON intake_jobs (card_key, updated_at);
      CREATE TABLE IF NOT EXISTS intake_hourly_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        card_key TEXT NOT NULL,
        version_key TEXT NOT NULL,
        started_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS intake_hourly_log_at ON intake_hourly_log (started_at);
      CREATE TABLE IF NOT EXISTS intake_verdicts (
        version_key TEXT PRIMARY KEY,
        card_key TEXT NOT NULL,
        review_cycle_id TEXT NOT NULL,
        packet_version TEXT NOT NULL,
        text_version TEXT NOT NULL,
        comments_hash TEXT NOT NULL,
        logged_at TEXT NOT NULL,
        model TEXT NOT NULL,
        topic TEXT,
        line TEXT,
        card_kind TEXT,
        inspector_tokens_json TEXT,
        verdict_json TEXT NOT NULL,
        second_look_logged_at TEXT,
        second_look_model TEXT,
        second_look_tokens_json TEXT,
        second_look_json TEXT,
        packet_json TEXT
      );
      CREATE INDEX IF NOT EXISTS intake_verdicts_card ON intake_verdicts (card_key, logged_at);
      CREATE TABLE IF NOT EXISTS intake_seen (
        card_key TEXT PRIMARY KEY,
        last_edited TEXT,
        version_key TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS intake_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS follow_ups (
        card_key TEXT NOT NULL,
        version_key TEXT NOT NULL,
        review_cycle_id TEXT NOT NULL,
        packet_version TEXT NOT NULL,
        kind TEXT NOT NULL,
        reason TEXT NOT NULL,
        recorded_at TEXT NOT NULL,
        resolved_at TEXT,
        PRIMARY KEY (card_key, version_key)
      );
    `)
    if (this.db.prepare("SELECT 1 FROM pragma_table_info('placement_history') WHERE name='packet_json'").get()) {
      this.db.exec(`BEGIN IMMEDIATE;
        CREATE TABLE cleaned_placements (seq INTEGER PRIMARY KEY, payload TEXT NOT NULL)`)
      try {
        const insert = this.db.prepare('INSERT INTO cleaned_placements VALUES (?,?)')
        for (const row of this.db.prepare('SELECT * FROM placement_history').iterate()) {
          const { packet, facts } = JSON.parse(String(row.packet_json))
          insert.run(row.seq!, placementRecord(packet, facts, JSON.parse(String(row.verdict_json)),
            String(row.version), row.attempt as string | null, row.request as string | null))
        }
        this.db.exec('DROP TABLE placement_history; ALTER TABLE cleaned_placements RENAME TO placement_history; COMMIT')
      } catch (error) {
        this.db.exec('ROLLBACK')
        throw error
      }
    }
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('snip_history') WHERE name='snip_version'").get()) {
      this.db.exec('ALTER TABLE snip_history ADD COLUMN snip_version TEXT')
    }
    this.db.exec(`
      UPDATE intake_seen SET version_key = substr(version_key, -64)
      WHERE version_key IN (SELECT version_key FROM follow_ups WHERE kind = 'too_long' AND resolved_at IS NULL)
        AND NOT EXISTS (SELECT 1 FROM intake_meta WHERE key = 'short_reading_recheck');
      INSERT OR IGNORE INTO intake_meta (key, value) VALUES ('short_reading_recheck', '1');
    `)
    const snipSql = (this.db.prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name='snip_requests'`).get() as { sql?: string } | undefined)?.sql ?? ''
    if (!snipSql.includes(`'fallback'`) || !snipSql.includes('fallback_line')) {
      this.db.exec(`
        CREATE TABLE snip_requests_migrated (
          card_key TEXT NOT NULL,
          review_cycle_id TEXT NOT NULL,
          result_version TEXT NOT NULL,
          packet_version TEXT,
          operation_id TEXT NOT NULL,
          requested_at TEXT NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('preparing', 'ready', 'fallback')),
          fallback_line TEXT,
          PRIMARY KEY (card_key, review_cycle_id, result_version)
        );
        INSERT INTO snip_requests_migrated (card_key, review_cycle_id, result_version, packet_version, operation_id, requested_at, state, fallback_line)
        SELECT card_key, review_cycle_id, result_version, NULL, operation_id, requested_at, state, NULL FROM snip_requests;
        DROP TABLE snip_requests;
        ALTER TABLE snip_requests_migrated RENAME TO snip_requests;
        CREATE UNIQUE INDEX IF NOT EXISTS snip_requests_op ON snip_requests (operation_id);
      `)
    }
    const usageCols = this.db.prepare('PRAGMA table_info(ai_usage)').all() as Array<{ name: string }>
    if (!usageCols.some(c => c.name === 'prompt_chars')) this.db.exec('ALTER TABLE ai_usage ADD COLUMN prompt_chars INTEGER')
    const snipCols = (this.db.prepare(`PRAGMA table_info(snip_requests)`).all() as Array<{ name: string }>).map(c => c.name)
    for (const column of ['ready_at', 'expected_at', 'step', 'step_at']) {
      if (!snipCols.includes(column)) this.db.exec(`ALTER TABLE snip_requests ADD COLUMN ${column} TEXT`)
    }
    if (!snipCols.includes('packet_version')) this.db.exec(`ALTER TABLE snip_requests ADD COLUMN packet_version TEXT;`)
    const jobCols = (this.db.prepare(`PRAGMA table_info(intake_jobs)`).all() as Array<{ name: string }>).map(c => c.name)
    if (!jobCols.includes('quota_pauses')) this.db.exec(`ALTER TABLE intake_jobs ADD COLUMN quota_pauses INTEGER NOT NULL DEFAULT 0;`)
    if (!jobCols.includes('follow_up_day')) this.db.exec(`ALTER TABLE intake_jobs ADD COLUMN follow_up_day TEXT;`)
    if (!jobCols.includes('priority')) this.db.exec(`ALTER TABLE intake_jobs ADD COLUMN priority INTEGER NOT NULL DEFAULT 0;`)
    const verdictCols = (this.db.prepare(`PRAGMA table_info(intake_verdicts)`).all() as Array<{ name: string }>).map(c => c.name)
    if (!verdictCols.includes('packet_json')) this.db.exec(`ALTER TABLE intake_verdicts ADD COLUMN packet_json TEXT;`)
    const clipCols = (this.db.prepare(`PRAGMA table_info(clip_jobs)`).all() as Array<{ name: string }>).map(c => c.name)
    if (!clipCols.includes('quota_pauses')) this.db.exec(`ALTER TABLE clip_jobs ADD COLUMN quota_pauses INTEGER NOT NULL DEFAULT 0;`)
    if (!clipCols.includes('next_retry_at')) this.db.exec(`ALTER TABLE clip_jobs ADD COLUMN next_retry_at TEXT;`)
  }

  /** Restarts jobs that were in flight when the server stopped. Also grants one extra try after restart for run_failed jobs. */
  resetRunningIntakeJobs(nowIso = new Date().toISOString()): number {
    const running = this.db.prepare(`
      UPDATE intake_jobs SET state = 'queued', updated_at = ?
      WHERE state = 'running'
    `).run(nowIso)
    // One extra try after a server restart for non-quota run_failed follow-ups (attempts capped so one restart gives 1 extra try).
    const todayKey = nowIso.slice(0, 10)
    this.db.prepare(`
      UPDATE intake_jobs SET state = 'queued', next_retry_at = NULL, follow_up_day = ?, updated_at = ?
      WHERE state = 'follow_up'
        AND version_key IN (SELECT version_key FROM follow_ups WHERE kind = 'run_failed' AND resolved_at IS NULL)
        AND attempts <= 4
    `).run(todayKey, nowIso)
    return Number(running.changes)
  }

  requeueFollowUpsOnNewDay(dayKey: string, nowIso = new Date().toISOString()): number {
    const res = this.db.prepare(`
      UPDATE intake_jobs SET state = 'queued', next_retry_at = NULL, follow_up_day = ?, updated_at = ?
      WHERE state = 'follow_up'
        AND version_key IN (SELECT version_key FROM follow_ups WHERE kind = 'run_failed' AND resolved_at IS NULL)
        AND (follow_up_day IS NULL OR follow_up_day < ?)
    `).run(dayKey, nowIso, dayKey)
    return Number(res.changes)
  }

  hasNextDayFollowUps(): boolean {
    const row = this.db.prepare(`
      SELECT 1 AS found FROM intake_jobs
      WHERE state = 'follow_up'
        AND version_key IN (SELECT version_key FROM follow_ups WHERE kind = 'run_failed' AND resolved_at IS NULL)
      LIMIT 1
    `).get()
    return Boolean(row)
  }

  getIntakeSeen(cardKey: string): { card_key: string; last_edited: string | null; version_key: string; updated_at: string } | null {
    const row = this.db.prepare('SELECT card_key, last_edited, version_key, updated_at FROM intake_seen WHERE card_key = ?').get(cardKey) as
      | { card_key: string; last_edited: string | null; version_key: string; updated_at: string }
      | undefined
    return row ?? null
  }

  saveIntakeSeen(input: { cardKey: string; lastEdited: string | null; versionKey: string; nowIso?: string }) {
    const nowIso = input.nowIso ?? new Date().toISOString()
    this.db.prepare(`
      INSERT INTO intake_seen (card_key, last_edited, version_key, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(card_key) DO UPDATE SET last_edited = excluded.last_edited, version_key = excluded.version_key, updated_at = excluded.updated_at
    `).run(input.cardKey, input.lastEdited, input.versionKey, nowIso)
  }

  getQuotaPausedUntil(): string | null {
    const row = this.db.prepare("SELECT value FROM intake_meta WHERE key = 'quota_paused_until'").get() as { value: string } | undefined
    return row?.value ?? null
  }

  setQuotaPausedUntil(untilIso: string | null) {
    if (!untilIso) {
      this.db.prepare("DELETE FROM intake_meta WHERE key = 'quota_paused_until'").run()
    } else {
      this.db.prepare(`
        INSERT INTO intake_meta (key, value) VALUES ('quota_paused_until', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `).run(untilIso)
    }
  }

  cancelIntakeJob(versionKey: string, nowIso = new Date().toISOString()) {
    this.db.prepare(`
      UPDATE intake_jobs SET state = 'superseded', updated_at = ?
      WHERE version_key = ? AND state IN ('queued', 'running', 'retry_wait')
    `).run(nowIso, versionKey)
  }

  /** Only actions that wrote a transition/comment trace on the card itself (Send Back) count as an own trace; Make Snip and Skip leave none. */
  hasOwnActionOnPacket(cardKey: string, reviewCycleId: string, packetVersion: string): boolean {
    return this.skip(cardKey, reviewCycleId, packetVersion)?.path === 'request_changes'
  }

  intakeJob(versionKey: string): IntakeJobRecord | null {
    const row = this.db.prepare('SELECT * FROM intake_jobs WHERE version_key = ?').get(versionKey) as IntakeJobRecord | undefined
    return row ?? null
  }

  latestIntakeJob(cardKey: string): IntakeJobRecord | null {
    const row = this.db.prepare(`
      SELECT * FROM intake_jobs WHERE card_key = ? AND state != 'superseded'
      ORDER BY created_at DESC, rowid DESC LIMIT 1
    `).get(cardKey) as IntakeJobRecord | undefined
    return row ?? null
  }

  allIntakeJobs(): IntakeJobRecord[] {
    return this.db.prepare('SELECT * FROM intake_jobs ORDER BY created_at ASC, rowid ASC').all() as unknown as IntakeJobRecord[]
  }

  supersedeOtherIntakeJobs(cardKey: string, currentVersionKey: string, nowIso = new Date().toISOString()): number {
    const res = this.db.prepare(`
      UPDATE intake_jobs SET state = 'superseded', updated_at = ?
      WHERE card_key = ? AND version_key != ? AND state IN ('queued', 'running', 'retry_wait')
    `).run(nowIso, cardKey, currentVersionKey)
    this.db.prepare(`
      UPDATE follow_ups SET resolved_at = ?
      WHERE card_key = ? AND version_key != ? AND resolved_at IS NULL
    `).run(nowIso, cardKey, currentVersionKey)
    return Number(res.changes)
  }

  seenCardCount(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM intake_seen').get() as { n: number }
    return row.n
  }

  nextHourlySlotAt(reviewsPerHour: number, nowIso = new Date().toISOString()): string | null {
    if (reviewsPerHour <= 0) return null
    const nowMs = Date.parse(nowIso)
    if (!Number.isFinite(nowMs)) return null
    const windowStart = new Date(nowMs - 3_600_000).toISOString()
    const count = (this.db.prepare(
      'SELECT COUNT(DISTINCT version_key) AS n FROM intake_hourly_log WHERE started_at > ?',
    ).get(windowStart) as { n: number }).n
    if (count < reviewsPerHour) return null
    const oldest = this.db.prepare(
      'SELECT MIN(started_at) AS first_at FROM (SELECT version_key, MIN(started_at) AS started_at FROM intake_hourly_log WHERE started_at > ? GROUP BY version_key)',
    ).get(windowStart) as { first_at: string | null } | undefined
    if (!oldest?.first_at) return null
    const oldestMs = Date.parse(oldest.first_at)
    return Number.isFinite(oldestMs) ? new Date(oldestMs + 3_600_000).toISOString() : null
  }

  enqueueIntakeJob(input: {
    version_key: string
    card_key: string
    review_cycle_id: string
    packet_version: string
    text_version: string
    comments_hash: string
    last_edited?: string | null
    priority?: number
    recheck?: boolean
    nowIso?: string
  }): { inserted: boolean; job: IntakeJobRecord } {
    const nowIso = input.nowIso ?? new Date().toISOString()
    this.supersedeOtherIntakeJobs(input.card_key, input.version_key, nowIso)
    const existing = this.intakeJob(input.version_key)
    const hasPrior = Boolean(
      this.db.prepare('SELECT 1 FROM intake_jobs WHERE card_key = ? AND version_key != ? LIMIT 1').get(input.card_key, input.version_key)
      || this.db.prepare('SELECT 1 FROM intake_verdicts WHERE card_key = ? LIMIT 1').get(input.card_key),
    )
    const priority = typeof input.priority === 'number' ? input.priority : hasPrior ? 2 : 0
    if (existing && (input.recheck ? existing.state !== 'queued' && existing.state !== 'running' : existing.state === 'superseded' && !this.intakeVerdict(input.version_key))) {
      if (input.recheck) {
        this.db.prepare('DELETE FROM intake_verdicts WHERE version_key = ?').run(input.version_key)
        this.resolveFollowUps(input.card_key, input.version_key, nowIso)
      }
      this.db.prepare(`
        UPDATE intake_jobs SET state = 'queued', attempts = 0, next_retry_at = NULL, last_error = NULL,
          priority = MAX(priority, ?), last_edited = COALESCE(?, last_edited), updated_at = ?
        WHERE version_key = ?
      `).run(priority, input.last_edited ?? null, nowIso, input.version_key)
      return { inserted: true, job: this.intakeJob(input.version_key)! }
    }
    const inserted = this.db.prepare(`
      INSERT INTO intake_jobs (
        version_key, card_key, review_cycle_id, packet_version, text_version, comments_hash,
        last_edited, state, attempts, quota_pauses, priority, follow_up_day, next_retry_at, last_error, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', 0, 0, ?, NULL, NULL, NULL, ?, ?)
      ON CONFLICT(version_key) DO NOTHING
    `).run(
      input.version_key, input.card_key, input.review_cycle_id, input.packet_version, input.text_version,
      input.comments_hash, input.last_edited ?? null, priority, nowIso, nowIso,
    ).changes === 1
    return { inserted, job: this.intakeJob(input.version_key)! }
  }

  claimNextIntakeJob(nowIso = new Date().toISOString(), reviewsPerHour?: number): IntakeJobRecord | null {
    const pausedUntil = this.getQuotaPausedUntil()
    if (pausedUntil && pausedUntil > nowIso) return null
    if (pausedUntil && pausedUntil <= nowIso) this.setQuotaPausedUntil(null)
    if (typeof reviewsPerHour === 'number') {
      if (reviewsPerHour <= 0) return null
      if (this.nextHourlySlotAt(reviewsPerHour, nowIso) !== null) return null
    }
    const running = this.db.prepare("SELECT version_key FROM intake_jobs WHERE state = 'running' LIMIT 1").get()
    if (running) return null
    const candidate = this.db.prepare(`
      SELECT * FROM intake_jobs
      WHERE state = 'queued' OR (state = 'retry_wait' AND (next_retry_at IS NULL OR next_retry_at <= ?))
      ORDER BY priority DESC,
        CASE WHEN last_edited IS NULL OR trim(last_edited) = '' THEN 1 ELSE 0 END ASC,
        last_edited DESC,
        created_at ASC,
        rowid ASC
      LIMIT 1
    `).get(nowIso) as IntakeJobRecord | undefined
    if (!candidate) return null
    const updated = this.db.prepare(`
      UPDATE intake_jobs SET state = 'running', attempts = attempts + 1, next_retry_at = NULL, updated_at = ?
      WHERE version_key = ? AND state IN ('queued', 'retry_wait')
    `).run(nowIso, candidate.version_key)
    if (updated.changes !== 1) return null
    return this.intakeJob(candidate.version_key)
  }

  recordIntakeReviewStart(job: IntakeJobRecord) {
    this.db.prepare('INSERT INTO intake_hourly_log (card_key, version_key, started_at) VALUES (?, ?, ?)')
      .run(job.card_key, job.version_key, job.updated_at)
  }

  markIntakeJobRunning(versionKey: string, nowIso = new Date().toISOString()): IntakeJobRecord | null {
    this.db.prepare(`
      UPDATE intake_jobs SET state = 'running', attempts = attempts + 1, next_retry_at = NULL, updated_at = ?
      WHERE version_key = ? AND state != 'superseded'
    `).run(nowIso, versionKey)
    return this.intakeJob(versionKey)
  }

  rescheduleIntakeJob(versionKey: string, nextRetryAt: string, errorMessage: string, nowIso = new Date().toISOString()) {
    this.db.prepare(`
      UPDATE intake_jobs SET state = 'retry_wait', next_retry_at = ?, last_error = ?, updated_at = ?
      WHERE version_key = ? AND state != 'superseded'
    `).run(nextRetryAt, errorMessage.slice(0, 500), nowIso, versionKey)
  }

  /** Pauses the whole intake line at a quota refusal without counting an attempt on this card. */
  pauseIntakeForQuota(versionKey: string, pauseUntilIso: string, errorMessage: string, nowIso = new Date().toISOString()) {
    this.setQuotaPausedUntil(pauseUntilIso)
    this.db.prepare(`
      UPDATE intake_jobs SET state = 'queued', attempts = MAX(0, attempts - 1), quota_pauses = quota_pauses + 1,
        next_retry_at = ?, last_error = ?, updated_at = ?
      WHERE version_key = ? AND state != 'superseded'
    `).run(pauseUntilIso, errorMessage.slice(0, 500), nowIso, versionKey)
  }

  failIntakeJobToFollowUp(input: {
    versionKey: string
    cardKey: string
    reviewCycleId: string
    packetVersion: string
    reason: string
    kind?: TinsnipsFollowUpKind
    nowIso?: string
  }) {
    const nowIso = input.nowIso ?? new Date().toISOString()
    const current = this.intakeJob(input.versionKey)
    if (current?.state === 'superseded') return
    this.db.prepare(`
      UPDATE intake_jobs SET state = 'follow_up', follow_up_day = ?, last_error = ?, updated_at = ?
      WHERE version_key = ? AND state != 'superseded'
    `).run(nowIso.slice(0, 10), input.reason.slice(0, 500), nowIso, input.versionKey)
    this.saveFollowUp({
      card_key: input.cardKey,
      version_key: input.versionKey,
      review_cycle_id: input.reviewCycleId,
      packet_version: input.packetVersion,
      kind: input.kind ?? 'run_failed',
      reason: input.reason,
      recorded_at: nowIso,
    })
  }

  savePlacement(input: Parameters<TinsnipsStore['completeIntakeResult']>[0] & {
    version: string; attempt: string | null; request: string | null; answeringSnip: boolean
  }) {
    this.db.exec('SAVEPOINT placement')
    try {
      const saved = this.completeIntakeResult(input)
      if (saved) this.db.prepare('INSERT INTO placement_history(payload) VALUES (?)')
        .run(placementRecord(input.packet, input.presentation?.facts, input.verdict, input.version, input.attempt, input.request))
      if (saved && input.request) {
        if (input.answeringSnip) this.db.prepare(`UPDATE snip_requests SET state='ready', ready_at=?
          WHERE operation_id=? AND state='preparing'`).run(input.nowIso ?? new Date().toISOString(), input.request)
        this.closeSnipRequest(input.packet.card_key, input.packet.review_cycle_id)
      }
      this.db.exec('RELEASE placement')
      return saved
    } catch (error) {
      this.db.exec('ROLLBACK TO placement; RELEASE placement')
      throw error
    }
  }

  completeIntakeResult(input: {
    versionKey: string
    packet: ReviewPacket
    presentation?: Pick<PlacementSnapshot, 'facts' | 'media'>
    verdict: ReviewerVerdictRef
    secondLook: SecondLookResult | null
    inspectorTokens: { input: number; output: number; cached?: number; total: number } | null
    followUp?: { kind: TinsnipsFollowUpKind; reason: string } | null
    nowIso?: string
  }): boolean {
    const nowIso = input.nowIso ?? new Date().toISOString()
    const current = this.intakeJob(input.versionKey)
    if (current?.state === 'superseded') return false
    const verdictExt = input.verdict as ReviewerVerdictRef & {
      topic?: string
      line?: string
      card_kind?: 'visual' | 'hard' | 'simple'
      model?: string
    }
    const slTokens = input.secondLook?.tokens ?? null
    this.db.prepare(`
      UPDATE intake_jobs SET state = 'completed', last_error = NULL, updated_at = ?
      WHERE version_key = ? AND state != 'superseded'
    `).run(nowIso, input.versionKey)
    this.db.prepare(`
      INSERT INTO intake_verdicts (
        version_key, card_key, review_cycle_id, packet_version, text_version, comments_hash,
        logged_at, model, topic, line, card_kind, inspector_tokens_json, verdict_json,
        second_look_logged_at, second_look_model, second_look_tokens_json, second_look_json, packet_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(version_key) DO UPDATE SET
        logged_at = excluded.logged_at,
        model = excluded.model,
        topic = excluded.topic,
        line = excluded.line,
        card_kind = excluded.card_kind,
        inspector_tokens_json = excluded.inspector_tokens_json,
        verdict_json = excluded.verdict_json,
        second_look_logged_at = excluded.second_look_logged_at,
        second_look_model = excluded.second_look_model,
        second_look_tokens_json = excluded.second_look_tokens_json,
        second_look_json = excluded.second_look_json,
        packet_json = excluded.packet_json
    `).run(
      input.versionKey,
      input.packet.card_key,
      input.packet.review_cycle_id,
      input.packet.packet_version,
      textVersion(input.packet),
      commentsMarksHash(input.packet),
      input.verdict.logged_at,
      verdictExt.model ?? 'gpt-6.3-astra',
      verdictExt.topic ?? null,
      verdictExt.line ?? null,
      verdictExt.card_kind ?? null,
      input.inspectorTokens ? JSON.stringify(input.inspectorTokens) : null,
      JSON.stringify(input.verdict),
      input.secondLook?.checked_at ?? null,
      input.secondLook?.model ?? null,
      slTokens ? JSON.stringify(slTokens) : null,
      input.secondLook ? JSON.stringify(input.secondLook) : null,
      input.presentation ? JSON.stringify({ packet: input.packet, ...input.presentation }) : null,
    )
    this.saveVerdict(input.packet.card_key, input.verdict)
    if (input.followUp) {
      this.saveFollowUp({
        card_key: input.packet.card_key,
        version_key: input.versionKey,
        review_cycle_id: input.packet.review_cycle_id,
        packet_version: input.packet.packet_version,
        kind: input.followUp.kind,
        reason: input.followUp.reason,
        recorded_at: nowIso,
      })
    } else {
      this.resolveFollowUps(input.packet.card_key, input.versionKey, nowIso)
    }
    return true
  }

  private parseIntakeVerdictRow(row: {
    version_key: string
    card_key: string
    review_cycle_id: string
    packet_version: string
    text_version: string
    comments_hash: string
    logged_at: string
    model: string
    topic: string | null
    line: string | null
    card_kind: 'visual' | 'hard' | 'simple' | null
    inspector_tokens_json: string | null
    verdict_json: string
    second_look_json: string | null
    packet_json?: string | null
  }): IntakeVerdictRecord {
    return {
      version_key: row.version_key,
      card_key: row.card_key,
      review_cycle_id: row.review_cycle_id,
      packet_version: row.packet_version,
      text_version: row.text_version,
      comments_hash: row.comments_hash,
      logged_at: row.logged_at,
      model: row.model,
      topic: row.topic,
      line: row.line,
      card_kind: row.card_kind,
      inspector_tokens: row.inspector_tokens_json ? JSON.parse(row.inspector_tokens_json) : null,
      verdict: JSON.parse(rewriteVerdictAttachmentLinksJson(row.card_key, row.verdict_json)) as ReviewerVerdictRef,
      second_look: row.second_look_json ? JSON.parse(row.second_look_json) as SecondLookResult : null,
      snapshot: row.packet_json ? JSON.parse(row.packet_json) as PlacementSnapshot : null,
    }
  }

  intakeVerdict(versionKey: string): IntakeVerdictRecord | null {
    const row = this.db.prepare('SELECT * FROM intake_verdicts WHERE version_key = ?').get(versionKey) as Parameters<TinsnipsStore['parseIntakeVerdictRow']>[0] | undefined
    return row ? this.parseIntakeVerdictRow(row) : null
  }

  latestIntakeVerdictForCard(cardKey: string): IntakeVerdictRecord | null {
    const row = this.db.prepare(`
      SELECT * FROM intake_verdicts WHERE card_key = ? ORDER BY logged_at DESC, rowid DESC LIMIT 1
    `).get(cardKey) as Parameters<TinsnipsStore['parseIntakeVerdictRow']>[0] | undefined
    return row ? this.parseIntakeVerdictRow(row) : null
  }

  placement(cardKey: string) {
    const record = this.latestIntakeVerdictForCard(cardKey)
    return record?.snapshot && hasPlacement(record.verdict) ? { ...record.snapshot, logged_at: record.logged_at } : null
  }

  pendingRemarkVersions(): Set<string> {
    const rows = this.db.prepare(`
      SELECT f.version_key FROM follow_ups f JOIN intake_verdicts v USING (card_key, version_key)
      WHERE f.resolved_at IS NULL AND f.kind = 'concern'
        AND (json_extract(v.second_look_json, '$.line_supported') = 0
          OR json_array_length(v.second_look_json, '$.concerns') > 0)
    `).all() as Array<{ version_key: string }>
    return new Set(rows.map(row => row.version_key))
  }

  reconcileRemark(record: IntakeVerdictRecord, rule: BulkRuleClassification) {
    if (rule.bucket !== 'individual' || !rule.secondLookRemark) return
    this.db.prepare(`
      UPDATE follow_ups SET resolved_at = ?
      WHERE card_key = ? AND version_key = ? AND kind = 'concern' AND resolved_at IS NULL
    `).run(new Date().toISOString(), record.card_key, record.version_key)
  }

  hasOpenFollowUpForVersion(cardKey: string, versionKey: string): boolean {
    const row = this.db.prepare(`
      SELECT 1 AS found FROM follow_ups WHERE card_key = ? AND version_key = ? AND resolved_at IS NULL LIMIT 1
    `).get(cardKey, versionKey) as { found: number } | undefined
    return Boolean(row?.found)
  }

  hasActiveIntakeJob(cardKey: string): boolean {
    const row = this.db.prepare(`
      SELECT 1 AS found FROM intake_jobs WHERE card_key = ? AND state IN ('queued', 'running', 'retry_wait') LIMIT 1
    `).get(cardKey) as { found: number } | undefined
    return Boolean(row?.found)
  }

  intakeVerdictForPacket(packet: ReviewPacket): IntakeVerdictRecord | null {
    return this.intakeVerdict(intakeVersionKey(packet))
  }

  placedCardKeys(): string[] {
    const rows = this.db.prepare(`
      SELECT card_key, json_extract(verdict_json, '$.placement.place') AS place
      FROM intake_verdicts
      WHERE version_key LIKE 'explicit:%'
      ORDER BY logged_at DESC, rowid DESC
    `).all() as Array<{ card_key: string; place: string | null }>
    const seen = new Set<string>()
    const keys: string[] = []
    for (const row of rows) {
      if (seen.has(row.card_key)) continue
      seen.add(row.card_key)
      if (row.place === 'individual' || row.place === 'bulk') keys.push(row.card_key)
    }
    return keys
  }

  removePlacement(cardKey: string): number {
    const a = this.db.prepare(`
      DELETE FROM intake_verdicts
      WHERE card_key = ? AND json_extract(verdict_json, '$.placement') IS NOT NULL
    `).run(cardKey)
    const b = this.db.prepare(`
      DELETE FROM verdicts
      WHERE card_key = ? AND json_extract(payload, '$.placement') IS NOT NULL
    `).run(cardKey)
    return Number(a.changes) + Number(b.changes)
  }

  completedIntakeTopics(): string[] {
    const rows = this.db.prepare(`
      SELECT DISTINCT topic FROM intake_verdicts
      WHERE topic IS NOT NULL AND trim(topic) != ''
      ORDER BY logged_at ASC
    `).all() as Array<{ topic: string }>
    return rows.map(row => row.topic)
  }

  saveFollowUp(item: TinsnipsFollowUpItem) {
    this.db.prepare(`
      UPDATE follow_ups SET resolved_at = ?
      WHERE card_key = ? AND version_key != ? AND resolved_at IS NULL
    `).run(item.recorded_at, item.card_key, item.version_key)
    this.db.prepare(`
      INSERT INTO follow_ups (card_key, version_key, review_cycle_id, packet_version, kind, reason, recorded_at, resolved_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
      ON CONFLICT(card_key, version_key) DO UPDATE SET
        kind = excluded.kind,
        reason = excluded.reason,
        recorded_at = excluded.recorded_at,
        resolved_at = NULL
    `).run(item.card_key, item.version_key, item.review_cycle_id, item.packet_version, item.kind, item.reason, item.recorded_at)
  }

  resolveFollowUps(cardKey: string, versionKey?: string, nowIso = new Date().toISOString()) {
    if (versionKey) {
      this.db.prepare('UPDATE follow_ups SET resolved_at = ? WHERE card_key = ? AND version_key = ? AND resolved_at IS NULL')
        .run(nowIso, cardKey, versionKey)
      return
    }
    this.db.prepare('UPDATE follow_ups SET resolved_at = ? WHERE card_key = ? AND resolved_at IS NULL').run(nowIso, cardKey)
  }

  followUps(): TinsnipsFollowUpItem[] {
    const rows = this.db.prepare(`
      SELECT card_key, version_key, review_cycle_id, packet_version, kind, reason, recorded_at
      FROM follow_ups WHERE resolved_at IS NULL ORDER BY recorded_at DESC, rowid DESC
    `).all() as unknown as TinsnipsFollowUpItem[]
    for (const row of rows) {
      if (row.kind !== 'disagreement') continue
      const stored = this.intakeVerdict(row.version_key)
      if (!stored?.second_look || stored.card_key !== row.card_key
        || stored.verdict.packet_version !== row.packet_version
        || stored.verdict.review_cycle_id !== row.review_cycle_id) continue
      const check = secondLookPassed(row, stored.verdict, stored.second_look)
      if (!check.ok && check.kind === 'missing_proof') row.kind = check.kind
    }
    return rows
  }

  snipRequest(cardKey: string, reviewCycleId: string, resultVersion: string): (TinsnipsSnipAnswer & { fallback_line?: string | null }) | null {
    const row = this.db.prepare(`
      SELECT card_key, review_cycle_id, result_version, operation_id, requested_at, state, fallback_line
      FROM snip_requests WHERE card_key = ? AND review_cycle_id = ? AND result_version = ?
    `).get(cardKey, reviewCycleId, resultVersion) as (TinsnipsSnipAnswer & { fallback_line?: string | null }) | undefined
    return row ?? null
  }

  activeSnipRequest(cardKey: string, reviewCycleId: string, resultVersion: string) {
    const row = this.snipRequest(cardKey, reviewCycleId, resultVersion)
    return row && row.requested_at >= this.placementTime(cardKey, reviewCycleId) ? row : null
  }

  snipPacketVersion(cardKey: string, reviewCycleId: string, resultVersion: string): string | null {
    const row = this.db.prepare(`
      SELECT packet_version FROM snip_requests
      WHERE card_key = ? AND review_cycle_id = ? AND result_version = ?
    `).get(cardKey, reviewCycleId, resultVersion) as { packet_version: string | null } | undefined
    return row?.packet_version ?? null
  }

  private placementTime(cardKey: string, cycle: string): string {
    const row = this.db.prepare(`
      SELECT logged_at FROM intake_verdicts
      WHERE card_key = ? AND review_cycle_id = ? AND json_extract(verdict_json, '$.placement.place') IN ('individual', 'bulk')
      ORDER BY logged_at DESC LIMIT 1
    `).get(cardKey, cycle) as { logged_at: string } | undefined
    return row?.logged_at ?? ''
  }

  hasSnipInCycle(cardKey: string, reviewCycleId: string): boolean {
    const since = this.placementTime(cardKey, reviewCycleId)
    return Boolean(this.db.prepare(`
      SELECT 1 FROM intake_verdicts
      WHERE card_key = ? AND review_cycle_id = ? AND logged_at = ?
        AND json_extract(verdict_json, '$.placement.snip_requested') = 1
      UNION ALL
      SELECT 1 FROM snip_requests
      WHERE card_key = ? AND review_cycle_id = ? AND requested_at >= ?
      UNION ALL
      SELECT 1 FROM clip_jobs
      WHERE card_key = ? AND review_cycle_id = ? AND state = 'written_fallback' AND created_at >= ?
      LIMIT 1
    `).get(cardKey, reviewCycleId, since, cardKey, reviewCycleId, since, cardKey, reviewCycleId, since))
  }

  snipRequestReconciled(cardKey: string, reviewCycleId: string, resultVersion: string): (TinsnipsSnipAnswer & { fallback_line?: string | null }) | null {
    const row = this.db.prepare(`
      SELECT card_key, review_cycle_id, result_version, packet_version, operation_id, requested_at, state, fallback_line
      FROM snip_requests WHERE card_key = ? AND review_cycle_id = ? AND result_version = ?
    `).get(cardKey, reviewCycleId, resultVersion) as (TinsnipsSnipAnswer & { packet_version?: string | null; fallback_line?: string | null }) | undefined
    if (!row || row.requested_at < this.placementTime(cardKey, reviewCycleId)) return null
    if (row.state === 'preparing' && this.reconcileFulfilledPreparingSnip(row)) {
      return this.snipRequest(cardKey, reviewCycleId, resultVersion)
    }
    return {
      card_key: row.card_key,
      review_cycle_id: row.review_cycle_id,
      result_version: row.result_version,
      operation_id: row.operation_id,
      requested_at: row.requested_at,
      state: row.state,
      fallback_line: row.fallback_line ?? null,
    }
  }

  decidedCardKeys(cards: Array<{ card_key: string; review_cycle_id?: string | null }>, takenAtIso: string): Set<string> {
    const cycleByKey = new Map(cards.map(card => [card.card_key, card.review_cycle_id ?? null]))
    const decided = new Set<string>()
    const parsedTaken = Date.parse(takenAtIso)
    const cutoffIso = Number.isFinite(parsedTaken)
      ? new Date(parsedTaken - 10 * 60_000).toISOString()
      : takenAtIso
    const rows = this.db.prepare(`
      SELECT payload FROM operations
      WHERE json_extract(payload, '$.answer.kind') IN ('approve', 'skip')
        AND COALESCE(
          json_extract(payload, '$.answer.recorded_at'),
          json_extract(payload, '$.answer.started_at'),
          json_extract(payload, '$.answer.approval.approved_at')
        ) >= ?
    `).all(cutoffIso) as Array<{ payload: string }>
    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.payload) as {
          request?: { review_cycle_id?: string; path?: string }
          answer?: TinsnipsOperationAnswer & { started_at?: string }
        }
        const answer = parsed.answer
        if (!answer || (answer.kind !== 'approve' && answer.kind !== 'skip')) continue
        const opStartedAt = answer.recorded_at ?? answer.started_at ?? answer.approval?.approved_at ?? ''
        if (!opStartedAt) continue
        if (answer.kind === 'approve') {
          const opCycles = new Map<string, string | null>()
          for (const item of (answer.approval?.items ?? []) as Array<{ card_key: string; review_cycle_id?: string | null }>) {
            opCycles.set(item.card_key, item.review_cycle_id ?? null)
          }
          for (const item of answer.items) {
            if (item.result === 'failed' || !cycleByKey.has(item.card_key)) continue
            if (item.result === 'accepted') {
              const cardCycle = cycleByKey.get(item.card_key)
              const opCycle = opCycles.get(item.card_key)
              if (cardCycle && opCycle === cardCycle && opStartedAt >= cutoffIso) decided.add(item.card_key)
            } else if (item.result === 'uncertain' && opStartedAt > takenAtIso) {
              decided.add(item.card_key)
            }
          }
        } else {
          const skipInfo = answer.skip as { path?: string } | null | undefined
          const path = skipInfo?.path ?? parsed.request?.path
          if (path !== 'request_changes') continue
          const opCycle = parsed.request?.review_cycle_id ?? null
          for (const item of answer.items) {
            if (item.result === 'failed' || !cycleByKey.has(item.card_key)) continue
            if (opCycle && opStartedAt < this.placementTime(item.card_key, opCycle)) continue
            if (item.result === 'skipped') {
              const cardCycle = cycleByKey.get(item.card_key)
              if (cardCycle && opCycle === cardCycle && opStartedAt >= cutoffIso) decided.add(item.card_key)
            } else if (item.result === 'uncertain' && opStartedAt > takenAtIso) {
              decided.add(item.card_key)
            }
          }
        }
      } catch { /* ignore malformed historical rows */ }
    }
    return decided
  }

  snipRequestByOperation(operationId: string): (TinsnipsSnipAnswer & { fallback_line?: string | null }) | null {
    const row = this.db.prepare(`
      SELECT card_key, review_cycle_id, result_version, packet_version, operation_id, requested_at, state, fallback_line
      FROM snip_requests WHERE operation_id = ?
    `).get(operationId) as (TinsnipsSnipAnswer & { packet_version?: string | null; fallback_line?: string | null }) | undefined
    if (!row) return null
    if (row.state === 'preparing' && this.reconcileFulfilledPreparingSnip(row)) {
      return this.snipRequest(row.card_key, row.review_cycle_id, row.result_version)
    }
    return {
      card_key: row.card_key,
      review_cycle_id: row.review_cycle_id,
      result_version: row.result_version,
      operation_id: row.operation_id,
      requested_at: row.requested_at,
      state: row.state,
      fallback_line: row.fallback_line ?? null,
    }
  }

  latestSnipRequest(cardKey: string): (TinsnipsSnipAnswer & { fallback_line?: string | null }) | null {
    const row = this.db.prepare(`
      SELECT card_key, review_cycle_id, result_version, operation_id, requested_at, state, fallback_line
      FROM snip_requests WHERE card_key = ? ORDER BY requested_at DESC LIMIT 1
    `).get(cardKey) as (TinsnipsSnipAnswer & { fallback_line?: string | null }) | undefined
    return row ?? null
  }

  /** Saves one Snip request per card result version; retrying an outdated or fallback version resets it cleanly. */
  saveSnipRequest(record: TinsnipsSnipAnswer & { packet_version?: string | null }, shown: { snip_version?: string; packet_version?: string | null } = record): TinsnipsSnipAnswer {
    // A fallback retry replaces the operation ID.
    // Keep the original action even when the current version is already being made.
    this.db.exec('SAVEPOINT snip_action')
    try {
      const answer = this.updateSnipRequest(record)
      if (answer.state === 'preparing' && answer.operation_id === record.operation_id) {
        this.db.prepare('UPDATE snip_requests SET expected_at=? WHERE operation_id=? AND expected_at IS NULL')
          .run(expectedSnipTime(this.db, answer.requested_at), answer.operation_id)
      }
      this.db.prepare(`INSERT OR IGNORE INTO snip_history
        (operation_id,card_key,review_cycle_id,snip_version,packet_version,requested_at)
        VALUES (?,?,?,?,?,?)`).run(record.operation_id, record.card_key, record.review_cycle_id,
        shown.snip_version ?? null, shown.packet_version ?? null, record.requested_at)
      this.db.exec('RELEASE snip_action')
      return answer
    } catch (error) {
      this.db.exec('ROLLBACK TO snip_action; RELEASE snip_action')
      throw error
    }
  }

  private updateSnipRequest(record: TinsnipsSnipAnswer & { packet_version?: string | null }): TinsnipsSnipAnswer {
    const existing = this.snipRequest(record.card_key, record.review_cycle_id, record.result_version)
    if (existing) {
      const existingPacket = this.snipPacketVersion(record.card_key, record.review_cycle_id, record.result_version)
      if (record.packet_version && !existingPacket) {
        this.db.prepare(`
          UPDATE snip_requests SET packet_version = COALESCE(packet_version, ?)
          WHERE card_key = ? AND review_cycle_id = ? AND result_version = ?
        `).run(record.packet_version, record.card_key, record.review_cycle_id, record.result_version)
      }
      const stalePacket = Boolean(record.packet_version && existingPacket && existingPacket !== record.packet_version)
      if (existing.requested_at < this.placementTime(record.card_key, record.review_cycle_id)
        || ((existing.state === 'fallback' || stalePacket) && record.state === 'preparing')) {
        this.db.prepare(`
          UPDATE snip_requests SET state = ?, fallback_line = NULL, requested_at = ?,
            ready_at = NULL, expected_at = NULL, step = NULL, step_at = NULL,
            packet_version = COALESCE(?, packet_version), operation_id = ?
          WHERE card_key = ? AND review_cycle_id = ? AND result_version = ?
        `).run(record.state, record.requested_at, record.packet_version ?? null, record.operation_id, record.card_key, record.review_cycle_id, record.result_version)
        return this.snipRequest(record.card_key, record.review_cycle_id, record.result_version)!
      }
      if (record.state === 'ready' && existing.state !== 'ready') {
        this.markSnipReady(record.card_key, record.review_cycle_id, record.result_version)
        return { ...existing, state: 'ready' }
      }
      return existing
    }
    this.db.prepare(`
      INSERT INTO snip_requests (card_key, review_cycle_id, result_version, packet_version, operation_id, requested_at, state, fallback_line)
      VALUES (?, ?, ?, ?, ?, ?, ?, NULL)
      ON CONFLICT(card_key, review_cycle_id, result_version) DO NOTHING
    `).run(record.card_key, record.review_cycle_id, record.result_version, record.packet_version ?? null, record.operation_id, record.requested_at, record.state)
    return this.snipRequest(record.card_key, record.review_cycle_id, record.result_version)!
  }

  closeSnipRequest(cardKey: string, reviewCycleId: string) {
    this.db.prepare(`
      DELETE FROM snip_requests WHERE card_key = ? AND review_cycle_id = ? AND state = 'preparing'
    `).run(cardKey, reviewCycleId)
  }

  private reconcileFulfilledPreparingSnip(row: TinsnipsSnipAnswer & { packet_version?: string | null; fallback_line?: string | null }): boolean {
    if (this.manualSnips) return false
    const job = this.clipJobForVersion(row.card_key, row.review_cycle_id, row.result_version)
    if (job?.state === 'completed') {
      this.markSnipReady(row.card_key, row.review_cycle_id, row.result_version, 'ready')
      return true
    }
    if (job?.state === 'written_fallback') {
      this.markSnipFallback(row.card_key, row.review_cycle_id, row.result_version, job.fallback_line ?? 'A clip could not be made for this change.')
      return true
    }
    if (row.packet_version) {
      const hasClipChapter = this.chapters(row.card_key, row.packet_version)
        .some(ch => Boolean((ch as { media_url?: string | null }).media_url))
      if (hasClipChapter) {
        this.markSnipReady(row.card_key, row.review_cycle_id, row.result_version, 'ready')
        return true
      }
    }
    return false
  }

  preparingSnipInCycle(cardKey: string, reviewCycleId: string): (TinsnipsSnipAnswer & { packet_version?: string | null; fallback_line?: string | null }) | null {
    const row = this.db.prepare(`
      SELECT card_key, review_cycle_id, result_version, packet_version, operation_id, requested_at, state, fallback_line
      FROM snip_requests WHERE card_key = ? AND review_cycle_id = ? AND state = 'preparing'
      ORDER BY requested_at DESC, rowid DESC LIMIT 1
    `).get(cardKey, reviewCycleId) as (TinsnipsSnipAnswer & { packet_version?: string | null; fallback_line?: string | null }) | undefined
    if (!row || row.requested_at < this.placementTime(cardKey, reviewCycleId)) return null
    if (this.reconcileFulfilledPreparingSnip(row)) return null
    return row
  }

  listPreparingSnips(): Array<TinsnipsSnipAnswer & { packet_version?: string | null; fallback_line?: string | null }> {
    const rows = this.db.prepare(`
      SELECT card_key, review_cycle_id, result_version, packet_version, operation_id, requested_at, state, fallback_line
      FROM snip_requests WHERE state = 'preparing' ORDER BY requested_at ASC, rowid ASC
    `).all() as Array<TinsnipsSnipAnswer & { packet_version?: string | null; fallback_line?: string | null }>
    return rows.filter(row => row.requested_at >= this.placementTime(row.card_key, row.review_cycle_id) && !this.reconcileFulfilledPreparingSnip(row))
  }

  /** Moves an unfulfilled Make Snip request in the same cycle to the new result version without duplicating it. */
  carryForwardPreparingSnip(input: {
    card_key: string
    review_cycle_id: string
    new_result_version: string
    packet_version: string
  }): TinsnipsSnipAnswer | null {
    const prep = this.preparingSnipInCycle(input.card_key, input.review_cycle_id)
    if (!prep) return null
    this.db.prepare(`
      DELETE FROM clip_jobs
      WHERE card_key = ? AND review_cycle_id = ? AND state IN ('queued', 'waiting_quota')
        AND NOT (packet_version = ? AND result_version = ?)
    `).run(input.card_key, input.review_cycle_id, input.packet_version, input.new_result_version)
    const existingNew = this.snipRequest(input.card_key, input.review_cycle_id, input.new_result_version)
    if (!existingNew) {
      this.db.prepare(`
        UPDATE snip_requests
        SET result_version = ?, packet_version = ?, fallback_line = NULL
        WHERE card_key = ? AND review_cycle_id = ? AND result_version = ? AND state = 'preparing'
      `).run(input.new_result_version, input.packet_version, input.card_key, input.review_cycle_id, prep.result_version)
      return this.snipRequest(input.card_key, input.review_cycle_id, input.new_result_version)
    }
    if (existingNew.state === 'preparing') {
      this.db.prepare(`
        UPDATE snip_requests
        SET packet_version = ?, fallback_line = NULL
        WHERE card_key = ? AND review_cycle_id = ? AND result_version = ? AND state = 'preparing'
      `).run(input.packet_version, input.card_key, input.review_cycle_id, input.new_result_version)
      return this.snipRequest(input.card_key, input.review_cycle_id, input.new_result_version)
    }
    return null
  }

  dropPendingClipJobsInCycle(cardKey: string, reviewCycleId: string) {
    this.db.prepare(`
      DELETE FROM clip_jobs
      WHERE card_key = ? AND review_cycle_id = ? AND state IN ('queued', 'waiting_quota')
    `).run(cardKey, reviewCycleId)
  }

  markSnipReady(cardKey: string, reviewCycleId: string, resultVersion: string, state: TinsnipsSnipState = 'ready') {
    this.db.prepare(`
      UPDATE snip_requests SET state = ?, ready_at = CASE WHEN state='preparing' AND ?='ready' THEN ? END,
        fallback_line = CASE WHEN ? = 'ready' THEN NULL ELSE fallback_line END
      WHERE card_key = ? AND review_cycle_id = ? AND result_version = ? AND state != ?
    `).run(state, state, new Date().toISOString(), state, cardKey, reviewCycleId, resultVersion, state)
  }

  markSnipFallback(cardKey: string, reviewCycleId: string, resultVersion: string, fallbackLine: string) {
    if (this.manualSnips) return
    this.db.prepare(`
      UPDATE snip_requests SET state = 'fallback', fallback_line = ?
      WHERE card_key = ? AND review_cycle_id = ? AND result_version = ?
    `).run(fallbackLine, cardKey, reviewCycleId, resultVersion)
  }

  clipJobKey(cardKey: string, reviewCycleId: string, packetVersion: string, resultVersion: string): string {
    return createHash('sha256').update(JSON.stringify([cardKey, reviewCycleId, packetVersion, resultVersion])).digest('hex')
  }

  resetRunningClipJobs(nowIso = new Date().toISOString()): number {
    const res = this.db.prepare(`
      UPDATE clip_jobs SET state = 'queued', updated_at = ? WHERE state = 'running'
    `).run(nowIso)
    return Number(res.changes)
  }

  enqueueClipJob(input: {
    card_key: string
    review_cycle_id: string
    packet_version: string
    result_version: string
    priority?: number
    nowIso?: string
  }): ClipJobRecord {
    const nowIso = input.nowIso ?? new Date().toISOString()
    const dayKey = nowIso.slice(0, 10)
    const jobKey = this.clipJobKey(input.card_key, input.review_cycle_id, input.packet_version, input.result_version)
    const existing = this.clipJob(jobKey)
    if (existing) {
      if (existing.state === 'written_fallback') {
        this.db.prepare(`
          UPDATE clip_jobs SET state = 'queued', attempts = 0, next_retry_at = NULL, error = NULL, fallback_line = NULL,
            priority = MAX(priority, ?), updated_at = ?
          WHERE job_key = ?
        `).run(input.priority ?? 0, nowIso, jobKey)
        return this.clipJob(jobKey)!
      }
      if ((input.priority ?? 0) > existing.priority) {
        this.db.prepare(`UPDATE clip_jobs SET priority = ?, updated_at = ? WHERE job_key = ?`).run(input.priority ?? 0, nowIso, jobKey)
        return this.clipJob(jobKey)!
      }
      return existing
    }
    this.db.prepare(`
      INSERT INTO clip_jobs (
        job_key, card_key, review_cycle_id, packet_version, result_version, day_key,
        priority, state, attempts, quota_pauses, next_retry_at, kind, fallback_line,
        planner_model, duration_s, error, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', 0, 0, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?)
    `).run(jobKey, input.card_key, input.review_cycle_id, input.packet_version, input.result_version, dayKey, input.priority ?? 0, nowIso, nowIso)
    return this.clipJob(jobKey)!
  }

  clipJob(jobKey: string): ClipJobRecord | null {
    const row = this.db.prepare('SELECT * FROM clip_jobs WHERE job_key = ?').get(jobKey) as ClipJobRecord | undefined
    return row ?? null
  }

  clipJobForVersion(cardKey: string, reviewCycleId: string, resultVersion: string): ClipJobRecord | null {
    const row = this.db.prepare(`
      SELECT * FROM clip_jobs WHERE card_key = ? AND review_cycle_id = ? AND result_version = ?
      ORDER BY updated_at DESC, rowid DESC LIMIT 1
    `).get(cardKey, reviewCycleId, resultVersion) as ClipJobRecord | undefined
    return row && row.created_at >= this.placementTime(cardKey, reviewCycleId) ? row : null
  }

  nextRunnableClipJob(todayKey: string, limit: number, nowIso = new Date().toISOString()): ClipJobRecord | null {
    const pausedUntil = this.getQuotaPausedUntil()
    if (pausedUntil && pausedUntil > nowIso) return null
    if (pausedUntil && pausedUntil <= nowIso) this.setQuotaPausedUntil(null)
    // Release waiting_quota jobs when a new day starts.
    this.db.prepare(`
      UPDATE clip_jobs SET state = 'queued', day_key = ?
      WHERE state = 'waiting_quota' AND day_key < ?
    `).run(todayKey, todayKey)
    const row = this.db.prepare(`
      SELECT * FROM clip_jobs
      WHERE (state = 'queued' OR (state = 'waiting_quota' AND day_key < ?))
        AND (next_retry_at IS NULL OR next_retry_at <= ?)
      ORDER BY priority DESC, created_at ASC, rowid ASC LIMIT 1
    `).get(todayKey, nowIso) as ClipJobRecord | undefined
    if (!row) return null
    const usage = this.todayClipUsage(todayKey, limit)
    if (usage.used >= limit) {
      this.db.prepare(`
        UPDATE clip_jobs SET state = 'waiting_quota', day_key = ?, updated_at = ?
        WHERE state = 'queued'
      `).run(todayKey, nowIso)
      return null
    }
    return row
  }

  pendingClipRetryAt(): string | null {
    const row = this.db.prepare(`
      SELECT next_retry_at FROM clip_jobs
      WHERE state = 'queued' AND next_retry_at IS NOT NULL
      ORDER BY next_retry_at ASC LIMIT 1
    `).get() as { next_retry_at: string } | undefined
    return row?.next_retry_at ?? null
  }

  hasWaitingQuotaClips(): boolean {
    const row = this.db.prepare(`SELECT 1 AS found FROM clip_jobs WHERE state = 'waiting_quota' LIMIT 1`).get()
    return Boolean(row)
  }

  markClipJobRunning(jobKey: string, nowIso = new Date().toISOString()) {
    this.db.prepare(`
      UPDATE clip_jobs SET state = 'running', day_key = ?, attempts = attempts + 1, next_retry_at = NULL, updated_at = ?
      WHERE job_key = ?
    `).run(nowIso.slice(0, 10), nowIso, jobKey)
  }

  pauseClipJobForQuota(jobKey: string, pauseUntilIso: string, error: string, nowIso = new Date().toISOString()) {
    this.setQuotaPausedUntil(pauseUntilIso)
    this.db.prepare(`
      UPDATE clip_jobs SET state = 'queued', attempts = MAX(0, attempts - 1), quota_pauses = quota_pauses + 1,
        next_retry_at = ?, error = ?, updated_at = ?
      WHERE job_key = ?
    `).run(pauseUntilIso, error.slice(0, 500), nowIso, jobKey)
  }

  dropClipJob(jobKey: string) {
    this.db.prepare(`DELETE FROM clip_jobs WHERE job_key = ?`).run(jobKey)
  }

  requeueClipJob(
    jobKey: string,
    error: string,
    nowIso = new Date().toISOString(),
    nextRetryAt: string | null = null,
  ) {
    this.db.prepare(`
      UPDATE clip_jobs SET state = 'queued', next_retry_at = ?, error = ?, updated_at = ?
      WHERE job_key = ?
    `).run(nextRetryAt, error, nowIso, jobKey)
  }

  completeClipJob(input: {
    jobKey: string
    kind: 'before_after' | 'walkthrough'
    model: string | null
    durationS: number | null
    nowIso?: string
  }) {
    const nowIso = input.nowIso ?? new Date().toISOString()
    this.db.prepare(`
      UPDATE clip_jobs SET state = 'completed', day_key = ?, kind = ?, planner_model = ?, duration_s = ?, error = NULL, updated_at = ?
      WHERE job_key = ?
    `).run(nowIso.slice(0, 10), input.kind, input.model, input.durationS, nowIso, input.jobKey)
  }

  failClipJobFallback(input: {
    jobKey: string
    kind?: 'before_after' | 'walkthrough' | null
    fallbackLine: string
    model?: string | null
    error?: string | null
    nowIso?: string
  }) {
    const nowIso = input.nowIso ?? new Date().toISOString()
    this.db.prepare(`
      UPDATE clip_jobs SET state = 'written_fallback', day_key = ?, kind = COALESCE(?, kind), fallback_line = ?, planner_model = COALESCE(?, planner_model),
        error = ?, updated_at = ?
      WHERE job_key = ?
    `).run(nowIso.slice(0, 10), input.kind ?? null, input.fallbackLine, input.model ?? null, input.error ?? null, nowIso, input.jobKey)
  }

  recordAiUsage(input: {
    day?: string
    cardKey: string
    kind: AiUsageKind
    tokens: { input: number; output: number; cached?: number; total: number; measured?: boolean; prompt_chars?: number }
    recordedAt?: string
  }) {
    const recordedAt = input.recordedAt ?? new Date().toISOString()
    const day = input.day ?? recordedAt.slice(0, 10)
    this.db.prepare(`
      INSERT INTO ai_usage (day, card_key, kind, prompt_chars, tokens_input, tokens_output, cached_tokens, tokens_total, measured, recorded_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      day,
      input.cardKey,
      input.kind,
      input.tokens.prompt_chars ?? null,
      input.tokens.input,
      input.tokens.output,
      input.tokens.cached ?? 0,
      input.tokens.total,
      input.tokens.measured === false ? 0 : 1,
      recordedAt,
    )
  }

  aiUsageRows(dayKey = new Date().toISOString().slice(0, 10)): AiUsageRow[] {
    return this.db.prepare(`
      SELECT id, day, card_key, kind, prompt_chars, tokens_input, tokens_output, cached_tokens, tokens_total, measured, recorded_at
      FROM ai_usage WHERE day = ? ORDER BY id ASC
    `).all(dayKey) as unknown as AiUsageRow[]
  }

  dailyAiUsage(dayKey = new Date().toISOString().slice(0, 10)) {
    const rows = this.aiUsageRows(dayKey)
    const sum = (list: AiUsageRow[]) => ({
      input: list.reduce((s, r) => s + r.tokens_input, 0),
      output: list.reduce((s, r) => s + r.tokens_output, 0),
      cached: list.reduce((s, r) => s + r.cached_tokens, 0),
      total: list.reduce((s, r) => s + r.tokens_total, 0),
    })
    return {
      day: dayKey,
      tokens: sum(rows),
      measured_tokens: sum(rows.filter(r => r.measured === 1)),
      estimated_tokens: sum(rows.filter(r => r.measured === 0)),
      rows,
    }
  }

  todayClipUsage(dayKey = new Date().toISOString().slice(0, 10), limit = 20) {
    const rows = this.db.prepare(`
      SELECT card_key, kind, state, duration_s, fallback_line
      FROM clip_jobs WHERE day_key = ?
      ORDER BY created_at ASC, rowid ASC
    `).all(dayKey) as Array<{
      card_key: string
      kind: 'before_after' | 'walkthrough' | null
      state: ClipJobState
      duration_s: number | null
      fallback_line: string | null
    }>
    const daily = this.dailyAiUsage(dayKey)
    const clipRows = daily.rows.filter(r => r.kind === 'clip_plan' || r.kind === 'clip_verify')
    const byCard = new Map<string, number>()
    for (const r of clipRows) byCard.set(r.card_key, (byCard.get(r.card_key) ?? 0) + r.tokens_total)
    const used = rows.filter(r => r.state === 'completed' || r.state === 'running').length
    return {
      day: dayKey,
      limit,
      used,
      remaining: Math.max(0, limit - used),
      tokens: daily.tokens,
      measured_tokens: daily.measured_tokens,
      estimated_tokens: daily.estimated_tokens,
      clips: rows.map(r => {
        const tokens_total = byCard.get(r.card_key) ?? 0
        byCard.delete(r.card_key)
        return { ...r, tokens_total }
      }),
    }
  }

  close() {
    this.db.close()
  }

  /** Answers whether anything changed. The same result under another version name is replaced, not kept beside it. */
  saveVerdict(cardKey: string, verdict: ReviewerVerdictRef): boolean {
    const old = this.db.prepare(`
      DELETE FROM verdicts WHERE card_key = ? AND logged_at = ? AND NOT (review_cycle_id = ? AND packet_version = ?)
    `).run(cardKey, verdict.logged_at, verdict.review_cycle_id, verdict.packet_version)
    const saved = this.db.prepare(`
      INSERT INTO verdicts (card_key, review_cycle_id, packet_version, logged_at, payload)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(card_key, review_cycle_id, packet_version) DO UPDATE SET
        logged_at = excluded.logged_at,
        payload = excluded.payload
        WHERE payload != excluded.payload
    `).run(cardKey, verdict.review_cycle_id, verdict.packet_version, verdict.logged_at, JSON.stringify(verdict))
    return Number(old.changes) + Number(saved.changes) > 0
  }

  /** The same result under the names that this server uses for the card it was made from. */
  renameVerdict(cardKey: string, loggedAt: string, cycle: string, version: string) {
    this.db.prepare(`
      UPDATE OR REPLACE verdicts SET review_cycle_id = @cycle, packet_version = @version,
        payload = json_set(payload, '$.review_cycle_id', @cycle, '$.packet_version', @version)
        WHERE card_key = @cardKey AND logged_at = @loggedAt
    `).run({ cardKey, loggedAt, cycle, version })
  }

  /** Aligns an imported intake record with the live reader's identical card version. */
  syncRenamedIntakeVerdict(cardKey: string, loggedAt: string, packet: ReviewPacket) {
    const existing = this.db.prepare('SELECT version_key FROM intake_verdicts WHERE card_key = ? AND logged_at = ? LIMIT 1')
      .get(cardKey, loggedAt) as { version_key: string } | undefined
    if (!existing || !isCurrentIntakeVersion(existing.version_key)) return
    const nextKey = intakeVersionKey(packet)
    if (existing.version_key === nextKey) return
    this.db.prepare(`
      UPDATE OR REPLACE intake_verdicts
      SET version_key = ?, review_cycle_id = ?, packet_version = ?, text_version = ?, comments_hash = ?,
        verdict_json = json_set(verdict_json, '$.review_cycle_id', ?, '$.packet_version', ?),
        second_look_json = CASE WHEN second_look_json IS NOT NULL
          THEN json_set(second_look_json, '$.review_cycle_id', ?, '$.packet_version', ?)
          ELSE NULL END
      WHERE card_key = ? AND logged_at = ?
    `).run(
      nextKey, packet.review_cycle_id, packet.packet_version, textVersion(packet), commentsMarksHash(packet),
      packet.review_cycle_id, packet.packet_version,
      packet.review_cycle_id, packet.packet_version,
      cardKey, loggedAt,
    )
  }

  isIntakeVerdict(cardKey: string, loggedAt: string): boolean {
    const row = this.db.prepare(`
      SELECT 1 AS found FROM intake_verdicts WHERE card_key = ? AND logged_at = ? LIMIT 1
    `).get(cardKey, loggedAt) as { found: number } | undefined
    return Boolean(row?.found)
  }

  latestVerdict(cardKey: string, cardId?: string, intakeOnly = false): ReviewerVerdictRef | null {
    const row = (intakeOnly
      ? this.db.prepare(`
        SELECT v.payload FROM verdicts v
        WHERE v.card_key = ?
          AND EXISTS (SELECT 1 FROM intake_verdicts iv WHERE iv.card_key = v.card_key AND iv.logged_at = v.logged_at
            AND iv.version_key LIKE '${INTAKE_VERSION}%')
        ORDER BY v.logged_at DESC LIMIT 1
      `)
      : this.db.prepare(`
        SELECT payload FROM verdicts WHERE card_key = ? ORDER BY logged_at DESC LIMIT 1
      `)).get(cardKey) as { payload: string } | undefined
    if (!row) return null
    // Inspector opens files through an internal address that the page cannot use.
    const payload = rewriteVerdictAttachmentLinksJson(cardKey, row.payload)
    const verdict = JSON.parse(payload) as ReviewerVerdictRef
    if (cardId && verdict.saved_card_id && verdict.saved_card_id !== cardId) return null
    return verdict
  }

  saveReviewRun(run: TinsnipsReviewRun) {
    this.db.prepare(`
      INSERT INTO review_runs (card_key, payload) VALUES (?, ?)
      ON CONFLICT(card_key) DO UPDATE SET payload = excluded.payload
    `).run(run.card_key, JSON.stringify(run))
  }

  reviewRun(cardKey: string): TinsnipsReviewRun | null {
    const row = this.db.prepare('SELECT payload FROM review_runs WHERE card_key = ?').get(cardKey) as { payload: string } | undefined
    return row ? JSON.parse(row.payload) as TinsnipsReviewRun : null
  }

  saveSkip(cardKey: string, payload: TinsnipsSkipRequest) {
    this.db.prepare(`
      INSERT INTO skips (card_key, payload) VALUES (?, ?)
      ON CONFLICT(card_key) DO UPDATE SET payload = excluded.payload
    `).run(cardKey, JSON.stringify({ ...payload, skipped_at: new Date().toISOString() }))
  }

  clearSkip(cardKey: string, operationId: string) {
    return this.db.prepare("DELETE FROM skips WHERE card_key = ? AND json_extract(payload, '$.operation_id') = ? AND json_extract(payload, '$.path') = 'later'")
      .run(cardKey, operationId).changes === 1
  }

  skip(cardKey: string, cycle: string, version: string): TinsnipsSkipRequest | null {
    const row = this.db.prepare('SELECT payload FROM skips WHERE card_key = ?').get(cardKey) as { payload: string } | undefined
    const skip = row ? JSON.parse(row.payload) as TinsnipsSkipRequest : null
    if (skip?.review_cycle_id !== cycle || skip.packet_version !== version) return null
    const since = this.placementTime(cardKey, cycle)
    if (!since) return skip
    const operation = this.operation(skip.operation_id) as { answer?: TinsnipsOperationAnswer } | null
    const skippedAt = operation?.answer?.recorded_at ?? (typeof skip.skipped_at === 'string' ? skip.skipped_at : '')
    return skippedAt < since ? null : skip
  }

  saveRequest(request: EvidenceRequest) {
    // Replacing moves the row to the end, so requests are tried again in turn.
    this.db.prepare('INSERT OR REPLACE INTO evidence_requests VALUES (?, ?, ?, ?)')
      .run(request.request_id, request.card_key, request.review_cycle_id, JSON.stringify(request))
  }

  /** Requests of this review cycle, the one that waited longest first. */
  requests(cardKey: string, cycle: string): EvidenceRequest[] {
    const rows = this.db.prepare('SELECT payload FROM evidence_requests WHERE card_key = ? AND review_cycle_id = ? ORDER BY rowid')
      .all(cardKey, cycle) as Array<{ payload: string }>
    return rows.map(row => JSON.parse(row.payload) as EvidenceRequest)
  }

  /** A check cannot survive a restart. Without this it would look as if it never ends. */
  interruptChecks() {
    const message = 'The check was interrupted. Refresh the evidence to try again.'
    const stop = (run: TinsnipsReviewRun) => Object.assign(run, { state: 'failed', message, finished_at: new Date().toISOString() })
    const block = (request: EvidenceRequest) => Object.assign(request, { state: 'blocked', result: { evidence_ids: [], blocker: message } })
    const read = <T>(sql: string) => (this.db.prepare(sql).all() as Array<{ payload: string }>).map(row => JSON.parse(row.payload) as T)
    for (const run of read<TinsnipsReviewRun>("SELECT payload FROM review_runs WHERE json_extract(payload, '$.state') = 'running'")) this.saveReviewRun(stop(run))
    for (const request of read<EvidenceRequest>("SELECT payload FROM evidence_requests WHERE json_extract(payload, '$.state') = 'open'")) this.saveRequest(block(request))
    for (const entry of read<{ answer: TinsnipsOperationAnswer; writes: Record<string, unknown> }>(
      "SELECT payload FROM operations WHERE json_extract(payload, '$.answer.review.review_run.state') = 'running' OR json_extract(payload, '$.answer.reconciled') = 0")) {
      const { answer } = entry
      if (answer.review?.review_run.state === 'running') stop(answer.review.review_run)
      const request = answer.skip?.evidence_request
      if (request?.state === 'open') block(request)
      for (const item of answer.items) {
        if (item.result !== 'uncertain' || entry.writes[item.card_key]) continue
        item.result = 'skipped'
        if (request) item.receipt = message
        item.reason = request?.result?.blocker ?? (request?.state === 'answered' ? 'Evidence received.' : 'The change was never sent.')
      }
      this.saveOperation(answer.operation_id, entry)
    }
  }

  claim(selectionId: string, operationId: string) {
    return this.db.prepare('INSERT OR IGNORE INTO submissions VALUES (?, ?)').run(selectionId, operationId).changes === 1
  }

  saveSelection(selectionId: string, payload: unknown) {
    this.db.prepare(`
      INSERT INTO selections (selection_id, payload) VALUES (?, ?)
      ON CONFLICT(selection_id) DO UPDATE SET payload = excluded.payload
    `).run(selectionId, JSON.stringify(payload))
  }

  selection(selectionId: string): unknown | null {
    const row = this.db.prepare('SELECT payload FROM selections WHERE selection_id = ?').get(selectionId) as { payload: string } | undefined
    return row ? JSON.parse(row.payload) : null
  }

  saveOperation(
    operationId: string,
    payload: { answer: TinsnipsOperationAnswer; login?: string; writes?: Record<string, unknown>; request?: unknown },
  ) {
    const { answer } = payload
    answer.reconciled = answer.items.every(item => item.result !== 'uncertain')
    if (answer.approval) answer.approval.items = answer.approval.items.map((base, i) => ({ ...base, ...answer.items[i], destination: base.destination }))
    if (answer.skip) Object.assign(answer.skip, answer.items[0])
    this.db.prepare(`
      INSERT INTO operations (operation_id, payload) VALUES (?, ?)
      ON CONFLICT(operation_id) DO UPDATE SET payload = excluded.payload
    `).run(operationId, JSON.stringify(payload))
  }

  operation(operationId: string): unknown | null {
    const row = this.db.prepare('SELECT payload FROM operations WHERE operation_id = ?').get(operationId) as { payload: string } | undefined
    return row ? JSON.parse(row.payload) : null
  }

  saveChapter(cardKey: string, chapterId: string, packetVersion: string, payload: unknown) {
    this.db.prepare(`
      INSERT INTO chapters (card_key, chapter_id, packet_version, payload) VALUES (?, ?, ?, ?)
      ON CONFLICT(card_key, chapter_id) DO UPDATE SET
        packet_version = excluded.packet_version,
        payload = excluded.payload
    `).run(cardKey, chapterId, packetVersion, JSON.stringify(payload))
  }

  chapters(cardKey: string, version: string): TinsnipsChapter[] {
    const rows = this.db.prepare('SELECT payload, packet_version FROM chapters WHERE card_key = ?').all(cardKey) as Array<{ payload: string; packet_version: string }>
    return rows.map(row => {
      const chapter = JSON.parse(row.payload) as TinsnipsChapter
      return row.packet_version === version ? chapter : {
        ...chapter, blocks: undefined, voice_available: false, current: false, media_url: null, original_url: null, fallback_reason: 'stale_build' as const,
      }
    })
  }

  saveSnapshot(snapshotId: string, scope: string, payload: unknown) {
    const takenAt = typeof payload === 'object' && payload && 'taken_at' in payload
      ? String((payload as { taken_at: string }).taken_at)
      : new Date().toISOString()
    this.db.prepare(`
      INSERT INTO snapshots (snapshot_id, scope, taken_at, payload) VALUES (?, ?, ?, ?)
      ON CONFLICT(snapshot_id) DO UPDATE SET
        scope = excluded.scope,
        taken_at = excluded.taken_at,
        payload = excluded.payload
    `).run(snapshotId, scope, takenAt, JSON.stringify(payload))
    this.removeOldSnapshots()
  }

  /** At most 20 each minute. An acceptance that was started and is not finished keeps its list. */
  private removeOldSnapshots() {
    const now = Date.now()
    if (now - this.snapshotsRemovedAt < 60_000) return
    this.snapshotsRemovedAt = now
    this.db.prepare(`
      DELETE FROM snapshots WHERE snapshot_id IN (
        SELECT snapshot_id FROM snapshots WHERE scope = 'expired' AND taken_at < ? AND snapshot_id NOT IN (
          SELECT json_extract(selections.payload, '$.snapshot_id') FROM selections
          LEFT JOIN submissions USING (selection_id)
          LEFT JOIN operations USING (operation_id)
          WHERE json_extract(selections.payload, '$.snapshot_id') IS NOT NULL
            AND json_extract(operations.payload, '$.answer.reconciled') IS NOT 1
        ) LIMIT 20
      )
    `).run(new Date(now - DAY_MS).toISOString())
  }

  snapshot(snapshotId: string): unknown | null {
    const row = this.db.prepare('SELECT payload FROM snapshots WHERE snapshot_id = ?').get(snapshotId) as { payload: string } | undefined
    return row ? JSON.parse(row.payload) : null
  }

  /** An open page may still show an expired list, so its day begins now and not when it was read. */
  invalidateSnapshots(scope: string) {
    this.db.prepare("UPDATE snapshots SET scope = 'expired', taken_at = ? WHERE scope = ?").run(new Date().toISOString(), scope)
  }

  latestSnapshot(scope: string): { snapshot_id: string; payload: unknown } | null {
    const active = this.db.prepare(`
      SELECT snapshot_id, payload FROM snapshots WHERE scope = ? ORDER BY taken_at DESC LIMIT 1
    `).get(scope) as { snapshot_id: string; payload: string } | undefined
    if (active) return { snapshot_id: active.snapshot_id, payload: JSON.parse(active.payload) }
    const expired = this.db.prepare(`
      SELECT snapshot_id, payload FROM snapshots WHERE scope = 'expired' AND snapshot_id LIKE ? ORDER BY taken_at DESC LIMIT 1
    `).get(`snap-${scope}-%`) as { snapshot_id: string; payload: string } | undefined
    return expired ? { snapshot_id: expired.snapshot_id, payload: JSON.parse(expired.payload) } : null
  }
}
