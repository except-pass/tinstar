import { releasedResults } from './config'
import { readReleases } from './openPoints'
import type { ReviewPacket } from '../../shared/reviewPacket'
import { tinsnipsQueueAnswerSchema, type TinsnipsQueueAnswer, type TinsnipsScope } from '../../shared/tinsnipsApi'
import type { ChapterService } from './chapters/service'
import type { CardListResult, CardSource } from './source'
import type { TinsnipsStore } from './store'
import { buildQueueAnswer, cardHold, resultVersion, reusable, type QueueCopy } from './queue'
import { runWithConcurrency } from '../inspector/reader'
import { loadTinsnipsConfig } from './config'
import { getConfigRoot } from '../configRoot'
import { IsolatedSource } from './isolated'
import { topicsForScope } from './topics'

interface CachedSnapshot {
  valid: boolean
  answer: TinsnipsQueueAnswer
  packets: Map<string, ReviewPacket>
  copies: Map<string, QueueCopy>
  topicsFile: string
  pendingTopics?: CardListResult['targets']
  liveActions?: boolean
  liveActionCards?: string[] | null
  released?: Record<string, string>
  topics?: ReturnType<typeof topicsForScope>
}

export class SnapshotKeeper {
  private readonly memory = new Map<TinsnipsScope, CachedSnapshot>()
  private readonly counts = new Map<TinsnipsScope, Promise<number>>()
  private readonly inflight = new Map<TinsnipsScope, Promise<CachedSnapshot>>()
  private readonly topicFill = new Map<TinsnipsScope, Promise<void>>()

  constructor(
    private readonly store: TinsnipsStore,
    private readonly liveActions: () => Promise<boolean> | boolean,
    private readonly clips?: ChapterService,
    private readonly root?: string,
  ) {}

  async queue(source: CardSource, options: { fresh?: boolean; wait?: boolean; onListed?: (count: number) => void } = {}): Promise<CachedSnapshot> {
    const scope = source.kind
    const last = this.restore(scope)
    if (!options.fresh && !options.wait && last && this.current(last, source)) {
      options.onListed?.(last.answer.cards.length)
      void this.start(source).catch(() => {})
      return this.withAge(last)
    }
    if (options.wait && this.topicFill.get(scope) && !this.inflight.get(scope)) {
      await this.topicFill.get(scope)
      const filled = this.memory.get(scope)
      if (filled && this.current(filled, source)) return filled
    }
    const snapshot = await this.start(source, options.onListed)
    if (options.wait) await this.topicFill.get(scope)
    const latest = this.memory.get(scope) ?? snapshot
    if (!this.current(latest, source)) throw new Error('The review queue changed during the read.')
    return latest
  }

  private current(snapshot: CachedSnapshot, source: CardSource) {
    const { scope, cards } = snapshot.answer
    if (this.memory.get(scope) !== snapshot || !snapshot.valid) return false
    const release = scope === 'live' ? readReleases(this.root) : undefined
    const topicsFile = JSON.stringify(topicsForScope(scope, this.root ?? getConfigRoot(),
      source instanceof IsolatedSource ? source.sampleTopics : undefined))
    if (snapshot.topicsFile !== topicsFile) return false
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
    this.topicFill.delete(scope)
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
    const restored = { valid: true, answer: parsed.data, packets: new Map<string, ReviewPacket>(), copies: new Map<string, QueueCopy>(),
      topicsFile: JSON.stringify(topicsForScope(scope, this.root ?? getConfigRoot())) }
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
        if (snapshot.pendingTopics?.length) {
          const fill = this.fillTopics(source, snapshot).finally(() => {
            if (this.topicFill.get(scope) === fill) this.topicFill.delete(scope)
          })
          this.topicFill.set(scope, fill)
        }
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
    const pendingTopics: CardListResult['targets'] = []
    const topics = topicsForScope(source.kind, this.root ?? getConfigRoot(),
      source instanceof IsolatedSource ? source.sampleTopics : undefined)
    const answer = await buildQueueAnswer({
      open: source.kind === 'live' ? readReleases(this.root).open : undefined,
      released, clips: this.clips, onListed, copies, previous: this.memory.get(source.kind)?.copies,
      source,
      store: this.store,
      liveActions,
      packets,
      root: this.root ?? getConfigRoot(),
      liveActionCards: source.kind === 'isolated' ? null : config.liveActionCards,
      topics,
      deferTopicReads: source.kind === 'live',
      pendingTopics,
    })
    const snapshot: CachedSnapshot = { valid: true, answer, packets, copies,
      topicsFile: JSON.stringify(topics) }
    if (pendingTopics.length) snapshot.answer = { ...answer, refreshing: true,
      topics_reading: { done: 0, total: pendingTopics.length } }
    snapshot.pendingTopics = pendingTopics
    snapshot.liveActions = liveActions
    snapshot.liveActionCards = config.liveActionCards
    snapshot.released = released
    snapshot.topics = topics
    return snapshot
  }

  /** Reads only the cards named in topics.json, three at a time, after the list is already served. */
  private async fillTopics(source: CardSource, snapshot: CachedSnapshot) {
    const pending = snapshot.pendingTopics ?? []
    const failed = new Map<string, string>()
    let done = 0
    const publish = () => {
      if (this.memory.get(source.kind) !== snapshot) return
      snapshot.answer = { ...snapshot.answer, refreshing: true, topics_reading: { done, total: pending.length } }
    }
    publish()
    await runWithConcurrency(pending, 3, async target => {
      try {
        const packet = await source.readPacket(target)
        const hold = cardHold(packet, await source.readHold?.(target))
        const facts = await source.readFacts?.(target).catch(() => null) ?? null
        snapshot.packets.set(target.key, packet)
        if (reusable(packet, hold, facts, Boolean(source.readFacts)))
          snapshot.copies.set(target.id, { lastEdited: target.lastEdited ?? '', packet, facts, hold })
      } catch {
        failed.set(target.key, target.title)
      } finally {
        done += 1
        publish()
      }
    })
    const packets = new Map<string, ReviewPacket>()
    const copies = new Map<string, QueueCopy>()
    const answer = await buildQueueAnswer({
      open: source.kind === 'live' ? readReleases(this.root).open : undefined,
      released: snapshot.released, clips: this.clips, copies, previous: snapshot.copies,
      source, store: this.store, liveActions: Boolean(snapshot.liveActions), packets,
      root: this.root ?? getConfigRoot(),
      liveActionCards: source.kind === 'isolated' ? null : snapshot.liveActionCards ?? null,
      topics: snapshot.topics, deferTopicReads: source.kind === 'live',
    })
    if (!snapshot.valid) return
    const current = this.memory.get(source.kind)
    if (current && current !== snapshot && current.answer.snapshot_id !== snapshot.answer.snapshot_id) return
    const listed = new Set((answer.topics ?? []).flatMap(group => group.cards.map(card => card.card_key)))
    const unread = pending.flatMap(target => {
      if (listed.has(target.key)) return []
      const row = answer.cards.find(card => card.card_key === target.key)
      if (!failed.has(target.key) && row?.packet_version && row.read_status === 'found') return []
      return [{ card_key: target.key, title: failed.get(target.key) ?? target.title }]
    })
    const finished = unread.length ? { ...answer, topic_unread: unread } : answer
    const next = { valid: true, answer: finished, packets, copies: copies.size ? copies : snapshot.copies, topicsFile: snapshot.topicsFile }
    this.memory.set(source.kind, next)
    this.store.saveSnapshot(finished.snapshot_id, source.kind, finished)
  }
}
