import { chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { releasedResults } from './config'
import { readReleases } from './openPoints'
import type { ReviewPacket } from '../../shared/reviewPacket'
import { tinsnipsQueueAnswerSchema, type TinsnipsCardAnswer, type TinsnipsQueueAnswer, type TinsnipsScope } from '../../shared/tinsnipsApi'
import type { ChapterService } from './chapters/service'
import type { CardListResult, CardSource } from './source'
import type { TinsnipsStore } from './store'
import { buildCardAnswer, buildQueueAnswer, resultVersion, type QueueCopy } from './queue'
import { loadTinsnipsConfig, loadTinsnipsConfigSync } from './config'
import { getConfigRoot } from '../configRoot'
import { runWithConcurrency } from '../inspector/reader'
import { tinsnipsCardAnswerSchema } from '../../shared/tinsnipsApi'
import { IsolatedSource } from './isolated'
import { sameComments, topicsForScope } from './topics'
import { textVersion } from './savedInput'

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
  private readonly cards: CardKeeper

  constructor(
    private readonly store: TinsnipsStore,
    private readonly liveActions: () => Promise<boolean> | boolean,
    private readonly clips?: ChapterService,
    private readonly root?: string,
    cards?: CardKeeper,
  ) {
    this.cards = cards ?? new CardKeeper(store, clips, root)
  }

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
        if (this.needsTopicFill(snapshot)) {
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

  private needsTopicFill(snapshot: CachedSnapshot) {
    if (snapshot.pendingTopics?.length) return true
    const named = snapshot.topics ?? {}
    return snapshot.answer.cards.some(card => Boolean(named[card.card_key]) && !snapshot.released?.[card.card_key])
  }

  private keptTopic(scope: TinsnipsScope, topics: ReturnType<typeof topicsForScope>, cardKey: string) {
    const kept = this.cards.kept(scope, cardKey)
    const entry = topics[cardKey]
    if (!kept || !entry) return undefined
    if (textVersion(kept.packet) !== entry.text_version || !sameComments(kept.packet.comment_marks, entry.comment_marks))
      return undefined
    return { packet: kept.packet, hold: kept.hold }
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
      keptTopic: cardKey => this.keptTopic(source.kind, topics, cardKey),
    })
    const snapshot: CachedSnapshot = { valid: true, answer, packets, copies,
      topicsFile: JSON.stringify(topics) }
    snapshot.pendingTopics = pendingTopics
    snapshot.released = released
    snapshot.topics = topics
    if (this.needsTopicFill(snapshot)) snapshot.answer = { ...answer, refreshing: true }
    snapshot.liveActions = liveActions
    snapshot.liveActionCards = config.liveActionCards
    return snapshot
  }

  /** Reads topic cards through CardKeeper, two at a time, after the list is already served. */
  private async fillTopics(source: CardSource, snapshot: CachedSnapshot) {
    const listed = await source.listReviewCards().catch(() => ({ targets: [] as CardListResult['targets'] }))
    const named = snapshot.topics ?? {}
    const targets = listed.targets.filter(target => Boolean(named[target.key]) && !snapshot.released?.[target.key])
    await Promise.all(targets.map(async target => {
      try {
        const card = await this.cards.answer(source, target.key, snapshot.answer.snapshot_id, { refresh: true })
        snapshot.packets.set(target.key, card.packet)
        if (!card.packet.read_failed)
          snapshot.copies.set(target.id, { lastEdited: target.lastEdited ?? '', packet: card.packet, facts: null, hold: card.hold })
      } catch { /* The card stays out of its topic until a later read succeeds. */ }
    }))
    const packets = new Map<string, ReviewPacket>()
    const copies = new Map<string, QueueCopy>()
    const answer = await buildQueueAnswer({
      open: source.kind === 'live' ? readReleases(this.root).open : undefined,
      released: snapshot.released, clips: this.clips, copies, previous: snapshot.copies,
      source, store: this.store, liveActions: Boolean(snapshot.liveActions), packets,
      root: this.root ?? getConfigRoot(),
      liveActionCards: source.kind === 'isolated' ? null : snapshot.liveActionCards ?? null,
      topics: snapshot.topics, deferTopicReads: source.kind === 'live',
      keptTopic: cardKey => this.keptTopic(source.kind, snapshot.topics ?? {}, cardKey),
    })
    if (!snapshot.valid) return
    const current = this.memory.get(source.kind)
    if (current && current !== snapshot && current.answer.snapshot_id !== snapshot.answer.snapshot_id) return
    const next = { valid: true, answer, packets, copies: copies.size ? copies : snapshot.copies, topicsFile: snapshot.topicsFile }
    this.memory.set(source.kind, next)
    this.store.saveSnapshot(answer.snapshot_id, source.kind, answer)
  }
}

const RETRY_MS = [2000, 5000, 10000, 20000]

function readStatus(error: unknown): number {
  if (error && typeof error === 'object' && 'status' in error && typeof (error as { status: unknown }).status === 'number')
    return (error as { status: number }).status
  return 0
}

function retryWait(error: unknown, attempt: number): number | null {
  const status = readStatus(error)
  if (status !== 429 && status !== 503) return null
  const named = error && typeof error === 'object' && 'retryAfterMs' in error ? (error as { retryAfterMs?: number }).retryAfterMs : undefined
  if (typeof named === 'number' && Number.isFinite(named)) return Math.max(0, named)
  return RETRY_MS[Math.min(attempt, RETRY_MS.length - 1)]!
}

/** Last built card answers. Flags that depend on the visitor are applied per request. */
export class CardKeeper {
  private readonly memory = new Map<string, { answer: TinsnipsCardAnswer; verdict: string }>()
  private readonly inflight = new Map<string, { pending: Promise<TinsnipsCardAnswer>; retry: boolean }>()
  private readonly born = new Map<string, number>()
  private stamp = ''
  private running = 0
  private readonly waiting: Array<() => void> = []

  private verdictStamp(cardKey: string, live: boolean) {
    return JSON.stringify(this.store.latestVerdict(cardKey, undefined, live ? releasedResults(this.root) : undefined))
  }

  constructor(
    private readonly store: TinsnipsStore,
    private readonly clips?: ChapterService,
    private readonly root?: string,
  ) {
    this.restore()
  }

  private file() {
    return join(this.root ?? getConfigRoot(), 'tinsnips', 'card-answers.json')
  }

  private restore() {
    try {
      const saved = JSON.parse(readFileSync(this.file(), 'utf8')) as Record<string, { answer: unknown; verdict: string }>
      for (const [id, row] of Object.entries(saved)) {
        const parsed = tinsnipsCardAnswerSchema.safeParse(row.answer)
        if (parsed.success) this.memory.set(id, { answer: parsed.data, verdict: row.verdict })
      }
    } catch { /* first start or unreadable file: rebuild on the next read */ }
  }

  private persist() {
    const dir = join(this.root ?? getConfigRoot(), 'tinsnips')
    const target = this.file()
    const tmp = join(dir, `.card-answers.${process.pid}.tmp`)
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.memory)), { mode: 0o600 })
      chmodSync(tmp, 0o600)
      renameSync(tmp, target)
    } catch {
      try { unlinkSync(tmp) } catch { /* a missing write still leaves the in-memory answer */ }
    }
  }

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
    this.persist()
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
      void this.build(source, cardKey, snapshotId, true).catch(() => {})
      return current.answer
    }
    const retry = Boolean(options.refresh)
    try {
      return await this.build(source, cardKey, snapshotId, retry)
    } catch (error) {
      const last = this.memory.get(id)?.answer
      if (last) {
        void this.build(source, cardKey, snapshotId, true).catch(() => {})
        return last
      }
      if (!retry) void this.build(source, cardKey, snapshotId, true).catch(() => {})
      throw error
    }
  }

  async warm(source: CardSource, cards: Array<{ card_key: string }>, snapshotId: string) {
    await runWithConcurrency(cards, 2, async card => {
      if (this.kept(source.kind, card.card_key)) return
      await this.answer(source, card.card_key, snapshotId, { refresh: true }).catch(() => {})
    })
  }

  private async slot() {
    while (this.running >= 2) await new Promise<void>(resolve => this.waiting.push(resolve))
    this.running++
  }

  private free() {
    this.running--
    this.waiting.shift()?.()
  }

  private async readOnce(source: CardSource, cardKey: string, snapshotId: string, retry: boolean) {
    for (let attempt = 0; ; attempt++) {
      await this.slot()
      let wait: number | null = null
      try {
        return await buildCardAnswer({
          source,
          store: this.store,
          liveActions: false,
          cardKey,
          snapshotId,
          released: source.kind === 'live' ? releasedResults(this.root) : undefined,
          open: source.kind === 'live' ? readReleases(this.root).open : undefined,
          clips: source.kind === 'live' ? this.clips : undefined,
          root: this.root ?? getConfigRoot(),
        })
      } catch (error) {
        wait = retry ? retryWait(error, attempt) : null
        if (wait == null || attempt >= RETRY_MS.length) throw error
      } finally {
        this.free()
      }
      await new Promise(resolve => setTimeout(resolve, wait))
    }
  }

  private remember(id: string, born: number, pending: Promise<TinsnipsCardAnswer> | null, cardKey: string, live: boolean, answer: TinsnipsCardAnswer) {
    if ((this.born.get(id) ?? 0) === born && (pending == null || this.inflight.get(id)?.pending === pending)) {
      this.memory.set(id, { answer, verdict: this.verdictStamp(cardKey, live) })
      this.persist()
    }
    return answer
  }

  private build(source: CardSource, cardKey: string, snapshotId: string, retry = false): Promise<TinsnipsCardAnswer> {
    const id = this.id(source.kind, cardKey)
    const running = this.inflight.get(id)
    if (running && (retry || !running.retry)) return running.pending
    const born = this.born.get(id) ?? 0
    if (!retry && running?.retry) {
      return this.readOnce(source, cardKey, snapshotId, false).then(answer =>
        this.remember(id, born, null, cardKey, source.kind === 'live', answer))
    }
    const pending: Promise<TinsnipsCardAnswer> = this.readOnce(source, cardKey, snapshotId, retry).then(answer =>
      this.remember(id, born, pending, cardKey, source.kind === 'live', answer)
    ).finally(() => {
      if (this.inflight.get(id)?.pending === pending) this.inflight.delete(id)
    })
    this.inflight.set(id, { pending, retry })
    return pending
  }
}
