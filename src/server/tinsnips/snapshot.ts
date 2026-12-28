import type { ReviewPacket } from '../../shared/reviewPacket'
import { LIVE_ACTIONS_OFF_MESSAGE, TINSNIPS_API_SCHEMA, tinsnipsQueueAnswerSchema, type TinsnipsCardAnswer, type TinsnipsQueueAnswer, type TinsnipsQueueCard, type TinsnipsScope } from '../../shared/tinsnipsApi'
import type { ChapterService } from './chapters/service'
import type { CardListResult, CardSource } from './source'
import { hasPlacement, type TinsnipsStore } from './store'
import { buildCardAnswer, buildQueueAnswer, hiddenTestCard, listCards, localInputs, placedList, resultVersion, topicAnswer, type QueueCopy } from './queue'
import { sourceReads } from './sourceReads'
import { TinsnipsNotFoundError } from './errors'
import { loadTinsnipsConfig, loadTinsnipsConfigSync } from './config'
import { getConfigRoot } from '../configRoot'
import { sameComments, type TopicEntry } from './topics'

const COLD_PARTIAL_WAIT_MS = 300

function placeholderRow(
  target: CardListResult['targets'][number],
  source: CardSource,
  store: TinsnipsStore,
  liveActions: boolean,
  placed: ReadonlySet<string>,
): TinsnipsQueueCard {
  const saved = store.latestVerdict(target.key, target.id, source.kind === 'live')
  const allowed = source.kind === 'isolated' || (liveActions && placed.has(target.key))
  return {
    card_key: target.key,
    card_title: target.title,
    contract_version: null,
    target_id: target.id,
    verdict_at: saved?.logged_at ?? null,
    result_version: resultVersion(saved),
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
  /** What the answer was built from. A list restored after a restart has none. */
  built?: ListInput
}

interface ListInput {
  listed: CardListResult
  carried: CardListResult['targets']
  rows: Map<string, TinsnipsQueueCard>
  readyRows?: Map<string, { row: TinsnipsQueueCard; topicEntry?: TopicEntry }>
  keptMeta?: Map<string, { topicEntry?: TopicEntry; hidden: boolean }>
  liveActions: boolean
  placed: ReadonlySet<string>
}

export class SnapshotKeeper {
  private readonly memory = new Map<TinsnipsScope, CachedSnapshot>()
  private readonly counts = new Map<TinsnipsScope, Promise<number>>()
  private readonly inflight = new Map<TinsnipsScope, Promise<CachedSnapshot>>()
  private readonly early = new Map<TinsnipsScope, Promise<CachedSnapshot>>()
  private readonly latestListed = new Map<TinsnipsScope, { targets: Map<string, CardListResult['targets'][number]>; complete: boolean }>()
  private readonly readyRows = new Map<TinsnipsScope, Map<string, { row: TinsnipsQueueCard; topicEntry?: TopicEntry }>>()
  private minStartMs = 0

  constructor(
    private readonly store: TinsnipsStore,
    private readonly liveActions: () => Promise<boolean> | boolean,
    private readonly clips?: ChapterService,
    private readonly root?: string,
    private readonly onTargetsListed?: (targets: CardListResult['targets'], packets?: Map<string, ReviewPacket>, complete?: boolean) => void,
    private readonly decidingKeys?: (scope: TinsnipsScope) => ReadonlySet<string>,
    private readonly isIntakeEnabled?: () => boolean,
  ) {}

  observeListing(scope: TinsnipsScope, listed: CardListResult) {
    const targets = listed.targets.map(target => ({ ...target }))
    this.latestListed.set(scope, { targets: new Map(targets.map(t => [t.key, t])), complete: listed.complete })
    this.readyRows.delete(scope)
    return targets
  }

  private serve(snapshot: CachedSnapshot, fastLast = false): CachedSnapshot {
    const answer = snapshot.answer
    const scope = answer.scope
    const listed = this.latestListed.get(scope)
    const activeDeciding = fastLast ? (this.decidingKeys?.(scope) ?? new Set<string>()) : new Set<string>()
    const savedDecided = fastLast ? this.store.decidedCardKeys(answer.cards, answer.taken_at) : new Set<string>()
    const readyMap = fastLast ? this.readyRows.get(scope) : undefined
    const placed = scope === 'live' && fastLast ? new Set(this.store.placedCardKeys()) : null
    let replaced = false
    const replacedTopics = new Map<string, TopicEntry>()
    let changed = false

    const mappedCards: TinsnipsQueueCard[] = []
    const rows = [...answer.cards]
    const previous = new Map(snapshot.built?.listed.targets.map(target => [target.key, target]))
    const displayed = new Set(answer.cards.map(card => card.card_key))
    readyMap?.forEach(({ row }, key) => {
      if (!displayed.has(key)) rows.push(row)
    })
    for (const baseCard of rows) {
      if (placed && hiddenTestCard(baseCard.card_title, baseCard.card_key, placed)) {
        changed = true
        continue
      }
      if (fastLast && (activeDeciding.has(baseCard.card_key) || savedDecided.has(baseCard.card_key))) {
        changed = true
        continue
      }
      if (listed?.complete && !listed.targets.has(baseCard.card_key)) {
        changed = true
        continue
      }

      let card = baseCard
      const intakeOn = scope !== 'live' || (this.isIntakeEnabled?.() ?? loadTinsnipsConfigSync(this.root).intake)
      const rawVerdict = fastLast ? this.store.latestVerdict(card.card_key, String(card.target_id), scope === 'live') : null
      const verdict = rawVerdict && (intakeOn || hasPlacement(rawVerdict)) ? rawVerdict : null
      // After a rule change a saved list can still contain results that need a new check.
      if (fastLast && scope === 'live' && card.verdict_at && !verdict) {
        changed = true
        continue
      }
      const rv = fastLast ? resultVersion(verdict) : card.result_version
      const verdictChanged = fastLast && (card.verdict_at !== (verdict?.logged_at ?? null) || card.result_version !== rv)

      const target = listed?.targets.get(card.card_key)
      const prior = previous.get(card.card_key)
      // A restored placement has no prior board timestamp. Keep its checked display until a change is known.
      const edited = hasPlacement(verdict) ? prior?.lastEdited && target?.lastEdited !== prior.lastEdited
        : !target?.lastEdited || target.lastEdited !== prior?.lastEdited
      const revisionChanged = scope === 'live' && ((!snapshot.valid && !snapshot.inputs.has(card.card_key))
        || (listed && (!target || target.id !== card.target_id
          || (target !== prior && edited))))
      const ready = readyMap?.get(card.card_key)
      if (verdictChanged || revisionChanged || (ready && (!card.packet_version || !displayed.has(card.card_key)))) {
        if (ready && ready.row.target_id === target?.id && ready.row.verdict_at === (verdict?.logged_at ?? null) && ready.row.result_version === rv) {
          replaced = true
          card = ready.row
          if (card.topic && ready.topicEntry) {
            replacedTopics.set(card.card_key, ready.topicEntry)
          }
          changed = true
        } else {
          card = {
            ...card,
            topic: null,
            eligible: false,
            destination: null,
            bucket: 'gathering',
            verdict_currency: verdict ? 'stale' : 'missing',
            verdict_at: verdict?.logged_at ?? null,
            result_version: rv,
            owner_note: null,
            snip_version: undefined,
            snip_state: null,
            has_clip: false,
            fallback_line: null,
          }
          changed = true
        }
      }

      const cycle = card.review_cycle_id
        ?? verdict?.review_cycle_id
        ?? null
      const skip = fastLast && cycle && card.packet_version
        ? this.store.skip(card.card_key, cycle, card.packet_version)
        : null
      if (skip?.path === 'request_changes') {
        changed = true
        continue
      }
      if (skip?.path === 'later' && (card.bucket !== 'skipped' || card.topic !== null || card.eligible)) {
        card = {
          ...card,
          topic: null,
          eligible: false,
          destination: null,
          bucket: 'skipped',
          skip_path: 'later',
          skip_id: skip.operation_id,
        }
        changed = true
      }

      if (cycle && !verdictChanged && !revisionChanged) {
        const exact = card.result_version
          ? this.store.snipRequestReconciled(card.card_key, cycle, card.result_version)
          : null
        const prep = !exact ? this.store.preparingSnipInCycle(card.card_key, cycle) : null
        const prior = !exact && !prep && this.store.hasSnipInCycle(card.card_key, cycle)
        if (exact || prep || prior) {
          const state = exact ? exact.state : prep ? 'preparing' : card.snip_state ?? null
          const hasClip = state === 'ready' ? true : (state === 'preparing' || state === 'fallback' ? false : card.has_clip ?? false)
          const fallbackLine = state === 'fallback'
            ? (exact?.fallback_line ?? card.fallback_line ?? 'A clip could not be made for this change.')
            : state === 'preparing' || state === 'ready'
              ? null
              : card.fallback_line ?? null
          const nextBucket = card.skip_path === 'later'
            ? 'skipped' as const
            : state === 'preparing'
              ? 'gathering' as const
              : (state === 'ready' || state === 'fallback' || prior)
                ? 'needs_input' as const
                : card.bucket

          if (
            card.topic !== null
            || card.eligible
            || card.snip_state !== state
            || card.has_clip !== hasClip
            || card.fallback_line !== fallbackLine
            || card.bucket !== nextBucket
          ) {
            changed = true
          }

          card = {
            ...card,
            topic: null,
            eligible: false,
            snip_state: state,
            has_clip: hasClip,
            fallback_line: fallbackLine,
            bucket: nextBucket,
          }
        }
      }

      mappedCards.push(card)
    }

    if (!changed) return snapshot

    return this.withRows(snapshot, mappedCards, replacedTopics, replaced)
  }

  private withRows(snapshot: CachedSnapshot, mappedCards: TinsnipsQueueCard[], replacedTopics: Map<string, TopicEntry>, replaced: boolean) {
    const { answer } = snapshot
    const { scope } = answer
    const visibleTopicIds = new Set(mappedCards.filter(card => Boolean(card.topic)).map(card => card.card_key))
    const topicGroups = new Map((answer.topics ?? []).map(group => [group.name, {
      ...group,
      cards: group.cards.filter(c => visibleTopicIds.has(c.card_key) && !replacedTopics.has(c.card_key)),
    }]))

    for (const group of topicAnswer(Object.fromEntries(replacedTopics), mappedCards)) {
      const existing = topicGroups.get(group.name)
      if (existing) existing.cards.push(...group.cards)
      else topicGroups.set(group.name, group)
    }

    const topics = [...topicGroups.values()].filter(group => group.cards.length > 0 || Boolean(group.reading))

    const sortedCards = [...mappedCards].sort((a, b) => Number(a.bucket === 'skipped') - Number(b.bucket === 'skipped'))
    const single = sortedCards.filter(card => !card.topic)
    const nextAnswer = tinsnipsQueueAnswerSchema.parse({
      ...answer,
      counts: {
        needs_input: single.filter(card => card.bucket === 'needs_input').length,
        recommended: single.filter(card => card.bucket === 'recommended').length,
        gathering: single.filter(card => card.bucket === 'gathering').length,
      },
      topics,
      cards: sortedCards,
    })
    if (replaced) {
      nextAnswer.snapshot_id = `snap-${scope}-${crypto.randomUUID()}`
      this.store.saveSnapshot(nextAnswer.snapshot_id, scope, nextAnswer)
    }
    return { ...snapshot, answer: nextAnswer }
  }

  async queue(source: CardSource, options: { fresh?: boolean; wait?: boolean; onListed?: (count: number) => void } = {}): Promise<CachedSnapshot> {
    const scope = source.kind
    const last = this.restore(scope)
    if (!options.fresh && !options.wait && last) {
      options.onListed?.(last.answer.cards.length)
      const completed = !this.inflight.has(scope) && this.current(last)
      const response = this.withAge(last, !completed)
      if (!this.inflight.has(scope)) void this.start(source).catch(() => {})
      return this.serve(response, true)
    }
    const allowPartial = !options.fresh && !options.wait && !last
    // While cards are being accepted, a decision can overtake a read. The list is then read again.
    let latest: CachedSnapshot | undefined
    for (let attempt = 0; attempt < 3; attempt++) {
      const snapshot = await this.start(source, options.onListed, allowPartial)
      if (allowPartial && snapshot.answer.refreshing && this.inflight.has(scope)) {
        return this.serve(this.memory.get(scope) ?? snapshot, true)
      }
      latest = this.memory.get(scope) ?? snapshot
      if (this.current(latest)) return this.serve(latest)
    }
    const fallback = this.memory.get(scope) ?? last ?? latest!
    void this.start(source).catch(() => {})
    return this.serve(this.withAge(fallback), true)
  }

  private current(snapshot: CachedSnapshot) {
    const { scope, cards } = snapshot.answer
    if (this.memory.get(scope) !== snapshot || !snapshot.valid || snapshot.answer.refreshing) return false
    const intakeOn = scope !== 'live' || (this.isIntakeEnabled?.() ?? loadTinsnipsConfigSync(this.root).intake)
    return cards.every(row => {
      if (row.packet_version && !row.comment_marks) return false
      const rawVerdict = this.store.latestVerdict(row.card_key, String(row.target_id), scope === 'live')
      const verdict = rawVerdict && (intakeOn || hasPlacement(rawVerdict)) ? rawVerdict : null
      return row.verdict_at === (verdict?.logged_at ?? null)
        && row.result_version === resultVersion(verdict)
    })
  }

  async updatePlacement(source: CardSource, key: string, target?: CardListResult['targets'][number]) {
    const last = this.restore('live')
    const placement = target && this.store.placement(key)
    if (!last && (!placement || this.store.placedCardKeys().length > 1)) {
      this.invalidate('live', [key])
      return
    }
    const topics = new Map<string, TopicEntry>()
    const inputs = new Map<string, string>()
    // The placement already checked and saved this packet. No board read belongs on the display path.
    const placed = target && placement && await buildQueueAnswer({
      source, store: this.store, liveActions: last?.answer.live_actions_enabled ?? await this.liveActions(), root: this.root, inputs, clips: this.clips,
      listed: { targets: [target], complete: true, expected: 1, reason: null },
      placement,
      onTargetRow: (_, row, topic) => { if (row.topic && topic) topics.set(key, topic) },
    })
    const stored = this.memory.get('live')
    if (target && (!placed || placed.cards[0]?.result_version !== resultVersion(this.store.latestVerdict(key, target.id, true)))) return
    if (!stored) {
      this.invalidate('live', [key])
      if (placed) {
        this.memory.set('live', { valid: true, answer: { ...placed, refreshing: true }, inputs, packets: new Map(), copies: new Map() })
        this.store.saveSnapshot(placed.snapshot_id, 'live', placed)
      }
      return
    }
    const current = this.serve(stored, true)
    this.invalidate('live', [key])
    const cards = current.answer.cards.filter(card => card.card_key !== key)
    if (placed) cards.push(...placed.cards)
    const listed = this.latestListed.get('live')
    if (target && listed) {
      const known = listed.targets.get(key)
      const lastEdited = target.lastEdited || (known?.id === target.id && known.lastEdited)
        || current.built?.listed.targets.find(row => row.key === key && row.id === target.id)?.lastEdited
      listed.targets.set(key, { ...target, lastEdited })
    } else listed?.targets.delete(key)
    if (current.built && listed) current.built.listed.targets = [...listed.targets.values()]
    const delta = cards.length - stored.answer.cards.length
    const coverage = current.answer.coverage
    const read = cards.filter(card => card.read_status === 'found' && card.packet_version).length
    const progress = current.answer.topics_reading && read < cards.length ? { done: read, total: cards.length } : undefined
    const updated = this.withRows({
      ...current, valid: true,
      inputs: new Map([...current.inputs, ...inputs]),
      answer: { ...current.answer, refreshing: true, topics_reading: progress, coverage: {
        ...coverage, read,
        expected: coverage.expected === null ? null : Math.max(0, coverage.expected + delta),
      } },
    }, cards, topics, true)
    this.memory.set('live', updated)
  }

  invalidate(scope: TinsnipsScope, keys: string[] = []) {
    const snapshot = this.memory.get(scope)
    if (snapshot) {
      snapshot.valid = false
      for (const key of keys) snapshot.inputs.delete(key)
      for (const [id, copy] of snapshot.copies) if (keys.includes(copy.packet.card_key)) snapshot.copies.delete(id)
    }
    this.store.invalidateSnapshots(scope)
    this.readyRows.delete(scope)
    this.inflight.delete(scope)
    this.early.delete(scope)
  }

  startFresh(source: CardSource, keys: string[] = []) {
    const prevTaken = this.memory.get(source.kind)?.answer.taken_at
    const prevMs = prevTaken ? Date.parse(prevTaken) : 0
    this.minStartMs = Math.max(Date.now(), this.minStartMs, Number.isFinite(prevMs) ? prevMs : 0) + 1
    this.invalidate(source.kind, keys)
    void this.start(source).catch(() => {})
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
    const restored = { valid: true, answer: { ...parsed.data, refreshing: true }, packets: new Map<string, ReviewPacket>(), copies: new Map<string, QueueCopy>(),
      inputs: new Map<string, string>() }
    this.memory.set(scope, restored)
    return restored
  }

  private withAge(snapshot: CachedSnapshot, refreshing = true): CachedSnapshot {
    const age = Math.max(0, Date.now() - Date.parse(snapshot.answer.taken_at))
    return { ...snapshot, answer: { ...snapshot.answer, age_ms: age, refreshing } }
  }

  private start(source: CardSource, onListed?: (count: number) => void, allowPartial = false): Promise<CachedSnapshot> {
    const scope = source.kind
    const running = this.inflight.get(scope)
    if (running) {
      if (onListed) void this.counts.get(scope)?.then(onListed)
      return (allowPartial && this.early.get(scope)) || running
    }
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
    const finishInflight = () => {
      if (this.inflight.get(scope) === pending) {
        this.inflight.delete(scope)
        this.early.delete(scope)
        this.counts.delete(scope)
      }
    }
    const pending: Promise<CachedSnapshot> = this.read(source, count => {
      listed(count)
      onListed?.(count)
    }, emitEarly, () => this.inflight.get(scope) === pending).then(snapshot => {
      if (this.inflight.get(scope) === pending) {
        this.memory.set(scope, snapshot)
        this.store.invalidateSnapshots(scope)
        this.store.saveSnapshot(snapshot.answer.snapshot_id, scope, snapshot.answer)
      }
      finishInflight()
      resolveEarly(snapshot)
      return snapshot
    }).catch(err => {
      finishInflight()
      rejectEarly(err)
      throw err
    }).finally(finishInflight)
    this.inflight.set(scope, pending)
    this.early.set(scope, earlyPromise)
    if (allowPartial) void pending.catch(() => {})
    return allowPartial ? earlyPromise : pending
  }

  private async read(source: CardSource,
    onListed: (count: number) => void, onEarly: (snapshot: CachedSnapshot) => void, active: () => boolean): Promise<CachedSnapshot> {
    const priorListing = this.latestListed.get(source.kind)
    const startedMs = Math.max(Date.now(), this.minStartMs)
    this.minStartMs = startedMs
    const startedAt = new Date(startedMs).toISOString()
    const liveActions = await this.liveActions()
    const config = await loadTinsnipsConfig(this.root ?? getConfigRoot())
    const placed = new Set(source.kind === 'live' ? this.store.placedCardKeys() : [])
    const intakeEnabled = source.kind === 'live' ? (this.isIntakeEnabled?.() ?? config.intake) : false
    const placedOnly = source.kind === 'live' && !intakeEnabled
    if (placedOnly && !placed.size) {
      const answer = await buildQueueAnswer({
        source, store: this.store, liveActions, placed, root: this.root ?? getConfigRoot(), intakeEnabled: false,
        onListed, now: () => startedAt,
      })
      return { valid: true, answer, packets: new Map(), copies: new Map(), inputs: new Map() }
    }
    const board = await listCards(source)
    const rawListed = placedOnly ? placedList(board, placed) : board
    const currentRead = active() && priorListing === this.latestListed.get(source.kind)
    const targets = currentRead ? this.observeListing(source.kind, rawListed) : [...rawListed.targets]
    if (currentRead) this.readyRows.set(source.kind, new Map())
    if (currentRead && source.kind === 'live') {
      this.onTargetsListed?.(rawListed.targets, undefined, rawListed.complete)
    }
    const previous = this.memory.get(source.kind)
    const followUpKeys = new Set(this.store.followUps().map(item => item.card_key))
    const targetTier = (target: CardListResult['targets'][number]) => {
      const saved = this.store.latestVerdict(target.key, target.id, source.kind === 'live')
      if (!saved) return 3
      const isIntake = this.store.isIntakeVerdict(target.key, saved.logged_at)
      const isFollowUp = followUpKeys.has(target.key)
      if (!isIntake || isFollowUp) return 2
      if (previous && !previous.inputs.has(target.key)) return -1
      const hasTopic = Boolean((saved as { topic?: string | null }).topic)
      const allowed = source.kind === 'isolated' || (liveActions && placed.has(target.key))
      return hasTopic && allowed ? 0 : 1
    }
    const prioritizedTargets = targets.sort((a, b) => targetTier(a) - targetTier(b))
    const listed: CardListResult = { ...rawListed, targets: prioritizedTargets }
    onListed(listed.targets.length)
    const carried = listed.complete ? [] : (previous?.answer.cards ?? [])
      .filter(row => !listed.targets.some(item => item.key === row.card_key))
      .map(row => ({ id: String(row.target_id), key: row.card_key, title: row.card_title }))
    const inputBase: ListInput = { listed, carried, readyRows: currentRead ? this.readyRows.get(source.kind) : undefined, rows: new Map(), liveActions, placed }
    const readableTargets = listed.targets.filter(target => {
      if (source.kind !== 'live') return true
      return Boolean(this.store.latestVerdict(target.key, target.id, true))
    })

    if (!previous && readableTargets.length > 0) {
      const firstBatch = readableTargets.slice(0, 12)
      const phase1Targets = new Set(firstBatch.map(target => target.key))
      const deferredAny = readableTargets.some(r => !phase1Targets.has(r.key))
      const builtPartial = new Map<string, TinsnipsQueueCard>()
      const earlyTopicEntries: Record<string, TopicEntry> = {}
      const earlyHidden = new Set<string>()
      const earlyMeta = new Map<string, { topicEntry?: TopicEntry; hidden: boolean }>()
      const partialPromise = this.build(source, inputBase, {
        previous,
        startedAt,
        deferTarget: target => readableTargets.some(r => r.key === target.key) && !phase1Targets.has(target.key),
        priorityTarget: target => phase1Targets.has(target.key),
        onTargetRow: (target, row, topicEntry, hidden) => {
          builtPartial.set(target.key, row)
          if (topicEntry) earlyTopicEntries[target.key] = topicEntry
          else delete earlyTopicEntries[target.key]
          if (hidden) earlyHidden.add(target.key)
          else earlyHidden.delete(target.key)
          earlyMeta.set(target.key, { topicEntry, hidden: Boolean(hidden) })
        },
      })
      const emitTimerEarly = () => {
        const fastRows = new Map(listed.targets.map(target => [
          target.key,
          builtPartial.get(target.key) ?? placeholderRow(target, source, this.store, liveActions, placed),
        ]))
        const fastCards = listed.targets
          .map(target => fastRows.get(target.key)!)
          .filter(card => !earlyHidden.has(card.card_key) && (source.kind !== 'live' || !hiddenTestCard(card.card_title, card.card_key, placed)))
        const single = fastCards.filter(card => !card.topic)
        const dropped = listed.targets.length - fastCards.length
        const expected = listed.expected === null ? null : Math.max(0, listed.expected - dropped)
        const earlyAnswer = tinsnipsQueueAnswerSchema.parse({
          schema: TINSNIPS_API_SCHEMA,
          snapshot_id: `snap-${source.kind}-${startedAt.replace(/[:.]/g, '-')}-${Math.random().toString(36).slice(2, 8)}`,
          taken_at: startedAt,
          scope: source.kind,
          refreshing: true,
          topics_reading: { done: builtPartial.size, total: listed.targets.length },
          coverage: { complete: false, expected, read: builtPartial.size, reason: 'Building remaining cards' },
          counts: {
            needs_input: single.filter(card => card.bucket === 'needs_input').length,
            recommended: single.filter(card => card.bucket === 'recommended').length,
            gathering: single.filter(card => card.bucket === 'gathering').length,
          },
          topics: topicAnswer(earlyTopicEntries, fastCards),
          live_actions_enabled: liveActions,
          live_actions_notice: liveActions ? null : LIVE_ACTIONS_OFF_MESSAGE,
          cards: fastCards,
        })
        onEarly({ valid: true, answer: earlyAnswer, packets: new Map(), copies: new Map(), inputs: new Map(), built: { ...inputBase, rows: new Map(builtPartial) } })
      }
      const timer = setTimeout(emitTimerEarly, COLD_PARTIAL_WAIT_MS)
      let phase1Snap: CachedSnapshot
      try {
        phase1Snap = await partialPromise
      } finally {
        clearTimeout(timer)
      }
      if (!deferredAny && phase1Snap.answer.coverage.complete) {
        onEarly(phase1Snap)
        return phase1Snap
      }
      const keptRows = new Map<string, TinsnipsQueueCard>()
      const keptMeta = new Map<string, { topicEntry?: TopicEntry; hidden: boolean }>()
      for (const [key, row] of phase1Snap.built?.rows ?? []) {
        if (phase1Targets.has(key)) {
          keptRows.set(key, row)
          const meta = earlyMeta.get(key)
          if (meta) keptMeta.set(key, meta)
        }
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
      return this.build(source, { ...inputBase, rows: keptRows, keptMeta }, { held: phase1Snap, previous, startedAt })
    }

    return this.build(source, inputBase, { previous, startedAt })
  }

  private async build(
    source: CardSource,
    input: ListInput,
    from: {
      previous?: CachedSnapshot
      held?: CachedSnapshot
      startedAt?: string
      deferTarget?: (target: CardListResult['targets'][number]) => boolean
      priorityTarget?: (target: CardListResult['targets'][number]) => boolean
      onTargetRow?: (target: CardListResult['targets'][number], row: TinsnipsQueueCard, topicEntry?: TopicEntry, hidden?: boolean) => void
    },
  ): Promise<CachedSnapshot> {
    const { held, previous, startedAt } = from
    const packets = new Map(held?.packets)
    const copies = held?.copies ?? new Map<string, QueueCopy>()
    const inputs = held?.inputs ?? new Map<string, string>()
    const rows = new Map<string, TinsnipsQueueCard>()
    const answer = await buildQueueAnswer({
      ...input, source, store: this.store, clips: this.clips, packets, copies, inputs,
      previous: previous?.copies, previousAnswer: previous?.answer, previousInputs: previous?.inputs,
      root: this.root ?? getConfigRoot(),
      intakeEnabled: source.kind === 'live' ? (this.isIntakeEnabled?.() ?? loadTinsnipsConfigSync(this.root).intake) : false,
      keptRows: held ? input.rows : input.rows.size ? input.rows : undefined,
      keptMeta: held ? input.keptMeta : input.keptMeta?.size ? input.keptMeta : undefined,
      rows,
      deferTarget: from.deferTarget,
      priorityTarget: from.priorityTarget,
      onTargetRow: (target, row, topicEntry, hidden) => {
        if (!hidden && (source.kind !== 'live' || !hiddenTestCard(row.card_title, row.card_key, input.placed))) {
          input.readyRows?.set(target.key, { row, topicEntry })
        }
        from.onTargetRow?.(target, row, topicEntry, hidden)
      },
      // Record when the reading started (or keep held start time on phase 2).
      now: held ? () => held.answer.taken_at : startedAt ? () => startedAt : undefined,
    })
    if (source.kind === 'live' && !from.deferTarget && input.readyRows && input.readyRows === this.readyRows.get(source.kind)) {
      this.onTargetsListed?.(input.listed.targets, packets, input.listed.complete)
    }
    return { valid: true, answer, packets, copies, inputs, built: { ...input, rows } }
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
    private readonly isIntakeEnabled?: () => boolean,
  ) {
    this.root = root ?? getConfigRoot()
  }

  private inputs(cardKey: string) {
    return localInputs(cardKey, this.store, this.root)
  }

  drop(keys: string[]) {
    for (const key of keys) {
      this.generation.set(key, (this.generation.get(key) ?? 0) + 1)
      this.memory.delete(key)
      this.inflight.delete(key)
    }
  }

  async answer(cardKey: string, snapshotId: string, mode: 'prefetch' | 'open' | 'fresh'): Promise<TinsnipsCardAnswer> {
    const kept = this.memory.get(cardKey)
    if (kept && mode !== 'fresh' && kept.inputs === this.inputs(cardKey)) {
      if (mode === 'open') void this.warmCard(cardKey, snapshotId)
      return kept.answer
    }
    try {
      return await this.build(cardKey, snapshotId, mode !== 'prefetch')
    } catch (error) {
      const last = this.memory.get(cardKey)
      if (last && last.inputs === this.inputs(cardKey)) return last.answer
      throw error
    }
  }

  warmCard(cardKey: string, snapshotId: string) {
    return this.build(cardKey, snapshotId, false).catch(() => {})
  }

  /** Builds the cards that are not kept yet or that changed, starting with the first five Individual cards. */
  async warm(cards: TinsnipsQueueAnswer['cards'], snapshotId: string, stopped: () => boolean) {
    const { firstIndividual, rest } = prioritizeWarmCards(cards)
    for (const card of [...firstIndividual, ...rest]) {
      if (stopped()) return
      const kept = this.memory.get(card.card_key)
      if (kept && kept.inputs === this.inputs(card.card_key)
        && (card.packet_version == null || kept.answer.packet.packet_version === card.packet_version)
        && (card.text_version == null || kept.answer.text_version === card.text_version)
        && (card.comment_marks == null || sameComments(kept.answer.comment_marks, card.comment_marks))) continue
      await this.warmCard(card.card_key, snapshotId)
    }
  }

  private build(cardKey: string, snapshotId: string, opening: boolean): Promise<TinsnipsCardAnswer> {
    const inputs = this.inputs(cardKey)
    const running = this.inflight.get(cardKey)
    if (running?.inputs === inputs) {
      if (opening) sourceReads(this.source).openFirst(cardKey)
      return running.pending
    }
    const generation = this.generation.get(cardKey)
    const live = this.source.kind === 'live'
    const pending: Promise<TinsnipsCardAnswer> = sourceReads(this.source).run(cardKey, () => buildCardAnswer({
      source: this.source, store: this.store, liveActions: false, cardKey, snapshotId,
      clips: live ? this.clips : undefined,
      root: this.root,
      intakeEnabled: live ? (this.isIntakeEnabled?.() ?? loadTinsnipsConfigSync(this.root).intake) : false,
    }), opening ? 'open' : 'warm').then(({ answer, complete }) => {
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
