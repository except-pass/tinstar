import { reviewQueueMetadata } from './reviewQueueMeta'
import { commitRegistry, discoverInitiatives, type RegistryPatch } from './reportRegistry'
import { inventoryProblem, projectReport, readRegistry, registryPath, ReportUnavailable, type InventoryIssue, type ReportInventory } from './executiveReport'
import type { ExecutiveReport } from '../../shared/executiveReport'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { InspectorReader, type InspectorContractReader } from '../inspector/reader'
import { requestsProof } from '../../shared/ownerReservation'
import { ownerDecision } from '../../shared/ownerDecision'
import { checkInCalendarDate, checkInTime, effectiveCheckIn } from '../../shared/checkIn'
import { pullUrlPattern, releasePull } from '../../shared/pullIdentity'
import type { HierarchyRef } from '../../shared/designContext'
import { waitLine } from '../../shared/waitingForPolicy'
import { jiraProjectCardIdSchema } from '../../shared/workIdentity'
import { ACQUIRE_TIMEOUT_MS, acquireLock, acquireOrderedLock, LockTimeoutError } from '../infra/lock'
import { log } from '../logger'
import type { JiraWorkConfig } from './config'
import { adfText, decodeProperty, isWriteRejection, JiraAttachmentPreflightError, JiraClient, JiraMappingError, jiraPropertyKey, jiraTransitionBody, JiraWriteError, jiraText, type JiraSection } from './jira'
import { CachedObservation, retainMissing } from './observation'
import { mergePublication } from './ownerRequestEvidence'
import { FIRST_MATE_TASKS, readWorkerLinks, type WorkerLinks } from './workerLinks'
import { record } from './values'
import {
  checkJiraTransition, decisionHeadingPattern, normalizedDecisionLines, decisionTrailingBlankLines, editJiraDecisions, extractDecisionRecommendation, formatJiraDecisions,
  hasLeadingDecisionFormatChars, isOwnerReviewActor, leadingDecisionFormatChars, jiraAttachmentMaxBytes, tinsnipsMediaMaxBytes, jiraTransitionDestination, jiraTransitions, jiraWaitSchema,
  jiraWorkIdentity, JiraWorkInputError, ownerOnlyAcceptRefusal, planDecisionOpenMarkerRepair, readJiraDecisions, unmonitoredEventWaitNotice, validateEventBlockerEditInput, verifyDecisionOpenMarkerRepair,
  type AnswerDecisionToolInput, type JiraAttach, type JiraCreate, type JiraEdit, type JiraExternalBlocker, type JiraLink, type JiraTransition,
  ownerReservationSchema, reserveForOwnerSchema, type OwnerReservation, type JiraWaitManualException, type ReturnToMateInput,
} from './jiraWorkRules'
import { CreationReceipts, type AttachmentReceiptState, type DecisionToolReceiptState } from './workflowReceipts'
import { tswKey, tswProjectId } from './tswSnapshot'
import { scopeMatches, type WorkCard, type WorkData } from './workReader'
import { jiraWorkReadback } from './workReadback'
import type { WorkScope } from './notion'
import { parseWaitCondition, sameWaitComparison, type JiraEventWait } from './waitProtocol'
import { followOnActor, followOnHistoryType, followOnProperty, followOnReceipt, type FollowOnQueueResult, type FollowOnReceipt, type JiraPrerequisite } from './jiraFollowOn'
import type { CardWaitBlocker, CardWaitIntent, CardWaitWriteResult, PreWaitCardSnapshot } from '../eventer/types'

const ownerReservationsProperty = 'tinstar.work.owner-reservations'
const createProperty = 'tinstar.work.create'
const jiraCommentMaxChars = 32_767
const workCardProperties = [jiraPropertyKey(FIRST_MATE_TASKS), jiraPropertyKey('Delegated To'), jiraPropertyKey('Last touched by')] as const
const readWorkCardProperty = (raw: Record<string, any>, name: string, fallback: string | null) => {
  const stored = raw.properties?.[jiraPropertyKey(name)]
  if (stored === undefined) return { value: fallback, invalid: false }
  const entry = record(stored)
  if (entry.type !== 'rich_text' || typeof entry.value !== 'string') return { value: fallback, invalid: true }
  return { value: entry.value, invalid: false }
}
const readCardWorkerLinks = (raw: Record<string, any>): { value: string; workerLinks: WorkerLinks } => {
  const { value, invalid } = readWorkCardProperty(raw, FIRST_MATE_TASKS, '')
  if (invalid) return { value: '', workerLinks: { status: 'invalid', reason: `Invalid Jira metadata for ${FIRST_MATE_TASKS}` } }
  const text = value ?? ''
  return {
    value: text,
    workerLinks: readWorkerLinks({ type: 'rich_text', rich_text: text ? (text.match(/[\s\S]{1,2000}/g) ?? []).map(plain_text => ({ plain_text })) : [] }),
  }
}
const digest = (text: string | Uint8Array) => createHash('sha256').update(text).digest('hex')
const attachmentMimeTypes: Record<string, string> = {
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
}
const attachmentMimeType = (filename: string) => {
  const dot = filename.lastIndexOf('.')
  return dot >= 0 ? attachmentMimeTypes[filename.slice(dot).toLowerCase()] ?? 'application/octet-stream' : 'application/octet-stream'
}
function decodeAttachmentBase64(content: string, maxBytes = jiraAttachmentMaxBytes): Buffer {
  const cleaned = content.includes('\r') || content.includes('\n') ? content.replace(/[\r\n]/g, '') : content
  if (!cleaned || cleaned.length % 4 !== 0) {
    throw new JiraWorkInputError('Attachment content must be valid non-empty base64')
  }
  const padding = cleaned.endsWith('==') ? 2 : cleaned.endsWith('=') ? 1 : 0
  const expectedBytes = (cleaned.length / 4) * 3 - padding
  if (expectedBytes <= 0) {
    throw new JiraWorkInputError('Attachment content must be non-empty')
  }
  if (expectedBytes > maxBytes) {
    throw new JiraWorkInputError(`Attachment exceeds the ${maxBytes / (1024 * 1024)} MiB decoded size limit (${expectedBytes} bytes)`)
  }
  if (/[^A-Za-z0-9+/]/.test(cleaned.slice(0, cleaned.length - padding))) {
    throw new JiraWorkInputError('Attachment content must be valid non-empty base64')
  }
  const tail = cleaned.slice(-4)
  if (Buffer.from(tail, 'base64').toString('base64') !== tail) {
    throw new JiraWorkInputError('Attachment content must be valid base64')
  }
  const decoded = Buffer.from(cleaned, 'base64')
  if (decoded.length !== expectedBytes) {
    throw new JiraWorkInputError('Attachment content must be valid base64')
  }
  return decoded
}
const accessDenied = (error: unknown) => error instanceof JiraWriteError && (error.status === 401 || error.status === 403)
const nonempty = (value: unknown): value is string => typeof value === 'string' && !!value.trim()
const calendarDate = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value
const isoOffsetDateTime = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/.test(value) &&
  Number.isFinite(checkInTime(value))
const nativeId = (id: unknown): id is string => typeof id === 'string' && /^[1-9]\d*$/.test(id)
const property = (id: string | null, type: string, value: unknown) => ({ id, type, value, hasMore: false })
const reviewStatus = 'Ready for Review'
const decisionHistoryWarning = 'Verify the recorded answers and continuation in Jira. Decision history could not be confirmed.'
export const tswReviewer = 'William Gathright'
type MergeInstruction = NonNullable<ReturnType<typeof mergePublication>> & { comment: string; createdAt: number; coordinator: boolean }
export const newerMergeInstruction = (candidate: MergeInstruction, current?: MergeInstruction) =>
  !current || candidate.createdAt > current.createdAt ||
  candidate.createdAt === current.createdAt && BigInt(candidate.comment) > BigInt(current.comment)
export function latestMergeInstruction(instructions: MergeInstruction[]) {
  const coordinatorHeads = new Set(instructions.filter(note => note.coordinator && note.head)
    .map(note => JSON.stringify([note.id, note.head])))
  let latest: MergeInstruction | undefined
  for (const note of instructions) {
    if (!note.coordinator && note.head && coordinatorHeads.has(JSON.stringify([note.id, note.head]))) continue
    if (newerMergeInstruction(note, latest)) latest = note
  }
  return latest
}
type OwnerIssue = {
  id: string; key: string; url: string
  decisions: Array<{ id: string; question: string }>
  reviewAssigned: boolean
  merges: MergeInstruction[]
  notesUnavailable?: boolean
  reviewAfter?: number
  readComments?: Set<string>
  warning?: string
}
type ReviewChange = { fieldId?: string; field?: string; fromString?: string; toString?: string; from?: string; to?: string }

function text(value: unknown, unsupported: true | 'omit' = true) {
  if (typeof value === 'string') return value
  return adfText(value, unsupported)
}
function decisionText(value: unknown, display = false) {
  return typeof value === 'string' ? value : adfText(value, true, display, true)
}
function displayDecisions(document: unknown, canonical = decisionText(document)) {
  const items = readJiraDecisions(canonical)
  const display = decisionText(document, true)
  if (display !== canonical) {
    try {
      const expanded = readJiraDecisions(display)
      if (expanded.length === items.length && expanded.every((item, index) => {
        const original = items[index]!
        return item.id === original.id && item.options?.length === original.options?.length &&
          (item.answer === undefined) === (original.answer === undefined)
      })) return { text: display, items: expanded }
    } catch (error) {
      if (!(error instanceof JiraWorkInputError)) throw error
    }
  }
  return { text: canonical, items }
}
class JiraWorkUnconfirmed extends Error {}
export class JiraStartWriteUnconfirmed extends JiraWorkUnconfirmed {
  constructor(readonly card: WorkCard) { super('Jira did not confirm the dispatched Start write') }
}
class JiraWorkIssueUnavailable extends JiraWorkInputError {}
class JiraCreateContradiction extends JiraWorkUnconfirmed {}
class JiraAuditRejected extends JiraWorkUnconfirmed {}
const decisionWriteNotApplied = (error: unknown): boolean => {
  if (isWriteRejection(error)) return true
  if (error instanceof AggregateError) return error.errors.length > 0 && error.errors.every(decisionWriteNotApplied)
  const code = (error as { code?: string } | null)?.code ?? ''
  return ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT'].includes(code) ||
    (error instanceof Error && error.cause !== undefined && decisionWriteNotApplied(error.cause))
}
type Link = { id: string; type_id: string; type: string; label: string; direction: 'inward' | 'outward'; target_key: string; target_id: string }
export type TendLink = Link & { target_status?: string | null }
function issueLinkEntries(value: unknown): Array<{ link: Link; targetStatus: string | null }> {
  if (!Array.isArray(value)) return []
  return value.flatMap(raw => {
    const direction = raw?.inwardIssue ? 'inward' : 'outward'
    const target = raw?.[direction + 'Issue']
    if (!nativeId(raw?.id) || !nativeId(raw.type?.id) || !nativeId(target?.id) || typeof target.key !== 'string') return []
    const link: Link = { id: raw.id, type_id: raw.type.id, type: raw.type.name, label: raw.type[direction], direction, target_key: target.key, target_id: target.id }
    const targetStatus = typeof target.fields?.status?.name === 'string' && target.fields.status.name.trim()
      ? target.fields.status.name.trim()
      : null
    return [{ link, targetStatus }]
  })
}
function issueLinks(value: unknown): Link[] {
  return issueLinkEntries(value).map(entry => entry.link)
}
function tendIssueLinks(value: unknown): TendLink[] {
  return issueLinkEntries(value).map(({ link, targetStatus }) => targetStatus ? { ...link, target_status: targetStatus } : link)
}
type Issue = {
  initiative?: HierarchyRef; epic?: HierarchyRef
  id: string; issue_id: string; key: string; url: string; project_id: string; projectName?: string | null; issue_type: string; status: string; name: string;
  description: string; instructionText: string; owner: string | null; decisions: string; decisionDocument: any; updated_at: string; due_date: string | null; next_check_in_at: string | null; labels?: string[]; links: Link[];
  blockerConditionText: string;
  malformedBlockerFields?: boolean;
  firstMateTasks?: ReturnType<typeof readCardWorkerLinks>;
  delegatedTo?: ReturnType<typeof readWorkCardProperty>;
  lastTouchedBy?: string | null;
  decisionSummary: { open: string[]; answered: string[]; error: string | null };
  assignee: string | null; assignee_id: string | null;
  externalBlocker: { type: string | null; target: string; unblocks_when: string };
  followOn?: FollowOnReceipt;
  owner_reservations?: OwnerReservation[];
}
type BlockerFields = Pick<Issue, 'externalBlocker' | 'blockerConditionText'>
const validExternalBlocker = ({ externalBlocker, blockerConditionText }: BlockerFields) =>
  (externalBlocker.type === 'Actor' || externalBlocker.type === 'Event') && /^\S+$/.test(externalBlocker.target) && !!blockerConditionText.trim()

type Attempt = {
  marker: string
  dispatched: boolean
  staged: boolean
  stage: (write: () => Promise<unknown>) => Promise<void>
  destination?: string
  history?: JiraHistoryCursor
  dispatch: (destination?: string, history?: JiraHistoryCursor, waitChangeReason?: string) => Promise<void>
  write: (path: string, method: 'PUT' | 'POST', body: unknown) => Promise<void>
  confirm: (card: Issue, warning?: string | false) => Promise<ReturnType<JiraWork['saved']> & { message?: string }>
}
type WriteInput = JiraCreate | JiraEdit | JiraTransition | JiraLink | { card_id?: string; operation_id: string }
export interface TendIssue {
  unsupportedReason: string | null
  cardId: string
  issueId: string
  key: string
  url: string
  projectId: string
  projectKey: string
  issueTypeId: string
  issueType: string
  status: string
  summary: string
  owner: string | null
  assignee: string | null
  assigneeId: string | null
  description: string
  instructionText: string
  externalBlocker: { type: string | null; target: string; unblocks_when: string }
  externalPresent: boolean
  dueDate: string | null
  nextCheckInAt: string | null
  labels: string[]
  flagged: boolean | null
  parent: { id: string; key: string; projectId: string | null; issueTypeId: string | null; issueTypeName: string | null; status: string | null } | null
  links: TendLink[]
  decisionSummary: { open: string[]; answered: string[]; error: string | null }
  prUrls: string[]
  waitGeneration?: string
}
function extractPullUrls(texts: readonly string[]): string[] {
  const urls = new Set<string>()
  for (const source of texts) {
    for (const match of source.match(pullUrlPattern) ?? []) {
      const pull = releasePull(match)
      if (pull) urls.add(pull.url)
    }
  }
  return [...urls]
}
export class JiraAttachmentNotFoundError extends Error {}
export class JiraAttachmentTooLargeError extends Error {}
export interface JiraAttachmentSummary {
  id: string
  filename: string
  mime_type: string
  size: number
  created_at: string | null
  author: string | null
  /** The Jira account. A person can change the display name in author. */
  author_id?: string
}
export type JiraWorkCard = ReturnType<JiraWork['view']>
export type JiraHistoryCursor = { total: number; last: string | null }
export type JiraTrackedChange = { field: 'status' | 'assignee' | 'owner'; from: string | null; to: string | null; byService: boolean; occurredAt: number | null; entryId: string; followOnOperationId?: string }
const isFollowOnQueue = (change: JiraTrackedChange, receipt: FollowOnReceipt) =>
  change.field === 'status' && change.byService && change.from === 'To Do' && change.to === 'Queued' &&
  change.followOnOperationId === receipt.operation_id
const followOnQueueCycle = (changes: JiraTrackedChange[], receipt: FollowOnReceipt) => {
  const cycle = changes.filter(change => change.field !== 'assignee')
  return cycle.length === 1 && isFollowOnQueue(cycle[0]!, receipt) ? cycle[0] : undefined
}
const coordinatorReviewNote = (body: string) => /^Operation: tsw-[a-f0-9]{64}-edit-review(?:-(?:attempt-\d+|retry-1))*$/m.test(body)
type BeforeWrite = (current: JiraWorkCard, decisions: string, stagedWait?: boolean) => void | Promise<void>
type TransitionOffer = { name?: unknown; to?: { name?: unknown }; isAvailable?: boolean; id?: unknown }
type FollowOnCandidate = { id: string; key: string; operationId?: string }
const followOnBasis = (issue: Issue) => ({
  status: issue.status, key: issue.key, issueType: issue.issue_type, owner: issue.owner, assignee: issue.assignee_id,
  name: issue.name, description: issue.instructionText, decisions: issue.decisions, blocker: issue.externalBlocker,
  malformedBlocker: issue.malformedBlockerFields,
})

function offeredTransition(offers: TransitionOffer[] | undefined, verb: JiraTransition['verb'], to: string, preferred?: { id?: string; name?: string }) {
  const candidates = offers?.filter(candidate => {
    if (preferred && candidate.name === 'Accept Final') return false
    const matches = preferred?.id ? candidate.id === preferred.id : candidate.name === (preferred?.name ?? verb)
    return matches && candidate.to?.name === to && candidate.isAvailable !== false
  })
  return candidates?.length === 1 && nativeId(candidates[0]?.id) ? candidates[0].id : null
}

export type JiraRemoval = { projectPrefix: string } | { cardId: string }

/** Native Jira work records share Tin Star's MCP and Jira transport. This
 * adapter only calls issue APIs and has no dispatch or Jira admin capability. */
// A caller label or JSON argument cannot supply this in-process authorization.
export const tinsnipsOwnerGrant = Symbol('tinsnips-owner')
/** Lets the test copy move its own listed cards, and only while their title starts with TEST CARD. */
export const tinsnipsTestGrant = Symbol('tinsnips-test')

export const jiraCreateRejected = Symbol('jiraCreateRejected')

export class JiraWork extends JiraClient {
  private readonly receipts: CreationReceipts
  private readonly site: string
  readonly cardIdSchema: z.ZodType<string>
  private readonly blockerErrors = new WeakMap<WorkCard, string>()
  private readonly startFailures = new WeakMap<WorkCard, { reason: string; mayHaveMutated: boolean; code?: string }>()
  private readonly confirmed = new Map<string, { card: WorkCard; until: number }>()
  accessRevision = 0
  issueEvictionRevision = 0
  onObservationChanged?: (removed?: JiraRemoval) => void
  private onWaitChanged?: (event: { cardId: string; reason: string }) => void
  requireWaitRegistration = false

  setWaitChangeListener(listener: ((event: { cardId: string; reason: string }) => void) | undefined) {
    this.onWaitChanged = listener
  }
  private readonly issueEvictions = new Map<string, { revision: number; readmitted: boolean }>()
  private readonly scoped = new Map<string, { scope: WorkScope; observation: CachedObservation<WorkData> }>()
  private reviewHistoryCursor?: string
  private ownerDecisionHistoryOffset = 0
  readonly ownerRequests = new CachedObservation(() => this.readOwnerRequests(), 20_000, 60_000,
    'Jira owner requests unavailable; retained records require verification.', Date.now, (previous: OwnerIssue[], current: OwnerIssue[]) =>
      retainMissing(previous.filter(issue => !this.issueEvictions.has(issue.id)), current, issue => issue.id), (previous, current) => {
    const known = new Map(previous?.map(issue => [issue.id, issue]))
    return current.map(issue => {
      if (!issue.notesUnavailable) return issue
      const retained = (known.get(issue.id)?.merges ?? []).filter(merge =>
        merge.createdAt > (issue.reviewAfter ?? -Infinity) && !issue.readComments?.has(merge.comment))
      return { ...issue, merges: [...issue.merges, ...retained] }
    })
  })
  constructor(private readonly config: JiraWorkConfig, private readonly root: string, fetcher?: (input: string, init?: RequestInit) => Promise<Response>, private readonly onAccessDenied?: () => void,
    private readonly hasLiveWorker?: (cardId: string) => Promise<boolean>, private readonly onIssueEvicted?: () => void) {
    super(`https://api.atlassian.com/ex/jira/${config.cloudId}`, `Bearer ${config.token}`, fetcher)
    const { owner, decisions, blockerType, blockerTarget, blockerCondition, nextCheckInAt } = config.fields
    this.fieldNames.set(owner, 'Owner').set(decisions, 'Decision Questions').set(blockerType, 'Blocker Type')
      .set(blockerTarget, 'Blocker Target').set(blockerCondition, 'Blocker Condition')
    if (nextCheckInAt) this.fieldNames.set(nextCheckInAt, 'Next check-in')
    this.site = new URL(config.url).hostname
    this.cardIdSchema = jiraProjectCardIdSchema(this.site, this.config.projectId)
    this.receipts = new CreationReceipts(root)
  }

  protected override async response(path: string, init?: RequestInit,
    fetcher?: (input: string, init?: RequestInit) => Promise<Response>, timeoutMs?: number) {
    const revision = this.accessRevision
    try { return await super.response(path, init, fetcher, timeoutMs) }
    catch (error) {
      if (error instanceof JiraWriteError && error.status === 401 && revision === this.accessRevision) this.discardObservations()
      throw error
    }
  }

  protected override async request(path: string, method = 'GET', body?: unknown, signal?: AbortSignal,
    fetcher?: (input: string, init?: RequestInit) => Promise<Response>, optionalDecisionIssueId?: string, evictionRecheck = false) {
    const revision = this.accessRevision
    try { return await super.request(path, method, body, signal, fetcher) }
    catch (error) {
      if (optionalDecisionIssueId && error instanceof JiraWriteError && error.status === 403) {
        try {
          await this.checkProject(optionalDecisionIssueId, signal, undefined, true)
        } catch (scopeError) {
          if (accessDenied(scopeError) || scopeError instanceof JiraWorkIssueUnavailable) throw scopeError
        }
        throw new Error('Jira did not grant access to this Decision history', { cause: error })
      }
      if ((method === 'GET' && path.startsWith('issue/') || path === 'search/jql') &&
        error instanceof JiraWriteError && error.status === 403 && revision === this.accessRevision) {
        const browse = evictionRecheck &&
          await this.projectPermissions(['BROWSE_PROJECTS'], signal).then(permissions => permissions?.BROWSE_PROJECTS?.havePermission === true, () => false)
        if (!browse && revision === this.accessRevision) this.discardObservations()
      }
      throw error
    }
  }

  get hasNextCheckInAt() { return !!this.config.fields.nextCheckInAt }
  get projectId() { return this.config.projectId }
  get cloudId() { return this.config.cloudId }
  get jiraSite() { return this.config.url }
  get epicIssueTypeId() { return this.config.issueTypes.Epic }
  get blocksLinkTypeId() { return this.config.blocksLinkTypeId }

  private qualified(id: string) { return `jira:${this.site}:${this.config.projectId}:${id}` }

  private boardFields() {
    const { owner, blockerType, blockerTarget, blockerCondition, decisions, nextCheckInAt } = this.config.fields
    return ['project', 'issuetype', 'summary', 'status', 'updated', 'duedate', 'labels', owner, blockerType, blockerTarget, blockerCondition, decisions,
      ...(nextCheckInAt ? [nextCheckInAt] : [])]
  }

  private boardFieldsFrom(raw: Record<string, any>, boardOnly = false, allowMissingOwner = false) {
    const fields = raw.fields, { owner, blockerType, blockerTarget, blockerCondition, decisions, nextCheckInAt } = this.config.fields
    const rawNextCheckInAt = nextCheckInAt && fields[nextCheckInAt] != null && fields[nextCheckInAt] !== '' ? fields[nextCheckInAt] : null
    if (!nativeId(raw.id) || !nonempty(raw.key) || !/^[A-Z][A-Z0-9_]*-[1-9]\d*$/.test(raw.key) ||
      fields?.project?.id !== this.config.projectId || !nativeId(fields.issuetype?.id) ||
      !nonempty(fields.summary) || !nonempty(fields.status?.name) || !nonempty(fields.updated) ||
      !calendarDate(fields.updated.slice(0, 10)) || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/.test(fields.updated) ||
      !Number.isFinite(Date.parse(fields.updated)) ||
      (fields.duedate !== null && !calendarDate(fields.duedate)) ||
      (rawNextCheckInAt !== null && !isoOffsetDateTime(rawNextCheckInAt)) ||
      (fields[owner] !== null && !(allowMissingOwner && fields[owner] === undefined) && !nonempty(fields[owner]?.value))) {
      throw new Error('Incomplete Jira work issue')
    }
    let decisionSummary: { open: string[]; answered: string[]; error: string | null }
    if (!Object.hasOwn(fields, decisions)) {
      decisionSummary = { open: [], answered: [], error: 'unavailable' }
    } else {
      try {
        const items = readJiraDecisions(text(fields[decisions]))
        const open = items.filter(item => item.answer === undefined).map(item => item.id)
        const answered = items.length > 0 && open.length === 0 ? items.map(item => item.id) : []
        decisionSummary = { open, answered, error: null }
      } catch {
        decisionSummary = { open: [], answered: [], error: 'unreadable' }
      }
    }
    const firstMateTasks = readCardWorkerLinks(raw)
    const delegatedTo = readWorkCardProperty(raw, 'Delegated To', '')
    const lastTouchedBy = readWorkCardProperty(raw, 'Last touched by', null).value
    const labels = Array.isArray(fields.labels)
      ? fields.labels.filter((label: unknown): label is string => typeof label === 'string')
      : []
    const projectName = nonempty(fields?.project?.name)
      ? fields.project.name.trim()
      : nonempty(fields?.project?.key) ? fields.project.key.trim() : null
    const card = { issue_id: raw.id, key: raw.key, projectName, name: fields.summary as string, status: fields.status.name as string, updated_at: fields.updated as string,
      owner: fields[owner]?.value as string ?? null, due_date: fields.duedate as string | null, next_check_in_at: rawNextCheckInAt as string | null, labels,
      decisionSummary, decisionDocument: fields[decisions],
      firstMateTasks, delegatedTo, lastTouchedBy }
    try {
      if ((fields[blockerType] !== null && !['Actor', 'Event'].includes(fields[blockerType]?.value)) ||
        (fields[blockerTarget] !== null && typeof fields[blockerTarget] !== 'string') ||
        (fields[blockerCondition] !== null && typeof fields[blockerCondition] !== 'string' && fields[blockerCondition]?.type !== 'doc')) {
        throw new Error('Incomplete Jira work issue')
      }
      return { ...card, blockerConditionText: text(fields[blockerCondition], 'omit'),
        externalBlocker: { type: fields[blockerType]?.value as string ?? null, target: text(fields[blockerTarget]), unblocks_when: text(fields[blockerCondition]) } }
    } catch (error) {
      if (!boardOnly) throw error
      return { ...card, blockerConditionText: '', externalBlocker: { type: null, target: '', unblocks_when: '' }, malformedBlockerFields: true }
    }
  }

  private async projectCard(issue: Pick<Issue, 'issue_id' | 'key' | 'projectName' | 'name' | 'status' | 'updated_at' | 'owner' | 'due_date' | 'next_check_in_at' | 'labels' | 'externalBlocker' | 'blockerConditionText' | 'decisionSummary' | 'decisionDocument' | 'malformedBlockerFields' | 'firstMateTasks' | 'delegatedTo' | 'lastTouchedBy'>, signal = AbortSignal.timeout(12_000), includeDecisions = true) {
    const { status, due_date, next_check_in_at, externalBlocker, decisionSummary } = issue
    const checkInValue = effectiveCheckIn(next_check_in_at, due_date)
    const checkInField = next_check_in_at ? this.config.fields.nextCheckInAt! : 'duedate'
    const { type, target, unblocks_when } = jiraWorkReadback(externalBlocker)
    const valid = validExternalBlocker(issue)
    const blockerError = issue.malformedBlockerFields ? 'Incomplete or malformed external blocker fields'
      : this.externalPresent(issue) && !valid ? 'Correct the external blocker type, identifier and unblock condition' : null
    const wait = status === 'Waiting For' && valid && type ? waitLine({ type, id: target, dependency: target, unblocks_when }) : null
    const request = wait !== null && type === 'Actor' && externalBlocker.target.trim().toLowerCase() === 'will'
    const { questions, questionIds, historyUnavailable } = includeDecisions && issue.status === 'Decision'
      ? await this.currentQuestions(issue.issue_id, issue.status, issue.decisionDocument, signal)
      : { questions: [], questionIds: [], historyUnavailable: false }
    const prose = questions.map(item => item.question)
    if (historyUnavailable) prose.push(decisionHistoryWarning)
    const id = this.qualified(issue.issue_id)
    const card: WorkCard = {
      id, url: `${this.config.url}/browse/${encodeURIComponent(issue.key)}`,
      last_edited_time: issue.updated_at, archived: issue.status === 'Canceled', in_trash: false,
      source: { provider: 'jira', instanceId: this.config.url, collectionId: this.config.projectId, itemId: issue.issue_id, displayKey: issue.key, synthetic: false },
      properties: {
        Name: property('summary', 'title', issue.name), Status: property('status', 'status', issue.status),
        ...(issue.projectName ? { Project: property('project', 'select', issue.projectName) } : {}),
        Owner: property(this.config.fields.owner, 'select', issue.owner),
        Labels: property('labels', 'multi_select', issue.labels ?? []),
        'Waiting For': property(this.config.fields.blockerTarget, 'rich_text', wait),
        'Waiting For Type': property(this.config.fields.blockerType, 'select', wait ? type : null),
        'Waiting For ID': property(this.config.fields.blockerTarget, 'rich_text', wait ? target : null),
        'Next check-in': property(checkInField, 'date', checkInValue ? { start: checkInValue, end: null, time_zone: null } : null),
        'Next action': property(this.config.fields.blockerCondition, 'rich_text', request ? jiraWorkReadback(issue.blockerConditionText) : null),
        ...(prose.length ? { 'Decision Questions': property(this.config.fields.decisions, 'rich_text', prose.join('\n\n')),
          'Decision Question IDs': property(null, 'rich_text', JSON.stringify(questionIds)) } : {}),
        'Last touched by': property(jiraPropertyKey('Last touched by'), 'rich_text', issue.lastTouchedBy ?? null),
        'Delegated To': { ...property(jiraPropertyKey('Delegated To'), 'rich_text', issue.delegatedTo?.invalid ? null : issue.delegatedTo?.value ?? ''),
          hasMore: issue.delegatedTo?.invalid ?? false },
        [FIRST_MATE_TASKS]: { ...property(jiraPropertyKey(FIRST_MATE_TASKS), 'rich_text', issue.firstMateTasks?.value ?? ''),
          workerLinks: issue.firstMateTasks?.workerLinks ?? readWorkerLinks({ type: 'rich_text', rich_text: [] }) },
        'Open Decisions': property(this.config.fields.decisions, 'rich_text', decisionSummary.open.join(', ') || null),
        'Answered Decisions': property(this.config.fields.decisions, 'rich_text', decisionSummary.answered.join(', ') || null),
        'Decisions Error': property(this.config.fields.decisions, 'rich_text', decisionSummary.error),
      },
    }
    if (blockerError) this.blockerErrors.set(card, blockerError)
    return card
  }

  private async currentQuestions(id: string, status: string, document: unknown, signal: AbortSignal) {
    let questions: OwnerIssue['decisions'] = [], questionIds: string[] = []
    let questionsComplete = true, historyUnavailable = false
    try {
      if (document !== null && typeof document !== 'string' &&
        (typeof document !== 'object' || !('type' in document) || document.type !== 'doc' ||
          !('content' in document) || !Array.isArray(document.content))) throw new Error('Incomplete Jira Decision Questions')
      const { items } = displayDecisions(document)
      let completed: Set<string> | undefined = new Set()
      if (status === 'Decision' && items.some(item => item.answer !== undefined)) {
        try { completed = await this.completedDecisionQuestions(id, document, signal) }
        catch (error) {
          if (accessDenied(error) || error instanceof JiraWorkIssueUnavailable) throw error
          questionsComplete = false
          historyUnavailable = true
          completed = undefined
        }
      }
      const pending = items.filter(item => status === 'Decision' ? !completed?.has(item.id) : item.answer === undefined)
      questionIds = pending.map(item => item.id)
      questions = pending.filter(item => completed || item.answer === undefined).map(({ id, question, options, answer }) => ({
        id,
        question: jiraWorkReadback([
          question, ...(options ?? []).map(option => `Option: ${option}`),
          ...(answer === undefined ? [] : ['Answer recorded. Awaiting the Jira transition.']),
        ].join('\n')),
      }))
    } catch (error) {
      if (accessDenied(error) || error instanceof JiraWorkIssueUnavailable) throw error
      questionsComplete = false
    }
    return { questions, questionIds, questionsComplete, historyUnavailable }
  }

  private async completedDecisionQuestions(id: string, document: unknown, signal: AbortSignal) {
    let offset = 0
    let total: number | undefined
    let exited = false
    let baseline: ReviewChange | undefined
    for (let page = 0; page < 20; page++) {
      const history = await this.scopedChangelogPage(id, offset, 100, signal, undefined, true)
      if (history.startAt !== offset || !Number.isSafeInteger(history.total) || history.total < 0 ||
        (total !== undefined && history.total !== total) || !Array.isArray(history.values) ||
        offset + history.values.length > history.total) {
        throw new Error('Incomplete Jira Decision history')
      }
      total = history.total
      for (const entry of history.values) {
        if (!nativeId(entry.id) || !Array.isArray(entry.items)) throw new Error('Incomplete Jira Decision history')
        if (entry.items.some((item: ReviewChange) => (item.fieldId ?? item.field) === 'status' &&
          item.fromString === 'Decision' && typeof item.toString === 'string' && item.toString !== 'Decision')) {
          exited = true
          baseline = undefined
          continue
        }
        if (exited) baseline ??= entry.items.find((item: ReviewChange) => item.fieldId === this.config.fields.decisions)
      }
      offset += history.values.length
      if (offset === total) {
        if (!exited) return new Set<string>()
        const prior = baseline ? baseline.fromString === null ? '' : baseline.fromString : decisionText(document)
        if (typeof prior !== 'string') throw new Error('Incomplete Jira Decision field history')
        return new Set(readJiraDecisions(prior).filter(item => item.answer !== undefined).map(item => item.id))
      }
      if (!history.values.length) break
    }
    throw new Error('Incomplete Jira Decision history')
  }

  blockerError(card: WorkCard) { return this.blockerErrors.get(card) }

  startFailure(card: WorkCard) { return this.startFailures.get(card) }

  private hasIndexedPrerequisite(row: Record<string, any>) {
    return Array.isArray(row.fields?.issuelinks) && row.fields.issuelinks.some((link: Record<string, any>) =>
      link.type?.id === this.config.blocksLinkTypeId && link.inwardIssue)
  }

  // Bind report-only fields to the exact accepted census, never to merged or
  // superseded rows. WorkData and its consumers keep the ordinary card shape.
  private readonly inventories = new WeakMap<WorkData, ReportInventory | string>()
  private readonly discoveredInventories = new WeakSet<ReportInventory>()
  private lastReport?: ReportInventory

  async reportInventory(refresh = false): Promise<ReportInventory> {
    if (!this.epicIssueTypeId) throw new ReportUnavailable('Epic issue type is not configured.')
    const observation = await this.observation.get(refresh)
    if (!observation.data || !observation.observedAt || observation.status !== 'fresh' || observation.coverage !== 'complete') {
      throw new ReportUnavailable('Work project read failed or pagination was incomplete.')
    }
    const source = this.inventories.get(observation.data)
    if (!source || typeof source === 'string') throw new ReportUnavailable(source ?? 'Work project changed. Refresh the report.')
    return source
  }

  private checkReportSource(source: ReportInventory) {
    const observation = this.observation.peek()
    if (!observation?.data || observation.status !== 'fresh' || observation.coverage !== 'complete' ||
      this.inventories.get(observation.data) !== source) {
      throw new ReportUnavailable('Work project changed. Refresh the report.')
    }
  }

  get reportAccessDenied() {
    return this.accessRevision > 0 && !this.observation.peek()?.data
  }

  async executiveReport(refresh = false): Promise<ExecutiveReport> {
    try {
      const source = await this.reportInventory(refresh)
      this.checkReportSource(source)
      if (!this.discoveredInventories.has(source)) {
        const release = await acquireLock(registryPath())
        try {
          this.checkReportSource(source)
          if (!this.discoveredInventories.has(source)) {
            const report = discoverInitiatives(source)
            if (report) {
              this.discoveredInventories.add(source)
              return report
            }
          }
        } finally { await release() }
      }
      return projectReport(source, readRegistry())
    } catch (error) {
      if (!(error instanceof ReportUnavailable) || !this.lastReport) throw error
      const report = projectReport(this.lastReport, readRegistry())
      return { ...report, stale: true, warnings: [...report.warnings, error.message] }
    }
  }

  async updateReportRegistry(patch: RegistryPatch) {
    const { revision } = readRegistry()
    if (revision !== patch.revision) return { revision }
    const source = await this.reportInventory()
    const release = await acquireLock(registryPath())
    try {
      this.checkReportSource(source)
      const result = commitRegistry(source, patch)
      if (!result.report) return { revision: result.revision }
      return { report: result.report }
    } finally { await release() }
  }

  private discardObservations() {
    this.lastReport = undefined
    this.accessRevision++
    this.confirmed.clear()
    this.observation.discard()
    this.ownerRequests.discard()
    for (const { observation } of this.scoped.values()) observation.discard()
    this.onAccessDenied?.()
    this.onObservationChanged?.({ projectPrefix: this.qualified('') })
  }

  readonly observation = this.observeProject()
  observationFor({ owner, statuses }: WorkScope) {
    if (!owner || !statuses?.length) return this.observation
    const scope = { owner, statuses: [...new Set(statuses)].sort() }
    const key = JSON.stringify(scope)
    const cached = this.scoped.get(key)
    if (cached) return cached.observation
    if (this.scoped.size >= 100) this.scoped.delete(this.scoped.keys().next().value!)
    const fieldId = this.config.fields.owner.slice('customfield_'.length)
    const filter = ` AND cf[${fieldId}] = ${JSON.stringify(owner)} AND status IN (${scope.statuses.map(status => JSON.stringify(status)).join(', ')})`
    const observation = this.observeProject(filter, scope)
    this.scoped.set(key, { scope, observation })
    return observation
  }

  private observeProject(filter = '', scope?: WorkScope) {
    let historyOffset = 0
    return new CachedObservation<WorkData>(async () => {
      const rows = new Map<string, ReturnType<JiraWork['boardFieldsFrom']>>()
      const fields = this.boardFields()
      if (!scope) fields.push('parent', 'resolutiondate')
      const inventory = new Map<string, InventoryIssue>()
      let problem: string | undefined
      const addRow = (raw: Record<string, any>, indexed = false) => {
        const row = this.boardFieldsFrom(raw, true)
        const { issuetype, parent, resolutiondate, labels } = raw.fields
        if (!Object.values(this.config.issueTypes).includes(issuetype.id)) throw new Error('Unexpected Jira issue type in search')
        const id = this.qualified(row.issue_id)
        rows.set(id, row)
        if (scope) return
        const kind = issuetype.id === this.epicIssueTypeId ? 'Epic' : 'Task'
        // Jira omits parent for unparented issues. A supplied reference must
        // resolve by ID to an epic in this same authorized census.
        if (kind === 'Task' && parent != null && !nativeId(parent.id)) problem = `Unreadable parent for ${row.key}.`
        if (!Array.isArray(labels) || labels.length !== row.labels.length) problem = `Unreadable labels for ${row.key}.`
        const item: InventoryIssue = {
          id: row.issue_id, key: row.key, title: row.name, url: `${this.jiraSite}/browse/${row.key}`,
          kind, parentId: kind === 'Task' ? parent?.id ?? null : null, status: row.status, labels: row.labels,
          resolvedAt: isoOffsetDateTime(resolutiondate) ? resolutiondate : null,
          owner: row.owner, updatedAt: row.updated_at, checkIn: effectiveCheckIn(row.next_check_in_at, row.due_date),
          dependency: row.status === 'Waiting For' ? jiraWorkReadback(row.externalBlocker.target) || null : null,
        }
        if (indexed && inventory.has(id) && !isDeepStrictEqual(item, inventory.get(id))) problem = `Conflicting copies of ${row.key}.`
        inventory.set(id, item)
      }
      const confirmedRows = new Set<string>(), seen = new Set<string>()
      const signal = AbortSignal.timeout(20_000)
      let cursor: string | undefined, censusComplete = false, invalidRow = false
      // Bound the project census and preserve pages already read if a later request fails.
      for (let page = 0; page < 20; page++) {
        try {
          const result = await this.request('search/jql', 'POST', {
            jql: `project = ${this.config.projectId} AND issuetype IN (${Object.values(this.config.issueTypes).join(', ')})${filter} ORDER BY id`,
            fields, properties: [...workCardProperties],
            maxResults: 100, ...(cursor ? { nextPageToken: cursor } : {}),
          }, signal)
          if (!Array.isArray(result.issues)) throw new Error('Incomplete Jira work search page')
          for (const row of result.issues) {
            try { addRow(row, true) } catch { invalidRow = true }
          }
          if (!scope && (typeof result.isLast !== 'boolean' || (result.isLast && result.nextPageToken) ||
            (!result.isLast && !result.issues.length) || (result.isLast && typeof result.total === 'number' && result.total !== rows.size))) {
            invalidRow = true
          }
          if (result.isLast === true) { censusComplete = !invalidRow; break }
          cursor = result.nextPageToken
          if (typeof cursor !== 'string' || !cursor || seen.has(cursor)) throw new Error('Invalid Jira work search cursor')
          seen.add(cursor)
        } catch (error) {
          if (accessDenied(error)) throw error
          if (!rows.size) throw error
          break
        }
      }
      let unverifiedReviewCount = 0
      for (const [id, { card, until }] of this.confirmed) {
        if (until <= Date.now()) { this.confirmed.delete(id); continue }
        const indexed = rows.get(id)
        if (indexed && Date.parse(indexed.updated_at) > Date.parse(card.last_edited_time)) continue
        rows.delete(id)
        const eviction = this.issueEvictions.get(id)
        try {
          const issueId = this.id(id)
          const raw = eviction ? await this.readEvictedProjectFields(issueId, fields, signal, workCardProperties.join(','))
            : await this.readProjectFields(issueId, fields, signal, { properties: workCardProperties.join(',') })
          if (raw === null) unverifiedReviewCount++
          if (!raw || this.issueEvictions.get(id) !== eviction) continue
          addRow(raw)
          confirmedRows.add(id)
        } catch (error) {
          if (accessDenied(error)) throw error
          if (eviction) unverifiedReviewCount++
          else if (!(error instanceof JiraWriteError && error.status === 404)) censusComplete = false
        }
      }
      for (const [id, row] of rows) {
        if (confirmedRows.has(id) || !this.issueEvictions.has(id)) continue
        const raw = await this.readEvictedProjectFields(row.issue_id, fields, signal, workCardProperties.join(','))
        if (raw) {
          try {
            addRow(raw)
            confirmedRows.add(id)
            continue
          } catch { unverifiedReviewCount++ }
        }
        if (raw === null) unverifiedReviewCount++
        rows.delete(id)
      }
      const entries = [...rows]
      const projected = new Map<string, WorkCard>()
      const offset = historyOffset
      historyOffset = this.nextDecisionHistoryOffset(offset, entries.length)
      await this.withDecisionHistoryBudget(entries, offset, async ([id, row], budget) => {
        const card = await this.projectCard(row, budget).catch(error => {
          if (!(error instanceof JiraWorkIssueUnavailable)) throw error
        })
        if (!card) return
        if (confirmedRows.has(id) && scope && !scopeMatches(card, scope)) return
        projected.set(id, card)
      })
      const cards = entries.flatMap(([id]) => projected.has(id) ? [projected.get(id)!] : [])
      const data: WorkData = { dataSourceId: `jira:${this.site}:${this.config.projectId}`, schema: {}, cards, hasMore: !censusComplete,
        truncatedRelations: [], missingSchemaProperties: [], scope: 'Configured Jira work project', unverifiedReviewCount }
      const observedAt = new Date().toISOString()
      if (!scope && censusComplete && this.epicIssueTypeId) {
        if (unverifiedReviewCount || cards.length !== rows.size) problem = 'Some work issues could not be verified.'
        const issues = cards.map(card => inventory.get(card.id)!)
        this.inventories.set(data, problem ?? inventoryProblem(issues) ?? {
          siteId: this.cloudId, projectId: this.projectId, observedAt, issues,
        })
      }
      return { observedAt, coverage: censusComplete ? 'complete' : 'partial',
        retainPrevious: !censusComplete, data }
    }, 60_000, 120_000, 'Jira work project read failed; verify project access', Date.now,
      (previous, current) => ({ ...current, cards: retainMissing(previous.cards.filter(card => !this.confirmed.has(card.id) && !this.issueEvictions.has(card.id)), current.cards, card => card.id) }),
      (_previous, current, coverage) => {
        // Only accepted reads can replace the fallback. A superseded read may finish later.
        if (!scope && coverage === 'complete') {
          const source = this.inventories.get(current)
          if (source && typeof source !== 'string') this.lastReport = source
          else if (this.lastReport) {
            const visible = new Set(current.cards.map(card => card.id))
            this.retainReportIssues(id => visible.has(this.qualified(id)))
          }
        }
        return current
      })
  }

  private nextDecisionHistoryOffset(offset: number, count: number) {
    return (offset + 4) % Math.max(count, 1)
  }

  private async withDecisionHistoryBudget<T>(rows: T[], historyOffset: number, project: (row: T, signal: AbortSignal) => Promise<void>) {
    const deadline = performance.now() + 2_000
    const signal = AbortSignal.timeout(2_000)
    const offset = historyOffset % Math.max(rows.length, 1)
    const ordered = [...rows.slice(offset), ...rows.slice(0, offset)]
    for (let index = 0; index < ordered.length; index += 4) {
      const batchesLeft = Math.ceil((ordered.length - index) / 4)
      const share = Math.floor(Math.max(index === 0 ? 1_000 : 0, (deadline - performance.now()) / batchesLeft))
      const budget = batchesLeft === 1 ? signal : AbortSignal.any([signal, AbortSignal.timeout(share)])
      await Promise.all(ordered.slice(index, index + 4).map(row => project(row, budget)))
    }
  }

  async reviewMetadata(cardIds: string[]) {
    const signal = AbortSignal.timeout(12_000)
    const result = await reviewQueueMetadata(cardIds.map(id => this.id(id)), this.config.projectId, this.epicIssueTypeId,
      async body => {
        const page = await this.request('search/jql', 'POST', body, signal)
        return { issues: page.issues, nextPageToken: page.nextPageToken }
      })
    return new Map([...result].map(([id, meta]) => [this.qualified(id), jiraWorkReadback(meta)]))
  }

  private id(cardId: string) {
    const id = jiraWorkIdentity(cardId)
    if (id?.site !== this.site || id.projectId !== this.config.projectId) throw new JiraWorkInputError('Ticket is outside the configured Jira site and project')
    return id.issueId
  }

  private evictIfProjectMoved(id: string, issue: Record<string, any>, evictionRecheck = false): boolean {
    const project = issue.fields?.project?.id
    if (issue.id !== id || !nativeId(project) || project === this.config.projectId) return false
    this.evictIssue(id, evictionRecheck)
    return true
  }

  private retainReportIssues(visible: (id: string) => boolean) {
    if (!this.lastReport) return
    const issues = this.lastReport.issues.filter(issue => visible(issue.id) &&
      (issue.parentId === null || visible(issue.parentId)))
    this.lastReport = { ...this.lastReport, issues }
  }

  private evictIssue(id: string, evictionRecheck = false) {
    this.retainReportIssues(issueId => issueId !== id)
    const cardId = this.qualified(id)
    const alreadyExcluded = evictionRecheck && this.issueEvictions.get(cardId)?.readmitted === false
    this.issueEvictions.set(cardId, { revision: ++this.issueEvictionRevision, readmitted: false })
    if (alreadyExcluded) return
    this.confirmed.delete(cardId)
    const remove = (data: WorkData) => ({ ...data, cards: data.cards.filter(card => card.id !== cardId) })
    this.observation.updateData(remove)
    for (const { observation } of this.scoped.values()) observation.updateData(remove)
    this.ownerRequests.updateData(issues => issues.filter(issue => issue.id !== cardId))
    this.onIssueEvicted?.()
    this.onObservationChanged?.({ cardId })
  }

  issueEvictedSince(cardId: string, revision: number) {
    return (this.issueEvictions.get(cardId)?.revision ?? 0) > revision
  }

  private async readProjectFields(id: string, fields: string[], signal?: AbortSignal, { evictionRecheck = false, properties }: { evictionRecheck?: boolean; properties?: string } = {}) {
    const raw = await this.readExactIssue(id, fields.join(','), signal, { evictionRecheck, properties })
    if (this.evictIfProjectMoved(id, raw, evictionRecheck)) return
    if (raw.id !== id || raw.fields?.project?.id !== this.config.projectId) {
      throw new JiraWorkInputError('Jira issue identity or project could not be confirmed')
    }
    if (!fields.includes('issuetype') || Object.values(this.config.issueTypes).includes(raw.fields?.issuetype?.id)) return raw
  }

  private async readEvictedProjectFields(id: string, fields: string[], signal: AbortSignal, properties?: string) {
    const cardId = this.qualified(id)
    const eviction = this.issueEvictions.get(cardId)
    const revision = this.accessRevision
    try {
      const raw = await this.readProjectFields(id, fields, signal, { evictionRecheck: true, properties })
      if (!raw || !eviction || revision !== this.accessRevision || this.issueEvictions.get(cardId) !== eviction) return
      eviction.readmitted = true
      return raw
    } catch (error) {
      if (revision !== this.accessRevision) throw error
      if (error instanceof JiraWriteError && (error.status === 403 || error.status === 404)) {
        if (error.status === 403) this.evictIssue(id, true)
        return
      }
      return null
    }
  }

  private readonly observationRequest = this.request.bind(this)

  private async readExactIssue(id: string, fields: string, signal?: AbortSignal, {
    request = this.observationRequest, properties, evictionRecheck = false,
  }: { request?: JiraWork['request']; properties?: string; evictionRecheck?: boolean } = {}) {
    try {
      const selection = properties?.split(',').map(key => encodeURIComponent(key)).join(',')
      return await request(`issue/${id}?fields=${fields}${selection ? `&properties=${selection}` : ''}`, 'GET', undefined, signal, undefined, undefined, evictionRecheck)
    } catch (error) {
      // Follow-on evidence reads use the base request and leave observations intact on failure.
      if (request === this.observationRequest && error instanceof JiraWriteError && error.status === 404) {
        this.evictIssue(id, true)
      }
      throw error
    }
  }

  private async checkProject(id: string, signal?: AbortSignal, request = this.observationRequest, optionalDecisionHistory = false) {
    const issue = await this.readExactIssue(id, 'project', signal, { request }).catch(error => {
      if (optionalDecisionHistory && error instanceof JiraWriteError && error.status === 404) {
        throw new JiraWorkIssueUnavailable('Ticket is no longer available', { cause: error })
      }
      throw error
    })
    if (this.evictIfProjectMoved(id, issue)) {
      throw new JiraWorkIssueUnavailable('Ticket is outside the configured Jira project')
    }
    if (issue.id !== id || issue.fields?.project?.id !== this.config.projectId) {
      throw new JiraWorkInputError('Ticket is outside the configured Jira project')
    }
  }

  private async read(id: string, allowOtherTypes = false, signal?: AbortSignal, boardOnly = false, request = this.observationRequest, decisionTool?: 'answer' | 'return'): Promise<Issue> {
    return this.projectWorkIssue(await this.readWorkIssue(id, signal, request), allowOtherTypes, boardOnly, decisionTool)
  }

  private async readWorkIssue(id: string, signal?: AbortSignal, request = this.observationRequest) {
    await this.checkProject(id, signal, request)
    const fields = [...this.boardFields(), 'assignee', 'description', 'issuelinks', 'parent']
    const raw = await this.readExactIssue(id, fields.join(','), signal, { request, properties: [followOnProperty, ownerReservationsProperty, ...workCardProperties].join(',') })
    const f = raw.fields
    if (this.evictIfProjectMoved(id, raw) || raw.id !== id || f?.project?.id !== this.config.projectId) {
      throw new JiraWorkInputError('Jira readback did not confirm the configured issue identity and project')
    }
    return raw
  }

  private projectWorkIssue(raw: Record<string, any>, allowOtherTypes = false, boardOnly = false, decisionTool?: 'answer' | 'return'): Issue {
    const id = raw.id
    const f = raw.fields
    const projection = this.boardFieldsFrom(raw, boardOnly, !!decisionTool)
    const { owner, decisions, blockerType, blockerTarget, blockerCondition } = this.config.fields
    const requiredFields = boardOnly ? [owner, decisions] : [owner, decisions, blockerType, blockerTarget, blockerCondition]
    const issueType = Object.entries(this.config.issueTypes).find(([, typeId]) => typeId === f.issuetype?.id)?.[0]
    if ((!issueType && (!allowOtherTypes || !nativeId(f.issuetype?.id))) ||
      (f.assignee !== null && (!nonempty(f.assignee?.displayName) || !nonempty(f.assignee?.accountId))) ||
      !Array.isArray(f.issuelinks) || requiredFields.some(field => !Object.hasOwn(f, field) && !(decisionTool && field === owner) && !(decisionTool === 'return' && field === decisions))) {
      throw new Error('Incomplete Jira work readback')
    }
    const links = issueLinks(f.issuelinks)
    if (links.length !== f.issuelinks.length) throw new Error('Incomplete Jira issue link readback')
    let decisionValue = ''
    try { decisionValue = decisionText(f[decisions]) }
    catch (error) { if (decisionTool !== 'return') throw error }
    return {
      ...projection, id: this.qualified(id), url: `${this.config.url}/browse/${encodeURIComponent(raw.key)}`,
      assignee: f.assignee?.displayName ?? null, assignee_id: f.assignee?.accountId ?? null,
      project_id: this.config.projectId, issue_type: issueType ?? f.issuetype.name ?? f.issuetype.id,
      description: text(f.description), instructionText: text(f.description, 'omit'), decisions: decisionValue, links,
      followOn: followOnReceipt.safeParse(raw.properties?.[followOnProperty]).data,
      owner_reservations: ownerReservationSchema.array().optional().parse(raw.properties?.[ownerReservationsProperty]),
    }
  }

  private nativeBlockers(issue: Issue) {
    return issue.links.filter(link => link.direction === 'inward' && link.type_id === this.config.blocksLinkTypeId)
  }

  private async prerequisite(issue: Issue, signal?: AbortSignal, trackDone = false): Promise<JiraPrerequisite | null> {
    const native = this.nativeBlockers(issue)
    if (!native.length) return null
    const links = native.map(({ id, target_key }) => ({ id, target_key }))
    const unknown = (reason: string): JiraPrerequisite => ({ links, state: 'unknown', status: null, reason })
    if (native.length !== 1 || this.externalPresent(issue) || issue.malformedBlockerFields) {
      return unknown('Conflicting or unreadable primary blocker fields')
    }
    const link = native[0]!
    try {
      // A target denial makes this link unresolved. It does not revoke access
      // to the successor or invalidate the rest of the board.
      const target = trackDone
        ? (await super.request('expression/evaluate', 'POST', {
          context: { issue: { key: link.target_key } },
          expression: "let change = issue.getNewestChangelog('status'); { id: issue.id, key: issue.key, status: issue.status.name, doneEpisode: change == null ? null : change.id }",
        }, signal)).value
        : await super.request(`issue/${link.target_id}?fields=status`, 'GET', undefined, signal)
      const status: unknown = trackDone ? target?.status : target?.fields?.status?.name
      const doneEpisode: unknown = target?.doneEpisode
      const targetId = trackDone && Number.isSafeInteger(target?.id) ? String(target.id) : target?.id
      if (targetId !== link.target_id || target?.key !== link.target_key || link.target_id === issue.issue_id ||
          !nonempty(status) || trackDone && doneEpisode !== null && !nativeId(doneEpisode)) {
        return unknown('Jira could not confirm the linked work identity and status')
      }
      return status === 'Done'
        ? { links, state: 'satisfied', status, reason: `${link.target_key} is Done`,
          ...(trackDone ? { doneEpisode: doneEpisode as string | null } : {}) }
        : { links, state: 'blocking', status, reason: `${link.target_key} is ${status}. Jira must confirm Done.` }
    } catch {
      return unknown(`Current Jira prerequisite evidence for ${link.target_key} is unavailable`)
    }
  }

  private externalPresent(issue: Pick<Issue, 'externalBlocker'>) {
    return Object.values(issue.externalBlocker).some(Boolean)
  }

  private blockerFields(blocker: JiraExternalBlocker | null) {
    const fields = this.config.fields
    return {
      [fields.blockerType]: blocker ? { value: blocker.type } : null,
      [fields.blockerTarget]: blocker?.target ?? null,
      [fields.blockerCondition]: blocker ? jiraText(blocker.unblocks_when) : null,
    }
  }

  private linkView({ target_id: _target, ...link }: Link) { return link }

  private blocker(issue: Issue) {
    const native = this.nativeBlockers(issue)
    const external = issue.externalBlocker
    const count = native.length + Number(this.externalPresent(issue))
    if (count > 1) throw new JiraWorkInputError('Jira has multiple primary blockers; choose one before transitioning')
    if (native.length) return { type: 'Jira' as const, link: this.linkView(native[0]!) }
    if (!count) return null
    if (!validExternalBlocker(issue)) {
      throw new JiraWorkInputError('Correct the external blocker type, identifier and unblock condition')
    }
    return external as JiraExternalBlocker
  }

  private view(issue: Issue, prerequisite?: JiraPrerequisite | null, followOn?: ReturnType<JiraWork['publicFollowOn']>, retryHold?: string) {
    const { decisions: canonical, decisionDocument, instructionText: _instructions, blockerConditionText: _condition, decisionSummary: _summary, externalBlocker, followOn: _followOn,
      firstMateTasks: _workerLinks, delegatedTo: _delegatedTo, lastTouchedBy: _lastTouchedBy, next_check_in_at, ...card } = issue
    let decisions = canonical
    let decision_questions, blocker
    const warnings: string[] = []
    if (prerequisite?.state === 'unknown') warnings.push(prerequisite.reason)
    try {
      const display = displayDecisions(decisionDocument, canonical)
      decisions = display.text
      decision_questions = jiraWorkReadback(display.items)
    } catch (error) { warnings.push((error as Error).message) }
    try { blocker = this.blocker(issue) } catch (error) { warnings.push((error as Error).message) }
    const { doneEpisode: _doneEpisode, ...evidence } = prerequisite ?? {}
    const checkInMoment = this.config.fields.nextCheckInAt ? checkInTime(effectiveCheckIn(next_check_in_at, issue.due_date)) : NaN
    return { ...card,
      ...(this.config.fields.nextCheckInAt ? {
        next_check_in_at,
        next_check_in: Number.isFinite(checkInMoment) ? new Date(checkInMoment).toISOString() : null,
      } : {}),
      links: issue.links.map(link => this.linkView(link)), decision_questions, decision_text: jiraWorkReadback(decisions), blocker,
      ...(prerequisite ? { prerequisite: evidence, follow_on_hold: this.followOnHold(issue, prerequisite) ?? retryHold ?? null } : {}),
      ...(followOn ? { follow_on: followOn } : {}),
      ...(blocker === undefined ? { external_blocker_fields: externalBlocker } : {}), ...(warnings.length ? { warnings } : {}) }
  }

  private publicFollowOn({ operation_id, queued_at, predecessor_key, link_id }: FollowOnReceipt, change?: JiraTrackedChange) {
    return { operation_id, queued_at: change?.occurredAt == null ? queued_at : new Date(change.occurredAt).toISOString(), predecessor_key, link_id }
  }

  private async notes(issueId: string, startAt = 0, signal?: AbortSignal) {
    await this.checkProject(issueId, signal)
    const body = await this.request(`issue/${issueId}/comment?startAt=${startAt}&maxResults=50&orderBy=-created`, 'GET', undefined, signal)
    if (!Array.isArray(body.comments) || !Number.isSafeInteger(body.total) || body.total < 0 || body.startAt !== startAt ||
      body.comments.length > body.total - startAt || !body.comments.length && startAt < body.total) throw new Error('Incomplete Jira comment readback')
    await this.checkProject(issueId, signal)
    return { comments: body.comments.map((comment: Record<string, any>) => ({
      id: comment.id, body: comment.visibility == null ? text(comment.body) : undefined, created_at: comment.created, updated_at: comment.updated, author_id: comment.author?.accountId,
    })), total: body.total as number }
  }

  /** A review note can precede the move into review. Exclude notes from before
   * the last exit from review so a new review cycle cannot revive an old ask. */
  private async previousReviewExit(issueId: string, signal: AbortSignal) {
    let after = -Infinity
    let offset = 0
    for (let page = 0; page < 5; page++) {
      const history = await this.request(`issue/${issueId}/changelog?startAt=${offset}&maxResults=100`, 'GET', undefined, signal)
      if (history.startAt !== offset || !Number.isSafeInteger(history.total) || !Array.isArray(history.values)) throw new Error('Incomplete Jira review history')
      for (const row of history.values) {
        if (!Array.isArray(row.items)) throw new Error('Incomplete Jira review history')
        if (row.items.some((item: ReviewChange) => (item.fieldId ?? item.field) === 'status' &&
            item.fromString === reviewStatus && item.toString !== reviewStatus)) {
          if (!Number.isFinite(Date.parse(row.created))) throw new Error('Jira review history has no timestamp')
          after = Math.max(after, Date.parse(row.created))
        }
      }
      offset += history.values.length
      if (offset >= history.total) return after
      if (!history.values.length) break
    }
    throw new Error('Jira review history exceeds the read budget')
  }

  private async readOwnerRequests() {
    const reviewer = await this.assignableAccount({ project: this.config.projectId }, tswReviewer, AbortSignal.timeout(4_000))
      .then(account => account ?? undefined, () => undefined)
    const signal = AbortSignal.timeout(12_000)
    const indexed = new Map<string, Record<string, any>>()
    const issues = new Map<string, OwnerIssue>()
    const decisionRows = new Map<string, { status: string; document: unknown }>()
    const decisions = this.config.fields.decisions
    const recovery = reviewer ? ` OR (status = "In Progress" AND assignee = ${JSON.stringify(reviewer)})` : ''
    const jql = `project = ${this.config.projectId} AND status NOT IN (Done, Canceled) AND (cf[${decisions.slice('customfield_'.length)}] IS NOT EMPTY OR status = "${reviewStatus}"${recovery}) ORDER BY id`
    const fields = ['project', 'status', 'assignee', decisions]
    const noteCandidates = new Set<string>()
    const cursors = new Set<string>()
    let nextPageToken: string | undefined, last = false
    for (let page = 0; page < 10 && !last; page++) {
      try {
        const body = await this.request('search/jql', 'POST', { jql, maxResults: 100, fields, ...(nextPageToken ? { nextPageToken } : {}) }, signal)
        if (!Array.isArray(body.issues) || typeof body.isLast !== 'boolean') throw new Error('Incomplete Jira owner census')
        for (const raw of body.issues) {
          const f = raw.fields
          if (!nativeId(raw.id) || !/^[A-Z][A-Z0-9_]*-[1-9]\d*$/.test(raw.key) || f?.project?.id !== this.config.projectId ||
              typeof f.status?.name !== 'string' || !Object.hasOwn(f, decisions) || !Object.hasOwn(f, 'assignee')) {
            throw new Error('Jira search did not confirm issue identity, project and request fields')
          }
          indexed.set(raw.id, raw)
        }
        last = body.isLast
        if (!last) {
          if (typeof body.nextPageToken !== 'string' || cursors.has(body.nextPageToken)) throw new Error('Invalid Jira search cursor')
          nextPageToken = body.nextPageToken
          cursors.add(body.nextPageToken)
        }
      } catch (error) {
        if (!indexed.size || accessDenied(error)) throw error
        break
      }
    }
    for (const [id, row] of indexed) {
      const raw = this.issueEvictions.has(this.qualified(id))
        ? await this.readEvictedProjectFields(id, fields, signal) : row
      const f = raw?.fields
      if (!raw || typeof f?.status?.name !== 'string' || !/^[A-Z][A-Z0-9_]*-[1-9]\d*$/.test(raw.key) ||
          !Object.hasOwn(f, decisions) || !Object.hasOwn(f, 'assignee')) continue
      if (['Done', 'Canceled'].includes(f.status.name)) continue
      const reviewAssigned = f.status.name === reviewStatus && f.assignee?.displayName === tswReviewer &&
        !!f.assignee?.accountId && (!reviewer || f.assignee.accountId === reviewer) && f.assignee.active !== false
      const issue: OwnerIssue = { id: this.qualified(raw.id), key: raw.key, url: `${this.config.url}/browse/${raw.key}`,
        decisions: [], merges: [], reviewAssigned }
      if (reviewAssigned || f.status.name === 'In Progress' && reviewer && f.assignee?.accountId === reviewer && f.assignee.active !== false) {
        noteCandidates.add(raw.id)
      } else if (f.status.name === 'In Progress' && reviewer === undefined) {
        issue.notesUnavailable = true
      }
      decisionRows.set(raw.id, { status: f.status.name, document: f[decisions] })
      issues.set(raw.id, issue)
    }
    const candidates = [...issues].filter(([id]) => noteCandidates.has(id))
    const start = candidates.findIndex(([id]) => id === this.reviewHistoryCursor) + 1
    const reviews = [...candidates.slice(start), ...candidates.slice(0, start)]
    let serviceAccount: Promise<string> | undefined
    for (let offset = 0; offset < reviews.length; offset += 4) {
      const batch = reviews.slice(offset, offset + 4)
      if (!signal.aborted) this.reviewHistoryCursor = batch.at(-1)?.[0]
      await Promise.all(batch.map(async ([id, issue]) => {
        try {
          signal.throwIfAborted()
          const after = await this.previousReviewExit(id, signal)
          issue.reviewAfter = after
          const seen = issue.readComments = new Set<string>()
          let startAt = 0
          let total: number | undefined
          let boundary: Awaited<ReturnType<JiraWork['notes']>>['comments'][number] | undefined
          for (let page = 0; page < 5; page++) {
            const notes = await this.notes(id, startAt, signal)
            const overlaps = total !== undefined && isDeepStrictEqual(notes.comments[0], boundary)
            let shifted = total !== undefined && (notes.total !== total || !overlaps)
            const comments = overlaps ? notes.comments.slice(1) : notes.comments
            total = notes.total
            let reachedPreviousCycle = false
            for (const note of comments) {
              const createdAt = Date.parse(note.created_at)
              if (!nativeId(note.id) || !Number.isFinite(createdAt) || seen.has(note.id)) {
                shifted = true
                continue
              }
              seen.add(note.id)
              if (createdAt <= after) reachedPreviousCycle = true
              if (!note.body || createdAt <= after) continue
              issue.merges.push(...await this.mergeInstructions(note, createdAt, () => serviceAccount ??= this.serviceAccountId(signal)))
            }
            if (shifted) throw new Error('Jira comment history shifted between pages')
            const end = startAt + notes.comments.length
            if (end >= total || reachedPreviousCycle) return
            if (!comments.length) throw new Error('Incomplete Jira comment history')
            boundary = notes.comments.at(-1)
            startAt = end - 1
          }
          throw new Error('Jira comment history exceeds the read budget')
        } catch {
          issue.notesUnavailable = true
          issue.warning = [issue.warning, 'Current merge notes or review history could not be verified.'].filter(Boolean).join(' ')
        }
      }))
    }
    const rows = [...decisionRows]
    const offset = this.ownerDecisionHistoryOffset
    this.ownerDecisionHistoryOffset = this.nextDecisionHistoryOffset(offset, rows.length)
    await this.withDecisionHistoryBudget(rows, offset, async ([id, { status, document }], budget) => {
      const issue = issues.get(id)!
      const projection = await this.currentQuestions(id, status, document, budget).catch(error => {
        if (!(error instanceof JiraWorkIssueUnavailable)) throw error
        issues.delete(id)
      })
      if (!projection) return
      const { questions, questionsComplete, historyUnavailable } = projection
      issue.decisions = questions
      if (!questionsComplete) issue.warning = [issue.warning, historyUnavailable ? decisionHistoryWarning : 'Decision Questions could not be verified.'].filter(Boolean).join(' ')
    })
    return { observedAt: new Date().toISOString(), coverage: last && reviewer ? 'complete' as const : 'partial' as const, data: [...issues.values()] }
  }

  async get(cardId: string, details: boolean, headingPrefix = '') {
    try {
      const raw = await this.readWorkIssue(this.id(cardId))
      const issue = this.projectWorkIssue(raw)
      const parent = raw.fields.parent
      const type = parent?.fields?.issuetype
      const isEpic = type?.name === 'Epic' || (!!this.config.issueTypes.Epic && type?.id === this.config.issueTypes.Epic)
      if (isEpic || type?.name === 'Initiative') {
        const key = nonempty(parent.key) ? parent.key.trim() : null
        const title = nonempty(parent.fields.summary) ? parent.fields.summary.trim() : null
        issue[isEpic ? 'epic' : 'initiative'] = {
          state: key && title ? 'assigned' : 'unknown', key, title,
          url: key ? this.config.url + '/browse/' + encodeURIComponent(key) : null,
          note: 'Jira parent of ' + issue.key,
        }
      } else if (parent != null && !nonempty(type?.name) && !nonempty(type?.id)) {
        issue.epic = issue.initiative = {
          state: 'unknown', key: null, title: null, url: null, note: 'Unreadable Jira parent type for ' + issue.key,
        }
      }
      const prerequisite = await this.prerequisite(issue, undefined, issue.status === 'To Do' && !!issue.followOn)
      const receipt = issue.followOn
      let followOn: ReturnType<JiraWork['publicFollowOn']> | undefined
      let hold: string | undefined
      if (receipt) {
        const history = await this.statusHistory(issue.id, receipt.history, undefined, receipt.author, super.request.bind(this)).catch(() => undefined)
        const change = history && (issue.status === 'Queued'
          ? followOnQueueCycle(history.changes, receipt)
          : history.changes.find(change => isFollowOnQueue(change, receipt)))
        if (change) followOn = this.publicFollowOn(receipt, change)
        if (!history) hold = 'Jira could not confirm the prior automatic Queue history'
        else if (issue.status === 'To Do' && this.sameFollowOnEpisode(receipt, prerequisite)) {
          hold = this.followOnRetryHold(issue, receipt, history.changes)
        }
      }
      const card = this.view(issue, prerequisite, followOn, hold)
      if (headingPrefix && typeof raw.fields.description !== 'string') {
        card.description = adfText(raw.fields.description, true, false, false, headingPrefix)
      }
      if (!details) return { outcome: 'available', card }
      try {
        const page = await this.notes(card.issue_id)
        return { outcome: 'available', card, comments: page.comments.map(({ updated_at: _updated, ...comment }) => comment), more_comments: page.total > page.comments.length }
      } catch (error) { if (accessDenied(error)) throw error; return { outcome: 'available', card, warnings: ['Jira comments could not be read'] } }
    } catch (error) { return { outcome: 'unavailable', message: this.message(error) } }
  }

  async readCardByKey(key: string) {
    const target = await this.resolveLinkTarget(key)
    if (target.key !== key || target.projectId !== this.config.projectId) throw new JiraWorkInputError('Jira key does not identify a card of this project')
    return this.view(await this.read(target.id))
  }

  async readTswCard(key: string) {
    const issue = await this.readTswIssue(key)
    // Status sync calls followOnPickup to verify this candidate before Start.
    return this.view(issue, undefined, issue.followOn && this.publicFollowOn(issue.followOn))
  }

  async followOnCandidates(status: 'To Do' | 'Queued', keys?: readonly string[]) {
    const candidates: FollowOnCandidate[] = []
    if (this.config.projectId !== tswProjectId) return candidates
    const seen = new Set<string>()
    const signal = AbortSignal.timeout(20_000)
    let cursor: string | undefined
    do {
      const page = await this.request('search/jql', 'POST', {
        jql: `project = ${this.config.projectId} AND issuetype IN (${Object.values(this.config.issueTypes).join(', ')}) AND status = "${status}" ORDER BY id`,
        fields: ['project', 'status', 'issuelinks'], properties: [followOnProperty], maxResults: 100,
        ...(cursor ? { nextPageToken: cursor } : {}),
      }, signal)
      if (!Array.isArray(page.issues)) throw new Error('Incomplete Jira follow-on search')
      for (const row of page.issues) {
        if (row.fields?.project?.id !== this.config.projectId || row.fields?.status?.name !== status ||
            !nativeId(row.id) || !tswKey(row.key) || keys && !keys.includes(row.key)) continue
        const receipt = followOnReceipt.safeParse(row.properties?.[followOnProperty]).data
        if (status === 'Queued' ? receipt : this.hasIndexedPrerequisite(row)) {
          candidates.push({ id: this.qualified(row.id), key: row.key, operationId: receipt?.operation_id })
        }
      }
      if (page.isLast === true) return candidates
      cursor = page.nextPageToken
      if (!nonempty(cursor) || seen.has(cursor) || seen.size >= 20) throw new Error('Jira follow-on search did not finish')
      seen.add(cursor)
    } while (cursor)
    return candidates
  }

  private followOnHold(issue: Issue, prerequisite: JiraPrerequisite | null) {
    if (!prerequisite) return 'No inward Jira Blocks link'
    if (prerequisite.state !== 'satisfied') return prerequisite.reason
    if (issue.status !== 'To Do' && issue.status !== 'Queued') return `Successor is ${issue.status}`
    if (issue.decisionSummary.error || issue.decisionSummary.open.length) return 'Successor has open or unreadable decision questions'
    if (!issue.owner || !issue.instructionText.trim()) return 'Successor needs an Owner, instructions and a success condition'
    return undefined
  }

  private sameFollowOnEpisode(receipt: FollowOnReceipt, prerequisite: JiraPrerequisite | null) {
    return receipt.link_id === prerequisite?.links[0]?.id && receipt.done_episode === prerequisite?.doneEpisode
  }

  private followOnRetryHold(issue: Issue, receipt: FollowOnReceipt, changes: JiraTrackedChange[]) {
    if (changes.some(change => isFollowOnQueue(change, receipt))) {
      return 'This Done episode already queued the successor. A later return to To Do is preserved.'
    }
    if (issue.owner !== receipt.owner || changes.some(change => change.field !== 'assignee')) {
      return 'Successor status or Owner changed after the automatic Queue was prepared'
    }
    return undefined
  }

  async queueFollowOn(candidate: FollowOnCandidate, apply: boolean): Promise<FollowOnQueueResult> {
    const id = this.id(candidate.id)
    const request = super.request.bind(this)
    const read = () => this.read(id, false, undefined, true, request)
    const initial = await read()
    const withheld = (detail: string) => ({ result: 'follow-on-withheld' as const, detail })
    if (initial.key !== candidate.key || initial.status !== 'To Do') return withheld('Successor identity or To Do status changed')
    const prerequisite = await this.prerequisite(initial, undefined, true)
    const link = this.nativeBlockers(initial)[0]
    const hold = this.followOnHold(initial, prerequisite)
    if (hold || !link) return withheld(hold ?? 'No inward Jira Blocks link')
    const doneEpisode = prerequisite?.doneEpisode
    if (doneEpisode === undefined) return withheld('Jira could not confirm the predecessor Done episode')
    const staged = initial.followOn && this.sameFollowOnEpisode(initial.followOn, prerequisite) ? initial.followOn : undefined
    const retryHistory = staged && await this.statusHistory(initial.id, staged.history, undefined, staged.author, request)
    if (staged && retryHistory) {
      const retryHold = this.followOnRetryHold(initial, staged, retryHistory.changes)
      if (retryHold) return withheld(retryHold)
    }
    if (!apply) return { result: 'follow-on-planned', detail: prerequisite!.reason }

    const { cursor } = retryHistory ?? await this.statusHistory(initial.id, undefined, undefined, undefined, request)
    const author = await this.serviceAccountId()
    if (staged && staged.author !== author) return withheld('Jira service account changed after the automatic Queue was prepared')
    const unlock = await acquireOrderedLock(join(this.root, 'jira-work-writes.lock'))
    try {
      const offers = await request(`issue/${id}/transitions`)
      const transitionId = offeredTransition(offers.transitions, 'Queue', 'Queued')
      if (!transitionId) return withheld('Jira did not offer Queue from To Do')
      const current = await read()
      const sameSuccessor = (issue: Issue, expectedReceipt?: FollowOnReceipt) =>
        isDeepStrictEqual(followOnBasis(initial), followOnBasis(issue)) &&
        isDeepStrictEqual(this.nativeBlockers(issue), [link]) && isDeepStrictEqual(expectedReceipt, issue.followOn)
      if (!sameSuccessor(current, initial.followOn)) {
        return withheld('Successor status, preparation, ownership or blocker changed before Queue')
      }
      const receipt: FollowOnReceipt = staged ?? {
        operation_id: randomUUID(), queued_at: new Date().toISOString(), owner: current.owner!, author,
        link_id: link.id, predecessor_id: link.target_id, predecessor_key: link.target_key, done_episode: doneEpisode, history: cursor,
      }
      const operationId = receipt.operation_id
      checkJiraTransition({ ...current, blocker: false }, { card_id: current.id, operation_id: operationId, verb: 'Queue' })
      const propertyPath = `issue/${id}/properties/${followOnProperty}`
      if (!staged) {
        // Store and verify the receipt before changing status so a restart
        // after Queue can recover pickup without guessing which move applied.
        try {
          const response = await this.response(propertyPath, { method: 'PUT', body: JSON.stringify(receipt) })
          await response.body?.cancel()
        } catch (error) {
          if (isWriteRejection(error)) return { result: 'follow-on-rejected', operationId, detail: this.message(error) }
        }
      }
      const property = await request(propertyPath).catch(() => undefined)
      if (property?.key !== followOnProperty || !isDeepStrictEqual(followOnReceipt.safeParse(property.value).data, receipt)) {
        return { result: 'follow-on-unconfirmed', operationId, detail: 'Jira did not confirm the issue property before automatic Queue' }
      }
      const dispatchHistory = await this.statusHistory(initial.id, cursor, undefined, author, request)
      if (dispatchHistory.changes.some(change => change.field !== 'assignee')) return withheld('Successor status or Owner changed before Queue')
      const currentPrerequisite = await this.prerequisite(current, undefined, true)
      const final = await read()
      if (!sameSuccessor(final, receipt)) return withheld('Successor status, preparation, ownership or blocker changed before Queue')
      const currentHold = this.followOnHold(final, currentPrerequisite)
      if (currentHold) return withheld(currentHold)
      if (currentPrerequisite?.doneEpisode !== doneEpisode) return withheld('Predecessor Done episode changed before Queue')
      try {
        await this.request(`issue/${id}/transitions`, 'POST', {
          transition: { id: transitionId },
          historyMetadata: { type: followOnHistoryType, description: `Queued after ${link.target_key} reached Done`,
            extraData: { operationId, predecessor: link.target_key, linkId: link.id, ...(doneEpisode ? { doneEpisode } : {}) } },
        })
      } catch (error) {
        if (isWriteRejection(error)) return { result: 'follow-on-rejected', operationId, detail: this.message(error) }
      }
      const saved = await read().catch(() => undefined)
      const history = saved?.status === 'Queued' && isDeepStrictEqual(saved.followOn, receipt) &&
        await this.statusHistory(initial.id, receipt.history, undefined, author, request).catch(() => undefined)
      return history && followOnQueueCycle(history.changes, receipt)
        ? { result: 'follow-on-queued', operationId, detail: currentPrerequisite!.reason }
        : { result: 'follow-on-unconfirmed', operationId, detail: 'Jira did not confirm a Queue transition matching the receipt' }
    } finally { await unlock() }
  }

  async followOnPickup(cardId: string, operationId: string, signal?: AbortSignal) {
    const unverified = () => {
      log.warn('workflow', 'Jira follow-on pickup evidence is unavailable', { cardId })
      return { state: 'held' as const }
    }
    try {
      const request = super.request.bind(this)
      const read = () => this.read(this.id(cardId), false, signal, true, request)
      const current = await read()
      const receipt = current.followOn
      if (current.status !== 'Queued' || receipt?.operation_id !== operationId || current.owner !== receipt.owner) {
        return { state: 'ended' as const }
      }
      const { changes } = await this.statusHistory(cardId, receipt.history, signal, receipt.author, request)
      if (!changes.some(change => change.field !== 'assignee')) return { state: 'held' as const }
      const change = followOnQueueCycle(changes, receipt)
      if (!change) return { state: 'ended' as const }
      const link = this.nativeBlockers(current)[0]
      if (link?.id !== receipt.link_id || link.target_id !== receipt.predecessor_id || link.target_key !== receipt.predecessor_key) {
        return { state: 'ended' as const }
      }
      const prerequisite = await this.prerequisite(current, signal)
      if (prerequisite?.state === 'unknown') return unverified()
      const latest = await read()
      if (latest.followOn?.operation_id !== operationId || latest.status !== 'Queued' || latest.owner !== receipt.owner) {
        return { state: 'ended' as const }
      }
      if (this.followOnHold(latest, prerequisite) ||
          this.externalPresent(latest) || latest.malformedBlockerFields || !isDeepStrictEqual(this.nativeBlockers(latest), [link])) return { state: 'held' as const }
      return { state: 'ready' as const, card: await this.projectCard(latest, signal, false), receipt: this.publicFollowOn(receipt, change), actor: followOnActor }
    } catch {
      return unverified()
    }
  }

  async checkMateWriteAccess() {
    const required = ['BROWSE_PROJECTS', 'EDIT_ISSUES', 'ADD_COMMENTS', 'TRANSITION_ISSUES']
    try {
      const permissions = await this.projectPermissions(required)
      const missing = required.filter(key => permissions?.[key]?.havePermission === false)
      if (missing.length) return { outcome: 'denied', code: 'jira-project-permissions', missing }
      if (required.every(key => permissions?.[key]?.havePermission === true)) return { outcome: 'available' }
    } catch (error) {
      if (accessDenied(error)) return { outcome: 'denied', code: 'jira-http-auth' }
    }
    return { outcome: 'unknown', code: 'jira-permissions-unconfirmed' }
  }

  private async projectPermissions(required: string[], signal?: AbortSignal) {
    const revision = this.accessRevision
    const { permissions } = await this.request(`mypermissions?projectId=${this.config.projectId}&permissions=${required.join(',')}`, 'GET', undefined, signal)
    if (permissions?.BROWSE_PROJECTS?.havePermission === false && revision === this.accessRevision) this.discardObservations()
    return permissions
  }

  async eventWaitCards() {
    const ids = new Set<string>()
    const cursors = new Set<string>()
    const blocker = this.config.fields.blockerType.slice('customfield_'.length)
    const jql = `project = ${this.config.projectId} AND status = "Waiting For" AND cf[${blocker}] = "Event" ORDER BY id`
    const signal = AbortSignal.timeout(20_000)
    let nextPageToken: string | undefined
    // Match the existing Jira work census budget during source outages.
    for (let page = 0; page < 20; page++) {
      const result = await this.request('search/jql', 'POST', {
        jql, fields: ['project'], maxResults: 100, ...(nextPageToken ? { nextPageToken } : {}),
      }, signal)
      if (!Array.isArray(result.issues)) throw new Error('Incomplete Jira wait census')
      for (const row of result.issues) {
        if (!nativeId(row.id) || row.fields?.project?.id !== this.config.projectId) throw new Error('Unexpected issue in the Jira wait census')
        ids.add(this.qualified(row.id))
      }
      if (result.isLast === true) return [...ids]
      const cursor = result.nextPageToken
      if (typeof cursor !== 'string' || !cursor || cursors.has(cursor)) throw new Error('Incomplete Jira wait census cursor')
      cursors.add(cursor)
      nextPageToken = cursor
    }
    throw new Error('Jira wait census exceeds the read budget')
  }

  async eventWait(cardId: string): Promise<JiraEventWait | null> {
    const id = this.id(cardId)
    const signal = AbortSignal.timeout(20_000)
    const path = `issue/${id}?fields=${this.boardFields().join(',')}`
    const readIssue = async () => {
      const raw = await this.request(path, 'GET', undefined, signal)
      if (raw.id !== id) throw new Error('Jira wait issue identity changed')
      if (this.evictIfProjectMoved(id, raw) || raw.fields?.project?.id !== this.config.projectId ||
          !Object.values(this.config.issueTypes).includes(raw.fields?.issuetype?.id)) return null
      return this.boardFieldsFrom(raw)
    }
    const issue = await readIssue()
    if (issue?.status !== 'Waiting For') return null
    const blocker = issue.externalBlocker
    const condition = parseWaitCondition(blocker.type, blocker.target, blocker.unblocks_when)
    if (!condition) return null
    const generation = await this.readWaitGeneration(id, signal)
    if (generation === undefined) throw new Error('Jira wait has no verified change revision')
    const confirmed = await readIssue()
    if (!confirmed || confirmed.updated_at !== issue.updated_at) throw new Error('Jira wait changed during its history read')
    return { cardId, issueId: id, key: issue.key, generation, owner: issue.owner, condition }
  }

  async readWaitGeneration(id: string, signal = AbortSignal.timeout(20_000)): Promise<string | undefined> {
    return (await this.readWaitRevision(id, signal)).generation
  }

  private async readWaitRevision(id: string, signal = AbortSignal.timeout(20_000)) {
    const { owner, blockerType, blockerTarget, blockerCondition } = this.config.fields
    const revisionFields = new Set(['status', owner, blockerType, blockerTarget, blockerCondition])
    let offset = 0
    let generation: string | undefined
    let previous: string | null = null
    let stageAuthor: string | undefined
    for (let page = 0; page < 20; page++) {
      const history = await this.request(`issue/${id}/changelog?startAt=${offset}&maxResults=100`, 'GET', undefined, signal)
      if (history.startAt !== offset || !Number.isSafeInteger(history.total) || !Array.isArray(history.values)) {
        throw new Error('Incomplete Jira wait history')
      }
      for (const entry of history.values) {
        if (!nativeId(entry.id) || !Array.isArray(entry.items)) throw new Error('Incomplete Jira wait revision')
        const changes = entry.items.filter((item: ReviewChange) => {
          const field = item.fieldId ?? item.field ?? ''
          if (!revisionFields.has(field)) return false
          if (item.fromString === item.toString) return item.from !== item.to
          if (typeof item.fromString !== 'string' || typeof item.toString !== 'string') return true
          return field !== blockerCondition || !sameWaitComparison(item.fromString, item.toString)
        })
        if (changes.length) {
          previous = generation ?? null
          generation = entry.id
          stageAuthor = changes.every((item: ReviewChange) => !['status', owner].includes(item.fieldId ?? item.field ?? ''))
            ? entry.author?.accountId : undefined
        }
      }
      offset += history.values.length
      if (offset === history.total) return { generation, previous, stageAuthor }
      if (!history.values.length || offset > history.total) break
    }
    throw new Error('Incomplete Jira wait history')
  }

  readTswTargets(keys: readonly string[]) {
    return new CachedObservation<WorkData>(async () => {
      const signal = AbortSignal.timeout(20_000)
      const issues: Issue[] = []
      let complete = true
      for (let offset = 0; offset < keys.length; offset += 4) {
        signal.throwIfAborted()
        const batch = await Promise.all(keys.slice(offset, offset + 4).map(async key => {
          try { return await this.readTswIssue(key, signal, true) }
          catch (error) {
            if (accessDenied(error)) throw error
            if (!(error instanceof JiraWriteError && error.status === 404)) complete = false
            return null
          }
        }))
        issues.push(...batch.filter(issue => issue !== null))
      }
      const cards: WorkCard[] = []
      await this.withDecisionHistoryBudget(issues, 0, async (issue, budget) => {
        try { cards.push(await this.projectCard(issue, budget)) }
        catch (error) {
          if (accessDenied(error)) throw error
          complete = false
        }
      })
      return { observedAt: new Date().toISOString(), coverage: complete ? 'complete' : 'partial',
        data: { dataSourceId: `jira:${this.site}:${this.config.projectId}`, schema: {}, cards, hasMore: !complete,
          truncatedRelations: [], missingSchemaProperties: [], scope: 'Declared TSW targets' } }
    }, 60_000, 120_000, 'Jira dispatch target read failed').get()
  }

  private async readTswIssue(key: string, signal?: AbortSignal, boardOnly = false) {
    if (this.config.projectId !== tswProjectId || !tswKey(key)) throw new JiraWorkInputError('Status sync requires an exact TSW issue key')
    const target = await this.resolveLinkTarget(key, signal)
    if (target.key !== key || target.projectId !== tswProjectId) throw new JiraWorkInputError('Jira key no longer identifies this TSW issue')
    const issue = await this.read(target.id, false, signal, boardOnly)
    if (issue.key !== key) throw new JiraWorkInputError('Jira key changed while reading the TSW issue')
    return issue
  }

  private async scopedChangelogPage(id: string, offset: number, count: number, signal?: AbortSignal, request = this.observationRequest, optionalDecisionHistory = false) {
    signal?.throwIfAborted()
    await this.checkProject(id, signal, request, optionalDecisionHistory)
    const history = await request(`issue/${id}/changelog?startAt=${offset}&maxResults=${count}`, 'GET', undefined, signal, undefined, optionalDecisionHistory ? id : undefined)
    await this.checkProject(id, signal, request, optionalDecisionHistory)
    return history
  }

  private async statusHistoryPage(id: string, offset: number, count: number, signal?: AbortSignal, request = this.observationRequest) {
    return this.historyPage(await this.scopedChangelogPage(id, offset, count, signal, request), offset)
  }

  private async statusHistoryCursor(cardId: string, signal: AbortSignal): Promise<JiraHistoryCursor> {
    const id = this.id(cardId)
    const { total, values } = await this.statusHistoryPage(id, 0, 1, signal)
    if (values.length !== Math.min(total, 1)) throw new Error('Incomplete Jira change history head')
    if (total === 0) return { total, last: null }
    const tail = total === 1 ? { total, values } : await this.statusHistoryPage(id, total - 1, 1, signal)
    if (tail.total !== total || tail.values.length !== 1) throw new Error('Incomplete Jira change history tail')
    return { total, last: tail.values[0]!.id }
  }

  private historyPage(result: Record<string, any>, offset: number) {
    if (!Number.isSafeInteger(result.total) || result.total < 0 || result.startAt !== offset || !Array.isArray(result.values) ||
        result.values.some(entry => !nativeId(entry.id) || !Array.isArray(entry.items))) throw new Error('Incomplete Jira change history')
    return { total: result.total as number, values: result.values as Array<{ id: string; created?: string; author?: { accountId?: string };
      historyMetadata?: { type?: unknown; extraData?: { operationId?: unknown } }; items: Array<Record<string, any>> }> }
  }

  async statusHistory(cardId: string, after: JiraHistoryCursor = { total: 0, last: null }, signal?: AbortSignal, accountId?: string, request = this.observationRequest) {
    const id = this.id(cardId)
    const changes: JiraTrackedChange[] = []
    const descriptions: { occurred_at: string; description: string | null }[] = []
    let offset = Math.max(0, after.total - 1)
    let last = after.last
    let service = accountId
    for (;;) {
      const result = await this.statusHistoryPage(id, offset, 100, signal, request)
      if (result.total < after.total || offset < result.total && !result.values.length ||
          after.total > 0 && offset === after.total - 1 && result.values[0]?.id !== after.last) {
        throw new Error('Jira change history no longer contains the saved baseline')
      }
      for (const entry of result.values.slice(Math.max(0, after.total - offset))) {
        last = entry.id
        for (const item of entry.items) {
          const fieldId = item.fieldId ?? item.field
          if (fieldId === 'description') {
            const description: unknown = item.toString
            descriptions.push({ occurred_at: entry.created ?? '', description: typeof description === 'string' ? description : null })
            continue
          }
          const field = fieldId === this.config.fields.owner ? 'owner' : fieldId
          if (field !== 'status' && field !== 'assignee' && field !== 'owner') continue
          const from = field === 'assignee' ? item.from : item.fromString
          const to = field === 'assignee' ? item.to : item.toString
          // Jira may migrate between native status IDs with the same name.
          if (field === 'status' && (typeof from !== 'string' || typeof to !== 'string') ||
              field === 'assignee' && (from != null && typeof from !== 'string' || to != null && typeof to !== 'string')) {
            throw new Error('Incomplete Jira status, assignee, or Owner history')
          }
          if (from === to) continue
          service ??= await this.serviceAccountId(signal)
          const timestamp = Date.parse(entry.created ?? '')
          const metadata = entry.historyMetadata
          const operationId = field === 'status' && metadata?.type === followOnHistoryType ? metadata.extraData?.operationId : undefined
          changes.push({ field, from: from ?? null, to: to ?? null, byService: entry.author?.accountId === service,
            occurredAt: Number.isFinite(timestamp) ? timestamp : null, entryId: entry.id,
            ...(typeof operationId === 'string' ? { followOnOperationId: operationId } : {}) })
        }
      }
      offset += result.values.length
      if (offset >= result.total) return { cursor: { total: result.total, last }, changes, ...(descriptions.length ? { descriptions } : {}) }
    }
  }

  owns(cardId: string) {
    const identity = jiraWorkIdentity(cardId)
    return identity?.site === this.site && identity.projectId === this.config.projectId
  }

  verifyCardAccess(cardId: string) {
    return this.checkProject(this.id(cardId))
  }

  async readCard(cardId: string, signal?: AbortSignal): Promise<WorkCard> {
    const issue = await this.read(this.id(cardId), false, signal)
    return this.projectCard(issue, signal, true)
  }

  confirmCard(card: WorkCard, evictionRevision: number) {
    this.recordConfirmedCard(card, evictionRevision)
  }

  async patchCardProperties(cardId: string, properties: Record<string, unknown>, expectedStatus?: string, actor?: string): Promise<WorkCard> {
    const id = this.id(cardId)
    const issueProperties: Array<{ key: string; value: { type: 'rich_text'; value: string } }> = []
    let targetStatus: string | undefined
    for (const [name, wire] of Object.entries(properties)) {
      if (name === 'Status') {
        const value = decodeProperty(wire, 'status')
        if (value !== 'In Progress') throw new JiraMappingError('Use transition_work for native Jira status changes')
        targetStatus = value
        continue
      }
      if (![FIRST_MATE_TASKS, 'Delegated To', 'Last touched by'].includes(name)) {
        throw new JiraMappingError('Use kind: "jira_edit" or transition_work for native Jira ticket fields')
      }
      const value = String(decodeProperty(wire, 'rich_text') ?? '')
      const entry = { key: jiraPropertyKey(name), value: { type: 'rich_text' as const, value } }
      if (Buffer.byteLength(JSON.stringify(entry.value), 'utf8') > 32768) {
        throw new JiraMappingError(`${name} exceeds Jira's 32 KiB issue-property limit; nothing was truncated`)
      }
      issueProperties.push(entry)
    }
    const current = await this.read(id)
    if (expectedStatus !== undefined && current.status !== expectedStatus) {
      throw new JiraWorkInputError(`Expected Status ${expectedStatus}, but Jira shows ${current.status}. Read the card and retry.`)
    }
    const matchesProperty = (card: WorkCard, { key, value }: typeof issueProperties[number]) =>
      Object.values(card.properties).some(property => property.id === key && !property.hasMore && property.value === value.value)
    const currentCard = await this.projectCard(current, undefined, false)
    const changes = issueProperties.filter(property => !matchesProperty(currentCard, property))
    const incomplete = (card: WorkCard, reason: string, mayHaveMutated: boolean, code?: string) => {
      this.startFailures.set(card, { reason, mayHaveMutated, code })
      return card
    }
    let transitionId: string | null = null
    if (targetStatus && current.status !== targetStatus) {
      try {
        const prerequisite = await this.prerequisite(current)
        const state = {
          ...current,
          blocker: this.externalPresent(current) || (prerequisite ? prerequisite.state !== 'satisfied' : this.nativeBlockers(current).length > 0),
        }
        checkJiraTransition(state, { card_id: cardId, operation_id: 'start-work', verb: 'Start', evidence: 'Start work' })
        const response = await this.request(`issue/${id}/transitions`)
        transitionId = offeredTransition(response.transitions, 'Start', targetStatus)
        if (!transitionId) throw new JiraMappingError('Jira does not offer the Start transition to In Progress')
      } catch (error) {
        if (accessDenied(error) || error instanceof JiraWriteError && error.status === 404) throw error
        const detail = error instanceof Error ? ` with ${error.message}` : ''
        const code = error instanceof JiraWorkInputError ? 'invalid-work' : error instanceof JiraMappingError ? 'jira-incompatible' : undefined
        const saved = await this.readCard(cardId, AbortSignal.timeout(12_000))
        return incomplete(saved, `Start transition discovery failed${detail}`, false, code)
      }
    }
    let mutated = false, dispatched = false
    let step = 'the project check before writing worker properties'
    try {
      if (changes.length) {
        await this.checkProject(id)
        step = 'the worker property write'
        dispatched = true
        await this.request(`issue/${id}`, 'PUT', { fields: {}, properties: changes })
        mutated = true
      }
      if (transitionId) {
        step = 'the project and worker checks before Start'
        const staged = changes.length ? await this.readCard(cardId, AbortSignal.timeout(12_000)) : currentCard
        const statusChanged = staged.properties.Status?.value !== current.status
        if (statusChanged || !issueProperties.every(property => matchesProperty(staged, property))) {
          return incomplete(staged, statusChanged
            ? 'Tin Star withheld Start because Status changed during readback'
            : 'Tin Star withheld Start because worker or attribution readback did not match', mutated)
        }
        await this.checkProject(id)
        step = 'the Start transition'
        dispatched = true
        await this.request(`issue/${id}/transitions`, 'POST', jiraTransitionBody(transitionId, actor))
        mutated = true
      }
      step = 'the final Start readback'
      return await this.readCard(cardId)
    } catch (error) {
      const transient = (failure: unknown) => failure instanceof JiraWriteError
        ? failure.status === 408 || failure.status === 429 || failure.status >= 500
        : !(failure instanceof JiraWorkInputError)
      if (dispatched || !accessDenied(error)) {
        const signal = AbortSignal.timeout(12_000)
        const saved = await this.readCard(cardId, signal).catch(failure =>
          transient(error) && transient(failure) && !signal.aborted
            ? this.readCard(cardId, signal).catch(() => undefined) : undefined)
        if (saved) {
          const detail = error instanceof Error ? ` with ${error instanceof JiraWriteError ? error.detail : error.message}` : ''
          const rejected = error instanceof JiraWriteError && error.status >= 400 && error.status < 500 && error.status !== 408
          incomplete(saved, `Jira failed during ${step}${detail}`, mutated || dispatched && !rejected)
          if (!rejected && (step === 'the worker property write' && !changes.every(property => matchesProperty(saved, property)) ||
            step === 'the Start transition' && saved.properties.Status?.value !== targetStatus)) {
            throw new JiraStartWriteUnconfirmed(saved)
          }
          return saved
        }
      }
      if (error instanceof JiraWriteError || error instanceof JiraWorkInputError) error.partial = mutated
      throw error
    }
  }

  async handoffCard(cardId: string): Promise<WorkCard> {
    const card = await this.read(this.id(cardId))
    const field = (type: string, value: unknown) => ({ id: null, type, value, hasMore: false })
    return { id: card.id, url: card.url, last_edited_time: card.updated_at, archived: false, in_trash: false,
      properties: { Name: field('title', card.name), Owner: field('select', card.owner), Status: field('status', card.status) } }
  }

  private readonly handoffAttachments = new AsyncLocalStorage<Map<string, JiraSection[]>>()

  withHandoffAttachments<T>(perform: () => T) {
    return this.handoffAttachments.run(new Map(), perform)
  }

  async handoffSections(cardId: string) {
    const id = this.id(cardId)
    const issue = await this.request(`issue/${id}?fields=project,attachment`)
    if (this.evictIfProjectMoved(id, issue) || issue.id !== id || issue.fields?.project?.id !== this.config.projectId) {
      throw new JiraWorkInputError('Ticket is outside the configured Jira project')
    }
    const sections = await this.contractSections(cardId, issue.fields.attachment, undefined, this.fetcher, this.handoffAttachments.getStore())
    await this.checkProject(id)
    return sections
  }

  async appendHandoffSections(cardId: string, sections: Array<{ type: string; text: string }>) {
    const id = this.id(cardId)
    try { await this.checkProject(id) }
    catch (error) { throw new JiraAttachmentPreflightError(this.message(error), { cause: error }) }
    await this.uploadContract(id, sections)
  }

  private message(error: unknown) {
    if (error instanceof JiraWorkInputError || error instanceof JiraWorkUnconfirmed) return error.message
    if (error instanceof JiraWriteError) return error.detail
    return 'Jira request, response or retry record unavailable'
  }

  private saved(issue: Issue, already = false) {
    return { outcome: 'saved' as const, code: already ? 'already-saved' : 'confirmed', card: this.view(issue) }
  }

  private receiptKey(actor: string, operationId: string, namespace = 'jira-work') {
    return JSON.stringify([namespace, this.config.cloudId, this.config.projectId, actor, operationId])
  }

  async writeDispatched(actor: string, operationId: string) {
    return (await this.receipts.get(this.receiptKey(actor, operationId)))?.jiraWork?.dispatched === true
  }

  private async mutate<T extends (ReturnType<JiraWork['saved']> & { message?: string }) | { outcome: 'card-canceled' }, R = never>(
    verb: string, input: WriteInput, actor: string, run: (attempt: Attempt) => Promise<T>, writePolicy?: 'handoff' | 'tend' | 'block' | 'review', preflight?: () => Promise<unknown>,
    replaySaved?: (cardId: string, warning?: string) => Promise<R>,
  ) {
    const key = this.receiptKey(actor, input.operation_id)
    const marker = `tinstar.work.${digest(key)}`
    let pending = false
    let sent = false
    let staged = false
    const cardId = 'card_id' in input ? input.card_id : undefined
    const deadline = writePolicy === 'review' ? Date.now() + 60_000 : undefined
    let unlock: Awaited<ReturnType<typeof acquireLock>> | undefined
    try {
      let preflightComplete = false
      if (preflight) {
        const prior = await this.receipts.get(key)
        if (prior && prior.input !== verb) throw new JiraWorkInputError('Operation ID was used for another operation kind')
        if (!prior?.jiraWork?.dispatched && !prior?.jiraWork?.outcome) {
          await preflight()
          preflightComplete = true
        }
      }
      await mkdir(this.root, { recursive: true, mode: 0o700 })
      // Link and blocker edits share a lock so two local callers cannot create
      // conflicting primaries or overwrite an answer derived from the same read.
      unlock = await acquireOrderedLock(join(this.root, 'jira-work-writes.lock'), deadline)
      const revision = this.accessRevision
      const evictionRevision = this.issueEvictionRevision
      const prior = await this.receipts.get(key)
      if (prior && prior.input !== verb) throw new JiraWorkInputError('Operation ID was used for another operation kind')
      // Older receipts marked refused creates as dispatched and final.
      const refused = verb === 'create' && prior?.jiraWork?.outcome?.outcome === 'not-saved'
      const outcome = refused ? undefined : prior?.jiraWork?.outcome
      if (outcome?.outcome === 'saved') {
        if (!('verb' in input) || input.verb !== 'Answer Decision' || cardId !== outcome.card_id) {
          throw new JiraWorkInputError('Operation ID was used for another Decision')
        }
        if (!replaySaved) throw new JiraWorkInputError('Decision replay is unavailable for this operation')
        return await replaySaved(outcome.card_id, outcome.message)
      }
      const dispatched = !refused && prior?.jiraWork?.dispatched === true
      if (outcome && !(dispatched && outcome.outcome === 'partially-saved' && verb === 'transition'
        && 'verb' in input && ['Reject Review', 'Accept Final', 'Accept Review'].includes(input.verb)
        && actor.startsWith('tinsnips-') && outcome.card_id === cardId)) return outcome
      let waitChangeReason = prior?.jiraWork?.waitChangeReason
      let destination = prior?.jiraWork?.destination
      let history = prior?.jiraWork?.history
      pending = dispatched
      staged = prior?.jiraWork?.staged === true
      if (preflight && !dispatched && !preflightComplete) throw new JiraWorkInputError('Jira dispatch changed during preflight. Retry the same operation.')
      if (!prior) await this.receipts.putJiraWork(key, verb, false, undefined, false, undefined, undefined, undefined, deadline)
      return await run({
        marker, dispatched, staged, destination, history,
        stage: async write => {
          const previouslyStaged = staged
          await this.receipts.putJiraWork(key, verb, false, undefined, true)
          staged = true
          try {
            await write()
          } catch (error) {
            if (isWriteRejection(error)) {
              await this.receipts.putJiraWork(key, verb, false, undefined, previouslyStaged)
              staged = previouslyStaged
              throw error
            }
            if (writePolicy === 'block') throw error
          }
        },
        dispatch: async (to, cursor, reason) => {
          destination = to
          history = cursor
          waitChangeReason = reason
          const dispatchDeadline = writePolicy === 'review' ? Date.now() + ACQUIRE_TIMEOUT_MS : undefined
          await this.receipts.putJiraWork(key, verb, true, undefined, staged, destination, history, reason, dispatchDeadline)
          pending = true
          sent = true
        },
        write: async (path, method, body) => {
          try {
            await this.request(path, method, body)
          } catch (error) {
            if (writePolicy === 'block' && isWriteRejection(error) && error.status === 429) {
              await this.receipts.putJiraWork(key, verb, false, undefined, staged)
              pending = false
              sent = false
              throw error
            }
            if (writePolicy !== 'tend' || error instanceof JiraWorkUnconfirmed) throw error
            const retryable = isWriteRejection(error) ? error.status === 429
              : verb !== 'tend-clear-wait' || decisionWriteNotApplied(error)
            if (retryable) {
              const uncertainLabel = verb === 'tend-label' && !decisionWriteNotApplied(error)
              await this.receipts.putJiraWork(key, verb, uncertainLabel, undefined, false, uncertainLabel ? 'unconfirmed-label' : undefined)
              pending = false
              sent = false
            }
            throw error
          }
        },
        confirm: async (issue, warning) => {
          if (waitChangeReason && cardId) {
            this.onWaitChanged?.({ cardId, reason: waitChangeReason })
            await this.receipts.putJiraWork(key, verb, true, undefined, staged, destination, history)
          }
          const card = await this.projectCard(issue)
          if (revision !== this.accessRevision) throw new JiraWorkUnconfirmed('Jira access changed during the operation')
          if (warning !== false && 'verb' in input && input.verb === 'Answer Decision') {
            await this.receipts.putJiraWork(key, verb, true, { outcome: 'saved', card_id: issue.id, ...(warning ? { message: warning } : {}) })
            if (revision !== this.accessRevision) throw new JiraWorkUnconfirmed('Jira access changed during the operation')
          }
          const result = { ...this.saved(issue, dispatched && !sent), ...(warning ? { message: warning } : {}) }
          this.recordConfirmedCard(card, evictionRevision)
          return result
        },
      })
    } catch (error) {
      if (deadline && error instanceof LockTimeoutError && !pending && !staged) {
        return { outcome: 'not-saved' as const, code: 'jira-unavailable' as const, operation_id: input.operation_id,
          card_id: cardId, message: 'Jira was busy.', busy: true }
      }
      const tend = writePolicy === 'tend'
      if (writePolicy === 'handoff' && sent && error instanceof JiraWriteError && error.method === 'POST' && error.status === 429) {
        await this.receipts.putJiraWork(key, verb, false)
        return { outcome: 'partially-saved' as const, code: 'unconfirmed' as const, operation_id: input.operation_id, message: 'Jira rate-limited the handoff. Retry the same operation.' }
      }
      const rejected = sent && isWriteRejection(error)
      const auditRejected = error instanceof JiraAuditRejected &&
        !((tend || writePolicy === 'block') && error.cause instanceof JiraWriteError && error.cause.status === 429)
      const invalid = writePolicy === 'block'
        ? (error instanceof JiraWorkInputError && !(error instanceof JiraWorkIssueUnavailable)) ||
          (isWriteRejection(error) && error.status !== 429) || auditRejected
        : (error instanceof JiraWorkInputError && !pending) || (tend && (rejected || auditRejected))
      const unconfirmed = (pending || staged) && !rejected
      const repairOp = verb.startsWith('repair-open-marker:')
      const result = {
        outcome: unconfirmed || staged ? 'partially-saved' as const : 'not-saved' as const,
        code: invalid ? 'invalid-work' as const
          : unconfirmed ? 'unconfirmed' as const : 'jira-unavailable' as const,
        operation_id: input.operation_id, ...(!rejected && cardId ? { card_id: cardId } : {}),
        message: invalid && writePolicy === 'block' ? this.message(error) : staged && !pending
          ? `${repairOp ? 'Backup comment may have been saved; Decision Questions was not changed.' : 'Blocker and next check-in may have been saved.'} Check Jira. ${this.message(error)}`
          : unconfirmed ? `Unconfirmed. Check Jira. ${this.message(error)}` : this.message(error),
      }
      if (rejected && verb === 'create') {
        await this.receipts.putJiraWork(key, verb, false)
        return { ...result, [jiraCreateRejected]: true }
      }
      if (rejected || error instanceof JiraCreateContradiction || auditRejected) {
        try {
          await this.receipts.putJiraWork(key, verb, true, result, staged)
        } catch (receiptError) {
          if (writePolicy !== 'review' || !rejected) throw receiptError
        }
      }
      return result
    } finally { await unlock?.() }
  }

  private transitionAudit(input: JiraTransition, actor: string) {
    if ((actor.startsWith('tinsnips-owner:') || actor.startsWith('tinsnips-test:')) && input.evidence
      && (input.evidence.startsWith('Accepted on the review page.') || input.verb === 'Reject Review')) {
      return input.evidence
    }
    const details = [
      input.reason && `Reason: ${input.reason}`, input.evidence && `Evidence: ${input.evidence}`,
      'disposition' in input && input.disposition && `Disposition: ${input.disposition}`, 'live_revision' in input && input.live_revision && `Live revision: ${input.live_revision}`,
    ].filter(Boolean)
    return details.length ? [`${input.verb} via Tin Star (${actor})`, ...details].join('\n') : undefined
  }

  private commentUpdate(note?: string) {
    return note ? { update: { comment: [{ add: { body: jiraText(note) } }] } } : {}
  }

  private async serviceAccountId(signal?: AbortSignal): Promise<string> {
    const { accountId } = await this.request('myself', 'GET', undefined, signal)
    if (typeof accountId !== 'string' || !accountId) throw new Error('Missing Jira service account identity')
    return accountId
  }

  private async commentBaseline(id: string) {
    const ids = (await this.notes(id)).comments.map(comment => comment.id)
    const { serverTime } = await this.request('serverInfo')
    const time = typeof serverTime === 'string' ? Date.parse(serverTime) : NaN
    if (!Number.isFinite(time)) throw new Error('Missing Jira server time')
    return { ids, time }
  }

  private async checkComment(id: string, note: string | undefined, expected?: string | { ids: unknown[]; time: number }) {
    if (!note) return
    const accountId = await this.serviceAccountId()
    if (typeof expected === 'string') {
      await this.checkProject(id)
      const comment = await this.request(`issue/${id}/comment/${expected}`).catch(error => {
        if (error instanceof JiraWriteError && error.status === 404) {
          throw new JiraWorkUnconfirmed('Jira did not confirm the requested comment')
        }
        throw error
      })
      await this.checkProject(id)
      if (comment.id !== expected || comment.visibility != null || text(comment.body) !== note || comment.author?.accountId !== accountId) {
        throw new JiraWorkUnconfirmed('Jira did not confirm the requested comment')
      }
      return
    }
    const page = await this.notes(id)
    if (!expected) {
      const matches = (comment: typeof page.comments[number]) => comment.body === note && comment.author_id === accountId
      let current = page
      let offset = 0
      for (;;) {
        if (current.comments.some(matches)) return
        offset += current.comments.length
        if (offset >= page.total) break
        current = await this.notes(id, offset)
        if (current.total !== page.total) throw new Error('Jira comments changed during readback')
      }
      throw new JiraWorkUnconfirmed('Jira did not confirm the requested comment')
    }
    const matching = page.comments.filter(comment => {
      const createdAt = Date.parse(comment.created_at)
      if (comment.body !== note || comment.author_id !== accountId) return false
      return !expected.ids.includes(comment.id) && createdAt === Date.parse(comment.updated_at) && createdAt >= expected.time
    })
    if (matching.length !== 1) {
      throw new JiraWorkUnconfirmed('Jira did not confirm the requested comment')
    }
  }

  private async findCreated(stamp: string) {
    // Entity properties are not indexed JQL fields without an app. Only scan
    // this small project's results when reconciling an ambiguous create.
    let cursor: string | undefined
    const matches: string[] = [], seen = new Set<string>()
    do {
      const page = await this.request('search/jql', 'POST', {
        jql: `project = ${this.config.projectId} ORDER BY id DESC`, fields: ['project'], properties: [createProperty],
        maxResults: 100, ...(cursor ? { nextPageToken: cursor } : {}),
      })
      if (!Array.isArray(page.issues)) throw new Error('Incomplete Jira create reconciliation')
      for (const row of page.issues) {
        if (row.fields?.project?.id === this.config.projectId && nativeId(row.id) && row.properties?.[createProperty] === stamp) matches.push(row.id)
      }
      if (page.isLast === true) break
      cursor = page.nextPageToken
      if (!cursor || seen.has(cursor) || seen.size >= 20) throw new JiraWorkUnconfirmed('Jira create reconciliation did not finish')
      seen.add(cursor)
    } while (cursor)
    if (matches.length > 1) throw new JiraWorkUnconfirmed('Jira has not confirmed one matching creation; retry with the same operation ID')
    return matches[0]
  }

  create(input: JiraCreate, actor: string, mergeDueDate?: string, beforeDispatch?: () => Promise<unknown>) {
    return this.mutate(mergeDueDate ? 'clawson-merge' : 'create', input, actor, async attempt => {
      const issueType = input.issue_type ?? 'Task'
      const typeId = this.config.issueTypes[issueType]
      if (!typeId) throw new JiraWorkInputError(`Jira ${issueType} is not configured`)
      const stamp = attempt.marker
      let id: string | undefined
      if (attempt.dispatched) {
        id = await this.findCreated(stamp)
        if (!id) throw new JiraWorkUnconfirmed('Jira search did not find the operation property')
      } else {
        await attempt.dispatch()
        const result = await this.request('issue', 'POST', {
          fields: {
            project: { id: this.config.projectId }, issuetype: { id: typeId }, summary: input.name,
            ...(input.description ? { description: jiraText(input.description) } : {}),
            ...(input.owner ? { [this.config.fields.owner]: { value: input.owner } } : {}),
            ...(mergeDueDate ? { duedate: mergeDueDate } : {}),
          },
          properties: [{ key: createProperty, value: stamp }],
        })
        if (!nativeId(result.id)) throw new JiraWorkUnconfirmed('Jira creation returned no immutable issue ID')
        id = result.id
      }
      const issue = await this.read(id, !attempt.dispatched)
      if (!attempt.dispatched && (issue.issue_type !== issueType || issue.status !== 'Backlog' || issue.name !== input.name ||
        issue.description !== (input.description ?? '') || issue.owner !== (input.owner ?? null))) {
        throw new JiraCreateContradiction('Jira creation readback differs from the requested ticket or Backlog default')
      }
      const source = await this.request(`issue/${id}/properties/${createProperty}`)
      if (source.value !== stamp) {
        const message = 'Jira did not confirm the creation receipt'
        throw attempt.dispatched ? new JiraWorkUnconfirmed(message) : new JiraCreateContradiction(message)
      }
      if (mergeDueDate && (issue.issue_type !== issueType || issue.name !== input.name || issue.owner !== input.owner ||
        issue.description !== input.description || issue.due_date !== mergeDueDate)) {
        throw new JiraWorkUnconfirmed('Jira did not confirm the merge handoff fields and due date')
      }
      return attempt.confirm(issue)
    }, mergeDueDate ? 'handoff' : undefined, beforeDispatch)
  }

  private parseCheckInWrite(value: string, enforceNotPast = false) {
    if (calendarDate(value)) {
      if (enforceNotPast && value < checkInCalendarDate(Date.now())) {
        throw new JiraWorkInputError('Choose today or a later date (YYYY-MM-DD) for the next check-in')
      }
      return { isDateTime: false as const, dueDate: value, nextCheckInAt: null, moment: checkInTime(value) }
    }
    if (isoOffsetDateTime(value)) {
      if (!this.config.fields.nextCheckInAt) {
        throw new JiraWorkInputError('Timestamp next_check_in requires fields.nextCheckInAt to be configured')
      }
      const moment = checkInTime(value)
      if (enforceNotPast && moment <= Date.now()) {
        throw new JiraWorkInputError('Choose a future ISO 8601 date-time with offset for the next check-in')
      }
      return {
        isDateTime: true as const,
        dueDate: checkInCalendarDate(moment),
        nextCheckInAt: new Date(moment).toISOString().replace('Z', '+0000'),
        moment,
      }
    }
    throw new JiraWorkInputError(this.config.fields.nextCheckInAt
      ? 'Choose a valid YYYY-MM-DD date or ISO 8601 date-time with offset for the next check-in'
      : 'Choose today or a later date (YYYY-MM-DD) for the next check-in')
  }

  private checkInMatches(issue: Pick<Issue, 'due_date' | 'next_check_in_at'>, expected: ReturnType<JiraWork['parseCheckInWrite']>) {
    if (issue.due_date !== expected.dueDate) return false
    if (!this.config.fields.nextCheckInAt) return true
    if (!expected.isDateTime) return issue.next_check_in_at === null
    return issue.next_check_in_at !== null && checkInTime(issue.next_check_in_at) === expected.moment
  }

  private checkEdit(issue: Issue, input: JiraEdit, assigneeId: string | undefined) {
    const equal = (actual: unknown, expected: unknown) => expected === undefined || isDeepStrictEqual(actual, expected)
    const questions = input.add_questions || input.answers ? readJiraDecisions(issue.decisions) : []
    const blocker = input.blocker === undefined ? undefined : input.blocker ?? { type: null, target: '', unblocks_when: '' }
    const expectedCheckIn = input.next_check_in === undefined ? undefined : this.parseCheckInWrite(input.next_check_in)
    if (!equal(issue.name, input.name) || !equal(issue.description, input.description === null ? '' : input.description) ||
      !equal(issue.owner, input.owner) || !equal(issue.assignee_id, assigneeId) || !equal(issue.externalBlocker, blocker) ||
      (expectedCheckIn && !this.checkInMatches(issue, expectedCheckIn)) ||
      input.add_questions?.some(question => {
        const saved = questions.find(item => item.id === question.id)
        return saved?.question !== question.question || !isDeepStrictEqual(saved.options ?? [], question.options ?? [])
      }) || input.answers?.some(answer => questions.find(item => item.id === answer.id)?.answer !== answer.answer)) {
      throw new JiraWorkUnconfirmed('Jira field readback differs from the requested edit')
    }
  }

  async findAssignableAccount(cardId: string, name: string) {
    const id = this.id(cardId)
    await this.checkProject(id)
    return this.assignableAccount({ issueId: id }, name)
  }

  private async assignableAccount(scope: { issueId: string } | { project: string }, name: string, signal?: AbortSignal) {
    const users = await this.request(`user/assignable/search?${new URLSearchParams({ ...scope, query: name, maxResults: '1000' })}`, 'GET', undefined, signal)
    if (!Array.isArray(users)) throw new Error('Incomplete Jira assignee search')
    const eligible = users.filter(user => user.active === true && typeof user.accountId === 'string' && user.accountId &&
      typeof user.displayName === 'string')
    const matches = new Set(eligible.filter(user => user.displayName === name).map(user => user.accountId as string))
    return matches.size === 1 ? [...matches][0]! : null
  }

  private editDecisionDocument(issue: Issue, input: JiraEdit) {
    const original = issue.decisionDocument
    const headings = [...issue.decisions.matchAll(decisionHeadingPattern)]
    const cleanup: { start: number; end: number; replacement: string; answer: undefined }[] = []
    const ends = headings.map((heading, index) =>
      heading.index + issue.decisions.slice(heading.index, headings[index + 1]?.index).replace(decisionTrailingBlankLines, '').length)
    const lines = normalizedDecisionLines(issue.decisions)
    let offset = 0
    for (const [index, line] of issue.decisions.split('\n').entries()) {
      if (line !== lines[index]) cleanup.push({ start: offset, end: offset + line.length, replacement: lines[index]!, answer: undefined })
      offset += line.length + 1
    }
    const desired = readJiraDecisions(editJiraDecisions(issue.decisions, input))
    if (original == null || typeof original === 'string' || !headings.length) {
      return jiraText(formatJiraDecisions(desired))
    }
    const added = new Set(input.add_questions?.map(question => question.id))
    const answers = new Map(desired.filter(item => !added.has(item.id) && input.answers?.some(answer => answer.id === item.id))
      .map(item => [item.id, item.answer!]))
    const edits = headings.flatMap((heading, index) => {
      const answer = answers.get(heading[1]!)
      if (answer === undefined) return []
      const status = heading.index + heading[0].indexOf('[') + 1
      const end = ends[index]!
      const lines = answer.split('\n')
      return [{ start: status, end: status + 4, replacement: 'Answered', answer: undefined },
        { start: end, end, replacement: '', answer: lines.map((line, i) => ({ type: 'text', text: i ? `    ${line}` : `  Answer: ${line}` })) }]
    })
    edits.push(...cleanup)
    for (const match of issue.decisions.matchAll(leadingDecisionFormatChars)) {
      if (cleanup.some(edit => edit.start === match.index)) continue
      edits.push({ start: match.index, end: match.index + match[0].length, replacement: '', answer: undefined })
    }
    edits.sort((a, b) => a.start - b.start)
    const emptyLine = (at: number) => cleanup.some(edit => edit.start === at && edit.end === at)
    const rewrite = (node: any, start: number, blockAnswer?: number): any[] => {
      const end = start + decisionText(node).length
      if (!edits.some(edit => edit.start <= end && edit.end >= start)) return [node]
      if (node.type === 'hardBreak' && emptyLine(start)) return [{ type: 'text', text: '    ' }, node]
      if (node.type === 'text' || node.type === 'codeBlock') {
        const codeBlock = node.type === 'codeBlock'
        const value = codeBlock ? decisionText(node) : node.text
        const parts: any[] = []
        let offset = start
        const append = (value: string) => {
          if (value) parts.push(codeBlock ? { type: 'text', text: value } : { ...node, text: value })
        }
        for (const edit of edits) {
          if (edit.answer) {
            if (edit.start <= start || edit.start > end || edit.start === blockAnswer) continue
            append(value.slice(offset - start, edit.start - start))
            if (codeBlock) append('\n' + edit.answer.map(line => line.text).join('\n'))
            else parts.push(...edit.answer.flatMap(line => [{ type: 'hardBreak' }, line]))
            offset = edit.start
          } else if (edit.start < end && (edit.end > start || edit.start === start)) {
            append(value.slice(offset - start, Math.max(offset, edit.start) - start))
            if (edit.start >= start) append(edit.replacement)
            offset = Math.min(end, edit.end)
          }
        }
        append(value.slice(offset - start))
        if (codeBlock) {
          if (emptyLine(end)) append('    ')
          const rewritten = parts.map(part => part.text).join('')
          return [rewritten === value ? node : { ...node, content: rewritten ? [{ type: 'text', text: rewritten }] : [] }]
        }
        return parts.length === 1 && parts[0].text === value ? [node] : parts
      }
      const inline = node.type === 'paragraph' || node.type === 'heading'
      if (inline && start === end && emptyLine(start)) return [{ ...node, content: [{ type: 'text', text: '    ' }] }]
      if (!Array.isArray(node.content)) {
        const insertion = edits.find(edit => edit.answer && edit.start !== blockAnswer && edit.start === start + decisionText(node).length)
        return insertion ? [node, ...insertion.answer!.flatMap(line => [{ type: 'hardBreak' }, line])] : [node]
      }
      let offset = start
      const separator = inline ? 0 : 1
      const content = node.content.flatMap((child: { type?: string }) => {
        const end = offset + decisionText(child).length
        const answer = node.type === 'doc' && child.type !== 'codeBlock' ? edits.find(edit => edit.answer && edit.start === end) : undefined
        const result = rewrite(child, offset, answer?.start ?? blockAnswer)
        offset = end + separator
        return answer ? [...result, ...answer.answer!.map(line => ({ type: 'paragraph', content: [line] }))] : result
      })
      if (inline && emptyLine(end)) content.push({ type: 'text', text: '    ' })
      return [{ ...node, content }]
    }
    const [doc] = rewrite(original, 0)
    const content = [...doc.content ?? []]
    if (added.size) {
      if (content.length && !decisionText(doc).endsWith('\n')) content.push({ type: 'paragraph', content: [] })
      content.push(...jiraText(formatJiraDecisions(desired.filter(item => added.has(item.id)))).content)
    }
    const result = { ...doc, content }
    const written = decisionText(result)
    if (hasLeadingDecisionFormatChars(written) || !isDeepStrictEqual(readJiraDecisions(written), desired)) {
      throw new JiraWorkInputError('Could not safely update the Jira Decision document')
    }
    return result
  }

  private async mergeInstructions(note: Awaited<ReturnType<JiraWork['notes']>>['comments'][number], createdAt: number, serviceAccount: () => Promise<string>) {
    if (!note.body) return []
    const lines = note.body.split(/\r?\n/)
    const coordinator = !!note.author_id && coordinatorReviewNote(note.body) && note.author_id === await serviceAccount()
    return (coordinator ? lines.slice(0, 1) : lines).flatMap(line => {
      const request = mergePublication(line, true)
      return request ? [{ ...request, comment: note.id, createdAt, coordinator: coordinator && !request.conditional }] : []
    })
  }

  async tswReviewNote(cardId: string, pull: string): Promise<{ current: string | null | undefined; heads: Set<string>; interveningInstruction?: boolean; comment?: string }> {
    const id = this.id(cardId)
    const signal = AbortSignal.timeout(12_000)
    await this.checkProject(id, signal)
    const after = await this.previousReviewExit(id, signal)
    let account: Promise<string> | undefined
    const instructions: MergeInstruction[] = []
    for await (const comment of this.recentNotes(id, signal)) {
      const createdAt = Date.parse(comment.created_at)
      if (!comment.body || !nativeId(comment.id) || !(createdAt > after)) continue
      instructions.push(...await this.mergeInstructions(comment, createdAt, () => account ??= this.serviceAccountId(signal)))
    }
    const latest = latestMergeInstruction(instructions)
    const heads = new Set(instructions.flatMap(note => note.coordinator && note.url === pull && note.head ? [note.head] : []))
    return latest && (!latest.coordinator || latest.url !== pull)
      ? { current: undefined, heads, interveningInstruction: true, comment: latest.comment }
      : { current: latest?.head, heads, comment: latest?.comment }
  }

  private async *recentNotes(id: string, signal: AbortSignal) {
    let offset = 0
    let boundary: Awaited<ReturnType<JiraWork['notes']>>['comments'][number] | undefined
    let expectedTotal: number | undefined
    for (let page = 0; page < 5; page++) {
      const { comments, total } = await this.notes(id, offset, signal)
      if (expectedTotal !== undefined && (expectedTotal !== total || !isDeepStrictEqual(comments[0], boundary))) {
        throw new Error('Jira comments shifted between pages')
      }
      yield* page ? comments.slice(1) : comments
      if (offset + comments.length >= total) return
      if (comments.length < 2) break
      expectedTotal = total
      boundary = comments.at(-1)
      offset += comments.length - 1
    }
    throw new Error('Jira comments exceed the read budget')
  }

  async editAsMate(
    input: Pick<JiraEdit, 'kind' | 'card_id' | 'operation_id' | 'add_questions' | 'note' | 'next_check_in'> & {
      reserve_for_owner?: z.infer<typeof reserveForOwnerSchema>
      blocker?: JiraExternalBlocker
      manual_exception?: JiraWaitManualException
    },
    actor: string,
    contracts?: InspectorContractReader,
  ) {
    const { blocker, card_id, operation_id, add_questions, note, next_check_in, manual_exception } = input
    const operation = `mate-${digest(operation_id)}`
    const requireOwner = (current: JiraWorkCard) => {
      if (!current.owner) {
        throw new JiraWorkInputError('Set Owner first')
      }
      if (current.owner !== actor) throw new JiraWorkInputError('You may only submit questions or change blockers or check-ins on a card you own')
    }
    if (input.reserve_for_owner) {
      return this.mutate(`mate-reserve:${digest(JSON.stringify(input))}`, input, actor, async attempt => {
        if (blocker || add_questions || note || next_check_in || manual_exception) {
          throw new JiraWorkInputError('Use reserve_for_owner separately so the card stays in review')
        }
        const mark = reserveForOwnerSchema.safeParse(input.reserve_for_owner)
        if (!mark.success) throw new JiraWorkInputError('Name a criterion and a nonempty question for the owner')
        const { criterion_id, question } = mark.data
        if (requestsProof(question) || ownerDecision({ recommendation: { action: 'needs_owner', remaining_question: question } })?.asks !== 'owner') {
          throw new JiraWorkInputError('Requests for work or missing proof cannot be reserved for the owner')
        }
        const id = this.id(card_id)
        let current = await this.read(id)
        requireOwner(this.view(current))
        if (current.status !== reviewStatus) throw new JiraWorkInputError('Reserve a criterion only in Ready for Review')
        if (!attempt.dispatched) {
          const { plan } = await new InspectorReader(this, contracts).readCard(card_id)
          const criterion = plan.find(item => item.criterion_id === criterion_id)
          if (!criterion) {
            throw new JiraWorkInputError('That criterion is not in the card’s review plan')
          }
          const reserved = plan.filter(item => item.owner_reserved)
          if (reserved.length) {
            if (reserved.length === 1 && reserved[0]!.criterion_id === criterion_id && reserved[0]!.owner_reserved === question) {
              return attempt.confirm(current)
            }
            throw new JiraWorkInputError('This card already has a point reserved for the owner')
          }
          const value = [
            ...(current.owner_reservations ?? []).map(item => ({ ...item, superseded: true })),
            { criterion_id, criterion_text: criterion.outcome.expect, question, set_by: actor, set_at: new Date().toISOString() },
          ]
          await attempt.dispatch()
          // A comment also advances the issue's edit time so intake rereads the plan.
          await this.request(`issue/${id}`, 'PUT', { fields: {}, properties: [{ key: ownerReservationsProperty, value }],
            ...this.commentUpdate(`Owner reservation recorded via Tin Star (${actor})`) })
          current = await this.read(id)
        }
        const saved = current.owner_reservations?.find(item => !item.superseded && item.criterion_text && item.criterion_id === criterion_id)
        if (saved?.question !== question || saved.set_by !== actor) throw new JiraWorkUnconfirmed('Jira did not confirm the owner reservation')
        return attempt.confirm(current)
      })
    }
    let sourceStatus: string | undefined
    const authorize: BeforeWrite = current => {
      requireOwner(current)
      if (add_questions && current.status === 'Ready for Review') {
        throw new JiraWorkInputError('Acceptance reviews stay in Ready for Review. Put a separate blocking decision on its own card.')
      }
      if (add_questions && current.status !== 'Decision' &&
          !jiraTransitions['Request Decision'][0].some(status => status === current.status)) {
        throw new JiraWorkInputError(`Decision Questions cannot be submitted from ${current.status}`)
      }
      sourceStatus = current.status
      if (blocker) {
        if (blocker.type === 'Actor' && blocker.target.toLowerCase() === 'will') {
          throw new JiraWorkInputError('Use Decision Questions for requests to Will')
        }
        if (current.blocker !== null) throw new JiraWorkInputError('The card already has a blocker or its blocker could not be verified')
      }
    }
    const edit = await this.edit({
      kind: 'jira_edit', card_id, operation_id: `${operation}-edit`, note, add_questions, blocker, next_check_in,
      manual_exception,
    }, actor, blocker !== undefined || add_questions || next_check_in !== undefined || manual_exception !== undefined ? authorize : undefined, true)
    if (edit.outcome !== 'saved') return { ...edit, operation_id }
    if (!add_questions) return edit

    const readCurrent = () => this.read(this.id(card_id)).catch(() => undefined)
    let current = await readCurrent()
    const partial = (message: string) => ({
      outcome: 'partially-saved', code: 'decision-unconfirmed', operation_id, card_id, status: current?.status, message,
    })
    const questionsOpen = (decisions: string) => {
      let items
      try { items = readJiraDecisions(decisions) } catch { return false }
      return add_questions.every(question => {
        const saved = items.find(item => item.id === question.id)
        return saved?.question === question.question && saved.answer === undefined &&
          isDeepStrictEqual(saved.options ?? [], question.options ?? [])
      })
    }
    const guard = (status: string): BeforeWrite => (current, decisions) => {
      requireOwner(current)
      if (current.status !== status || !questionsOpen(decisions)) {
        throw new JiraWorkInputError('The Jira status or submitted questions changed before the Decision transition')
      }
    }
    if (!current || !questionsOpen(current.decisions)) return partial('Jira did not confirm the submitted open questions')
    if (current.status === 'Decision') return { ...edit, card: this.view(current) }
    if (sourceStatus !== current.status) return partial('Questions saved. Jira is outside Decision and this operation will not move it.')
    if (current.status === 'Backlog') {
      const prioritized = await this.transition({ card_id, operation_id: `${operation}-prioritize`, verb: 'Prioritize' }, actor, guard('Backlog'))
      current = await readCurrent()
      if (prioritized.outcome !== 'saved') return partial(`Questions saved. Prioritize could not be confirmed. ${prioritized.message}`)
      if (current?.status !== 'To Do' && current?.status !== 'Decision') {
        return partial('Questions saved. Jira did not confirm To Do or Decision after Prioritize')
      }
    }
    if (current.status !== 'Decision') {
      const decision = await this.transition({ card_id, operation_id: `${operation}-decision`, verb: 'Request Decision',
        evidence: `Submitted Decision questions ${add_questions.map(question => question.id).join(', ')}`,
      }, actor, guard(current.status))
      current = await readCurrent()
      if (decision.outcome !== 'saved') return partial(`Questions saved. Request Decision could not be confirmed. ${decision.message}`)
    }
    if (current?.status !== 'Decision' || !questionsOpen(current.decisions)) {
      return partial('Jira did not confirm Decision and the submitted open questions')
    }
    return { ...edit, card: this.view(current) }
  }

  private insertDecisionMarkerInAdf(doc: unknown, insertOffset: number, marker: string) {
    const visit = (node: unknown, start: number): { node: unknown; inserted: boolean } => {
      if (!node || typeof node !== 'object' || Array.isArray(node)) return { node, inserted: false }
      const obj = node as Record<string, unknown>
      const type = String(obj.type ?? '')
      if (type === 'text') {
        if (typeof obj.text !== 'string') return { node, inserted: false }
        const end = start + obj.text.length
        if (insertOffset < start || insertOffset >= end) return { node, inserted: false }
        if (Array.isArray(obj.marks) && obj.marks.some(mark => record(mark).type === 'link')) {
          throw new JiraWorkInputError('Cannot repair a Decision header inside a hyperlink')
        }
        const local = insertOffset - start
        return { node: { ...obj, text: obj.text.slice(0, local) + marker + obj.text.slice(local) }, inserted: true }
      }
      if (!Array.isArray(obj.content)) return { node, inserted: false }
      const content = obj.content as unknown[]
      const only = record(content[0])
      const autoLink = only.type === 'text' && typeof only.text === 'string' && /^https?:\/\/\S+$/i.test(only.text) &&
        Array.isArray(only.marks) && only.marks.some(mark => record(mark).type === 'link' && record(record(mark).attrs).href === only.text)
      const indent = type === 'paragraph' && content.length === 1 && (only.type === 'inlineCard' || autoLink)
      const inline = ['paragraph', 'heading', 'codeBlock'].includes(type)
      const separator = inline ? 0 : 1
      let offset = start + (indent ? 4 : 0)
      let inserted = false
      const updated = content.map(child => {
        const len = decisionText(child).length
        let nextChild = child
        if (!inserted && insertOffset >= offset && insertOffset < offset + len) {
          const res = visit(child, offset)
          nextChild = res.node
          inserted = res.inserted
        }
        offset += len + separator
        return nextChild
      })
      return inserted ? { node: { ...obj, content: updated }, inserted: true } : { node, inserted: false }
    }
    const result = visit(doc, 0)
    if (!result.inserted) {
      throw new JiraWorkInputError('Could not safely locate the plain text header for the missing [Open] marker')
    }
    return result.node
  }

  private verifyAdfSingleMarkerInsertion(oldDoc: unknown, newDoc: unknown, marker = ' [Open]') {
    let diffs = 0
    const walk = (a: unknown, b: unknown) => {
      if (a === b) return
      if (Array.isArray(a) || Array.isArray(b)) {
        if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
          throw new JiraWorkInputError('Repaired Jira Decision document structure differs from original')
        }
        for (let i = 0; i < a.length; i++) walk(a[i], b[i])
        return
      }
      if (!a || !b || typeof a !== 'object' || typeof b !== 'object') {
        throw new JiraWorkInputError('Repaired Jira Decision document value differs from original')
      }
      const objA = a as Record<string, unknown>, objB = b as Record<string, unknown>
      const keysA = Object.keys(objA), keysB = Object.keys(objB)
      if (!isDeepStrictEqual(keysA, keysB)) {
        throw new JiraWorkInputError('Repaired Jira Decision document keys differ from original')
      }
      if (objA.type === 'text' && objB.type === 'text' && typeof objA.text === 'string' && typeof objB.text === 'string') {
        for (const key of keysA) {
          if (key !== 'text' && !isDeepStrictEqual(objA[key], objB[key])) {
            throw new JiraWorkInputError('Repaired Jira Decision text formatting differs from original')
          }
        }
        if (objA.text !== objB.text) {
          diffs++
          if (diffs > 1 || objB.text.length !== objA.text.length + marker.length) {
            throw new JiraWorkInputError('Repaired Jira Decision document modified more than one text piece')
          }
          let matches = false
          for (let idx = objB.text.indexOf(marker); idx !== -1; idx = objB.text.indexOf(marker, idx + 1)) {
            if (objB.text.slice(0, idx) + objB.text.slice(idx + marker.length) === objA.text) {
              matches = true
              break
            }
          }
          if (!matches) throw new JiraWorkInputError('Repaired Jira Decision text piece differs outside the inserted marker')
        }
        return
      }
      for (const key of keysA) walk(objA[key], objB[key])
    }
    walk(oldDoc, newDoc)
    if (diffs !== 1) throw new JiraWorkInputError('Repaired Jira Decision document did not modify exactly one text piece')
  }

  private async repairOpenMarker(id: string, input: JiraEdit, actor: string, attempt: Attempt) {
    const repairId = input.repair_open_marker!
    const checkBackupComment = async (expectedHash: string) => {
      const accountId = await this.serviceAccountId()
      const first = await this.notes(id)
      let current = first
      let offset = 0
      for (;;) {
        if (current.comments.some(comment =>
          comment.author_id === accountId && comment.body !== undefined && digest(comment.body) === expectedHash)) {
          return
        }
        offset += current.comments.length
        if (offset >= first.total) break
        current = await this.notes(id, offset)
        if (current.total !== first.total) throw new Error('Jira comments changed during readback')
      }
      throw new JiraWorkUnconfirmed('Jira did not confirm the backup comment')
    }

    if (attempt.dispatched) {
      const [expectedFieldHash, backupCommentHash] = (attempt.destination ?? '').split(':')
      if (!expectedFieldHash || !backupCommentHash) {
        throw new JiraWorkUnconfirmed('Jira repair receipt is incomplete')
      }
      await checkBackupComment(backupCommentHash)
      const current = await this.read(id)
      if (digest(current.decisions) !== expectedFieldHash) {
        throw new JiraWorkUnconfirmed('Jira did not confirm the repaired Decision Questions field')
      }
      readJiraDecisions(current.decisions)
      return attempt.confirm(current)
    }

    const current = await this.read(id)
    if (current.decisionDocument != null && typeof current.decisionDocument !== 'string' &&
      (typeof current.decisionDocument !== 'object' || current.decisionDocument.type !== 'doc' ||
        !Array.isArray(current.decisionDocument.content))) {
      throw new JiraWorkInputError('Incomplete Jira Decision Questions')
    }
    const oldText = current.decisions
    const plan = planDecisionOpenMarkerRepair(oldText, repairId)
    const repairedDocument = typeof current.decisionDocument === 'string'
      ? plan.repairedText
      : this.insertDecisionMarkerInAdf(current.decisionDocument, plan.insertOffset, ' [Open]')
    const expectedText = decisionText(repairedDocument)
    const expectedParsed = verifyDecisionOpenMarkerRepair(oldText, expectedText, repairId, plan.insertOffset)
    if (typeof current.decisionDocument !== 'string') {
      this.verifyAdfSingleMarkerInsertion(current.decisionDocument, repairedDocument)
    }

    const backupComment = `Decision Questions backup before repairing [Open] marker on ${repairId} via Tin Star (${actor})\nOperation: ${input.operation_id}\n\n${oldText}`
    if (backupComment.length > jiraCommentMaxChars) {
      throw new JiraWorkInputError('Decision Questions text is too long to back up in one Jira comment; nothing was changed')
    }

    let postedCommentId: string | undefined
    let baseline: { ids: unknown[]; time: number } | undefined
    if (!attempt.staged) {
      baseline = await this.commentBaseline(id)
      const body = jiraText(backupComment)
      await this.checkProject(id)
      await attempt.stage(async () => {
        const posted = await this.request(`issue/${id}/comment`, 'POST', { body })
        if (nativeId(posted?.id)) postedCommentId = posted.id
      })
    }
    if (postedCommentId || baseline) {
      await this.checkComment(id, backupComment, postedCommentId ?? baseline)
    } else {
      try {
        await this.checkComment(id, backupComment)
      } catch (error) {
        if (!(error instanceof JiraWorkUnconfirmed)) throw error
        const retryBaseline = await this.commentBaseline(id)
        const body = jiraText(backupComment)
        await this.checkProject(id)
        const posted = await this.request(`issue/${id}/comment`, 'POST', { body })
        await this.checkComment(id, backupComment, nativeId(posted?.id) ? posted.id : retryBaseline)
      }
    }

    const latest = await this.read(id)
    if (latest.decisions !== oldText || !isDeepStrictEqual(latest.decisionDocument, current.decisionDocument)) {
      throw new JiraWorkInputError('Decision Questions changed between reading and writing; nothing was changed in the field')
    }

    const expectedFieldHash = digest(expectedText)
    const backupCommentHash = digest(backupComment)
    await attempt.dispatch(`${expectedFieldHash}:${backupCommentHash}`)
    await this.request(`issue/${id}`, 'PUT', { fields: { [this.config.fields.decisions]: repairedDocument } })
    const saved = await this.read(id)
    if (saved.decisions !== expectedText) {
      throw new JiraWorkUnconfirmed('Jira did not confirm the repaired Decision Questions field')
    }
    if (!isDeepStrictEqual(readJiraDecisions(saved.decisions), expectedParsed)) {
      throw new JiraWorkUnconfirmed('Jira readback of repaired Decision Questions did not match expected entries')
    }
    return attempt.confirm(saved)
  }

  edit(input: JiraEdit, actor: string, beforeWrite?: BeforeWrite, mate = false) {
    if (input.repair_open_marker !== undefined && (mate ||
      [input.name, input.owner, input.assignee, input.description, input.blocker, input.add_questions, input.answers, input.next_check_in, input.note, input.manual_exception].some(value => value !== undefined))) {
      return Promise.resolve({
        outcome: 'not-saved' as const,
        code: 'invalid-work' as const,
        operation_id: input.operation_id,
        card_id: input.card_id,
        message: 'repair_open_marker cannot be combined with other edits',
      })
    }
    const verb = input.repair_open_marker !== undefined
      ? `repair-open-marker:${digest(JSON.stringify({ card_id: input.card_id, repair_open_marker: input.repair_open_marker }))}`
      : mate ? `mate-edit:${digest(JSON.stringify(input))}` : 'edit'
    return this.mutate(verb, input, actor, async attempt => {
      const id = this.id(input.card_id)
      if (input.repair_open_marker !== undefined) {
        return this.repairOpenMarker(id, input, actor, attempt)
      }
      const manualNoteLine = input.manual_exception
        ? `Manual wait exception: condition="${input.manual_exception.condition}" | reason="${input.manual_exception.reason}" | accountable_owner="${input.manual_exception.owner}"${input.next_check_in ? ` | next_check_in="${input.next_check_in}"` : ''}`
        : undefined
      const noteBody = [input.note, manualNoteLine].filter(Boolean).join('\n\n')
      const note = noteBody ? `${noteBody}\n\nRecorded via Tin Star (${actor})` : undefined
      if (!note && [input.name, input.owner, input.assignee, input.description, input.blocker, input.add_questions, input.answers, input.next_check_in].every(value => value === undefined)) {
        throw new JiraWorkInputError('Supply a ticket edit or comment')
      }
      const unmonitoredWarning = input.blocker?.type === 'Event' && !input.manual_exception && !this.requireWaitRegistration
        ? unmonitoredEventWaitNotice
        : undefined
      const baseline = !attempt.dispatched && note ? await this.commentBaseline(id) : undefined
      const current = await this.read(id)
      const assigneeId = input.assignee === undefined ? undefined : await this.findAssignableAccount(input.card_id, input.assignee)
      if (assigneeId === null) {
        throw new JiraWorkInputError('Choose one unambiguous assignable Jira user by display name')
      }
      if (attempt.dispatched) {
        this.checkEdit(current, input, assigneeId)
        await this.checkComment(id, note)
        return attempt.confirm(current, unmonitoredWarning)
      }
      if (mate && beforeWrite) await beforeWrite(this.view(current), current.decisions)
      let checkIn: ReturnType<JiraWork['parseCheckInWrite']> | undefined
      if (input.next_check_in !== undefined) {
        if (current.status !== 'Waiting For') throw new JiraWorkInputError('Change the next check-in date only while the ticket is in Waiting For')
        checkIn = this.parseCheckInWrite(input.next_check_in, true)
      }
      if (input.description !== undefined && !input.description?.trim() && current.status === 'Queued') {
        throw new JiraWorkInputError('Return this ticket to To Do before clearing its instructions and success condition')
      }
      if (input.owner === null && !['Backlog', 'Done', 'Canceled'].includes(current.status)) throw new JiraWorkInputError('Owner is required while the ticket is in a work status')
      if (input.blocker && this.nativeBlockers(current).length) throw new JiraWorkInputError('Remove the native Jira blocker before choosing an external blocker')
      validateEventBlockerEditInput(input, {
        requireWaitRegistration: this.requireWaitRegistration,
        blockerChanged: input.blocker !== undefined && !isDeepStrictEqual(current.externalBlocker, input.blocker),
      })
      const mapping = this.config.fields
      const fields: Record<string, unknown> = {}
      if (input.name !== undefined) fields.summary = input.name
      if (input.owner !== undefined) fields[mapping.owner] = input.owner === null ? null : { value: input.owner }
      if (assigneeId !== undefined) fields.assignee = { accountId: assigneeId }
      if (input.description !== undefined) fields.description = input.description === null ? null : jiraText(input.description)
      if (input.blocker !== undefined) Object.assign(fields, this.blockerFields(input.blocker))
      if (checkIn) {
        fields.duedate = checkIn.dueDate
        if (mapping.nextCheckInAt) fields[mapping.nextCheckInAt] = checkIn.nextCheckInAt
      }
      if (input.add_questions || input.answers) fields[mapping.decisions] = this.editDecisionDocument(current, input)
      if (!mate && beforeWrite) {
        const latest = await this.read(id)
        await beforeWrite(this.view(latest), latest.decisions)
      }
      const change = current.status !== 'Waiting For' ? undefined
        : input.owner !== undefined && input.owner !== current.owner ? 'Jira card owner reassigned; old wait listener ended'
        : input.blocker !== undefined && !isDeepStrictEqual(input.blocker, this.externalPresent(current) ? current.externalBlocker : null)
          ? 'Jira card wait blocker changed or cleared; old wait listener ended' : undefined
      await attempt.dispatch(undefined, undefined, change)
      await this.request(`issue/${id}`, 'PUT', { fields, ...this.commentUpdate(note) })
      const saved = await this.read(id)
      await this.checkComment(id, note, baseline)
      this.checkEdit(saved, input, assigneeId)
      if (fields[mapping.decisions] && saved.decisions !== decisionText(fields[mapping.decisions])) {
        throw new JiraWorkUnconfirmed('Jira did not confirm the full Decision Questions field')
      }
      return attempt.confirm(saved, unmonitoredWarning)
    })
  }

  private async postTransitionAudit(id: string, note: string, deferAudit: boolean,
    onDispatch?: (baseline?: { ids: unknown[]; time: number }) => void | Promise<void>,
    rejectionContext = 'Jira confirmed the destination status but rejected the audit comment') {
    const baseline = await this.commentBaseline(id).catch(() => undefined)
    const body = jiraText(note)
    await this.checkProject(id)
    if (deferAudit && (await this.read(id)).status === 'Canceled') return false
    if (onDispatch) await onDispatch(baseline)
    const posted = await this.request(`issue/${id}/comment`, 'POST', { body }).catch(error => {
      if (isWriteRejection(error)) {
        const Rejected = deferAudit ? JiraWorkUnconfirmed : JiraAuditRejected
        throw new Rejected(`${rejectionContext} (HTTP ${error.status}).`, { cause: error })
      }
      return undefined
    })
    const expected = nativeId(posted?.id) ? posted.id : baseline
    if (!expected) throw new JiraWorkUnconfirmed('Jira did not confirm the requested comment')
    await this.checkComment(id, note, expected)
    return true
  }

  async repairTransitionAudit(input: JiraTransition, actor: string, beforeAudit?: BeforeWrite) {
    if (actor.startsWith('tinsnips-') && !beforeAudit) throw new JiraWorkInputError('Review authorization required.')
    let dispatched = false
    const result = await this.mutate('transition', input, actor, async attempt => {
      const note = this.transitionAudit(input, actor)
      if (!attempt.dispatched || !note) throw new JiraWorkInputError('No dispatched transition audit to repair')
      const id = this.id(input.card_id)
      try {
        await this.checkComment(id, note)
      } catch (error) {
        if (!(error instanceof JiraWorkUnconfirmed)) throw error
        if (!await this.postTransitionAudit(id, note, true, async () => {
          if (beforeAudit) {
            const current = await this.read(id)
            await beforeAudit(this.view(current), current.decisions)
          }
          dispatched = true
        })) return { outcome: 'card-canceled' }
      }
      return attempt.confirm(await this.read(id), false)
    })
    return { outcome: result.outcome, dispatched }
  }

  private async verifyBlockHistory(cardId: string, history: JiraHistoryCursor | undefined, waiting: boolean, source?: string) {
    if (!history) throw new JiraWorkInputError('Block dispatch history is missing. Inspect the wait before registering again.')
    const { changes } = await this.statusHistory(cardId, history, AbortSignal.timeout(2_000))
    const moves = changes.filter(change => change.field !== 'assignee')
    if (!waiting && !moves.length) return
    const move = moves[0]
    if (!waiting || moves.length !== 1 || move?.field !== 'status' || !move.byService ||
        move.to !== 'Waiting For' || (source && source !== 'Waiting For' && move.from !== source)) {
      throw new JiraWorkInputError('Jira status or owner changed after Block was dispatched.')
    }
    return move.entryId
  }

  transition(input: JiraTransition, actor: string, beforeWrite?: BeforeWrite, deferAudit = false, handoffPreflight?: () => Promise<unknown>, preferredTransition?: { id?: string; name?: string }, options: { suppressWaitChangeHook?: boolean; blockSource?: string; beforeAudit?: BeforeWrite; reviewMoved?: () => void; ownerGrant?: typeof tinsnipsOwnerGrant; testGrant?: { grant: typeof tinsnipsTestGrant; cards: readonly string[] } } = {}) {
    const testCards = options.testGrant?.grant === tinsnipsTestGrant ? options.testGrant.cards : undefined
    if (Boolean(testCards) !== actor.startsWith('tinsnips-test:')) {
      return Promise.resolve({ outcome: 'not-saved' as const, code: 'invalid-work' as const, operation_id: input.operation_id,
        card_id: input.card_id, message: 'The test identity works only in the test copy.' })
    }
    // MCP review acceptance requires the owner-chatgpt caller name and the owner connection’s
    // credential proof. Without valid proof, MCP treats owner-chatgpt calls as unlabelled.
    // Other caller labels remain self-declared.
    if ((input.verb === 'Accept Review' || input.verb === 'Accept Final') && !isOwnerReviewActor(actor)
      && !(options.ownerGrant === tinsnipsOwnerGrant && actor.startsWith('tinsnips-owner:')) && !testCards) {
      return Promise.resolve(ownerOnlyAcceptRefusal(input.operation_id, input.card_id))
    }
    if (input.verb === 'Block' && (input.listener || input.manual_exception) && !options.suppressWaitChangeHook) {
      return Promise.resolve({
        outcome: 'not-saved' as const,
        code: 'invalid-work' as const,
        operation_id: input.operation_id,
        card_id: input.card_id,
        message: 'Block with listener or manual_exception must be coordinated through Eventer integration.',
      })
    }
    const unmonitoredWarning = input.verb === 'Block' &&
      !options.suppressWaitChangeHook &&
      input.blocker.type === 'Event' &&
      !input.listener &&
      !input.manual_exception &&
      !this.requireWaitRegistration
      ? unmonitoredEventWaitNotice
      : undefined
    const writePolicy = handoffPreflight ? 'handoff' : preferredTransition ? 'tend'
      : options.suppressWaitChangeHook && input.verb === 'Block' ? 'block'
      : options.ownerGrant === tinsnipsOwnerGrant || testCards ? 'review' : undefined
    return this.mutate('transition', input, actor, async attempt => {
      const id = this.id(input.card_id)
      const note = this.transitionAudit(input, actor)
      const wait = input.verb === 'Block' ? jiraWaitSchema.safeParse({ blocker: input.blocker, next_check_in: input.next_check_in }) : undefined
      if (wait && !wait.success) {
        throw new JiraWorkInputError(this.config.fields.nextCheckInAt
          ? 'Block requires a typed external blocker and a next_check_in date (YYYY-MM-DD) or ISO 8601 date-time with offset'
          : 'Block requires a typed external blocker and a next_check_in date (YYYY-MM-DD)')
      }
      const waitCheckIn = wait ? this.parseCheckInWrite(wait.data.next_check_in) : undefined
      const waitMatches = (issue: Issue) => !wait || (!this.nativeBlockers(issue).length &&
        isDeepStrictEqual(issue.externalBlocker, wait.data.blocker) && this.checkInMatches(issue, waitCheckIn!))
      const readDestination = async (destination: string, history?: JiraHistoryCursor) => {
        const issue = await this.read(id)
        if (input.verb === 'Answer Decision') {
          if (!history) throw new JiraWorkUnconfirmed('Jira Decision transition history is unavailable')
          const { changes } = await this.statusHistory(issue.id, history, AbortSignal.timeout(2_000))
          const moves = changes.filter(change => change.field === 'status')
          const first = moves[0]
          if (first?.from !== 'Decision' || first.to !== destination || !first.byService) {
            throw new JiraWorkUnconfirmed('Jira did not confirm the requested Decision transition')
          }
          return this.read(id)
        }
        if (issue.status !== destination) throw new JiraWorkUnconfirmed('Jira did not confirm the requested destination status')
        if (!waitMatches(issue)) throw new JiraWorkUnconfirmed('Jira did not confirm the blocker and next check-in')
        return issue
      }
      if (attempt.dispatched && writePolicy === 'block') {
        const current = await this.read(id)
        if (!waitMatches(current)) throw new JiraWorkInputError('Jira no longer has the staged blocker and next check-in')
        const waiting = current.status === 'Waiting For'
        const generation = await this.verifyBlockHistory(current.id, attempt.history, waiting, options.blockSource)
        if (waiting) {
          if (generation !== await this.readWaitGeneration(id)) throw new JiraWorkInputError('The dispatched wait was replaced.')
          try {
            await this.checkComment(id, note)
          } catch (error) {
            if (!note || !(error instanceof JiraWorkUnconfirmed)) throw error
            await this.postTransitionAudit(id, note, false)
            return attempt.confirm(await readDestination('Waiting For'))
          }
          return attempt.confirm(current)
        }
      } else if (attempt.dispatched) {
        const destination = attempt.destination ?? jiraTransitionDestination(input)
        if (!destination) throw new JiraWorkUnconfirmed('Jira did not confirm the requested destination status')
        try {
          await this.checkComment(id, note)
        } catch (error) {
          if (!(error instanceof JiraWorkUnconfirmed)) throw error
          return attempt.confirm(await readDestination(destination, attempt.history), 'The audit note may be missing from Jira.')
        }
        return attempt.confirm(await readDestination(destination, attempt.history), unmonitoredWarning)
      }
      const response = await this.request(`issue/${id}/transitions`)
      const current = await this.read(id)
      const prerequisite = input.verb === 'Queue' || input.verb === 'Start' || input.verb === 'Resolve Wait' ? await this.prerequisite(current) : undefined
      const state = { ...current, blocker: this.externalPresent(current) ||
        (prerequisite ? prerequisite.state !== 'satisfied' : this.nativeBlockers(current).length > 0) }
      const requested = checkJiraTransition(state, input, {
        skipBlockWaitPolicy: options.suppressWaitChangeHook,
        requireWaitRegistration: this.requireWaitRegistration,
      })
      const to = input.verb === 'Answer Decision' && requested === 'In Progress' &&
        !await this.hasLiveWorker?.(current.id)
        ? checkJiraTransition(state, { ...input, to: 'Queued' }) : requested
      const transitionId = offeredTransition(response.transitions, input.verb, to, preferredTransition)
      if (!transitionId) throw new JiraWorkInputError('Jira does not offer the requested named transition to that status')
      if (wait && this.nativeBlockers(current).length) throw new JiraWorkInputError('Remove the native Jira blocker before choosing an external blocker')
      if (beforeWrite) {
        // The status coordinator verifies the candidate again immediately before Start.
        const followOn = input.verb === 'Start' && current.followOn ? this.publicFollowOn(current.followOn) : undefined
        await beforeWrite(this.view(current, prerequisite, followOn), current.decisions, attempt.staged && waitMatches(current))
      }
      if (testCards) {
        const latest = await this.read(id)
        if (!testCards.includes(latest.key) || !latest.name.startsWith('TEST CARD')) {
          throw new JiraWorkInputError('The test copy may change only its listed cards named TEST CARD.')
        }
      }
      if (wait && !waitMatches(current)) {
        if (attempt.dispatched || (attempt.staged && writePolicy !== 'block')) throw new JiraWorkInputError('The staged wait no longer matches Jira. Check the blocker and next check-in before starting a new operation.')
        // A screenless Jira transition accepts only the transition ID. Commit
        // and verify the complete wait while still in the source status.
        await attempt.stage(() => this.request(`issue/${id}`, 'PUT', {
          fields: {
            ...this.blockerFields(wait.data.blocker),
            duedate: waitCheckIn!.dueDate,
            ...(this.config.fields.nextCheckInAt ? { [this.config.fields.nextCheckInAt]: waitCheckIn!.nextCheckInAt } : {}),
          },
        }))
        const staged = await this.read(id)
        if (!waitMatches(staged)) throw new JiraWorkUnconfirmed('Jira did not confirm the blocker and next check-in before Block')
        if (staged.status !== current.status || staged.owner !== current.owner || staged.assignee_id !== current.assignee_id) {
          throw new JiraWorkInputError('Jira ticket changed after saving the wait fields. Check the ticket before retrying Block.')
        }
      }
      const history = input.verb === 'Answer Decision' || writePolicy === 'block'
        ? await this.statusHistoryCursor(current.id, AbortSignal.timeout(2_000)) : undefined
      const change = !options.suppressWaitChangeHook && (current.status === 'Waiting For' || to === 'Waiting For')
        ? `Jira ${input.verb} transition (${current.status} -> ${to}); old wait listener ended` : undefined
      await attempt.dispatch(to === requested ? undefined : to, history, change)
      await attempt.write(`issue/${id}/transitions`, 'POST', jiraTransitionBody(transitionId, actor)).catch(error => {
        if (preferredTransition || !note || isWriteRejection(error)) throw error
      })
      const saved = await readDestination(to, history)
      if (!note) return attempt.confirm(saved, unmonitoredWarning)
      // Persist the confirmed destination before the independent comment request.
      if (writePolicy === 'review') options.reviewMoved?.()
      try {
        if (!await this.postTransitionAudit(id, note, deferAudit, options.beforeAudit && (async () => {
          const latest = await this.read(id)
          await options.beforeAudit!(this.view(latest), latest.decisions)
        }))) {
          throw new JiraWorkUnconfirmed('Jira ticket was canceled before the audit comment could be posted')
        }
      } catch (error) {
        if (writePolicy === 'review' && options.beforeAudit)
          return attempt.confirm(saved, 'The review comment was not confirmed.')
        throw error
      }
      // A worker may already have started. The review move and its note were both read back.
      const verifiedSaved = writePolicy === 'review' ? saved : await readDestination(to, history)
      return attempt.confirm(verifiedSaved, unmonitoredWarning)
    }, writePolicy, handoffPreflight, async (cardId, warning): Promise<(ReturnType<JiraWork['saved']> & { message?: string }) |
      { outcome: 'saved'; code: 'already-saved'; message: string }> => {
      const revision = this.accessRevision
      const issue = await this.read(this.id(cardId)).catch(() => undefined)
      if (!issue || revision !== this.accessRevision) {
        return { outcome: 'saved' as const, code: 'already-saved' as const,
          message: [warning, 'Current Jira card unavailable.'].filter(Boolean).join(' ') }
      }
      return { ...this.saved(issue, true), ...(warning ? { message: warning } : {}) }
    })
  }

  private async resolveLinkTarget(key: string, signal?: AbortSignal) {
    const target = await this.request(`issue/${key}?fields=project`, 'GET', undefined, signal)
    if (!nativeId(target.id) || typeof target.key !== 'string' || !nativeId(target.fields?.project?.id)) {
      throw new JiraWorkInputError('Jira did not resolve the link target identity')
    }
    return { id: target.id, key: target.key, projectId: target.fields.project.id }
  }

  private async writeLink(path: string, method: 'POST' | 'DELETE', body?: unknown) {
    const response = await this.response(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    await response.body?.cancel()
  }

  link(input: JiraLink, actor: string) {
    return this.mutate('link', input, actor, async attempt => {
      const id = this.id(input.card_id)
      let card = await this.read(id)
      if (input.action === 'remove') {
        if (!input.link_id || input.target_key || input.type || input.direction) throw new JiraWorkInputError('Remove requires only the link ID from this ticket')
        const present = card.links.some(link => link.id === input.link_id)
        if (attempt.dispatched) {
          if (present) throw new JiraWorkUnconfirmed('Jira has not confirmed removal of the link')
          return attempt.confirm(card)
        }
        if (!present) throw new JiraWorkInputError('This ticket does not have that link ID')
        await attempt.dispatch()
        await this.writeLink(`issueLink/${input.link_id}`, 'DELETE')
        card = await this.read(id)
        if (card.links.some(link => link.id === input.link_id)) throw new JiraWorkUnconfirmed('Jira has not confirmed removal of the link')
        return attempt.confirm(card)
      }
      if (!input.target_key || !input.type || !input.direction || input.link_id) {
        throw new JiraWorkInputError('Add requires target_key, native link type and direction as shown from this ticket')
      }
      const target = await this.resolveLinkTarget(input.target_key)
      if (target.id === id) throw new JiraWorkInputError('Choose another Jira issue')
      const matches = (issue: Issue) => issue.links.some(link => link.target_id === target.id && link.type === input.type && link.direction === input.direction)
      if (!attempt.dispatched && !matches(card)) {
        const types = await this.request('issueLinkType')
        const type = types.issueLinkTypes?.find((candidate: Record<string, any>) => candidate.name === input.type)
        if (!nativeId(type?.id) || typeof type[input.direction] !== 'string') throw new JiraWorkInputError('Choose an available native Jira link type')
        if (type.id === this.config.blocksLinkTypeId) {
          if (input.direction === 'inward' && this.blocker(card)) {
            throw new JiraWorkInputError('Clear the current primary blocker before adding another')
          }
          if (input.direction === 'outward' && target.projectId === this.config.projectId &&
            this.blocker(await this.read(target.id))) {
            throw new JiraWorkInputError('Clear the current primary blocker before adding another')
          }
        }
        await attempt.dispatch()
        const pair = input.direction === 'inward'
          ? { inwardIssue: { key: target.key }, outwardIssue: { id } }
          : { inwardIssue: { id }, outwardIssue: { key: target.key } }
        await this.writeLink('issueLink', 'POST', { ...pair, type: { id: type.id } })
        card = await this.read(id)
      }
      if (!matches(card)) throw new JiraWorkUnconfirmed('Jira has not confirmed the requested link')
      return attempt.confirm(card)
    })
  }

  private recordConfirmedCard(card: WorkCard, evictionRevision: number) {
    if (this.issueEvictedSince(card.id, evictionRevision)) return
    if (this.confirmed.size >= 100) this.confirmed.delete(this.confirmed.keys().next().value!)
    this.confirmed.set(card.id, { card, until: Date.now() + 120_000 })
    const eviction = this.issueEvictions.get(card.id)
    if (eviction) eviction.readmitted = true
    const update = (observation: CachedObservation<WorkData>, current?: WorkCard) => {
      observation.updateData(data => {
        const prior = data.cards.find(item => item.id === card.id)
        if (prior ? Date.parse(prior.last_edited_time) > Date.parse(card.last_edited_time) : !current) return data
        return { ...data, cards: [...data.cards.filter(item => item.id !== card.id), ...(current ? [current] : [])] }
      }, false, 'recheck-partial')
    }
    update(this.observation, card)
    for (const { scope, observation } of this.scoped.values()) {
      update(observation, scopeMatches(card, scope) ? card : undefined)
    }
    this.onObservationChanged?.()
  }

  private async confirmSavedIssue(issue: Issue, evictionRevision: number) {
    const card = await this.projectCard(issue, undefined, true)
    this.recordConfirmedCard(card, evictionRevision)
  }

  private parseDecisionItems(document: unknown) {
    if (document == null) return []
    if (typeof document !== 'string' && (typeof document !== 'object' || !('type' in document) ||
      (document as { type?: unknown }).type !== 'doc' || !('content' in document) || !Array.isArray((document as { content?: unknown }).content))) {
      throw new JiraWorkInputError('Incomplete Jira Decision Questions')
    }
    return displayDecisions(document).items
  }

  private async notifyCoordinator(
    notify: ((note: { finding_key: string; first_seen_at: number; owner?: string; subject: string; body: string }, actor: string) => Promise<{ saved: boolean; error: string | null; home: string | null; pending?: true }>) | undefined,
    receiptKey: string,
    actor: string,
    owner: string | null,
    subject: string,
    body: string,
  ): Promise<NonNullable<DecisionToolReceiptState['notification']>> {
    if (!notify) return { state: 'unavailable', error: 'Coordinator inbox bridge is not configured' }
    try {
      const delivery = await notify({
        finding_key: `decision:${receiptKey}`,
        first_seen_at: 0,
        ...(owner ? { owner } : {}),
        subject,
        body,
      }, actor)
      if (delivery.saved) return { state: 'delivered', home: delivery.home }
      if (delivery.pending) return { state: 'queued', detail: 'Queued for coordinator inbox delivery over the Ask bridge' }
      return { state: 'unavailable', error: delivery.error ?? 'Coordinator inbox delivery unavailable' }
    } catch (error) {
      return { state: 'unavailable', error: error instanceof Error ? error.message : 'Coordinator inbox delivery failed' }
    }
  }

  private async replayDecisionOutcome<T extends object>(cardId: string, metadata: T, read: (id: string) => Promise<Issue>) {
    const revision = this.accessRevision
    const issue = await read(this.id(cardId)).catch(() => undefined)
    const outcome = { ...metadata, outcome: 'saved' as const, code: 'already-saved' as const }
    if (!issue || revision !== this.accessRevision) {
      return { ...outcome, message: 'Current Jira card unavailable.' }
    }
    return { ...outcome, card: this.view(issue) }
  }

  private async dispatchDecisionWrite(
    state: DecisionToolReceiptState,
    field: 'edit_dispatched' | 'transition_dispatched',
    saveState: () => Promise<void>,
    write: () => Promise<unknown>,
  ) {
    state[field] = true
    await saveState()
    try {
      await write()
    } catch (error) {
      if (decisionWriteNotApplied(error)) {
        state[field] = false
        await saveState()
        throw error
      }
      if (field === 'edit_dispatched') throw error
    }
  }

  private checkDecisionOwner(issue: Issue, state: DecisionToolReceiptState) {
    if (issue.owner !== state.owner) throw new JiraWorkUnconfirmed('Jira did not preserve the original Owner')
  }

  private async runDecisionTransition(current: Issue, actor: string, state: DecisionToolReceiptState, saveState: () => Promise<void>, read: (id: string) => Promise<Issue>, canMove?: (issue: Issue) => boolean) {
    const { id: cardId, issue_id: id } = current
    this.checkDecisionOwner(current, state)
    if (!state.transition_dispatched) {
      if (current.status !== 'Decision') throw new JiraWorkUnconfirmed('Jira ticket is no longer in Decision')
      const offers = await this.request(`issue/${id}/transitions`)
      const transitionId = offeredTransition(offers.transitions, 'Answer Decision', 'Queued')
      if (!transitionId) throw new JiraWorkInputError('Jira does not offer Answer Decision to Queued')
      const history = await this.statusHistoryCursor(cardId, AbortSignal.timeout(2_000))
      if (canMove) {
        const live = await read(id)
        this.checkDecisionOwner(live, state)
        if (live.status !== 'Decision') throw new JiraWorkUnconfirmed('Jira ticket is no longer in Decision')
        if (!canMove(live)) return live
      }
      state.history = history
      await this.dispatchDecisionWrite(state, 'transition_dispatched', saveState,
        () => this.request(`issue/${id}/transitions`, 'POST', jiraTransitionBody(transitionId, actor)))
    }
    if (!state.history) throw new JiraWorkUnconfirmed('Jira Decision transition history is unavailable')
    const { changes } = await this.statusHistory(cardId, state.history, AbortSignal.timeout(2_000))
    const first = changes.filter(change => change.field === 'status')[0]
    if (first?.from !== 'Decision' || first.to !== 'Queued' || !first.byService) {
      throw new JiraWorkUnconfirmed('Jira did not confirm the transition from Decision to Queued')
    }
    const saved = await read(id)
    this.checkDecisionOwner(saved, state)
    return saved
  }

  private async ensureDecisionComment(id: string, note: string, state: DecisionToolReceiptState, saveState: () => Promise<void>) {
    if (state.comment_posted) return
    try {
      await this.checkComment(id, note)
    } catch (error) {
      if (!(error instanceof JiraWorkUnconfirmed)) throw error
      await this.postTransitionAudit(id, note, false)
    }
    state.comment_posted = true
    await saveState()
  }

  async nextDecision(signal = AbortSignal.timeout(20_000)) {
    const { owner, decisions } = this.config.fields
    const fields = ['project', 'status', 'summary', owner, decisions].join(',')
    const revision = this.accessRevision
    const seenCursors = new Set<string>()
    let cursor: string | undefined
    try {
      while (true) {
        signal.throwIfAborted()
        const result = await this.request('search/jql', 'POST', {
          jql: `project = ${this.config.projectId} AND status = "Decision" ORDER BY id`,
          fields: ['id'],
          maxResults: 100,
          ...(cursor ? { nextPageToken: cursor } : {}),
        }, signal)
        if (!Array.isArray(result.issues)) throw new Error('Incomplete Jira Decision search')
        for (const row of result.issues) {
          const id = row?.id
          if (!nativeId(id)) throw new Error('Incomplete Jira Decision search issue')
          const live = await this.readExactIssue(id, fields, signal, { evictionRecheck: this.issueEvictions.has(this.qualified(id)) }).catch(error => {
            if (error instanceof JiraWriteError && error.status === 404) return null
            throw error
          })
          if (!live || this.evictIfProjectMoved(id, live, true)) continue
          const f = live.fields
          if (live.id !== id || f?.project?.id !== this.config.projectId || !nonempty(f.status?.name)) {
            throw new Error('Incomplete Jira Decision issue identity or status')
          }
          if (f.status.name !== 'Decision') continue
          if (!nonempty(live.key) || !nonempty(f.summary) || (f[owner] != null && !nonempty(f[owner].value))) {
            throw new Error('Incomplete Jira Decision issue')
          }
          let items: ReturnType<JiraWork['parseDecisionItems']> = []
          let flag: 'no-questions' | 'already-satisfied' | 'unreadable-questions' | undefined
          try {
            if (Object.hasOwn(f, decisions)) items = this.parseDecisionItems(f[decisions])
            else flag = 'unreadable-questions'
          } catch {
            flag = 'unreadable-questions'
          }
          const open = items.filter(item => item.answer === undefined)
          if (!flag && !open.length) flag = items.length ? 'already-satisfied' : 'no-questions'
          if (revision !== this.accessRevision) throw new Error('Jira access changed during the read')
          return jiraWorkReadback({
            outcome: 'available' as const,
            card: {
              card_id: this.qualified(id),
              key: live.key,
              title: f.summary,
              status: f.status.name,
              owner: f[owner]?.value ?? null,
              url: `${this.config.url}/browse/${encodeURIComponent(live.key)}`,
            },
            open_questions: open.map(item => ({
              id: item.id,
              question: item.question,
              options: item.options ?? [],
              recommendation: extractDecisionRecommendation(item),
            })),
            ...(flag ? { flag } : {}),
          })
        }
        if (revision !== this.accessRevision) throw new Error('Jira access changed during the read')
        if (result.isLast === true) return { outcome: 'empty' as const, card: null, open_questions: [] }
        cursor = result.nextPageToken
        if (typeof cursor !== 'string' || !cursor || seenCursors.has(cursor)) throw new Error('Invalid Jira Decision search cursor')
        seenCursors.add(cursor)
      }
    } catch (error) {
      return { outcome: 'unavailable' as const, message: this.message(error) }
    }
  }

  async answerDecision(
    input: AnswerDecisionToolInput,
    actor: string,
    options: {
      notify?: Parameters<JiraWork['notifyCoordinator']>[0]
      audit?: (cardId: string, type: string, detail: unknown) => Promise<void> | void
      onChanged?: (card: Issue) => void
    } = {},
  ) {
    const read = (id: string) => this.read(id, true, undefined, false, this.observationRequest, 'answer')
    let id: string
    try { id = this.id(input.card_id) }
    catch (error) { return { outcome: 'not-saved' as const, code: 'invalid-work' as const, operation_id: input.operation_id, card_id: input.card_id, message: this.message(error) } }
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    const unlock = await acquireOrderedLock(join(this.root, 'jira-work-writes.lock'))
    const key = this.receiptKey(actor, input.operation_id, 'answer_decision')
    const signature = digest(JSON.stringify({
      kind: 'answer_decision', card_id: input.card_id, question_id: input.question_id,
      answer: input.answer, chosen_option: input.chosen_option ?? null,
    }))
    let state: DecisionToolReceiptState | undefined
    const saveState = async () => { if (state) await this.receipts.putDecisionTool(key, 'answer_decision', state) }
    try {
      const revision = this.accessRevision
      const evictionRevision = this.issueEvictionRevision
      const prior = await this.receipts.get(key)
      if (prior) {
        if (prior.input !== 'answer_decision' || prior.decisionTool?.signature !== signature) {
          return { outcome: 'not-saved' as const, code: 'invalid-work' as const, operation_id: input.operation_id, card_id: input.card_id, message: 'Operation ID was used for another decision or different inputs' }
        }
        if (prior.decisionTool.outcome) return await this.replayDecisionOutcome(input.card_id, {
          operation_id: input.operation_id,
          question_id: input.question_id,
          moved_to_queued: !!prior.decisionTool.transition_dispatched,
          remaining_open_questions: prior.decisionTool.outcome.remaining_open_questions ?? [],
          ...(prior.decisionTool.notification ? { notification: prior.decisionTool.notification } : {}),
        }, read)
        state = { ...prior.decisionTool }
      }
      const current = await read(id)
      if (!state?.edit_dispatched) {
        if (current.status !== 'Decision') throw new JiraWorkInputError('Ticket must be in Decision status to answer a decision')
        const items = readJiraDecisions(current.decisions)
        const target = items.find(item => item.id === input.question_id)
        if (!target) throw new JiraWorkInputError(`Unknown question ${input.question_id}`)
        if (target.answer !== undefined) throw new JiraWorkInputError(`Question ${input.question_id} is already answered`)
        if (!items.some(item => item.id !== input.question_id && item.answer === undefined)) {
          const offers = await this.request(`issue/${id}/transitions`)
          if (!offeredTransition(offers.transitions, 'Answer Decision', 'Queued')) {
            throw new JiraWorkInputError('Jira does not offer Answer Decision to Queued')
          }
        }
      }
      state ??= { signature, owner: current.owner, when: new Date().toISOString() }
      this.checkDecisionOwner(current, state)
      const note = [
        `Answer Decision (${input.question_id}) via Tin Star (${actor})`,
        `At: ${state.when}`,
        `Operation: ${input.operation_id}`,
        ...(input.chosen_option ? [`Chosen option: ${input.chosen_option}`] : []),
        `Owner words: ${input.answer}`,
      ].join('\n')

      if (!state.edit_dispatched) {
        const fields = {
          [this.config.fields.decisions]: this.editDecisionDocument(current, {
            kind: 'jira_edit', card_id: input.card_id, operation_id: input.operation_id,
            answers: [{ id: input.question_id, answer: input.answer }],
          }),
        }
        await this.dispatchDecisionWrite(state, 'edit_dispatched', saveState,
          () => this.request(`issue/${id}`, 'PUT', { fields }))
      }
      const openQuestions = (issue: Issue) => {
        const items = readJiraDecisions(issue.decisions)
        if (items.find(item => item.id === input.question_id)?.answer !== input.answer) {
          throw new JiraWorkUnconfirmed('Jira did not confirm the answered Decision question')
        }
        return items.filter(item => item.answer === undefined).map(item => item.id)
      }
      let saved = await read(id)
      this.checkDecisionOwner(saved, state)
      let remainingOpen = openQuestions(saved)
      if (state.transition_dispatched || (!state.audited && !remainingOpen.length)) {
        saved = await this.runDecisionTransition(saved, actor, state, saveState, read, live => !openQuestions(live).length)
        remainingOpen = openQuestions(saved)
      }
      const movedToQueued = !!state.transition_dispatched
      await this.ensureDecisionComment(id, note, state, saveState)
      if (movedToQueued && !state.notified) {
        state.notification = await this.notifyCoordinator(
          options.notify, key, actor, saved.owner,
          `Decision answered on ${saved.key} (${saved.owner ?? 'Unassigned'}) — moved to Queued`,
          [
            `Card: ${saved.key} (${saved.url})`,
            `Title: ${saved.name}`,
            `Owner: ${saved.owner ?? 'Unassigned'}`,
            `Question: ${input.question_id}`,
            ...(input.chosen_option ? [`Chosen option: ${input.chosen_option}`] : []),
            `Owner words: ${input.answer}`,
            `Answered by: ${actor} at ${state.when}`,
            `Status: Decision -> Queued`,
          ].join('\n'),
        )
        state.notified = true
        await saveState()
      }
      if (!state.audited) {
        const auditDetail = {
          who: actor,
          when: state.when,
          what: {
            operation_id: input.operation_id,
            card_id: input.card_id,
            key: saved.key,
            question_id: input.question_id,
            chosen_option: input.chosen_option ?? null,
            answer: input.answer,
            moved_to_queued: movedToQueued,
            owner: saved.owner,
          },
        }
        await options.audit?.(input.card_id, 'decision-answered', auditDetail)
        state.audited = true
        await saveState()
      }
      if (revision !== this.accessRevision) throw new JiraWorkUnconfirmed('Jira access changed during the operation')
      await this.confirmSavedIssue(saved, evictionRevision)
      options.onChanged?.(saved)
      state.outcome = { remaining_open_questions: remainingOpen }
      await saveState()
      return {
        outcome: 'saved' as const,
        code: 'confirmed' as const,
        operation_id: input.operation_id,
        question_id: input.question_id,
        moved_to_queued: movedToQueued,
        remaining_open_questions: remainingOpen,
        ...(state.notification ? { notification: state.notification } : {}),
        card: this.view(saved),
      }
    } catch (error) {
      const dispatched = !!(state?.edit_dispatched || state?.transition_dispatched)
      const result = {
        outcome: (dispatched ? 'partially-saved' : 'not-saved') as 'partially-saved' | 'not-saved',
        code: (error instanceof JiraWorkInputError && !dispatched ? 'invalid-work'
          : dispatched ? 'unconfirmed' : 'jira-unavailable') as 'invalid-work' | 'unconfirmed' | 'jira-unavailable',
        operation_id: input.operation_id,
        card_id: input.card_id,
        message: dispatched ? `Unconfirmed. Check Jira and retry with the same operation_id. ${this.message(error)}` : this.message(error),
      }
      return result
    } finally {
      await unlock()
    }
  }

  private async readAttachmentInventory(id: string, signal?: AbortSignal): Promise<JiraAttachmentSummary[]> {
    const raw = await this.readExactIssue(id, 'project,attachment', signal)
    if (this.evictIfProjectMoved(id, raw) || raw.id !== id || raw.fields?.project?.id !== this.config.projectId) {
      throw new JiraWorkInputError('Ticket is outside the configured Jira project')
    }
    if (!Array.isArray(raw.fields?.attachment)) throw new Error('Jira attachment inventory unavailable')
    return raw.fields.attachment
      .filter((item: Record<string, unknown>) => nativeId(item.id))
      .map((item: Record<string, unknown>) => {
        const attachmentId = String(item.id)
        const filename = typeof item.filename === 'string' && item.filename.trim()
          ? item.filename
          : `attachment-${attachmentId}`
        const mimeType = typeof item.mimeType === 'string' && item.mimeType.trim()
          ? item.mimeType
          : attachmentMimeType(filename)
        const size = typeof item.size === 'number' && Number.isFinite(item.size) && item.size >= 0
          ? item.size
          : 0
        const createdAt = typeof item.created === 'string' && item.created.trim() ? item.created : null
        const authorObj = record(item.author)
        const author = typeof authorObj.displayName === 'string' && authorObj.displayName.trim()
          ? authorObj.displayName
          : typeof authorObj.accountId === 'string' && authorObj.accountId.trim()
            ? authorObj.accountId
            : null
        return { id: attachmentId, filename, mime_type: mimeType, size, created_at: createdAt, author,
          ...(typeof authorObj.accountId === 'string' && authorObj.accountId ? { author_id: authorObj.accountId } : {}) }
      })
  }

  async listAttachments(cardId: string, signal?: AbortSignal): Promise<JiraAttachmentSummary[]> {
    const id = this.id(cardId)
    return this.readAttachmentInventory(id, signal)
  }

  async readAttachmentContent(
    cardId: string,
    attachmentId: string,
    maxBytes = jiraAttachmentMaxBytes,
    signal?: AbortSignal,
  ): Promise<{ attachment: JiraAttachmentSummary; content: Buffer }> {
    const id = this.id(cardId)
    if (!nativeId(attachmentId)) throw new JiraWorkInputError('Invalid Jira attachment ID')
    const limit = Math.min(Math.max(1, Math.floor(maxBytes)), jiraAttachmentMaxBytes)
    const attachments = await this.readAttachmentInventory(id, signal)
    const attachment = attachments.find(item => item.id === attachmentId)
    if (!attachment) throw new JiraAttachmentNotFoundError('Attachment does not belong to this Jira card')
    if (attachment.size > limit) {
      throw new JiraAttachmentTooLargeError(`Attachment exceeds the ${limit} byte read limit (${attachment.size} bytes)`)
    }
    const response = await this.response(`attachment/content/${attachmentId}?redirect=false`, { method: 'GET', signal })
    const reader = response.body?.getReader()
    if (!reader) throw new Error('Jira attachment response missing')
    const chunks: Uint8Array[] = []
    let bytes = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        bytes += value.length
        if (bytes > limit) {
          throw new JiraAttachmentTooLargeError(`Attachment exceeds the ${limit} byte read limit`)
        }
        chunks.push(value)
      }
    } finally {
      await reader.cancel().catch(() => {})
    }
    return { attachment, content: Buffer.concat(chunks) }
  }

  /**
   * Owner-only streamed attachment read for TinSnips playback.
   * Separate from the 10 MB buffered read so long recordings can play with Range requests.
   */
  async streamAttachmentContent(
    cardId: string,
    attachmentId: string,
    options: { range?: string; maxBytes?: number; signal?: AbortSignal } = {},
  ): Promise<{ attachment: JiraAttachmentSummary; status: number; headers: Record<string, string>; body: ReadableStream<Uint8Array> | null }> {
    const id = this.id(cardId)
    if (!nativeId(attachmentId)) throw new JiraWorkInputError('Invalid Jira attachment ID')
    const limit = options.maxBytes ?? tinsnipsMediaMaxBytes
    const attachments = await this.readAttachmentInventory(id, options.signal)
    const attachment = attachments.find(item => item.id === attachmentId)
    if (!attachment) throw new JiraAttachmentNotFoundError('Attachment does not belong to this Jira card')
    if (attachment.size > limit) {
      throw new JiraAttachmentTooLargeError(`Attachment exceeds the ${limit} byte playback limit (${attachment.size} bytes)`)
    }
    const headers: Record<string, string> = { Accept: '*/*' }
    if (options.range) headers.Range = options.range
    const response = await this.response(
      `attachment/content/${attachmentId}?redirect=false`,
      { method: 'GET', signal: options.signal, headers },
      undefined,
      300_000,
    )
    const out: Record<string, string> = {
      'Accept-Ranges': 'bytes',
      'Content-Type': attachment.mime_type || 'application/octet-stream',
    }
    const length = response.headers.get('content-length')
    const contentRange = response.headers.get('content-range')
    if (length) out['Content-Length'] = length
    if (contentRange) out['Content-Range'] = contentRange
    return { attachment, status: response.status, headers: out, body: response.body }
  }

  async allNotes(cardId: string, maxPages = 50, signal?: AbortSignal): Promise<{
    comments: Array<{ id: string; body?: string; created_at: string; updated_at?: string; author_id?: string }>
    total: number
    complete: boolean
    reason?: string
  }> {
    const id = this.id(cardId)
    const comments: Array<{ id: string; body?: string; created_at: string; updated_at?: string; author_id?: string }> = []
    const seen = new Set<string>()
    let startAt = 0
    let expectedTotal = 0
    for (let page = 0; page < maxPages; page++) {
      try {
        const batch = await this.notes(id, startAt, signal)
        const changed = page > 0 && batch.total !== expectedTotal
        expectedTotal = batch.total
        for (const comment of batch.comments) {
          if (seen.has(comment.id)) continue
          seen.add(comment.id)
          comments.push(comment)
        }
        startAt += batch.comments.length
        // A comment added or deleted between two pages shifts the next page, which can hide one.
        if (changed) return { comments, total: batch.total, complete: false, reason: 'Jira comments changed while they were read' }
        if (startAt >= batch.total) {
          if (seen.size !== batch.total) {
            return { comments, total: batch.total, complete: false, reason: 'Distinct Jira comment count differs from total' }
          }
          return { comments, total: batch.total, complete: true }
        }
        if (!batch.comments.length) {
          return { comments, total: batch.total, complete: false, reason: 'Empty Jira comment page before reaching total' }
        }
      } catch (error) {
        if (accessDenied(error)) throw error
        return {
          comments,
          total: expectedTotal,
          complete: false,
          reason: error instanceof Error ? error.message : 'Comment pagination interrupted',
        }
      }
    }
    return { comments, total: expectedTotal, complete: false, reason: `Comment pagination reached ${maxPages}-page cap` }
  }

  private async findUploadedAttachment(id: string, filename: string, size: number, baselineIds: readonly string[]) {
    const seen = new Set(baselineIds)
    const matches = (await this.readAttachmentInventory(id)).filter(item =>
      !seen.has(item.id) && item.filename === filename && (item.size === undefined || item.size === size))
    return matches.length === 1 ? matches[0]!.id : undefined
  }

  async attach(input: JiraAttach, actor: string) {
    let id: string
    let bytes: Buffer
    try {
      id = this.id(input.card_id)
      bytes = decodeAttachmentBase64(input.content)
    } catch (error) {
      return {
        outcome: 'not-saved' as const,
        code: 'invalid-work' as const,
        operation_id: input.operation_id,
        card_id: input.card_id,
        message: this.message(error),
      }
    }
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    const unlock = await acquireOrderedLock(join(this.root, 'jira-work-writes.lock'))
    const key = this.receiptKey(actor, input.operation_id, 'attach_work')
    const signature = digest(JSON.stringify({
      card_id: input.card_id,
      filename: input.filename,
      contentHash: digest(bytes),
      note: input.note ?? null,
    }))
    let state: AttachmentReceiptState | undefined
    const saveState = async () => { if (state) await this.receipts.putJiraAttachment(key, state) }
    try {
      const revision = this.accessRevision
      const evictionRevision = this.issueEvictionRevision
      const prior = await this.receipts.get(key)
      if (prior) {
        if (prior.input !== 'attach_work' || prior.jiraAttachment?.signature !== signature) {
          return {
            outcome: 'not-saved' as const,
            code: 'invalid-work' as const,
            operation_id: input.operation_id,
            card_id: input.card_id,
            message: 'Operation ID was used for another attachment or different inputs',
          }
        }
        if (prior.jiraAttachment.rejected) return prior.jiraAttachment.rejected
        if (prior.jiraAttachment.outcome) {
          const issue = await this.read(id).catch(() => undefined)
          const base = {
            outcome: 'saved' as const,
            code: 'already-saved' as const,
            operation_id: input.operation_id,
            attachment: prior.jiraAttachment.outcome.attachment,
          }
          if (!issue || revision !== this.accessRevision) {
            return { ...base, card_id: input.card_id, message: 'Current Jira card unavailable.' }
          }
          return { ...base, card: this.view(issue) }
        }
        state = { ...prior.jiraAttachment }
      }
      const alreadyDispatched = !!state?.dispatched
      if (!state?.attachment) {
        if (!state?.dispatched) {
          await this.read(id)
          const baseline = await this.readAttachmentInventory(id)
          state = { signature, dispatched: true, baseline_attachment_ids: baseline.map(item => item.id) }
          await saveState()
          let created: unknown
          try {
            const response = await this.uploadAttachment(id, input.filename, bytes, attachmentMimeType(input.filename))
            created = response.status === 204 ? undefined : await this.json(response).catch(() => undefined)
          } catch (error) {
            if (isWriteRejection(error)) {
              state.rejected = {
                outcome: 'not-saved',
                code: 'jira-unavailable',
                operation_id: input.operation_id,
                card_id: input.card_id,
                message: this.message(error),
              }
              await saveState()
              return state.rejected
            }
            throw error
          }
          const createdId = (Array.isArray(created) && nativeId(created[0]?.id) ? String(created[0].id) : undefined)
            ?? await this.findUploadedAttachment(id, input.filename, bytes.byteLength, state.baseline_attachment_ids ?? [])
          if (!createdId) throw new JiraWorkUnconfirmed('Jira did not confirm the uploaded attachment')
          state.attachment = { id: createdId, filename: input.filename, size: bytes.byteLength }
          await saveState()
        } else {
          const matchedId = await this.findUploadedAttachment(id, input.filename, bytes.byteLength, state.baseline_attachment_ids ?? [])
          if (!matchedId) {
            throw new JiraWorkUnconfirmed('Jira has not confirmed the uploaded attachment; check Jira before retrying with a new operation_id')
          }
          state.attachment = { id: matchedId, filename: input.filename, size: bytes.byteLength }
          await saveState()
        }
      }
      const header = `Attached ${input.filename} (${bytes.byteLength} bytes) via Tin Star (${actor}) [Jira attachment ${state.attachment.id}]`
      const commentBody = input.note ? `${header}\n\n${input.note}` : header
      if (!state.comment_posted) {
        if (state.comment_dispatched && state.comment_baseline) {
          try {
            await this.checkComment(id, commentBody, state.comment_baseline)
            state.comment_posted = true
          } catch (error) {
            if (!(error instanceof JiraWorkUnconfirmed)) throw error
          }
        }
        if (!state.comment_posted) {
          const receipt = state
          await this.postTransitionAudit(id, commentBody, false, async baseline => {
            if (!baseline) throw new JiraWorkUnconfirmed('Jira did not provide a provenance comment baseline')
            receipt.comment_baseline = baseline
            receipt.comment_dispatched = true
            await saveState()
          }, 'Jira uploaded the attachment but rejected the provenance comment')
        }
        state.comment_posted = true
        await saveState()
      }
      const saved = await this.read(id)
      if (revision !== this.accessRevision) throw new JiraWorkUnconfirmed('Jira access changed during the operation')
      await this.confirmSavedIssue(saved, evictionRevision)
      state.outcome = { attachment: state.attachment }
      await saveState()
      return {
        outcome: 'saved' as const,
        code: alreadyDispatched ? 'already-saved' as const : 'confirmed' as const,
        operation_id: input.operation_id,
        attachment: state.attachment,
        card: this.view(saved),
      }
    } catch (error) {
      const dispatched = !!state?.dispatched
      return {
        outcome: (dispatched ? 'partially-saved' : 'not-saved') as 'partially-saved' | 'not-saved',
        code: (error instanceof JiraWorkInputError && !dispatched ? 'invalid-work'
          : dispatched ? 'unconfirmed' : 'jira-unavailable') as 'invalid-work' | 'unconfirmed' | 'jira-unavailable',
        operation_id: input.operation_id,
        card_id: input.card_id,
        ...(state?.attachment ? { attachment: state.attachment } : {}),
        message: dispatched ? `Unconfirmed. Check Jira and retry with the same operation_id. ${this.message(error)}` : this.message(error),
      }
    } finally {
      await unlock()
    }
  }

  async returnToMate(
    input: ReturnToMateInput,
    actor: string,
    options: {
      notify?: Parameters<JiraWork['notifyCoordinator']>[0]
      audit?: (cardId: string, type: string, detail: unknown) => Promise<void> | void
      onChanged?: (card: Issue) => void
    } = {},
  ) {
    const read = (id: string) => this.read(id, true, undefined, false, this.observationRequest, 'return')
    let id: string
    try { id = this.id(input.card_id) }
    catch (error) { return { outcome: 'not-saved' as const, code: 'invalid-work' as const, operation_id: input.operation_id, card_id: input.card_id, message: this.message(error) } }
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    const unlock = await acquireOrderedLock(join(this.root, 'jira-work-writes.lock'))
    const key = this.receiptKey(actor, input.operation_id, 'return_to_mate')
    const signature = digest(JSON.stringify({ kind: 'return_to_mate', card_id: input.card_id, reason: input.reason }))
    let state: DecisionToolReceiptState | undefined
    const saveState = async () => { if (state) await this.receipts.putDecisionTool(key, 'return_to_mate', state) }
    try {
      const revision = this.accessRevision
      const evictionRevision = this.issueEvictionRevision
      const prior = await this.receipts.get(key)
      if (prior) {
        if (prior.input !== 'return_to_mate' || prior.decisionTool?.signature !== signature) {
          return { outcome: 'not-saved' as const, code: 'invalid-work' as const, operation_id: input.operation_id, card_id: input.card_id, message: 'Operation ID was used for another return or different inputs' }
        }
        if (prior.decisionTool.outcome) return await this.replayDecisionOutcome(input.card_id, {
          operation_id: input.operation_id,
          moved_to_queued: true,
          owner: prior.decisionTool.owner,
          reason: input.reason,
          ...(prior.decisionTool.notification ? { notification: prior.decisionTool.notification } : {}),
        }, read)
        state = { ...prior.decisionTool }
      }
      const current = await read(id)
      if (!state) {
        if (current.status !== 'Decision') throw new JiraWorkInputError('Ticket must be in Decision status to return to mate')
        const offers = await this.request(`issue/${id}/transitions`)
        if (!offeredTransition(offers.transitions, 'Answer Decision', 'Queued')) {
          throw new JiraWorkInputError('Jira does not offer Answer Decision to Queued')
        }
        state = {
          signature,
          owner: current.owner,
          when: new Date().toISOString(),
          transition_dispatched: false,
          comment_posted: false,
          notified: false,
          audited: false,
        }
        await saveState()
      }
      const note = [
        `Return to Mate via Tin Star (${actor})`,
        `At: ${state.when}`,
        `Operation: ${input.operation_id}`,
        `Owner: ${state.owner}`,
        `Reason: ${input.reason}`,
        `Status: Decision -> Queued (Owner: ${state.owner})`,
      ].join('\n')

      const saved = await this.runDecisionTransition(current, actor, state, saveState, read)
      await this.ensureDecisionComment(id, note, state, saveState)
      if (!state.notified) {
        state.notification = await this.notifyCoordinator(
          options.notify, key, actor, saved.owner,
          `Card returned from Decision to Queued: ${saved.key} (${saved.owner ?? 'Unassigned'})`,
          [
            `Card: ${saved.key} (${saved.url})`,
            `Title: ${saved.name}`,
            `Owner: ${saved.owner ?? 'Unassigned'}`,
            `Returned by: ${actor} at ${state.when}`,
            `Reason: ${input.reason}`,
            `Status: Decision -> Queued`,
          ].join('\n'),
        )
        state.notified = true
        await saveState()
      }
      if (!state.audited) {
        const auditDetail = {
          who: actor,
          when: state.when,
          what: {
            operation_id: input.operation_id,
            card_id: input.card_id,
            key: saved.key,
            owner: saved.owner,
            reason: input.reason,
            moved_to_queued: true,
          },
        }
        await options.audit?.(input.card_id, 'decision-returned', auditDetail)
        state.audited = true
        await saveState()
      }
      if (revision !== this.accessRevision) throw new JiraWorkUnconfirmed('Jira access changed during the operation')
      await this.confirmSavedIssue(saved, evictionRevision)
      options.onChanged?.(saved)
      state.outcome = {}
      await saveState()
      return {
        outcome: 'saved' as const,
        code: 'confirmed' as const,
        operation_id: input.operation_id,
        moved_to_queued: true,
        owner: saved.owner,
        reason: input.reason,
        ...(state.notification ? { notification: state.notification } : {}),
        card: this.view(saved),
      }
    } catch (error) {
      const dispatched = !!state?.transition_dispatched
      const result = {
        outcome: (dispatched ? 'partially-saved' : 'not-saved') as 'partially-saved' | 'not-saved',
        code: (error instanceof JiraWorkInputError && !dispatched ? 'invalid-work'
          : dispatched ? 'unconfirmed' : 'jira-unavailable') as 'invalid-work' | 'unconfirmed' | 'jira-unavailable',
        operation_id: input.operation_id,
        card_id: input.card_id,
        message: dispatched ? `Unconfirmed. Check Jira and retry with the same operation_id. ${this.message(error)}` : this.message(error),
      }
      return result
    } finally {
      await unlock()
    }
  }

  private projectTendIssue(
    raw: Record<string, any>,
    options: { flaggedField?: string } = {},
    extraTexts: readonly string[] = [],
  ): TendIssue {
    const f = raw.fields ?? {}
    const { owner, blockerType, blockerTarget, blockerCondition, nextCheckInAt: nextCheckInAtField } = this.config.fields
    if (!nativeId(raw.id) || !nonempty(raw.key) || !/^[A-Z][A-Z0-9_]*-[1-9]\d*$/.test(raw.key) ||
      f.project?.id !== this.config.projectId || !nonempty(f.status?.name) || !nonempty(f.summary)) {
      throw new Error('Incomplete Jira tend issue')
    }
    let work: Issue | undefined
    try {
      work = this.projectWorkIssue(raw)
    } catch {
      work = undefined
    }
    const issueType = work?.issue_type ?? String(f.issuetype?.name ?? f.issuetype?.id ?? 'Unknown')
    const description = work?.description ?? text(f.description)
    // Keep Jira section boundaries for tend's Markdown-aware requirements check.
    const instructionText = typeof f.description === 'string' ? f.description : adfText(f.description, 'omit', false, false, '## ')
    const decisionSummary = work?.decisionSummary ?? { open: [], answered: [], error: 'unavailable' }
    const links = tendIssueLinks(f.issuelinks)
    const dueDate = work?.due_date ?? (typeof f.duedate === 'string' && f.duedate.trim() ? f.duedate.trim() : null)
    const nextCheckInAt = work?.next_check_in_at ?? (
      nextCheckInAtField && typeof f[nextCheckInAtField] === 'string' && f[nextCheckInAtField].trim()
        ? f[nextCheckInAtField].trim()
        : null
    )
    const rawParent = f.parent
    const parent = rawParent && nativeId(rawParent.id) && typeof rawParent.key === 'string' ? {
      id: rawParent.id as string,
      key: rawParent.key as string,
      projectId: typeof rawParent.fields?.project?.id === 'string' ? rawParent.fields.project.id as string : null,
      issueTypeId: typeof rawParent.fields?.issuetype?.id === 'string' ? rawParent.fields.issuetype.id as string : null,
      issueTypeName: typeof rawParent.fields?.issuetype?.name === 'string' ? rawParent.fields.issuetype.name as string : null,
      status: typeof rawParent.fields?.status?.name === 'string' ? rawParent.fields.status.name as string : null,
    } : null
    const rawFlag = options.flaggedField ? f[options.flaggedField] : undefined
    const flagged = Array.isArray(rawFlag) ? rawFlag.length > 0 : rawFlag === null ? false : null
    const labels = Array.isArray(f.labels)
      ? f.labels.filter((label: unknown): label is string => typeof label === 'string')
      : []
    const externalBlocker = work?.externalBlocker ?? {
      type: typeof f[blockerType]?.value === 'string' ? f[blockerType].value : null,
      target: text(f[blockerTarget]),
      unblocks_when: text(f[blockerCondition]),
    }
    return {
      unsupportedReason: work ? null : 'Dependent has an unsupported Jira issue type or incomplete work fields',
      cardId: this.qualified(raw.id),
      issueId: raw.id,
      key: raw.key,
      url: `${this.config.url}/browse/${encodeURIComponent(raw.key)}`,
      projectId: f.project.id,
      projectKey: typeof f.project.key === 'string' ? f.project.key : raw.key.split('-')[0]!,
      issueTypeId: String(f.issuetype?.id ?? ''),
      issueType,
      status: f.status.name,
      summary: f.summary,
      owner: typeof f[owner]?.value === 'string' ? f[owner].value : null,
      assignee: typeof f.assignee?.displayName === 'string' ? f.assignee.displayName : null,
      assigneeId: typeof f.assignee?.accountId === 'string' ? f.assignee.accountId : null,
      description,
      instructionText,
      externalBlocker,
      externalPresent: this.externalPresent({ externalBlocker }),
      dueDate,
      nextCheckInAt,
      labels,
      flagged,
      parent,
      links,
      decisionSummary,
      prUrls: extractPullUrls([description, ...extraTexts]),
    }
  }

  async readTendComments(issueId: string, signal = AbortSignal.timeout(20_000)): Promise<(string | undefined)[]> {
    const comments: (string | undefined)[] = []
    let startAt = 0
    for (let page = 0; page < 20; page++) {
      const batch = await this.notes(issueId, startAt, signal)
      for (const comment of batch.comments) {
        comments.push(comment.body)
      }
      startAt += batch.comments.length
      if (startAt >= batch.total || !batch.comments.length) return comments
    }
    throw new Error('Jira comment search exceeded pagination budget')
  }

  async readTendIssue(
    identifier: string,
    options: { flaggedField?: string; commentStatuses?: ReadonlySet<string> } = {},
    signal?: AbortSignal,
  ): Promise<TendIssue | null> {
    const fields = [
      ...new Set([
        ...this.boardFields(),
        'assignee',
        'description',
        'issuelinks',
        'parent',
        ...(options.flaggedField ? [options.flaggedField] : []),
      ]),
    ]
    try {
      if (nativeId(identifier)) await this.checkProject(identifier, signal)
      const raw = await this.readExactIssue(identifier, fields.join(','), signal)
      if (this.evictIfProjectMoved(raw.id, raw)) return null
      const comments = options.commentStatuses?.has(raw.fields?.status?.name)
        ? await this.readTendComments(raw.id, signal)
        : []
      return this.projectTendIssue(raw, options, comments.filter(body => body !== undefined))
    } catch (error) {
      if (error instanceof JiraWorkIssueUnavailable || (error instanceof JiraWriteError && error.status === 404)) return null
      throw error
    }
  }

  async offersResolveWait(cardId: string, preferred: { id?: string; name?: string }) {
    const id = this.id(cardId)
    try {
      const response = await this.request(`issue/${id}/transitions`)
      return !!offeredTransition(response.transitions, 'Resolve Wait', 'Queued', preferred)
    } catch (error) {
      if (error instanceof JiraWriteError && error.status === 404) return false
      throw error
    }
  }

  async setTendLabel(
    cardId: string,
    operationId: string,
    label: string,
    present: boolean,
    actor: string,
  ) {
    if (!label.trim() || /\s/.test(label)) {
      throw new JiraWorkInputError('Invalid Jira label')
    }
    return this.mutate('tend-label', { card_id: cardId, operation_id: operationId }, actor, async attempt => {
      const id = this.id(cardId)
      const readLabels = async () => {
        const raw = await this.readExactIssue(id, ['project', 'status', 'labels'].join(','))
        if (this.evictIfProjectMoved(id, raw) || raw.id !== id || raw.fields?.project?.id !== this.config.projectId) {
          throw new JiraWorkInputError('Ticket is outside the configured Jira project')
        }
        const value = raw.fields.labels
        if (!Array.isArray(value) || value.some(entry => typeof entry !== 'string')) {
          throw new JiraWorkUnconfirmed('Jira did not return the issue labels')
        }
        return value as string[]
      }
      const currentLabels = await readLabels()
      const currentlyPresent = currentLabels.includes(label)
      if (currentlyPresent === present) {
        return { outcome: 'saved' as const, code: attempt.dispatched ? 'confirmed' : 'already-saved', card_id: cardId, labels: currentLabels } as any
      }
      if (attempt.dispatched && attempt.destination !== 'unconfirmed-label') throw new JiraWorkUnconfirmed('Jira did not confirm the requested label state')
      await attempt.dispatch()
      await attempt.write(`issue/${id}`, 'PUT', {
        update: { labels: [present ? { add: label } : { remove: label }] },
      })
      const savedLabels = await readLabels()
      if (savedLabels.includes(label) !== present) throw new JiraWorkUnconfirmed('Jira did not confirm the updated label state')
      return { outcome: 'saved' as const, code: 'confirmed' as const, card_id: cardId, labels: savedLabels } as any
    }, 'tend')
  }

  async epicChildren(epicKey: string, signal = AbortSignal.timeout(20_000)) {
    if (!/^[A-Z][A-Z0-9_]*-[1-9]\d*$/.test(epicKey)) {
      throw new JiraWorkInputError('Invalid Jira Epic key')
    }
    const children: Array<{ id: string; key: string; status: string; issueTypeId: string | null }> = []
    const seen = new Set<string>()
    let cursor: string | undefined
    for (let page = 0; page < 20; page++) {
      const result = await this.request('search/jql', 'POST', {
        jql: `project = ${this.config.projectId} AND parent = "${epicKey}" ORDER BY id`,
        fields: ['project', 'status', 'issuetype'],
        maxResults: 100,
        ...(cursor ? { nextPageToken: cursor } : {}),
      }, signal)
      if (!Array.isArray(result.issues)) throw new Error('Incomplete Jira Epic children search')
      for (const row of result.issues) {
        if (!nativeId(row.id) || !nonempty(row.key) || row.fields?.project?.id !== this.config.projectId || !nonempty(row.fields?.status?.name)) {
          throw new Error('Unexpected issue in Jira Epic children search')
        }
        children.push({
          id: row.id,
          key: row.key,
          status: row.fields.status.name,
          issueTypeId: typeof row.fields.issuetype?.id === 'string' ? row.fields.issuetype.id : null,
        })
      }
      if (result.isLast === true) return children
      cursor = result.nextPageToken
      if (!nonempty(cursor) || seen.has(cursor)) throw new Error('Incomplete Jira Epic children cursor')
      seen.add(cursor)
    }
    throw new Error('Jira Epic children search exceeded pagination budget')
  }

  async closeTendEpic(
    cardId: string,
    operationId: string,
    transition: { id?: string; name?: string; to?: string },
    comment: string,
    actor: string,
  ) {
    return this.mutate('tend-close-epic', { card_id: cardId, operation_id: operationId }, actor, async attempt => {
      const id = this.id(cardId)
      const note = `${comment}\n\nRecorded via Tin Star (${actor})`
      const readEpic = async () => {
        const raw = await this.readExactIssue(id, ['project', 'issuetype', 'status', 'summary'].join(','))
        if (this.evictIfProjectMoved(id, raw) || raw.id !== id || raw.fields?.project?.id !== this.config.projectId) {
          throw new JiraWorkInputError('Epic is outside the configured Jira project')
        }
        const isEpic = this.config.issueTypes.Epic
          ? raw.fields.issuetype?.id === this.config.issueTypes.Epic
          : raw.fields.issuetype?.name === 'Epic'
        if (!isEpic) throw new JiraWorkInputError('Target issue is not an Epic')
        return { id: raw.id as string, key: raw.key as string, status: String(raw.fields.status?.name ?? '') }
      }
      if (attempt.dispatched) {
        const saved = await readEpic()
        if (!attempt.destination || saved.status !== attempt.destination) {
          throw new JiraWorkUnconfirmed('Jira did not confirm the Epic Close status')
        }
        try {
          await this.checkComment(id, note)
        } catch (error) {
          if (!(error instanceof JiraWorkUnconfirmed)) throw error
          return { outcome: 'saved' as const, code: 'already-saved' as const, card_id: cardId, key: saved.key, status: saved.status, message: 'The audit note may be missing from Jira.' } as any
        }
        return { outcome: 'saved' as const, code: 'already-saved' as const, card_id: cardId, key: saved.key, status: saved.status } as any
      }
      const current = await readEpic()
      const offers = await this.request(`issue/${id}/transitions`)
      const transitions = Array.isArray(offers.transitions) ? offers.transitions as TransitionOffer[] : []
      const matches = transitions.filter(candidate => {
        if (candidate.isAvailable === false) return false
        const idOrName = transition.id ? candidate.id === transition.id : candidate.name === (transition.name ?? 'Close')
        if (!idOrName) return false
        if (candidate.name === 'Accept Final') return false
        return transition.to ? candidate.to?.name === transition.to : typeof candidate.to?.name === 'string' && candidate.to.name.length > 0
      })
      if (matches.length !== 1 || !nativeId(matches[0]?.id) || typeof matches[0]?.to?.name !== 'string') {
        throw new JiraWorkInputError('Jira does not offer an unambiguous Epic Close transition')
      }
      const destination = matches[0].to.name
      if (current.status === destination) {
        return { outcome: 'saved' as const, code: 'already-saved' as const, card_id: cardId, key: current.key, status: current.status } as any
      }
      await attempt.dispatch(destination)
      await attempt.write(`issue/${id}/transitions`, 'POST', jiraTransitionBody(matches[0].id, actor))
      const saved = await readEpic()
      if (saved.status !== destination) throw new JiraWorkUnconfirmed('Jira did not confirm Epic Close status')
      if (!await this.postTransitionAudit(id, note, false)) {
        throw new JiraWorkUnconfirmed('Jira Epic was canceled before the summary comment could be posted')
      }
      return { outcome: 'saved' as const, code: 'confirmed' as const, card_id: cardId, key: saved.key, status: saved.status } as any
    }, 'tend')
  }

  async waitingForTendCards(
    options: { flaggedField?: string; waitingStatus?: string } = {},
    signal = AbortSignal.timeout(20_000),
  ): Promise<TendIssue[]> {
    const waitingStatus = options.waitingStatus ?? 'Waiting For'
    const fields = [
      ...new Set([
        ...this.boardFields(),
        'assignee',
        'description',
        'issuelinks',
        'parent',
        ...(options.flaggedField ? [options.flaggedField] : []),
      ]),
    ]
    const cards: TendIssue[] = []
    const seen = new Set<string>()
    let cursor: string | undefined
    for (let page = 0; page < 20; page++) {
      const result = await this.request('search/jql', 'POST', {
        jql: `project = ${this.config.projectId} AND status = ${JSON.stringify(waitingStatus)} ORDER BY id`,
        fields,
        maxResults: 100,
        ...(cursor ? { nextPageToken: cursor } : {}),
      }, signal)
      if (!Array.isArray(result.issues)) throw new Error('Incomplete Jira Waiting For search')
      for (const row of result.issues) {
        if (!nativeId(row.id) || row.fields?.project?.id !== this.config.projectId) {
          throw new Error('Unexpected issue in Jira Waiting For search')
        }
        cards.push(this.projectTendIssue(row, options))
      }
      if (result.isLast === true) return cards
      cursor = result.nextPageToken
      if (!nonempty(cursor) || seen.has(cursor)) throw new Error('Incomplete Jira Waiting For search cursor')
      seen.add(cursor)
    }
    throw new Error('Jira Waiting For search exceeded pagination budget')
  }

  async clearWaitForTend(
    cardId: string,
    operationId: string,
    options: { clearBlocker: boolean },
    actor: string,
  ) {
    return this.mutate('tend-clear-wait', { card_id: cardId, operation_id: operationId }, actor, async attempt => {
      const id = this.id(cardId)
      const current = await this.read(id)
      const fields: Record<string, unknown> = {}
      if (options.clearBlocker && this.externalPresent(current)) Object.assign(fields, this.blockerFields(null))
      if (!Object.keys(fields).length) return attempt.confirm(current)
      let saved = current
      if (!attempt.dispatched) {
        await attempt.dispatch(undefined, undefined, actor === 'eventer-resolve-wait' ? undefined : 'Jira wait blocker cleared; old wait listener ended')
        await attempt.write(`issue/${id}`, 'PUT', { fields })
        saved = await this.read(id)
      }
      if (options.clearBlocker && this.externalPresent(saved)) {
        throw new JiraWorkUnconfirmed('Jira did not confirm clearing the external blocker')
      }
      return attempt.confirm(saved)
    }, 'tend')
  }

  async readPreWaitSnapshot(
    cardId: string,
    expectedBlocker?: CardWaitBlocker,
    expectedNextCheckIn?: string,
  ): Promise<PreWaitCardSnapshot> {
    const id = this.id(cardId)
    const [response, current] = await Promise.all([
      this.request(`issue/${id}/transitions`),
      this.read(id),
    ])
    const waitGeneration = (await this.readWaitGeneration(id)) ?? null
    const checkIn = expectedNextCheckIn ? this.parseCheckInWrite(expectedNextCheckIn) : null
    const matchesRequestedWait = Boolean(
      expectedBlocker &&
      checkIn &&
      !this.nativeBlockers(current).length &&
      isDeepStrictEqual(current.externalBlocker, expectedBlocker) &&
      this.checkInMatches(current, checkIn),
    )
    return {
      card_id: cardId,
      issue_id: id,
      card_key: current.key,
      status: current.status,
      owner: current.owner,
      blocker: this.externalPresent(current) ? (current.externalBlocker as CardWaitBlocker) : null,
      native_blocker_count: this.nativeBlockers(current).length,
      wait_generation: waitGeneration,
      block_offered: Boolean(offeredTransition(response.transitions, 'Block', 'Waiting For')),
      matches_requested_wait: matchesRequestedWait,
      card_view: this.view(current),
    }
  }

  async readBackCardWait(
    cardId: string,
    expectedBlocker: CardWaitBlocker,
    expectedNextCheckIn: string,
    pending?: CardWaitIntent,
  ): Promise<
    | { status: 'confirmed'; wait_generation: string; card_key: string; owner: string | null; card: unknown }
    | { status: 'not_waiting'; reason: string }
    | { status: 'unavailable'; reason: string }
  > {
    try {
      const id = this.id(cardId)
      const current = await this.read(id)
      if (current.status !== 'Waiting For') {
        return { status: 'not_waiting', reason: `Card is in ${current.status}, expected Waiting For` }
      }
      const checkIn = this.parseCheckInWrite(expectedNextCheckIn)
      if (this.nativeBlockers(current).length ||
          !isDeepStrictEqual(current.externalBlocker, expectedBlocker) ||
          !this.checkInMatches(current, checkIn)) {
        return { status: 'not_waiting', reason: 'Card blocker or check-in does not match the registered wait' }
      }
      const waitGeneration = await this.readWaitGeneration(id)
      if (!waitGeneration) {
        return { status: 'unavailable', reason: 'Jira wait generation could not be verified yet' }
      }
      if (pending) {
        const receipt = (await this.receipts.get(this.receiptKey(pending.jira_actor, pending.operation_id)))?.jiraWork
        if (!receipt?.dispatched || receipt.outcome) throw new JiraWorkInputError('No successful Block dispatch for this wait.')
        const generation = await this.verifyBlockHistory(cardId, receipt.history, true, pending.expected_from_status)
        if (generation !== waitGeneration) throw new JiraWorkInputError('The dispatched wait was replaced.')
      }
      return {
        status: 'confirmed',
        wait_generation: waitGeneration,
        card_key: current.key,
        owner: current.owner,
        card: this.view(current),
      }
    } catch (error) {
      if (error instanceof JiraWorkInputError && !(error instanceof JiraWorkIssueUnavailable)) {
        return { status: 'not_waiting', reason: error.message }
      }
      return { status: 'unavailable', reason: this.message(error) }
    }
  }

  async writeConditionalBlockWait(params: {
    card_id: string
    operation_id: string
    actor: string
    blocker: CardWaitBlocker
    next_check_in: string
    reason?: string
    evidence?: string
    expected_from_status: string
    expected_owner: string | null
    expected_pre_wait_generation: string | null
  }): Promise<CardWaitWriteResult> {
    const input: JiraTransition = {
      card_id: params.card_id,
      operation_id: params.operation_id,
      verb: 'Block',
      blocker: params.blocker,
      next_check_in: params.next_check_in,
      ...(params.reason ? { reason: params.reason } : {}),
      ...(params.evidence ? { evidence: params.evidence } : {}),
    }
    const id = this.id(params.card_id)
    const beforeWrite: BeforeWrite = async (current, _decisions, stagedWait) => {
      if (current.status !== params.expected_from_status) {
        throw new JiraWorkInputError(`Card status changed from ${params.expected_from_status} to ${current.status} before Block write.`)
      }
      if (current.owner !== params.expected_owner) {
        throw new JiraWorkInputError(`Card owner changed from ${params.expected_owner ?? 'none'} to ${current.owner ?? 'none'} before Block write.`)
      }
      const revision = await this.readWaitRevision(id)
      if ((revision.generation ?? null) !== params.expected_pre_wait_generation &&
          !(stagedWait && revision.previous === params.expected_pre_wait_generation &&
            revision.stageAuthor && revision.stageAuthor === await this.serviceAccountId())) {
        throw new JiraWorkInputError('Card wait state changed before Block write; retry with a new operation_id.')
      }
    }
    const result = await this.transition(
      input,
      params.actor,
      beforeWrite,
      false,
      undefined,
      undefined,
      { suppressWaitChangeHook: true, blockSource: params.expected_from_status },
    )
    if (result.outcome !== 'saved') {
      return {
        outcome: result.outcome as 'partially-saved' | 'not-saved',
        code: (result.code ?? 'jira-unavailable') as 'invalid-work' | 'unconfirmed' | 'jira-unavailable' | 'owner-only',
        message: 'message' in result && typeof result.message === 'string' ? result.message : 'Block transition did not complete',
      }
    }
    let waitGeneration: string | undefined
    try {
      waitGeneration = await this.readWaitGeneration(id)
    } catch (error) {
      return {
        outcome: 'partially-saved',
        code: 'unconfirmed',
        message: `Card transitioned to Waiting For, but wait_generation readback failed: ${this.message(error)}`,
      }
    }
    if (!waitGeneration) {
      return {
        outcome: 'partially-saved',
        code: 'unconfirmed',
        message: 'Card transitioned to Waiting For, but wait_generation was not readable yet.',
      }
    }
    if ('card' in result && result.card) {
      return {
        outcome: 'saved',
        code: (result.code === 'already-saved' ? 'already-saved' : 'confirmed'),
        wait_generation: waitGeneration,
        card_key: result.card.key,
        owner: result.card.owner,
        card: result.card,
      }
    }
    try {
      const current = await this.read(id)
      return {
        outcome: 'saved',
        code: (result.code === 'already-saved' ? 'already-saved' : 'confirmed'),
        wait_generation: waitGeneration,
        card_key: current.key,
        owner: current.owner,
        card: this.view(current),
      }
    } catch (error) {
      return {
        outcome: 'partially-saved',
        code: 'unconfirmed',
        message: `Card transitioned to Waiting For, but card readback failed: ${this.message(error)}`,
      }
    }
  }

  async readCardWaitForRecheck(
    cardId: string,
    flaggedField?: string,
  ): Promise<
    | { status: 'ok'; issue: TendIssue; waitGeneration: string | undefined }
    | { status: 'mismatch'; reason: string }
    | { status: 'unavailable'; reason: string }
  > {
    try {
      const id = this.id(cardId)
      const fields = [
        ...new Set([
          ...this.boardFields(),
          'assignee',
          'description',
          'issuelinks',
          'parent',
          ...(flaggedField ? [flaggedField] : []),
        ]),
      ]
      const raw = await this.readExactIssue(id, fields.join(','), AbortSignal.timeout(12_000))
      if (this.evictIfProjectMoved(id, raw) || raw.fields?.project?.id !== this.config.projectId) {
        return { status: 'mismatch', reason: 'Ticket moved out of the configured Jira project' }
      }
      const issue = this.projectTendIssue(raw, { flaggedField })
      const waitGeneration = await this.readWaitGeneration(id, AbortSignal.timeout(12_000))
      return { status: 'ok', issue, waitGeneration }
    } catch (error) {
      if (error instanceof JiraWorkInputError && !(error instanceof JiraWorkIssueUnavailable)) {
        return { status: 'mismatch', reason: error.message }
      }
      return { status: 'unavailable', reason: this.message(error) }
    }
  }
}
