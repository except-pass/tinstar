import { releasedResults } from './config'
import { readReleases } from './openPoints'
import type { ReviewPacket } from '../../shared/reviewPacket'
import type { TinsnipsQueueAnswer, TinsnipsScope } from '../../shared/tinsnipsApi'
import type { ChapterService } from './chapters/service'
import type { CardSource } from './source'
import type { TinsnipsStore } from './store'
import { buildQueueAnswer, type QueueCopy } from './queue'

const SNAPSHOT_TTL_MS = 15_000

interface CachedSnapshot {
  expiresAt: number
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

  async queue(source: CardSource, options: { fresh?: boolean; onListed?: (count: number) => void } = {}): Promise<CachedSnapshot> {
    const scope = source.kind
    const released = scope === 'live' ? releasedResults(this.root) : undefined
    const current = (snapshot: CachedSnapshot) => !released || snapshot.answer.cards.every(row =>
      row.verdict_at === (this.store.latestVerdict(row.card_key, String(row.target_id), released)?.logged_at ?? null))
    if (!options.fresh) {
      const cached = this.memory.get(scope)
      if (cached && cached.expiresAt > Date.now() && current(cached)) return cached
      const running = this.inflight.get(scope)
      if (running) {
        if (options.onListed) void this.counts.get(scope)?.then(options.onListed)
        const snapshot = await running
        if (current(snapshot)) return snapshot
      }
    }
    let listed!: (size: number) => void
    this.counts.set(scope, new Promise<number>(resolve => { listed = resolve }))
    const pending = this.read(source, released, count => {
      listed(count)
      options.onListed?.(count)
    }).then(snapshot => {
      if (this.inflight.get(scope) === pending) this.memory.set(scope, snapshot)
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

  invalidate(scope: TinsnipsScope, keys: string[] = []) {
    const snapshot = this.memory.get(scope)
    if (snapshot) {
      snapshot.expiresAt = 0
      for (const [id, copy] of snapshot.copies) if (keys.includes(copy.packet.card_key)) snapshot.copies.delete(id)
    }
    this.inflight.delete(scope)
  }

  latestId(scope: TinsnipsScope): string | null {
    return this.memory.get(scope)?.answer.snapshot_id ?? this.store.latestSnapshot(scope)?.snapshot_id ?? null
  }

  private async read(source: CardSource, released: Record<string, string> | undefined, onListed?: (count: number) => void): Promise<CachedSnapshot> {
    const liveActions = await this.liveActions()
    const packets = new Map<string, ReviewPacket>()
    const copies = new Map<string, QueueCopy>()
    const answer = await buildQueueAnswer({
      open: source.kind === 'live' ? readReleases(this.root).open : undefined,
      released, clips: this.clips, onListed, copies, previous: this.memory.get(source.kind)?.copies,
      source,
      store: this.store,
      liveActions,
      packets,
    })
    this.store.saveSnapshot(answer.snapshot_id, source.kind, answer)
    const cached = { expiresAt: Date.now() + SNAPSHOT_TTL_MS, answer, packets, copies }
    return cached
  }
}
