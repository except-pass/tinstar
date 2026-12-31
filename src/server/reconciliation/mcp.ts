import { JiraAttachmentNotFoundError, JiraAttachmentTooLargeError, type JiraWork } from './jiraWork'
import { JiraWorkInputError, reserveForOwnerSchema, answerDecisionToolSchema, isOwnerReviewActor, jiraAttachSchema, jiraAttachmentMaxBytes, jiraCreateSchema, jiraEditDateOnlySchema, jiraEditSchema, jiraLinkSchema, jiraTransitionDateOnlySchema, jiraTransitionSchema, jiraWaitSchema, jiraWorkIdSchema, mcpDefaultActor, nextDecisionSchema, ownerCallerActor, ownerOnlyAcceptRefusal, returnToMateSchema, uiCallerActor, type JiraEdit } from './jiraWorkRules'
import { jiraWorkReadback } from './workReadback'
import { preparedRecoveryInput, preparedSubmitInput, type PreparedSubmissions } from './preparedSubmissions'
import { preparedClaimInput, preparedReleaseInput, reviewSessionInput, type PreparedReviews } from './preparedReviews'
import { DecisionDeskConflict } from './decisionPackets'
import { publishPacketInput, type DecisionPreparation } from './decisionPrep'
import { CardLeases, CardLeaseError, leaseCaller, leaseFailure, withLeaseCaller } from './cardLeases'
import { renderedObservationSchema, deliverySchema } from '../../shared/presentationObservation'
import { organizedGroups } from '../../shared/floorOrganization'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isIP } from 'node:net'
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { randomBytes, randomUUID } from 'node:crypto'
import { z } from 'zod'
import { Journal, JournalConfigurationError } from '../../../event-publisher/journal.js'
import { assertConfiguredTopic, ManualStateError, manualStateConfig, publishManualState, readManualState, readManualStateReceipt, type ManualStateConfig } from '../../../event-publisher/manualState.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { getConfigRoot } from '../configRoot'
import { currentOriginAllowlist } from '../api/originAllowlist'
import { resolveCorsHeaders } from '../api/cors'
import { ok, fail } from '../api/envelope'
import { actionSchema, stateSchema, targetSchema, type CommandResult } from '../../shared/reconciliationCommands'
import type { QueueRead } from '../../shared/reconciliationQueue'
import type { FloorScene } from '../../shared/reconciliationPresentation'
import { SceneSessions, secretEquals } from './sessions'
import { buildStartWorkSchema, cardIdSchema, waitSchema, searchWorkSchema, getWorkSchema, startWorkSchema, updateWorkSchema, submitHandoffSchema, leaseTokenSchema, workflowRules, type SubmitHandoffInput, type StartWorkInput, type UpdateWorkInput } from '../../shared/workflow'
import type { WorkerLinkReport } from './workerLinkReport'
import { registerDomainReadTools, type DomainReadTools } from './domainReads'
import { authorizePrReadGrant } from './prReadGrant'
import { resolveEventerCaller, type EventerCallerIdentity } from './callerGrants'
import { createJiraCardWaitAdapter, type TendHoldPolicy } from './cardWaitBridge'
import { loadReconciliationConfig } from './config'
import type { EventerService } from '../eventer/service'
import { eventsToolSchema, publishToolSchema, subscriptionsToolSchema } from '../eventer/schemas'
import { createToolCatalog } from './toolCatalog'
import { SessionProbe } from './sessionProbe'
import { watchdogCoordinatorHome, type CockpitFleet } from '../fleet/cockpit'
import { loadReviewHomes } from '../fleet/reviewHomes.mjs'
import { homeLabel } from '../../shared/reconciliationLabels'
import { log } from '../logger'

export function installToken(root = getConfigRoot()) {
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const path = join(root, 'mcp-token')
  try { writeFileSync(path, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 }) }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e }
  chmodSync(path, 0o600)
  const token = readFileSync(path, 'utf8').trim()
  if (!token) throw new Error('MCP token is empty')
  return token
}
// A wildcard application bind must never expose MCP to the public network.
// Ignore proxy headers: an operator must keep this route off public proxies.
export function privatePeer(address = '') {
  const ip = address.replace(/^::ffff:/, '')
  if (ip === '::1' || ip.startsWith('127.')) return true
  const match = /^100\.(\d+)\.\d+\.\d+$/.exec(ip)
  return !!match && Number(match[1]) >= 64 && Number(match[1]) <= 127 || /^fd7a:115c:a1e0:/i.test(ip)
}
type BearerRefusal = { code: 'FORBIDDEN' | 'CONFIG_UNAVAILABLE'; message: string; status?: number }
export function mcpBearerRefusal(req: IncomingMessage, token: string | null): BearerRefusal | null {
  if (!privatePeer(req.socket.remoteAddress)) return { code: 'FORBIDDEN', message: 'Unauthorized private interface' }
  if (!token) return { code: 'CONFIG_UNAVAILABLE', message: 'MCP token unavailable; check private config permissions' }
  if (!secretEquals(String(req.headers.authorization ?? ''), `Bearer ${token}`)) return { code: 'FORBIDDEN', message: 'unauthorized', status: 401 }
  return null
}
export function authorizeMcpBearer(
  req: IncomingMessage,
  res: ServerResponse,
  token: string | null,
  headers: Record<string, string>,
): boolean {
  const refusal = mcpBearerRefusal(req, token)
  if (refusal) fail(res, refusal.code, refusal.message, { headers, status: refusal.status })
  return !refusal
}
function isLoopbackAddress(ip: string): boolean {
  return ip === '::1' || (isIP(ip) === 4 && ip.startsWith('127.'))
}
export function attachmentClientAddress(req: Pick<IncomingMessage, 'headers' | 'socket'>): string {
  const socketAddress = (req.socket?.remoteAddress ?? '').replace(/^::ffff:/, '')
  if (isLoopbackAddress(socketAddress)) {
    const forwarded = req.headers['x-forwarded-for']
    if (typeof forwarded === 'string') {
      const candidate = forwarded.trim().replace(/^::ffff:/, '')
      if (isIP(candidate) !== 0) return candidate
    }
  }
  return socketAddress || 'unknown'
}
async function body(req: IncomingMessage, limit = 2 * 1024 * 1024) {
  const chunks: Buffer[] = []; let size = 0
  const timeout = setTimeout(() => req.destroy(), 10_000)
  try {
    for await (const chunk of req) {
      size += Buffer.byteLength(chunk)
      if (size > limit) throw new Error('request too large')
      chunks.push(Buffer.from(chunk))
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
  } finally { clearTimeout(timeout) }
}
const commandInput = {
  scene_id: z.string().uuid().optional(), session_code: z.string().regex(/^[a-fA-F0-9]{6}$/).optional(), command_id: z.string().min(1).max(128), expected_revision: z.number().int().nonnegative(),
  ttl_ms: z.number().int().min(500).max(15_000).default(8000), action: actionSchema,
}
export interface PresentationReaders {
  jiraWork?: JiraWork
  leases?: CardLeases
  preparedReviews?: PreparedReviews
  preparedSubmissions?: PreparedSubmissions
  preparation?: DecisionPreparation
  authorizePulls?(req?: IncomingMessage): Promise<boolean>
  searchWork?(input: unknown, includeNative?: boolean): Promise<unknown>
  getWork?(input: unknown): Promise<unknown>
  workViews?(): Promise<QueueRead>
  onWorkChange?(cardId: string): void
  startWork?(input: StartWorkInput, actor: string, authenticatedMcp?: boolean): Promise<unknown>
  updateWork?(input: UpdateWorkInput, actor: string): Promise<unknown>
  readImplementationContract?(id: string, options: NonNullable<z.infer<typeof getWorkSchema>['implementation_contract']>): Promise<unknown>
  submitHandoff?(input: SubmitHandoffInput, actor: string): Promise<unknown>
  scene(force?: boolean, scope?: { history?: boolean }): Promise<FloorScene>
  card(id: string): Promise<unknown>
  queue(): Promise<QueueRead>
  workerLinkReport(): Promise<WorkerLinkReport>
}
type CardInput<T> = T extends unknown ? Omit<T, 'lease_token'> : never
const result = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }] })
const callerLabel = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 ._@-]{0,99}$/)
const mateWorkRead = getWorkSchema.pick({ details: true }).extend({ card_id: jiraWorkIdSchema }).strict()
const mateWorkEdit = jiraEditSchema.pick({ kind: true, card_id: true, operation_id: true, add_questions: true, note: true, next_check_in: true, manual_exception: true })
  .extend({ blocker: jiraWaitSchema.shape.blocker.optional(), reserve_for_owner: reserveForOwnerSchema.optional() })
const mateWorkDateOnlyEdit = jiraEditDateOnlySchema.pick({ kind: true, card_id: true, operation_id: true, add_questions: true, note: true, next_check_in: true, manual_exception: true })
  .extend({ blocker: jiraWaitSchema.shape.blocker.optional(), reserve_for_owner: reserveForOwnerSchema.optional() })
const renderedSchema = renderedObservationSchema
const ackSchema = z.object({ command_id: z.string().max(128), scene_id: z.string().uuid(), outcome: z.enum(['applied', 'unknown-id', 'stale-revision', 'expired', 'queue-source-unavailable']), revision: z.number().int().nonnegative().optional(), applied_at: z.number().optional(), delivery: deliverySchema.optional(), state: stateSchema.optional() }).strict()
const publishStateSchema = {
  topic: z.string().trim().min(1).max(256),
  field: z.string().regex(/^[a-zA-Z0-9_-]+$/),
  value: z.union([z.boolean(), z.number().finite(), z.string()]),
  reason: z.string().trim().min(1).max(1000),
  operation_id: z.string().min(1).max(128),
  ttl_seconds: z.number().int().min(1).optional(),
}
const getStateReceiptSchema = {
  event_id: z.string().min(1).max(256).optional(),
  topic: z.string().trim().min(1).max(256).optional(),
  field: z.string().regex(/^[a-zA-Z0-9_-]+$/).optional(),
}

export class ReconciliationMcp {
  readonly sessions = new SceneSessions()
  private token: string | null
  readonly leases: CardLeases
  private sessionProbe: SessionProbe
  private readonly watchdogLabel: string | undefined
  private readonly mateLabels: readonly string[]
  private readonly operatorLabels: readonly string[]
  private readonly manualState: { journalPath: string; config: ManualStateConfig } | undefined
  constructor(private readers: PresentationReaders, private root = getConfigRoot(), private domainReads?: DomainReadTools,
    private deliverWatchdogFinding?: CockpitFleet['deliverWatchdogFinding'], private now: () => Date = () => new Date(),
    private eventer?: EventerService) {
    this.leases = readers.leases ?? new CardLeases(root)
    this.sessionProbe = new SessionProbe(root)
    let mateLabels: string[] = []
    let operatorLabels: string[] = []
    let callerGrantIds: Array<{ callerId: string; mate?: string; home?: string }> = []
    let manualState: { journalPath: string; config: ManualStateConfig } | undefined
    try {
      const config = JSON.parse(readFileSync(join(root, 'config.json'), 'utf8'))
      this.watchdogLabel = callerLabel.safeParse(config.mcp?.watchdogLabel).data
      const labels: unknown = config.mcp?.mateLabels ?? []
      if (Array.isArray(labels)) mateLabels = labels.filter((label): label is string => callerLabel.safeParse(label).success)
      if (!Array.isArray(labels) || mateLabels.length !== labels.length) {
        console.warn('Tin Star ignored invalid entries in mcp.mateLabels')
      }
      const operators: unknown = config.mcp?.operatorLabels ?? []
      if (Array.isArray(operators)) operatorLabels = operators.filter((label): label is string => callerLabel.safeParse(label).success)
      if (!Array.isArray(operators) || operatorLabels.length !== operators.length) {
        console.warn('Tin Star ignored invalid entries in mcp.operatorLabels')
      }
      const grants: unknown = config.mcp?.callerGrants ?? []
      if (Array.isArray(grants)) {
        callerGrantIds = grants
          .filter((g): g is { callerId: string; mate?: string; home?: string } =>
            Boolean(g && typeof g === 'object' && typeof (g as { callerId?: unknown }).callerId === 'string'))
          .map(g => ({ callerId: g.callerId, mate: g.mate, home: g.home }))
      }
      if (config.reconciliation?.manualState !== undefined) {
        const rawManual = config.reconciliation.manualState
        try {
          if (!rawManual || typeof rawManual !== 'object' || Array.isArray(rawManual)) {
            throw new Error('reconciliation.manualState must be an object')
          }
          const journalPath = rawManual.journalPath
          if (typeof journalPath !== 'string' || !isAbsolute(journalPath)) {
            throw new Error('reconciliation.manualState.journalPath must be an absolute path')
          }
          if (typeof rawManual.configFile !== 'string' || !isAbsolute(rawManual.configFile)) {
            throw new Error('reconciliation.manualState.configFile must be an absolute path')
          }
          const topicSource: unknown = JSON.parse(readFileSync(rawManual.configFile, 'utf8'))?.manualState
          const parsedManual = manualStateConfig(topicSource, { requireOperator: false })
          if (!parsedManual) throw new Error('configFile must contain a manualState section')
          manualState = { journalPath, config: { ...parsedManual, operators: operatorLabels } }
        } catch (error) {
          console.warn(`Tin Star ignored invalid reconciliation.manualState: ${error instanceof Error ? error.message : 'invalid configuration'}`)
        }
      }
    } catch { /* Existing installations can run without a config file. */ }
    this.mateLabels = mateLabels
    this.operatorLabels = operatorLabels
    this.manualState = manualState
    if (this.eventer && this.readers.jiraWork) {
      const jira = this.readers.jiraWork
      jira.requireWaitRegistration = this.eventer.requireWaitRegistration
      jira.setWaitChangeListener(({ cardId, reason }) => {
        this.eventer?.retireCardWait(cardId, reason)
      })
      if (!this.eventer.getCardWaitAdapter()) {
        const recConfig = loadReconciliationConfig(root)
        const getTendPolicy = (): TendHoldPolicy | undefined => recConfig.tswTend ?? recConfig.tswTendPolicy
        this.eventer.setCardWaitAdapter(createJiraCardWaitAdapter({
          jiraWork: jira,
          getTendPolicy,
          ownerRouting: recConfig.workWaits?.ownerRouting,
          fleet: recConfig.fleet,
          mateLabels,
          callerGrantIds,
        }))
      }
    }
    // MCP config trouble degrades this interface only; source viewing still works.
    try { this.token = installToken(root) } catch { this.token = null }
  }
  private async recordEditManualException<T extends Record<string, unknown>>(res: T, input: Pick<JiraEdit, 'operation_id' | 'card_id' | 'blocker' | 'next_check_in' | 'manual_exception'>, actor: string) {
    if (!this.eventer || res.outcome !== 'saved' || !input.manual_exception || !input.blocker || !input.next_check_in) return res
    const card = await this.readers.jiraWork!.readBackCardWait(input.card_id, input.blocker, input.next_check_in)
    if (card.status !== 'confirmed') {
      return { outcome: 'partially-saved', code: 'unconfirmed', operation_id: input.operation_id, card_id: input.card_id,
        message: card.reason, repair: 'Check Jira and retry the same operation_id to confirm the manual exception.' }
    }
    const nowMs = this.now().getTime()
    const record = this.eventer.store.recordManualWaitException({
      operation_id: input.operation_id,
      card_id: input.card_id,
      card_key: card.card_key,
      wait_generation: card.wait_generation,
      blocker: input.blocker,
      condition: input.manual_exception.condition,
      reason: input.manual_exception.reason,
      owner: input.manual_exception.owner,
      next_check_in: input.next_check_in,
      recorded_by: actor,
      recorded_at: new Date(nowMs).toISOString(),
      active: true,
    }, nowMs)
    if ('outcome' in record) return record
    return { ...res, manual_exception: record }
  }
  private registerManualStateTools(server: McpServer, catalog: ReturnType<typeof createToolCatalog>, actor: string, authorized: boolean) {
    const manualState = this.manualState
    if (!manualState) return
    const register = <Args extends z.ZodRawShape>(
      name: string,
      config: { description: string; inputSchema: Args; annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint?: boolean; openWorldHint: boolean } },
      handler: Parameters<typeof catalog.registerTool<Args>>[2],
    ) => {
      if (authorized) catalog.registerTool(name, config, handler)
      else server.registerTool(name, config, handler)
    }
    const refusal = (outcome: string, message: string, code?: string) => ({
      isError: true as const,
      content: [{ type: 'text' as const, text: JSON.stringify({ outcome, ...(code ? { code } : {}), message }) }],
    })
    register('publish_state', {
      description: 'Publish one manual resource-availability state on a configured tinstar.state.* topic through the shared Event Publisher journal. Returns an attributable durable receipt with event_id, revision and freshness. Retry with the same operation_id and inputs for idempotency.',
      inputSchema: publishStateSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, async input => {
      if (!authorized) {
        return refusal('unauthorized', `Caller "${actor}" is not an authorized operator for manual state publication`, 'unauthorized')
      }
      try {
        const receipt = publishManualState({
          journalPath: manualState.journalPath,
          config: manualState.config,
          topic: input.topic,
          field: input.field,
          value: input.value,
          reason: input.reason,
          operationId: input.operation_id,
          operator: actor,
          interfaceName: 'mcp',
          ttlSeconds: input.ttl_seconds,
          now: this.now,
        })
        return result(receipt)
      } catch (error) {
        if (error instanceof ManualStateError) return refusal('refused', error.message, error.code)
        if (error instanceof JournalConfigurationError) return refusal('unavailable', error.message, 'journal-unavailable')
        return refusal('unavailable', 'Manual state journal unavailable; check journal path and permissions', 'journal-unavailable')
      }
    })
    register('get_state_receipt', {
      description: 'Read back a durable manual state receipt by event_id or check current freshness/expiry for a configured manual state topic.',
      inputSchema: getStateReceiptSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, async input => {
      if (!authorized) {
        return refusal('unauthorized', `Caller "${actor}" is not an authorized operator for manual state readback`, 'unauthorized')
      }
      if (!input.event_id && !input.topic) {
        return refusal('refused', 'Provide event_id or topic to read manual state', 'invalid-input')
      }
      if (!existsSync(manualState.journalPath)) {
        try {
          if (input.topic && !input.event_id) {
            const topic = assertConfiguredTopic(manualState.config, input.topic)
            return result({ outcome: 'available', topic, ...(input.field ? { field: input.field } : {}), status: 'unknown', state: null, revision: null, receipt: null })
          }
          return result({ outcome: 'unknown-id', message: 'Manual state receipt not found' })
        } catch (error) {
          if (error instanceof ManualStateError) return refusal('refused', error.message, error.code)
          throw error
        }
      }
      let journal: Journal | undefined
      try {
        journal = new Journal(manualState.journalPath, { readOnly: true })
        if (input.event_id) {
          const receipt = readManualStateReceipt({ journal, eventId: input.event_id, now: this.now })
          return result(receipt ? { outcome: 'available', receipt } : { outcome: 'unknown-id', message: 'Manual state receipt not found' })
        }
        return result({ outcome: 'available', ...readManualState({ journal, config: manualState.config, topic: input.topic, field: input.field, now: this.now }) })
      } catch (error) {
        if (error instanceof ManualStateError) return refusal('refused', error.message, error.code)
        if (error instanceof JournalConfigurationError) return refusal('unavailable', error.message, 'journal-unavailable')
        return refusal('unavailable', 'Manual state journal unavailable; check journal path and permissions', 'journal-unavailable')
      } finally {
        journal?.close()
      }
    })
  }
  private registerCheckWriteAccess(catalog: ReturnType<typeof createToolCatalog>, actor: string, jira: JiraWork) {
    catalog.registerTool('check_write_access', {
      description: 'Check whether Tin Star work tools have project write access for the supplied caller label. Makes no writes.',
      inputSchema: z.object({}).strict(), annotations: { readOnlyHint: true, idempotentHint: true },
    }, async () => result({ caller: actor, ...await jira.checkMateWriteAccess() }))
  }
  private registerAttachWork(catalog: ReturnType<typeof createToolCatalog>, actor: string, jira: JiraWork, quoteNote: boolean) {
    catalog.registerTool('attach_work', {
      description: 'Attach a file (base64-encoded, up to 10 MiB decoded) to a configured Jira Task or Epic and record a provenance comment naming the file, its decoded byte size, and the caller. Retry with the same operation_id and inputs for idempotency.',
      inputSchema: jiraAttachSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    }, async input => {
      // Jira readers recognize control lines in comments; quote each line of a
      // mate's free-form note so it remains visibly reported content.
      const note = quoteNote ? input.note?.split('\n').map(line => `> ${line}`).join('\n') : input.note
      return result(jiraWorkReadback(await jira.attach({ ...input, note }, actor)))
    })
  }
  private registerEventerTools(catalog: ReturnType<typeof createToolCatalog>, actor: string, request?: IncomingMessage, publisher?: EventerCallerIdentity) {
    const eventer = this.eventer
    if (!eventer) return
    catalog.registerTool('events', {
      description: 'Read-only discovery and inspection for Tin Star Eventer: discover event families, fields, condition types, lifetimes, and approved targets; check source health and journal accounting (sources); page retained evaluation history (history); inspect one event or state by ID (inspect); or compare currently waiting board cards with registrations and manual exceptions without extra card reads or mutations (wait_report). Reading never triggers deliveries.',
      inputSchema: eventsToolSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, async input => result(eventer.eventsTool(input)))
    catalog.registerTool('subscriptions', {
      description: 'Create, list, inspect, pause, resume, cancel, and redeliver Eventer watches. Repeat the same operation_id for idempotency. wake_me requires a proven caller identity (Option A caller key) and targets only that proven identity. Standalone subscriptions refuse card_binding and resolve_wait. For card waits, use transition_work with verb Block and a listener.',
      inputSchema: subscriptionsToolSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, async input => {
      const caller = await resolveEventerCaller(request, actor, {
        root: this.root,
        mateLabels: this.mateLabels,
        operatorLabels: this.operatorLabels,
      })
      return result(await eventer.subscriptionsTool(input, caller))
    })
    if (publisher?.kind === 'mate' && publisher.verification === 'proven') {
      catalog.registerTool('publish', {
        description: 'List your namespace and observers. Register a team or partner name and version, emit a typed fact or state, or create, pause, resume or cancel scheduled observations. Reuse operation_id on retries. Check events sources for existing feeds and permitted inputs first.',
        inputSchema: publishToolSchema,
        annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: true },
      }, async input => result(eventer.publishTool(input, publisher)))
    }
  }
  private createMateServer(actor: string, jira?: JiraWork, request?: IncomingMessage, publisher?: EventerCallerIdentity) {
    const server = new McpServer({ name: 'tinstar-mate', version: '6.0.0' })
    const catalog = createToolCatalog(server)
    if (jira) {
      const allowDateTime = jira.hasNextCheckInAt
      catalog.registerTool('get_work', {
        description: 'Read one work card and its recent comments through Tin Star.',
        inputSchema: mateWorkRead, annotations: { readOnlyHint: true, idempotentHint: true },
      }, async input => result(jiraWorkReadback(await jira.get(input.card_id, input.details))))
      this.registerCheckWriteAccess(catalog, actor, jira)
      catalog.registerTool('update_work', {
        description: `Record a note on a Task or Epic through Tin Star, attributed to the supplied mate label. On a card you own, you can set an external blocker when none exists, submit Decision Questions for Will, or set next_check_in (${allowDateTime ? 'YYYY-MM-DD, today or later; or ISO 8601 date-time with offset, in the future' : 'YYYY-MM-DD, today or later'}) while it is in Waiting For. Notes are optional for these edits. In Ready for Review, use reserve_for_owner alone with criterion_id and question on a card you own. Reserve only one existing criterion in the review plan. Use only when the owner’s word alone can settle it, never for missing proof. Use kind:jira_edit. Retry with the same operation_id and inputs.`,
        inputSchema: mateWorkEdit,
        ...(allowDateTime ? {} : { discoverySchema: mateWorkDateOnlyEdit }),
        annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: true },
      }, async input => {
        // Jira readers recognize control lines such as "Will: merge". Keep every
        // line of a mate's free-form note visibly quoted as reported content.
        const note = input.note?.split('\n').map(line => `> ${line}`).join('\n')
        const conflict = this.eventer?.store.manualWaitConflict(input, actor)
        if (conflict) return result(conflict)
        const contracts = this.readers.readImplementationContract?.bind(this.readers)
        const saved = await jira.editAsMate({ ...input, note }, actor, contracts && { readImplementationContract: contracts })
        return result(jiraWorkReadback(await this.recordEditManualException(saved, input, actor)))
      })
      this.registerAttachWork(catalog, actor, jira, true)
    }
    this.registerManualStateTools(server, catalog, actor, this.operatorLabels.includes(actor))
    this.registerEventerTools(catalog, actor, request, publisher)
    catalog.publish()
    return server
  }
  createServer(actor = mcpDefaultActor, request?: IncomingMessage, publisher?: EventerCallerIdentity) {
    const server = new McpServer({ name: 'tinstar-overview', version: '6.0.0' })
    const catalog = createToolCatalog(server)
    const jira = this.readers.jiraWork
    const jiraGetSchema = getWorkSchema.pick({ details: true, implementation_contract: true }).extend({ card_id: jiraWorkIdSchema })
    const sharedCardId = jira ? z.intersection(cardIdSchema, jiraWorkIdSchema) : cardIdSchema
    const getSchema = jira ? jiraGetSchema : getWorkSchema
    const startSchema = jira ? buildStartWorkSchema(jira.cardIdSchema) : startWorkSchema
    const allowDateTime = !!jira?.hasNextCheckInAt
    const updateSchema = jira ? z.discriminatedUnion('kind', [
      jiraEditSchema,
      ...updateWorkSchema.options.map(option => option.extend({ card_id: sharedCardId })),
    ]) : updateWorkSchema
    const updateDiscoverySchema = jira && !allowDateTime ? z.discriminatedUnion('kind', [
      jiraEditDateOnlySchema,
      ...updateWorkSchema.options.map(option => option.extend({ card_id: sharedCardId })),
    ]) : undefined
    const [handoffCard, handoffReference] = submitHandoffSchema.shape.target.options
    const handoffSchema = jira ? submitHandoffSchema.extend({
      target: z.union([
        handoffCard.extend({ card_id: jiraWorkIdSchema }),
        handoffReference,
      ]),
    }) : submitHandoffSchema
    const caller = leaseCaller(actor, request?.headers ?? {})
    const cardCall = async <T extends { lease_token?: string }>(input: T, perform: (clean: CardInput<T>) => Promise<unknown>) => {
      const { lease_token, ...clean } = input
      try { return await withLeaseCaller(caller, lease_token, () => perform(clean as CardInput<T>)) }
      catch (error) { if (error instanceof CardLeaseError) return leaseFailure(error); throw error }
    }
    const readAnnotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
    const reviewAnnotations = { readOnlyHint: false, destructiveHint: false, openWorldHint: false, idempotentHint: true }
    const preparedCall = async (perform: (reviews: PreparedReviews) => Promise<unknown>, exactClaim = false) => {
      if (!this.readers.preparedReviews) return { outcome: 'unavailable', message: 'Prepared review storage unavailable' }
      try { return await perform(this.readers.preparedReviews) }
      catch (error) {
        if (error instanceof CardLeaseError) {
          const refusal = leaseFailure(error)
          return exactClaim && refusal.code === 'source-write-pending'
            ? { ...refusal, message: 'The pending write may belong to the card already bound to this review session. The owner can find the reserved card and operation in the pending-writes list through the Decision Desk API.' }
            : refusal
        }
        if (error instanceof DecisionDeskConflict) return { outcome: 'operation-conflict', message: error.message }
        throw error
      }
    }
    const preparedInstructions = 'Use the returned packet to review the card. Keep the lease_token in tool arguments. Use it to resume or answer in the same chat. Generate a unique operation_id for each operation and reuse it to retry.'
    const claim = async (input: z.infer<typeof preparedClaimInput>) => result(await preparedCall(
      reviews => reviews.claim(caller, actor, input), input.card_id !== undefined,
    ))
    const nextClaim = { description: 'Claim the next unleased, prepared card that needs Will. ' + preparedInstructions, inputSchema: preparedClaimInput.omit({ card_id: true }), annotations: reviewAnnotations }
    const exactClaim = { description: 'Claim the prepared packet for one specific card that needs Will. ' + preparedInstructions, inputSchema: preparedClaimInput.extend({ card_id: sharedCardId }), annotations: reviewAnnotations }
    catalog.registerTool('claim_next_card', nextClaim, claim)
    catalog.registerTool('claim_card', exactClaim, claim)
    catalog.registerTool('release_claim', { description: 'Release this conversation card lease with an explicit reason; no card workflow changes. Use lease_token from the previous tool result in arguments only, never visible chat, card text or URLs. Discard it after release; a later next card starts without a token.', inputSchema: { lease_token: z.string().min(1).max(256), reason: z.string().trim().min(1).max(1000) }, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } }, async input => {
      try {
        if (this.readers.preparedReviews) return result(await this.readers.preparedReviews.release(caller, actor, {
          ...input, operation_id: randomUUID(), action: 'release',
        }))
        return result(await this.leases.release(caller, input.lease_token, input.reason))
      }
      catch (error) { if (error instanceof CardLeaseError) return result(leaseFailure(error)); throw error }
    })
    catalog.registerTool('not_for_me', { description: 'Return this leased card to its responsible mate with a one-line owner reason. Records the reason, clears Will action badges, replaces the Will wait with the mate blocker, notifies Firstmate through the existing workflow bridge and releases the lease after confirmed save. Keep lease_token in arguments only.', inputSchema: { card_id: sharedCardId, operation_id: z.string().min(1).max(128), lease_token: z.string().min(1).max(256), reason: z.string().trim().min(1).max(1000).refine(value => !/[\r\n]/.test(value), 'Use a one-line reason') }, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true } }, async input => {
      try {
        const held = await this.leases.claim([input.card_id], caller, actor, `not-for-me:${input.operation_id}`, input.lease_token, true)
        if (held.outcome !== 'held') return result(held)
        const saved = await cardCall(input, clean => this.readers.updateWork?.({ ...clean, kind: 'not_for_me' }, actor) ?? Promise.resolve({ outcome: 'not-saved', code: 'unavailable' })) as { outcome?: string }
        if (saved.outcome !== 'saved') return result(saved)
        return result(saved)
      } catch (error) { if (error instanceof CardLeaseError) return result(leaseFailure(error)); throw error }
    })
    catalog.registerTool('get_prepared_submission_state', { description: 'Read unfinished answer operations from this review context. Retry with the same answer, lease token and operation_id.', inputSchema: preparedRecoveryInput, annotations: readAnnotations }, async input => {
      if (!this.readers.preparedSubmissions) return result({ outcome: 'unavailable' })
      try { return result(await this.readers.preparedSubmissions.recover(caller, input)) }
      catch (error) { if (error instanceof CardLeaseError) return result(leaseFailure(error)); throw error }
    })
    catalog.registerTool('submit_prepared_decision', { description: 'Record the exact answer and selected option on the held card, clear Will’s tag, complete any Waiting For handoff, then release and claim next. Retry with the same answer and operation_id.', inputSchema: preparedSubmitInput, annotations: { ...reviewAnnotations, openWorldHint: true } }, async input => {
      if (!this.readers.preparedSubmissions) return result({ outcome: 'unavailable' })
      const answerer = actor === ownerCallerActor ? 'Will' : actor === 'Firstmate' ? 'Firstmate' : 'other'
      try { return result(await this.readers.preparedSubmissions.submit(caller, actor, input, answerer)) }
      catch (error) {
        if (error instanceof DecisionDeskConflict) return result({ outcome: 'operation-conflict', message: error.message })
        throw error
      }
    })
    catalog.registerTool('open_prepared_review_session', { description: 'Explicitly register an independent review context; keep the returned capability across successive cards. ' + preparedInstructions, inputSchema: reviewSessionInput, annotations: reviewAnnotations }, async input => result(await preparedCall(reviews => reviews.create(caller, input))))
    catalog.registerTool('list_prepared_review_sessions', { description: 'List only real registered contexts authorized for this authenticated caller. No scene identity or invented conversation deep links; metadata never grants control of a held lease.', inputSchema: {}, annotations: readAnnotations }, async () => result(await preparedCall(reviews => reviews.list(caller))))
    catalog.registerTool('claim_next_prepared_decision', nextClaim, claim)
    catalog.registerTool('claim_prepared_decision', exactClaim, claim)
    catalog.registerTool('release_prepared_decision', { description: 'Release the held card, or skip it and claim the next prepared card. ' + preparedInstructions, inputSchema: preparedReleaseInput, annotations: reviewAnnotations }, async input => result(await preparedCall(reviews => reviews.release(caller, actor, input))))
    catalog.registerTool('publish_prepared_packet', { description: 'Publish research using the webhook publish.job_id as job_id. Send packet with summary, options (each with a label), recommendation and links (label and url). Tin Star adds the card, revision and option IDs. Missing fields are reported by name.', inputSchema: { job_id: z.string().uuid(), packet: z.unknown() }, discoverySchema: publishPacketInput, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } }, async input => {
      if (!this.readers.preparation) return result({ outcome: 'unavailable', message: 'Preparation dispatcher unavailable' })
      try { return result(await this.readers.preparation.publish(input)) }
      catch (error) {
        if (error instanceof DecisionDeskConflict) return result({ outcome: 'operation-conflict', message: error.message })
        if (error instanceof z.ZodError) {
          const issue_paths = [...new Set(error.issues.map(issue => issue.path.join('.') || 'packet'))]
          return result({ outcome: 'not-saved', message: `Invalid prepared packet fields: ${issue_paths.join(', ')}`, issue_paths })
        }
        throw error
      }
    })
    catalog.registerTool('session_probe', { description: 'Read-only conversation continuity experiment; never claims or changes a card. Omit session_token once to receive an opaque token, then pass it explicitly on successive calls and later turns in this conversation. Independently start each conversation without a token. Keep tokens in tool arguments only, never visible prose, card text or URLs. Reports whether the existing authenticated caller issued that token in this backend process (bounded to 256 tokens; restart forgets them). Logs only metadata/header names, never values. Does not infer conversation identity from browser tabs, actor or transport.', inputSchema: { session_token: z.string().min(1).max(256).optional() }, annotations: readAnnotations }, async (input, extra) => result(this.sessionProbe.call(actor, request?.headers ?? {}, extra._meta, input.session_token)))
    const watchdogCaller = actor === this.watchdogLabel && request?.headers['x-tinstar-caller'] === actor
    catalog.registerTool('search_work', { description: 'Find configured-board work by owner, status, initiative, epic or checkpoint. Independent of browser filters; default scope excludes Done/Archived. Paginated bounded property reads share UI links and Smart Search patterns (unknown is not none). No scene/window required. For next card use claim_next_card. Keep lease_token from the previous claim result in tool arguments across turns; never print it in visible chat, card text or URLs. Present it on every later call for that card. Only holder changes renew the 60-minute lease; release_claim returns it to the queue.', inputSchema: searchWorkSchema, annotations: readAnnotations }, async input => {
      const work = await this.readers.searchWork?.(input) ?? { outcome: 'unavailable' }
      if (!watchdogCaller || input.offset || typeof work !== 'object') return result(work)
      const homes = loadReviewHomes(this.root)
      const coordinator = watchdogCoordinatorHome(homes)
      const routing_homes = homes.map(row => ({ home: row.home, label: homeLabel(row), coordinator: row.home === coordinator }))
      return result({ ...work, routing_homes })
    })
    const deliverFinding = this.deliverWatchdogFinding
    if (deliverFinding && watchdogCaller) catalog.registerTool('deliver_watchdog_finding', {
      description: 'Send a watchdog finding to the coordinator inbox. Supply current confirmed linked home paths and the card Owner to identify the owning home. Reuse the finding key and first-seen timestamp on retries.',
      inputSchema: {
        finding_key: z.string().trim().min(1),
        first_seen_at: z.number().finite(),
        worker_homes: z.array(z.string().refine(isAbsolute, 'Expected an absolute home path')).optional(),
        owner: z.string().optional(),
        subject: z.string().trim().min(1).max(1000),
        body: z.string().trim().min(1).max(32_000),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false, idempotentHint: true },
    }, async input => result(await deliverFinding(input, actor)))
    catalog.registerTool('get_work', { description: (jira ? 'Jira tickets accept card_id, details and optional implementation_contract. ' : 'Explicit refresh reconciles previously recorded source decision answers. ') + 'Read an exact configured-board card, bounded body/comments, linked worker/PR evidence and freshness. Routine body reads are not the full specification. For exact approved contract chunks request implementation_contract {revision?,offset?,limit?}; follow next_offset, concatenate chunks, verify manifest SHA-256, length and version. Previous versions remain readable. No scene/window required. For next card use claim_next_card. Keep lease_token from the previous claim result in tool arguments across turns; never print it in visible chat, card text or URLs. Present it on every later call for that card. Only holder changes renew the 60-minute lease; release_claim returns it to the queue.', inputSchema: getSchema, annotations: { ...readAnnotations, readOnlyHint: false, idempotentHint: true, openWorldHint: true } }, async (input: z.infer<typeof jiraGetSchema> | z.infer<typeof getWorkSchema>) => {
      if (!('refresh' in input)) {
        const read = jiraWorkReadback(await jira?.get(input.card_id, input.details) ?? { outcome: 'unavailable' })
        return result(input.implementation_contract && read.outcome === 'available' ? { ...read, implementation_contract: await this.readers.readImplementationContract?.(input.card_id, input.implementation_contract) } : read)
      }
      return result(await cardCall(input, async clean => this.readers.getWork?.(clean)) ?? { outcome: 'unavailable' })
    })
    catalog.registerTool('get_work_views', { description: 'Read canonical review-status cards in reviews (independent of owner/asks), with truthful coverage, plus the same Needs Will requests, associated PR/check evidence, honest request age and per-source execution warnings as Decisions. ownerReady groups current source requests by repository. For scoped live PR heads or an explicit return recheck, call list_prs with view owner-ready using the existing PR-read grant. Operational reconciliation and uncached review history refresh in the background; warnings identify unconfirmed evidence. Passing checks alone never create a merge ask; unknown/stale sources never prove a stranded worker. No scene/window required. For next card use claim_next_card. Keep lease_token from the previous claim result in tool arguments across turns; never print it in visible chat, card text or URLs. Present it on every later call for that card. Only holder changes renew the 60-minute lease; release_claim returns it to the queue.', inputSchema: {}, annotations: { ...readAnnotations, readOnlyHint: false, idempotentHint: true, openWorldHint: true } }, async () => result(await (this.readers.workViews?.() ?? this.readers.queue()).catch(() => ({ outcome: 'queue-source-unavailable', message: 'Workflow views unavailable; retained client data is last-known' }))))
    catalog.registerTool('get_workflow_rules', { description: 'Read code-enforced workflow rules, required fields, tracked native/external workers, coupled decisions, checkpoint limits and safe retry rules. No separate rules-page permission required.', inputSchema: {}, annotations: readAnnotations }, async () => result(workflowRules))
    catalog.registerTool('submit_handoff', { description: 'Record a complete approved implementation contract in one call. Supply a stable submission_id, explicit card_id or stable external_ref to create a Jira TSW ticket, declared owner/area, complete caller-written specification, and verification_plan (tinstar.verification-plan.v1) using the prepro verification template: shared_setup, criteria[] with stable criterion_id (e.g. AC-01), outcome {given, when, expect, fails_if}, method (mixing automated_check, independent_test, visual_comparison, human_experience, explicit_authorization as needed), setup {environment, role, data, build?, equipment, steps}, proof_required, proof_location, reviewer, owner_reserved (or null), release_checks ([] if none), and release_boundary. Include design_context (tinstar.design-context.v1) with hierarchy, background, broader objective, problem, intent, rationale and versioned references in the same scope approval as the plan. On revision include amendment author, date, reason, approval source, summary and affected criterion IDs. Scope approval never pre-authorizes the final review; revisions preserve criterion_id and invalidate evidence for changed criteria. No fuzzy title matching. Exact multipart source readback/hash, durable same-ID reconciliation and explicit revisions; preserves existing status/worker/waits unless assignment intent is declared. New cards queue only after full verification. Returns separate record, assignment, Firstmate inbox delivery and tracked execution outcomes; inbox delivery never means worker acceptance. Retrieve all exact contract chunks through get_work implementation_contract; refresh connector catalog once after deployment. For next card use claim_next_card. Keep lease_token from the previous claim result in tool arguments across turns; never print it in visible chat, card text or URLs. Present it on every later call for that card. Only holder changes renew the 60-minute lease; release_claim returns it to the queue.', inputSchema: handoffSchema, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true } }, async input => result(await cardCall(input, async clean => await this.readers.submitHandoff?.(clean, actor)) ?? { outcome: 'not-saved', code: 'unavailable' }))
    catalog.registerTool('start_work', { description: 'Record a real execution: merge exact tracked worker provenance and set In Progress together, attributed to the authenticated caller. Requires Owner (and Area outside native Jira work); rejects stale/historical/owner-only evidence. Returns confirmed readback or precise not-saved/partially-saved result. Retry identical operation_id/input; no checkpoint/ask changes. External running evidence is explicitly consumer-reported. For next card use claim_next_card. Keep lease_token from the previous claim result in tool arguments across turns; never print it in visible chat, card text or URLs. Present it on every later call for that card. Only holder changes renew the 60-minute lease; release_claim returns it to the queue.', inputSchema: startSchema, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true } }, async input => result(await cardCall(input, async clean => await this.readers.startWork?.(clean, actor, true)) ?? { outcome: 'not-saved', code: 'unavailable' }))
    catalog.registerTool('create_work', {
      description: 'Create a ticket in Jira TSW. Jira is the only creation target. Supply a name and operation_id. Task is the default. Epic, description and Owner are optional. Jira confirms Backlog on creation.',
      inputSchema: jiraCreateSchema, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    }, async input => result(jiraWorkReadback(await jira?.create(input, actor) ?? { outcome: 'not-saved', code: 'unavailable', message: 'Jira work creation is not configured' })))
    const decisionWriteOptions = {
      notify: this.deliverWatchdogFinding,
      audit: (cardId: string, type: string, detail: unknown) => this.leases.writeStorage(db => this.leases.auditInStorage(db, cardId, type, detail)),
      onChanged: (card: { id: string }) => this.readers.onWorkChange?.(card.id),
    }
    catalog.registerTool('update_work', { description: (jira ? `For native Jira use kind:jira_edit with an exact ticket ID and operation_id. Edit description, Owner or Assignee (assignable Jira display name), add D1-style questions, answer them by ID, repair one entry missing its [Open] marker with repair_open_marker (use alone, without a note, to save the exact prior field text in a comment before repair), set or clear one typed external blocker, set next_check_in (${allowDateTime ? 'YYYY-MM-DD, today or later; or ISO 8601 date-time with offset, in the future' : 'YYYY-MM-DD, today or later'}) while in Waiting For, or append a note. Use transition_work for status and link_work for Jira links. ` : '') + 'Shared workflow operation: submit_for_review requires deployed SHA/receipt, canonical PR/card links, live proof and scope; accept_review/request_review_changes explicitly record owner feedback. accept_review requires the owner-chatgpt caller name and the owner connection’s credential proof and returns not-saved (code: owner-only) for other callers. Without valid proof, Tin Star treats owner-chatgpt calls as unlabelled. Other caller labels remain self-declared. The browser review button uses the separate /api/reconciliation/workflow route. Review retries reconcile durable receipts and preserve feedback. Other operations: close_worker explicitly removes one exact First Mate home/task/spawn declaration with done/failed/absent/cancelled disposition and evidence, preserving siblings and card status; release_wait adds awaited PR URLs to a Waiting for Prod Release card without converting it to generic Waiting For. edit ordinary properties/brief/acceptance or note; assign/handoff; evidence-backed checkpoint (provisional or owner-confirmed); wait requires type (Actor/Event/Work), id, dependency, unblocks_when, follow_up_by and future next_check_in and rejects worker pickup, queue position and a check-in date alone. Supply replace_wait with the exact current entry to replace; withdraw_decision retires an exact open card-native request_id with a reason. supersede_decision also records replacement {request_id,question,requested_from,options?} with a fresh ID in the same audit note; request/answer a specific decision with declared next owner/status (source_request binds an exact First Mate home/task/id/kind; its answer is delivered through the existing receipt bridge and remains pending until acknowledgment plus source closure); complete/park with supported disposition. In Progress requires worker evidence, other asks/history survive. Returns exact saved fields and partial results. Retry identical operation_id/input; no scene/window required. For next card use claim_next_card. Keep lease_token from the previous claim result in tool arguments across turns; never print it in visible chat, card text or URLs. Present it on every later call for that card. Only holder changes renew the 60-minute lease; release_claim returns it to the queue.', inputSchema: updateSchema, ...(updateDiscoverySchema ? { discoverySchema: updateDiscoverySchema } : {}), annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true } }, async (input: UpdateWorkInput | JiraEdit) => {
      if (input.kind === 'jira_edit') {
        const conflict = this.eventer?.store.manualWaitConflict(input, actor)
        if (conflict) return result(conflict)
        const saved = jira ? await jira.edit(input, actor) : { outcome: 'not-saved' as const, code: 'unavailable' as const }
        return result(jiraWorkReadback(await this.recordEditManualException(saved, input, actor)))
      }
      if (input.kind === 'accept_review' && !isOwnerReviewActor(actor)) {
        return result({ ...ownerOnlyAcceptRefusal(input.operation_id, input.card_id), saved_fields: [] })
      }
      return result(await cardCall(input, async clean => await this.readers.updateWork?.(clean, actor)) ?? { outcome: 'not-saved', code: 'unavailable' })
    }, jira ? { branch: 'jira_edit', fields: Object.keys(jiraEditSchema.shape) }
      : { branch: 'wait', fields: ['card_id', 'operation_id', ...Object.keys(waitSchema.shape), 'replace_wait'] })
    if (jira) {
      this.registerCheckWriteAccess(catalog, actor, jira)
      const writeAnnotations = { readOnlyHint: false, idempotentHint: true, openWorldHint: true }
      catalog.registerTool('transition_work', {
        description: `Apply a named native Jira transition to one ticket. Use the requested destination for recovery and interrupt exits. Block requires blocker {type: Actor or Event, target, unblocks_when} and next_check_in (${allowDateTime ? 'YYYY-MM-DD Jira due date or ISO 8601 date-time with offset' : 'YYYY-MM-DD Jira due date'}). For Event waits, supply either listener {condition, lifetime?, action? ('wake_me' default or 'resolve_wait'), label?, family?, message?} to register an Eventer listener in the same call, or manual_exception {condition, reason, owner} when the condition cannot be observed (never supply event-server subjects, credentials, or hand-written markers). Supply outcome evidence, reasons or live-work disposition where applicable. Entry into Verify in Prod requires matching required and observed live revisions. Accept Review and Accept Final require the owner-chatgpt caller name and the owner connection’s credential proof and return not-saved (code: owner-only) for other callers. Without valid proof, Tin Star treats owner-chatgpt calls as unlabelled. Other caller labels remain self-declared. The browser review button uses the separate /api/reconciliation/workflow route. Retry the same operation ID and inputs.`,
        inputSchema: jiraTransitionSchema,
        ...(allowDateTime ? {} : { discoverySchema: jiraTransitionDateOnlySchema }),
        annotations: { ...writeAnnotations, destructiveHint: false },
      }, async input => {
        if (input.verb === 'Block' && (input.listener || input.manual_exception || (input.blocker.type === 'Event' && this.eventer?.requireWaitRegistration))) {
          if (!this.eventer) {
            return result({
              outcome: 'not-saved',
              code: 'invalid-work',
              operation_id: input.operation_id,
              card_id: input.card_id,
              message: 'Eventer is not configured; listener registration and manual_exception require an eventer block.',
            })
          }
          const caller = await resolveEventerCaller(request, actor, {
            root: this.root,
            mateLabels: this.mateLabels,
            operatorLabels: this.operatorLabels,
          })
          return result(jiraWorkReadback(await this.eventer.blockCardWait({ ...input, actor }, caller)))
        }
        return result(jiraWorkReadback(await jira.transition(input, actor)))
      })
      catalog.registerTool('link_work', {
        description: 'Add a native Jira issue link from the ticket to a visible target key, including across projects. Inward Blocks means this ticket is blocked by the target. Remove a link by the exact ID returned by get_work. Retry the same operation ID and inputs.',
        inputSchema: jiraLinkSchema, annotations: { ...writeAnnotations, destructiveHint: true },
      }, async input => result(jiraWorkReadback(await jira.link(input, actor))))
      this.registerAttachWork(catalog, actor, jira, false)
      catalog.registerTool('next_decision', {
        description: 'Return the next card in Decision status on the configured Jira work board with its open D-questions, options, recommendation, and card link. Cards without readable open questions include a flag and can be returned. No UI window or prepared packet required.',
        inputSchema: nextDecisionSchema, annotations: readAnnotations,
      }, async () => result(await jira.nextDecision()))
      catalog.registerTool('answer_decision', {
        description: 'Record the owner answer and optional chosen option for one D-question on a Decision card, log the audit entry, move the card from Decision to Queued with the same Owner once all D-questions are answered, and notify the owning agent. Retry with the same operation_id for idempotency.',
        inputSchema: answerDecisionToolSchema, annotations: { ...writeAnnotations, destructiveHint: false },
      }, async input => result(jiraWorkReadback(await jira.answerDecision(input, actor, decisionWriteOptions))))
      catalog.registerTool('return_to_mate', {
        description: 'Return a misfiled Decision card back to Queued for the same Owner with a one-line reason, log the return in Tin Star audit, and notify the owning agent. Retry with the same operation_id for idempotency.',
        inputSchema: returnToMateSchema, annotations: { ...writeAnnotations, destructiveHint: false },
      }, async input => result(jiraWorkReadback(await jira.returnToMate(input, actor, decisionWriteOptions))))
    }
    catalog.registerTool('list_ui_sessions', { description: 'List authorized tabs with copyable session_code, owner designation, route, surface, rendered time, selection and visibility. Match the code the user sees or their designated tab; never guess by last_seen. Multiple undesignated tabs are ambiguous.', inputSchema: {}, annotations: readAnnotations }, async () => result({ sessions: this.sessions.list(), targeting: this.sessions.resolve() }))
    catalog.registerTool('get_scene', { description: 'Read this window’s applied arrangement, selection, filters, expansion and source freshness.', inputSchema: { scene_id: z.string().uuid().optional(), session_code: z.string().regex(/^[a-fA-F0-9]{6}$/).optional() }, annotations: readAnnotations }, async input => {
      const selected = this.sessions.resolve(input.scene_id, input.session_code)
      if (!('scene_id' in selected)) return result(selected)
      const { scene_id } = selected
      const window = this.sessions.read(scene_id)
      if (window.outcome === 'unknown-id') return result(window)
      const scene = await this.sceneForWindow(scene_id)
      return result({ ...window, freshness: scene.coverage, counts: scene.counts, warnings: scene.warnings, records: { cards: scene.cards.map(c => ({ id: c.id, title: c.source.properties.Name?.value, expectation: c.expectation })), actors: scene.executions.map(e => ({ id: e.id, identity: e.identity, activity: e.activity, placement: e.placement })), claims: scene.claims.map(c => ({ id: c.id, cardId: c.cardId, executionId: c.executionId, verification: c.verification })), arrangements: scene.arrangements, groups: window.state ? organizedGroups(scene, window.state, Date.now()) : [] } })
    })
    catalog.registerTool('read_record', { description: 'Read an actor (execution/manager), card, claim, group or evidence and its source identity. Evidence is the claim’s bounded source references, never a terminal transcript. For a leased card present lease_token from the previous claim result in arguments only, never visible chat, card text or URLs; retain it across later turns.', inputSchema: { scene_id: z.string().uuid(), lease_token: leaseTokenSchema, target: targetSchema, evidence: z.boolean().default(false) }, annotations: readAnnotations }, async ({ scene_id, target, evidence }) => {
      if (this.sessions.read(scene_id).outcome === 'unknown-id') return result({ outcome: 'unknown-id' })
      const scene = await this.sceneForWindow(scene_id)
      let record: unknown
      switch (target.kind) {
        case 'card': record = scene.cards.find(x => x.id === target.id); break
        case 'execution': record = scene.executions.find(x => x.id === target.id); break
        case 'claim': record = [...scene.claims, ...scene.claimHistory].find(x => x.id === target.id); break
        case 'manager': record = scene.coverage.homes.find(x => x.source.home === target.id); break
        case 'group': {
          const state = this.sessions.read(scene_id).state
          const groups = state ? organizedGroups(scene, state, Date.now()) : []
          record = groups.find(x => x.id === target.id) ?? (groups.some(x => x.outerId === target.id) ? { id: target.id, groups: groups.filter(x => x.outerId === target.id) } : Object.values(scene.arrangements).flat().find(x => x.id === target.id)); break
        }
        case 'you': case 'firstMate': record = target.id === 'root' ? { role: target.kind } : undefined; break
      }
      const claims = evidence ? [...scene.claims, ...scene.claimHistory].filter(c => target.kind === 'card' ? c.cardId === target.id : target.kind === 'execution' ? c.executionId === target.id : c.id === target.id) : undefined
      return result({ outcome: record ? 'available' : 'unknown-id', record, ...(target.kind === 'card' ? { lease: this.leases.status(target.id) } : {}), evidence: claims, freshness: scene.coverage })
    })
    catalog.registerTool('get_card_context', { description: 'Read a card from the authorized configured board, including bounded prose, properties, coverage and omissions. No code/transcripts or credentials. For next card use claim_next_card. Keep lease_token from the previous claim result in tool arguments across turns; never print it in visible chat, card text or URLs. Present it on every later call for that card. Only holder changes renew the 60-minute lease; release_claim returns it to the queue.', inputSchema: { scene_id: z.string().uuid(), card_id: sharedCardId, lease_token: leaseTokenSchema }, annotations: readAnnotations }, async ({ scene_id, card_id }) => {
      if (this.sessions.read(scene_id).outcome === 'unknown-id') return result({ outcome: 'unknown-id' })
      const scene = await this.sceneForWindow(scene_id), card = scene.cards.find(c => c.id === card_id)
      return result(card ? { card, lease: this.leases.status(card_id), context: await this.readers.card(card_id), freshness: scene.coverage.intentions } : { outcome: 'unknown-id' })
    })
    catalog.registerTool('get_queue', { description: 'Read ordered decision readiness and each exact source (home, task, request id/kind), per-source readiness and bound response identity. Bounded refresh reconciles already-recorded answers; it never chooses an answer. An unavailable queue is never an empty ready queue. For next card use claim_next_card. Keep lease_token from the previous claim result in tool arguments across turns; never print it in visible chat, card text or URLs. Present it on every later call for that card. Only holder changes renew the 60-minute lease; release_claim returns it to the queue.', inputSchema: { scene_id: z.string().uuid() }, annotations: { ...readAnnotations, readOnlyHint: false, idempotentHint: true, openWorldHint: true } }, async ({ scene_id }) => result(this.sessions.read(scene_id).outcome === 'unknown-id' ? { outcome: 'unknown-id' } : await this.readers.queue().catch(() => ({ outcome: 'queue-source-unavailable', message: 'Queue source read failed' }))))
    catalog.registerTool('get_worker_link_report', { description: 'Read deterministic configured-home worker-link mismatch findings, unknown coverage and auditable backfill proposals. Verify durable task records before acting on a proposal.', inputSchema: {}, annotations: readAnnotations }, async () => result(await this.readers.workerLinkReport()))
    catalog.registerTool('present_view', { description: 'Steer one explicit window using semantic actions only. Include its current revision and a unique command_id. Retry identical input for idempotency. outcome=applied means state only; delivery.stage separately reports accepted/applied-to-state/rendered/foreground-visible/not-visible/not-supported. Only foreground-visible proves observed target visibility, not that the user noticed it. Background focus remains pending until foreground. Provide scene_id or session_code confirmed by the user, or omit both to use their designated tab (ambiguous tabs refuse). User clicks win revision conflicts. Changes presentation only.', inputSchema: commandInput, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } }, async input => this.submitAndWait(input))
    catalog.registerTool('next_queue_item', { description: 'Navigate to the next ordered verified ready decision; future actions stay in their work context. Uses the same browser acknowledgment, revision, expiry and idempotency protocol as present_view. Navigation never approves or dismisses.', inputSchema: { scene_id: z.string().uuid().optional(), session_code: z.string().regex(/^[a-fA-F0-9]{6}$/).optional(), command_id: z.string().min(1).max(128), expected_revision: z.number().int().nonnegative(), ttl_ms: z.number().int().min(500).max(15_000).default(8000) }, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } }, async input => this.submitAndWait({ ...input, action: { type: 'navigate-queue', direction: 'next' } }))
    catalog.registerTool('get_command', { description: 'Read an earlier command outcome without resubmitting or changing the view. Idempotency retained for ten minutes, then unknown-id.', inputSchema: { scene_id: z.string().uuid(), command_id: z.string().max(128) }, annotations: readAnnotations }, async ({ scene_id, command_id }) => result(this.sessions.result(scene_id, command_id)))
    registerDomainReadTools(catalog, this.domainReads, request)
    const operatorCaller = Boolean(request && request.headers['x-tinstar-caller'] === actor && this.operatorLabels.includes(actor))
    this.registerManualStateTools(server, catalog, actor, operatorCaller)
    this.registerEventerTools(catalog, actor, request, publisher)
    catalog.publish()
    return server
  }
  private sceneForWindow(sceneId: string) {
    const filter = this.sessions.read(sceneId).state?.statusFilter?.preset
    return this.readers.scene(false, filter === 'all' || filter === 'custom' ? { history: true } : {})
  }
  private async submitAndWait(request: Omit<Parameters<SceneSessions['enqueue']>[0], 'scene_id'> & { scene_id?: string; session_code?: string }) {
    const selected = this.sessions.resolveCommand(request)
    if (!('scene_id' in selected)) return result(selected)
    const { session_code: _code, ...rest } = request
    const input = { ...rest, scene_id: selected.scene_id }
    const needsQueue = input.action.type === 'navigate-queue' || input.action.type === 'open-queue' && !input.action.cardId
    const queue = needsQueue ? await this.readers.queue().catch(() => ({ outcome: 'queue-source-unavailable' as const, message: 'Queue source read failed' })) : undefined
    const queued = this.sessions.enqueue(input, await this.sceneForWindow(input.scene_id), queue)
    if (queued.outcome !== 'queued') return result(queued)
    for (let i = 0; i < 20; i++) {
      await new Promise(resolve => setTimeout(resolve, 100))
      const current = this.sessions.result(input.scene_id, input.command_id)
      if (current.outcome !== 'queued') return result(current)
    }
    return result(this.sessions.result(input.scene_id, input.command_id))
  }
  async handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const path = (req.url ?? '').split('?')[0]
    const report = path === '/api/reconciliation/worker-links/report'
    const attachments = path === '/api/reconciliation/attachments'
    const comments = path === '/api/reconciliation/comments'
    if (!report && !attachments && !comments && path !== '/api/reconciliation/mcp' && path !== '/api/reconciliation/ui' && path !== '/api/reconciliation/workflow') return false
    const allowlist = currentOriginAllowlist()
    const headers = { ...resolveCorsHeaders({ origin: req.headers.origin, allowlist }), 'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Tinstar-UI, X-Tinstar-Caller, MCP-Protocol-Version', 'Cache-Control': 'no-store' }
    if (!privatePeer(req.socket.remoteAddress) || req.headers.origin && !allowlist.includes(req.headers.origin)) return fail(res, 'FORBIDDEN', 'Unauthorized private interface', { headers })
    if (req.method === 'OPTIONS') { res.writeHead(204, headers); res.end(); return true }
    if (report) {
      if (!authorizeMcpBearer(req, res, this.token, headers)) return true
      if (req.method !== 'GET') return fail(res, 'BAD_REQUEST', 'Read-only endpoint; use GET', { headers, status: 405 })
      return ok(res, await this.readers.workerLinkReport(), { headers })
    }
    if (attachments || comments) {
      const authHeaders = { ...headers, Vary: 'Tailscale-User-Login, Origin' }
      const bearerAuthorized = Boolean(this.token && secretEquals(String(req.headers.authorization ?? ''), `Bearer ${this.token}`))
      const ownerAuthorized = bearerAuthorized ? true : Boolean(await this.readers.authorizePulls?.(req))
      if (!ownerAuthorized) return fail(res, 'FORBIDDEN', 'Signed-in Tin Star authorization required', { headers: authHeaders, status: 401 })
      const auth = bearerAuthorized ? 'server-token' : 'owner-session'
      const address = attachmentClientAddress(req)
      const jira = this.readers.jiraWork
      const query = new URL(req.url ?? '/', 'http://local').searchParams
      const rawCardId = query.get('card_id') ?? ''
      const card = (jira?.cardIdSchema ?? jiraWorkIdSchema).safeParse(rawCardId).success
        ? rawCardId
        : (rawCardId ? 'invalid' : 'none')
      const rawAttachmentId = query.get('attachment_id')
      const attachment = rawAttachmentId === null || rawAttachmentId === ''
        ? 'list'
        : (/^[1-9]\d*$/.test(rawAttachmentId) ? rawAttachmentId : 'invalid')
      let outcome: 'served' | 'not found' | 'too large' | 'refused' | 'failed' = 'failed'
      try {
        if (req.method !== 'GET') {
          outcome = 'refused'
          return fail(res, 'BAD_REQUEST', 'Read-only endpoint; use GET', { headers: authHeaders, status: 405 })
        }
        if (!jira) {
          outcome = 'failed'
          return fail(res, 'BACKEND_UNAVAILABLE', `Jira work ${comments ? 'comments' : 'attachments'} unavailable`, { headers: authHeaders, status: 503 })
        }
        if (!jira.cardIdSchema.safeParse(rawCardId).success) {
          outcome = 'refused'
          return fail(res, 'BAD_REQUEST', 'Valid Jira card_id is required', { headers: authHeaders })
        }
        try {
          if (comments) {
            // Same fields and redaction as get_work, so a comment's text fingerprint matches.
            const history = await jira.allNotes(rawCardId)
            outcome = 'served'
            return ok(res, jiraWorkReadback({
              comments: history.comments.map(({ updated_at: _updated, ...comment }) => comment),
              total: history.total, complete: history.complete, reason: history.reason ?? null,
            }), { headers: authHeaders })
          }
          if (!rawAttachmentId) {
            const list = jiraWorkReadback(await jira.listAttachments(rawCardId))
            outcome = 'served'
            return ok(res, { card_id: rawCardId, attachments: list }, { headers: authHeaders })
          }
          if (!/^[1-9]\d*$/.test(rawAttachmentId)) {
            outcome = 'refused'
            return fail(res, 'BAD_REQUEST', 'Valid attachment_id is required', { headers: authHeaders })
          }
          const maxParam = query.get('max_bytes')
          let maxBytes = jiraAttachmentMaxBytes
          if (maxParam !== null) {
            const parsedMax = Number(maxParam)
            if (!Number.isInteger(parsedMax) || parsedMax < 1) {
              outcome = 'refused'
              return fail(res, 'BAD_REQUEST', 'max_bytes must be a positive integer', { headers: authHeaders })
            }
            maxBytes = Math.min(parsedMax, jiraAttachmentMaxBytes)
          }
          const { attachment: meta, content } = await jira.readAttachmentContent(rawCardId, rawAttachmentId, maxBytes)
          const activeContent = new Set(['text/html', 'application/xhtml+xml', 'image/svg+xml', 'application/javascript', 'text/javascript'])
          const printable = (value: string) => value.replace(/[^ -~]/g, '_')
          const contentType = activeContent.has(meta.mime_type.toLowerCase().split(';')[0]!.trim())
            ? 'application/octet-stream'
            : printable(meta.mime_type)
          const safeName = printable(jiraWorkReadback(meta.filename)).replace(/["\\\r\n]/g, '_')
          res.writeHead(200, {
            ...authHeaders,
            'Content-Type': contentType,
            'Content-Length': String(content.byteLength),
            'Content-Disposition': `attachment; filename="${safeName}"`,
            'X-Content-Type-Options': 'nosniff',
            'Content-Security-Policy': "default-src 'none'; sandbox",
            'X-Attachment-Id': printable(meta.id),
            'X-Attachment-Name': safeName,
            'X-Attachment-Size': String(meta.size),
            ...(meta.created_at ? { 'X-Attachment-Created-At': printable(meta.created_at) } : {}),
          })
          res.end(content)
          outcome = 'served'
          return true
        } catch (error) {
          if (error instanceof JiraAttachmentNotFoundError) {
            outcome = 'not found'
            return fail(res, 'NOT_FOUND', error.message, { headers: authHeaders })
          }
          if (error instanceof JiraAttachmentTooLargeError) {
            outcome = 'too large'
            return fail(res, 'BAD_REQUEST', error.message, { headers: authHeaders, status: 413 })
          }
          if (error instanceof JiraWorkInputError) {
            outcome = 'refused'
            return fail(res, 'BAD_REQUEST', error.message, { headers: authHeaders })
          }
          const status = typeof (error as { status?: unknown })?.status === 'number' ? (error as { status: number }).status : 0
          if (status === 401 || status === 403) {
            outcome = 'refused'
            return fail(res, 'FORBIDDEN', `Jira ${comments ? 'comment' : 'attachment'} access denied`, { headers: authHeaders, status: 403 })
          }
          if (status === 404) {
            outcome = 'not found'
            return fail(res, 'NOT_FOUND', comments ? 'Card not found' : 'Attachment not found', { headers: authHeaders })
          }
          outcome = 'failed'
          return fail(res, 'BACKEND_UNAVAILABLE', `Jira ${comments ? 'comment' : 'attachment'} read unavailable`, { headers: authHeaders, status: 502 })
        }
      } finally {
        try {
          if (comments) log.info('reconciliation.comments', 'comments_read', { card, address, auth, result: outcome })
          else log.info('reconciliation.attachments', 'attachment_read', { card, attachment, address, auth, result: outcome })
        } catch {
          // Best-effort audit log must never alter the HTTP response.
        }
      }
    }
    if (req.method !== 'POST') return fail(res, 'BAD_REQUEST', 'Use POST', { headers, status: 405 })
    if (path.endsWith('/mcp')) {
      if (!authorizeMcpBearer(req, res, this.token, headers)) return true
      let parsed: unknown
      // Allow 16 MiB on the MCP route so a 10 MiB decoded base64 attachment (~13.33 MiB)
      // plus JSON-RPC framing fits, while keeping /api/reconciliation/workflow at 2 MiB.
      try { parsed = await body(req, 16 * 1024 * 1024) } catch { return fail(res, 'BAD_REQUEST', 'Invalid bounded JSON request', { headers }) }
      // Installation-token holders supply labels for attribution and catalog selection.
      // Honor owner-chatgpt only when the request carries a valid owner grant proof.
      const forwarded = callerLabel.safeParse(req.headers['x-tinstar-caller'])
      const actor = forwarded.success && (forwarded.data !== ownerCallerActor || await authorizePrReadGrant(req, this.root))
        ? forwarded.data
        : mcpDefaultActor
      const mate = forwarded.success && this.mateLabels.includes(actor)
      const jira = this.readers.jiraWork
      if (mate && !jira && !this.manualState && !this.eventer) return fail(res, 'CONFIG_UNAVAILABLE', 'Tin Star mate work tools require a configured work project', { headers })
      // Resolve on every request so key rotation revokes discovery and use together in either catalog.
      const publisher = this.eventer?.config.publish?.enabled
        ? await resolveEventerCaller(req, actor, { root: this.root })
        : undefined
      const server = mate ? this.createMateServer(actor, jira, req, publisher) : this.createServer(actor, req, publisher)
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
      for (const [key, value] of Object.entries(headers)) res.setHeader(key, value)
      res.on('close', () => { void transport.close(); void server.close() })
      await server.connect(transport)
      await transport.handleRequest(req, res, parsed)
      return true
    }
    // A custom header forces a browser preflight, preventing cross-site form
    // registration; this uses the app's existing local/desktop origin authority.
    if (req.headers['x-tinstar-ui'] !== '1') return fail(res, 'FORBIDDEN', 'UI handshake required', { headers })
    if (path === '/api/reconciliation/workflow') {
      try {
        const request = z.object({ operation: z.enum(['search', 'get', 'start', 'update', 'rules', 'lease', 'release-lease']), input: z.unknown().optional() }).strict().parse(await body(req))
        if (request.operation === 'lease' || request.operation === 'release-lease') {
          const input = z.object({ card_id: cardIdSchema, generation: z.number().int().nonnegative().optional(), reason: z.string().trim().min(1).max(1000).optional() }).strict().parse(request.input)
          const canRelease = !!await this.readers.authorizePulls?.(req)
          if (request.operation === 'lease') return ok(res, { lease: this.leases.status(input.card_id), can_release: canRelease }, { headers })
          if (!canRelease) return fail(res, 'FORBIDDEN', 'Authorized owner required to release a card lease', { headers })
          if (input.generation === undefined || !input.reason) return fail(res, 'BAD_REQUEST', 'Current lease generation and release reason required', { headers })
          return ok(res, await this.leases.ownerRelease(input.card_id, input.generation, input.reason), { headers })
        }
        if (request.operation === 'rules') return ok(res, workflowRules, { headers })
        if (request.operation === 'search') return ok(res, await this.readers.searchWork?.(searchWorkSchema.parse(request.input), false), { headers })
        if (request.operation === 'get') return ok(res, await this.readers.getWork?.(getWorkSchema.parse(request.input)), { headers })
        if (request.operation === 'update') return ok(res, await this.readers.updateWork?.(updateWorkSchema.parse(request.input), uiCallerActor), { headers })
        return ok(res, await this.readers.startWork?.(startWorkSchema.parse(request.input), uiCallerActor), { headers })
      } catch { return fail(res, 'BAD_REQUEST', 'Invalid workflow request; use the shared workflow operation schema', { headers }) }
    }
    try {
      const parsed = z.discriminatedUnion('type', [
        z.object({ type: z.literal('register'), state: stateSchema, rendered_scene: renderedSchema.optional() }).strict(),
        z.object({ type: z.literal('sync'), scene_id: z.string().uuid(), key: z.string().max(128), state: stateSchema, acknowledgments: z.array(ackSchema).max(32), rendered_scene: renderedSchema.optional() }).strict(),
        z.object({ type: z.literal('designate'), scene_id: z.string().uuid(), key: z.string().max(128) }).strict(),
        z.object({ type: z.literal('disconnect'), scene_id: z.string().uuid(), key: z.string().max(128) }).strict(),
      ]).parse(await body(req, 16 * 1024 * 1024))
      if (parsed.type === 'register') return ok(res, this.sessions.register(parsed.state, parsed.rendered_scene), { headers })
      if (!this.sessions.authorized(parsed.scene_id, parsed.key)) return fail(res, 'FORBIDDEN', 'unauthorized', { headers })
      if (parsed.type === 'designate') { this.sessions.designate(parsed.scene_id); return ok(res, { designated: true }, { headers }) }
      if (parsed.type === 'disconnect') { this.sessions.disconnect(parsed.scene_id); return ok(res, { outcome: 'disconnected' }, { headers }) }
      return ok(res, { commands: this.sessions.sync(parsed.scene_id, parsed.state, parsed.acknowledgments as CommandResult[], parsed.rendered_scene), designated: this.sessions.read(parsed.scene_id).designated }, { headers })
    } catch { return fail(res, 'BAD_REQUEST', 'Invalid UI presentation request', { headers }) }
  }
}
