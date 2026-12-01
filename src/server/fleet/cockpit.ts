import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { ok, fail } from '../api/envelope'
import { readBody } from '../api/readBody'
import { getConfigRoot } from '../configRoot'
import { loadFleetConfig, firstmatePortWindow } from './config'
import { LedgerWatcher } from '../firstmate/ledger-watcher'
import { FirstmateViews } from '../firstmate/views'
import { log } from '../logger'
import { githubCliJson } from '../pulls/github'
import { resolveCorsHeaders } from '../api/cors'
import { currentOriginAllowlist } from '../api/originAllowlist'
import { buildAttentionCards, parsePullUrl, type AttentionBacklogRow, type AttentionCard, type AttentionTask, type FinishedPullStatus, type ReviewStatus } from './attention'
import { sourceRequests } from './requests'
import { dismissDirect } from './dismiss'
import { FleetOutbox, type OutboxMessage, type SubmitResult, type WatchdogDelivery } from './inbox'
import { directKey, directSet, WorkerMarks, WorkerMarksUnreadable } from './marks'
import { deliverKeys, deliverPrompt, PromptDeliveryError } from './promptInput'
import { displayedWorkerState, secondmateActivityById, type MateSnapshot } from './workerState'
import { readFleetSnapshot } from './snapshot'
import { loadReviewHomes, resolveReviewHome } from './reviewHomes.mjs'
import type { BridgeUpdate } from '../../shared/ask'
import { homeLabel } from '../../shared/reconciliationLabels'
import { mainHomeLabel } from '../../shared/waitingOnMain'

interface SnapshotTask extends AttentionTask {
  id?: unknown
  kind?: unknown
  project?: unknown
  branch?: unknown
  paths?: MateSnapshot['paths'] & { worktree?: { path?: unknown } }
  current_state?: { state?: unknown; source?: unknown; detail?: unknown; observed_at?: unknown; freshness?: unknown }
  endpoint?: { target?: unknown; exists?: unknown; agent_alive?: unknown; status?: unknown }
  pr?: { url?: unknown }
  backlog?: { title?: unknown; state?: unknown }
}

export interface CockpitWorker {
  key: string
  id: string
  home: string
  kind: string
  state: string
  detail: string
  observedAt: string | null
  freshness: string
  objective: string
  project: string
  worktree: string
  branch: string
  prUrl: string | null
  terminalAvailable: boolean
  direct: boolean
}

const str = (value: unknown, fallback = 'unknown'): string => typeof value === 'string' && value.trim() ? value : fallback
const homeNoteId = (identity: string) => `${identity.slice(0, 8)}-${identity.slice(8, 12)}-5${identity.slice(13, 16)}-a${identity.slice(17, 20)}-${identity.slice(20, 32)}`

export interface WatchdogFindingNote {
  finding_key: string
  first_seen_at: number
  worker_homes?: string[]
  owner?: string
  subject: string
  body: string
}

/** First Mate owns the objective. Its documented brief heading is the only source we read. */
export function objectiveFromBrief(text: string): string | null {
  const section = text.match(/^## Captain's intent\s*\n([\s\S]*?)(?=^##\s|$(?![\s\S]))/m)?.[1]
  return section?.trim() || null
}

export class CockpitFleet {
  private workers: CockpitWorker[] = []
  private attention: AttentionCard[] = []
  private deskRequests: AttentionCard[] = []
  private deskResponseKeys = new Set<string>()
  private targets = new Map<string, { id: string; target: string | null }>()
  private watchers: LedgerWatcher[] = []
  private timer: ReturnType<typeof setInterval> | null = null
  private polling: Promise<void> | null = null
  private again = false
  private views: FirstmateViews
  private homes: string[]
  private errors: string[] = []
  private marksUnreadable = false
  private reviews = new Map<string, { status: ReviewStatus; until: number }>()
  private reviewing = new Set<string>()
  private ready = false
  private outbox = new FleetOutbox()
  private marks = new WorkerMarks()

  constructor(private onSourceRefreshTick?: () => void) {
    const config = loadFleetConfig(getConfigRoot())
    this.homes = config.firstmate.homes
    this.views = new FirstmateViews({ window: firstmatePortWindow(config) })
  }

  start(): void {
    void this.views.start().catch(err => log.warn('fleet', `terminal view sweep failed: ${(err as Error).message}`))
    for (const home of this.homes) {
      const watcher = new LedgerWatcher({ home, onBatch: () => this.refresh() })
      watcher.start()
      this.watchers.push(watcher)
    }
    this.timer = setInterval(() => { this.onSourceRefreshTick?.(); void this.refresh() }, 20_000)
    this.timer.unref?.()
    void this.refresh()
    this.onSourceRefreshTick?.()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    for (const watcher of this.watchers) watcher.stop()
    this.views.stop()
  }

  list(includePullStatus = false): { ready: boolean; workers: Array<CockpitWorker & { terminalPid: number | null; prStatus?: FinishedPullStatus }>; attention: Array<AttentionCard & { home: string | null }>; errors: string[] } {
    const workers = this.workers.map(worker => {
      const prStatus = includePullStatus && worker.prUrl ? this.reviews.get(worker.prUrl)?.status : undefined
      return {
        ...worker, terminalPid: this.views.pidOf(worker.key),
        ...((prStatus === 'merged' || prStatus === 'closed') && { prStatus }),
      }
    })
    return { ready: this.ready, workers, attention: this.attention.map(card => ({ ...card, home: this.homes[card.homeIndex] ?? null })), errors: this.marksUnreadable ? [...this.errors, 'Worker marks could not be read'] : this.errors }
  }

  portOf(key: string): number | null { return this.views.portOf(key) }

  messages() {
    const deliveryHomes = [...new Set([...this.homes, ...loadReviewHomes(getConfigRoot()).map(row => row.home)])]
    return this.outbox.list(deliveryHomes, message => (message.sourceAnchor ? this.deskRequests : this.attention).some(card => this.sameCall(card, message)), this.ready && this.errors.length === 0)
  }

  completeDecision(requestId: string) { return this.outbox.completeDecision(requestId) }

  private sameCall(card: AttentionCard, message: OutboxMessage): boolean {
    if (message.sourceAnchor) return card.key === message.sourceAnchor && this.homes[card.homeIndex] === message.home
    return this.homes[card.homeIndex] === message.home &&
      ((message.holdId !== null && card.holdId === message.holdId) ||
        (card.type === message.cardType && card.taskId === message.taskId && card.decisionKey === message.decisionKey))
  }

  private describe(message: OutboxMessage, card = [...this.deskRequests, ...this.attention].find(item => this.sameCall(item, message))): string {
    const worker = this.workers.find(item => item.home === message.home && item.id === message.taskId)
    const target = [message.taskId ? `task ${message.taskId}` : 'First Mate backlog',
      message.decisionKey ? `decision ${message.decisionKey}` : message.cardType && `${message.cardType} card`,
      message.holdId && `hold ${message.holdId}`].filter(Boolean).join(', ')
    return `${message.kind === 'answer' ? 'Answer for' : 'Message about'} ${target} (${card?.headline ?? worker?.objective ?? 'context unavailable'})`
  }

  async submit(input: unknown, decisionResolution?: OutboxMessage['decisionResolution']): Promise<SubmitResult | null> {
    if (!input || typeof input !== 'object') return null
    const value = input as Record<string, unknown>
    const { requestId, anchorKey, kind, text } = value
    if (typeof requestId !== 'string' || !/^tinstar-[a-f0-9-]{36}$/.test(requestId) ||
      typeof text !== 'string' || !text.trim() || text.length > (decisionResolution && kind === 'answer' ? 13_000 : 10_000) ||
      (kind !== 'answer' && kind !== 'message')) return null
    const previous = await this.outbox.get(requestId)
    if (previous) {
      if (typeof anchorKey === 'string' && previous.sourceAnchor && anchorKey !== previous.sourceAnchor) return null
      if (previous.kind !== kind || previous.text !== text.trim() || !this.homes.includes(previous.home)) return null
      return this.outbox.submit(previous, this.describe(previous))
    }
    if (typeof anchorKey !== 'string') return null
    if (anchorKey.startsWith('desk-source:') && !this.deskResponseKeys.has(anchorKey)) return null
    const card = [...this.deskRequests, ...this.attention].find(item => item.key === anchorKey)
    const worker = this.workers.find(item => item.key === anchorKey)
    if (kind === 'answer' && card?.type !== 'decision') return null
    const home = card ? this.homes[card.homeIndex] : worker?.home
    if (!home || !this.homes.includes(home)) return null
    const message: OutboxMessage = {
      requestId, home, kind, text: text.trim(),
      ...(decisionResolution ? { decisionResolution } : {}),
      ...(anchorKey.startsWith('desk-source:') ? { sourceAnchor: anchorKey } : {}),
      taskId: card ? card.taskId : worker!.id,
      decisionKey: card?.decisionKey ?? null,
      holdId: card?.holdId ?? null,
      cardType: card?.type ?? null,
    }
    return this.outbox.submit(message, this.describe(message, card))
  }

  /** Server-owned deployment handoffs reuse the existing durable inbox delivery. */
  async deliverReviewException(home: string, identity: string, text: string): Promise<SubmitResult> {
    const ownerHome = resolveReviewHome(loadReviewHomes(getConfigRoot()), home)
    if (!ownerHome) return { saved: false, error: 'Firstmate home is not configured or its label is ambiguous', canReceive: 'unknown' }
    const requestId = homeNoteId(identity)
    const prior = await this.outbox.get(requestId)
    return this.outbox.submit(prior ?? { requestId, home: ownerHome, kind: 'message', taskId: null, decisionKey: null, holdId: null, cardType: null, text }, 'Tin Star guarded deployment')
  }

  async deliverWatchdogFinding({ finding_key, first_seen_at, worker_homes, owner, subject, body }: WatchdogFindingNote, caller: string): Promise<WatchdogDelivery> {
    const identity = JSON.stringify([finding_key, first_seen_at])
    const requestId = homeNoteId(createHash('sha256').update(`watchdog-finding:${identity}`).digest('hex'))
    const homes = loadReviewHomes(getConfigRoot())
    const selector = owner?.trim()
    const ownerHome = selector
      ? resolveReviewHome(homes.map(row => ({ ...row, label: homeLabel(row).toLowerCase() })), selector.startsWith('/') ? selector : selector.toLowerCase())
      : null
    const linked = (worker_homes ?? []).filter(path => homes.some(row => row.home === path)).sort()
    const linkedHome = ownerHome && linked.includes(ownerHome) ? ownerHome : linked[0]
    const coordinator = this.watchdogCoordinatorHome(homes)
    const ownerSource = homes.filter(row => row.home === (linkedHome ?? ownerHome ?? coordinator)).at(-1)
    const text = `${caller}:\nOwning home: ${ownerSource ? homeLabel(ownerSource) : 'Coordinator'}\n${subject}\n\n${body}`
    try {
      return await this.outbox.submitWatchdogFinding(requestId, coordinator, text)
    } catch (error) {
      return { saved: false, error: (error as Error).message, home: null }
    }
  }

  private watchdogCoordinatorHome(homes = loadReviewHomes(getConfigRoot())): string | null {
    const explicit = homes.filter(row => mainHomeLabel(row.label))
    return resolveReviewHome(explicit.length ? explicit : homes.filter(row => mainHomeLabel(homeLabel(row))), undefined)
  }

  async watchdogBridgeWork() {
    if (!this.watchdogCoordinatorHome()) return []
    return this.outbox.watchdogBridgeWork().catch(() => {
      log.warn('fleet', 'Watchdog outbox unavailable; coordinator notes will retry')
      return []
    })
  }

  ownsWatchdogFinding(requestId: string) {
    // An unavailable fleet outbox must not block receipts for ordinary Ask requests.
    return this.outbox.ownsWatchdogFinding(requestId).catch(() => false)
  }

  async acknowledgeWatchdogFinding(update: BridgeUpdate): Promise<boolean> {
    const coordinator = this.watchdogCoordinatorHome()
    return !!coordinator && this.outbox.acknowledgeWatchdogFinding(coordinator, update)
  }

  /** Closes a classified decision here. An unclassified decision stays on the inbox-note path. */
  async dismiss(key: string): Promise<{ dismissed: true } | { dismissed: false; fallback: true } | { dismissed: false; error: string } | null> {
    if (key.startsWith('desk-source:') && !this.deskResponseKeys.has(key)) return null
    const card = [...this.deskRequests, ...this.attention].find(item => item.key === key)
    const home = card ? this.homes[card.homeIndex] : undefined
    if (!card || !home || !this.homes.includes(home)) return null
    if ((card.dismissal === 'captain-hold' && card.holdId) || (card.dismissal === 'resolve-key' && card.taskId && card.decisionKey)) {
      return dismissDirect(home, card)
    }
    if (card.type === 'decision' && card.decisionKey) return { dismissed: false, fallback: true }
    return null
  }

  /** Persists a direct mark and notes First Mate only when the mark changes. */
  async setDirect(key: string, direct: boolean): Promise<{ direct: boolean; note: SubmitResult | null } | null> {
    const worker = this.workers.find(item => item.key === key)
    if (!worker) return null
    const changed = await this.marks.queue(async () => {
      const current = this.workers.find(item => item.home === worker.home && item.id === worker.id)
      if (!current) return null
      const changed = await this.marks.change(worker.home, worker.id, direct)
      this.workers = this.workers.map(item => item.home === worker.home && item.id === worker.id ? { ...item, direct } : item)
      return changed
    })
    if (changed === null) return null
    if (!changed) return { direct, note: null }
    const message: OutboxMessage = {
      requestId: `tinstar-${randomUUID()}`,
      home: worker.home,
      kind: 'message',
      taskId: worker.id,
      decisionKey: null,
      holdId: null,
      cardType: null,
      text: direct ? 'This worker is marked direct.' : 'This worker is marked managed.',
    }
    const note = await this.outbox.submit(message, `Message about task ${worker.id}`)
      .catch((error: Error): SubmitResult => ({ saved: false, error: error.message, canReceive: 'unknown' }))
    return { direct, note }
  }

  async terminal(key: string) {
    const ref = this.targets.get(key)
    if (!ref) return null
    const result = await this.views.ensure(key, ref.id, ref.target)
    if (result.state !== 'live') return { key, ...result }
    return { key, ...result, pid: this.views.pidOf(key) }
  }

  async leaveTerminal(key: string): Promise<boolean> {
    if (!this.targets.has(key)) return false
    await this.views.leave(key)
    return true
  }

  /** Paste a prompt, or one composer key, into the worker pane the terminal shows. */
  async deliverComposer(key: string, kind: 'prompt' | 'keys', body: { text?: unknown; keys?: unknown }): Promise<{ ok: true } | { ok: false; code: 'BAD_REQUEST' | 'CONFLICT' | 'BACKEND_UNAVAILABLE'; message: string } | null> {
    const ref = this.targets.get(key)
    if (!ref) return null
    if (!ref.target) return { ok: false, code: 'CONFLICT', message: 'no window recorded yet' }
    try {
      if (kind === 'prompt') {
        if (typeof body.text !== 'string' || !body.text.trim()) return { ok: false, code: 'BAD_REQUEST', message: 'missing text' }
        await deliverPrompt(ref.target, body.text)
      } else {
        const keys = Array.isArray(body.keys) ? body.keys.filter((key): key is string => typeof key === 'string') : []
        if (!Array.isArray(body.keys) || keys.length !== body.keys.length || keys.length === 0) {
          return { ok: false, code: 'BAD_REQUEST', message: 'keys must be a non-empty array of strings' }
        }
        await deliverKeys(ref.target, keys)
      }
      return { ok: true }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (error instanceof PromptDeliveryError) return { ok: false, code: 'CONFLICT', message }
      return { ok: false, code: 'BACKEND_UNAVAILABLE', message }
    }
  }

  refresh(): Promise<void> {
    if (this.polling) { this.again = true; return this.polling }
    this.polling = (async () => {
      do {
        this.again = false
        const rows = await Promise.all(this.homes.map((home, index) => this.readHome(home, index)))
        const workers = rows.flatMap(row => row.workers)
        const attention = rows.flatMap(row => row.attention)
        // Failed reads retain display data, but never retain a Desk write route.
        this.deskRequests = rows.flatMap(row => row.requests.map(entry => entry.card))
        this.deskResponseKeys = new Set(rows.flatMap(row => row.requests.filter(entry => entry.ownerReady && entry.request.id).map(entry => entry.card.key)))
        const targets = new Map(rows.flatMap(row => [...row.targets]))
        const errors = rows.flatMap(row => row.error ? [row.error] : [])
        // Preserve a home's last known workers if a transient snapshot read fails.
        for (const [index, row] of rows.entries()) {
          if (!row.error) continue
          for (const worker of this.workers.filter(w => w.home === this.homes[index])) {
            workers.push({ ...worker, freshness: 'unknown' })
            const target = this.targets.get(worker.key)
            if (target) targets.set(worker.key, target)
          }
          attention.push(...this.attention.filter(card => card.key.startsWith(`attention-${index}:`)))
        }
        for (const old of this.workers) {
          if (targets.has(old.key)) continue
          this.views.release(old.key)
        }
        // Stamp inside the marks queue so a toggle cannot publish a stale direct flag.
        let marksUnreadable = false
        await this.marks.queue(async () => {
          try {
            const marked = directSet(await this.marks.read())
            this.workers = workers.map(worker => ({ ...worker, direct: marked.has(directKey(worker.home, worker.id)) }))
          } catch (error) {
            if (!(error instanceof WorkerMarksUnreadable)) throw error
            marksUnreadable = true
            const previous = new Map(this.workers.map(worker => [directKey(worker.home, worker.id), worker.direct]))
            this.workers = workers.map(worker => ({ ...worker, direct: previous.get(directKey(worker.home, worker.id)) ?? false }))
          }
        })
        const seenPulls = new Set<string>()
        this.attention = attention.filter(card => {
          if (card.type !== 'review' || !card.prUrl) return true
          if (seenPulls.has(card.prUrl)) return false
          seenPulls.add(card.prUrl)
          return true
        })
        this.targets = targets
        this.errors = errors
        this.marksUnreadable = marksUnreadable
        this.ready = true
        const pulls = new Set(workers.map(worker => worker.prUrl))
        for (const url of this.reviews.keys()) if (!pulls.has(url)) this.reviews.delete(url)
        for (const [key, ref] of targets) {
          if (this.views.portOf(key) === null) continue
          void this.views.ensure(key, ref.id, ref.target)
            .catch(err => log.warn('fleet', `terminal view check failed: ${(err as Error).message}`))
        }
      } while (this.again)
    })().catch(err => log.warn('fleet', `snapshot refresh failed: ${(err as Error).message}`))
      .finally(() => { this.polling = null })
    return this.polling
  }

  private async readHome(home: string, index: number): Promise<{
    workers: CockpitWorker[]
    attention: AttentionCard[]
    requests: ReturnType<typeof sourceRequests>
    targets: Map<string, { id: string; target: string | null }>
    error: string | null
  }> {
    const targets = new Map<string, { id: string; target: string | null }>()
    try {
      const snapshot = await readFleetSnapshot(home) as {
        schema?: string; tasks?: SnapshotTask[]; backlog?: { records?: AttentionBacklogRow[] }
        secondmate_current?: { records?: unknown }
      }
      if (snapshot.schema !== 'fm-fleet-snapshot.v1' || !Array.isArray(snapshot.tasks)) throw new Error('unexpected snapshot format')
      const backlog = Array.isArray(snapshot.backlog?.records) ? snapshot.backlog.records : []
      const titles = new Map(backlog.map(r => [r.id, r.title]))
      const mateActivity = secondmateActivityById(snapshot)
      const workers = await Promise.all(snapshot.tasks.map(async task => {
        const id = str(task.id, '')
        if (!id) return null
        const key = `cockpit-${index}-${id}`
        const target = typeof task.endpoint?.target === 'string' ? task.endpoint.target : null
        targets.set(key, { id, target })
        let objective = str(task.backlog?.title ?? titles.get(id), 'unknown')
        try {
          const brief = await readFile(join(home, 'data', id, 'brief.md'), 'utf8')
          objective = objectiveFromBrief(brief) ?? objective
        } catch { /* backlog title is the documented fallback */ }
        const prUrl = typeof task.pr?.url === 'string' && parsePullUrl(task.pr.url)
          ? task.pr.url : null
        const displayed = displayedWorkerState(task, mateActivity.get(id) ?? null)
        const worker: CockpitWorker = {
          key, id, home, kind: str(task.kind), state: displayed.state,
          detail: displayed.detail, observedAt: typeof task.current_state?.observed_at === 'string' ? task.current_state.observed_at : null,
          freshness: str(task.current_state?.freshness), objective,
          project: str(task.project), worktree: str(task.paths?.worktree?.path),
          branch: str(task.branch), prUrl, terminalAvailable: !!target, direct: false,
        }
        return worker
      }))
      const presentWorkers = workers.filter((w): w is CockpitWorker => w !== null)
      const pullUrls = [...new Set(presentWorkers.map(worker => worker.prUrl).filter((url): url is string => !!url))]
      const reviewStatuses = new Map(pullUrls.map(url => [url, this.reviewStatus(url)] as const))
      const attention = buildAttentionCards(index, snapshot.tasks, backlog, presentWorkers, reviewStatuses)
      const requests = sourceRequests(home, index, snapshot.tasks, backlog, presentWorkers)
      return { workers: presentWorkers, attention, requests, targets, error: null }
    } catch (err) {
      return { workers: [], attention: [], requests: [], targets, error: `${home}: ${(err as Error).message}` }
    }
  }

  private reviewStatus(url: string): ReviewStatus {
    const cached = this.reviews.get(url)
    if (!cached || (cached.status !== 'merged' && cached.until <= Date.now())) void this.fetchReviewStatus(url, cached?.status)
    return cached?.status ?? 'unknown'
  }

  private async fetchReviewStatus(url: string, previous: ReviewStatus | undefined): Promise<void> {
    const parsed = parsePullUrl(url)
    if (!parsed || this.reviewing.has(url)) return
    this.reviewing.add(url)
    let status: ReviewStatus = 'unknown'
    try {
      // GitHub is authoritative for merge state; First Mate's PR URL can outlive a merge.
      const pull = await githubCliJson(parsed.apiPath, '{state,merged_at}', { timeout: 8_000, maxBuffer: 1024 * 1024 }, false) as { state?: unknown; merged_at?: unknown }
      if (pull.merged_at) status = 'merged'
      else if (pull.state === 'open' || pull.state === 'closed') status = pull.state
    } catch (err) {
      if (previous === 'merged' || previous === 'closed') status = previous
      else if (previous !== 'unknown') log.warn('fleet', `pull request status unavailable: ${(err as Error).message}`)
    } finally {
      this.reviewing.delete(url)
    }
    this.reviews.set(url, { status, until: Date.now() + (status === 'unknown' ? 300_000 : 60_000) })
    if (status !== (previous ?? 'unknown')) void this.refresh()
  }
}

export async function handleCockpitRequest(fleet: CockpitFleet, req: IncomingMessage, res: ServerResponse, authorizePulls?: (req: IncomingMessage) => Promise<boolean>): Promise<boolean> {
  const path = (req.url ?? '').split('?')[0]
  const terminalMatch = path?.match(/^\/api\/fleet\/([^/]+)\/terminal$/)
  const leaveMatch = path?.match(/^\/api\/fleet\/([^/]+)\/terminal\/leave$/)
  const directMatch = path?.match(/^\/api\/fleet\/([^/]+)\/direct$/)
  const promptMatch = path?.match(/^\/api\/sessions\/([^/]+)\/prompt$/)
  const keysMatch = path?.match(/^\/api\/sessions\/([^/]+)\/send-keys$/)
  if (path !== '/api/fleet' && path !== '/api/fleet/messages' && path !== '/api/fleet/dismiss' && !terminalMatch && !leaveMatch && !directMatch && !promptMatch && !keysMatch) return false
  const allowedOrigins = currentOriginAllowlist()
  const headers = resolveCorsHeaders({ origin: req.headers.origin, allowlist: allowedOrigins }) as Record<string, string>
  if (req.method === 'OPTIONS') {
    res.writeHead(204, headers)
    res.end()
    return true
  }
  if (path === '/api/fleet' && req.method === 'GET') {
    const includePullStatus = (!req.headers.origin || allowedOrigins.includes(req.headers.origin)) && (await authorizePulls?.(req)) === true
    return ok(res, fleet.list(includePullStatus), {
      headers: { ...headers, 'Cache-Control': 'no-store', Vary: 'Tailscale-User-Login, Origin' },
    })
  }
  if (path === '/api/fleet/messages' && req.method === 'GET') {
    try { return ok(res, await fleet.messages(), { headers }) }
    catch { return fail(res, 'BACKEND_UNAVAILABLE', 'Messages unavailable', { headers }) }
  }
  if (path === '/api/fleet/dismiss' && req.method === 'POST') {
    if (req.headers.origin && !allowedOrigins.includes(req.headers.origin)) return fail(res, 'FORBIDDEN', 'Origin not allowed', { headers })
    if (!req.headers['content-type']?.startsWith('application/json')) return fail(res, 'BAD_REQUEST', 'Expected JSON', { headers })
    let input: unknown
    try { input = JSON.parse(await readBody(req)) } catch { return fail(res, 'BAD_REQUEST', 'Invalid dismiss', { headers }) }
    const key = input && typeof input === 'object' ? (input as { key?: unknown }).key : undefined
    if (typeof key !== 'string' || !key) return fail(res, 'BAD_REQUEST', 'Expected a decision', { headers })
    const result = await fleet.dismiss(key)
    return result ? ok(res, result, { headers }) : fail(res, 'BAD_REQUEST', 'Decision is unavailable', { headers })
  }
  if (path === '/api/fleet/messages' && req.method === 'POST') {
    // An unrelated page must not queue a note through the operator's local server.
    if (req.headers.origin && !allowedOrigins.includes(req.headers.origin)) return fail(res, 'FORBIDDEN', 'Origin not allowed', { headers })
    if (!req.headers['content-type']?.startsWith('application/json')) return fail(res, 'BAD_REQUEST', 'Expected JSON', { headers })
    let input: unknown
    try { input = JSON.parse(await readBody(req)) } catch { return fail(res, 'BAD_REQUEST', 'Invalid message', { headers }) }
    try {
      const result = await fleet.submit(input)
      return result ? ok(res, result, { headers }) : fail(res, 'BAD_REQUEST', 'Message target is unavailable', { headers })
    } catch (error) { return fail(res, 'CONFLICT', (error as Error).message, { headers }) }
  }
  if (directMatch && req.method === 'POST') {
    if (req.headers.origin && !allowedOrigins.includes(req.headers.origin)) return fail(res, 'FORBIDDEN', 'Origin not allowed', { headers })
    if (!req.headers['content-type']?.startsWith('application/json')) return fail(res, 'BAD_REQUEST', 'Expected JSON', { headers })
    let input: unknown
    try { input = JSON.parse(await readBody(req)) } catch { return fail(res, 'BAD_REQUEST', 'Invalid mark', { headers }) }
    const direct = input && typeof input === 'object' ? (input as { direct?: unknown }).direct : undefined
    if (typeof direct !== 'boolean') return fail(res, 'BAD_REQUEST', 'Expected a direct mark', { headers })
    try {
      const result = await fleet.setDirect(decodeURIComponent(directMatch[1]!), direct)
      return result ? ok(res, result, { headers }) : fail(res, 'NOT_FOUND', 'Worker not found', { headers })
    } catch (error) {
      if (error instanceof WorkerMarksUnreadable) return fail(res, 'CONFIG_UNAVAILABLE', 'Worker marks could not be read', { headers })
      return fail(res, 'CONFLICT', (error as Error).message, { headers })
    }
  }
  if (terminalMatch && req.method === 'GET') {
    const result = await fleet.terminal(decodeURIComponent(terminalMatch[1]!))
    return result ? ok(res, result, { headers }) : fail(res, 'NOT_FOUND', 'Worker not found', { headers })
  }
  if (leaveMatch && req.method === 'POST') {
    if (req.headers.origin && !allowedOrigins.includes(req.headers.origin)) return fail(res, 'FORBIDDEN', 'Origin not allowed', { headers })
    const left = await fleet.leaveTerminal(decodeURIComponent(leaveMatch[1]!))
    return left ? ok(res, { left: true }, { headers }) : fail(res, 'NOT_FOUND', 'Worker not found', { headers })
  }
  if ((promptMatch || keysMatch) && req.method === 'POST') {
    if (req.headers.origin && !allowedOrigins.includes(req.headers.origin)) return fail(res, 'FORBIDDEN', 'Origin not allowed', { headers })
    if (!req.headers['content-type']?.startsWith('application/json')) return fail(res, 'BAD_REQUEST', 'Expected JSON', { headers })
    let body: { text?: unknown; keys?: unknown }
    try { body = JSON.parse(await readBody(req)) } catch { return fail(res, 'BAD_REQUEST', 'Invalid prompt', { headers }) }
    const key = decodeURIComponent((promptMatch ?? keysMatch)![1]!)
    const result = await fleet.deliverComposer(key, promptMatch ? 'prompt' : 'keys', body)
    if (!result) return fail(res, 'NOT_FOUND', 'Worker not found', { headers })
    return result.ok ? ok(res, null, { headers }) : fail(res, result.code, result.message, { headers })
  }
  return false
}
