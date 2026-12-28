import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, closeSync, mkdirSync, openSync, readFile as readDescriptor } from 'node:fs'
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { z } from 'zod'
import { getConfigRoot } from '../configRoot'
import { redactJiraText } from '../reconciliation/workReadback'
import { snipVersionId } from '../../shared/snipVersion'
import { preparedClip } from './prepared'
import type { TinsnipsStore } from './store'

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')
export const sha = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex')
export const asset = z.object({ role: z.string(), hash: z.string().regex(/^[a-f0-9]{64}$/), restricted: z.boolean().default(true) })
export const recordSchema = z.object({
  schema: z.literal(1), id: z.string().min(1), card: z.string().min(1), group: z.string().optional(),
  kind: z.enum(['attempt', 'event']), stage: z.string().min(1), parent: z.string().nullable().default(null),
  version: z.string().default('unknown'), at: z.string().datetime({ offset: true }), end: z.string().optional(),
  outcome: z.string(), quality: z.string().default('unrated'), eligible: z.boolean().default(false),
  omissions: z.array(z.string()).default([]), assets: z.array(asset).default([]),
  payload: z.record(z.string(), z.unknown()),
})
export type Entry = z.output<typeof recordSchema>
export type Capture = z.input<typeof recordSchema>
export class ContentConflict extends Error {}

function clean(value: string) {
  return redactJiraText(value)
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g, '[omitted]')
    .replace(/\b(?:set-cookie|cookie|authorization)\s*[:=][^\r\n]*/gi, '[omitted]')
    .replace(/\b[\w.+%-]+@[\w.-]+\.[a-z]{2,}\b/gi, '[omitted]')
    .replace(/data:[^,\s]+;base64,[a-z0-9+/=]+/gi, '[omitted]')
    .replace(/https?:\/\/[^\s/@]+:[^\s/@]+@/gi, '[omitted]')
}

export function sanitize(input: Capture): Entry {
  const entry = recordSchema.parse(input)
  const missing = new Set<string>()
  function walk(value: unknown, path: string): unknown {
    if (typeof value === 'string') {
      const safe = clean(value)
      if (safe !== value || /\[(?:credential )?omitted\]|\[redacted/i.test(value)) missing.add(path)
      return safe
    }
    if (Array.isArray(value)) return value.map((v, i) => walk(v, path + '/' + i))
    if (!value || typeof value !== 'object') return value
    if ('type' in value && ['thinking', 'redacted_thinking', 'reasoning'].includes(String(value.type))) {
      missing.add(path)
      return '[omitted]'
    }
    if ('type' in value && value.type === 'base64' && 'data' in value) {
      missing.add(path)
      return { omitted: true, hash: sha(Buffer.from(String(value.data), 'base64')) }
    }
    return Object.fromEntries(Object.entries(value).map(([k, v]) => {
      const key = clean(k)
      const field = path + '/' + key
      if (key !== k || /(?:credential|password|passwd|secret|cookie|authorization|api[_-]?key|private[_-]?key|access[_-]?token|refresh[_-]?token|^token$|^env$|^signature$|^encrypted_content$)/i.test(k)) {
        missing.add(field)
        return [key, '[omitted]']
      }
      return [key, walk(v, field)]
    }))
  }
  const safe = walk(entry, '') as Entry
  const p = safe.payload
  if (safe.kind === 'attempt' && safe.stage === 'correction' && !safe.parent) missing.add('missing original')
  if (safe.assets.some(a => a.restricted)) missing.add('restricted media')
  if (p.partial || p.restricted || (safe.stage === 'transcript' && (p.state ?? (p.data as { state?: string })?.state) !== 'confirmed')) missing.add('partial or restricted provenance')
  if (safe.kind === 'attempt' && (!Array.isArray(p.messages) || !p.messages.length || !p.model || !p.provider ||
    !p.parameters || !p.template || !p.outputSchema || !p.revision || p.raw == null || p.final == null || !safe.end)) missing.add('incomplete generation')
  safe.omissions = [...new Set([...safe.omissions, ...missing])]
  safe.eligible &&= safe.kind === 'attempt' && safe.outcome === 'success' && !safe.omissions.length && !p.deterministic
  return safe
}

export function canonical(value: unknown) {
  return JSON.stringify(value, (_, v) => v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : v)
}

// Publish only complete files. A crash before publication leaves an ignored temporary file.
export async function publish(dir: string, name: string, bytes: string | Buffer) {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const tmp = join(dir, randomUUID() + '.tmp')
  await writeFile(tmp, bytes, { mode: 0o600, flush: true })
  await rename(tmp, join(dir, name))
}

// The renderer removes its workspace immediately after a call. Keep a descriptor,
// not a hard link to a mutable source file. Reads and all writes run asynchronously.
function pin(path: string) {
  const fd = openSync(path, 'r')
  return new Promise<Buffer>((resolve, reject) => readDescriptor(fd, (error, bytes) => {
    closeSync(fd)
    if (error) reject(error)
    else resolve(bytes)
  }))
}

function safeObject(bytes: Buffer) {
  // Approved media stays byte-identical. Text objects follow the same rules as messages.
  if (bytes.includes(0)) return bytes
  const text = bytes.toString()
  return Buffer.from(clean(text))
}

export class Corpus {
  readonly base: string
  readonly objects: string
  readonly queue: string
  private busy = false
  private prepared = new Map<string, string>()
  readonly previous = new Map<string, string>()
  private hydrated = false
  private pending = new Set<Promise<void>>()
  readonly health = { attempts: 0, events: 0, outbox: 0, lastFailure: '' }

  constructor(readonly root = getConfigRoot()) {
    this.base = join(root, 'tinsnips')
    this.objects = join(this.base, 'corpus', 'objects')
    this.queue = join(this.base, 'corpus-outbox')
  }

  open() {
    mkdirSync(this.base, { recursive: true, mode: 0o700 })
    const path = join(this.base, 'corpus.sqlite')
    closeSync(openSync(path, 'a', 0o600))
    const db = new DatabaseSync(path)
    try {
      chmodSync(path, 0o600)
      db.exec(`CREATE TABLE IF NOT EXISTS records (
        id TEXT PRIMARY KEY, kind TEXT, stage TEXT, parent TEXT, card TEXT, version TEXT,
        at TEXT, schema INTEGER, payload TEXT, hash TEXT);
        CREATE TABLE IF NOT EXISTS pending (pos INTEGER PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS cursors (source TEXT PRIMARY KEY, position INTEGER);`)
      return db
    } catch (e) { db.close(); throw e }
  }

  async object(hash: string, bytes: Buffer) {
    if (sha(bytes) !== hash || !bytes.equals(safeObject(bytes))) throw new ContentConflict('Object digest mismatch')
    await publish(this.objects, hash, bytes)
  }

  async ingest(input: Capture) {
    const entry = sanitize(input)
    // A writer may only know the result version after placement. Keep the two
    // identifiers separate so a rating can never attach to a different clip.
    const shown = entry.payload
    if (entry.kind === 'attempt' && typeof shown.displayedText === 'string' && typeof shown.cycle === 'string'
      && typeof shown.resultVersion === 'string' && !entry.omissions.length) {
      entry.version = snipVersionId({ card_key: entry.card, review_cycle_id: shown.cycle,
        packet_version: typeof shown.revision === 'string' ? shown.revision : null, result_version: shown.resultVersion,
        text: shown.displayedText, clip_sha256: entry.assets.find(a => a.role === 'clip')?.hash })
    }
    for (const a of entry.assets) {
      if (sha(await readFile(join(this.objects, a.hash))) !== a.hash) throw new ContentConflict('Invalid asset')
    }
    const db = this.open()
    try { return this.insert(db, entry) } finally { db.close() }
  }

  private insert(db: InstanceType<typeof DatabaseSync>, row: Entry) {
    const payload = canonical(row)
    const hash = sha(payload)
    const inserted = db.prepare('INSERT OR IGNORE INTO records VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(row.id, row.kind, row.stage, row.parent, row.card, row.version, row.at, 1, payload, hash)
    if (!inserted.changes && db.prepare('SELECT hash FROM records WHERE id=?').get(row.id)?.hash !== hash) {
      throw new ContentConflict('Attempt ID already used')
    }
    return { id: row.id, hash }
  }

  failure(error: unknown) {
    this.health.lastFailure = new Date().toISOString() + ' ' + ((error as NodeJS.ErrnoException)?.code ?? 'capture failed')
    console.warn('TinSnips corpus', this.health.lastFailure)
  }

  // Pin temporary media before the renderer removes its working directory.
  enqueue(input: Capture, files: Record<string, string> = {}) {
    const task = (async () => {
      const dir = join(this.queue, randomUUID() + '.tmp')
      const pinned = Object.entries(files).map(async ([role, path]) => {
        try { return { role: clean(role), bytes: safeObject(await pin(path)) } }
        catch (e) { this.failure(e); return { role: clean(role), bytes: null } }
      })
      await new Promise<void>(resolve => setImmediate(resolve))
      const entry = sanitize(input)
      await mkdir(dir, { recursive: true, mode: 0o700 })
      for (const { role, bytes } of await Promise.all(pinned)) {
        if (!bytes) { entry.omissions.push('missing asset ' + role); continue }
        await publish(dir, String(entry.assets.length), bytes)
        entry.assets.push({ role, hash: sha(bytes), restricted: true })
      }
      await publish(dir, 'record.json', canonical(sanitize(entry)))
      await rename(dir, dir.slice(0, -4))
      this.health.outbox++
    })().catch(e => this.failure(e))
    this.pending.add(task)
    void task.finally(() => this.pending.delete(task))
  }

  start(store: TinsnipsStore) {
    const run = () => { void this.sweep(store) }
    const timer = setInterval(run, 5000)
    timer.unref()
    run()
    return () => clearInterval(timer)
  }

  // The writer only learns result_at from the placement response. Match the
  // manifest to that immutable placement even when the clip arrives later.
  private async preparedMedia(db: InstanceType<typeof DatabaseSync>) {
    const dir = join(this.root, 'prepared-clips')
    const names = await readdir(dir).catch(e => {
      if (e.code === 'ENOENT') return []
      throw e
    })
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      try {
        const card = name.slice(0, -5)
        const at = JSON.parse(await readFile(join(dir, name), 'utf8')).result_at
        const clip = preparedClip(card, at, this.root)
        if (!clip) continue
        const placement = db.prepare("SELECT id,version FROM records WHERE stage='placement' AND card=? AND at=?").get(card, at)
        if (!placement) continue
        const files = { clip: clip.videoPath, captions: clip.captionsPath, ...(clip.posterPath ? { poster: clip.posterPath } : {}) }
        const stamps = await Promise.all(Object.values(files).map(async path => (await stat(path)).ctimeMs))
        const fingerprint = canonical([at, files, stamps])
        if (this.prepared.get(card) === fingerprint) continue
        const assets = []
        for (const [role, file] of Object.entries(files)) {
          const bytes = safeObject(await readFile(file))
          const hash = sha(bytes)
          await this.object(hash, bytes)
          assets.push({ role, hash, restricted: true })
        }
        this.insert(db, sanitize({ schema: 1, id: 'prepared:' + sha(canonical([placement.id, assets])),
          kind: 'event', stage: 'prepared', parent: String(placement.id), version: String(placement.version),
          at, card, assets, outcome: 'ready', payload: { deterministic: true, timestamp: 'placement' } }))
        this.prepared.set(card, fingerprint)
      } catch (error) { this.failure(error) }
    }
  }

  async settle() {
    await Promise.all(this.pending)
  }

  async sweep(store?: TinsnipsStore) {
    if (this.busy) return
    this.busy = true
    try {
      await this.settle()
      await mkdir(this.queue, { recursive: true, mode: 0o700 })
      const dirs = (await readdir(this.queue)).filter(name => !name.endsWith('.tmp'))
      this.health.outbox = dirs.length
      for (const name of dirs) {
        const dir = join(this.queue, name)
        try {
          const row = recordSchema.parse(JSON.parse(await readFile(join(dir, 'record.json'), 'utf8')))
          for (const [i, a] of row.assets.entries()) await this.object(a.hash, await readFile(join(dir, String(i))))
          await this.ingest(row)
          await rm(dir, { recursive: true })
          this.health.outbox--
        } catch (e) { this.failure(e) }
      }
      const db = this.open()
      try {
        if (!this.hydrated) {
          for (const r of db.prepare("SELECT id,card FROM records WHERE kind='attempt' ORDER BY at DESC").iterate()) {
            if (!this.previous.has(String(r.card))) this.previous.set(String(r.card), String(r.id))
          }
          this.hydrated = true
        }
        if (store) {
          await this.preparedMedia(db)
          db.exec('BEGIN')
          sweepActions(db, store, row => this.insert(db, sanitize(row)))
          db.exec('COMMIT')
        }
        const counts = db.prepare("SELECT count(*) AS total, count(*) FILTER(WHERE kind='attempt') AS attempts FROM records").get()!
        this.health.attempts = Number(counts.attempts)
        this.health.events = Number(counts.total) - this.health.attempts
      } finally { db.close() }
    } catch (e) { this.failure(e) } finally { this.busy = false }
  }
}

function sweepActions(db: InstanceType<typeof DatabaseSync>, store: TinsnipsStore, insert: (entry: Capture) => void) {
  const tables = ['operations', 'snip_history']
  if (store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='snip_feedback_events'").get()) tables.push('snip_feedback_events')
  for (const source of tables) {
    const cursor = Number(db.prepare('SELECT position FROM cursors WHERE source=?').get(source)?.position ?? 0)
    const rows = store.db.prepare(`SELECT rowid AS pos,* FROM ${source} WHERE rowid>? ORDER BY rowid LIMIT 100`).all(cursor)
    let position = cursor
    if (source === 'operations') {
      const lookup = store.db.prepare('SELECT rowid AS pos,* FROM operations WHERE rowid=?')
      for (const pending of db.prepare('SELECT pos FROM pending').all()) {
        const op = lookup.get(pending.pos!)
        if (op) rows.push(op)
      }
    }
    for (const row of rows) {
      if (source === 'snip_feedback_events') {
        const data = JSON.parse(String(row.payload))
        insert({ schema: 1, kind: 'event', stage: String(row.kind), id: 'feedback:' + row.event_id,
          card: String(row.card_key ?? 'group:' + row.subject_id), version: String(row.subject_id), at: String(row.at),
          outcome: data.state ?? data.value ?? 'recorded', payload: { data, seq: row.seq, subject: row.subject_type,
            feedback: row.feedback_id, schema: row.schema_version } })
      } else if (source === 'snip_history') {
        insert({ schema: 1, kind: 'event', stage: 'make_snip', id: 'make:' + row.operation_id,
          card: String(row.card_key), version: String(row.result_version ?? 'unknown'), at: String(row.requested_at),
          outcome: 'requested', payload: { cycle: row.review_cycle_id, revision: row.packet_version } })
      } else {
        const { answer, request } = JSON.parse(String(row.payload))
        if (answer.kind === 'approve' || answer.kind === 'skip') {
          if (!answer.reconciled) db.prepare('INSERT OR IGNORE INTO pending VALUES (?)').run(row.pos!)
          else if (Number(row.pos) <= cursor) db.prepare('DELETE FROM pending WHERE pos=?').run(row.pos!)
          for (const item of answer.items) {
            if (item.result === 'uncertain') continue
            const approve = answer.kind === 'approve'
            const frozen = approve ? answer.approval?.items.find((v: { card_key: string }) => v.card_key === item.card_key) : request
            insert({ schema: 1, kind: 'event', id: 'action:' + row.operation_id + ':' + item.card_key,
              stage: approve ? 'accept_work' : request?.path === 'request_changes' ? 'send_back' : 'skip',
              card: item.card_key, version: frozen?.result_version ?? 'unknown', at: answer.recorded_at,
              outcome: item.result, payload: { cycle: frozen?.review_cycle_id, revision: frozen?.packet_version,
                reason: request?.reason ?? item.reason, selection: answer.selection_id } })
          }
        }
      }
      position = Math.max(position, Number(row.pos))
    }
    if (position !== cursor) db.prepare('INSERT OR REPLACE INTO cursors VALUES (?,?)').run(source, position)
  }
}
