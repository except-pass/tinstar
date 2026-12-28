import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, closeSync, createReadStream, createWriteStream, existsSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync } from 'node:fs'
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { fork } from 'node:child_process'
import { Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { isUtf8 } from 'node:buffer'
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
  version: z.string().default('unknown'), at: z.string().catch(''), end: z.string().optional().catch(''),
  outcome: z.string(), quality: z.string().default('unrated'), eligible: z.boolean().default(false),
  omissions: z.array(z.string()).default([]), assets: z.array(asset).default([]),
  payload: z.record(z.string(), z.unknown()),
})
export type Entry = z.output<typeof recordSchema>
export type Capture = z.input<typeof recordSchema>
export class ContentConflict extends Error {}

function privateWords(root = getConfigRoot()) {
  let text: string
  try { text = readFileSync(join(root, 'tinsnips/private-words.txt'), 'utf8') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  const phrases = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
    .sort((a, b) => b.length - a.length).map(line => line.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  return phrases.length ? new RegExp('(?<![\\p{L}\\p{N}])(?:' + phrases.join('|') + ')(?![\\p{L}\\p{N}])', 'gu') : null
}

const streetName = /\b\d+(?:\s+(?:\p{L}[\p{L}\p{M}'’-]*|\d+(?:[Ss][Tt]|[Nn][Dd]|[Rr][Dd]|[Tt][Hh]))){1,3}\s+/u
const address = new RegExp(streetName.source + /(?:street|avenue|road|boulevard|highway|parkway)\b/.source, 'giu')
const capitalizedAddress = new RegExp(streetName.source + /(?:Drive|DRIVE|Lane|LANE|Court|COURT|Way|WAY|Place|PLACE|St|ST|Ave|AVE|Rd|RD|Blvd|BLVD|Dr|DR|Ln|LN|Ct|CT|Pl|PL|Hwy|HWY|Pkwy|PKWY)\b/.source, 'gu')

function clean(value: string, words: RegExp | null | false) {
  if (words === false) return redact(value)
  const text = redact(value).replace(address, '[omitted]').replace(capitalizedAddress, '[omitted]')
  return words ? text.split('[omitted]').map(part => part.replace(words, '[omitted]')).join('[omitted]') : text
}

function redact(value: string) {
  return redactJiraText(value)
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/:@?#]*:[^\s/@?#]+@/gi, '$1')
    .replace(/\b[\w.-]*(?:token|secret|password|passwd|key|authorization|cookie)["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\r\n,}]+)/gi, '[omitted]')
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g, '[omitted]')
    .replace(/\b(?:set-cookie|cookie|authorization)\s*[:=][^\r\n]*/gi, '[omitted]')
    .replace(/\b[\w.+%-]+@[\w.-]+\.[a-z]{2,}\b/gi, '[omitted]')
    .replace(/data:[^,\s]+;base64,[a-z0-9+/=]+/gi, '[omitted]')
}

const name = z.string().trim().min(1)
const fields = z.record(z.string(), z.unknown())
const textBlock = z.object({ type: z.enum(['text', 'input_text', 'output_text']), text: name, name: name.optional() }).strict()
const imageBlock = z.union([
  z.object({ type: z.literal('image_url'), image_url: z.object({ url: name, detail: name.optional() }).strict() }).strict(),
  z.object({ type: z.literal('input_image'), image_url: name, detail: name.optional() }).strict(),
  z.object({ type: z.literal('image'), source: z.object({ type: z.literal('url'), url: name }).strict() }).strict(),
])
const resultContent = z.union([name, z.array(z.union([textBlock, imageBlock])).min(1)])
const content = z.union([name, z.array(z.union([
  textBlock, imageBlock,
  z.object({ type: z.literal('tool_use'), id: name, name, input: fields }).strict(),
  z.object({ type: z.literal('tool_result'), tool_use_id: name, content: resultContent, is_error: z.boolean().optional() }).strict(),
  z.object({ type: z.literal('function_call_output'), call_id: name, output: resultContent }).strict(),
])).min(1)])
function nonempty(value: unknown): boolean {
  if (typeof value === 'string') return Boolean(value.trim())
  return Boolean(value && typeof value === 'object' && Object.values(value).some(v =>
    typeof v === 'number' || typeof v === 'boolean' || nonempty(v)))
}
const generation = z.object({
  revision: name, model: name, provider: name, template: name, outputSchema: name, parameters: fields,
  messages: z.array(z.object({
    role: z.enum(['user', 'developer', 'system', 'assistant', 'tool']), content, name: name.optional(),
  })).min(1),
  tools: z.array(z.object({ name: name }).or(z.object({ type: name, function: z.object({ name }) }))).optional(),
  system: content.optional(), instructions: content.optional(),
  raw: z.unknown().refine(nonempty), final: z.unknown().refine(nonempty),
})

function relatedCards(payload: Entry['payload']) {
  const packet = (payload.context as { packet?: { related_cards?: unknown } })?.packet
  const related = Array.isArray(payload.related) ? [...payload.related] : []
  if (Array.isArray(packet?.related_cards)) for (const card of packet.related_cards) related.push(card?.key)
  return [...new Set(related.filter((key): key is string => typeof key === 'string' && !!key.trim() && key !== '[omitted]').map(key => key.trim()))]
}

export function sanitize(input: Capture, words: RegExp | null | false = privateWords()): Entry {
  const entry = recordSchema.parse(input)
  const missing = new Set<string>()
  function walk(value: unknown, path: string): unknown {
    if (typeof value === 'string') {
      const identifier = path === '/id' || path === '/parent' || /^\/assets\/\d+\/hash$/.test(path)
      const safe = identifier ? redact(value) : clean(value, words)
      if (safe !== value || (!path.startsWith('/omissions/') && /\[(?:credential )?omitted\]|\[redacted/i.test(value))) missing.add(path)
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
      const key = path.startsWith('/payload') ? clean(k, words) : k
      const field = path + '/' + key
      if (key !== k || /(?:credential|password|passwd|secret|cookie|authorization|api[_-]?key|private[_-]?key|access[_-]?token|refresh[_-]?token|token$|key$|^env$|^signature$|^encrypted_content$)/i.test(k)) {
        missing.add(field)
        return [key, '[omitted]']
      }
      return [key, walk(v, field)]
    }))
  }
  const keys = relatedCards(entry.payload)
  if (keys.length) entry.payload.related = keys
  const safe = walk(entry, '') as Entry
  const p = safe.payload
  if (safe.kind === 'attempt' && safe.stage === 'correction' && (!safe.parent ||
    !name.safeParse(p.originalVersion).success || p.originalVersion === 'unknown')) missing.add('missing original')
  if (safe.assets.some(a => a.restricted)) missing.add('restricted media')
  if (p.partial || p.restricted || (safe.stage === 'transcript' && (p.state ?? (p.data as { state?: string })?.state) !== 'confirmed')) missing.add('partial or restricted provenance')
  if (safe.kind === 'attempt' && (!generation.safeParse(p).success || !safe.end ||
    ![safe.at, safe.end].every(t => z.string().datetime({ offset: true }).safeParse(t).success) ||
    !(Date.parse(safe.at) <= Date.parse(safe.end)))) missing.add('incomplete generation')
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

function media(bytes: Buffer) {
  const head = bytes.subarray(0, 12).toString('hex')
  return /^(89504e470d0a1a0a|ffd8ff|474946383[79]61|1a45dfa3|4f676753|664c6143|494433|fff[23b]|52494646.{8}(57415645|57454250|41564920)|0000.{4}66747970)/.test(head)
}

function safeObject(bytes: Buffer, words: RegExp | null) {
  if (media(bytes)) return bytes
  if (!isUtf8(bytes) || bytes.includes(0)) return null
  return Buffer.from(clean(bytes.toString(), words))
}

export async function fileHash(path: string) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

export async function copyAsset(file: string, dir?: string, expected?: string, options: {
  fd?: number, filename?: string, words?: RegExp | null, root?: string, reclean?: boolean
} = {}) {
  const { fd, filename, words, reclean } = options
  const stream = createReadStream(file, { fd })
  const hash = createHash('sha256')
  const tmp = dir && join(dir, randomUUID() + '.tmp')
  let omitted = false
  async function* chunks() {
    let binary: boolean | undefined
    const text: Buffer[] = []
    for await (const chunk of stream) {
      binary ??= media(chunk)
      if (binary) { hash.update(chunk); yield chunk }
      else text.push(chunk)
    }
    if (!binary) {
      const bytes = Buffer.concat(text)
      if (expected && sha(bytes) !== expected) throw new ContentConflict('Invalid asset')
      const safe = safeObject(bytes, words === undefined ? privateWords(options.root) : words)
      if (!safe) throw new ContentConflict('Unrecognized binary asset')
      omitted = !safe.equals(bytes)
      hash.update(safe)
      yield safe
    }
  }
  try {
    if (tmp) await pipeline(chunks(), createWriteStream(tmp, { mode: 0o600, flush: true }))
    else await pipeline(chunks(), new Writable({ write(_chunk, _encoding, done) { done() } }))
    const digest = hash.digest('hex')
    if (expected && (omitted ? !reclean : digest !== expected)) throw new ContentConflict('Invalid asset')
    if (tmp && dir) await rename(tmp, join(dir, filename ?? digest))
    return { hash: digest, omitted }
  } finally {
    stream.destroy()
    if (tmp) await rm(tmp, { force: true })
  }
}

export class Corpus {
  readonly base: string
  readonly objects: string
  readonly queue: string
  private busy = false
  private prepared = new Map<string, string>()
  private pending = new Set<Promise<void>>()
  readonly health = { attempts: 0, generationMissing: 0, events: 0, outbox: 0, lastFailure: '' }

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
      db.exec(`PRAGMA busy_timeout=5000;
        CREATE TABLE IF NOT EXISTS replay (id TEXT, hash TEXT, PRIMARY KEY(id, hash));
        CREATE TABLE IF NOT EXISTS records (
        id TEXT PRIMARY KEY, kind TEXT, stage TEXT, parent TEXT, card TEXT, version TEXT,
        at TEXT, schema INTEGER, payload TEXT, hash TEXT);
        CREATE TABLE IF NOT EXISTS snip_clip_sources (
          digest TEXT PRIMARY KEY, hashes TEXT NOT NULL, paths TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS pending (pos INTEGER PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS cursors (source TEXT PRIMARY KEY, position INTEGER);`)
      return db
    } catch (e) { db.close(); throw e }
  }

  async object(hash: string, bytes: Buffer) {
    if (sha(bytes) !== hash || !safeObject(bytes, privateWords(this.root))?.equals(bytes)) throw new ContentConflict('Object digest mismatch')
    await publish(this.objects, hash, bytes)
  }

  async retainClip(path: string, expected?: string) {
    await mkdir(this.objects, { recursive: true, mode: 0o700 })
    const { hash, omitted } = await copyAsset(path, this.objects, expected, { root: this.root })
    if (omitted) throw new ContentConflict('Clip changed')
    if (!expected) this.indexClip(hash, [hash], [path])
    return hash
  }

  indexClip(digest: string, hashes: string[], paths: string[]) {
    const db = this.open()
    try {
      db.prepare(`INSERT INTO snip_clip_sources VALUES (?,?,?)
        ON CONFLICT(digest) DO UPDATE SET paths=excluded.paths WHERE paths<>excluded.paths`)
        .run(digest, JSON.stringify(hashes), JSON.stringify(paths))
    } finally { db.close() }
  }

  private prepare(input: Capture, words: RegExp | null | false) {
    const entry = sanitize(input, words)
    // A writer may only know the result version after placement. Keep the two
    // identifiers separate so a rating can never attach to a different clip.
    const shown = entry.payload
    if (entry.kind === 'attempt' && typeof shown.displayedText === 'string' && typeof shown.cycle === 'string'
      && typeof shown.resultVersion === 'string' && !entry.omissions.length) {
      entry.version = snipVersionId({ card_key: entry.card, review_cycle_id: shown.cycle,
        packet_version: typeof shown.revision === 'string' ? shown.revision : null, result_version: shown.resultVersion,
        text: shown.displayedText, clip_sha256: entry.assets.find(a => a.role === 'clip')?.hash })
    }
    return entry
  }

  async ingest(input: Capture) {
    const words = privateWords(this.root)
    const entry = this.prepare(input, words)
    const db = this.open()
    try {
      // A replay can reference an object retired by reclean.
      // Compare the pre-privacy form so a later list change cannot break replay.
      const original = sha(canonical(this.prepare(input, false)))
      const prior = db.prepare('SELECT records.hash FROM records JOIN replay USING(id) WHERE id=? AND replay.hash=?')
        .get(entry.id, original)
      if (prior) return { id: entry.id, hash: String(prior.hash) }
      for (const a of entry.assets) await copyAsset(join(this.objects, a.hash), undefined, a.hash, { words })
      db.exec('BEGIN IMMEDIATE')
      const result = this.insert(db, entry)
      if (original !== result.hash) db.prepare('INSERT OR IGNORE INTO replay VALUES (?,?)').run(entry.id, original)
      db.exec('COMMIT')
      return result
    } finally { db.close() }
  }

  private insert(db: InstanceType<typeof DatabaseSync>, row: Entry) {
    // Recheck under the write lock in case reclean retired an object during validation.
    for (const a of row.assets) statSync(join(this.objects, a.hash))
    const payload = canonical(row)
    const hash = sha(payload)
    const inserted = db.prepare('INSERT OR IGNORE INTO records VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(row.id, row.kind, row.stage, row.parent, row.card, row.version, row.at, 1, payload, hash)
    if (!inserted.changes && db.prepare('SELECT hash FROM records WHERE id=?').get(row.id)?.hash !== hash) {
      throw new ContentConflict('Attempt ID already used')
    }
    return { id: row.id, hash }
  }

  async reclean(dryRun = false) {
    const words = privateWords(this.root)
    const db = this.open()
    const changed = new Set<string>()
    let records = 0
    try {
      const ids = db.prepare('SELECT id FROM records').all()
      for (const { id } of ids) {
        const old = db.prepare('SELECT payload,hash FROM records WHERE id=?').get(id!)!
        if (sha(String(old.payload)) !== old.hash) throw new Error('Invalid record digest')
        const row = sanitize(JSON.parse(String(old.payload)), words)
        const retired = new Set<string>()
        for (const asset of row.assets) {
          const path = join(this.objects, asset.hash)
          const options = { words, reclean: true }
          const result = await copyAsset(path, undefined, asset.hash, options)
          if (!result.omitted) continue
          if (!dryRun && !changed.has(asset.hash)) await copyAsset(path, this.objects, asset.hash, options)
          changed.add(asset.hash)
          retired.add(asset.hash)
          asset.hash = result.hash
          row.omissions.push('omitted asset data ' + asset.role)
          row.eligible = false
        }
        row.omissions = [...new Set(row.omissions)]
        const payload = canonical(row)
        if (payload === old.payload) continue
        records++
        if (dryRun) continue
        db.exec('BEGIN IMMEDIATE')
        const update = db.prepare('UPDATE records SET payload=?,hash=?,stage=?,card=?,version=?,at=? WHERE id=? AND hash=?')
          .run(payload, sha(payload), row.stage, row.card, row.version, row.at, id!, old.hash!)
        if (update.changes) db.prepare('INSERT OR IGNORE INTO replay VALUES (?,?)').run(id!, old.hash!)
        db.exec('COMMIT')
        // Commit references first. Serialize deletion with writers so no new reference can race it.
        if (retired.size) {
          db.exec('BEGIN IMMEDIATE')
          const used = db.prepare("SELECT 1 FROM records, json_each(records.payload,'$.assets') a WHERE json_extract(a.value,'$.hash')=? LIMIT 1")
          for (const hash of retired) if (!used.get(hash)) unlinkSync(join(this.objects, hash))
          db.exec('COMMIT')
        }
      }
      return { scanned: ids.length, records, objects: changed.size }
    } finally { db.close() }
  }

  failure(error: unknown) {
    this.health.lastFailure = new Date().toISOString() + ' ' + ((error as NodeJS.ErrnoException)?.code ?? 'capture failed')
    console.warn('TinSnips corpus', this.health.lastFailure)
  }

  // Pin temporary media before the renderer removes its working directory.
  enqueue(input: Capture, files: Record<string, string> = {}) {
    const task = (async () => {
      const dir = join(this.queue, randomUUID() + '.tmp')
      const ready = mkdir(dir, { recursive: true, mode: 0o700 })
      let words: RegExp | null = null
      // Keep the private outbox retryable. Sweep requires a readable list before publishing.
      try { words = privateWords(this.root) } catch (error) { this.failure(error) }
      const pinned = Object.entries(files).map(async ([key, path], index) => {
        const role = clean(key, words)
        let fd: number | undefined
        try {
          fd = openSync(path, 'r')
          await ready
          const copy = copyAsset(path, dir, undefined, { fd, filename: String(index), words })
          fd = undefined
          return { role, ...await copy }
        } catch (e) {
          if (fd !== undefined) closeSync(fd)
          this.failure(e)
          return { role, hash: null, omitted: true }
        }
      })
      await ready
      const entry = sanitize(input, words)
      for (const [index, { role, hash, omitted }] of (await Promise.all(pinned)).entries()) {
        if (omitted) entry.omissions.push('omitted asset data ' + role)
        if (!hash) continue
        if (index !== entry.assets.length) await rename(join(dir, String(index)), join(dir, String(entry.assets.length)))
        entry.assets.push({ role, hash, restricted: true })
      }
      await publish(dir, 'record.json', canonical(sanitize(entry, words)))
      await rename(dir, dir.slice(0, -4))
      this.health.outbox++
    })().catch(e => this.failure(e))
    this.pending.add(task)
    void task.finally(() => this.pending.delete(task))
  }

  start(store: TinsnipsStore) {
    const dev = import.meta.url.endsWith('.ts')
    const child = fork(new URL(dev ? './corpusWorker.ts' : './corpusWorker.js', import.meta.url),
      [this.root, store.path], { execArgv: dev ? ['--import', 'tsx'] : [] })
    const clips = new Map<string, { stamp: string; hash?: string }>()
    store.clipParts = (digest, hashes, paths) => {
      if (child.connected) child.send({ digest, hashes, paths })
    }
    store.clipDigest = path => {
      const stat = statSync(path, { bigint: true })
      const stamp = [stat.dev, stat.ino, stat.size, stat.ctimeNs].join(':')
      const known = clips.get(path)
      if (known?.stamp === stamp) return known.hash
      if (child.connected) {
        clips.set(path, { stamp })
        child.send({ path, stamp })
      }
    }
    child.on('message', (message: typeof this.health | { path: string; stamp: string; hash?: string }) => {
      if ('path' in message) {
        if (clips.get(message.path)?.stamp !== message.stamp) return
        if (message.hash) clips.set(message.path, message)
        else clips.delete(message.path)
        return
      }
      Object.assign(this.health, message, { lastFailure: message.lastFailure || this.health.lastFailure })
    })
    child.on('error', error => this.failure(error))
    child.on('exit', code => { if (code) this.failure(new Error('Sweep stopped')) })
    child.unref()
    child.channel?.unref()
    const timer = setInterval(() => { if (child.connected) child.send('sweep') }, 5000)
    timer.unref()
    child.once('exit', () => clearInterval(timer))
    return child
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
        const words = privateWords(this.root)
        const assets = []
        const omissions = ['storyboard', 'transcript', 'source proof']
        await mkdir(this.objects, { recursive: true, mode: 0o700 })
        for (const [role, file] of Object.entries(files)) {
          try {
            const { hash, omitted } = await copyAsset(file, this.objects, undefined, { words })
            if (omitted) omissions.push('omitted asset data ' + role)
            assets.push({ role, hash, restricted: true })
          } catch (error) {
            if (!(error instanceof ContentConflict)) throw error
            omissions.push(role)
          }
        }
        this.insert(db, sanitize({ schema: 1, id: 'prepared:' + sha(canonical([placement.id, assets])),
          kind: 'event', stage: 'prepared', parent: String(placement.id), version: String(placement.version),
          at, card, assets, omissions, outcome: 'ready', payload: { partial: true, deterministic: true, timestamp: 'placement' } }, words))
        this.prepared.set(card, fingerprint)
      } catch (error) { this.failure(error) }
    }
  }

  async settle() {
    await Promise.all(this.pending)
  }

  async sweep(store?: Pick<TinsnipsStore, 'db'>) {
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
          await mkdir(this.objects, { recursive: true, mode: 0o700 })
          const words = privateWords(this.root)
          for (const [i, a] of row.assets.entries()) {
            const result = await copyAsset(join(dir, String(i)), this.objects, a.hash, { words, reclean: true })
            if (result.omitted) row.omissions.push('omitted asset data ' + a.role)
            a.hash = result.hash
          }
          await this.ingest(row)
          await rm(dir, { recursive: true })
          this.health.outbox--
        } catch (e) { this.failure(e) }
      }
      const db = this.open()
      try {
        if (store) {
          const words = privateWords(this.root)
          db.exec('BEGIN IMMEDIATE')
          sweepActions(db, store, row => this.insert(db, sanitize(row, words)))
          db.exec('COMMIT')
          await this.preparedMedia(db)
          const lookup = db.prepare('SELECT hashes, paths FROM snip_clip_sources WHERE digest=?')
          const requested = store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='snip_versions'").get()
            ? store.db.prepare(`SELECT DISTINCT json_extract(subject,'$.version.clip_sha256') AS digest
            FROM snip_versions JOIN snip_feedback_events ON subject_id=id WHERE kind='remake'`).all() : []
          for (const { digest } of requested) {
            if (!digest) continue
            const row = lookup.get(digest)
            if (!row) continue
            const paths = JSON.parse(String(row.paths))
            for (const [i, hash] of (JSON.parse(String(row.hashes)) as string[]).entries()) {
              if (!existsSync(join(this.objects, hash))) await this.retainClip(paths[i], hash).catch(error => this.failure(error))
            }
          }
        }
        const counts = db.prepare("SELECT count(*) AS total, count(*) FILTER(WHERE kind='attempt') AS attempts, count(*) FILTER(WHERE stage='placement' AND parent IS NULL) AS missing FROM records").get()!
        this.health.generationMissing = Number(counts.missing)
        this.health.attempts = Number(counts.attempts)
        this.health.events = Number(counts.total) - this.health.attempts
      } finally { db.close() }
    } catch (e) { this.failure(e) } finally { this.busy = false }
  }
}

function sweepActions(db: InstanceType<typeof DatabaseSync>, store: Pick<TinsnipsStore, 'db'>, insert: (entry: Capture) => void) {
  const tables = ['operations', 'snip_history', 'placement_history']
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
      position = Math.max(position, Number(row.pos))
      if (source === 'placement_history') {
        insert(JSON.parse(String(row.payload)))
      } else if (source === 'snip_feedback_events') {
        const data = JSON.parse(String(row.payload))
        if (row.kind === 'transcript' && data.state === 'confirmed' && !data.text.trim()) continue
        insert({ schema: 1, kind: 'event', stage: String(row.kind), id: 'feedback:' + row.event_id,
          card: String(row.card_key ?? 'group:' + row.subject_id), version: String(row.subject_id), at: String(row.at),
          outcome: data.state ?? data.value ?? 'recorded', payload: { data, seq: row.seq, subject: row.subject_type,
            feedback: row.feedback_id, schema: row.schema_version } })
      } else if (source === 'snip_history') {
        insert({ schema: 1, kind: 'event', stage: 'make_snip', id: 'make:' + row.operation_id,
          card: String(row.card_key), version: String(row.snip_version ?? 'unknown'), at: String(row.requested_at),
          outcome: 'requested', payload: { cycle: row.review_cycle_id, revision: row.packet_version } })
      } else {
        const { answer, request } = JSON.parse(String(row.payload))
        if (answer.kind === 'approve' || answer.kind === 'skip') {
          if (!answer.reconciled) db.prepare('INSERT OR IGNORE INTO pending VALUES (?)').run(row.pos!)
          else if (Number(row.pos) <= cursor) db.prepare('DELETE FROM pending WHERE pos=?').run(row.pos!)
          for (const item of answer.items) {
            if (item.result === 'uncertain') continue
            const approve = answer.kind === 'approve'
            const frozen = approve ? answer.approval?.items.find((v: { card_key: string }) => v.card_key === item.card_key) ?? item : request
            insert({ schema: 1, kind: 'event', id: 'action:' + row.operation_id + ':' + item.card_key,
              stage: approve ? 'accept_work' : request?.path === 'request_changes' ? 'send_back' : 'skip',
              card: item.card_key, version: frozen?.snip_version ?? 'unknown', at: answer.recorded_at,
              outcome: item.result, payload: { cycle: frozen?.review_cycle_id, revision: frozen?.packet_version,
                reason: request?.reason ?? item.reason, selection: answer.selection_id } })
          }
        }
      }
    }
    if (position !== cursor) db.prepare('INSERT OR REPLACE INTO cursors VALUES (?,?)').run(source, position)
  }
}
