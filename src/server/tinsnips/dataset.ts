import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { Corpus, copyAsset, canonical, publish, sanitize, sha, type Entry } from './corpus'

export function decodeRecord(row: { payload?: unknown; hash?: unknown }): Entry {
  if (sha(String(row.payload)) !== row.hash) throw new Error('Invalid record digest')
  return sanitize(JSON.parse(String(row.payload)))
}

function comparable(before: Entry, after: Entry) {
  const inputs = ({ payload: p }: Entry) => canonical([p.system, p.instructions, p.tools, p.messages])
  return before.eligible && after.eligible && before.card === after.card && !!before.payload.revision &&
    before.payload.revision === after.payload.revision && inputs(before) === inputs(after) &&
    canonical(before.payload.final) !== canonical(after.payload.final)
}

export function records(corpus: Corpus): Entry[] {
  const db = corpus.open()
  try {
    return db.prepare('SELECT payload,hash FROM records ORDER BY rowid').all().map(decodeRecord)
  } finally { db.close() }
}

function counts(values: string[]) {
  const totals = new Map<string, number>()
  for (const value of values) totals.set(value, (totals.get(value) ?? 0) + 1)
  return Object.fromEntries(totals)
}

export function datasetSelection(rows: Entry[]) {
  const versions = new Map<string, Entry>()
  const ratings = new Map<string, Entry>()
  const remakes = new Map<string, Entry>()
  for (const r of rows) {
    if (r.kind === 'attempt' && r.version !== 'unknown') versions.set(r.version, r)
    if (r.kind !== 'event' || !r.id.startsWith('feedback:') || r.payload.subject === 'group') continue
    if (r.stage === 'rating') ratings.set(r.version, r)
    if (r.stage === 'remake') remakes.set(r.version, r)
  }
  function rating(version: string) {
    const row = ratings.get(version)
    return row && !row.omissions.length ? (row.payload.data as { value: string | null }).value : null
  }
  function preferred(row: Entry) {
    const remake = remakes.get(row.version)
    if (!remake || remake.omissions.length || rating(row.version) !== 'down') return
    const data = remake.payload.data as { state: string; new_subject_id: string }
    const after = versions.get(data.new_subject_id)
    if (data.state === 'ready' && after && rating(after.version) === 'up' && comparable(row, after)) return after
  }
  return { rating, preferred }
}

export async function exportDataset(corpus: Corpus, dir: string) {
  const rows = records(corpus)
  const byId = new Map(rows.map(r => [r.id, r]))
  const { rating, preferred } = datasetSelection(rows)
  const groups = new Map<string, string>()
  function root(key: string): string {
    const parent = groups.get(key)
    if (!parent) return key
    const representative = root(parent)
    groups.set(key, representative)
    return representative
  }
  function unite(a: string, b: string) {
    const [first, second] = [root(a), root(b)].sort()
    if (first !== second) groups.set(second!, first!)
  }
  for (const r of rows) {
    if (r.group) unite(r.card, r.group)
    if (Array.isArray(r.payload.related)) for (const key of r.payload.related) {
      if (typeof key === 'string' && key) unite(r.card, key)
    }
    if (r.parent && byId.has(r.parent)) unite(r.card, byId.get(r.parent)!.card)
  }
  const examples: object[] = []
  const corrections: object[] = []
  const preferences: object[] = []
  const assets = new Set<string>()
  for (const row of rows) {
    if (!row.eligible) continue
    const { messages, final, system, instructions, tools } = row.payload
    const split = parseInt(sha(root(row.card)).slice(0, 8), 16) % 10
    const common = { schema: 1, id: row.id, card: row.card, stage: row.stage, version: row.version,
      parent: row.parent, at: row.at, eligible: true, omissions: row.omissions, quality: rating(row.version) ?? row.quality,
      assets: row.assets, split: split === 0 ? 'test' : split === 1 ? 'validation' : 'train',
      provenance: { group: root(row.card), hash: sha(canonical(row)), model: row.payload.model, provider: row.payload.provider,
        parameters: row.payload.parameters, revision: row.payload.revision, template: row.payload.template,
        outputSchema: row.payload.outputSchema }, messages, system, instructions, tools }
    for (const asset of row.assets) assets.add(asset.hash)
    examples.push({ ...common, target: final })
    const before = row.parent && byId.get(row.parent)
    if (row.stage === 'correction' && before && before.eligible && before.card === row.card &&
        before.version !== 'unknown' && row.payload.originalVersion === before.version &&
        canonical(before.payload.final) !== canonical(final)) corrections.push({ ...common, originalVersion: before.version, original: before.payload.final, corrected: final })
    const after = preferred(row)
    if (after) {
      preferences.push({ ...common, chosen: after.payload.final, chosenId: after.id, rejected: final })
    }
  }
  await mkdir(dir, { mode: 0o700 })
  const files: Record<string, string> = {}
  for (const [name, data] of Object.entries({ examples, corrections, preferences })) {
    const bytes = data.map(r => canonical(r) + '\n').join('')
    await publish(dir, name + '.jsonl', bytes)
    files[name + '.jsonl'] = sha(bytes)
  }
  if (assets.size) await mkdir(join(dir, 'objects'), { mode: 0o700 })
  for (const hash of assets) {
    await copyAsset(join(corpus.objects, hash), join(dir, 'objects'), hash)
    files['objects/' + hash] = hash
  }
  const manifest = { schema: 1, files, records: rows.length, examples: examples.length, corrections: corrections.length,
    preferences: preferences.length, stage: counts(rows.map(r => r.stage)), outcome: counts(rows.map(r => r.outcome)),
    quality: counts(rows.map(r => rating(r.version) ?? r.quality)), eligibility: counts(rows.map(r => String(r.eligible))),
    partial: rows.filter(r => r.payload.partial).length, omitted: rows.filter(r => r.omissions.length).length }
  await publish(dir, 'manifest.json', canonical(manifest))
  return manifest
}
