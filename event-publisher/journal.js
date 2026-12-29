import { holdNotice, noticeSchema, prepareNotices, recipientNames } from './cardNotices.js'
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, lstatSync, mkdirSync, openSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { entityId, fleetCommand, prLinkSource, withPullRequests } from './firstmate.js'

const { DatabaseSync } = /** @type {typeof import('node:sqlite')} */ (createRequire(import.meta.url)('node:sqlite'))
import { compareReleaseVersions, pendingTagEvidence, releaseDeployedEventId, releaseDeployedEventType, releaseDeploymentMaxAgeMs, releaseStateSource, tagRepository, tagSource } from './releaseTags.js'
import { ManualStateConflictError, manualStateEventId, manualStateReceiptSchema, manualStateSource, manualStateSourceId } from './manualState.js'
import { migrationSource, migrationSourceId } from './routing.js'

const insertEvent = 'INSERT INTO events (event_id, source_id, subject_type, subject_id, envelope) VALUES (?, ?, ?, ?, ?)'

function appendState(append, source, entry) {
  const { topic, state, freshUntil, revision } = entry.stateObservation
  const event_id = source.type === 'workflow-scan' ? `event:${randomUUID()}` : 'event:state-' + createHash('sha256')
    .update(JSON.stringify([source.source_id, entry.id, entry.observedAt])).digest('hex')
  const stateObservation = {
    schema: 'tinstar.state.v1', kind: 'state', event_id, topic, source_id: source.source_id,
    observed_at: entry.observedAt, fresh_until: freshUntil, state,
    ...(revision === undefined ? {} : { revision }),
    subject: { type: source.type, id: entry.id }, evidence: entry.evidence,
  }
  const event = {
    schema: 'event-publisher.event.v1', event_id, event_type: `${source.type}.state.observed`,
    source: { provider: source.provider, source_id: source.source_id, mode: source.mode },
    subject: stateObservation.subject, observed_at: entry.observedAt, occurred_at: null,
    observation: { method: 'state-read', read_method: source.command, coverage: source.coverage },
    related: entry.related, change: { after: state }, evidence: entry.evidence, stateObservation,
  }
  append.run(event_id, source.source_id, source.type, entry.id, JSON.stringify(event))
}

const releaseStatusEvent = `json_extract(envelope, '$.event_type') IN (
  'tag.pushed', 'tag.ref.changed', 'tag.deleted', 'tag.workflow.conflict', 'tag.catalog.conflict', '${releaseDeployedEventType}'
)`
const releaseMoved = `json_extract(envelope, '$.evidence.action') IN ('moved', 'deleted', 'restored')`

const schema = `
${noticeSchema}
CREATE TABLE IF NOT EXISTS homes (
  home_id TEXT PRIMARY KEY,
  path TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sources (
  source_id TEXT PRIMARY KEY,
  description TEXT NOT NULL,
  last_attempt_at TEXT,
  last_snapshot_id TEXT,
  last_success_at TEXT,
  last_generated_at TEXT,
  health TEXT NOT NULL DEFAULT 'pending',
  reason TEXT,
  counts TEXT
);
CREATE TABLE IF NOT EXISTS workflow_scans (
  source_id TEXT PRIMARY KEY REFERENCES sources(source_id),
  since TEXT NOT NULL,
  started_at TEXT NOT NULL,
  page INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS workflow_attempt_ranges (
  source_id TEXT NOT NULL REFERENCES sources(source_id),
  run_id INTEGER NOT NULL,
  next_attempt INTEGER NOT NULL DEFAULT 1,
  through_attempt INTEGER NOT NULL,
  checked_at TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (source_id, run_id)
);
CREATE TABLE IF NOT EXISTS entities (
  source_id TEXT NOT NULL REFERENCES sources(source_id),
  entity_id TEXT NOT NULL,
  last_seen_snapshot TEXT NOT NULL,
  snapshot_id TEXT,
  started_at TEXT,
  observed_at TEXT,
  fields TEXT,
  evidence TEXT,
  PRIMARY KEY (source_id, entity_id)
);
CREATE TABLE IF NOT EXISTS fleet_windows (
  home_id TEXT PRIMARY KEY,
  started_at TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  generated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS worker_samples (
  source_id TEXT NOT NULL REFERENCES sources(source_id),
  entity_id TEXT NOT NULL,
  snapshot_id TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  current_state TEXT NOT NULL,
  reason TEXT,
  evidence TEXT NOT NULL,
  PRIMARY KEY (source_id, entity_id)
);
CREATE INDEX IF NOT EXISTS worker_samples_inventory ON worker_samples (source_id, snapshot_id, entity_id);
CREATE TABLE IF NOT EXISTS jira_catchup (
  source_id TEXT PRIMARY KEY REFERENCES sources(source_id),
  floor INTEGER NOT NULL,
  through INTEGER NOT NULL,
  resume TEXT,
  failed INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS jira_deliveries (
  source_id TEXT NOT NULL REFERENCES sources(source_id),
  delivery_id TEXT NOT NULL,
  native_id TEXT,
  observed_at TEXT NOT NULL,
  PRIMARY KEY (source_id, delivery_id),
  UNIQUE (source_id, native_id)
);
CREATE TABLE IF NOT EXISTS events (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  source_id TEXT NOT NULL REFERENCES sources(source_id),
  subject_type TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  envelope TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS events_release_status ON events (source_id, subject_id)
  WHERE ${releaseStatusEvent};
CREATE INDEX IF NOT EXISTS events_live_state_topic ON events (
  json_extract(envelope, '$.stateObservation.topic'), sequence
) WHERE json_extract(envelope, '$.stateObservation.topic') IS NOT NULL
    AND json_extract(envelope, '$.source.mode') IS NOT 'fixture';
CREATE TABLE IF NOT EXISTS release_tag_evidence (
  event_id TEXT PRIMARY KEY REFERENCES events(event_id),
  next_attempt_at TEXT NOT NULL,
  detail TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS release_tag_conflicts (
  candidate TEXT PRIMARY KEY
);
CREATE TABLE IF NOT EXISTS jetstream_relays (
  name TEXT PRIMARY KEY,
  stream TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  health TEXT NOT NULL DEFAULT 'pending',
  reason TEXT,
  last_ack_at TEXT,
  updated_at TEXT,
  accounting_from_seq INTEGER NOT NULL DEFAULT 0,
  accounting_started_at TEXT
);
CREATE TABLE IF NOT EXISTS jetstream_relay_source_accounting (
  relay_name TEXT NOT NULL REFERENCES jetstream_relays(name),
  source_id TEXT NOT NULL,
  from_position INTEGER NOT NULL,
  journal_position INTEGER NOT NULL,
  forwarded INTEGER NOT NULL DEFAULT 0,
  not_selected INTEGER NOT NULL DEFAULT 0,
  restricted INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (relay_name, source_id)
);
CREATE TABLE IF NOT EXISTS jetstream_subscribers (
  name TEXT PRIMARY KEY,
  stream TEXT NOT NULL,
  flavor TEXT NOT NULL,
  destination_fingerprint TEXT NOT NULL,
  failure_sequence INTEGER,
  health TEXT NOT NULL DEFAULT 'pending',
  reason TEXT,
  request_id TEXT,
  receipt_id TEXT,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS jetstream_subscriber_receipts (
  name TEXT NOT NULL REFERENCES jetstream_subscribers(name),
  request_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  receipt_id TEXT NOT NULL,
  delivered_at TEXT NOT NULL,
  PRIMARY KEY (name, request_id)
);
CREATE TABLE IF NOT EXISTS jetstream_subscriber_wait_attempts (
  name TEXT NOT NULL REFERENCES jetstream_subscribers(name),
  request_id TEXT NOT NULL,
  route_key TEXT NOT NULL,
  epoch TEXT NOT NULL,
  sequence INTEGER NOT NULL DEFAULT 1,
  started INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (name, request_id, route_key)
);
CREATE TABLE IF NOT EXISTS manual_state_operations (
  operation_id TEXT PRIMARY KEY,
  request_signature TEXT NOT NULL,
  event_id TEXT NOT NULL REFERENCES events(event_id),
  receipt TEXT NOT NULL
);
`

function freshFleet(read, window, previousGeneration, allowSameRead = false) {
  if (read.generated_at <= (previousGeneration ?? '')) return false
  if (!window) return true
  return (read.started_at >= window.observed_at && read.generated_at > window.generated_at) ||
    (allowSameRead && read.started_at === window.started_at && read.observed_at === window.observed_at &&
      read.generated_at === window.generated_at)
}

function writerPath(path) {
  path = resolve(path)
  const directory = dirname(path)
  const components = []
  for (let current = directory; ; current = dirname(current)) {
    components.push(current)
    if (current === dirname(current)) break
  }
  const owner = process.geteuid()
  for (const current of components.reverse()) {
    let info = lstatSync(current, { throwIfNoEntry: false })
    if (!info) {
      try {
        mkdirSync(current, { mode: 0o700 })
      } catch (error) {
        if (error.code !== 'EEXIST') throw error
      }
      info = lstatSync(current)
    }
    const direct = current === directory
    const trustedOwner = info.uid === owner || (!direct && info.uid === 0)
    const writable = (info.mode & 0o022) !== 0
    const stickyAncestor = !direct && (info.mode & 0o1000) !== 0
    if (!info.isDirectory() || !trustedOwner || (writable && !stickyAncestor)) {
      throw new JournalConfigurationError('use a service-owned journal directory protected from file replacement and sidecar creation by other users')
    }
  }
  return path
}

const expectedSchemaObjects = Array.from(
  schema.matchAll(/CREATE\s+(?:TABLE|INDEX)\s+IF\s+NOT\s+EXISTS\s+([a-zA-Z0-9_]+)/gi),
  match => match[1],
)

function isSchemaCurrent(db) {
  const existing = new Set(
    db.prepare("SELECT name FROM sqlite_schema WHERE type IN ('table', 'index')").all().map(row => row.name),
  )
  if (!expectedSchemaObjects.every(name => existing.has(name))) return false
  const relayCols = new Set(db.prepare('PRAGMA table_info(jetstream_relays)').all().map(column => String(column.name)))
  return relayCols.has('accounting_from_seq') && relayCols.has('accounting_started_at')
}

function openJournal(path, readOnly, busyTimeoutMs) {
  if (!readOnly) {
    path = writerPath(path)
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      const file = lstatSync(path + suffix, { throwIfNoEntry: false })
      if (file && (!file.isFile() || file.uid !== process.geteuid() || (file.mode & 0o077) !== 0)) {
        throw new JournalConfigurationError('journal and SQLite sidecars must be regular files with owner-only access')
      }
    }
    closeSync(openSync(path, 'a', 0o600))
  }
  const db = new DatabaseSync(path, { readOnly })
  try {
    if (!Number.isInteger(busyTimeoutMs) || busyTimeoutMs < 0 || busyTimeoutMs > 2147483647) {
      throw new JournalConfigurationError('invalid journal busy timeout')
    }
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`)
    if (!readOnly) {
      if (db.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'wal') {
        db.exec('PRAGMA journal_mode = WAL')
      }
      db.exec('PRAGMA synchronous = FULL')
      if (!isSchemaCurrent(db)) {
        db.exec('BEGIN IMMEDIATE')
        try {
          if (!isSchemaCurrent(db)) {
            const hadConflicts = db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'release_tag_conflicts'").get()
            const hadAccounting = db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'jetstream_relay_source_accounting'").get()
            const relayCols = new Set(db.prepare('PRAGMA table_info(jetstream_relays)').all().map(c => String(c.name)))
            db.exec(schema)
            if (relayCols.size > 0 && !relayCols.has('accounting_from_seq')) {
              db.exec('ALTER TABLE jetstream_relays ADD COLUMN accounting_from_seq INTEGER NOT NULL DEFAULT 0')
            }
            if (relayCols.size > 0 && !relayCols.has('accounting_started_at')) {
              db.exec('ALTER TABLE jetstream_relays ADD COLUMN accounting_started_at TEXT')
            }
            if (!hadAccounting) {
              db.prepare(`
                UPDATE jetstream_relays
                SET accounting_from_seq = sequence,
                    accounting_started_at = COALESCE(
                      (SELECT json_extract(envelope, '$.observed_at') FROM events WHERE sequence = jetstream_relays.sequence),
                      updated_at,
                      ?
                    )
                WHERE sequence > 0
              `).run(new Date().toISOString())
            }
            if (!hadConflicts) {
              db.prepare(`
                INSERT INTO release_tag_conflicts (candidate)
                SELECT json_extract(fields, '$.tag') || '/' || json_extract(fields, '$.sha')
                FROM entities
                WHERE source_id = ? AND json_extract(fields, '$.missing') < 2
                  AND EXISTS (SELECT 1 FROM sources WHERE source_id = ? AND health = 'unavailable')
              `).run(tagSource.source_id, releaseStateSource.source_id)
            }
          }
          db.exec('COMMIT')
        } catch (error) {
          if (db.isTransaction) {
            try { db.exec('ROLLBACK') } catch { /* already rolled back */ }
          }
          throw error
        }
      }
    }
  } catch (error) {
    db.close()
    throw error
  }
  return db
}

function eventChanges(type, before, fields) {
  if (!before) {
    const { pull_requests, ...after } = fields
    const events = [{ event_type: `${type}.observed`, change: { after } }]
    if (pull_requests?.length) {
      events.push({
        event_type: 'task.pull_requests.observed',
        change: { field: 'pull_requests', after: pull_requests },
      })
    }
    return events
  }
  return Object.keys(fields)
    .filter(field => JSON.stringify(before[field]) !== JSON.stringify(fields[field]))
    .map(field => ({
      event_type: `${type}.${field}.changed`,
      change: { field, before: before[field], after: fields[field] },
    }))
}

function readEvent(row) {
  return row ? { ...JSON.parse(row.envelope), sequence: row.sequence } : null
}

function releaseTagEvent(subject, tag, sha, observed_at, event_type, label, change, extra = {}) {
  return {
    schema: 'event-publisher.event.v1', event_type, label,
    source: { provider: tagSource.provider, source_id: tagSource.source_id, mode: tagSource.mode },
    subject: { type: tagSource.type, id: subject }, observed_at, occurred_at: null,
    observation: {
      method: 'snapshot-diff',
      read_method: event_type === 'tag.evidence.updated' ? 'loopback GET /api/releases' : tagSource.command,
      coverage: tagSource.coverage,
    },
    related: [], change,
    evidence: { source_reference: { repository: tagRepository, tag, sha }, ...extra },
  }
}

export class JournalConfigurationError extends Error {}
export class RelayCheckpointError extends Error {}
export class SubscriberJournalError extends Error {}
export class JournalBusyError extends Error {
  constructor(cause) {
    super('journal is busy or locked', { cause })
    this.errcode = cause?.errcode
  }
}

/**
 * Detect SQLITE_BUSY (5) and SQLITE_LOCKED (6), including extended result codes,
 * strictly by SQLite result code rather than error message text.
 */
export function isJournalBusyError(error) {
  if (error instanceof JournalBusyError) return true
  if (error?.cause && error.cause !== error && isJournalBusyError(error.cause)) return true
  if (error?.code !== 'ERR_SQLITE_ERROR' || !Number.isInteger(error?.errcode)) return false
  const primary = error.errcode & 0xff
  return primary === 5 || primary === 6
}

/**
 * Map real filesystem and SQLite fault codes to clear, safe diagnostics.
 */
export function describeJournalFault(error) {
  const cause = error?.cause && error.cause !== error ? error.cause : error
  const code = cause?.code
  if (code === 'ENOENT') return 'journal path or directory does not exist'
  if (code === 'ENOTDIR') return 'journal parent path is not a directory'
  if (code === 'EACCES' || code === 'EPERM') return 'permission denied accessing the journal'
  if (code === 'EROFS') return 'journal filesystem is read-only'
  if (code === 'ENOSPC' || code === 'EDQUOT') return 'disk is full; cannot write to the journal'
  if (code === 'ELOOP') return 'too many symbolic links in journal path'
  if (code === 'ERR_SQLITE_ERROR' && Number.isInteger(cause?.errcode)) {
    const primary = cause.errcode & 0xff
    if (primary === 5 || primary === 6) return 'journal is busy or locked'
    if (primary === 3) return 'journal permission denied; check file and directory permissions'
    if (primary === 8) return 'journal is read-only; check file and directory permissions'
    if (primary === 10) return 'journal I/O error; check disk health and permissions'
    if (primary === 11 || primary === 26) return 'journal file is corrupt or not a valid SQLite database'
    if (primary === 13) return 'disk is full; cannot write to the journal'
    if (primary === 14) return 'cannot open the journal file; check its path and permissions'
    if (primary === 22) return 'journal exceeds maximum database size'
    return 'journal SQLite error; check the journal file and permissions'
  }
  return null
}

/**
 * Track sustained busy episodes per process/journal so long busy periods log
 * once on start and once on recovery rather than once per attempt.
 */
export class BusyTracker {
  constructor({ maxWaitMs = Infinity, log = message => console.error(`events: ${message}`), logAfterMs = 1000, now = () => Date.now() } = {}) {
    this.maxWaitMs = maxWaitMs
    this.log = log
    this.logAfterMs = logAfterMs
    this.now = now
    this.active = 0
    this.startedAt = null
    this.loggedStart = false
    this.attempts = 0
  }

  enter() {
    if (this.active === 0 && this.startedAt === null) {
      this.startedAt = this.now()
      this.loggedStart = false
      this.attempts = 0
    }
    this.active++
    let closed = false
    return {
      attempt: () => {
        this.attempts++
        const elapsed = this.now() - this.startedAt
        if (!this.loggedStart && elapsed >= this.logAfterMs) {
          this.loggedStart = true
          this.log('journal is busy or locked; retrying until available')
        }
      },
      finish: (succeeded) => {
        if (closed) return
        closed = true
        this.active--
        if (this.active === 0) {
          if (this.loggedStart) {
            const elapsed = Math.max(0, Math.round(this.now() - this.startedAt))
            this.log(succeeded
              ? `journal is available again after ${elapsed}ms (${this.attempts} retry attempt(s))`
              : `journal remained busy after ${elapsed}ms (${this.attempts} retry attempt(s))`)
          }
          this.startedAt = null
          this.loggedStart = false
          this.attempts = 0
        }
      },
    }
  }
}

/**
 * Retry synchronous or asynchronous journal operations on SQLITE_BUSY/LOCKED
 * with short capped exponential backoff, honoring AbortSignal.
 */
export async function retryJournalBusy(fn, {
  signal,
  tracker,
  maxWaitMs = tracker?.maxWaitMs ?? Infinity,
  initialDelayMs = 50,
  maxDelayMs = 500,
} = {}) {
  let delay = initialDelayMs
  let session = null
  const deadline = Number.isFinite(maxWaitMs) ? Date.now() + maxWaitMs : Infinity
  try {
    while (true) {
      try {
        const result = await fn()
        session?.finish(true)
        session = null
        return result
      } catch (error) {
        if (!isJournalBusyError(error)) {
          session?.finish(false)
          session = null
          throw error
        }
        session ??= tracker?.enter() ?? null
        session?.attempt()
        const remaining = deadline - Date.now()
        if (signal?.aborted || remaining <= 0) {
          session?.finish(false)
          session = null
          throw error
        }
        await sleep(Math.min(delay, remaining), undefined, signal ? { signal } : undefined)
        delay = Math.min(delay * 2, maxDelayMs)
      }
    }
  } catch (error) {
    session?.finish(false)
    throw error
  }
}

export class Journal {
  constructor(path, { readOnly = false, busyTimeoutMs = 5000, busyTracker = new BusyTracker() } = {}) {
    this.db = openJournal(path, readOnly, busyTimeoutMs)
    this.busyTracker = busyTracker
  }

  close() {
    this.db.close()
  }

  #writeTransaction(fn) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      if (this.db.isTransaction) {
        try { this.db.exec('ROLLBACK') } catch { /* already rolled back */ }
      }
      throw error
    }
  }

  registerSources(sources, { reconcile = false } = {}) {
    this.#writeTransaction(() => {
      for (const source of sources) this.register(source)
      if (reconcile) {
        // Local CLI/MCP receipts have no collector entry in the configuration.
        this.db.prepare(`
          UPDATE sources SET description = json_set(description, '$.configured', 0)
          WHERE source_id NOT IN (?, ?) AND source_id NOT IN (SELECT value FROM json_each(?))
        `).run(migrationSourceId, manualStateSourceId, JSON.stringify(sources.map(source => source.source_id)))
      }
    })
  }

  register({ home_path, ...source }) {
    const binding = home_path === null ? null : this.db.prepare(`
      INSERT INTO homes (home_id, path)
      SELECT ?, ?
      WHERE NOT EXISTS (SELECT 1 FROM homes WHERE path = ? AND home_id <> ?)
      ON CONFLICT(home_id) DO UPDATE SET path = excluded.path
      WHERE homes.path = excluded.path
    `).run(source.home_id, home_path, home_path, source.home_id)
    if (binding && !binding.changes) {
      throw new JournalConfigurationError('home ID or FM_HOME path is already bound to a different pairing')
    }
    const result = this.db.prepare(`
      INSERT INTO sources (source_id, description) VALUES (?, ?)
      ON CONFLICT(source_id) DO UPDATE SET description = excluded.description
      WHERE json_extract(sources.description, '$.mode') IS json_extract(excluded.description, '$.mode')
    `).run(source.source_id, JSON.stringify(source))
    // Otherwise fixture state could generate a fabricated live transition.
    if (!result.changes) throw new JournalConfigurationError('use a separate journal for live and fixture baselines')
  }

  record(observation) {
    return this.recordAttempt(observation).written
  }

  recordMigration(event) {
    return this.#writeTransaction(() => {
      if (event.source.mode === 'fixture' && this.db.prepare(`
        SELECT 1 FROM sources
        WHERE json_extract(description, '$.mode') = 'live'
           OR json_extract(description, '$.provider') = 'jira'
        LIMIT 1
      `).get()) {
        throw new JournalConfigurationError('use a separate journal for live and fixture baselines')
      }
      this.register(migrationSource(event.source.mode))
      let receipt = this.inspect(event.event_id)
      if (!receipt) {
        const { lastInsertRowid: sequence } = this.db.prepare(insertEvent)
          .run(event.event_id, migrationSourceId, event.subject.type, event.subject.id, JSON.stringify(event))
        this.db.prepare(`
          UPDATE sources SET last_attempt_at = ?, last_success_at = ?, health = 'ok'
          WHERE source_id = ?
        `).run(event.observed_at, event.observed_at, migrationSourceId)
        receipt = { ...event, sequence }
      }
      return receipt
    })
  }

  *migrationReceipts() {
    const rows = this.db.prepare(`
      SELECT sequence, envelope FROM events JOIN sources USING (source_id)
      WHERE source_id = ?
        AND json_extract(envelope, '$.source.mode') = json_extract(description, '$.mode')
      ORDER BY sequence
    `)
    for (const row of rows.iterate(migrationSourceId)) yield readEvent(row)
  }

  jiraCatchupState(sourceId, floor) {
    // Pin the initial lower bound even if the very first search fails.
    this.db.prepare(`
      INSERT INTO jira_catchup (source_id, floor, through) VALUES (?, ?, ?)
      ON CONFLICT DO NOTHING
    `).run(sourceId, floor, floor)
    const row = this.db.prepare('SELECT * FROM jira_catchup WHERE source_id = ?').get(sourceId)
    return { ...row, resume: JSON.parse(row.resume) }
  }

  saveJiraCatchup(state, through, resume = null) {
    // An overlapping pass may already have finished this window.
    this.db.prepare(`
      UPDATE jira_catchup SET through = ?, resume = ?, failed = 0, revision = revision + 1
      WHERE source_id = ? AND revision = ?
    `).run(through, resume && JSON.stringify(resume), state.source_id, state.revision)
  }

  markJiraCatchupFailure(state) {
    // Log an outage once across restarts, ignoring stale failures from an
    // overlapping pass that already completed successfully.
    return this.db.prepare(`
      UPDATE jira_catchup SET failed = 1
      WHERE source_id = ? AND revision = ? AND failed = 0
    `).run(state.source_id, state.revision).changes
  }

  hasJiraDelivery(sourceId, deliveryId, native) {
    return this.db.prepare(`
      SELECT 1 FROM jira_deliveries
      WHERE source_id = ? AND (delivery_id = ? OR native_id = ?)
      LIMIT 1
    `).get(sourceId, deliveryId, native) !== undefined
  }

  recordJiraDelivery(sourceId, deliveryId, { native, observedAt, events, reason, unrouted: explicitUnrouted, unmappedActors = 0 }) {
    const unrouted = this.#writeTransaction(() => {
      let unroutedCount = 0
      const registered = this.db.prepare(`
        SELECT 1 FROM sources WHERE source_id = ?
          AND json_extract(description, '$.provider') = 'jira'
          AND COALESCE(json_extract(description, '$.configured'), 1) = 1
      `).get(sourceId)
      if (!registered) throw new Error('Jira webhook source is not configured')
      // Claim the delivery and append the whole event group atomically so a
      // lost acknowledgement can be retried safely after restart.
      const accepted = this.db.prepare(`
        INSERT INTO jira_deliveries (source_id, delivery_id, native_id, observed_at)
        VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING
      `).run(sourceId, deliveryId, native, observedAt).changes
      if (accepted) {
        const append = this.db.prepare(insertEvent)
        for (const entry of events) {
          const event_id = `event:${randomUUID()}`
          append.run(event_id, sourceId, entry.subject.type, entry.subject.id, JSON.stringify({ ...entry, event_id }))
        }
        unroutedCount = explicitUnrouted ?? events.filter(entry => entry.jiraOwnerRoute === null).length
        const existingCounts = this.db.prepare('SELECT counts FROM sources WHERE source_id = ?').get(sourceId)?.counts
        const counts = existingCounts ? JSON.parse(existingCounts) : {}
        if (unroutedCount > 0) counts.unrouted = (counts.unrouted ?? 0) + unroutedCount
        if (unmappedActors > 0) counts.unmapped_actors = (counts.unmapped_actors ?? 0) + unmappedActors
        const nextCounts = Object.keys(counts).length ? JSON.stringify(counts) : null
        this.db.prepare(`
          UPDATE sources SET last_attempt_at = ?, last_success_at = ?, health = ?, reason = ?, counts = ?
          WHERE source_id = ?
        `).run(observedAt, observedAt, (reason || unroutedCount) ? 'partial' : 'ok', reason ?? (unroutedCount ? 'Jira Owner has no configured route' : null), nextCounts, sourceId)
      }
      return accepted ? unroutedCount : null
    })
    if (unrouted) console.error(`Jira Owner routing: ${unrouted} event(s) have no configured route`)
    return unrouted !== null
  }

  linkedPulls(url = null) {
    return this.db.prepare(`
      SELECT DISTINCT e.entity_id AS task_id, link.value AS url
      FROM entities e JOIN sources s USING (source_id),
        json_each(e.fields, '$.pull_requests') AS link
      WHERE s.source_id GLOB 'firstmate:home:*'
        AND json_extract(s.description, '$.type') = 'task'
        AND json_extract(s.description, '$.mode') = 'live'
        AND COALESCE(json_extract(s.description, '$.configured'), 1) = 1
        AND s.health = 'ok' AND e.last_seen_snapshot = s.last_snapshot_id
        AND json_extract(e.evidence, '$.pr_link_source') = ?
        AND (? IS NULL OR link.value = ?)
      ORDER BY url, task_id
    `).all(prLinkSource, url, url)
  }

  recordReleaseTags({ startedAt, observedAt, tags, reason }, beforeCommit) {
    const { source_id: sourceId, type } = tagSource
    return this.#writeTransaction(() => {
      const previous = this.db.prepare('SELECT last_attempt_at, last_success_at FROM sources WHERE source_id = ?').get(sourceId)
      if (observedAt < startedAt || startedAt <= (previous.last_attempt_at ?? '')) {
        return false
      }
      const counts = { observed: tags?.size ?? 0, unconfirmed_missing: 0, deleted: 0, dropped_deployments: 0 }
      if (tags) {
        const baseline = new Map(this.db.prepare('SELECT entity_id, fields FROM entities WHERE source_id = ?').all(sourceId)
          .map(row => [row.entity_id, JSON.parse(row.fields)]))
        const save = this.db.prepare(`
          INSERT INTO entities (source_id, entity_id, last_seen_snapshot, observed_at, fields)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(source_id, entity_id) DO UPDATE SET
            last_seen_snapshot = excluded.last_seen_snapshot, observed_at = excluded.observed_at, fields = excluded.fields
        `)
        const snapshot = randomUUID()
        const write = (id, fields) => save.run(sourceId, id, snapshot, observedAt, JSON.stringify(fields))
        const append = this.db.prepare(insertEvent + ' ON CONFLICT(event_id) DO NOTHING')
        const publish = (id, event, event_id = `event:${randomUUID()}`) =>
          append.run(event_id, sourceId, type, id, JSON.stringify({ ...event, event_id })).changes
        const seed = !previous.last_success_at
        for (const [tag, sha] of tags) {
          const id = `github:tag:${tagRepository}:${tag}`
          const prior = baseline.get(id)
          baseline.delete(id)
          if (prior?.sha === sha) {
            if (prior.missing > 0) {
              publish(id, releaseTagEvent(id, tag, sha, observedAt, 'tag.ref.changed', 'tag ref changed',
                { field: 'sha', before: sha, after: sha }, { action: 'restored', push_event_id: prior.push_event_id }))
              write(id, { ...prior, missing: 0 })
            }
            continue
          }
          let push_event_id = null
          if (!seed) {
            const action = prior ? 'moved' : 'created'
            const change = { field: 'sha', before: prior?.sha ?? null, after: sha }
            push_event_id = `event:github:tag:${tagRepository}:${tag}:${sha}`
            const entry = releaseTagEvent(id, tag, sha, observedAt, 'tag.pushed', 'tag pushed', change,
              { action, enrichment: pendingTagEvidence })
            if (publish(id, entry, push_event_id)) {
              this.db.prepare('INSERT INTO release_tag_evidence VALUES (?, ?, ?)').run(push_event_id, observedAt, JSON.stringify(pendingTagEvidence))
            } else {
              // Record the ref transition even when its exact identity already
              // has a push event. A replay consumer receives that push only once.
              publish(id, releaseTagEvent(id, tag, sha, observedAt, 'tag.ref.changed', 'tag ref changed', change,
                { action, push_event_id }))
            }
          }
          write(id, { tag, sha, missing: 0, push_event_id })
        }
        for (const [id, prior] of baseline) {
          if (prior.missing === 2) continue
          // Two complete inventories protect against a temporary absence at a
          // GitHub pagination boundary. Failed inventories never count.
          const missing = prior.missing + 1
          write(id, { ...prior, missing })
          if (missing === 1) counts.unconfirmed_missing++
          else {
            counts.deleted++
            publish(id, releaseTagEvent(id, prior.tag, prior.sha, observedAt, 'tag.deleted', 'tag deleted',
              { field: 'sha', before: prior.sha, after: null }, { action: 'deleted' }))
          }
        }
        this.db.prepare('UPDATE sources SET last_success_at = ?, last_snapshot_id = ? WHERE source_id = ?')
          .run(observedAt, snapshot, sourceId)
        counts.dropped_deployments = this.droppedReleaseDeployments(observedAt).length
      }
      this.db.prepare('UPDATE sources SET last_attempt_at = ?, health = ?, reason = ?, counts = ? WHERE source_id = ?')
        .run(observedAt, tags ? 'ok' : 'unavailable', reason, JSON.stringify(counts), sourceId)
      beforeCommit?.(tags ? this.latestReleaseTag() : null)
      return !!tags
    })
  }

  latestReleaseTag() {
    return this.db.prepare(`
      SELECT fields FROM entities
      WHERE source_id = ? AND json_extract(fields, '$.missing') < 2
    `).all(tagSource.source_id).map(row => JSON.parse(row.fields))
      .sort((a, b) => compareReleaseVersions(b.tag, a.tag))[0]
  }

  hasReleaseTagConflict(candidate) {
    return !!this.db.prepare('SELECT 1 FROM release_tag_conflicts WHERE candidate = ?').get(candidate)
  }

  markReleaseTagConflict(candidate, beforeCommit) {
    return this.#writeTransaction(() => {
      this.db.prepare('INSERT OR IGNORE INTO release_tag_conflicts (candidate) VALUES (?)').run(candidate)
      beforeCommit()
    })
  }

  clearReleaseTagConflict(candidate) {
    this.db.prepare('DELETE FROM release_tag_conflicts WHERE candidate = ?').run(candidate)
  }

  recordReleaseTagConflict({ tag, sha, conflictingSha, workflowRunId, observedAt }, beforeCommit) {
    const id = `github:tag:${tagRepository}:${tag}`
    const source = workflowRunId ? 'workflow' : 'catalog'
    const event_id = `event:${id}:${source}-conflict`
    const event = releaseTagEvent(id, tag, sha, observedAt, `tag.${source}.conflict`, `tag ${source} SHA conflicts with inventory`,
      { field: `${source}_sha`, after: conflictingSha },
      { action: 'moved', ...(workflowRunId ? { workflow_run_id: workflowRunId } : {}) })
    event.observation = { method: 'comparison', coverage: tagSource.coverage,
      read_method: workflowRunId ? 'GitHub REST GET workflow runs and tags' : 'loopback GET /api/releases and GitHub REST GET tags' }
    return this.#writeTransaction(() => {
      this.db.prepare(insertEvent + ' ON CONFLICT(event_id) DO NOTHING')
        .run(event_id, tagSource.source_id, tagSource.type, id, JSON.stringify({ ...event, event_id }))
      beforeCommit()
    })
  }

  hasReleaseTagMoved(tag) {
    const id = `github:tag:${tagRepository}:${tag}`
    return this.db.prepare(`
      SELECT 1 FROM events
      WHERE source_id = ? AND subject_id = ?
        AND ${releaseStatusEvent} AND ${releaseMoved}
      LIMIT 1
    `).get(tagSource.source_id, id) !== undefined
  }

  hasEvent(eventId) {
    return this.db.prepare('SELECT 1 FROM events WHERE event_id = ?').get(eventId) !== undefined
  }

  /**
   * Queries newly pushed, unmoved, undeployed release tags partitioned at the 7-day settlement window.
   */
  #releaseDeploymentCandidates(now, { dropped = false } = {}) {
    const nowMs = now instanceof Date ? now.getTime() : typeof now === 'number' ? now : Date.parse(now)
    const cutoffMs = nowMs - releaseDeploymentMaxAgeMs
    return this.db.prepare(`
      SELECT
        json_extract(e.fields, '$.tag') AS tag,
        json_extract(e.fields, '$.sha') AS sha,
        json_extract(ev.envelope, '$.observed_at') AS created_at
      FROM entities e
      JOIN events ev ON ev.event_id = json_extract(e.fields, '$.push_event_id')
      WHERE e.source_id = ?
        AND json_extract(e.fields, '$.missing') = 0
        AND json_extract(ev.envelope, '$.event_type') = 'tag.pushed'
        AND json_extract(ev.envelope, '$.evidence.action') = 'created'
        AND NOT EXISTS (
          SELECT 1 FROM events
          WHERE source_id = e.source_id AND subject_id = e.entity_id
            AND ${releaseStatusEvent}
            AND (json_extract(envelope, '$.event_type') = ? OR ${releaseMoved})
        )
    `).all(tagSource.source_id, releaseDeployedEventType)
      .filter(row => dropped ? Date.parse(row.created_at) <= cutoffMs : Date.parse(row.created_at) > cutoffMs)
      .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || compareReleaseVersions(a.tag, b.tag))
      .map(({ tag, sha, created_at }) => ({ tag, sha, createdAt: created_at }))
  }

  pendingReleaseDeployments(now) {
    const latestTag = this.latestReleaseTag()?.tag
    return this.#releaseDeploymentCandidates(now)
      .filter(entry => entry.tag !== latestTag || !this.hasReleaseTagConflict(`${entry.tag}/${entry.sha}`))
  }

  /**
   * Returns unsettled superseded newly pushed release tags whose 7-day observation window has expired.
   */
  droppedReleaseDeployments(now) {
    const latestTag = this.latestReleaseTag()?.tag
    return this.#releaseDeploymentCandidates(now, { dropped: true })
      .filter(entry => entry.tag !== latestTag)
  }

  recordReleaseDeployed({ tag, sha, outcome, workflows, observedAt }) {
    const id = `github:tag:${tagRepository}:${tag}`
    const event_id = releaseDeployedEventId(tagRepository, tag)
    const event = releaseTagEvent(
      id,
      tag,
      sha,
      observedAt,
      releaseDeployedEventType,
      'release deployed',
      { after: { repo: tagRepository, tag, sha, outcome, workflows } },
      { action: outcome },
    )
    event.observation = {
      method: 'snapshot-diff',
      read_method: 'GitHub REST GET workflow runs and tags',
      coverage: tagSource.coverage,
    }
    return this.#writeTransaction(() => {
      const result = this.db.prepare(insertEvent + ' ON CONFLICT(event_id) DO NOTHING')
        .run(event_id, tagSource.source_id, tagSource.type, id, JSON.stringify({ ...event, event_id }))
      return result.changes > 0
    })
  }

  nextReleaseTagEvidence(now) {
    return this.db.prepare(`
      SELECT entity_id AS subject, json_extract(fields, '$.tag') AS tag,
        json_extract(fields, '$.sha') AS sha, event_id, next_attempt_at
      FROM entities JOIN release_tag_evidence ON event_id = json_extract(fields, '$.push_event_id')
      WHERE source_id = ? AND json_extract(fields, '$.missing') = 0 AND next_attempt_at <= ?
      ORDER BY next_attempt_at, entity_id LIMIT 1
    `).get(tagSource.source_id, now)
  }

  recordReleaseTagEvidence(target, detail, observedAt, nextAttemptAt) {
    return this.#writeTransaction(() => {
      const current = this.db.prepare(`
        SELECT detail FROM release_tag_evidence JOIN entities
          ON event_id = json_extract(fields, '$.push_event_id')
        WHERE source_id = ? AND entity_id = ? AND event_id = ? AND next_attempt_at = ?
          AND json_extract(fields, '$.missing') = 0
      `).get(tagSource.source_id, target.subject, target.event_id, target.next_attempt_at)
      // An overlapping poll can move the tag while Releases is still reading.
      if (current) {
        const previous = JSON.parse(current.detail)
        const merged = Object.fromEntries(Object.entries({
          pulls: item => item.url,
          cards: item => JSON.stringify([item.pull, item.card_id]),
          runs: item => item.id,
        }).map(([name, identity]) => {
          const incoming = detail?.[name] ?? (name === 'runs' && previous.runs.coverage !== 'pending'
            ? { coverage: 'unknown', items: [] } : null)
          if (!incoming) return [name, previous[name]]
          const { availableLinks, ...group } = incoming
          if (group.coverage === 'complete') return [name, group]
          const retained = availableLinks ? previous[name].items.filter(item =>
            availableLinks.get(item.pull)?.some(link => link.card_id === item.card_id)) : previous[name].items
          const items = new Map(retained.map(item => [
            identity(item), name === 'runs' ? { ...item, freshness: 'last_known' } : item,
          ]))
          for (const item of group.items) items.set(identity(item), item)
          return [name, { ...group, items: [...items.values()] }]
        }))
        const updated = JSON.stringify(merged)
        if (updated !== current.detail) {
          const event_id = `event:${randomUUID()}`
          const event = releaseTagEvent(target.subject, target.tag, target.sha, observedAt,
            'tag.evidence.updated', 'tag evidence updated', { field: 'enrichment', after: merged },
            { push_event_id: target.event_id })
          this.db.prepare(insertEvent).run(event_id, tagSource.source_id, tagSource.type, target.subject, JSON.stringify({ ...event, event_id }))
        }
        this.db.prepare('UPDATE release_tag_evidence SET next_attempt_at = ?, detail = ? WHERE event_id = ?')
          .run(nextAttemptAt, updated, target.event_id)
      }
    })
  }

  recordProviderPoll(source, { startedAt, observedAt, generatedAt, entries, health, reason, counts }, diff, { inTransaction = false, previousBatchAt } = {}) {
    const runPoll = () => {
      const previous = this.db.prepare('SELECT last_attempt_at, last_generated_at, reason, counts FROM sources WHERE source_id = ?').get(source.source_id)
      if (!previous) throw new Error('observation source was not registered')
      let accepted = 0, inconsistent = 0
      if (observedAt >= startedAt && (!previous.last_attempt_at || startedAt >= previous.last_attempt_at) &&
          (previousBatchAt === undefined || previousBatchAt === previous.last_attempt_at)) {
        if (generatedAt && previous.last_generated_at && generatedAt < previous.last_generated_at) {
          entries = []
          generatedAt = null
          health = 'stale'
          reason = 'provider snapshot predates the last accepted generation'
          counts = { ...counts, observed: 0 }
        }
        const snapshot = entries.length ? randomUUID() : null
        const append = this.db.prepare(insertEvent + ' ON CONFLICT(event_id) DO NOTHING')
        const select = this.db.prepare('SELECT fields, snapshot_id, started_at FROM entities WHERE source_id = ? AND entity_id = ?')
        const save = this.db.prepare(`
          INSERT INTO entities (source_id, entity_id, last_seen_snapshot, snapshot_id, started_at, observed_at, fields, evidence)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(source_id, entity_id) DO UPDATE SET last_seen_snapshot = excluded.last_seen_snapshot,
            snapshot_id = excluded.snapshot_id, started_at = excluded.started_at, observed_at = excluded.observed_at,
            fields = excluded.fields, evidence = excluded.evidence
        `)
        for (const entry of entries) {
          const prior = select.get(source.source_id, entry.id)
          const result = diff(prior ? JSON.parse(prior.fields) : null, entry.fields,
            { snapshot, startedAt: entry.startedAt, entry })
          // A provider can recognize an older source revision after restart.
          if (result === null) continue
          const { changes, fields = entry.fields, stateObservation = entry.stateObservation } = result
          const related = changes.length && source.provider === 'github' && source.type === 'pr' ?
            this.linkedPulls(entry.evidence.source_reference.url).map(({ task_id }) => ({
              relation: 'linked-task', subject: { type: 'task', id: task_id },
            })) : entry.related
          accepted++
          for (const { previous = prior, event_id = `event:${randomUUID()}`, occurred_at, evidence = entry.evidence, ...difference } of changes) {
            const event = {
              schema: 'event-publisher.event.v1', event_id, ...difference,
              source: { provider: source.provider, source_id: source.source_id, mode: source.mode,
                ...(source.home_id ? { home_id: source.home_id } : {}) },
              subject: { type: source.type, id: entry.id },
              observed_at: entry.observedAt, occurred_at: occurred_at ?? entry.occurredAt ?? null,
              observation: {
                method: occurred_at || entry.occurredAt ? 'audit-record' : 'snapshot-diff', read_method: source.command, coverage: source.coverage,
                batch_id: snapshot, current_snapshot: snapshot,
                ...(previous ? { previous_snapshot: previous.snapshot_id } : {}),
                observed_between: { after: previous?.started_at ?? null, by: entry.observedAt },
              },
              related, evidence,
            }
            append.run(event_id, source.source_id, source.type, entry.id, JSON.stringify(event))
          }
          // Journal and relay see the same accepted observation, even after a restart.
          if (stateObservation) {
            if (entry.stateObservation.state !== null && stateObservation.state === null) inconsistent++
            appendState(append, source, { ...entry, stateObservation })
          }
          save.run(source.source_id, entry.id, snapshot, snapshot, entry.startedAt, entry.observedAt,
            JSON.stringify(fields), JSON.stringify(entry.evidence))
        }
        if (accepted < entries.length) {
          health = accepted ? 'partial' : 'stale'
          reason = 'some provider revisions predate their accepted snapshots'
          counts = { ...counts, observed: accepted, stale: entries.length - accepted }
        }
        if (inconsistent) {
          health = 'partial'
          reason = 'some current state was inconsistent with retained source evidence'
          counts = { ...counts, observed: counts.observed - inconsistent, inconsistent }
        }
        if (previousBatchAt !== undefined) {
          for (const [key, total] of Object.entries(JSON.parse(previous.counts))) {
            counts[key] = (counts[key] ?? 0) + total
          }
          reason ??= previous.reason
          health = counts.inconsistent || counts.observed && counts.unknown ? 'partial' : counts.unknown ? 'unavailable' : 'ok'
        }
        this.db.prepare(`
          UPDATE sources SET last_attempt_at = ?, health = ?, reason = ?, counts = ?,
            last_snapshot_id = COALESCE(?, last_snapshot_id), last_success_at = COALESCE(?, last_success_at),
            last_generated_at = COALESCE(?, last_generated_at)
          WHERE source_id = ?
        `).run(observedAt, health, reason, JSON.stringify(counts), accepted ? snapshot : null,
          accepted ? observedAt : null, generatedAt ?? null, source.source_id)
      } else health = 'stale'
      return health === 'ok' || health === 'unconnected'
    }
    return inTransaction ? runPoll() : this.#writeTransaction(runPoll)
  }

  recordWorkflowHealth(source, topic, observedAt, health, reason) {
    this.#writeTransaction(() => {
      this.db.prepare(`
        UPDATE sources SET health = ?, reason = ?, last_attempt_at = ?,
          last_success_at = COALESCE(?, last_success_at), last_generated_at = ?
        WHERE source_id = ?
      `).run(health, reason, observedAt, health === 'ok' ? observedAt : null, observedAt, source.source_id)
      appendState(this.db.prepare(insertEvent), source, {
        id: topic, observedAt, related: [], evidence: {},
        stateObservation: { topic, state: reason ? { health, reason } : { health },
          freshUntil: new Date(Date.parse(observedAt) + source.maxAgeMs).toISOString() },
      })
    })
  }

  workflowScan(sourceId, startedAt) {
    this.db.prepare('INSERT OR IGNORE INTO workflow_scans VALUES (?, ?, ?, 1)').run(sourceId, startedAt, startedAt)
    return this.db.prepare('SELECT since, started_at, page FROM workflow_scans WHERE source_id = ?').get(sourceId)
  }

  saveWorkflowScan(sourceId, startedAt, page) {
    this.db.prepare('UPDATE workflow_scans SET started_at = ?, page = ? WHERE source_id = ?').run(startedAt, page, sourceId)
  }

  queueWorkflowAttempts(sourceId, runId, throughAttempt) {
    this.db.prepare(`
      INSERT INTO workflow_attempt_ranges (source_id, run_id, through_attempt) VALUES (?, ?, ?)
      ON CONFLICT(source_id, run_id) DO UPDATE SET through_attempt = MAX(through_attempt, excluded.through_attempt)
    `).run(sourceId, runId, throughAttempt)
  }

  pendingWorkflowAttempts(sourceId, limit) {
    return this.db.prepare(`
      SELECT run_id, next_attempt FROM workflow_attempt_ranges
      WHERE source_id = ? AND next_attempt <= through_attempt
      ORDER BY checked_at, run_id LIMIT ?
    `).all(sourceId, limit)
  }

  updateWorkflowAttempt(sourceId, runId, attempt, checkedAt, resolved) {
    this.db.prepare(`
      UPDATE workflow_attempt_ranges SET next_attempt = next_attempt + ?, checked_at = ?
      WHERE source_id = ? AND run_id = ? AND next_attempt = ?
    `).run(Number(resolved), checkedAt, sourceId, runId, attempt)
  }

  completeWorkflowScan(sourceId, startedAt, page, checked, checkedAt) {
    this.#writeTransaction(() => {
      if (checked.length) {
        const update = this.db.prepare(`
          UPDATE workflow_attempt_ranges SET next_attempt = next_attempt + ?, checked_at = ?
          WHERE source_id = ? AND run_id = ? AND next_attempt = ?
        `)
        for (const { id, attempt, resolved } of checked) {
          update.run(Number(resolved), checkedAt, sourceId, id, attempt)
        }
      }
      this.db.prepare('UPDATE workflow_scans SET started_at = ?, page = ? WHERE source_id = ?').run(startedAt, page, sourceId)
    })
  }

  providerWatermark(sourceId) {
    return this.db.prepare('SELECT last_generated_at FROM sources WHERE source_id = ?').get(sourceId)?.last_generated_at
  }

  providerFields(sourceId, entityId) {
    const row = this.db.prepare('SELECT fields FROM entities WHERE source_id = ? AND entity_id = ?').get(sourceId, entityId)
    return row?.fields ? JSON.parse(row.fields) : null
  }

  recentTerminalWorkers(sourceId, after, through) {
    return this.db.prepare(`
      SELECT fields, json_extract(evidence, '$.source_reference') AS reference
      FROM entities WHERE source_id = ? AND (
        (json_extract(fields, '$.terminalOutcome.at') > ?
          AND json_extract(fields, '$.terminalOutcome.at') <= ?)
        OR (json_extract(fields, '$.terminalOutcome') IS NULL
          AND json_extract(fields, '$.terminalRevision') > ?)
      )
    `).all(sourceId, after, through, after)
      .map(({ reference, fields }) => ({ reference: JSON.parse(reference), previous: JSON.parse(fields) }))
  }

  providerFact(sourceId, eventId) {
    const row = this.db.prepare('SELECT envelope FROM events WHERE event_id = ? AND source_id = ?').get(eventId, sourceId)
    return row ? JSON.parse(row.envelope) : null
  }

  providerEvidence(sourceId, entityId) {
    const row = this.db.prepare('SELECT evidence FROM entities WHERE source_id = ? AND entity_id = ?').get(sourceId, entityId)
    return row?.evidence ? JSON.parse(row.evidence) : null
  }

  recordAttempt(observation) {
    return this.recordAttempts([observation])[0]
  }

  recordAttempts(observations) {
    const sorted = observations.map(observation => observation.entries
      ? { ...observation, entries: [...observation.entries].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0) }
      : observation)
    return this.#writeTransaction(() => {
      const batchIds = { task: randomUUID(), fleet: randomUUID() }
      const selectFleet = this.db.prepare('SELECT * FROM fleet_windows WHERE home_id = ?')
      const priorFleetWindows = new Map(sorted.filter(({ source }) => source.type === 'worker')
        .map(({ source }) => [source.home_id, selectFleet.get(source.home_id)]))
      return sorted.map(observation =>
        this.#recordAttempt(observation, batchIds, selectFleet, priorFleetWindows.get(observation.source.home_id)))
    })
  }

  #recordAttempt(observation, batchIds, selectFleet, priorFleetWindow) {
    const { source, started_at, observed_at, entries, generated_at } = observation
    let batchObservedAt = observed_at
    const previous = this.db.prepare('SELECT * FROM sources WHERE source_id = ?').get(source.source_id)
    // Registration is separate so the tail can show pending sources even if
    // they have never completed a read.
    if (!previous) throw new Error('observation source was not registered')
    let written = 0
    let complete = false
    const overlapsAcceptedWindow = started_at < (previous.last_success_at ?? '')
    let { health, reason = null, counts = null } = observation
    let snapshotId = null
    const fleetWindow = selectFleet.get(source.home_id)
    const pr = source.type === 'task' ? observation.pullRequests : null
    const worker = pr && this.db.prepare(`
      SELECT last_success_at, last_generated_at
      FROM sources WHERE source_id = ?
    `).get(entityId('home', source.home_id, 'worker'))
    const fresh = pr && pr.observed_at >= pr.started_at &&
      pr.started_at >= (worker?.last_success_at ?? '') &&
      freshFleet(pr, fleetWindow, previous.last_generated_at) &&
      pr.generated_at > (worker?.last_generated_at ?? '')
    const backlogAbsent = fresh && pr.backlogAbsent
    if (backlogAbsent) counts = { ...counts, fleet_backlog_absent: 1 }
    let acceptedFleet = backlogAbsent ? pr : null
    if (observed_at < started_at) {
      health = 'stale'
      reason = 'read ended before it started'
      batchObservedAt = previous.last_attempt_at
    } else if (entries && overlapsAcceptedWindow) {
      health = 'stale'
      reason = 'read overlaps the accepted collection window'
    } else if (entries && generated_at && !freshFleet(observation, fleetWindow, previous.last_generated_at, true)) {
      health = 'stale'
      reason = 'fleet watermark did not advance'
    } else if (entries && (health === 'ok' ||
      (source.type === 'worker' && health === 'partial' && observation.inventory_complete))) {
      snapshotId = randomUUID()
      if (generated_at) acceptedFleet = observation
      if (source.type === 'task') {
        const canJoinLinks = fresh && pr.started_at >= observed_at
        const projected = withPullRequests(entries, canJoinLinks ? pr.links : null)
        const pr_links_unobserved = projected.filter(entry => entry.evidence.pr_link_coverage === 'unobserved').length
        if (pr_links_unobserved) counts = { ...counts, pr_links_unobserved }
        if (canJoinLinks && pr_links_unobserved < entries.length) acceptedFleet = pr
        observation = { ...observation, entries: projected }
      }
      const previousWorkerStartedAt = source.type === 'worker'
        ? [fleetWindow, priorFleetWindow].find(window => window &&
          window.observed_at === previous.last_success_at && window.generated_at === previous.last_generated_at)?.started_at
        : null
      written = this.recordEntries(observation, previous, snapshotId, batchIds, previousWorkerStartedAt)
      complete = health === 'ok' && !counts?.pr_links_unobserved && !counts?.fleet_backlog_absent
    }
    if (acceptedFleet) {
      this.db.prepare(`
        INSERT INTO fleet_windows (home_id, started_at, observed_at, generated_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(home_id) DO UPDATE SET started_at = excluded.started_at,
          observed_at = excluded.observed_at, generated_at = excluded.generated_at
      `).run(source.home_id, acceptedFleet.started_at, acceptedFleet.observed_at, acceptedFleet.generated_at)
    }
    this.db.prepare(`
      UPDATE sources SET last_attempt_at = ?, health = ?, reason = ?,
        counts = ?, last_snapshot_id = COALESCE(?, last_snapshot_id),
        last_success_at = COALESCE(?, last_success_at),
        last_generated_at = COALESCE(?, last_generated_at)
      WHERE source_id = ?
    `).run(batchObservedAt, health, reason, JSON.stringify(counts),
      snapshotId, snapshotId ? batchObservedAt : null,
      acceptedFleet?.generated_at ?? null, source.source_id)
    return { written, complete }
  }

  recordEntries(observation, previous, snapshotId, batchIds, previousWorkerStartedAt) {
    const previousSnapshot = previous.last_snapshot_id
    const { source, started_at, observed_at } = observation
    const isWorker = source.type === 'worker'
    const previousCounts = isWorker ? JSON.parse(previous.counts) : null
    const priorInventoryEstablishesAbsence = previous.last_attempt_at === previous.last_success_at &&
      previousCounts?.secondmate_without_generation === 0 &&
      (previous.health === 'ok' || (previous.health === 'partial' && previousCounts.current_state_unavailable > 0))
    const priorWorkerAbsence = {
      snapshot: priorInventoryEstablishesAbsence ? previousSnapshot : null,
      startedAt: priorInventoryEstablishesAbsence ? previousWorkerStartedAt : null,
    }
    const select = this.db.prepare('SELECT * FROM entities WHERE source_id = ? AND entity_id = ?')
    const save = this.db.prepare(`
      INSERT INTO entities (source_id, entity_id, last_seen_snapshot, snapshot_id, started_at, observed_at, fields, evidence)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source_id, entity_id) DO UPDATE SET last_seen_snapshot = excluded.last_seen_snapshot,
        snapshot_id = COALESCE(excluded.snapshot_id, snapshot_id),
        started_at = COALESCE(excluded.started_at, started_at),
        observed_at = COALESCE(excluded.observed_at, observed_at),
        fields = COALESCE(excluded.fields, fields), evidence = COALESCE(excluded.evidence, evidence)
    `)
    const append = this.db.prepare(insertEvent)
    const saveWorker = isWorker ? this.db.prepare(`
      INSERT INTO worker_samples (source_id, entity_id, snapshot_id, observed_at, current_state, reason, evidence)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source_id, entity_id) DO UPDATE SET snapshot_id = excluded.snapshot_id,
        observed_at = excluded.observed_at, current_state = excluded.current_state,
        reason = excluded.reason, evidence = excluded.evidence
    `) : null
    const selectWorker = isWorker ? this.db.prepare(`
      SELECT snapshot_id, evidence FROM worker_samples WHERE source_id = ? AND entity_id = ?
    `) : null
    let count = 0
    const publish = (entry, difference, context) => {
      const pullRequestChange = difference.change.field === 'pull_requests'
      const taskObserved = difference.event_type === 'task.observed'
      const eventObservedAt = pullRequestChange ? observation.pullRequests.observed_at : observed_at
      const { evidence } = entry
      const previousEvidence = context.evidence
      const { snapshot = previousSnapshot } = context
      const envelope = {
        schema: 'event-publisher.event.v1',
        event_id: `event:${randomUUID()}`,
        ...difference,
        source: { provider: 'firstmate', source_id: source.source_id, home_id: source.home_id, mode: source.mode },
        subject: { type: source.type, id: entry.id },
        observed_at: eventObservedAt,
        occurred_at: null,
        observation: {
          method: 'snapshot-diff',
          read_method: pullRequestChange ? 'fleet-snapshot' : observation.method ?? 'fleet-snapshot',
          coverage: source.coverage,
          batch_id: pullRequestChange || isWorker ? batchIds.fleet : batchIds.task,
          ...(snapshot === null ? {} : { previous_snapshot: snapshot }),
          current_snapshot: snapshotId,
          observed_between: { after: context.startedAt ?? null, by: eventObservedAt },
        },
        related: relatedFor(entry),
        evidence: {
          source_reference: { interface: pullRequestChange ? fleetCommand : source.command, task_id: evidence.task_id,
            ...(evidence.spawn_gen ? { spawn_gen: evidence.spawn_gen } : {}) },
          state_source: pullRequestChange ? prLinkSource : evidence.state_source,
          ...(previousEvidence ? { previous_state_source: pullRequestChange ? prLinkSource : previousEvidence.state_source } : {}),
          ...(!taskObserved && evidence.pr_link_coverage ? { pr_link_coverage: evidence.pr_link_coverage } : {}),
          ...(!taskObserved && evidence.pr_link_source ? { pr_link_source: evidence.pr_link_source } : {}),
          ...(isWorker ? { historical_last_event: evidence.historical_last_event } : {}),
          confidence_basis: context.basis,
        },
      }
      append.run(envelope.event_id, source.source_id, source.type, entry.id, JSON.stringify(envelope))
      count++
    }
    const entries = observation.entries
    const selectTaskRelation = isWorker ? this.db.prepare(`
      SELECT 1 FROM entities e JOIN sources s USING (source_id)
      WHERE e.source_id = ? AND e.entity_id = ? AND e.last_seen_snapshot = s.last_snapshot_id
        AND s.health = 'ok' AND json_extract(s.description, '$.mode') = ?
        AND s.last_success_at <= ?
    `) : null
    const taskSource = isWorker ? entityId('home', source.home_id, 'task') : null
    const relatedFor = entry => {
      if (!isWorker) return entry.related
      const taskId = entityId('task', source.home_id, entry.evidence.task_id)
      const task = selectTaskRelation.get(taskSource, taskId, source.mode, started_at)
      return task ? [{ relation: 'executes', subject: { type: 'task', id: taskId } }] : []
    }
    for (const entry of entries) {
      const prior = select.get(source.source_id, entry.id)
      const sample = selectWorker?.get(source.source_id, entry.id)
      const before = prior?.fields ? JSON.parse(prior.fields) : null
      const fields = entry.fields ? JSON.stringify({ ...before, ...entry.fields }) : null
      const previousEvidence = prior?.evidence ? JSON.parse(prior.evidence) : null
      const rebaselinePullRequests = !isWorker && before && Object.hasOwn(entry.fields, 'pull_requests') &&
        (previous.health !== 'ok' || previous.last_attempt_at !== previous.last_success_at ||
          prior.last_seen_snapshot !== previousSnapshot || !Object.hasOwn(before, 'pull_requests') ||
          previousEvidence?.pr_link_source !== prLinkSource)
      const evidence = {
        ...entry.evidence,
        ...(rebaselinePullRequests ? { pr_link_coverage: 'rebaselined' } : {}),
      }
      if (previousSnapshot) {
        const context = {
          snapshot: prior?.snapshot_id ?? prior?.last_seen_snapshot,
          startedAt: prior?.started_at,
          evidence: previousEvidence,
          basis: before ? 'field differs across verified observations' : 'first seen after the initial inventory',
        }
        if (isWorker && !prior) {
          const { current_state, reason } = entry.sample
          publish(entry, {
            event_type: 'worker.observed',
            change: { after: { current_state, ...(reason ? { reason } : {}) } },
          }, { ...priorWorkerAbsence, basis: context.basis })
        }
        if (isWorker && prior && (sample?.snapshot_id ?? prior.last_seen_snapshot) !== previousSnapshot) {
          publish(entry, {
            event_type: 'worker.inventory.entered',
            change: { field: 'inventory_membership', before: 'absent', after: 'present' },
          }, { ...priorWorkerAbsence, basis: 'present after absence from the accepted worker inventory' })
        }
        if ((!isWorker || prior) && fields && fields !== prior?.fields) {
          let previousFields = before
          if (isWorker && !before) {
            previousFields = { current_state: 'unknown' }
            context.evidence = sample ? JSON.parse(sample.evidence) : null
            context.startedAt = context.evidence?.started_at ??
              (prior.last_seen_snapshot === previousSnapshot ? previousWorkerStartedAt : null)
            context.basis = 'first verified state after an unknown sample'
          }
          for (const difference of eventChanges(source.type, previousFields, entry.fields)) {
            if (difference.change.field === 'pull_requests' && rebaselinePullRequests) continue
            publish({ ...entry, evidence }, difference, context)
          }
        }
      }
      // Keep membership samples even when the state cannot be verified.
      saveWorker?.run(source.source_id, entry.id, snapshotId, observed_at,
        entry.sample.current_state, entry.sample.reason, JSON.stringify({ ...evidence, started_at }))
      save.run(source.source_id, entry.id, snapshotId, fields ? snapshotId : null,
        fields ? started_at : null, fields ? observed_at : null, fields,
        fields ? JSON.stringify(evidence) : null)
    }
    if (isWorker && previousSnapshot) {
      const unresolved = new Set(observation.unresolved_task_ids)
      const retainMembership = this.db.prepare(`
        UPDATE worker_samples SET snapshot_id = ? WHERE source_id = ? AND entity_id = ?
      `)
      const departed = this.db.prepare(`
        SELECT w.entity_id, w.evidence, e.last_seen_snapshot
        FROM worker_samples w JOIN entities e USING (source_id, entity_id)
        WHERE w.source_id = ? AND w.snapshot_id = ? ORDER BY w.entity_id
      `).all(source.source_id, previousSnapshot)
      for (const sample of departed) {
        const evidence = JSON.parse(sample.evidence)
        if (unresolved.has(evidence.task_id)) {
          retainMembership.run(snapshotId, source.source_id, sample.entity_id)
          continue
        }
        publish({ id: sample.entity_id, evidence: { ...evidence, state_source: null, historical_last_event: null } }, {
          event_type: 'worker.inventory.left',
          change: { field: 'inventory_membership', before: 'present', after: 'absent' },
        }, { snapshot: sample.last_seen_snapshot, startedAt: evidence.started_at ??
            (sample.last_seen_snapshot === previousSnapshot ? previousWorkerStartedAt : null),
          evidence, basis: 'absent from the next accepted worker inventory' })
      }
    }
    return count
  }

  relationships(source, entry, startedAt) {
    if (source.type !== 'worker') return entry.related
    const taskSource = entityId('home', source.home_id, 'task')
    const taskId = entityId('task', source.home_id, entry.evidence.task_id)
    const task = this.db.prepare(`
      SELECT 1 FROM entities e JOIN sources s USING (source_id)
      WHERE e.source_id = ? AND e.entity_id = ? AND e.last_seen_snapshot = s.last_snapshot_id
        AND s.health = 'ok' AND json_extract(s.description, '$.mode') = ?
        AND s.last_success_at <= ?
    `).get(taskSource, taskId, source.mode, startedAt)
    return task ? [{ relation: 'executes', subject: { type: 'task', id: taskId } }] : []
  }

  sources() {
    return this.db.prepare(`
      SELECT description, counts, last_attempt_at, last_snapshot_id, last_success_at,
        last_generated_at, health, reason
      FROM sources ORDER BY source_id
    `).all().map(row => {
      const { description, counts: rawCounts, ...health } = row
      const { configured = 1, ...source } = JSON.parse(description)
      if (!configured) return { ...source, ...health, health: 'deconfigured', reason: null, counts: null }
      const counts = rawCounts ? JSON.parse(rawCounts) : null
      if (health.health === 'ok' && counts?.fleet_backlog_absent) {
        return { ...source, ...health, health: 'partial', reason: 'fleet snapshot backlog absent', counts }
      }
      return { ...source, ...health, counts }
    })
  }

  tail() {
    return this.db.prepare('SELECT COALESCE(MAX(sequence), 0) AS n FROM events').get().n
  }

  registerRelay({ name, stream }) {
    try {
      const existing = this.db.prepare('SELECT stream, sequence FROM jetstream_relays WHERE name = ?').get(name)
      if (existing) {
        if (existing.stream !== stream) {
          throw new JournalConfigurationError('use a distinct relay name when changing the destination stream')
        }
        return existing.sequence
      }
      this.db.prepare(`
        INSERT INTO jetstream_relays (name, stream, sequence) VALUES (?, ?, 0)
        ON CONFLICT(name) DO NOTHING
      `).run(name, stream)
      const row = this.db.prepare('SELECT stream, sequence FROM jetstream_relays WHERE name = ?').get(name)
      if (row.stream !== stream) {
        throw new JournalConfigurationError('use a distinct relay name when changing the destination stream')
      }
      return row.sequence
    } catch (error) {
      if (error instanceof JournalConfigurationError) throw error
      if (isJournalBusyError(error)) throw new JournalBusyError(error)
      throw new RelayCheckpointError(`JetStream relay ${name} could not initialize or reload checkpoint`, { cause: error })
    }
  }

  dueNotices(name, settings, now) {
    const first = this.db.prepare('SELECT due, route FROM card_notices WHERE destination=? AND batch IS NULL ORDER BY due LIMIT 1').get(name)
    if (first && (first.due <= now || !recipientNames(settings, first.route, now))) {
      this.#writeTransaction(() => prepareNotices(this.db, name, route => recipientNames(settings, route, now), now))
    }
    return this.db.prepare('SELECT id, route, body FROM card_notices WHERE destination=? AND body IS NOT NULL').all(name)
  }

  acknowledgeNotice(id) {
    this.db.prepare('DELETE FROM card_notices WHERE batch=?').run(id)
  }

  updateRelay(name, sequence, health, reason = null, ackAt = null, accounting = null) {
    const now = new Date().toISOString()
    const items = Array.isArray(accounting) ? accounting : accounting?.sourceId ? [{ ...accounting, sequence }] : []
    const bySource = new Map()
    for (const item of items) {
      if (!item?.sourceId) continue
      const prev = bySource.get(item.sourceId) ?? {
        minSeq: item.sequence ?? sequence,
        maxSeq: item.sequence ?? sequence,
        forwarded: 0,
        notSelected: 0,
        restricted: 0,
      }
      const seq = item.sequence ?? sequence
      prev.minSeq = Math.min(prev.minSeq, seq)
      prev.maxSeq = Math.max(prev.maxSeq, seq)
      if (item.outcome === 'forwarded') prev.forwarded++
      else if (item.outcome === 'not_selected') prev.notSelected++
      else if (item.outcome === 'restricted') prev.restricted++
      bySource.set(item.sourceId, prev)
    }
    try {
      this.#writeTransaction(() => {
        for (const item of items) {
          if (item.held) holdNotice(this.db, item.id, name, item.route, item.held, item.now)
        }
        this.db.prepare(`
          UPDATE jetstream_relays
          SET sequence = MAX(sequence, ?), health = ?, reason = ?,
              last_ack_at = COALESCE(?, last_ack_at), updated_at = ?
          WHERE name = ?
        `).run(sequence, health, reason, ackAt, now, name)
        if (bySource.size > 0) {
          const upsert = this.db.prepare(`
            INSERT INTO jetstream_relay_source_accounting (
              relay_name, source_id, from_position, journal_position, forwarded, not_selected, restricted, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(relay_name, source_id) DO UPDATE SET
              journal_position = MAX(journal_position, excluded.journal_position),
              forwarded = forwarded + CASE WHEN excluded.journal_position > jetstream_relay_source_accounting.journal_position THEN excluded.forwarded ELSE 0 END,
              not_selected = not_selected + CASE WHEN excluded.journal_position > jetstream_relay_source_accounting.journal_position THEN excluded.not_selected ELSE 0 END,
              restricted = restricted + CASE WHEN excluded.journal_position > jetstream_relay_source_accounting.journal_position THEN excluded.restricted ELSE 0 END,
              updated_at = excluded.updated_at
          `)
          for (const [sourceId, stats] of bySource) {
            upsert.run(name, sourceId, Math.max(0, stats.minSeq - 1), stats.maxSeq,
              stats.forwarded, stats.notSelected, stats.restricted, now)
          }
        }
      })
    } catch (error) {
      if (isJournalBusyError(error)) throw new JournalBusyError(error)
      throw new RelayCheckpointError(`JetStream relay ${name} could not save checkpoint at journal #${sequence} (state ${health})`, { cause: error })
    }
  }

  relaySourceAccounting(relayName) {
    const present = this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'jetstream_relay_source_accounting'").get()
    if (!present) return []
    return this.db.prepare(`
      SELECT source_id, from_position, journal_position, forwarded, not_selected, restricted, updated_at
      FROM jetstream_relay_source_accounting
      WHERE relay_name = ?
      ORDER BY source_id
    `).all(relayName)
  }

  eventCountsBySource(throughSequence = Number.MAX_SAFE_INTEGER, fromSequence = 0) {
    return this.db.prepare(`
      SELECT source_id, COUNT(*) AS n FROM events
      WHERE sequence > ? AND sequence <= ? GROUP BY source_id
    `).all(fromSequence, throughSequence)
  }

  totalEventCount(throughSequence = Number.MAX_SAFE_INTEGER, fromSequence = 0) {
    return this.db.prepare('SELECT COUNT(*) AS n FROM events WHERE sequence > ? AND sequence <= ?')
      .get(fromSequence, throughSequence).n
  }

  relayStatus() {
    const present = this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'jetstream_relays'").get()
    return present ? this.db.prepare('SELECT * FROM jetstream_relays ORDER BY name').all() : []
  }

  registerSubscriber({ name, stream, flavor, destination }) {
    const route = flavor === 'mate' ? destination.home : destination.url.origin + destination.url.pathname
    const fingerprint = createHash('sha256').update(JSON.stringify([flavor, route])).digest('hex')
    try {
      const existing = this.db.prepare('SELECT stream, destination_fingerprint FROM jetstream_subscribers WHERE name = ?').get(name)
      if (existing) {
        if (existing.stream !== stream || existing.destination_fingerprint !== fingerprint) {
          throw new JournalConfigurationError('subscriber stream or destination does not match its journal registration; use a distinct subscriber name and durable')
        }
        return
      }
      this.db.prepare(`
        INSERT INTO jetstream_subscribers (name, stream, flavor, destination_fingerprint) VALUES (?, ?, ?, ?)
        ON CONFLICT(name) DO NOTHING
      `).run(name, stream, flavor, fingerprint)
      const previous = this.db.prepare('SELECT stream, destination_fingerprint FROM jetstream_subscribers WHERE name = ?').get(name)
      if (previous.stream !== stream || previous.destination_fingerprint !== fingerprint) {
        throw new JournalConfigurationError('subscriber stream or destination does not match its journal registration; use a distinct subscriber name and durable')
      }
    } catch (error) {
      if (error instanceof JournalConfigurationError) throw error
      if (isJournalBusyError(error)) throw new JournalBusyError(error)
      throw new SubscriberJournalError(`JetStream subscriber ${name} could not initialize its journal`, { cause: error })
    }
  }

  updateSubscriber(name, health, reason = null, { sequence = null, requestId = null, receiptId = null } = {}) {
    try {
      this.db.prepare(`
        UPDATE jetstream_subscribers
        SET health = ?, updated_at = ?,
            reason = CASE WHEN failure_sequence IS NULL OR failure_sequence = :sequence THEN :reason ELSE reason END,
            failure_sequence = CASE WHEN failure_sequence IS NULL OR failure_sequence = :sequence
                                    THEN CASE WHEN :reason IS NOT NULL THEN :sequence END ELSE failure_sequence END,
            request_id = CASE WHEN :sequence IS NOT NULL AND (failure_sequence IS NULL OR failure_sequence = :sequence)
                              THEN :requestId ELSE request_id END,
            receipt_id = CASE WHEN :sequence IS NOT NULL AND (failure_sequence IS NULL OR failure_sequence = :sequence)
                              THEN :receiptId ELSE receipt_id END
        WHERE name = ?
      `).run({ sequence, reason, requestId, receiptId }, health, new Date().toISOString(), name)
    } catch (error) {
      if (isJournalBusyError(error)) throw new JournalBusyError(error)
      throw new SubscriberJournalError(`JetStream subscriber ${name} could not save its delivery status`, { cause: error })
    }
  }

  subscriberReceipt(name, requestId) {
    try {
      return this.db.prepare(`
        SELECT receipt_id FROM jetstream_subscriber_receipts WHERE name = ? AND request_id = ?
      `).get(name, requestId)?.receipt_id
    } catch (error) {
      if (isJournalBusyError(error)) throw new JournalBusyError(error)
      throw new SubscriberJournalError(`JetStream subscriber ${name} could not read receipt ${requestId}`, { cause: error })
    }
  }

  subscriberWaitAttempt(name, requestId, routeKey) {
    try {
      return this.db.prepare(`
        INSERT INTO jetstream_subscriber_wait_attempts (name, request_id, route_key, epoch)
        VALUES (?, ?, ?, ?) ON CONFLICT(name, request_id, route_key) DO UPDATE
        SET sequence = sequence + (started = 0)
        RETURNING epoch, sequence, started
      `).get(name, requestId, routeKey, randomUUID())
    } catch (error) {
      if (isJournalBusyError(error)) throw new JournalBusyError(error)
      throw new SubscriberJournalError(`JetStream subscriber ${name} could not prepare work wake ${requestId}`, { cause: error })
    }
  }

  startSubscriberWaitAttempt(name, requestId, routeKey, { epoch, sequence }) {
    try {
      // A concurrent redelivery can supersede an unstarted reservation. Only
      // its current owner can mark this binding before calling the inbox.
      return this.db.prepare(`
        UPDATE jetstream_subscriber_wait_attempts SET started = 1
        WHERE name = ? AND request_id = ? AND route_key = ? AND epoch = ? AND sequence = ?
      `).run(name, requestId, routeKey, epoch, sequence).changes !== 0
    } catch (error) {
      if (isJournalBusyError(error)) throw new JournalBusyError(error)
      throw new SubscriberJournalError(`JetStream subscriber ${name} could not record work wake ${requestId} start`, { cause: error })
    }
  }

  recordSubscriberReceipt(name, requestId, eventId, receiptId) {
    try {
      this.db.prepare(`
        INSERT INTO jetstream_subscriber_receipts (name, request_id, event_id, receipt_id, delivered_at)
        VALUES (?, ?, ?, ?, ?) ON CONFLICT(name, request_id) DO NOTHING
      `).run(name, requestId, eventId, receiptId, new Date().toISOString())
    } catch (error) {
      if (isJournalBusyError(error)) throw new JournalBusyError(error)
      throw new SubscriberJournalError(`JetStream subscriber ${name} could not save receipt ${requestId}`, { cause: error })
    }
  }

  subscriberStatus() {
    const present = this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'jetstream_subscribers'").get()
    return present ? this.db.prepare('SELECT * FROM jetstream_subscribers ORDER BY name').all() : []
  }

  inspect(id) {
    return readEvent(this.db.prepare('SELECT sequence, envelope FROM events WHERE event_id = ?').get(id))
  }

  cursorBeforeLast(through, count, { type, entity, provider }) {
    const row = this.db.prepare(`
      SELECT sequence FROM events
      WHERE sequence <= ?
        AND (? IS NULL OR subject_type = ?)
        AND (? IS NULL OR subject_id = ?)
        AND (? IS NULL OR source_id GLOB ?)
      ORDER BY sequence DESC LIMIT 1 OFFSET ?
    `).get(through, type ?? null, type ?? null, entity ?? null, entity ?? null,
      provider ?? null, provider ? `${provider}:*` : null, count - 1)
    return row ? row.sequence - 1 : 0
  }

  latestLiveStateSequence(topic) {
    return this.db.prepare(`
      SELECT sequence FROM events
      WHERE json_extract(envelope, '$.stateObservation.topic') IS NOT NULL
        AND json_extract(envelope, '$.source.mode') IS NOT 'fixture'
        AND json_extract(envelope, '$.stateObservation.topic') = ?
      ORDER BY sequence DESC LIMIT 1
    `).get(topic)?.sequence
  }

  events({ after = 0, through = Number.MAX_SAFE_INTEGER, limit = 100, type, entity, provider } = {}) {
    const rows = this.db.prepare(`
      SELECT sequence, envelope FROM events
      WHERE sequence > ? AND sequence <= ?
        AND (? IS NULL OR subject_type = ?)
        AND (? IS NULL OR subject_id = ?)
        AND (? IS NULL OR source_id GLOB ?)
      ORDER BY sequence LIMIT ?
    `).all(after, through, type ?? null, type ?? null, entity ?? null, entity ?? null,
      provider ?? null, provider ? `${provider}:*` : null, limit)
    return rows.map(readEvent)
  }

  publishManualState({
    topic,
    field,
    value,
    reason,
    operationId,
    requestSignature,
    operator,
    interfaceName,
    ttlSeconds,
    observedAt,
    freshUntil,
  }) {
    const source = manualStateSource()
    return this.#writeTransaction(() => {
      const existing = this.db.prepare('SELECT request_signature, receipt FROM manual_state_operations WHERE operation_id = ?').get(operationId)
      if (existing) {
        if (existing.request_signature !== requestSignature) {
          throw new ManualStateConflictError(`operation_id "${operationId}" was already used for a different manual state publication`)
        }
        return JSON.parse(existing.receipt)
      }
      this.register(source)
      const priorRow = this.db.prepare('SELECT fields FROM entities WHERE source_id = ? AND entity_id = ?').get(source.source_id, topic)
      const prior = priorRow?.fields ? JSON.parse(priorRow.fields) : null
      const revision = (prior?.revision ?? 0) + 1
      const supersedesEventId = prior?.last_event_id ?? null
      const priorField = Object.hasOwn(prior?.fields ?? {}, field) ? prior.fields[field] : null
      const event_id = manualStateEventId(source.source_id, topic, field, revision, operationId)
      const evidence = {
        source_reference: {
          interface: interfaceName === 'mcp' ? 'mcp publish_state' : 'events publish-state',
          operator,
          operation_id: operationId,
          reason,
          field,
          value,
          revision,
          ttl_seconds: ttlSeconds,
          ...(supersedesEventId ? { supersedes_event_id: supersedesEventId } : {}),
        },
        confidence_basis: 'authorized operator manual state publication',
      }
      const stateObservation = {
        schema: 'tinstar.state.v1',
        kind: 'state',
        event_id,
        topic,
        source_id: source.source_id,
        observed_at: observedAt,
        fresh_until: freshUntil,
        revision,
        state: { [field]: value },
        subject: { type: source.type, id: topic },
        evidence,
      }
      const event = {
        schema: 'event-publisher.event.v1',
        event_id,
        event_type: `${source.type}.state.observed`,
        source: { provider: source.provider, source_id: source.source_id, mode: source.mode },
        subject: stateObservation.subject,
        observed_at: observedAt,
        occurred_at: observedAt,
        observation: { method: 'manual', read_method: interfaceName, coverage: source.coverage },
        related: [],
        change: {
          field,
          ...(priorField?.event_id === supersedesEventId ? { before: priorField.value } : {}),
          after: value,
        },
        evidence,
        stateObservation,
      }
      const { lastInsertRowid: sequence } = this.db.prepare(insertEvent)
        .run(event_id, source.source_id, source.type, topic, JSON.stringify(event))
      const receipt = {
        schema: manualStateReceiptSchema,
        event_id,
        sequence: Number(sequence),
        operation_id: operationId,
        subject: topic,
        topic,
        field,
        value,
        revision,
        operator,
        interface: interfaceName,
        reason,
        observed_at: observedAt,
        fresh_until: freshUntil,
        ttl_seconds: ttlSeconds,
        ...(supersedesEventId ? { supersedes_event_id: supersedesEventId } : {}),
      }
      const nextFields = {
        revision,
        last_event_id: event_id,
        fields: {
          [field]: {
            value,
            revision,
            event_id,
            operator,
            interface: interfaceName,
            reason,
            observed_at: observedAt,
            fresh_until: freshUntil,
            ttl_seconds: ttlSeconds,
            sequence: Number(sequence),
            operation_id: operationId,
            ...(supersedesEventId ? { supersedes_event_id: supersedesEventId } : {}),
          },
        },
      }
      this.db.prepare(`
        INSERT INTO entities (source_id, entity_id, last_seen_snapshot, snapshot_id, started_at, observed_at, fields, evidence)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(source_id, entity_id) DO UPDATE SET
          last_seen_snapshot = excluded.last_seen_snapshot, snapshot_id = excluded.snapshot_id,
          started_at = excluded.started_at, observed_at = excluded.observed_at,
          fields = excluded.fields, evidence = excluded.evidence
      `).run(source.source_id, topic, event_id, event_id, observedAt, observedAt, JSON.stringify(nextFields), JSON.stringify(evidence))
      this.db.prepare('INSERT INTO manual_state_operations (operation_id, request_signature, event_id, receipt) VALUES (?, ?, ?, ?)')
        .run(operationId, requestSignature, event_id, JSON.stringify(receipt))
      this.db.prepare(`
        UPDATE sources SET last_attempt_at = ?, last_success_at = ?, health = 'ok', reason = NULL
        WHERE source_id = ?
      `).run(observedAt, observedAt, source.source_id)
      return receipt
    })
  }

  manualStateReceipt(eventId) {
    const present = this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'manual_state_operations'").get()
    if (!present) return null
    const row = this.db.prepare('SELECT receipt FROM manual_state_operations WHERE event_id = ?').get(eventId)
    if (!row) return null
    const receipt = JSON.parse(row.receipt)
    const current = this.providerFields(manualStateSourceId, receipt.topic)
    return { receipt, currentEventId: current?.last_event_id ?? null }
  }
}
