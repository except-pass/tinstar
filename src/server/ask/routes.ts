import { cardSourceUrl } from '../../shared/workIdentity'
import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { askCreateSchema, askSelectionInputSchema, bridgeUpdateSchema, publicAsk, isArtifactTarget, type AskContext } from '../../shared/ask'
import type { MainWaitBridge } from '../reconciliation/waitingOnMain'
import { currentDecisionProposal } from '../../shared/decisionProposal'
import { clawsonMergeSchema, type ClawsonMergeInput } from '../../shared/clawsonMerge'
import { decisionContext, decisionFresh, decisionRevision } from './decision'
import { findSuggestedAction } from '../../shared/ask-actions'
import { getConfigRoot } from '../configRoot'
import { ok, fail } from '../api/envelope'
import { currentOriginAllowlist } from '../api/originAllowlist'
import { resolveCorsHeaders } from '../api/cors'
import { secretEquals } from '../reconciliation/sessions'
import type { ReconciliationSources } from '../reconciliation'
import { artifactContext, type AskArtifactSources } from './artifacts'
import { LocalTranscriber, VoiceError } from './transcribe'
import { AskConflict, AskNotFound, AskStore } from './store'
import { bridgeContract, bridgeHeaders, pullerRelease, supportedPuller } from './bridgeContract'
import type { FirstmateUpdates } from '../reconciliation/firstmateUpdates'
import { checkInSettings } from '../reconciliation/checkInWatchdog'
import { VOICE_UNAVAILABLE, voiceFailureMessage } from '../../shared/voice'
import type { CheckInWatchdog } from '../reconciliation/checkInWatchdog'
import type { CockpitFleet } from '../fleet/cockpit'

export const askConfigSchema = z.object({ ownerLogins: z.array(z.string().min(1)).min(1), bridgeToken: z.string().min(32) })
export type AskConfig = z.infer<typeof askConfigSchema>
async function config(): Promise<AskConfig | null> {
  try {
    const raw = JSON.parse(await readFile(join(getConfigRoot(), 'config.json'), 'utf8'))
    return askConfigSchema.parse(raw.ask)
  } catch { return null }
}
async function readBody(req: IncomingMessage) {
  if (!req.headers['content-type']?.startsWith('application/json')) throw new Error('Expected JSON')
  const chunks: Buffer[] = []; let size = 0
  const timeout = setTimeout(() => req.destroy(), 10_000)
  try {
    for await (const chunk of req) {
      size += Buffer.byteLength(chunk)
      if (size > 256 * 1024) throw new Error('Request too large')
      chunks.push(Buffer.from(chunk))
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
  } finally { clearTimeout(timeout) }
}

const bridgeHealthSchema = z.object({
  last_poll_at: z.string().nullable().default(null),
  last_puller_version: z.string().nullable().default(null),
  last_upgrade_rejected_at: z.string().nullable().default(null),
})
type BridgeHealthRecord = z.infer<typeof bridgeHealthSchema>

/** Tracks real (non-synthetic) Ask puller polls without storing secrets or payloads. */
class BridgeHealthTracker {
  private readonly startedAt = new Date().toISOString()
  private state: BridgeHealthRecord | null = null
  private writing: Promise<unknown> = Promise.resolve()
  private readonly path: string
  constructor(private readonly root: string) {
    this.path = join(root, 'ask-bridge-health.json')
  }
  private async load(): Promise<BridgeHealthRecord> {
    if (!this.state) {
      try { this.state = bridgeHealthSchema.parse(JSON.parse(await readFile(this.path, 'utf8'))) }
      catch { this.state = { last_poll_at: null, last_puller_version: null, last_upgrade_rejected_at: null } }
    }
    return this.state
  }
  record(update: Partial<BridgeHealthRecord>) {
    // Isolate telemetry persistence failures from Ask bridge delivery and negotiation.
    const task = this.writing.then(async () => {
      const current = await this.load()
      const next = { ...current, ...update }
      this.state = next
      await mkdir(this.root, { recursive: true, mode: 0o700 })
      const temp = `${this.path}.${randomUUID()}.tmp`
      await writeFile(temp, JSON.stringify(next), { mode: 0o600 })
      await rename(temp, this.path)
    }).catch(() => undefined)
    this.writing = task
    return task
  }
  async read() {
    await this.writing
    const state = await this.load()
    return { started_at: this.startedAt, ...state }
  }
}

/** The browser route must be behind tailnet-only tailscale serve with the backend
 * bound to loopback. Only serve may inject Tailscale-User-Login. A directly exposed
 * backend would let clients forge it; CORS is not authentication. See ask.md.
 * The bearer bridge is independent: its token never enters browser responses.
 */
export class AskApi {
  readonly store: AskStore
  private readonly bridgeHealth: BridgeHealthTracker
  /** Waiting-on-main nudges ride the same bridge pull as check-ins and workflow notices. */
  mainWaits?: MainWaitBridge
  watchdogFindings?: Pick<CockpitFleet, 'watchdogBridgeWork' | 'ownsWatchdogFinding' | 'acknowledgeWatchdogFinding'>
  constructor(private sources: Pick<ReconciliationSources, 'scene'> & Partial<Pick<ReconciliationSources, 'queue' | 'askStore' | 'proposalSource'>>, private root = getConfigRoot(), private getConfig = config, private artifacts?: AskArtifactSources, private checkIns?: CheckInWatchdog, private workUpdates?: FirstmateUpdates, private voice = new LocalTranscriber(root)) {
    this.store = sources.askStore ?? new AskStore(root)
    this.bridgeHealth = new BridgeHealthTracker(root)
  }
  private async sendMerge(input: ClawsonMergeInput, login: string) {
    if (!this.artifacts?.sendMerge) throw new AskConflict('Merge handoff unavailable')
    const result = await this.artifacts.sendMerge(input, login)
    if (result.outcome === 'not-saved' && result.code !== 'operation-conflict') return { blocked: result.message }
    if (result.outcome !== 'saved' || !result.card) throw new Error(result.message)
    return { url: z.object({ url: z.string().url() }).parse(result.card).url, message: 'Sent to Clawson for admin merge.' }
  }
  async handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const path = (req.url ?? '').split('?')[0]!
    if (!path.startsWith('/api/ask/')) return false
    const allowlist = currentOriginAllowlist()
    const headers = { ...resolveCorsHeaders({ origin: req.headers.origin, allowlist }), 'Cache-Control': 'no-store', Vary: 'Tailscale-User-Login, Origin' }
    if (req.headers.origin && !allowlist.includes(req.headers.origin)) return fail(res, 'FORBIDDEN', 'Origin not allowed', { headers })
    const settings = await this.getConfig()
    if (!settings) return fail(res, 'CONFIG_UNAVAILABLE', 'Ask is not configured', { headers })
    if (path === '/api/ask/bridge' || path === '/api/ask/bridge/puller' || path === '/api/ask/bridge/health') {
      if (req.headers.origin || !secretEquals(String(req.headers.authorization ?? ''), `Bearer ${settings.bridgeToken}`)) return fail(res, 'FORBIDDEN', 'Bridge authorization required', { headers, status: 401 })
      Object.assign(headers, bridgeHeaders)
      try {
        // Updating must remain available even to an obsolete client.
        if (path === '/api/ask/bridge/puller') {
          if (req.method !== 'GET') return fail(res, 'BAD_REQUEST', 'Use GET', { headers, status: 405 })
          return ok(res, await pullerRelease(), { headers })
        }
        if (path === '/api/ask/bridge/health') {
          if (req.method !== 'GET') return fail(res, 'BAD_REQUEST', 'Use GET', { headers, status: 405 })
          return ok(res, await this.bridgeHealth.read(), { headers })
        }
        const pullerVersion = typeof req.headers['x-tinstar-puller-version'] === 'string' ? req.headers['x-tinstar-puller-version'].slice(0, 32) : '6.0.0'
        const query = new URL(req.url!, 'http://localhost').searchParams
        const syntheticId = query.has('synthetic_id') ? z.string().uuid().parse(query.get('synthetic_id')) : undefined
        if (!supportedPuller(pullerVersion)) {
          if (!syntheticId && req.headers['x-tinstar-synthetic-check'] !== '1') {
            await this.bridgeHealth.record({ last_upgrade_rejected_at: new Date().toISOString(), ...(pullerVersion ? { last_puller_version: pullerVersion } : {}) })
          }
          return fail(res, 'puller-upgrade-required', 'Upgrade the Tin Star Ask puller', { headers, details: bridgeContract })
        }
        const fromPuller = !syntheticId && req.headers['x-tinstar-synthetic-check'] !== '1'
        const acceptsProbes = fromPuller && req.headers['x-tinstar-synthetic-probe'] === '1'
        if (req.method === 'DELETE' && syntheticId) { await this.store.removeSynthetic(syntheticId); return ok(res, { removed: true }, { headers }) }
        if (req.method === 'GET') {
          const conversation = new URL(req.url!, 'http://localhost').searchParams.get('conversation_id')
          if (conversation) return ok(res, await this.store.conversation(z.string().uuid().parse(conversation), undefined, syntheticId), { headers })
          const data = await this.store.bridgeWork(syntheticId, (await checkInSettings(this.root)).systemDeliveryEnabled, (input, owner) => this.sendMerge(input, owner), acceptsProbes)
          const system = !syntheticId && this.checkIns ? await this.checkIns.bridgeWork() : { pending: [], tracked: [] }
          const work = !syntheticId && this.workUpdates ? await this.workUpdates.bridgeWork() : { pending: [], tracked: [] }
          const waits = !syntheticId && this.mainWaits ? await this.mainWaits.bridgeWork() : { pending: [], tracked: [] }
          const watchdog = fromPuller && this.watchdogFindings ? await this.watchdogFindings.watchdogBridgeWork() : []
          if (fromPuller) {
            await this.bridgeHealth.record({ last_poll_at: new Date().toISOString(), last_puller_version: pullerVersion })
          }
          return ok(res, { pending: [...data.pending, ...system.pending, ...work.pending, ...waits.pending, ...watchdog], tracked: [...data.tracked, ...system.tracked, ...waits.tracked], ...bridgeContract }, { headers })
        }
        if (req.method === 'POST') {
          const update = bridgeUpdateSchema.parse(await readBody(req))
          if (!syntheticId && await this.checkIns?.owns(update.request_id)) {
            await this.checkIns!.ingest(update)
            return ok(res, { accepted: true }, { headers })
          }
          if (!syntheticId && await this.workUpdates?.owns(update.request_id)) {
            await this.workUpdates!.ingest(update)
            return ok(res, { accepted: true }, { headers })
          }
          const waits = this.mainWaits
          if (!syntheticId && waits && await waits.owns(update.request_id)) {
            await waits.ingest(update)
            return ok(res, { accepted: true }, { headers })
          }
          const watchdog = this.watchdogFindings
          if (fromPuller && watchdog && await watchdog.ownsWatchdogFinding(update.request_id)) {
            if (!await watchdog.acknowledgeWatchdogFinding(update)) throw new AskConflict('Note does not match a watchdog finding')
            return ok(res, { accepted: true }, { headers })
          }
          const row = await this.store.ingest(update, syntheticId, acceptsProbes)
          return ok(res, { accepted: true, ...(row?.reply?.rejected_actions?.length ? { reply_warnings: row.reply.rejected_actions } : {}) }, { headers })
        }
        return fail(res, 'BAD_REQUEST', 'Use GET or POST', { headers, status: 405 })
      } catch (error) { return this.error(res, error, headers) }
    }
    // tailscale serve connects locally; reject a directly connected remote peer
    // even with a forged owner header. Local OS users remain in the host trust boundary.
    const peer = (req.socket.remoteAddress ?? '').replace(/^::ffff:/, '')
    const login = req.headers['tailscale-user-login']
    if (!(peer === '::1' || peer.startsWith('127.')) || typeof login !== 'string' || !settings.ownerLogins.includes(login)) return fail(res, 'FORBIDDEN', 'Authorized tailnet owner required', { headers })
    if (req.headers['x-tinstar-ui'] !== '1') return fail(res, 'FORBIDDEN', 'UI handshake required', { headers })
    try {
      if (path === '/api/ask/transcribe' && req.method === 'POST') {
        const controller = new AbortController()
        const abort = () => controller.abort()
        req.once('aborted', abort)
        res.once('close', abort)
        try {
          // Reuse the durable Ask outbox and the watchdog's delivery setting.
          // A storage failure must not replace the voice fallback with Ask errors.
          await this.store.voiceModelAvailable(await this.voice.modelAvailable()).catch(error => console.warn('Voice model notice could not be saved', error))
          return ok(res, await this.voice.transcribe(req, controller.signal), { headers })
        } catch (error) {
          return fail(res, error instanceof VoiceError ? error.code : 'BACKEND_UNAVAILABLE', error instanceof VoiceError ? voiceFailureMessage(error) : VOICE_UNAVAILABLE, { headers })
        }
        finally { req.off('aborted', abort); res.off('close', abort) }
      }
      if (path === '/api/ask/requests' && req.method === 'GET') {
        const query = new URL(req.url!, 'http://localhost').searchParams
        const syntheticId = query.has('synthetic_id') ? z.string().uuid().parse(query.get('synthetic_id')) : undefined
        if (syntheticId && !secretEquals(String(req.headers.authorization ?? ''), `Bearer ${settings.bridgeToken}`)) return fail(res, 'FORBIDDEN', 'Synthetic Ask requires bridge authorization', { headers })
        return ok(res, (await this.store.list(login, syntheticId)).map(row => ({
          ...publicAsk(row),
          ...(syntheticId && row.deliver_via_bridge && row.puller_delivered_at ? { puller_delivered_at: row.puller_delivered_at } : {}),
        })), { headers })
      }
      if (path === '/api/ask/selections' && req.method === 'POST') {
        const input = askSelectionInputSchema.parse(await readBody(req))
        const current = async (key: string) => {
          const queue = await this.sources.queue?.(req, key, true)
          const item = (queue?.needsWill ?? queue?.items ?? []).find(item => item.id === key)
          if (!item || !decisionFresh(item)) throw new AskConflict('Request freshness is unverified; refresh before choosing')
          return item
        }
        const selected = await this.store.createActionSelection(login, input, async (answer, actionId, proposals) => {
          const proposal = answer.reply!.decision_proposal
          if (answer.context.target?.kind === 'decision') {
            const item = await current(answer.context.target.id)
            if (answer.context.decision?.revision !== decisionRevision(item)) throw new AskConflict('Source request changed; refresh and request a current recommendation')
            if (!proposal || proposal.request_key !== item.id || proposal.card_id && !item.cardIds.includes(proposal.card_id)) throw new AskConflict('Proposal does not belong to this request')
            if (answer.published_proposal && !(item.proposals ?? (item.proposal ? [item.proposal] : [])).some(published => published.answer_id === answer.request_id && JSON.stringify(published.value) === JSON.stringify(proposal))) throw new AskConflict('Published proposal changed; refresh before choosing')
            const publications = this.sources.proposalSource ? await this.sources.proposalSource.forRequest(item.id, item.cardIds) : [...proposals, ...(item.proposals ?? (item.proposal ? [item.proposal] : []))]
            if (currentDecisionProposal(publications)?.answer_id !== answer.request_id) throw new AskConflict('Proposal has been superseded')
            if (proposal.source.kind === 'ask-reply' && proposal.source.id !== answer.request_id) throw new AskConflict('Proposal source does not match its answer')
            return findSuggestedAction(proposal.actions, actionId)
          }
          return findSuggestedAction(answer.reply!.suggested_actions, actionId)
        }, async answerId => {
          const queue = await this.sources.queue?.(req)
          const item = (queue?.needsWill ?? []).find(item => (item.proposals ?? (item.proposal ? [item.proposal] : [])).some(proposal => proposal.answer_id === answerId))
          const proposal = (item?.proposals ?? (item?.proposal ? [item.proposal] : [])).find(proposal => proposal.answer_id === answerId)
          if (!item || !proposal) return undefined
          if (!decisionFresh(item)) throw new AskConflict('Published request needs refresh')
          return { context: decisionContext(item, { scene: 'decisions' }), proposal: proposal.value }
        }, async (action, operationId) => {
          if (!this.artifacts?.pullOrigin || !this.artifacts.sendMerge) throw new AskConflict('Merge handoff unavailable')
          const pull = await this.artifacts.pullOrigin(action.merge!.pr_url)
          return clawsonMergeSchema.parse({ operation_id: operationId, targets: [{ url: action.merge!.pr_url, head: pull.head }] })
        })
        const delivered = selected.merge_selection ? await this.store.deliverMerge(login, selected.request_id, input => this.sendMerge(input, login)) : selected
        return ok(res, publicAsk(delivered), { headers })
      }
      if (path === '/api/ask/requests' && req.method === 'POST') {
        const input = askCreateSchema.parse(await readBody(req))
        // The random partition permits cleanup after a lost create response.
        // Only explicit watchdog probes can reach a probe-capable puller.
        if ((input.synthetic_id || input.deliver_via_bridge) && (!input.synthetic_id || !secretEquals(String(req.headers.authorization ?? ''), `Bearer ${settings.bridgeToken}`) || input.follow_up_to)) return fail(res, 'FORBIDDEN', 'Synthetic Ask requires bridge authorization and a new conversation', { headers })
        // A retry remains valid if its card was removed since capture.
        const existing = (await this.store.list(login, input.synthetic_id)).find(row => row.client_key === input.client_key)
        const parent = input.follow_up_to ? await this.store.find(login, input.follow_up_to) : undefined
        if (input.follow_up_to && !parent) throw new AskNotFound('Original question unavailable')
        let context: AskContext
        if (existing) context = existing.context
        else if (parent) {
          context = parent.context
          if (parent.context.target?.kind === 'decision') {
            // Keep the thread's exact request and return locator while refreshing
            // its source observation; old turns retain their original snapshot.
            try {
              const queue = await this.sources.queue?.(undefined, parent.context.target.id)
              const item = (queue?.needsWill ?? queue?.items ?? []).find(item => item.id === parent.context.target!.id)
              if (item) context = decisionContext(item, parent.context.view)
              else context = { ...context, anchor: { ...context.anchor, freshness: 'unknown' } }
            } catch { context = { ...context, anchor: { ...context.anchor, freshness: 'unknown' } } }
          }
        }
        else if (input.synthetic_id) {
          if (input.card_id !== '00000000000000000000000000000000') throw new AskNotFound('Synthetic Ask requires the smoke anchor')
          context = { anchor: { kind: 'work', page_id: input.card_id, label: 'Deploy smoke', url: null, observed_at: null, freshness: 'unknown', expires_at: null }, view: input.view }
        }
        else if (input.target?.kind === 'decision') {
          const queue = await this.sources.queue?.(undefined, input.target.id)
          const item = (queue?.needsWill ?? queue?.items ?? []).find(item => item.id === input.target!.id)
          if (!item) throw new AskNotFound('Request unavailable in the authorized queue')
          context = decisionContext(item, input.view)
        }
        else if (isArtifactTarget(input.target)) {
          if (input.view.worker) throw new AskConflict('Worker view requires a canonical execution')
          if (!this.artifacts) throw new AskNotFound('Artifact sources unavailable')
          context = await artifactContext(input.target, input.view, { ...(input.element ? { element: input.element } : {}), ...(input.field_key ? { field_key: input.field_key, field_value: input.field_value } : {}) }, this.artifacts)
        } else {
          const scene = await this.sources.scene()
          const claim = input.target?.kind === 'claim' ? scene.claims.find(claim => claim.id === input.target!.id) : undefined
          const worker = input.target?.kind === 'execution' ? scene.executions.find(worker => worker.id === input.target!.id) : undefined
          if (input.view.worker && (input.view.scene !== 'overview' || !worker || worker.home !== input.view.worker.home || worker.identity.task_id !== input.view.worker.task_id)) throw new AskConflict('Worker view does not match the canonical execution')
          if (input.target && !(claim || worker)) throw new AskNotFound('Entity unavailable in the authorized source')
          const card = scene.cards.find(card => card.id === (claim?.cardId ?? input.card_id))
          if (!card && !worker) throw new AskNotFound('Card unavailable in the authorized source')
          const title = card?.source.properties.Name?.value
          const observation = worker?.observation ?? scene.coverage.intentions
          context = { schema_version: 2, return_to: { section: 'overview', target: input.target ?? { kind: 'card', id: card!.id }, view: input.view }, anchor: { kind: worker ? 'worker' : claim ? 'link' : 'work', page_id: worker?.id ?? card!.id, label: (worker ? String(worker.source.backlog.title || worker.identity.task_id || 'Worker') : typeof title === 'string' ? title : card!.id).slice(0, 512), url: worker ? null : card!.source.url ?? cardSourceUrl(card!.id), observed_at: observation.observedAt, freshness: observation.status, expires_at: observation.expiresAt }, view: input.view,
            ...(input.target ? { target: input.target } : {}),
            ...(input.element ? { element: input.element } : {}),
            ...(input.field_key ? { field_key: input.field_key, field_value: input.field_value } : {}),
            ...(claim ? { relationship: { claim_id: claim.id, card_id: claim.cardId, execution_id: claim.executionId, sources: claim.sources, basis: claim.basis, verification: claim.verification } } : {}),
          }
        }
        if (existing && !parent && (input.field_key !== context.field_key || input.field_value !== context.field_value || JSON.stringify(input.element) !== JSON.stringify(context.element))) throw new AskConflict('Question field differs from the original')
        if (input.target ? JSON.stringify(input.target) !== JSON.stringify(context.target) : context.target || input.card_id !== context.anchor.page_id) throw new AskConflict('Question context differs from the original')
        return ok(res, publicAsk(await this.store.create(login, input.client_key, input.question, context, input.follow_up_to, input.follow_up_to && (input.element || input.field_key || input.field_value !== undefined) ? { ...(input.element ? { element: input.element } : {}), ...(input.field_key ? { field_key: input.field_key } : {}), ...(input.field_value !== undefined ? { field_value: input.field_value } : {}) } : undefined, input.synthetic_id, input.deliver_via_bridge)), { headers })
      }
      const conversation = /^\/api\/ask\/conversations\/([a-f0-9-]{36})$/.exec(path)
      if (conversation && req.method === 'GET') {
        const query = new URL(req.url!, 'http://localhost').searchParams
        const syntheticId = query.has('synthetic_id') ? z.string().uuid().parse(query.get('synthetic_id')) : undefined
        if (syntheticId && !secretEquals(String(req.headers.authorization ?? ''), `Bearer ${settings.bridgeToken}`)) return fail(res, 'FORBIDDEN', 'Synthetic Ask requires bridge authorization', { headers })
        return ok(res, await this.store.conversation(conversation[1]!, login, syntheticId), { headers })
      }
      const match = /^\/api\/ask\/requests\/([a-f0-9-]{36})\/(read|dismiss|restore|retry)$/.exec(path)
      if (match && req.method === 'POST') return ok(res, publicAsk(await this.store.action(login, match[1]!, match[2] as 'read' | 'dismiss' | 'restore' | 'retry')), { headers })
      return fail(res, 'NOT_FOUND', 'Unknown Ask route or method', { headers })
    } catch (error) { return this.error(res, error, headers) }
  }
  private error(res: ServerResponse, error: unknown, headers: Record<string, string>) {
    if (error instanceof VoiceError) return fail(res, error.code, voiceFailureMessage(error), { headers })
    if (error instanceof AskConflict) return fail(res, 'CONFLICT', error.message, { headers })
    if (error instanceof AskNotFound) return fail(res, 'NOT_FOUND', error.message, { headers })
    if (error instanceof z.ZodError || error instanceof SyntaxError || error instanceof Error && ['Expected JSON', 'Request too large'].includes(error.message)) return fail(res, 'BAD_REQUEST', 'Invalid Ask payload', { headers })
    return fail(res, 'BACKEND_UNAVAILABLE', 'Ask storage unavailable; retry with the same question', { headers })
  }
}
