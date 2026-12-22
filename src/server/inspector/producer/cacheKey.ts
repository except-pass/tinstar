import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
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
}

/**
 * Computes a deterministic deduplication key from card, review cycle, build,
 * evidence version, and directions so identical inputs never produce a second clip.
 */
export function computeClipCacheKey(input: ClipCacheKeyInput): string {
  const payload = JSON.stringify(
    canonicalize({
      card_key: input.card_key.trim(),
      review_cycle_id: input.review_cycle_id.trim(),
      build_revision: input.build_revision.trim(),
      evidence_version: input.evidence_version.trim(),
      directions: input.directions,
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
  private readonly memory = new InMemoryClipRegistry()

  constructor(private readonly indexPath: string) {
    if (existsSync(indexPath)) {
      try {
        const raw = JSON.parse(readFileSync(indexPath, 'utf8')) as {
          records?: ProducedClipRecord[]
        }
        if (Array.isArray(raw.records)) {
          for (const rec of raw.records) {
            this.memory.set(rec)
          }
        }
      } catch {
        // Start fresh if the index file is unreadable.
      }
    }
  }

  get(clipKey: string): ProducedClipRecord | undefined {
    return this.memory.get(clipKey)
  }

  set(record: ProducedClipRecord): void {
    this.memory.set(record)
    this.flush()
  }

  getLatestForCard(cardKey: string): ProducedClipRecord | undefined {
    return this.memory.getLatestForCard(cardKey)
  }

  markSuperseded(oldKey: string, newKey: string, cardKey?: string): void {
    this.memory.markSuperseded(oldKey, newKey, cardKey)
    this.flush()
  }

  listAll(): ProducedClipRecord[] {
    return this.memory.listAll()
  }

  private flush(): void {
    writeFileAtomic(
      this.indexPath,
      JSON.stringify({ records: this.memory.listAll() }, null, 2),
    )
  }
}
