import { createHash } from 'node:crypto'
import { waitingIds } from '../../shared/tinsnipsWaiting'
import { clipFiles } from './clipDigest'
import { pendingRemakes, saveSnipStep, snipProgress } from './snipProgress'
import { finishRemake, remakeHistory } from './remakes'
import { quality, qualityRows } from './quality'
import { watchRecordings, voiceFeedback } from './voiceFeedback'
import { Corpus, ContentConflict, recordSchema } from './corpus'
import { resultVersion } from './queue'
import { pipeline } from 'node:stream/promises'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { ZodError } from 'zod'
import { legacyFeedbackRequest } from '../../shared/snipFeedback'
import { saveFeedback, saveRecording } from './feedback'
import { ok, fail } from '../api/envelope'
import { LIVE_ACTIONS_OFF_MESSAGE, tinsnipsStepSchema, tinsnipsClipUsageAnswerSchema, tinsnipsFollowUpListSchema, tinsnipsPlaceAnswerSchema, tinsnipsPlaceRequestSchema, tinsnipsQueueQuerySchema, type TinsnipsHold, type TinsnipsMediaDescriptor, type TinsnipsPlaceRequest, type TinsnipsQueueAnswer } from '../../shared/tinsnipsApi'
import type { ReviewPacket, ReviewerVerdictRef } from '../../shared/reviewPacket'
import { type ReviewOrigin, authorizeTinsnipsOwner, hasUiHandshake, originAllowed, tinsnipsHeaders } from './identity'
import { installToken, mcpBearerRefusal } from '../reconciliation/mcp'
import { log } from '../logger'
import { faultLine, TinsnipsNotFoundError, TinsnipsReadError } from './errors'
import { cardHasReadyClip, cardHold, clipResult, readComplete, playbackMedia, resolveCardTarget } from './queue'
import { textVersion } from './savedInput'
import { hasAllComments } from './topics'
import type { CardFacts, CardSource } from './source'
import { IsolatedSource } from './isolated'
import { CardKeeper, SnapshotKeeper, prioritizeWarmCards } from './snapshot'
import { intakeVersionKey, TinsnipsStore } from './store'
import { loadTinsnipsConfig, loadTinsnipsConfigSync } from './config'
import type { TestIdentity } from './config'
import { IntakeWorker, type IntakeWorkerOptions } from './intake'
import { WriteGate, type Whois } from './writeGate'
import { join } from 'node:path'
import { getConfigRoot } from '../configRoot'
import { discardBody, readBody } from '../api/readBody'
import type { Reviewer } from './review'
import { Actions, AuthRefused, Conflict, Refused } from './actions'
import { mediaResponseHeaders } from './mediaHeaders'
import { Posters } from './poster'
import { LiveClips } from './chapters/live'
import { openPreparedFile, preparedClip } from './prepared'
import { refreshSavedResults } from './savedResults'
import { readUpload, refused, SnipUploads, type Placed, type PlacedSnip } from './upload'

const BASE = '/api/tinsnips'

function callerName(req: IncomingMessage, fallback: string) {
  const raw = req.headers['x-tinstar-caller']
  return typeof raw === 'string' && raw.trim() ? raw.trim().slice(0, 128) : fallback
}

function leftReview(hold: TinsnipsHold | null | undefined) {
  return hold?.kind === 'other' && hold.text === 'Card left review'
}

async function missingReviewTarget(source: CardSource, key: string) {
  const target = await source.resolveCard?.(key)
  if (target) {
    const hold = await source.readHold?.(target)
    if (hold?.kind === 'unreadable') return undefined
    return leftReview(hold) ? null : target
  }
  if (!source.jiraTarget) return undefined
  const card = await source.jiraTarget.readCardByKey(key)
  return card.status === 'Ready for Review' ? { id: card.id, key, title: card.name } : null
}

function wrapPlacedLiveSource(source: CardSource, store: TinsnipsStore): CardSource {
  return new Proxy(source, {
    get(target, prop) {
      if (prop === 'listReviewCards') {
        return async () => {
          const listed = await target.listReviewCards()
          if (!listed.complete) return listed
          const targets = [...listed.targets]
          const present = new Set(listed.targets.map(item => item.key))
          for (const key of store.placedCardKeys()) {
            if (present.has(key)) continue
            const card = await missingReviewTarget(target, key).catch(() => undefined)
            if (card === null) store.removePlacement(key)
            if (card) targets.push(card)
          }
          return { ...listed, targets, expected: listed.expected === null ? null : listed.expected + targets.length - listed.targets.length }
        }
      }
      if (prop === 'readPacket') {
        return async (card: Parameters<CardSource['readPacket']>[0]) => {
          let fresh: ReviewPacket
          try {
            fresh = await target.readPacket(card)
          } catch (error) {
            const saved = store.placement(card.key)
            if (!saved) throw error
            return saved.packet
          }
          const saved = store.placement(card.key)
          if (!saved) return fresh
          if (fresh.review_cycle_from_history === true && fresh.submitted_at && Date.parse(fresh.submitted_at) > Date.parse(saved.logged_at)) {
            store.removePlacement(card.key)
            return fresh
          }
          return saved.packet
        }
      }
      if (prop === 'readFacts' && target.readFacts) {
        return async (card: Parameters<CardSource['readPacket']>[0]) => store.placement(card.key)?.facts ?? target.readFacts!(card)
      }
      if (prop === 'listMedia' && target.listMedia) {
        return async (card: Parameters<CardSource['readPacket']>[0], packet: ReviewPacket) =>
          store.placement(card.key)?.media ?? target.listMedia!(card, packet)
      }
      if (prop === 'readHold') {
        const readHold = target.readHold
        if (!readHold) return undefined
        return async (card: Parameters<CardSource['readPacket']>[0]) => {
          const hold = await readHold.call(target, card)
          if (!hold || hold.kind === 'unreadable') return hold
          if (leftReview(hold)) {
            store.removePlacement(card.key)
            return hold
          }
          return store.placement(card.key) ? null : hold
        }
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

export class TinsnipsApi {
  private readonly snapshots: Record<'live' | 'isolated', SnapshotKeeper>
  private readonly cards: Record<'live' | 'isolated', CardKeeper>
  private warming = false
  private toWarm?: TinsnipsQueueAnswer
  private warmed = ''
  private readonly actions: Actions
  readonly corpus: Corpus
  readonly clips: LiveClips
  readonly intake: IntakeWorker | null
  readonly uploads: SnipUploads
  private readonly posters: Posters
  private readonly refuseWrite: (req: ReviewOrigin) => Promise<string | null>

  private readonly rawLiveSource: CardSource
  private readonly liveSource: CardSource

  constructor(
    rawLiveSource: CardSource,
    private readonly isolatedSource: CardSource,
    store: TinsnipsStore,
    private readonly root?: string,
    isolatedStore = new TinsnipsStore(join(root ?? getConfigRoot(), 'tinsnips', 'isolated.sqlite')),
    reviewer?: Reviewer,
    options: { test?: TestIdentity; whois?: Whois; intake?: IntakeWorkerOptions } = {},
  ) {
    if (rawLiveSource.kind !== 'live' || isolatedSource.kind !== 'isolated' || isolatedStore === store)
      throw new Error('Isolated review data must have its own source and store')
    watchRecordings(root ?? getConfigRoot(), { live: store.db, isolated: isolatedStore.db })
    this.corpus = options.intake?.corpus ?? new Corpus(root)
    this.rawLiveSource = rawLiveSource
    const liveSource = wrapPlacedLiveSource(rawLiveSource, store)
    this.liveSource = liveSource
    this.posters = new Posters(store)
    this.uploads = new SnipUploads(store, rawLiveSource, root ?? getConfigRoot(),
      (data, caller, snip) => this.placeCard(data, caller, undefined, snip))
    const gate = new WriteGate(options.whois)
    this.refuseWrite = async req => options.test ? null : gate.refusal(req, (await loadTinsnipsConfig(root)).ownerDevices)
    this.clips = new LiveClips(liveSource, store, root ?? getConfigRoot())
    const cfg = loadTinsnipsConfigSync(root)
    const clipModelCommand = options.intake?.modelCommand ?? cfg.modelCommand ?? undefined
    const hasClipPlanner = Boolean(options.intake?.invokeClipPlanner || clipModelCommand)
    const reviewsEnabled = options.intake?.reviewsEnabled ?? Boolean(cfg.intake)
    store.manualSnips = !(reviewsEnabled && hasClipPlanner)
    this.intake = reviewsEnabled
      ? new IntakeWorker(liveSource, store, {
        root: root ?? getConfigRoot(),
        corpus: this.corpus,
        chapters: this.clips.service,
        reviewsEnabled,
        modelCommand: clipModelCommand,
        ...options.intake,
        onResult: key => {
          this.cards.live.drop([key])
          this.snapshots.live.startFresh(liveSource, [key])
          options.intake?.onResult?.(key)
        },
      })
      : null
    this.snapshots = {
      live: new SnapshotKeeper(store, async () => Boolean(liveSource.jiraTarget) && (await loadTinsnipsConfig(this.root)).liveActions, this.clips.service, root,
        (targets, packets, complete) => this.intake?.observeListed(targets, packets, complete),
        () => this.actions.decidingKeys('live'),
        () => Boolean(this.intake) || loadTinsnipsConfigSync(this.root).intake),
      isolated: new SnapshotKeeper(isolatedStore, () => Boolean(isolatedSource.jiraTarget), undefined, root,
        undefined, () => this.actions.decidingKeys('isolated')),
    }
    this.cards = {
      live: new CardKeeper(liveSource, store, this.clips.service, root, () => Boolean(this.intake) || loadTinsnipsConfigSync(this.root).intake),
      isolated: new CardKeeper(isolatedSource, isolatedStore, undefined, root),
    }
    const rootDir = root ?? getConfigRoot()
    this.actions = new Actions({
      live: { source: liveSource, store, test: options.test, refuseWrite: this.refuseWrite, target: liveSource.jiraTarget, invalidate: keys => this.forget('live', keys),
        onChangedRefusal: keys => { this.cards.live.drop(keys); this.snapshots.live.startFresh(liveSource, keys) },
        onSnipQueued: () => this.intake?.wake(),
        hasClipPlanner: !store.manualSnips,
        hasClip: (target, packet, verdict) => cardHasReadyClip({ source: liveSource, target, packet, verdict, store, clips: this.clips.service, root: rootDir }) },
      isolated: { source: isolatedSource, store: isolatedStore, refuseWrite: async () => null, target: isolatedSource instanceof IsolatedSource ? isolatedSource.jiraTarget : undefined, invalidate: keys => this.forget('isolated', keys),
        onChangedRefusal: keys => { this.cards.isolated.drop(keys); this.snapshots.isolated.startFresh(isolatedSource, keys) },
        hasClip: (target, packet, verdict) => cardHasReadyClip({ source: isolatedSource, target, packet, verdict, store: isolatedStore, root: rootDir }) },
    }, root, reviewer)
  }

  private forget(scope: 'live' | 'isolated', keys: string[]) {
    this.snapshots[scope].invalidate(scope, keys)
    this.cards[scope].drop(keys)
  }

  private boardRefreshInFlight: Promise<void> | null = null
  private boardRefreshQueued = false

  /** Feeds background intake from an already-triggered board refresh without polling separately. */
  async refreshIntakeFromBoard(): Promise<void> {
    if (!this.intake) return
    if (this.boardRefreshInFlight) {
      this.boardRefreshQueued = true
      return this.boardRefreshInFlight
    }
    this.boardRefreshInFlight = this.liveSource.listReviewCards()
      .then(listed => {
        this.snapshots.live.observeListing('live', listed)
        this.intake?.observeListed(listed.targets, undefined, listed.complete)
      })
      .catch(() => {})
      .finally(() => {
        this.boardRefreshInFlight = null
        if (this.boardRefreshQueued) {
          this.boardRefreshQueued = false
          void this.refreshIntakeFromBoard()
        }
      })
    return this.boardRefreshInFlight
  }

  /** Builds the cards after each refresh of the live list, first those with live actions. One run at a time. */
  private async warmCards(answer: TinsnipsQueueAnswer) {
    if (this.warmed >= answer.taken_at) return
    this.warmed = answer.taken_at
    this.toWarm = answer
    if (this.warming) return
    this.warming = true
    try {
      const rank = (card: TinsnipsQueueAnswer['cards'][number]) => {
        if (!card.topic && card.bucket === 'needs_input') return 0
        if (!card.topic && card.bucket !== 'skipped' && card.bucket !== 'gathering') return 1
        if (!card.topic && card.bucket !== 'skipped') return 2
        if (!card.topic) return 3
        return 4
      }
      while (this.toWarm) {
        const { cards, snapshot_id } = this.toWarm
        this.toWarm = undefined
        const sorted = [...cards].sort((a, b) => Number(b.live_action_allowed) - Number(a.live_action_allowed) || rank(a) - rank(b))
        const { firstIndividual, rest } = prioritizeWarmCards(sorted)
        const ordered = [...firstIndividual, ...rest]
        await this.cards.live.warm(ordered, snapshot_id, () => Boolean(this.toWarm))
      }
    } finally { this.warming = false }
  }

  private async serveCard(req: IncomingMessage, scope: 'live' | 'isolated', cardKey: string, snapshotId: string, mode: 'prefetch' | 'open' | 'fresh') {
    const card = await this.cards[scope].answer(cardKey, snapshotId, mode)
    // These depend on the visitor and on the settings of this moment, so they are never kept.
    const config = await loadTinsnipsConfig(this.root)
    const allowed = Boolean(this.sourceFor(scope).jiraTarget) && (scope === 'isolated'
      || (config.liveActions && this.actions.scopes.live.store.placedCardKeys().includes(cardKey)))
      && card.packet.read_failed !== true
    const refused = scope === 'isolated' ? null : !config.liveActions ? LIVE_ACTIONS_OFF_MESSAGE : await this.refuseWrite(req)
    return { ...card, live_actions_enabled: allowed && !refused, live_actions_notice: refused }
  }

  /** Reads the live list anew and builds its cards. Makes no clips. */
  async warmLive() {
    await this.warmCards((await this.snapshots.live.queue(this.liveSource, { wait: true })).answer)
  }

  private sourceFor(scope: 'live' | 'isolated'): CardSource {
    return scope === 'isolated' ? this.isolatedSource : this.liveSource
  }

  async handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const url = new URL(req.url ?? '/', 'http://local')
    if (!url.pathname.startsWith(`${BASE}/`) && url.pathname !== BASE) return false
    const headers = tinsnipsHeaders(req)
    if (!originAllowed(req)) return fail(res, 'FORBIDDEN', 'Origin not allowed', { headers })
    if (req.method === 'OPTIONS') { res.writeHead(204, headers); res.end(); return true }
    const object = url.pathname.match(/^\/api\/tinsnips\/corpus\/objects\/([a-f0-9]{64})$/)
    if (url.pathname === `${BASE}/place` || url.pathname === `${BASE}/upload` || url.pathname === `${BASE}/corpus` || object) {
      if (req.method !== 'POST') return fail(res, 'BAD_REQUEST', 'Use POST', { headers, status: 405 })
      const token = (() => { try { return installToken(this.root ?? getConfigRoot()) } catch { return null } })()
      const refusal = mcpBearerRefusal(req, token)
      if (refusal) {
        await discardBody(req)
        return fail(res, refusal.code, refusal.message, { headers, status: refusal.status })
      }
      if (url.pathname === `${BASE}/place`) return await this.handlePlace(req, res, headers)
      if (url.pathname === `${BASE}/upload`) {
        const files = await readUpload(req)
        const answer = files.ok ? await this.uploads.accept(files.data, callerName(req, 'Snip upload')) : files
        return answer.ok ? ok(res, answer.data, { headers }) : fail(res, answer.code, answer.message, { headers, status: answer.status })
      }
      try {
        const parts: Buffer[] = []
        for await (const chunk of req) parts.push(chunk)
        const bytes = Buffer.concat(parts)
        if (object) {
          await this.corpus.object(object[1]!, bytes)
          return ok(res, { hash: object[1] }, { headers })
        }
        const entry = recordSchema.parse(JSON.parse(bytes.toString()))
        // Reserve server event IDs so a writer cannot impersonate reviewer feedback.
        if (/^(?:feedback|action|make|placement|prepared):/.test(entry.id)) return fail(res, 'BAD_REQUEST', 'Reserved event ID', { headers })
        return ok(res, await this.corpus.ingest(entry), { headers })
      } catch (e) {
        if (e instanceof ContentConflict) return fail(res, 'CONFLICT', e.message, { headers })
        if (e instanceof ZodError || e instanceof SyntaxError) return fail(res, 'BAD_REQUEST', 'Invalid corpus entry', { headers })
        this.corpus.failure(e)
        return fail(res, 'INTERNAL', 'Corpus write failed', { headers })
      }
    }
    const owner = await authorizeTinsnipsOwner(req, this.root)
    if (!owner) return fail(res, 'OWNER_AUTH_REQUIRED', 'Authorized tailnet owner required for TinSnips', { headers })
    const mediaMatch = url.pathname.match(/^\/api\/tinsnips\/media\/([^/]+)\/([^/]+)$/)
    const mediaRead = Boolean(mediaMatch) && (req.method === 'GET' || req.method === 'HEAD')
    if (!mediaRead && !hasUiHandshake(req)) return fail(res, 'FORBIDDEN', 'UI handshake required', { headers })

    let responseKey: string | undefined
    try {
      const route = url.pathname.slice(BASE.length + 1)
      if (route === 'voice' || route.startsWith('voice/')) {
        const refused = req.method === 'POST' && await this.refuseWrite(req)
        if (refused) return fail(res, 'FORBIDDEN', refused, { headers })
        return voiceFeedback(this.root ?? getConfigRoot(), route, req, res, headers)
      }
      const scopeName = url.searchParams.get('scope') === 'isolated' ? 'isolated' : 'live'
      const feedbackDb = this.actions.scopes[scopeName].store.db
      const corpusRoot = scopeName === 'live' ? this.root ?? getConfigRoot() : undefined
      if (req.method === 'GET' && route === 'quality') {
        return ok(res, quality(qualityRows(feedbackDb, corpusRoot), url.searchParams), { headers })
      }
      if (req.method === 'GET' && route === 'remakes') {
        const clips: Record<string, number> = {}
        const history = remakeHistory(feedbackDb)
        if (corpusRoot) for (const subject of history) {
          const hash = subject.type !== 'group' && subject.version.clip_sha256
          if (!hash || !/^[a-f0-9]{64}$/.test(hash)) continue
          clips[hash] = clipFiles(this.corpus, hash).length
        }
        return ok(res, { history, clips }, { headers })
      }
      if (req.method === 'POST' && route === 'feedback') {
        const { scope, subject, events } = legacyFeedbackRequest.parse(JSON.parse(await readBody(req)))
        const changes = events.filter(event => event.kind !== 'transcript')
        const transcripts = events.filter(event => event.kind === 'transcript').map(event => event.payload)
        const deleted = new Set(transcripts.filter(item => item.state === 'deleted').map(item => item.job_id))
        const recordings = transcripts.filter(item => !deleted.has(item.job_id) && item.text?.trim())
        const refused = await this.actions.scopes[scope].refuseWrite(req)
        if (refused && (changes.length || recordings.length)) return fail(res, 'FORBIDDEN', refused, { headers })
        const db = this.actions.scopes[scope].store.db
        for (const { job_id, text } of recordings) {
          // Older edits used independent event IDs. Never overwrite or resurrect an existing job.
          if (!db.prepare(`SELECT 1 FROM snip_feedback_events WHERE kind='transcript'
            AND json_extract(payload,'$.job_id')=? LIMIT 1`).get(job_id)) saveRecording(db, subject, job_id, text!)
        }
        const state = saveFeedback(db, subject, changes, !!refused || (!!events.length && !changes.length))
        return ok(res, state, { headers })
      }
      const archived = mediaRead && mediaMatch && /^remake-(\d+)$/.exec(mediaMatch[2]!)
      if (archived && corpusRoot && /^[a-f0-9]{64}$/.test(mediaMatch![1]!)) {
        const hash = mediaMatch![1]!
        const known = feedbackDb.prepare(`SELECT 1 FROM snip_versions WHERE json_extract(subject,'$.version.clip_sha256')=?
          AND (parent IS NOT NULL OR id IN (SELECT subject_id FROM snip_feedback_events WHERE kind='remake'))`).get(hash)
        const file = known && clipFiles(this.corpus, hash)[Number(archived[1])]
        if (!file) return fail(res, 'NOT_FOUND', 'Clip unavailable', { headers })
        const opened = openPreparedFile(file, 'video/mp4', req.headers.range)
        if (!opened.body) return fail(res, 'NOT_FOUND', 'Clip unavailable', { headers, status: opened.status })
        res.writeHead(opened.status, { ...headers, ...opened.headers })
        if (req.method === 'HEAD') {
          if (!Buffer.isBuffer(opened.body)) await opened.body.cancel()
          res.end()
        } else if (Buffer.isBuffer(opened.body)) res.end(opened.body)
        else await pipeline(Readable.fromWeb(opened.body as import('node:stream/web').ReadableStream<Uint8Array>), res)
        return true
      }
      if (req.method === 'POST' && (route === 'hold-approval' || route === 'undo-approval')) {
        const body = JSON.parse(await readBody(req))
        const answer = route === 'hold-approval' ? await this.actions.hold(body, owner.login, req)
          : await this.actions.undo(body, owner.login, req)
        return ok(res, answer, { headers })
      }
      if (await refreshSavedResults(this.actions.scopes.live.store, this.root ?? getConfigRoot())) {
        this.snapshots.live.invalidate('live')
      }
      if (req.method === 'POST' && (route === 'selection' || route === 'approve' || route === 'skip')) {
        const body = JSON.parse(await readBody(req))
        return ok(res, await this.actions.submit(route, body, owner.login, req), { headers })
      }
      if (req.method === 'POST' && route === 'snip') {
        const body = JSON.parse(await readBody(req))
        return ok(res, await this.actions.requestSnip(body, owner.login, req), { headers })
      }
      if (req.method === 'POST' && route === 'restore-skip') {
        const body = JSON.parse(await readBody(req)) as { scope?: string; card_key?: string; skip_id?: string }
        const scope = body.scope === 'isolated' ? 'isolated' : 'live'
        if (typeof body.card_key !== 'string' || !body.card_key.trim() || typeof body.skip_id !== 'string' || !body.skip_id) {
          return fail(res, 'BAD_REQUEST', 'The request is not valid', { headers })
        }
        await this.actions.restoreSkip(this.actions.scopes[scope], body.card_key, body.skip_id, owner.login, req)
        this.forget(scope, [body.card_key])
        return ok(res, { card_key: body.card_key, restored: true }, { headers })
      }
      if (req.method === 'POST' && route.startsWith('retry-comment/')) {
        return ok(res, await this.actions.read(decodeURIComponent(route.slice('retry-comment/'.length)), owner.login, req, true), { headers })
      }
      if (req.method === 'GET' && route.startsWith('operation/')) {
        return ok(res, await this.actions.read(decodeURIComponent(route.slice(10)), owner.login, req), { headers })
      }
      if (req.method === 'GET' && route === 'follow-ups') {
        const scope = url.searchParams.get('scope') === 'isolated' ? 'isolated' : 'live'
        return ok(res, tinsnipsFollowUpListSchema.parse({ items: this.actions.scopes[scope].store.followUps() }), { headers })
      }
      if (req.method === 'GET' && route === 'clips/usage') {
        const day = url.searchParams.get('day') ?? new Date().toISOString().slice(0, 10)
        return ok(res, tinsnipsClipUsageAnswerSchema.parse({ ...this.actions.scopes.live.store.todayClipUsage(day), corpus: this.corpus.health }), { headers })
      }
      if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname === `${BASE}/queue`) {
        const query = tinsnipsQueueQuerySchema.parse({
          scope: url.searchParams.get('scope') ?? 'live',
          search: url.searchParams.get('search') ?? undefined,
          filter: url.searchParams.get('filter') ?? 'all',
        })
        responseKey = 'queue'
        // A single HEAD can show the size before the following GET joins the same read.
        if (req.method === 'HEAD' && url.searchParams.get('progress') === '1') {
          const count = await new Promise<number>((resolve, reject) => {
            this.snapshots[query.scope].queue(this.sourceFor(query.scope), { onListed: resolve })
              .then(snapshot => resolve(snapshot.answer.cards.length), reject)
          })
          res.writeHead(200, { ...headers, 'X-TinSnips-Count': String(count),
            'Access-Control-Expose-Headers': 'X-TinSnips-Count' })
          res.end()
          return true
        }
        const snapshot = await this.snapshots[query.scope].queue(this.sourceFor(query.scope), {
          wait: url.searchParams.get('wait') === '1',
        })
        if (query.scope === 'live') void this.warmCards(snapshot.answer).catch(() => {})
        const search = query.search?.trim().toLowerCase()
        const config = await loadTinsnipsConfig(this.root)
        const source = this.sourceFor(query.scope)
        const isolated = query.scope === 'isolated'
        const liveOn = Boolean(source.jiraTarget) && (isolated || config.liveActions)
        const { store } = this.actions.scopes[query.scope]
        const placed = new Set(isolated ? [] : store.placedCardKeys())
        const allowed = (key: string) => isolated || (liveOn && placed.has(key))
        const cards = snapshot.answer.cards.filter(card => {
          if (query.filter !== 'all' && card.bucket !== query.filter) return false
          if (!search) return true
          return `${card.card_key} ${card.card_title}`.toLowerCase().includes(search)
        }).map(card => {
          const request = card.snip_state === 'preparing' && card.review_cycle_id
            ? store.preparingSnipInCycle(card.card_key, card.review_cycle_id) : null
          return {
            ...card,
            ...(request ? snipProgress(store.db, request.operation_id) : {}),
            live_action_allowed: allowed(card.card_key),
          }
        })
        if (req.method === 'HEAD') {
          res.writeHead(200, { ...headers, 'Content-Type': 'application/json' })
          res.end()
          return true
        }
        const refused = query.scope === 'live' && liveOn ? await this.refuseWrite(req) : null
        const topics = snapshot.answer.topics?.map(group => ({ ...group, cards: group.cards.map(card =>
          ({ ...card, live_action_allowed: allowed(card.card_key) })) }))
        const waiting = liveOn && !refused ? waitingIds(
          cards.map(card => ({ id: card.card_key, group: card.bucket, snipState: card.snip_state, liveActionAllowed: card.live_action_allowed })),
          (topics ?? []).map(group => ({
            cards: group.cards.map(card => ({ id: card.card_key, liveActionAllowed: card.live_action_allowed })),
          })),
        ).size : 0
        return ok(res, {
          ...snapshot.answer,
          reviewer_id: createHash('sha256').update(owner.login).digest('hex'),
          pending_remakes: pendingRemakes(store.db),
          ...(store.manualSnips ? { manual_snips: true } : {}),
          live_actions_enabled: liveOn && !refused,
          live_actions_notice: refused ?? (liveOn ? null : isolated ? snapshot.answer.live_actions_notice : LIVE_ACTIONS_OFF_MESSAGE),
          cards,
          counts: {
            waiting,
            recommended: cards.filter(card => !card.topic && card.bucket === 'recommended').length,
            gathering: cards.filter(card => !card.topic && card.bucket === 'gathering').length,
            needs_input: cards.filter(card => !card.topic && card.bucket === 'needs_input').length,
          },
          topics,
          age_ms: snapshot.answer.age_ms ?? Math.max(0, Date.now() - Date.parse(snapshot.answer.taken_at)),
        }, { headers })
      }

      if (mediaRead && mediaMatch) {
        const scope = (url.searchParams.get('scope') === 'isolated' ? 'isolated' : 'live') as 'live' | 'isolated'
        const source = this.sourceFor(scope)
        const cardKey = decodeURIComponent(mediaMatch[1]!)
        const mediaId = decodeURIComponent(mediaMatch[2]!)
        if (scope === 'live' && (mediaId === 'prepared' || mediaId === 'prepared-captions' || mediaId === 'prepared-poster')) {
          const listed = this.snapshots.live.listedCard('live', cardKey)
          if (!listed?.target_id) return fail(res, 'NOT_FOUND', 'Media is not available', { headers })
          const saved = this.actions.scopes.live.store.latestVerdict(cardKey, String(listed.target_id), true)
          const clip = preparedClip(cardKey, saved?.logged_at, this.root ?? getConfigRoot())
          const revision = url.searchParams.get('revision')
          if (!clip || (revision && revision !== (clip.media_revision ?? clip.result_at)))
            return fail(res, 'NOT_FOUND', 'Media is not available', { headers })
          if (mediaId === 'prepared-poster' && !clip.posterPath) return fail(res, 'NOT_FOUND', 'Media is not available', { headers })
          const range = typeof req.headers.range === 'string' ? req.headers.range : undefined
          const opened = mediaId === 'prepared'
            ? openPreparedFile(clip.videoPath, 'video/mp4', range)
            : mediaId === 'prepared-captions'
              ? openPreparedFile(clip.captionsPath, 'text/vtt', range)
              : openPreparedFile(clip.posterPath!, 'image/jpeg', range)
          if (opened.closedReason || !opened.body) {
            return fail(res, opened.status === 404 ? 'NOT_FOUND' : 'FORBIDDEN', opened.closedReason ?? 'This source cannot be opened', { headers: { ...headers, ...opened.headers }, status: opened.status === 416 ? 416 : undefined })
          }
          const mediaHeaders = {
            ...headers,
            ...opened.headers,
            ...mediaResponseHeaders(opened.headers['Content-Type'], mediaId === 'prepared' ? clip.video : mediaId === 'prepared-captions' ? clip.captions : clip.poster ?? 'poster.jpg'),
          }
          res.writeHead(opened.status, mediaHeaders)
          if (req.method === 'HEAD') {
            if (!Buffer.isBuffer(opened.body) && opened.body) await opened.body.cancel().catch(() => {})
            res.end()
            return true
          }
          if (Buffer.isBuffer(opened.body)) res.end(opened.body)
          else await pipeline(Readable.fromWeb(opened.body as import('node:stream/web').ReadableStream<Uint8Array>), res)
          return true
        }
        const target = await resolveCardTarget(source, cardKey)
        if (!target || !source.openMedia) return fail(res, 'NOT_FOUND', 'Media is not available', { headers })
        const packet = await source.readPacket(target)
        const intake = scope === 'live' ? this.actions.scopes.live.store.intakeVerdictForPacket(packet) : null
        const descriptors = playbackMedia(packet, await source.listMedia?.(target, packet).catch(() => []) ?? [], intake)
        const isClip = scope === 'live' && mediaId.startsWith('clip-')
        const descriptor = descriptors.find(item => item.media_id === mediaId)
        if (!isClip && !descriptor) return fail(res, 'NOT_FOUND', 'Media is not available', { headers })
        const resultAt = clipResult(packet, intake?.verdict ?? null)
        const before = scope === 'live' && url.searchParams.get('before') === '1'
          && this.clips.service.chapters(cardKey, packet.packet_version, descriptors, resultAt)
            .some(ch => ch.current && ch.media_url && ch.before_media_ids?.includes(mediaId))
        if (descriptor && (descriptor.access !== 'available' || (!descriptor.current && !before))) {
          return fail(res, 'FORBIDDEN', descriptor.access_reason ?? 'This source cannot be opened', { headers })
        }
        const abort = new AbortController()
        const onClose = () => abort.abort()
        res.on('close', onClose)
        try {
          const range = typeof req.headers.range === 'string' ? req.headers.range : undefined
          // The clip service checks the clip's original against the attachments read just now.
          const poster = scope === 'live' && url.searchParams.get('poster') === '1'
          const opened = poster && descriptor
            ? await this.posters.open(target.id, descriptor, () => source.openMedia!(target, mediaId, undefined, abort.signal), range)
            : isClip
            ? this.clips.service.openMedia(cardKey, mediaId, packet.packet_version, {
              range, media: descriptors, resultAt,
            })
            : await source.openMedia(target, mediaId, range, abort.signal)
          if (opened.closedReason || !opened.body) {
            return fail(res, opened.status === 404 ? 'NOT_FOUND' : 'FORBIDDEN', opened.closedReason ?? 'This source cannot be opened', { headers: { ...headers, ...opened.headers }, status: opened.status === 416 ? 416 : undefined })
          }
          const mediaHeaders = {
            ...headers,
            ...opened.headers,
            ...mediaResponseHeaders(opened.headers['Content-Type'] ?? descriptor?.mime_type, descriptor?.filename ?? mediaId),
          }
          res.writeHead(opened.status, mediaHeaders)
          if (req.method === 'HEAD') {
            if (!Buffer.isBuffer(opened.body)) await opened.body.cancel().catch(() => {})
            res.end()
            return true
          }
          if (Buffer.isBuffer(opened.body)) res.end(opened.body)
          else await pipeline(Readable.fromWeb(opened.body as import('node:stream/web').ReadableStream<Uint8Array>), res, { signal: abort.signal })
          return true
        } finally {
          res.off('close', onClose)
        }
      }

      const cardMatch = url.pathname.match(/^\/api\/tinsnips\/card\/([^/]+)$/)
      if ((req.method === 'GET' || req.method === 'HEAD') && cardMatch) {
        const scope = (url.searchParams.get('scope') === 'isolated' ? 'isolated' : 'live') as 'live' | 'isolated'
        const source = this.sourceFor(scope)
        const cardKey = decodeURIComponent(cardMatch[1]!)
        responseKey = /^[A-Z][A-Z0-9_]*-[1-9]\d*$/.test(cardKey) ? cardKey : 'card'
        let snapshotId = this.snapshots[scope].latestId(scope)
        if (!snapshotId || !this.actions.scopes[scope].store.snapshot(snapshotId)) {
          snapshotId = (await this.snapshots[scope].queue(source)).answer.snapshot_id
        }
        const mode = url.searchParams.get('prefetch') === '1' ? 'prefetch' : url.searchParams.get('wait') === '1' ? 'fresh' : 'open'
        const card = await this.serveCard(req, scope, cardKey, snapshotId, mode)
        if (req.method === 'HEAD') {
          res.writeHead(200, { ...headers, 'Content-Type': 'application/json' })
          res.end()
          return true
        }
        return ok(res, card, { headers })
      }

      return fail(res, 'NOT_FOUND', 'Unknown TinSnips route', { headers })
    } catch (error) {
      if (error instanceof AuthRefused) return fail(res, 'OWNER_AUTH_REQUIRED', error.message, { headers })
      if (error instanceof Conflict) {
        return fail(res, 'CONFLICT', error.message, {
          headers,
          ...(error.recordedAt ? { details: { recorded_at: error.recordedAt } } : {}),
        })
      }
      if (error instanceof Refused) return fail(res, 'FORBIDDEN', error.message, { headers })
      if (responseKey && error instanceof ZodError) {
        for (const issue of error.issues) console.error(responseKey, issue.path.join('.'))
        return fail(res, 'INTERNAL', 'TinSnips could not prepare a valid review response.', { headers })
      }
      if (error instanceof ZodError || error instanceof SyntaxError) {
        return fail(res, 'BAD_REQUEST', 'The request is not valid', { headers })
      }
      if (error instanceof TinsnipsNotFoundError) {
        return fail(res, 'NOT_FOUND', error.message, { headers })
      }
      if (error instanceof TinsnipsReadError) {
        return fail(res, 'BACKEND_UNAVAILABLE', error.message, { headers })
      }
      // A viewer who closes or moves a video ends the response. That is not a fault.
      if (!res.destroyed) console.error('TinSnips could not answer', responseKey ?? url.pathname, faultLine(error))
      return fail(res, 'BACKEND_UNAVAILABLE', 'The card could not be read.', { headers })
    }
  }

  private async handlePlace(req: IncomingMessage, res: ServerResponse, headers: Record<string, string>): Promise<boolean> {
    let rawBody: unknown
    try {
      rawBody = JSON.parse(await readBody(req))
    } catch {
      return fail(res, 'BAD_REQUEST', 'The request is not valid', { headers })
    }
    if (rawBody && typeof rawBody === 'object' && 'step' in rawBody) {
      const progress = tinsnipsStepSchema.safeParse(rawBody)
      if (!progress.success) return fail(res, 'BAD_REQUEST', 'Send a card key, a step of 1–60 characters and, for a remake, its request ID.', { headers })
      const { card_key, step, remake_request_id } = progress.data
      if (!saveSnipStep(this.actions.scopes.live.store.db, card_key, step, remake_request_id)) {
        return fail(res, 'CONFLICT', 'No matching open Snip request for this card.', { headers })
      }
      return ok(res, { card_key, step }, { headers })
    }
    const parsed = tinsnipsPlaceRequestSchema.safeParse(rawBody)
    if (!parsed.success) {
      return fail(res, 'BAD_REQUEST', parsed.error.issues[0]?.message ?? 'The request is not valid', { headers })
    }
    const data = parsed.data
    const caller = callerName(req, 'MCP Client')
    const loggedAt = new Date().toISOString()

    if (data.remake_request_id) {
      const db = this.actions.scopes.live.store.db
      const id = data.remake_request_id
      const request = db.prepare("SELECT 1 FROM snip_feedback_events WHERE kind='remake' AND event_id=? AND card_key=?")
        .get(id, data.card_key)
      if (!request) return fail(res, 'CONFLICT', 'No matching remake request.', { headers })
      try {
        let hash = null
        if (data.remake_clip && !data.remake_failure && !db.prepare('SELECT 1 FROM snip_feedback_events WHERE event_id=?').get('remake:' + id)) {
          const root = this.root ?? getConfigRoot()
          hash = await this.corpus.retainClip(join(root, 'prepared-clips', id + '.mp4'))
        }
        const result = finishRemake(db, data, loggedAt, hash)
        if (!result) return fail(res, 'CONFLICT', 'No matching remake request.', { headers })
        return ok(res, { card_key: data.card_key, place: data.place, ...result }, { headers })
      } catch {
        return fail(res, 'BACKEND_UNAVAILABLE', 'Could not save the remake. Check the supplied media and retry.', { headers })
      }
    }
    if (data.place === 'off') {
      this.actions.scopes.live.store.removePlacement(data.card_key)
      this.cards.live.drop([data.card_key])
      await this.snapshots.live.updatePlacement(this.liveSource, data.card_key)
      log.info('tinsnips', 'placement', { card_key: data.card_key, place: 'off', caller, logged_at: loggedAt })
      return ok(res, tinsnipsPlaceAnswerSchema.parse({ card_key: data.card_key, place: 'off', logged_at: loggedAt }), { headers })
    }

    const placed = await this.placeCard(data, caller, loggedAt)
    return placed.ok ? ok(res, placed.data, { headers }) : fail(res, placed.code, placed.message, { headers })
  }

  /** The one way onto the live page. An uploaded Snip brings its clip, which is linked before the page shows the card. */
  private async placeCard(data: TinsnipsPlaceRequest, caller: string, loggedAt = new Date().toISOString(), snip?: PlacedSnip): Promise<Placed> {
    const target = await resolveCardTarget(this.rawLiveSource, data.card_key).catch(() => undefined)
    if (target === undefined) {
      return refused('BACKEND_UNAVAILABLE', 'The card could not be read completely.')
    }
    if (!target) {
      const listed = await this.rawLiveSource.listReviewCards().catch(() => null)
      if (!listed || !listed.complete) {
        return refused('BACKEND_UNAVAILABLE', 'The card could not be read completely.')
      }
      return refused('CONFLICT', 'Card is not in review.')
    }

    let packet: ReviewPacket
    let facts: CardFacts
    let media: TinsnipsMediaDescriptor[]
    let ownHold: TinsnipsHold | null | undefined
    try {
      packet = await this.rawLiveSource.readPacket(target)
      if (!this.rawLiveSource.readFacts || !this.rawLiveSource.listMedia) {
        return refused('BACKEND_UNAVAILABLE', 'The card could not be read completely.')
      }
      ownHold = await this.rawLiveSource.readHold?.(target)
      facts = await this.rawLiveSource.readFacts(target)
      media = await this.rawLiveSource.listMedia(target, packet)
    } catch {
      return refused('BACKEND_UNAVAILABLE', 'The card could not be read completely.')
    }
    const hold = cardHold(packet, ownHold)
    if (!readComplete(packet, hold, facts, this.rawLiveSource) || !hasAllComments(packet)) {
      return { ...refused('BAD_REQUEST', 'The card could not be read completely.'), retry: true }
    }

    if (hold) return refused('CONFLICT', hold.text)

    if (snip?.attached) {
      // The Snip's own files are not proof on the card.
      const own = new Set(snip.attached.ids)
      packet.evidence = packet.evidence.filter(item => !(item.source.kind === 'jira_attachment' && item.source.id && own.has(item.source.id)))
      media = media.filter(item => !own.has(item.media_id))
    }

    const readAtMs = Date.parse(data.read_at!)
    // Attaching the files also counts as an edit of the card.
    const editedAfterMs = snip?.attached ? Math.max(readAtMs, snip.attached.untilMs) : readAtMs
    const packetExt = packet as ReviewPacket & { card_updated_at?: string }
    const newerComment = (packet.comment_marks ?? []).some(mark => Date.parse(mark.at) > readAtMs)
    const targetLastEdited = (target as { lastEdited?: string | null }).lastEdited
    const newerChange = Boolean(
      (targetLastEdited && Date.parse(targetLastEdited) > editedAfterMs)
      || (packetExt.card_updated_at && Date.parse(packetExt.card_updated_at) > editedAfterMs)
      || (packet.submitted_at && Date.parse(packet.submitted_at) > readAtMs)
      || packet.evidence.some(item => Date.parse(item.captured_at) > readAtMs),
    )
    if (newerComment || newerChange) {
      return refused('CONFLICT', newerComment ? 'The card has a comment newer than read_at.' : 'The card changed after read_at.')
    }

    const { store } = this.actions.scopes.live
    // Placement advances the cutoff for skips and requests. Capture the visible request first.
    const requested = store.manualSnips && store.preparingSnipInCycle(target.key, packet.review_cycle_id)
    const answeringSnip = requested && !store.skip(target.key, packet.review_cycle_id, packet.packet_version)
    const line = data.line
    const verdict: ReviewerVerdictRef & Record<string, unknown> = {
      review_cycle_id: packet.review_cycle_id,
      packet_version: packet.packet_version,
      text_version: textVersion(packet),
      comments_read: packet.comment_marks ?? [],
      logged_at: loggedAt,
      model: caller,
      ...(data.topic ? { topic: data.topic } : {}),
      ...(line ? { line } : {}),
      owner_note: {
        asked_for: data.asked_for ?? null,
        got: data.got ?? null,
        looking_at: data.looking_at ?? null,
        not_perfect: data.doubt ?? null,
        question: 'Accept this?',
        more: data.more ?? null,
      },
      recommendation: {
        action: 'accept',
        destination: data.destination!,
        eligible: data.place === 'bulk',
        blockers: [],
        remaining_question: null,
        intent: line ?? data.got ?? packet.card_title,
        unmet_criterion_ids: [],
      },
      plan: [],
      findings: [],
      placement: { place: data.place, doubt: data.doubt ?? null, ...(answeringSnip ? { snip_requested: true } : {}) },
    }
    const version = resultVersion(verdict)
    const saved = store.savePlacement({
      version, attempt: data.attempt_id?.trim() ? data.attempt_id : null, request: requested ? requested.operation_id : null,
      answeringSnip: Boolean(answeringSnip),
      versionKey: intakeVersionKey(packet),
      presentation: { facts, media },
      packet,
      verdict,
      secondLook: null,
      inspectorTokens: null,
      nowIso: loggedAt,
    })
    if (!saved) {
      return refused('CONFLICT', 'The card changed while placing it.')
    }
    let linked = true
    try { snip?.link(loggedAt) } catch { linked = false }
    this.cards.live.drop([data.card_key])
    await this.snapshots.live.updatePlacement(this.liveSource, data.card_key, target)
    const snapshotId = this.snapshots.live.latestId('live')
    if (snapshotId) void this.cards.live.warmCard(data.card_key, snapshotId)
    log.info('tinsnips', 'placement', {
      card_key: data.card_key,
      place: data.place,
      destination: data.destination,
      caller,
      logged_at: loggedAt,
    })
    if (!linked) return refused('INTERNAL', 'The text is on the page, but its clip could not be saved. Send the Snip again.')
    return { ok: true, data: tinsnipsPlaceAnswerSchema.parse({
      card_key: data.card_key,
      place: data.place,
      logged_at: loggedAt,
      result_version: version,
    }) }
  }
}
