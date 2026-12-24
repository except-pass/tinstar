import { chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { releasedResults } from './config'
import { readReleases } from './openPoints'
import type { ReviewPacket } from '../../shared/reviewPacket'
import { tinsnipsQueueAnswerSchema, type TinsnipsCardAnswer, type TinsnipsQueueAnswer, type TinsnipsScope } from '../../shared/tinsnipsApi'
import type { ChapterService } from './chapters/service'
import type { CardSource } from './source'
import type { TinsnipsStore } from './store'
import { buildCardAnswer, buildQueueAnswer, resultVersion, withSourceRead, type QueueCopy } from './queue'
import { loadTinsnipsConfig, loadTinsnipsConfigSync } from './config'
import { getConfigRoot } from '../configRoot'
import { runWithConcurrency } from '../inspector/reader'
import { tinsnipsCardAnswerSchema } from '../../shared/tinsnipsApi'
import { TinsnipsNotFoundError } from './errors'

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

function cardClipStamp(root: string, cardKey: string): string {
  const prepared = join(root, 'prepared-clips')
  const meta = join(prepared, `${cardKey}.json`)
  let extra = ''
  try {
    const parsed = JSON.parse(readFileSync(meta, 'utf8')) as { video?: string; captions?: string; poster?: string }
    extra = [parsed.video, parsed.captions, parsed.poster].filter(Boolean)
      .map(name => `${name}:${fileStamp(join(prepared, String(name)))}`).join(',')
  } catch { }
  return [fileStamp(meta), extra, fileStamp(join(root, 'tinsnips', 'chapters', 'cards', `${cardKey}.json`))].join('|')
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

function keptComplete(answer: TinsnipsCardAnswer): boolean {
  const notes = answer.packet.coverage_notes as { comments_complete?: boolean; attachments_status?: string } | undefined
  return answer.packet.read_failed !== true
    && answer.hold?.kind !== 'unreadable'
    && notes?.attachments_status !== 'unavailable'
    && notes?.comments_complete !== false
    && !answer.packet.evidence.some(item => item.source.kind === 'jira_attachment' && item.access.status === 'inaccessible')
}

function sameKeptCard(last: TinsnipsCardAnswer, answer: TinsnipsCardAnswer): boolean {
  return last.text_version === answer.text_version
    && last.packet.packet_version === answer.packet.packet_version
    && JSON.stringify(last.packet.comment_marks ?? []) === JSON.stringify(answer.packet.comment_marks ?? [])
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

const RETRY_MS = [2000, 5000, 10000, 20000]

function readStatus(error: unknown): number {
  if (error && typeof error === 'object' && 'status' in error && typeof (error as { status: unknown }).status === 'number')
    return (error as { status: number }).status
  const message = error instanceof Error ? error.message : ''
  const match = /(?:HTTP |failed \()(429|503)\b/.exec(message)
  return match ? Number(match[1]) : 0
}

function retryWait(error: unknown, attempt: number): number | null {
  const status = readStatus(error)
  if (status !== 429 && status !== 503) return null
  const named = error && typeof error === 'object' && 'retryAfterMs' in error ? (error as { retryAfterMs?: number }).retryAfterMs : undefined
  if (typeof named === 'number' && Number.isFinite(named)) return Math.max(0, named)
  return RETRY_MS[Math.min(attempt, RETRY_MS.length - 1)]!
}

type KeptRow = { answer: TinsnipsCardAnswer; verdict: string }

/** Last built card answers. Flags that depend on the visitor are applied per request. */
export class CardKeeper {
  private readonly memory = new Map<string, KeptRow>()
  private readonly inflight = new Map<string, { pending: Promise<TinsnipsCardAnswer>; retry: boolean }>()
  private readonly born = new Map<string, number>()
  private readonly clipsStamp = new Map<string, string>()
  private releasedStamp = ''
  private resultsStamp = ''

  private verdictStamp(cardKey: string, live: boolean) {
    return JSON.stringify(this.store.latestVerdict(cardKey, undefined, live ? releasedResults(this.root) : undefined))
  }

  constructor(
    private readonly store: TinsnipsStore,
    private readonly clips: ChapterService | undefined,
    private readonly root: string | undefined,
    private readonly scope: TinsnipsScope,
  ) {
    this.restore()
  }

  private file() {
    return join(this.root ?? getConfigRoot(), 'tinsnips', 'card-answers.json')
  }

  private prefix() {
    return `${this.scope}\0`
  }

  private restore() {
    const root = this.root ?? getConfigRoot()
    try {
      const saved = JSON.parse(readFileSync(this.file(), 'utf8')) as {
        stamp?: string
        released?: string
        results?: string
        files?: Record<string, string>
        answers?: Record<string, KeptRow>
      } & Record<string, KeptRow>
      const rows = saved.answers ?? saved
      const released = fileStamp(join(root, 'released.json'))
      const folder = loadTinsnipsConfigSync(root).results
      const results = folder ? fileStamp(join(folder, 'results.jsonl')) : 'none'
      const releasedChanged = this.scope === 'live' && Boolean(saved.released) && saved.released !== released
      for (const [id, row] of Object.entries(rows)) {
        if (!id.startsWith(this.prefix()) || !row || typeof row !== 'object' || !('answer' in row)) continue
        const parsed = tinsnipsCardAnswerSchema.safeParse(row.answer)
        if (!parsed.success || parsed.data.review_run.state === 'running') continue
        const cardKey = id.slice(this.prefix().length)
        if (releasedChanged) continue
        if (this.scope === 'live' && saved.files?.[cardKey] && saved.files[cardKey] !== cardClipStamp(root, cardKey)) continue
        if (this.scope === 'live' && saved.results && saved.results !== results
          && row.verdict !== this.verdictStamp(cardKey, true)) continue
        this.memory.set(id, { answer: parsed.data, verdict: row.verdict })
        if (this.scope === 'live') this.clipsStamp.set(cardKey, cardClipStamp(root, cardKey))
      }
      this.releasedStamp = released
      this.resultsStamp = results
    } catch { /* first start or unreadable file: rebuild on the next read */ }
  }

  private persist() {
    const dir = join(this.root ?? getConfigRoot(), 'tinsnips')
    const target = this.file()
    const tmp = join(dir, `.card-answers.${this.scope}.${process.pid}.tmp`)
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      let disk: { stamp?: string; released?: string; results?: string; files?: Record<string, string>; answers?: Record<string, KeptRow> } = {}
      try { disk = JSON.parse(readFileSync(target, 'utf8')) as typeof disk } catch { }
      const others = Object.fromEntries(Object.entries(disk.answers ?? disk).filter(([id]) =>
        id.includes('\0') && !id.startsWith(this.prefix())))
      const files = { ...(disk.files ?? {}) }
      if (this.scope === 'live') {
        for (const key of Object.keys(files)) if (![...this.memory.keys()].some(id => id === this.id('live', key))) delete files[key]
        for (const [key, stamp] of this.clipsStamp) files[key] = stamp
      }
      writeFileSync(tmp, JSON.stringify({
        stamp: cardFilesStamp(this.root ?? getConfigRoot()),
        released: this.scope === 'live' ? this.releasedStamp : disk.released,
        results: this.scope === 'live' ? this.resultsStamp : disk.results,
        files,
        answers: { ...others, ...Object.fromEntries(this.memory) },
      }), { mode: 0o600 })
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
      this.clipsStamp.delete(id.slice(this.prefix().length))
    }
    this.persist()
  }

  syncFiles() {
    if (this.scope !== 'live') return
    const root = this.root ?? getConfigRoot()
    const released = fileStamp(join(root, 'released.json'))
    const folder = loadTinsnipsConfigSync(root).results
    const results = folder ? fileStamp(join(folder, 'results.jsonl')) : 'none'
    if (this.releasedStamp && this.releasedStamp !== released) this.drop('live')
    this.releasedStamp = released
    if (this.resultsStamp && this.resultsStamp !== results) {
      for (const id of [...this.memory.keys()]) {
        const key = id.slice(this.prefix().length)
        if (this.memory.get(id)?.verdict !== this.verdictStamp(key, true)) this.drop('live', [key])
      }
    }
    this.resultsStamp = results
    for (const id of [...this.memory.keys(), ...this.inflight.keys()]) {
      if (!id.startsWith(this.prefix())) continue
      const key = id.slice(this.prefix().length)
      const next = cardClipStamp(root, key)
      const prev = this.clipsStamp.get(key)
      if (prev && prev !== next) this.drop('live', [key])
      else this.clipsStamp.set(key, next)
    }
  }

  kept(scope: TinsnipsScope, cardKey: string): TinsnipsCardAnswer | undefined {
    return this.memory.get(this.id(scope, cardKey))?.answer
  }

  private gone(scope: TinsnipsScope, cardKey: string, error: unknown) {
    if (error instanceof TinsnipsNotFoundError) this.drop(scope, [cardKey])
  }

  async answer(source: CardSource, cardKey: string, snapshotId: string, options: { refresh?: boolean } = {}): Promise<TinsnipsCardAnswer> {
    const scope = source.kind
    if (scope === 'live') this.syncFiles()
    const id = this.id(scope, cardKey)
    const kept = this.memory.get(id)
    if (kept && kept.verdict !== this.verdictStamp(cardKey, scope === 'live')) this.drop(scope, [cardKey])
    const current = this.memory.get(id)
    if (current && !options.refresh) {
      void this.build(source, cardKey, snapshotId, true).catch(error => this.gone(scope, cardKey, error))
      return current.answer
    }
    const retry = Boolean(options.refresh)
    try {
      return await this.build(source, cardKey, snapshotId, retry)
    } catch (error) {
      this.gone(scope, cardKey, error)
      if (error instanceof TinsnipsNotFoundError) throw error
      const last = this.memory.get(id)?.answer
      if (last) {
        void this.build(source, cardKey, snapshotId, true).catch(err => this.gone(scope, cardKey, err))
        return last
      }
      if (!retry) void this.build(source, cardKey, snapshotId, true).catch(err => this.gone(scope, cardKey, err))
      throw error
    }
  }

  async warm(source: CardSource, cards: Array<{ card_key: string; packet_version?: string | null; text_version?: string; comment_marks?: unknown }>, snapshotId: string) {
    await runWithConcurrency(cards, 2, async card => {
      const kept = this.kept(source.kind, card.card_key)
      if (kept && !card.packet_version) return
      if (kept && kept.packet.packet_version === card.packet_version
        && kept.text_version === card.text_version
        && JSON.stringify(kept.packet.comment_marks ?? []) === JSON.stringify(card.comment_marks ?? [])) return
      await this.answer(source, card.card_key, snapshotId, { refresh: true }).catch(error => this.gone(source.kind, card.card_key, error))
    })
  }

  private async readOnce(source: CardSource, cardKey: string, snapshotId: string, retry: boolean) {
    for (let attempt = 0; ; attempt++) {
      let wait: number | null = null
      try {
        return await withSourceRead(() => buildCardAnswer({
          source,
          store: this.store,
          liveActions: false,
          cardKey,
          snapshotId,
          released: source.kind === 'live' ? releasedResults(this.root) : undefined,
          open: source.kind === 'live' ? readReleases(this.root).open : undefined,
          clips: source.kind === 'live' ? this.clips : undefined,
          root: this.root ?? getConfigRoot(),
        }))
      } catch (error) {
        wait = retry ? retryWait(error, attempt) : null
        if (wait == null || attempt >= RETRY_MS.length) throw error
      }
      await new Promise(resolve => setTimeout(resolve, wait))
    }
  }

  private remember(id: string, born: number, pending: Promise<TinsnipsCardAnswer> | null, cardKey: string, live: boolean, answer: TinsnipsCardAnswer, verdict: string) {
    if ((this.born.get(id) ?? 0) === born && (pending == null || this.inflight.get(id)?.pending === pending)) {
      const last = this.memory.get(id)?.answer
      if (last && keptComplete(last) && !keptComplete(answer) && sameKeptCard(last, answer)) return last
      this.memory.set(id, { answer, verdict })
      if (live) this.clipsStamp.set(cardKey, cardClipStamp(this.root ?? getConfigRoot(), cardKey))
      this.persist()
    }
    return this.memory.get(id)?.answer ?? answer
  }

  private build(source: CardSource, cardKey: string, snapshotId: string, retry = false): Promise<TinsnipsCardAnswer> {
    const id = this.id(source.kind, cardKey)
    const running = this.inflight.get(id)
    if (running && (retry || !running.retry)) return running.pending
    const born = this.born.get(id) ?? 0
    const live = source.kind === 'live'
    const verdict = this.verdictStamp(cardKey, live)
    if (!retry && running?.retry) {
      return this.readOnce(source, cardKey, snapshotId, false).then(answer =>
        this.remember(id, born, null, cardKey, live, answer, verdict))
    }
    const pending: Promise<TinsnipsCardAnswer> = this.readOnce(source, cardKey, snapshotId, retry).then(answer =>
      this.remember(id, born, pending, cardKey, live, answer, verdict)
    ).finally(() => {
      if (this.inflight.get(id)?.pending === pending) this.inflight.delete(id)
    })
    this.inflight.set(id, { pending, retry })
    return pending
  }
}
