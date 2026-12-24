import { readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { releasedResults } from './config'
import { readReleases } from './openPoints'
import type { ReviewPacket } from '../../shared/reviewPacket'
import { tinsnipsQueueAnswerSchema, type TinsnipsCardAnswer, type TinsnipsQueueAnswer, type TinsnipsScope } from '../../shared/tinsnipsApi'
import type { ChapterService } from './chapters/service'
import type { CardSource } from './source'
import type { TinsnipsStore } from './store'
import { buildCardAnswer, buildQueueAnswer, resultVersion, type QueueCopy } from './queue'
import { loadTinsnipsConfig, loadTinsnipsConfigSync } from './config'
import { getConfigRoot } from '../configRoot'

function fileStamp(path: string): string {
  try {
    return String(statSync(path).mtimeMs)
  } catch {
    return 'missing'
  }
}

function folderStamp(dir: string): string {
  try {
    return readdirSync(dir).sort().map(name => `${name}:${fileStamp(join(dir, name))}`).join(',')
  } catch {
    return 'missing'
  }
}

/** Changes when a released result, a saved Inspector log, a prepared clip, or a made clip changes. */
export function cardFilesStamp(root = getConfigRoot()): string {
  const folder = loadTinsnipsConfigSync(root).results
  return [
    fileStamp(join(root, 'released.json')),
    folder ? fileStamp(join(folder, 'results.jsonl')) : 'none',
    folderStamp(join(root, 'prepared-clips')),
    folderStamp(join(root, 'tinsnips', 'chapters', 'cards')),
  ].join('\0')
}

interface CachedSnapshot {
  valid: boolean
  answer: TinsnipsQueueAnswer
  packets: Map<string, ReviewPacket>
  copies: Map<string, QueueCopy>
}

export class SnapshotKeeper {
  private readonly memory = new Map<TinsnipsScope, CachedSnapshot>()
  private readonly counts = new Map<TinsnipsScope, Promise<number>>()
  private readonly inflight = new Map<TinsnipsScope, Promise<CachedSnapshot>>()

  constructor(
    private readonly store: TinsnipsStore,
    private readonly liveActions: () => Promise<boolean> | boolean,
    private readonly clips?: ChapterService,
    private readonly root?: string,
  ) {}

  async queue(source: CardSource, options: { fresh?: boolean; wait?: boolean; onListed?: (count: number) => void } = {}): Promise<CachedSnapshot> {
    const scope = source.kind
    const last = this.restore(scope)
    if (!options.fresh && !options.wait && last && this.current(last)) {
      options.onListed?.(last.answer.cards.length)
      void this.start(source).catch(() => {})
      return this.withAge(last)
    }
    const running = this.inflight.get(scope)
    if (running) {
      const snapshot = await this.start(source, options.onListed)
      if (this.current(snapshot)) return snapshot
    }
    const snapshot = await this.start(source, options.onListed)
    if (!this.current(snapshot)) throw new Error('The review queue changed during the read.')
    return snapshot
  }

  private current(snapshot: CachedSnapshot) {
    const { scope, cards } = snapshot.answer
    if (this.memory.get(scope) !== snapshot || !snapshot.valid) return false
    const release = scope === 'live' ? readReleases(this.root) : undefined
    return cards.every(row => {
      if (row.packet_version && !row.comment_marks) return false
      const verdict = this.store.latestVerdict(row.card_key, String(row.target_id), release?.results)
      return row.verdict_at === (verdict?.logged_at ?? null)
        && row.result_version === resultVersion(verdict, release?.open[row.card_key])
    })
  }

  invalidate(scope: TinsnipsScope, keys: string[] = []) {
    const snapshot = this.memory.get(scope)
    if (snapshot) {
      snapshot.valid = false
      for (const [id, copy] of snapshot.copies) if (keys.includes(copy.packet.card_key)) snapshot.copies.delete(id)
    }
    this.store.invalidateSnapshots(scope)
    this.inflight.delete(scope)
  }

  latestId(scope: TinsnipsScope): string | null {
    return this.memory.get(scope)?.answer.snapshot_id ?? this.store.latestSnapshot(scope)?.snapshot_id ?? null
  }

  private restore(scope: TinsnipsScope): CachedSnapshot | null {
    const cached = this.memory.get(scope)
    if (cached) return cached
    const saved = this.store.latestSnapshot(scope)
    if (!saved) return null
    const parsed = tinsnipsQueueAnswerSchema.safeParse(saved.payload)
    if (!parsed.success) return null
    const restored = { valid: true, answer: parsed.data, packets: new Map<string, ReviewPacket>(), copies: new Map<string, QueueCopy>() }
    this.memory.set(scope, restored)
    return restored
  }

  private withAge(snapshot: CachedSnapshot): CachedSnapshot {
    const age = Math.max(0, Date.now() - Date.parse(snapshot.answer.taken_at))
    return { ...snapshot, answer: { ...snapshot.answer, age_ms: age, refreshing: true } }
  }

  private start(source: CardSource, onListed?: (count: number) => void): Promise<CachedSnapshot> {
    const scope = source.kind
    const running = this.inflight.get(scope)
    if (running) {
      if (onListed) void this.counts.get(scope)?.then(onListed)
      return running
    }
    const released = scope === 'live' ? releasedResults(this.root) : undefined
    let listed!: (size: number) => void
    this.counts.set(scope, new Promise<number>(resolve => { listed = resolve }))
    const pending = this.read(source, released, count => {
      listed(count)
      onListed?.(count)
    }).then(snapshot => {
      if (this.inflight.get(scope) === pending) {
        this.memory.set(scope, snapshot)
        this.store.saveSnapshot(snapshot.answer.snapshot_id, scope, snapshot.answer)
      }
      return snapshot
    }).finally(() => {
      if (this.inflight.get(scope) === pending) {
        this.inflight.delete(scope)
        this.counts.delete(scope)
      }
    })
    this.inflight.set(scope, pending)
    return pending
  }

  private async read(source: CardSource, released: Record<string, string> | undefined, onListed?: (count: number) => void): Promise<CachedSnapshot> {
    const liveActions = await this.liveActions()
    const config = await loadTinsnipsConfig(this.root ?? getConfigRoot())
    const packets = new Map<string, ReviewPacket>()
    const copies = new Map<string, QueueCopy>()
    const answer = await buildQueueAnswer({
      open: source.kind === 'live' ? readReleases(this.root).open : undefined,
      released, clips: this.clips, onListed, copies, previous: this.memory.get(source.kind)?.copies,
      source,
      store: this.store,
      liveActions,
      packets,
      root: this.root ?? getConfigRoot(),
      liveActionCards: source.kind === 'isolated' ? null : config.liveActionCards,
    })
    return { valid: true, answer, packets, copies }
  }
}

/** Last built card answers. Flags that depend on the visitor are applied per request. */
export class CardKeeper {
  private readonly memory = new Map<string, { answer: TinsnipsCardAnswer; verdict: string }>()
  private readonly inflight = new Map<string, Promise<TinsnipsCardAnswer>>()
  private readonly born = new Map<string, number>()
  private stamp = ''

  private verdictStamp(cardKey: string, live: boolean) {
    return JSON.stringify(this.store.latestVerdict(cardKey, undefined, live ? releasedResults(this.root) : undefined))
  }

  constructor(
    private readonly store: TinsnipsStore,
    private readonly clips?: ChapterService,
    private readonly root?: string,
  ) {}

  private id(scope: TinsnipsScope, cardKey: string) {
    return `${scope}\0${cardKey}`
  }

  drop(scope: TinsnipsScope, keys: string[] = []) {
    const ids = keys.length
      ? keys.map(cardKey => this.id(scope, cardKey))
      : [...new Set([...this.memory.keys(), ...this.inflight.keys(), ...this.born.keys()])].filter(key => key.startsWith(`${scope}\0`))
    for (const id of ids) {
      this.born.set(id, (this.born.get(id) ?? 0) + 1)
      this.memory.delete(id)
      this.inflight.delete(id)
    }
  }

  syncFiles() {
    const next = cardFilesStamp(this.root ?? getConfigRoot())
    if (this.stamp && this.stamp !== next) this.drop('live')
    this.stamp = next
  }

  kept(scope: TinsnipsScope, cardKey: string): TinsnipsCardAnswer | undefined {
    return this.memory.get(this.id(scope, cardKey))?.answer
  }

  async answer(source: CardSource, cardKey: string, snapshotId: string, options: { refresh?: boolean } = {}): Promise<TinsnipsCardAnswer> {
    const scope = source.kind
    if (scope === 'live') this.syncFiles()
    const id = this.id(scope, cardKey)
    const kept = this.memory.get(id)
    if (kept && kept.verdict !== this.verdictStamp(cardKey, scope === 'live')) this.drop(scope, [cardKey])
    const current = this.memory.get(id)
    if (current && !options.refresh) {
      void this.build(source, cardKey, snapshotId).catch(() => {})
      return current.answer
    }
    return this.build(source, cardKey, snapshotId)
  }

  async warm(source: CardSource, cards: Array<{ card_key: string; bucket: string }>, snapshotId: string) {
    const ready = cards.filter(card => card.bucket === 'needs_input' || card.bucket === 'recommended').slice(0, 5)
    for (const card of ready) {
      if (this.kept(source.kind, card.card_key)) continue
      await this.answer(source, card.card_key, snapshotId, { refresh: true }).catch(() => {})
    }
  }

  private build(source: CardSource, cardKey: string, snapshotId: string): Promise<TinsnipsCardAnswer> {
    const id = this.id(source.kind, cardKey)
    const running = this.inflight.get(id)
    if (running) return running
    const born = this.born.get(id) ?? 0
    const pending = buildCardAnswer({
      source,
      store: this.store,
      liveActions: false,
      cardKey,
      snapshotId,
      released: source.kind === 'live' ? releasedResults(this.root) : undefined,
      open: source.kind === 'live' ? readReleases(this.root).open : undefined,
      clips: source.kind === 'live' ? this.clips : undefined,
      root: this.root ?? getConfigRoot(),
    }).then(answer => {
      if ((this.born.get(id) ?? 0) === born && this.inflight.get(id) === pending)
        this.memory.set(id, { answer, verdict: this.verdictStamp(cardKey, source.kind === 'live') })
      return answer
    }).finally(() => {
      if (this.inflight.get(id) === pending) this.inflight.delete(id)
    })
    this.inflight.set(id, pending)
    return pending
  }
}
