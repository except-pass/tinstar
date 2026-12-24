import type { ReviewPacket } from '../../shared/reviewPacket'
import { tinsnipsQueueAnswerSchema, type TinsnipsCardAnswer, type TinsnipsQueueAnswer, type TinsnipsScope } from '../../shared/tinsnipsApi'
import type { ChapterService } from './chapters/service'
import type { CardSource } from './source'
import type { TinsnipsStore } from './store'
import { buildCardAnswer, buildQueueAnswer, localInputs, resultVersion, withSourceRead, type QueueCopy } from './queue'
import { loadTinsnipsConfig, releasedResults } from './config'
import { getConfigRoot } from '../configRoot'
import { runWithConcurrency } from '../inspector/reader'
import { readReleases } from './openPoints'
import { TinsnipsNotFoundError } from './errors'

interface CachedSnapshot {
  valid: boolean
  answer: TinsnipsQueueAnswer
  packets: Map<string, ReviewPacket>
  copies: Map<string, QueueCopy>
  inputs: Map<string, string>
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

  listedCard(scope: TinsnipsScope, cardKey: string) {
    this.restore(scope)
    return this.memory.get(scope)?.answer.cards.find(card => card.card_key === cardKey)
  }

  private restore(scope: TinsnipsScope): CachedSnapshot | null {
    const cached = this.memory.get(scope)
    if (cached) return cached
    const saved = this.store.latestSnapshot(scope)
    if (!saved) return null
    const parsed = tinsnipsQueueAnswerSchema.safeParse(saved.payload)
    if (!parsed.success) return null
    const restored = { valid: true, answer: parsed.data, packets: new Map<string, ReviewPacket>(), copies: new Map<string, QueueCopy>(), inputs: new Map<string, string>() }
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
    const previous = this.memory.get(source.kind)
    const answer = await buildQueueAnswer({
      open: source.kind === 'live' ? readReleases(this.root).open : undefined,
      released, clips: this.clips, onListed, copies, previous: previous?.copies,
      previousAnswer: previous?.answer, previousInputs: previous?.inputs,
      source,
      store: this.store,
      liveActions,
      packets,
      root: this.root ?? getConfigRoot(),
      liveActionCards: source.kind === 'isolated' ? null : config.liveActionCards,
    })
    if (previous && answer === previous.answer) return previous
    const inputs = new Map<string, string>()
    const live = source.kind === 'live'
    const root = this.root ?? getConfigRoot()
    for (const row of answer.cards) inputs.set(row.card_key, localInputs(row.card_key, this.store, live, root))
    return { valid: true, answer, packets, copies, inputs }
  }
}

type KeptRow = { answer: TinsnipsCardAnswer; inputs: string; complete: boolean }

/** Last built card answers. Flags that depend on the visitor are applied per request. */
export class CardKeeper {
  private readonly memory = new Map<string, KeptRow>()
  private readonly inflight = new Map<string, { pending: Promise<TinsnipsCardAnswer>; inputs: string }>()
  private readonly born = new Map<string, number>()

  constructor(
    private readonly store: TinsnipsStore,
    private readonly clips: ChapterService | undefined,
    private readonly root: string | undefined,
    private readonly scope: TinsnipsScope,
  ) {}

  private id(cardKey: string) {
    return cardKey
  }

  private inputs(cardKey: string) {
    return localInputs(cardKey, this.store, this.scope === 'live', this.root ?? getConfigRoot())
  }

  drop(_scope: TinsnipsScope, keys: string[] = []) {
    const ids = keys.length ? keys : [...new Set([...this.memory.keys(), ...this.inflight.keys(), ...this.born.keys()])]
    for (const id of ids) {
      this.born.set(id, (this.born.get(id) ?? 0) + 1)
      this.memory.delete(id)
      this.inflight.delete(id)
    }
  }

  kept(_scope: TinsnipsScope, cardKey: string): TinsnipsCardAnswer | undefined {
    const row = this.memory.get(this.id(cardKey))
    return row && row.inputs === this.inputs(cardKey) ? row.answer : undefined
  }

  async answer(source: CardSource, cardKey: string, snapshotId: string, options: { refresh?: boolean } = {}): Promise<TinsnipsCardAnswer> {
    const id = this.id(cardKey)
    const inputs = this.inputs(cardKey)
    const kept = this.memory.get(id)
    if (kept && kept.inputs === inputs && !options.refresh) {
      void this.build(source, cardKey, snapshotId, false).catch(() => {})
      return kept.answer
    }
    try {
      return await this.build(source, cardKey, snapshotId, true)
    } catch (error) {
      if (error instanceof TinsnipsNotFoundError) {
        this.drop(source.kind, [cardKey])
        throw error
      }
      const last = this.memory.get(id)
      if (last && last.inputs === inputs) return last.answer
      throw error
    }
  }

  async warm(source: CardSource, cards: Array<{ card_key: string; text_version?: string; comment_marks?: unknown }>, snapshotId: string) {
    await runWithConcurrency(cards, 2, async card => {
      try {
        const kept = this.memory.get(card.card_key)
        const inputs = this.inputs(card.card_key)
        if (kept && kept.inputs === inputs
          && (card.text_version == null || kept.answer.text_version === card.text_version)
          && (card.comment_marks == null || JSON.stringify(kept.answer.packet.comment_marks ?? []) === JSON.stringify(card.comment_marks ?? []))) return
        await this.build(source, card.card_key, snapshotId, false)
      } catch { }
    })
  }

  private remember(cardKey: string, born: number, inputs: string, answer: TinsnipsCardAnswer, complete: boolean) {
    if ((this.born.get(cardKey) ?? 0) !== born) return this.memory.get(cardKey)?.answer ?? answer
    try { if (this.inputs(cardKey) !== inputs) return answer } catch { return answer }
    const last = this.memory.get(cardKey)
    if (!complete) {
      if (last && last.complete && last.inputs === inputs) return last.answer
      return answer
    }
    this.memory.set(cardKey, { answer, inputs, complete: true })
    return answer
  }

  private build(source: CardSource, cardKey: string, snapshotId: string, opening: boolean): Promise<TinsnipsCardAnswer> {
    const inputs = this.inputs(cardKey)
    const running = this.inflight.get(cardKey)
    if (running && running.inputs === inputs) return running.pending
    const born = this.born.get(cardKey) ?? 0
    const pending: Promise<TinsnipsCardAnswer> = withSourceRead(() => buildCardAnswer({
      source,
      store: this.store,
      liveActions: false,
      cardKey,
      snapshotId,
      released: source.kind === 'live' ? releasedResults(this.root) : undefined,
      open: source.kind === 'live' ? readReleases(this.root).open : undefined,
      clips: source.kind === 'live' ? this.clips : undefined,
      root: this.root ?? getConfigRoot(),
    }), opening).then(({ answer, complete }) =>
      this.remember(cardKey, born, inputs, answer, complete)
    ).finally(() => {
      if (this.inflight.get(cardKey)?.pending === pending) this.inflight.delete(cardKey)
    })
    this.inflight.set(cardKey, { pending, inputs })
    return pending
  }
}
