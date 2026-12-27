import type { ReviewPacket } from '../../shared/reviewPacket'
import { LIVE_ACTIONS_OFF_MESSAGE, TINSNIPS_API_SCHEMA, tinsnipsQueueAnswerSchema, type TinsnipsCardAnswer, type TinsnipsQueueAnswer, type TinsnipsQueueCard, type TinsnipsScope } from '../../shared/tinsnipsApi'
import type { ChapterService } from './chapters/service'
import type { CardListResult, CardSource } from './source'
import type { TinsnipsStore } from './store'
import { buildCardAnswer, buildQueueAnswer, hiddenTestCard, listCards, localFiles, localInputs, onlyInTopic, openFirst, resultVersion, topicAnswer, withSourceRead, type QueueCopy } from './queue'
import { cardReady } from './ready'
import { runWithConcurrency } from '../inspector/reader'
import { TinsnipsNotFoundError } from './errors'
import { readReleases } from './openPoints'
import { TopicReader } from './topicReader'
import { loadTinsnipsConfig, releasedResults } from './config'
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

const COLD_PARTIAL_MIN_READABLE = 16
const COLD_PARTIAL_WAIT_MS = 300

function placeholderRow(
  target: CardListResult['targets'][number],
  source: CardSource,
  store: TinsnipsStore,
  released: Record<string, string> | undefined,
  open: Record<string, ReturnType<typeof readReleases>['open'][string]> | undefined,
  liveActions: boolean,
  liveActionCards: string[] | null,
): TinsnipsQueueCard {
  const saved = store.latestVerdict(target.key, target.id, released)
  const allowed = source.kind === 'isolated' || (liveActionCards == null
    ? liveActions
    : liveActions && liveActionCards.includes(target.key))
  return {
    card_key: target.key,
    card_title: target.title,
    contract_version: null,
    target_id: target.id,
    verdict_at: saved?.logged_at ?? null,
    result_version: resultVersion(saved, open?.[target.key]),
    area: '',
    poster_url: null,
    card_url: null,
    review_cycle_id: null,
    packet_version: null,
    build_revision: null,
    bucket: 'gathering',
    eligible: false,
    destination: null,
    remaining_question: null,
    owner_question: null,
    question_incomplete: false,
    hold: null,
    skip_path: null,
    media_status: 'missing',
    record_kind: source.kind,
    record_label: source.label,
    verdict_currency: saved ? 'stale' : 'missing',
    verdict_stale_reason: null,
    read_status: 'found',
    live_action_allowed: allowed,
  }
}
interface CachedSnapshot {
  valid: boolean
  answer: TinsnipsQueueAnswer
  packets: Map<string, ReviewPacket>
  copies: Map<string, QueueCopy>
  /** The local inputs that each row was built from. */
  inputs: Map<string, string>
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
  private readonly early = new Map<TinsnipsScope, Promise<CachedSnapshot>>()
  private readonly topicReader = new TopicReader()

  constructor(
    private readonly store: TinsnipsStore,
    private readonly liveActions: () => Promise<boolean> | boolean,
    private readonly clips?: ChapterService,
    private readonly root?: string,
    private readonly onTargetsListed?: (targets: CardListResult['targets'], packets?: Map<string, ReviewPacket>) => void,
  ) {}

  async queue(source: CardSource, options: { fresh?: boolean; wait?: boolean; onListed?: (count: number) => void } = {}): Promise<CachedSnapshot> {
    const scope = source.kind
    const last = this.restore(scope)
    if (!options.fresh && !options.wait && last && this.current(last, source)) {
      options.onListed?.(last.answer.cards.length)
      this.topicReader.ensure(source)
      // During a reading the page asks often. The board is not listed again for each of these questions.
      if (!this.topicReader.progress() && !this.inflight.has(scope)) void this.start(source).catch(() => {})
      return this.withAge(this.withReading(await this.withTopics(source, last)))
    }
    const allowPartial = !options.fresh && !options.wait && !last
    // While cards are being accepted, a decision can overtake a read. The list is then read again.
    let latest: CachedSnapshot | undefined
    for (let attempt = 0; attempt < 3; attempt++) {
      const snapshot = await this.start(source, options.onListed, allowPartial)
      if (allowPartial && snapshot.answer.refreshing && this.inflight.has(scope)) {
        return this.withReading(await this.withTopics(source, snapshot))
      }
      latest = this.memory.get(scope) ?? snapshot
      if (this.current(latest, source)) return this.withReading(await this.withTopics(source, latest))
    }
    const fallback = this.memory.get(scope) ?? last ?? latest!
    this.topicReader.ensure(source)
    void this.start(source).catch(() => {})
    return this.withAge(this.withReading(await this.withTopics(source, fallback)))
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
      for (const key of keys) snapshot.inputs.delete(key)
      for (const [id, copy] of snapshot.copies) if (keys.includes(copy.packet.card_key)) snapshot.copies.delete(id)
    }
    this.store.invalidateSnapshots(scope)
    this.inflight.delete(scope)
    this.early.delete(scope)
    this.topicReader.invalidate(keys)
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
    const root = this.root ?? getConfigRoot()
    const file = topicsForScope(scope, root)
    const files = localFiles(scope === 'live', root)
    const matching = parsed.data.cards.filter(row => row.media_status !== 'inaccessible' && row.hold?.kind !== 'unreadable'
      && row.result_version === resultVersion(this.store.latestVerdict(row.card_key, String(row.target_id), files?.results), files?.open?.[row.card_key]))
    const restored = { valid: true, answer: parsed.data, packets: new Map<string, ReviewPacket>(), copies: new Map<string, QueueCopy>(),
      inputs: new Map(matching.map(row => [row.card_key, localInputs(row.card_key, this.store, files, root)])), topicsFile: topicLinesMatch(parsed.data, file) ? JSON.stringify(file) : '' }
    this.memory.set(scope, restored)
    return restored
  }

  private withAge(snapshot: CachedSnapshot): CachedSnapshot {
    const age = Math.max(0, Date.now() - Date.parse(snapshot.answer.taken_at))
    return { ...snapshot, answer: { ...snapshot.answer, age_ms: age, refreshing: true } }
  }

  private start(source: CardSource, onListed?: (count: number) => void, allowPartial = false): Promise<CachedSnapshot> {
    const scope = source.kind
    const running = this.inflight.get(scope)
    if (running) {
      if (onListed) void this.counts.get(scope)?.then(onListed)
      return (allowPartial && this.early.get(scope)) || running
    }
    const released = scope === 'live' ? releasedResults(this.root) : undefined
    let listed!: (size: number) => void
    this.counts.set(scope, new Promise<number>(resolve => { listed = resolve }))
    let resolveEarly!: (snapshot: CachedSnapshot) => void
    let rejectEarly!: (error: unknown) => void
    const earlyPromise = new Promise<CachedSnapshot>((resolve, reject) => {
      resolveEarly = resolve
      rejectEarly = reject
    })
    if (!allowPartial) void earlyPromise.catch(() => {})
    const emitEarly = (snapshot: CachedSnapshot) => {
      if (this.inflight.get(scope) === pending && !this.memory.has(scope)) {
        this.memory.set(scope, snapshot)
        this.store.saveSnapshot(snapshot.answer.snapshot_id, scope, snapshot.answer)
      }
      resolveEarly(snapshot)
    }
    const pending: Promise<CachedSnapshot> = this.read(source, released, count => {
      listed(count)
      onListed?.(count)
    }, () => this.inflight.get(scope) === pending, emitEarly).then(snapshot => {
      if (this.inflight.get(scope) === pending) {
        this.memory.set(scope, snapshot)
        this.store.invalidateSnapshots(scope)
        this.store.saveSnapshot(snapshot.answer.snapshot_id, scope, snapshot.answer)
      }
      resolveEarly(snapshot)
      return snapshot
    }).catch(err => {
      rejectEarly(err)
      throw err
    }).finally(() => {
      if (this.inflight.get(scope) === pending) {
        this.inflight.delete(scope)
        this.early.delete(scope)
        this.counts.delete(scope)
      }
    })
    this.inflight.set(scope, pending)
    this.early.set(scope, earlyPromise)
    return allowPartial ? earlyPromise : pending
  }

  private async read(source: CardSource, released: Record<string, string> | undefined,
    onListed: (count: number) => void, latest: () => boolean, onEarly?: (snapshot: CachedSnapshot) => void): Promise<CachedSnapshot> {
    const liveActions = await this.liveActions()
    const config = await loadTinsnipsConfig(this.root ?? getConfigRoot())
    const liveActionCards = source.kind === 'isolated' ? null : config.liveActionCards
    const topics = topicsForScope(source.kind, this.root ?? getConfigRoot(),
      source instanceof IsolatedSource ? source.sampleTopics : undefined)
    const rawListed = await listCards(source)
    if (source.kind === 'live') {
      this.onTargetsListed?.(rawListed.targets)
    }
    const topicRank = new Map(Object.keys(topics).map((key, index) => [key, index]))
    const prioritizedTargets = [...rawListed.targets].sort((a, b) => {
      const ta = topicRank.get(a.key)
      const tb = topicRank.get(b.key)
      if (ta !== undefined || tb !== undefined) {
        if (ta === undefined) return 1
        if (tb === undefined) return -1
        return ta - tb
      }
      const sa = this.store.latestVerdict(a.key, a.id, released)
      const sb = this.store.latestVerdict(b.key, b.id, released)
      const ia = Boolean(sa && this.store.isIntakeVerdict(a.key, sa.logged_at))
      const ib = Boolean(sb && this.store.isIntakeVerdict(b.key, sb.logged_at))
      const ra = cardReady(a.key, sa, released, source.kind === 'live', ia) ? 0 : 1
      const rb = cardReady(b.key, sb, released, source.kind === 'live', ib) ? 0 : 1
      return ra - rb
    })
    const listed: CardListResult = { ...rawListed, targets: prioritizedTargets }
    const previous = this.memory.get(source.kind)
    onListed(listed.targets.length)
    const wanted = (target: CardListResult['targets'][number]) => onlyInTopic(source, target.key, topics, released)
      && !hiddenTestCard(target.title, target.key, liveActionCards)
    const carried = listed.complete ? [] : (previous?.answer.cards ?? [])
      .filter(row => !listed.targets.some(item => item.key === row.card_key))
      .map(row => ({ id: String(row.target_id), key: row.card_key, title: row.card_title }))
    // A read that a decision has overtaken must not bring back an older choice of cards.
    if (latest()) this.topicReader.ensure(source, [...listed.targets, ...carried].filter(wanted), topics)
    // A list without any card says nothing about the cards. The list that is shown stays, unless something changed since.
    if (!listed.complete && !listed.targets.length && previous && this.current(previous, source)) {
      const gap = { complete: false, reason: listed.reason ?? 'Queue coverage is incomplete' }
      return { ...previous, answer: { ...previous.answer, coverage: { ...previous.answer.coverage, ...gap } },
        built: previous.built && { ...previous.built, listed: { ...previous.built.listed, ...gap } } }
    }

    const inputBase: ListInput = { listed, carried, rows: new Map(), liveActions, liveActionCards, released, topics }
    const readableTargets = listed.targets.filter(target => {
      if (onlyInTopic(source, target.key, topics, released)) return false
      const saved = this.store.latestVerdict(target.key, target.id, released)
      const isIntake = Boolean(saved && this.store.isIntakeVerdict(target.key, saved.logged_at))
      return cardReady(target.key, saved, released, source.kind === 'live', isIntake)
    })

    if (!previous && onEarly && readableTargets.length > COLD_PARTIAL_MIN_READABLE) {
      const topicReadable = readableTargets.filter(target => Boolean(topics[target.key]))
      const firstBatch = (topicReadable.length > 0 ? topicReadable.slice(0, 16) : readableTargets.slice(0, 12))
      const phase1Targets = new Set(firstBatch.map(target => target.key))
      const deferredAny = readableTargets.some(r => !phase1Targets.has(r.key))
      const open = source.kind === 'live' ? readReleases(this.root).open : undefined
      const builtPartial = new Map<string, TinsnipsQueueCard>()
      const partialPromise = this.build(source, inputBase, {
        previous,
        deferTarget: target => readableTargets.some(r => r.key === target.key) && !phase1Targets.has(target.key),
        priorityTarget: target => phase1Targets.has(target.key),
        onTargetRow: (target, row) => { builtPartial.set(target.key, row) },
      })
      const emitTimerEarly = () => {
        if (builtPartial.size === 0 && !phase1Done) {
          timer = setTimeout(emitTimerEarly, 150)
          return
        }
        const fastRows = new Map(listed.targets.map(target => [
          target.key,
          builtPartial.get(target.key) ?? placeholderRow(target, source, this.store, released, open, liveActions, liveActionCards),
        ]))
        const fastCards = listed.targets
          .map(target => fastRows.get(target.key)!)
          .filter(card => source.kind !== 'live' || !hiddenTestCard(card.card_title, card.card_key, liveActionCards))
        const single = fastCards.filter(card => !card.topic)
        const nowIso = new Date().toISOString()
        const earlyLiveAllowed = source.kind === 'isolated' ? liveActions : liveActions && Boolean(liveActionCards?.length)
        const earlyAnswer = tinsnipsQueueAnswerSchema.parse({
          schema: TINSNIPS_API_SCHEMA,
          snapshot_id: `snap-${source.kind}-${nowIso.replace(/[:.]/g, '-')}-${Math.random().toString(36).slice(2, 8)}`,
          taken_at: nowIso,
          scope: source.kind,
          refreshing: true,
          coverage: { complete: false, expected: listed.expected, read: builtPartial.size, reason: 'Building remaining cards' },
          counts: {
            needs_input: single.filter(card => card.bucket === 'needs_input').length,
            recommended: single.filter(card => card.bucket === 'recommended').length,
            gathering: single.filter(card => card.bucket === 'gathering').length,
          },
          topics: this.readingTopics(topicAnswer(topics, fastCards), this.topicReader.version),
          live_actions_enabled: earlyLiveAllowed,
          live_actions_notice: earlyLiveAllowed ? null : LIVE_ACTIONS_OFF_MESSAGE,
          cards: fastCards,
        })
        onEarly({ valid: true, answer: earlyAnswer, packets: new Map(), copies: new Map(), inputs: new Map(), topicsFile: JSON.stringify(topics) })
      }
      let phase1Done = false
      let timer = setTimeout(emitTimerEarly, COLD_PARTIAL_WAIT_MS)
      let phase1Snap: CachedSnapshot
      try {
        phase1Snap = await partialPromise
      } finally {
        phase1Done = true
        clearTimeout(timer)
      }
      if (!deferredAny && phase1Snap.answer.coverage.complete) {
        onEarly(phase1Snap)
        return phase1Snap
      }
      const keptRows = new Map<string, TinsnipsQueueCard>()
      for (const [key, row] of phase1Snap.built?.rows ?? []) {
        if (phase1Targets.has(key) || onlyInTopic(source, key, topics, released)) keptRows.set(key, row)
      }
      onEarly({
        ...phase1Snap,
        answer: {
          ...phase1Snap.answer,
          refreshing: true,
          coverage: {
            ...phase1Snap.answer.coverage,
            complete: false,
            reason: phase1Snap.answer.coverage.reason ?? 'Building remaining cards',
          },
        },
      })
      return this.build(source, { ...inputBase, rows: keptRows }, { held: phase1Snap, previous })
    }

    return this.build(source, inputBase, { previous })
  }

  private async build(
    source: CardSource,
    input: ListInput,
    from: {
      previous?: CachedSnapshot
      held?: CachedSnapshot
      deferTarget?: (target: CardListResult['targets'][number]) => boolean
      priorityTarget?: (target: CardListResult['targets'][number]) => boolean
      onTargetRow?: (target: CardListResult['targets'][number], row: TinsnipsQueueCard) => void
    },
  ): Promise<CachedSnapshot> {
    const { held, previous } = from
    const topicVersion = this.topicReader.version
    const packets = new Map(held?.packets)
    const copies = held?.copies ?? new Map<string, QueueCopy>()
    const inputs = held?.inputs ?? new Map<string, string>()
    const rows = new Map<string, TinsnipsQueueCard>()
    const answer = await buildQueueAnswer({
      ...input, source, store: this.store, clips: this.clips, packets, copies, inputs,
      previous: previous?.copies, previousAnswer: previous?.answer, previousInputs: previous?.inputs,
      open: source.kind === 'live' ? readReleases(this.root).open : undefined,
      root: this.root ?? getConfigRoot(),
      topicCopy: target => this.topicReader.copy(target),
      keptRows: held ? input.rows : input.rows.size ? input.rows : undefined, rows,
      deferTarget: from.deferTarget,
      priorityTarget: from.priorityTarget,
      onTargetRow: from.onTargetRow,
      // The board was not listed again, so the list keeps its age.
      now: held && (() => held.answer.taken_at),
    })
    answer.topics = this.readingTopics(answer.topics, topicVersion)
    if (source.kind === 'live' && !from.deferTarget) {
      this.onTargetsListed?.(input.listed.targets, packets)
    }
    return { valid: true, answer, packets, copies, inputs, topicsFile: JSON.stringify(input.topics), built: { ...input, rows }, topicVersion }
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

export function prioritizeWarmCards(cards: TinsnipsQueueAnswer['cards']): {
  firstIndividual: TinsnipsQueueAnswer['cards']
  rest: TinsnipsQueueAnswer['cards']
} {
  const isActiveIndividual = (card: TinsnipsQueueAnswer['cards'][number]) =>
    !card.topic && card.snip_state !== 'preparing' && card.bucket !== 'skipped'
    && (card.bucket !== 'gathering' || card.snip_state === 'ready' || card.snip_state === 'fallback')
  const live = cards.filter(card => card.live_action_allowed !== false)
  const pool = live.length > 0 ? live : cards
  const firstIndividual = pool.filter(isActiveIndividual).slice(0, 5)
  const firstSet = new Set(firstIndividual.map(card => card.card_key))
  return {
    firstIndividual,
    rest: cards.filter(card => !firstSet.has(card.card_key)),
  }
}

/** The last built card answers, only for showing: every decision reads its card again. Memory only. */
export class CardKeeper {
  private readonly memory = new Map<string, { answer: TinsnipsCardAnswer; inputs: string }>()
  private readonly inflight = new Map<string, { pending: Promise<TinsnipsCardAnswer>; inputs: string }>()
  /** Grows with each decision about a card. A read that was already running then is not kept. */
  private readonly generation = new Map<string, number>()
  private readonly root: string

  constructor(
    private readonly source: CardSource,
    private readonly store: TinsnipsStore,
    private readonly clips?: ChapterService,
    root?: string,
  ) {
    this.root = root ?? getConfigRoot()
  }

  private inputs(cardKey: string, files = localFiles(this.source.kind === 'live', this.root)) {
    return localInputs(cardKey, this.store, files, this.root)
  }

  drop(keys: string[]) {
    for (const key of keys) {
      this.generation.set(key, (this.generation.get(key) ?? 0) + 1)
      this.memory.delete(key)
      this.inflight.delete(key)
    }
  }

  async answer(cardKey: string, snapshotId: string, fresh = false): Promise<TinsnipsCardAnswer> {
    const kept = this.memory.get(cardKey)
    if (kept && !fresh && kept.inputs === this.inputs(cardKey)) {
      void this.build(cardKey, snapshotId, false).catch(() => {})
      return kept.answer
    }
    try {
      return await this.build(cardKey, snapshotId, true)
    } catch (error) {
      const last = this.memory.get(cardKey)
      if (last && last.inputs === this.inputs(cardKey)) return last.answer
      throw error
    }
  }

  /** Builds the cards that are not kept yet or that changed, starting with the first five Individual cards. */
  async warm(cards: TinsnipsQueueAnswer['cards'], snapshotId: string, stopped: () => boolean) {
    const files = localFiles(this.source.kind === 'live', this.root)
    const warmOne = async (card: TinsnipsQueueAnswer['cards'][number]) => {
      if (stopped()) return
      const kept = this.memory.get(card.card_key)
      if (kept ? kept.inputs === this.inputs(card.card_key, files)
        && (card.packet_version == null || kept.answer.packet.packet_version === card.packet_version)
        && (card.text_version == null || kept.answer.text_version === card.text_version)
        && (card.comment_marks == null || sameComments(kept.answer.comment_marks, card.comment_marks))
        : onlyInTopic(this.source, card.card_key, files?.topics ?? {}, files?.results)) return
      await this.build(card.card_key, snapshotId, false).catch(() => {})
    }
    const { firstIndividual, rest } = prioritizeWarmCards(cards)
    if (firstIndividual.length) await runWithConcurrency(firstIndividual, 2, warmOne)
    if (stopped() || !rest.length) return
    await runWithConcurrency(rest, 2, warmOne)
  }

  private build(cardKey: string, snapshotId: string, opening: boolean): Promise<TinsnipsCardAnswer> {
    const inputs = this.inputs(cardKey)
    const running = this.inflight.get(cardKey)
    if (running?.inputs === inputs) {
      if (opening) openFirst(cardKey)
      return running.pending
    }
    const generation = this.generation.get(cardKey)
    const live = this.source.kind === 'live'
    const pending: Promise<TinsnipsCardAnswer> = withSourceRead(cardKey, () => buildCardAnswer({
      source: this.source, store: this.store, liveActions: false, cardKey, snapshotId,
      released: live ? releasedResults(this.root) : undefined,
      open: live ? readReleases(this.root).open : undefined,
      clips: live ? this.clips : undefined,
      root: this.root,
    }), opening).then(({ answer, complete }) => {
      if (this.generation.get(cardKey) !== generation || this.inputs(cardKey) !== inputs) return answer
      if (complete) this.memory.set(cardKey, { answer, inputs })
      const kept = this.memory.get(cardKey)
      return kept?.inputs === inputs ? kept.answer : answer
    }, error => {
      if (error instanceof TinsnipsNotFoundError) this.drop([cardKey])
      throw error
    }).finally(() => {
      if (this.inflight.get(cardKey)?.pending === pending) this.inflight.delete(cardKey)
    })
    this.inflight.set(cardKey, { pending, inputs })
    return pending
  }
}
