import { createHash } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from 'node:fs'
import { execFileSync, spawn } from 'node:child_process'
import { dirname } from 'node:path'
import { writeFileAtomic } from './ffmpegRunner'
import type { ClipRegistry, ProducedClipRecord, ProducerDirections } from './types'

function canonicalize(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value
  }
  if (Array.isArray(value)) {
    return value.map(canonicalize)
  }
  const obj = value as Record<string, unknown>
  const sorted: Record<string, unknown> = {}
  for (const key of Object.keys(obj).sort()) {
    const val = obj[key]
    if (val !== undefined) {
      sorted[key] = canonicalize(val)
    }
  }
  return sorted
}

export interface ClipCacheKeyInput {
  card_key: string
  review_cycle_id: string
  build_revision: string
  evidence_version: string
  directions: ProducerDirections
  media?: unknown
}

/**
 * Computes a deterministic deduplication key from card, review cycle, build,
 * evidence version, and directions so identical inputs never produce a second clip.
 */
export function computeClipCacheKey(input: ClipCacheKeyInput): string {
  const payload = JSON.stringify(
    canonicalize({
      // Old recordings include a burned-in header and must not inherit a clean caption track.
      rendering: 'clean-recording',
      card_key: input.card_key.trim(),
      review_cycle_id: input.review_cycle_id.trim(),
      build_revision: input.build_revision.trim(),
      evidence_version: input.evidence_version.trim(),
      directions: input.directions,
      media: input.media,
    }),
  )
  const hex = createHash('sha256').update(payload).digest('hex').slice(0, 16)
  return `snip-${hex}`
}

export class InMemoryClipRegistry implements ClipRegistry {
  private readonly records = new Map<string, ProducedClipRecord>()

  get(clipKey: string): ProducedClipRecord | undefined {
    return this.records.get(clipKey)
  }

  set(record: ProducedClipRecord): void {
    this.records.delete(record.clip_key)
    this.records.set(record.clip_key, record)
  }

  getLatestForCard(cardKey: string): ProducedClipRecord | undefined {
    const all = [...this.records.values()].filter(
      (r) => r.status !== 'superseded' &&
        r.chapters.some((ch) => ch.chapter.card_key === cardKey && !ch.superseded_by_key),
    )
    return all.at(-1)
  }

  markSuperseded(oldKey: string, newKey: string, cardKey?: string): void {
    const existing = this.records.get(oldKey)
    if (existing && oldKey !== newKey) {
      const chapters = existing.chapters.map((ch) =>
        !cardKey || ch.chapter.card_key === cardKey ? { ...ch, superseded_by_key: newKey } : ch,
      )
      const allSuperseded = chapters.every((ch) => ch.superseded_by_key)
      this.records.set(oldKey, {
        ...existing,
        chapters,
        status: allSuperseded ? 'superseded' : existing.status,
        superseded_by_key: allSuperseded ? newKey : null,
      })
    }
  }

  listAll(): ProducedClipRecord[] {
    return [...this.records.values()]
  }
}

export class FileClipRegistry implements ClipRegistry {
  constructor(private readonly indexPath: string) {}

  private read(): InMemoryClipRegistry {
    const memory = new InMemoryClipRegistry()
    if (existsSync(this.indexPath)) {
      const { records } = JSON.parse(readFileSync(this.indexPath, 'utf8')) as {
        records: ProducedClipRecord[]
      }
      for (const record of records) memory.set(record)
    }
    return memory
  }

  async withProductionLock<T>(work: () => Promise<T>): Promise<T> {
    mkdirSync(dirname(this.indexPath), { recursive: true })
    const fd = openSync(this.indexPath + '.production.lock', 'a')
    try {
      await new Promise<void>((resolve, reject) => {
        const child = spawn('flock', ['3'], { stdio: ['ignore', 'ignore', 'inherit', fd] })
        child.once('error', reject)
        child.once('exit', (code) => code === 0 ? resolve() : reject(new Error('Cannot lock clip production')))
      })
      return await work()
    } finally {
      closeSync(fd)
    }
  }

  private update(change: (memory: InMemoryClipRegistry) => void): void {
    mkdirSync(dirname(this.indexPath), { recursive: true })
    const fd = openSync(this.indexPath + '.lock', 'a')
    try {
      execFileSync('flock', ['3'], { stdio: ['ignore', 'ignore', 'inherit', fd] })
      const memory = this.read()
      change(memory)
      writeFileAtomic(this.indexPath, JSON.stringify({ records: memory.listAll() }, null, 2))
    } finally {
      closeSync(fd)
    }
  }

  get(clipKey: string): ProducedClipRecord | undefined {
    return this.read().get(clipKey)
  }

  set(record: ProducedClipRecord): void {
    this.update((memory) => memory.set(record))
  }

  getLatestForCard(cardKey: string): ProducedClipRecord | undefined {
    return this.read().getLatestForCard(cardKey)
  }

  markSuperseded(oldKey: string, newKey: string, cardKey?: string): void {
    this.update((memory) => memory.markSuperseded(oldKey, newKey, cardKey))
  }

  listAll(): ProducedClipRecord[] {
    return this.read().listAll()
  }
}
