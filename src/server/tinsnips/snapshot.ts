import { releasedResults } from './config'
import { readReleases } from './openPoints'
import type { ReviewPacket } from '../../shared/reviewPacket'
import { tinsnipsQueueAnswerSchema, type TinsnipsQueueAnswer, type TinsnipsQueueCard, type TinsnipsScope } from '../../shared/tinsnipsApi'
import type { ChapterService } from './chapters/service'
import type { CardListResult, CardSource } from './source'
import type { TinsnipsStore } from './store'
import { buildQueueAnswer, hiddenTestCard, listCards, onlyInTopic, resultVersion, type QueueCopy } from './queue'
import { TopicReader } from './topicReader'
import { loadTinsnipsConfig } from './config'
import { getConfigRoot } from '../configRoot'
import { IsolatedSource } from './isolated'
import { sameComments, topicsForScope } from './topics'

function topicLinesMatch(answer: TinsnipsQueueAnswer, file: ReturnType<typeof topicsForScope>) {
  for (const group of answer.topics ?? []) {
    for (const card of group.cards) {
      const entry = file[card.card_key]
      if (!entry || entry.topic !== group.name || entry.line !== card.line || entry.destination !== card.destination
        || entry.text_version !== card.text_version || !sameComments(entry.comment_marks, card.comment_marks)) return false
    }
  }
  return true
}

interface CachedSnapshot {
  valid: boolean
  answer: TinsnipsQueueAnswer
  packets: Map<string, ReviewPacket>
  copies: Map<string, QueueCopy>
  topicsFile: string
  /** What the answer was built from. A list restored after a restart has none. */
  built?: ListInput
  /** The state of the topic reader that the answer shows. */
  topicVersion?: number
}

interface ListInput {
  listed: CardListResult
  carried: CardListResult['targets']
  rows: Map<string, TinsnipsQueueCard>
  liveActions: boolean
  liveActionCards: string[] | null
  released?: Record<string, string>
  topics: ReturnType<typeof topicsForScope>
}

export class SnapshotKeeper {
  private readonly memory = new Map<TinsnipsScope, CachedSnapshot>()
  private readonly counts = new Map<TinsnipsScope, Promise<number>>()
  private readonly inflight = new Map<TinsnipsScope, Promise<CachedSnapshot>>()
  private readonly topicReader = new TopicReader()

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
      this.topicReader.ensure(source)
      // During a reading the page asks often. The board is not listed again for each of these questions.
      if (!this.topicReader.progress()) void this.start(source).catch(() => {})
      return this.withAge(this.withReading(await this.withTopics(source, last)))
    }
    // While cards are being accepted, a decision can overtake a read. The list is then read again.
    for (let attempt = 0; attempt < 3; attempt++) {
      const snapshot = await this.start(source, options.onListed)
      const latest = this.memory.get(scope) ?? snapshot
      if (this.current(latest, source)) return this.withReading(await this.withTopics(source, latest))
    }
    throw new Error('The review queue changed during the read.')
  }

  private current(snapshot: CachedSnapshot, source: CardSource) {
    const { scope, cards } = snapshot.answer
    if (this.memory.get(scope) !== snapshot || !snapshot.valid) return false
    const release = scope === 'live' ? readReleases(this.root) : undefined
    const file = topicsForScope(scope, this.root ?? getConfigRoot(),
      source instanceof IsolatedSource ? source.sampleTopics : undefined)
    if (snapshot.topicsFile !== JSON.stringify(file) || !topicLinesMatch(snapshot.answer, file)) return false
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
    this.topicReader.invalidate(keys)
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
    const file = topicsForScope(scope, this.root ?? getConfigRoot())
    const restored = { valid: true, answer: parsed.data, packets: new Map<string, ReviewPacket>(), copies: new Map<string, QueueCopy>(),
      topicsFile: topicLinesMatch(parsed.data, file) ? JSON.stringify(file) : '' }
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
    const pending: Promise<CachedSnapshot> = this.read(source, released, count => {
      listed(count)
      onListed?.(count)
    }, () => this.inflight.get(scope) === pending).then(snapshot => {
      if (this.inflight.get(scope) === pending) {
        this.memory.set(scope, snapshot)
        this.store.invalidateSnapshots(scope)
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

  private async read(source: CardSource, released: Record<string, string> | undefined,
    onListed: (count: number) => void, latest: () => boolean): Promise<CachedSnapshot> {
    const liveActions = await this.liveActions()
    const config = await loadTinsnipsConfig(this.root ?? getConfigRoot())
    const liveActionCards = source.kind === 'isolated' ? null : config.liveActionCards
    const topics = topicsForScope(source.kind, this.root ?? getConfigRoot(),
      source instanceof IsolatedSource ? source.sampleTopics : undefined)
    const previous = this.memory.get(source.kind)?.copies
    const listed = await listCards(source)
    onListed(listed.targets.length)
    const wanted = (target: CardListResult['targets'][number]) => onlyInTopic(source, target.key, topics, released)
      && !hiddenTestCard(target.title, target.key, liveActionCards)
    const carried = listed.complete ? [] : this.topicReader.targets().filter(target =>
      wanted(target) && !listed.targets.some(item => item.key === target.key))
    // A read that a decision has overtaken must not bring back an older choice of cards.
    if (latest()) this.topicReader.ensure(source, [...listed.targets.filter(wanted), ...carried], topics)
    return this.build(source, { listed, carried, rows: new Map(), liveActions, liveActionCards, released, topics }, { previous })
  }

  private async build(source: CardSource, input: ListInput, from: { previous?: Map<string, QueueCopy>; held?: CachedSnapshot }): Promise<CachedSnapshot> {
    const { held } = from
    const topicVersion = this.topicReader.version
    const packets = new Map(held?.packets)
    const copies = held?.copies ?? new Map<string, QueueCopy>()
    const rows = new Map<string, TinsnipsQueueCard>()
    const answer = await buildQueueAnswer({
      ...input, source, store: this.store, clips: this.clips, packets, copies, previous: from.previous,
      open: source.kind === 'live' ? readReleases(this.root).open : undefined,
      root: this.root ?? getConfigRoot(),
      topicCopy: target => this.topicReader.copy(target),
      keptRows: held && input.rows, rows,
      // The board was not listed again, so the list keeps its age.
      now: held && (() => held.answer.taken_at),
    })
    answer.topics = this.readingTopics(answer.topics, topicVersion)
    return { valid: true, answer, packets, copies, topicsFile: JSON.stringify(input.topics), built: { ...input, rows }, topicVersion }
  }

  /** The same list with the finished cards that were read since it was built. Nothing is read for it. */
  private async withTopics(source: CardSource, held: CachedSnapshot): Promise<CachedSnapshot> {
    if (!held.built || held.topicVersion === this.topicReader.version) return held
    const scope = source.kind
    const next = await this.build(source, held.built, { held })
    // Another answer was faster, or a decision came in between. That list stays the one in memory.
    if (this.memory.get(scope) !== held || !held.valid) return this.memory.get(scope) ?? next
    this.memory.set(scope, next)
    // Both have the same time. Only the newer one may be restored after a restart.
    this.store.invalidateSnapshots(scope)
    this.store.saveSnapshot(next.answer.snapshot_id, scope, next.answer)
    return next
  }

  /** Says per topic how many cards are still to be read. A topic is also named before its first card is there. */
  private readingTopics(topics: TinsnipsQueueAnswer['topics'], version: number) {
    const reading = this.topicReader.topicsReading(version)
    const listed = (topics ?? []).map(group => ({ ...group, reading: reading.get(group.name) }))
    const names = new Set(listed.map(group => group.name))
    return [...listed, ...[...reading].filter(([name]) => !names.has(name)).map(([name, left]) => ({ name, cards: [], reading: left }))]
      .filter(group => group.cards.length || group.reading)
  }

  /** Adds how far the reading is at this moment. */
  private withReading(snapshot: CachedSnapshot): CachedSnapshot {
    const { topics_reading: _reading, topic_unread: _unread, ...answer } = snapshot.answer
    const unread = this.topicReader.unread()
    const total = this.topicReader.targets().length
    // A card that arrived while this answer was built is in the next one, so the page must ask again.
    const reading = this.topicReader.progress()
      ?? (snapshot.built && snapshot.topicVersion !== this.topicReader.version ? { done: total, total } : undefined)
    return { ...snapshot, answer: { ...answer,
      // A list restored after a restart keeps the numbers it was saved with.
      ...(snapshot.topicVersion === undefined ? {} : { topics: this.readingTopics(answer.topics, snapshot.topicVersion) }),
      ...(reading ? { refreshing: true, topics_reading: reading } : {}),
      ...(unread.length ? { topic_unread: unread } : {}) } }
  }
}
