import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { sha, type Corpus } from './corpus'

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')

export function combinedHash(parts: string[]) {
  return parts.length === 1 ? parts[0]! : sha(JSON.stringify(parts))
}

export function clipFiles(corpus: Corpus, hash: string) {
  if (!/^[a-f0-9]{64}$/.test(hash)) return []
  const path = join(corpus.base, 'corpus.sqlite')
  if (!existsSync(path)) return []
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    const row = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='snip_clip_sources'").get() &&
      db.prepare('SELECT hashes FROM snip_clip_sources WHERE digest=?').get(hash)
    if (!row && !db.prepare(`SELECT 1 FROM records, json_each(records.payload,'$.assets') AS asset
      WHERE json_extract(asset.value,'$.role')='clip' AND json_extract(asset.value,'$.hash')=? LIMIT 1`).get(hash)) return []
    const parts: string[] = row ? JSON.parse(String(row.hashes)) : [hash]
    const files = parts.map(part => join(corpus.objects, part))
    return files.every(file => existsSync(file)) ? files : []
  } finally { db.close() }
}
