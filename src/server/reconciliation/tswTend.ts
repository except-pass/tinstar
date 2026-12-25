import { createHash } from 'node:crypto'
import { matchesDependencyTarget } from '../../../event-publisher/jira.js'
import { tendWakeEventId, tendWakeEventType, tendWakeTopic } from '../../../event-publisher/tendWake.js'
import { effectiveCheckIn } from '../../shared/checkIn'
import { pullUrlPattern, releasePull } from '../../shared/pullIdentity'
import type { TswTendConfig } from './config'
import type { TendIssue } from './jiraWork'
import { jiraWorkReadback } from './workReadback'

export const TEND_ACTOR = 'Tin Star Tend'

/** A blank Unblocks When often gets filled right after the move, so its wake waits this long. */
export const MISSING_CONDITION_GRACE_MS = 5 * 60_000

const TERMINAL_STATUSES = new Set(['Done', 'Canceled'])
const DEPENDENT_TRIGGER_STATUSES = new Set([
  'Done',
  'Canceled',
  'Ready for Review',
  'Verify in Prod',
  'Waiting for Prod Release',
])

export type TendWakeReason =
  | 'teammate_wait'
  | 'teammate_queued'
  | 'missing_unblock_condition'
  | 'ambiguous_dependent'
  | 'held_dependent'
  | 'resolve_failed'

export type TendDropReason =
  | 'non_project'
  | 'already_evaluated'
  | 'routine_in_progress'
  | 'routine_decision'
  | 'routine_todo'
  | 'routine_backlog'
  | 'waiting_for_validated'
  | 'review_assigned'
  | 'review_listed'
  | 'routine_queued'
  | 'routine_terminal'
  | 'routine_no_op'

export type TendEvent = {
  schema: string
  event_id: string
  observed_at?: string
  occurred_at?: string | null
  source?: {
    provider?: string
    cloud_id?: string
    site?: string
    project_id?: string
  }
  subject: {
    type: string
    id: string
  }
  evidence?: {
    source_reference?: {
      issue_id?: string
      issue_key?: string
    }
  }
} & (
  | { event_type: 'ticket.status.changed'; change: { field: 'status'; before?: unknown; after: string } }
  | { event_type: 'ticket.blockerCondition.changed'; change: { field: 'blockerCondition'; before?: unknown; after?: unknown } }
)

export interface SettledStatusBurst {
  subjectId: string
  issueId: string
  issueKey: string | null
  fromStatus: string | null
  toStatus: string | null
  lastEventId: string
  occurredAt: string
  eventCount: number
  /** Second look at an event handed back for a missing unblock condition. */
  recheck?: boolean
}

export interface TendWakeFact {
  schema: 'event-publisher.event.v1'
  kind: 'fact'
  event_id: string
  event_type: typeof tendWakeEventType
  topic: string
  observed_at: string
  occurred_at: string
  source: {
    provider: 'jira'
    source_id: string
    cloud_id: string
    site: string
    project_id: string
  }
  subject: {
    type: 'ticket'
    id: string
  }
  change: {
    field: 'tend'
    after: {
      key: string
      url: string
      from_status: string | null
      to_status: string
      owner: string | null
      assignee: string | null
      waiting_for_type: string | null
      waiting_for_target_id: string | null
      unblocks_when: string | null
      parent_epic: { key: string; status: string } | null
      reason: TendWakeReason
      detail: string
      related_key?: string
      flagged?: boolean
    }
  }
}

export interface TendActionRecord {
  action: 'add_label' | 'remove_label' | 'close_epic' | 'resolve_wait' | 'emit_wake'
  key: string
  dryRun: boolean
  detail: string
}

export interface TendEvaluationResult {
  key: string | null
  fromStatus: string | null
  toStatus: string | null
  effectiveToStatus: string
  actions: TendActionRecord[]
  wakes: TendWakeFact[]
  dropped: TendDropReason | null
  /** Hand the event back to the broker and look again after this delay. */
  recheckInMs?: number
}

type TendWriteResult = { outcome: string; code?: string; message?: string }

function requireSaved(result: TendWriteResult) {
  if (result.outcome !== 'saved') throw new Error(result.message ?? result.code ?? result.outcome)
}

export interface TendJiraAdapter {
  readonly projectId: string
  readonly cloudId: string
  readonly jiraSite: string
  readonly epicIssueTypeId?: string
  readonly blocksLinkTypeId: string
  readTendIssue(
    identifier: string,
    options?: { flaggedField?: string; commentStatuses?: ReadonlySet<string> },
  ): Promise<TendIssue | null>
  readTendComments(issueId: string): Promise<(string | undefined)[]>
  writeDispatched(actor: string, operationId: string): Promise<boolean>
  setTendLabel(
    cardId: string,
    operationId: string,
    label: string,
    present: boolean,
    actor: string,
  ): Promise<TendWriteResult>
  epicChildren(epicKey: string): Promise<Array<{ id: string; key: string; status: string; issueTypeId: string | null }>>
  closeTendEpic(
    cardId: string,
    operationId: string,
    transition: { id?: string; name?: string; to?: string },
    comment: string,
    actor: string,
  ): Promise<TendWriteResult>
  waitingForTendCards(options?: { flaggedField?: string; waitingStatus?: string }): Promise<TendIssue[]>
  readWaitGeneration?(issueId: string): Promise<string | undefined>
  offersResolveWait(cardId: string, preferred: { id?: string; name?: string }): Promise<boolean>
  clearWaitForTend(
    cardId: string,
    operationId: string,
    options: { clearBlocker: boolean },
    actor: string,
  ): Promise<TendWriteResult>
  transition(
    input: { card_id: string; operation_id: string; verb: 'Resolve Wait'; to: 'Queued'; evidence: string },
    actor: string,
    beforeWrite?: undefined,
    deferAudit?: boolean,
    handoffPreflight?: undefined,
    preferredTransition?: { id?: string; name?: string },
  ): Promise<TendWriteResult>
}

export interface TendRuntimeDependencies {
  jira: TendJiraAdapter
  config: TswTendConfig
  publishWake: (wake: TendWakeFact) => Promise<void>
  /** Must be durable on return: the event is acknowledged afterwards. */
  recordReviewArrival: (occurredAt: string) => void
  onReadyForReview?: (issue: TendIssue) => Promise<void>
  isCardWaitClaimedByEventer?: (cardId: string, generation: string) => boolean
  log?: (message: string, detail?: Record<string, unknown>) => void
  now?: () => number
}

const issueKeyPattern = /^([A-Z][A-Z0-9_]*)-[1-9]\d*$/
const prTokenPattern = /\b([\w.-]+\/[\w.-]+#[1-9]\d*)\b/gi
const keyTokenPattern = /\b([A-Z][A-Z0-9_]*-[1-9]\d*)\b/g

function normalizeName(value: string | null | undefined): string {
  if (!value) return ''
  return value.trim().toLowerCase()
    .replace(/^(?:mate|actor)\s*:\s*/i, '')
    .replace(/[\s_-]+/g, '')
}

export function matchesConfiguredName(value: string | null | undefined, configured: readonly string[]): boolean {
  if (!value || !configured.length) return false
  const trimmed = value.trim()
  if (!trimmed) return false
  const normalized = normalizeName(trimmed)
  const lower = trimmed.toLowerCase()
  return configured.some(entry => {
    const entryNorm = normalizeName(entry)
    const entryLower = entry.trim().toLowerCase()
    return (entryNorm && normalized === entryNorm) || lower.startsWith(`${entryLower}:`)
  })
}

export function lacksNamedReviewer(issue: Pick<TendIssue, 'assignee'>, config: Pick<TswTendConfig, 'ownerReviewers'>): boolean {
  return !issue.assignee || matchesConfiguredName(issue.assignee, config.ownerReviewers)
}

export function isNeverQueueCard(issue: Pick<TendIssue, 'key' | 'issueId'>, neverQueue: readonly string[]): boolean {
  if (!neverQueue.length) return false
  const keyUpper = issue.key.toUpperCase()
  return neverQueue.some(entry => {
    const trimmed = entry.trim()
    return trimmed === issue.issueId || trimmed.toUpperCase() === keyUpper
  })
}

function tendOperationId(kind: string, ...parts: string[]): string {
  return `tend:${kind}:${createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32)}`
}

function ticketSubjectId(cloudId: string, issueId: string): string {
  return `jira:ticket:${cloudId}:${issueId}`
}

function parseIssueIdFromSubject(subjectId: string): string | null {
  const match = /^jira:ticket:[^:]+:([1-9]\d*)$/.exec(subjectId)
  return match?.[1] ?? null
}

function eventIssueId(event: TendEvent): string | null {
  return event.evidence?.source_reference?.issue_id ?? parseIssueIdFromSubject(event.subject.id)
}

function lacksUnblockCondition(issue: TendIssue): boolean {
  return issue.status === 'Waiting For' && !issue.externalBlocker.unblocks_when.trim()
}

export function parseTendEvent(raw: unknown): TendEvent | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const candidate = raw as Record<string, any>
  if (candidate.schema !== 'event-publisher.event.v1' ||
    typeof candidate.event_id !== 'string' ||
    candidate.subject?.type !== 'ticket' ||
    typeof candidate.subject?.id !== 'string' ||
    !((candidate.event_type === 'ticket.status.changed' && candidate.change?.field === 'status' && typeof candidate.change.after === 'string') ||
      (candidate.event_type === 'ticket.blockerCondition.changed' && candidate.change?.field === 'blockerCondition'))) {
    return null
  }
  return candidate as TendEvent
}

export function isInConfiguredProject(
  event: TendEvent,
  jira: Pick<TendJiraAdapter, 'cloudId' | 'projectId'>,
  projectKeys: readonly string[],
): boolean {
  if (event.source?.provider && event.source.provider !== 'jira') return false
  if (event.source?.cloud_id && event.source.cloud_id.toLowerCase() !== jira.cloudId.toLowerCase()) return false
  if (event.source?.project_id && event.source.project_id !== jira.projectId) return false
  const key = event.evidence?.source_reference?.issue_key
  if (typeof key === 'string') {
    const match = issueKeyPattern.exec(key)
    if (!match || !projectKeys.includes(match[1]!)) return false
  }
  return true
}

function extractPrIds(text: string): Set<string> {
  const ids = new Set<string>()
  for (const match of text.match(pullUrlPattern) ?? []) {
    const pull = releasePull(match)
    if (pull) ids.add(pull.id)
  }
  for (const match of text.match(prTokenPattern) ?? []) {
    ids.add(match.toLowerCase())
  }
  return ids
}

function extractIssueKeys(text: string): Set<string> {
  const keys = new Set<string>()
  for (const match of text.match(keyTokenPattern) ?? []) {
    keys.add(match.toUpperCase())
  }
  return keys
}

function matchesPullReference(text: string, pullUrls: readonly string[]): boolean {
  if (!text || !pullUrls.length) return false
  const triggerIds = new Set(pullUrls.map(url => releasePull(url)?.id).filter((id): id is string => !!id))
  if (!triggerIds.size) return false
  for (const ref of extractPrIds(text)) {
    if (triggerIds.has(ref)) return true
  }
  return false
}

function matchesTextMention(text: string, trigger: Pick<TendIssue, 'key' | 'prUrls'>, site: string): boolean {
  if (!text.trim()) return false
  if (matchesDependencyTarget(text, trigger.key, site)) return true
  if (extractIssueKeys(text).has(trigger.key.toUpperCase())) return true
  return matchesPullReference(text, trigger.prUrls)
}

export type DependentClassification =
  | { kind: 'no_match' }
  | { kind: 'unsatisfied'; reason: string }
  | { kind: 'satisfied'; reason: string }
  | { kind: 'ambiguous'; reason: string }

function expectedWaitSatisfied(unblocksWhen: string, triggerStatus: string): 'satisfied' | 'unsatisfied' | 'ambiguous' {
  const lower = unblocksWhen.toLowerCase()
  const mentionsCompound = /\b(?:and|also|plus|unless)\b|[?]/.test(lower)
  const stageMatchers: Array<{ pattern: RegExp; satisfiedBy: readonly string[] }> = [
    { pattern: /\b(?:ready for review|in review|submitted for review)\b/, satisfiedBy: ['Ready for Review', 'Waiting for Prod Release', 'Verify in Prod', 'Done'] },
    { pattern: /\b(?:waiting for prod(?:uction)? release|accepted|merged)\b/, satisfiedBy: ['Waiting for Prod Release', 'Verify in Prod', 'Done'] },
    { pattern: /\b(?:verify in prod|deployed|in prod)\b/, satisfiedBy: ['Verify in Prod', 'Done'] },
    { pattern: /\b(?:done|closed|completed|finished)\b/, satisfiedBy: ['Done'] },
  ]
  const matchedStages = stageMatchers.filter(stage => stage.pattern.test(lower))
  const reached = matchedStages.length
    ? matchedStages.some(stage => stage.satisfiedBy.includes(triggerStatus))
    : triggerStatus === 'Done'
  if (!reached) return 'unsatisfied'
  return mentionsCompound || matchedStages.length > 1 ? 'ambiguous' : 'satisfied'
}

// Free-form descriptions without a distinct success condition need PM judgment.
export function hasInstructionsAndSuccessCriteria(text: string): boolean {
  // Normalize Setext headings before splitting so punctuation cannot hide a section boundary.
  const normalized = text.replace(/^[ \t]*(\S[^\r\n]*)\r?\n[ \t]*(?:=+|-+)[ \t]*$/gm, '## $1')
  const [instructions, criteria] = normalized.split(/(?:^|(?<=[.!?\n]))\s*(?:#{1,6}[ \t]+)?(?:success\s+(?:criteria|condition|means)|acceptance criteria|verify)\b[ \t]*:?/i)
  if (!instructions || !criteria || /\b(?:TBD|TODO|TBC)\b/i.test(text)) return false
  // Context before an explicit Instructions heading cannot supply the work.
  const work = instructions.split(/(?:^|[.!?\n])\s*(?:#{1,6}[ \t]+)?instructions\b[ \t]*:?/i).at(-1)
  return [work, criteria].every(section => {
    // A separate heading (including Context or Notes) starts unrelated content.
    const [content] = (section ?? '').split(/^[ \t]*#{1,6}(?:[ \t]|$)|(?:^|[.!?\n])\s*\p{L}[\p{L} \t-]*:|\n[ \t]*\p{L}[^\r\n.!?]*\r?$/mu, 1)
    const words = content!.match(/[\p{L}\p{N}]+/gu)?.join(' ')
    if (!words || /^(?:pending|none|missing|n a|not (?:yet|provided|defined|specified|available|applicable))\b/i.test(words)) return false
    return !/^(?:to be (?:determined|defined|decided|confirmed)|no (?:instructions|success criteria|acceptance criteria|criteria))\b/i.test(words)
  })
}

export function classifyDependentMatch(
  candidate: TendIssue,
  trigger: TendIssue,
  triggerStatus: string,
  site: string,
  blocksLinkTypeId: string,
  options?: { isClaimedByEventer?: (cardId: string, generation: string) => boolean },
): DependentClassification {
  const blockerTarget = candidate.externalBlocker.target
  const unblocksWhen = candidate.externalBlocker.unblocks_when
  if (/^tinstar-wait-v1\b/.test(unblocksWhen.trimStart())) {
    return { kind: 'unsatisfied', reason: 'Managed by WorkWaits' }
  }
  if (candidate.waitGeneration !== undefined && options?.isClaimedByEventer?.(candidate.cardId, candidate.waitGeneration)) {
    return { kind: 'unsatisfied', reason: 'Managed by Eventer' }
  }
  const targetMatches = matchesTextMention(blockerTarget, trigger, site)
  const conditionMatches = matchesTextMention(unblocksWhen, trigger, site)
  const inwardBlocks = candidate.links.filter(link => link.direction === 'inward' && link.type_id === blocksLinkTypeId)
  const linkMatches = inwardBlocks.some(link => link.target_id === trigger.issueId || link.target_key === trigger.key)

  if (!targetMatches && !conditionMatches && !linkMatches) {
    return { kind: 'no_match' }
  }

  if (triggerStatus === 'Canceled') {
    return { kind: 'ambiguous', reason: `${trigger.key} moved to Canceled; dependent wait needs judgment` }
  }
  if (linkMatches && triggerStatus !== 'Done') {
    return { kind: 'unsatisfied', reason: `Blocked by ${trigger.key}, which is ${triggerStatus}` }
  }
  const stageResult = targetMatches || conditionMatches ? expectedWaitSatisfied(unblocksWhen, triggerStatus) : null
  if (stageResult === 'unsatisfied') {
    return { kind: 'unsatisfied', reason: `Condition not yet satisfied at ${triggerStatus}` }
  }
  if (candidate.externalPresent && !targetMatches && !conditionMatches) {
    return { kind: 'ambiguous', reason: `External wait is unrelated to the completed blocker ${trigger.key}` }
  }
  if (candidate.externalBlocker.type === 'Actor' && !targetMatches) {
    return { kind: 'ambiguous', reason: `Actor wait (${blockerTarget || 'unnamed'}) mentions ${trigger.key}` }
  }

  const otherNativeBlockers = inwardBlocks.filter(link => link.target_id !== trigger.issueId && link.target_key !== trigger.key)
  if (otherNativeBlockers.length > 0) {
    return { kind: 'ambiguous', reason: `Card has additional blocking link(s): ${otherNativeBlockers.map(l => l.target_key).join(', ')}` }
  }

  const mentionedKeys = new Set([
    ...extractIssueKeys(blockerTarget),
    ...extractIssueKeys(unblocksWhen),
  ])
  mentionedKeys.delete(trigger.key.toUpperCase())
  mentionedKeys.delete(candidate.key.toUpperCase())
  if (mentionedKeys.size > 0) {
    return { kind: 'ambiguous', reason: `Wait references multiple cards (${[...mentionedKeys].join(', ')})` }
  }

  const triggerPullIds = new Set(trigger.prUrls.map(url => releasePull(url)?.id).filter((id): id is string => !!id))
  const otherPrs = [...extractPrIds(`${blockerTarget}\n${unblocksWhen}`)].filter(id => !triggerPullIds.has(id))
  if (otherPrs.length > 0) {
    return { kind: 'ambiguous', reason: `Wait references additional PR(s): ${otherPrs.join(', ')}` }
  }

  if (stageResult === 'ambiguous') {
    return { kind: 'ambiguous', reason: `Unblocks When requires judgment for ${trigger.key} -> ${triggerStatus}` }
  }

  if (candidate.unsupportedReason) return { kind: 'ambiguous', reason: candidate.unsupportedReason }
  if (!candidate.owner) {
    return { kind: 'ambiguous', reason: 'Dependent card has no Owner for Queued' }
  }
  if (!hasInstructionsAndSuccessCriteria(candidate.instructionText)) {
    return { kind: 'ambiguous', reason: 'Dependent card lacks clear instructions or success criteria for Queued' }
  }
  if (candidate.decisionSummary.error || candidate.decisionSummary.open.length > 0) {
    return { kind: 'ambiguous', reason: 'Dependent card has open or unreadable Decision Questions' }
  }
  return { kind: 'satisfied', reason: `${trigger.key} reached ${triggerStatus}` }
}

function isEpicIssue(
  issue: { issueTypeId?: string | null; issueTypeName?: string | null },
  epicIssueTypeId?: string,
): boolean {
  return epicIssueTypeId
    ? issue.issueTypeId === epicIssueTypeId
    : issue.issueTypeName === 'Epic'
}

export interface CompiledHoldPhrase {
  phrase: string
  pattern: RegExp
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function compileHoldPhrases(phrases: readonly string[]): CompiledHoldPhrase[] {
  const compiled: CompiledHoldPhrase[] = []
  for (const raw of phrases) {
    const phrase = raw.trim()
    if (!phrase) continue
    const body = phrase.split(/\s+/).map(escapeRegExp).join('\\s+')
    const start = /^\w/.test(phrase) ? '\\b' : '(?<!\\S)'
    const end = /\w$/.test(phrase) ? '\\b' : '(?!\\S)'
    compiled.push({ phrase, pattern: new RegExp(`${start}${body}${end}`, 'i') })
  }
  return compiled
}

export function matchHoldPhrase(text: string, compiledPhrases: readonly CompiledHoldPhrase[]): string | null {
  if (!text.trim() || !compiledPhrases.length) return null
  for (const { phrase, pattern } of compiledPhrases) {
    if (pattern.test(text)) return phrase
  }
  return null
}

export function evaluateDependentHold(
  candidate: TendIssue,
  trigger: Pick<TendIssue, 'issueId' | 'key'> | undefined,
  triggerStatus: string | undefined,
  config: Pick<TswTendConfig, 'holdOwners'>,
  compiledPhrases: readonly CompiledHoldPhrase[],
  epicIssueTypeId?: string,
): string | null {
  if (candidate.flagged) {
    return 'Jira Flag is set'
  }
  if (matchesConfiguredName(candidate.owner, config.holdOwners)) {
    return `Owner matches holdOwners (${candidate.owner})`
  }
  if (candidate.externalBlocker.type === 'Event' && !effectiveCheckIn(candidate.nextCheckInAt, candidate.dueDate)) {
    return 'Event wait has no check-in date'
  }
  if (isEpicIssue({ issueTypeId: candidate.issueTypeId, issueTypeName: candidate.issueType }, epicIssueTypeId)) {
    return 'Dependent card is an Epic'
  }
  const openRelates = candidate.links.flatMap(link => {
    if (link.type.trim().toLowerCase() !== 'relates') return []
    const status = (trigger && (link.target_id === trigger.issueId || link.target_key === trigger.key))
      ? triggerStatus
      : link.target_status
    if (status && TERMINAL_STATUSES.has(status)) return []
    return [status ? `${link.target_key} (${status})` : link.target_key]
  })
  if (openRelates.length > 0) {
    return `Open Relates link to ${openRelates.join(', ')}`
  }
  const textFields: Array<{ source: string; text: string }> = [
    { source: 'description', text: candidate.description },
    { source: 'Unblocks When', text: candidate.externalBlocker.unblocks_when },
  ]
  for (const { source, text } of textFields) {
    const phrase = matchHoldPhrase(text, compiledPhrases)
    if (phrase) return `Hold phrase "${phrase}" found in ${source}`
  }
  return null
}

export class TswTendHandler {
  private readonly now: () => number
  private readonly log: (message: string, detail?: Record<string, unknown>) => void
  private readonly lastEvaluatedStatus = new Map<string, string>()
  /** Event ID to the time of its second look, or null while its first look has not finished. */
  private readonly rechecks = new Map<string, number | null>()
  /** Issue ID to the event that sends its missing-condition wake, or null once that wait ended without one. */
  private readonly missingConditionOwner = new Map<string, string | null>()

  constructor(private readonly deps: TendRuntimeDependencies) {
    this.now = deps.now ?? Date.now
    this.log = deps.log ?? (() => {})
  }

  private buildWakeFact(
    issue: TendIssue,
    fromStatus: string | null,
    toStatus: string,
    reason: TendWakeReason,
    detail: string,
    lastEventId: string,
    occurredAt: string,
    relatedIssueId?: string,
    relatedKey?: string,
  ): TendWakeFact {
    const subjectId = ticketSubjectId(this.deps.jira.cloudId, issue.issueId)
    const eventIdParts = relatedIssueId
      ? [this.deps.jira.cloudId, issue.issueId, lastEventId, reason, relatedIssueId]
      : [this.deps.jira.cloudId, issue.issueId, lastEventId, reason]
    return {
      schema: 'event-publisher.event.v1',
      kind: 'fact',
      event_id: tendWakeEventId(eventIdParts),
      event_type: tendWakeEventType,
      topic: tendWakeTopic(subjectId),
      observed_at: new Date(this.now()).toISOString(),
      occurred_at: occurredAt,
      source: {
        provider: 'jira',
        source_id: `jira:cloud:${this.deps.jira.cloudId}:project:${this.deps.jira.projectId}`,
        cloud_id: this.deps.jira.cloudId,
        site: this.deps.jira.jiraSite,
        project_id: this.deps.jira.projectId,
      },
      subject: {
        type: 'ticket',
        id: subjectId,
      },
      change: {
        field: 'tend',
        after: jiraWorkReadback({
          key: issue.key,
          url: issue.url,
          from_status: fromStatus,
          to_status: toStatus,
          owner: issue.owner,
          assignee: issue.assignee,
          waiting_for_type: issue.externalBlocker.type,
          waiting_for_target_id: issue.externalBlocker.target.trim() || null,
          unblocks_when: issue.externalBlocker.unblocks_when.trim() || null,
          parent_epic: issue.parent ? { key: issue.parent.key, status: issue.parent.status ?? 'Unknown' } : null,
          reason,
          detail,
          ...(reason === 'resolve_failed' && issue.flagged !== null ? { flagged: issue.flagged } : {}),
          ...(relatedKey ? { related_key: relatedKey } : {}),
        }),
      },
    }
  }

  private async emitOrLogWake(wake: TendWakeFact, actions: TendActionRecord[], wakes: TendWakeFact[]) {
    const { dryRun } = this.deps.config
    const after = wake.change.after
    actions.push({
      action: 'emit_wake',
      key: after.key,
      dryRun,
      detail: `${after.reason}: ${after.detail}`,
    })
    wakes.push(wake)
    if (dryRun) {
      this.log('dry-run: would emit PM agent tend wake', { key: after.key, reason: after.reason, detail: after.detail })
      return
    }
    await this.deps.publishWake(wake)
  }

  /**
   * Hard limit guard: never Accept Final and never transition a neverQueue card to Queued.
   */
  private assertSafeTransition(verb: string, destination: string, card: Pick<TendIssue, 'key' | 'issueId'>) {
    if (verb === 'Accept Final') {
      throw new Error(`Hard limit violation: refused Accept Final on ${card.key}`)
    }
    if (destination === 'Queued' && isNeverQueueCard(card, this.deps.config.neverQueue)) {
      throw new Error(`Hard limit violation: refused queueing never-Queue card ${card.key}`)
    }
  }

  private confirmedWrite(result: TendWriteResult, key: string, action: string) {
    if (result.code === 'invalid-work') {
      this.log('Jira rejected tend action', { key, action, detail: jiraWorkReadback(result.message) })
      return false
    }
    requireSaved(result)
    return true
  }

  /** Returns whether this event has to see to the missing-condition wake. */
  private async handleWaitingForLabel(
    issue: TendIssue,
    burst: SettledStatusBurst,
    actions: TendActionRecord[],
  ): Promise<boolean> {
    const { config, jira } = this.deps
    const label = config.missingUnblockLabel
    const hasLabel = issue.labels.includes(label)
    const shouldHaveLabel = lacksUnblockCondition(issue)
    const operationId = tendOperationId('label', issue.issueId, burst.lastEventId, shouldHaveLabel ? 'add' : 'remove')
    if (hasLabel === shouldHaveLabel) {
      // A second look can find the wait over before the event that ended it removes the label.
      if (shouldHaveLabel && this.missingConditionOwner.get(issue.issueId) === null) return true
      if (config.dryRun || !await jira.writeDispatched(TEND_ACTOR, operationId)) return false
    }
    if (shouldHaveLabel) this.rechecks.set(burst.lastEventId, null)
    const action = shouldHaveLabel ? 'add_label' : 'remove_label'
    const detail = shouldHaveLabel
      ? `Added ${label} (Unblocks When is blank)`
      : issue.status === 'Waiting For'
        ? `Removed ${label} (Unblocks When is filled)`
        : `Removed ${label} (status is ${issue.status})`
    if (config.dryRun) {
      this.log(`dry-run: would ${shouldHaveLabel ? 'add' : 'remove'} validation label`, { key: issue.key, label })
    } else {
      const result = await jira.setTendLabel(
        issue.cardId,
        operationId,
        label,
        shouldHaveLabel,
        TEND_ACTOR,
      )
      if (!this.confirmedWrite(result, issue.key, action) || result.code === 'already-saved') return false
    }
    actions.push({ action, key: issue.key, dryRun: config.dryRun, detail })
    if (!shouldHaveLabel) this.missingConditionOwner.set(issue.issueId, null)
    return shouldHaveLabel
  }

  private async wakeForMissingCondition(
    issue: TendIssue,
    burst: SettledStatusBurst,
    actions: TendActionRecord[],
    wakes: TendWakeFact[],
  ) {
    await this.emitOrLogWake(
      this.buildWakeFact(
        issue,
        burst.fromStatus,
        issue.status,
        'missing_unblock_condition',
        `Waiting For card is missing Unblocks When (label: ${this.deps.config.missingUnblockLabel})`,
        burst.lastEventId,
        burst.occurredAt,
      ),
      actions,
      wakes,
    )
  }

  /** Whether a delivered event already had its first look and only waits for the missing-condition check. */
  async isRecheck(event: TendEvent): Promise<boolean> {
    const known = this.rechecks.get(event.event_id)
    if (known !== undefined) return known !== null
    // After a restart only the label receipt shows that the first look finished: the label is its last step.
    const issueId = eventIssueId(event)
    const occurredAt = Date.parse(event.occurred_at ?? event.observed_at ?? '')
    if (!issueId || !(occurredAt + MISSING_CONDITION_GRACE_MS <= this.now())) return false
    return this.deps.jira.writeDispatched(TEND_ACTOR, tendOperationId('label', issueId, event.event_id, 'add')).catch(() => false)
  }

  private async recheckMissingCondition(burst: SettledStatusBurst): Promise<TendEvaluationResult> {
    const { config, jira } = this.deps
    const result: TendEvaluationResult = {
      key: burst.issueKey, fromStatus: burst.fromStatus, toStatus: burst.toStatus,
      effectiveToStatus: burst.toStatus ?? 'Unknown', actions: [], wakes: [], dropped: null,
    }
    const wait = (this.rechecks.get(burst.lastEventId) ?? 0) - this.now()
    if (wait > 0) return { ...result, recheckInMs: wait }

    const issue = await jira.readTendIssue(burst.issueId, { flaggedField: config.fields.flagged })
    if (!issue || !config.projectKeys.includes(issue.projectKey)) return { ...result, dropped: 'non_project' }
    result.key = issue.key
    result.effectiveToStatus = issue.status
    const owner = this.missingConditionOwner.get(issue.issueId)
    if (owner !== undefined && owner !== burst.lastEventId) return { ...result, dropped: 'already_evaluated' }
    if (!lacksUnblockCondition(issue)) {
      this.missingConditionOwner.set(issue.issueId, null)
      // The card may be back in Waiting For before its move away is evaluated.
      if (this.lastEvaluatedStatus.get(issue.issueId) !== issue.status) this.lastEvaluatedStatus.delete(issue.issueId)
      return { ...result, dropped: issue.status === 'Waiting For' ? 'waiting_for_validated' : 'routine_no_op' }
    }
    this.missingConditionOwner.set(issue.issueId, burst.lastEventId)
    await this.wakeForMissingCondition(issue, burst, result.actions, result.wakes)
    return result
  }

  private async handleFinishedEpic(issue: TendIssue, lastEventId: string, actions: TendActionRecord[]) {
    const { config, jira } = this.deps
    const parent = issue.parent
    if (!parent) return
    if (parent.projectId && parent.projectId !== jira.projectId) return
    const projectKey = issueKeyPattern.exec(parent.key)?.[1]
    if (!projectKey || !config.projectKeys.includes(projectKey)) return
    if (!isEpicIssue(parent, jira.epicIssueTypeId)) return
    if (parent.status && TERMINAL_STATUSES.has(parent.status)) return

    const children = await jira.epicChildren(parent.key)
    if (!children.length || !children.every(child => TERMINAL_STATUSES.has(child.status))) return

    const childList = children.slice(0, 8).map(c => `${c.key} (${c.status})`).join(', ')
    const suffix = children.length > 8 ? `, and ${children.length - 8} more` : ''
    const comment = `All ${children.length} child issue(s) are terminal (${childList}${suffix}); closing Epic.`
    const closeTransition = config.transitions.epicClose
    this.assertSafeTransition(closeTransition.name ?? 'Close', closeTransition.to ?? 'Done', { key: parent.key, issueId: parent.id })

    if (config.dryRun) {
      this.log('dry-run: would close finished Epic', { epic: parent.key, comment })
    } else {
      const epicCardId = `jira:${new URL(jira.jiraSite).hostname}:${jira.projectId}:${parent.id}`
      const result = await jira.closeTendEpic(
        epicCardId, tendOperationId('close-epic', parent.id, lastEventId), closeTransition, comment, TEND_ACTOR,
      )
      if (!this.confirmedWrite(result, parent.key, 'close_epic')) return
    }
    actions.push({ action: 'close_epic', key: parent.key, dryRun: config.dryRun, detail: comment })
  }

  private async handleDependents(
    issue: TendIssue,
    effectiveTo: string,
    lastEventId: string,
    occurredAt: string,
    actions: TendActionRecord[],
    wakes: TendWakeFact[],
  ) {
    const { config, jira } = this.deps
    const compiledPhrases = compileHoldPhrases(config.holdPhrases)
    const waitingCards = await jira.waitingForTendCards({
      flaggedField: config.fields.flagged,
      waitingStatus: 'Waiting For',
    })
    for (const candidate of waitingCards) {
      if (candidate.issueId === issue.issueId || candidate.key === issue.key) continue
      const match = classifyDependentMatch(
        candidate,
        issue,
        effectiveTo,
        jira.jiraSite,
        jira.blocksLinkTypeId,
        { isClaimedByEventer: this.deps.isCardWaitClaimedByEventer },
      )
      if (match.kind === 'no_match' || match.kind === 'unsatisfied') continue
      if (this.deps.isCardWaitClaimedByEventer && candidate.waitGeneration === undefined) {
        const generation = await jira.readWaitGeneration?.(candidate.issueId)
        if (generation !== undefined && this.deps.isCardWaitClaimedByEventer(candidate.cardId, generation)) continue
      }
      const wakeDependent = (reason: 'ambiguous_dependent' | 'held_dependent' | 'resolve_failed', detail: string) =>
        this.emitOrLogWake(this.buildWakeFact(
          candidate, candidate.status, candidate.status, reason, detail, lastEventId, occurredAt, issue.issueId, issue.key,
        ), actions, wakes)
      if (isNeverQueueCard(candidate, config.neverQueue)) {
        await wakeDependent('held_dependent', 'never-Queue')
        continue
      }
      if (match.kind === 'ambiguous') {
        await wakeDependent('ambiguous_dependent', match.reason)
        continue
      }
      const syncHold = evaluateDependentHold(candidate, issue, effectiveTo, config, compiledPhrases, jira.epicIssueTypeId)
      if (syncHold) {
        await wakeDependent('held_dependent', syncHold)
        continue
      }
      if (config.fields.flagged && candidate.flagged === null) {
        await wakeDependent('ambiguous_dependent', 'Cannot read the Jira Flag field to check for a hold')
        continue
      }
      if (compiledPhrases.length > 0) {
        const comments = await jira.readTendComments(candidate.issueId)
        if (!comments.every(comment => comment !== undefined)) {
          await wakeDependent('ambiguous_dependent', 'Cannot check restricted Jira comments for hold phrases')
          continue
        }
        let commentHold: string | null = null
        for (const comment of comments) {
          commentHold = matchHoldPhrase(comment, compiledPhrases)
          if (commentHold) break
        }
        if (commentHold) {
          await wakeDependent('held_dependent', `Hold phrase "${commentHold}" found in comment`)
          continue
        }
      }

      const evidence = `Dependency ${issue.key} reached ${effectiveTo}; resolved wait to Queued.`
      this.assertSafeTransition('Resolve Wait', 'Queued', candidate)
      if (!await jira.offersResolveWait(candidate.cardId, config.transitions.resolveWait)) {
        await wakeDependent('resolve_failed', 'Resolve Wait to Queued is unavailable. Wait fields were left intact.')
        continue
      }
      if (config.dryRun) {
        this.log('dry-run: would Resolve Wait to Queued', { key: candidate.key, trigger: issue.key, evidence })
      } else {
        const opBase = tendOperationId('resolve', candidate.issueId, lastEventId)
        const clearing = candidate.externalPresent
        if (clearing) {
          const result = await jira.clearWaitForTend(
            candidate.cardId, `${opBase}:clr`, { clearBlocker: true }, TEND_ACTOR,
          )
          if (result.outcome === 'partially-saved') {
            await wakeDependent('resolve_failed', `Could not confirm clearing wait fields. ${result.message ?? result.code ?? result.outcome}`)
            continue
          }
          if (result.code === 'invalid-work') {
            await wakeDependent('ambiguous_dependent', result.message ?? result.code)
            continue
          }
          requireSaved(result)
        }
        try {
          const result = await jira.transition(
            { card_id: candidate.cardId, operation_id: `${opBase}:res`, verb: 'Resolve Wait', to: 'Queued', evidence },
            TEND_ACTOR, undefined, false, undefined, config.transitions.resolveWait,
          )
          if (!clearing && result.code === 'invalid-work') {
            await wakeDependent('ambiguous_dependent', result.message ?? result.code)
            continue
          }
          requireSaved(result)
        } catch (error) {
          if (!clearing) throw error
          await wakeDependent('resolve_failed', `Resolve Wait failed after clearing fields. ${error instanceof Error ? error.message : String(error)}`)
          continue
        }
      }
      actions.push({ action: 'resolve_wait', key: candidate.key, dryRun: config.dryRun, detail: evidence })
    }
  }

  async evaluateAndHandle(burst: SettledStatusBurst): Promise<TendEvaluationResult> {
    if (burst.recheck) return this.recheckMissingCondition(burst)
    const { config, jira } = this.deps
    const actions: TendActionRecord[] = []
    const wakes: TendWakeFact[] = []

    const issue = await jira.readTendIssue(burst.issueId, {
      flaggedField: config.fields.flagged,
      commentStatuses: burst.toStatus === null ? undefined : DEPENDENT_TRIGGER_STATUSES,
    })

    if (!issue || !config.projectKeys.includes(issue.projectKey)) {
      return {
        key: issue?.key ?? burst.issueKey, fromStatus: burst.fromStatus, toStatus: burst.toStatus,
        effectiveToStatus: issue?.status ?? burst.toStatus ?? 'Unknown', actions, wakes, dropped: 'non_project',
      }
    }

    const effectiveTo = issue.status
    const sameStatus = this.lastEvaluatedStatus.get(issue.issueId) === effectiveTo
    const returnedToStart = burst.fromStatus === effectiveTo && burst.toStatus !== effectiveTo
    if (burst.toStatus === null) {
      if (!sameStatus) this.lastEvaluatedStatus.delete(issue.issueId)
    } else if (sameStatus && !returnedToStart) {
      return {
        key: issue.key,
        fromStatus: burst.fromStatus,
        toStatus: burst.toStatus,
        effectiveToStatus: effectiveTo,
        actions,
        wakes,
        dropped: 'already_evaluated',
      }
    }

    // Adding the label comes last, so that its receipt means the rest of this look is done.
    const missingCondition = lacksUnblockCondition(issue)
    if (!missingCondition) await this.handleWaitingForLabel(issue, burst, actions)
    const result: TendEvaluationResult = burst.toStatus === null
      ? {
          key: issue.key, fromStatus: null, toStatus: null, effectiveToStatus: effectiveTo, actions, wakes,
          dropped: effectiveTo === 'Waiting For' ? 'waiting_for_validated' : 'routine_no_op',
        }
      : await this.evaluateStatusBurst(issue, burst, effectiveTo, actions, wakes)
    const ownsWake = missingCondition && await this.handleWaitingForLabel(issue, burst, actions)
    if (burst.toStatus !== null) this.lastEvaluatedStatus.set(issue.issueId, effectiveTo)
    if (ownsWake) {
      const now = this.now()
      const occurredAt = Date.parse(burst.occurredAt)
      const due = Math.min(now, Number.isFinite(occurredAt) ? occurredAt : now) + MISSING_CONDITION_GRACE_MS
      this.missingConditionOwner.set(issue.issueId, burst.lastEventId)
      this.rechecks.set(burst.lastEventId, due)
      result.dropped = null
      if (due > now) result.recheckInMs = due - now
      else await this.wakeForMissingCondition(issue, burst, actions, wakes)
    }
    return result
  }

  private async evaluateStatusBurst(
    issue: TendIssue,
    burst: SettledStatusBurst,
    effectiveTo: string,
    actions: TendActionRecord[],
    wakes: TendWakeFact[],
  ): Promise<TendEvaluationResult> {
    const { config } = this.deps
    if (effectiveTo !== burst.toStatus) {
      this.log('Issue status moved after burst settled; evaluating live status', {
        key: issue.key,
        settledStatus: burst.toStatus,
        liveStatus: effectiveTo,
      })
    }

    if (TERMINAL_STATUSES.has(effectiveTo)) {
      await this.handleFinishedEpic(issue, burst.lastEventId, actions)
    }
    if (DEPENDENT_TRIGGER_STATUSES.has(effectiveTo)) {
      await this.handleDependents(issue, effectiveTo, burst.lastEventId, burst.occurredAt, actions, wakes)
    }

    // Evaluate whether the PM agent needs to wake for this card itself.
    if (effectiveTo === 'Ready for Review') {
      if (config.assembleReviewPacket && this.deps.onReadyForReview) {
        await this.deps.onReadyForReview(issue).catch(error => {
          this.log(`Inspector packet assembly skipped for ${issue.key}: ${error instanceof Error ? error.message : String(error)}`)
        })
      }
      if (lacksNamedReviewer(issue, config)) {
        this.deps.recordReviewArrival(burst.occurredAt)
        return { key: issue.key, fromStatus: burst.fromStatus, toStatus: burst.toStatus, effectiveToStatus: effectiveTo, actions, wakes, dropped: wakes.length ? null : 'review_listed' }
      }
      return { key: issue.key, fromStatus: burst.fromStatus, toStatus: burst.toStatus, effectiveToStatus: effectiveTo, actions, wakes, dropped: wakes.length ? null : 'review_assigned' }
    }

    if (effectiveTo === 'Waiting For') {
      if ((burst.fromStatus !== effectiveTo || burst.toStatus !== effectiveTo)
        && matchesConfiguredName(issue.externalBlocker.target, config.teammates)) {
        const detail = `Entered Waiting For targeting teammate (${issue.externalBlocker.target.trim()})`
        await this.emitOrLogWake(
          this.buildWakeFact(issue, burst.fromStatus, effectiveTo, 'teammate_wait', detail, burst.lastEventId, burst.occurredAt),
          actions,
          wakes,
        )
        return { key: issue.key, fromStatus: burst.fromStatus, toStatus: burst.toStatus, effectiveToStatus: effectiveTo, actions, wakes, dropped: null }
      }
      return { key: issue.key, fromStatus: burst.fromStatus, toStatus: burst.toStatus, effectiveToStatus: effectiveTo, actions, wakes, dropped: wakes.length ? null : 'waiting_for_validated' }
    }

    if (effectiveTo === 'Queued') {
      if (matchesConfiguredName(issue.owner, config.teammates)) {
        const detail = `Landed in Queued owned by teammate (${issue.owner})`
        await this.emitOrLogWake(
          this.buildWakeFact(issue, burst.fromStatus, effectiveTo, 'teammate_queued', detail, burst.lastEventId, burst.occurredAt),
          actions,
          wakes,
        )
        return { key: issue.key, fromStatus: burst.fromStatus, toStatus: burst.toStatus, effectiveToStatus: effectiveTo, actions, wakes, dropped: null }
      }
      return { key: issue.key, fromStatus: burst.fromStatus, toStatus: burst.toStatus, effectiveToStatus: effectiveTo, actions, wakes, dropped: wakes.length ? null : 'routine_queued' }
    }

    const dropped = effectiveTo === 'In Progress' ? 'routine_in_progress'
      : effectiveTo === 'Decision' ? 'routine_decision'
      : effectiveTo === 'To Do' ? 'routine_todo'
      : effectiveTo === 'Backlog' ? 'routine_backlog'
      : TERMINAL_STATUSES.has(effectiveTo) ? 'routine_terminal' : 'routine_no_op'
    return { key: issue.key, fromStatus: burst.fromStatus, toStatus: burst.toStatus, effectiveToStatus: effectiveTo, actions, wakes, dropped: wakes.length ? null : dropped }
  }
}

interface Delivery {
  ack: () => Promise<void>
  nak: (delayMs?: number) => void
  working?: () => void
}

function notifyBroker(handle: Delivery, delay?: number) {
  try {
    if (delay === undefined) handle.working?.()
    else handle.nak(delay)
  } catch { return }
}

interface PendingBurst extends SettledStatusBurst {
  firstEnqueuedAt: number
  handles: Delivery[]
  timer: ReturnType<typeof setTimeout>
}

export class TswTendDebouncer {
  private readonly pending = new Map<string, PendingBurst>()
  private readonly inFlight = new Map<string, Promise<void>>()
  private readonly active = new Set<Delivery>()
  private readonly maxWaitMs: number
  private heartbeatTimer?: ReturnType<typeof setInterval>
  private closed = false

  constructor(
    private readonly debounceMs: number,
    /** Resolves to a delay when the last event has to come back for a second look. */
    private readonly onSettled: (burst: SettledStatusBurst) => Promise<number | void>,
    private readonly onError: (error: unknown, burst: SettledStatusBurst) => void = () => {},
    maxWaitMs?: number,
  ) {
    this.maxWaitMs = maxWaitMs ?? Math.max(debounceMs * 6, 120_000)
  }

  private ensureHeartbeat() {
    if (this.heartbeatTimer) return
    const intervalMs = Math.min(10_000, Math.max(1_000, Math.floor(this.debounceMs / 2)))
    this.heartbeatTimer = setInterval(() => {
      for (const handle of this.active) notifyBroker(handle)
      for (const entry of this.pending.values()) {
        for (const item of entry.handles) notifyBroker(item)
      }
    }, intervalMs)
    this.heartbeatTimer.unref?.()
  }

  private stopHeartbeatIfIdle() {
    if (this.pending.size === 0 && !this.active.size && this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = undefined
    }
  }

  enqueue(
    event: TendEvent,
    handle: Delivery = { ack: async () => {}, nak: () => {} },
    recheck = false,
  ) {
    if (this.closed) {
      notifyBroker(handle, 1000)
      return
    }
    const issueId = eventIssueId(event)
    if (!issueId) {
      void handle.ack().catch(() => {})
      return
    }
    const subjectId = event.subject.id
    const occurredAt = event.occurred_at ?? event.observed_at ?? new Date().toISOString()
    const issueKey = event.evidence?.source_reference?.issue_key ?? null
    if (event.event_type === 'ticket.blockerCondition.changed') {
      void this.dispatch({
        subjectId, issueId, issueKey, occurredAt, lastEventId: event.event_id, eventCount: 1,
        fromStatus: null, toStatus: null, recheck,
      }, [handle])
      return
    }
    // An old event must not join, and rename, a newer burst.
    if (recheck) {
      void this.dispatch({
        subjectId, issueId, issueKey, occurredAt, lastEventId: event.event_id, eventCount: 1,
        fromStatus: typeof event.change.before === 'string' ? event.change.before : null,
        toStatus: event.change.after, recheck,
      }, [handle])
      return
    }
    const existing = this.pending.get(subjectId)
    if (existing) {
      clearTimeout(existing.timer)
      existing.toStatus = event.change.after
      existing.lastEventId = event.event_id
      existing.occurredAt = occurredAt
      if (issueKey) existing.issueKey = issueKey
      existing.eventCount += 1
      existing.handles.push(handle)
      for (const item of existing.handles) notifyBroker(item)
      const elapsed = Date.now() - existing.firstEnqueuedAt
      const delay = Math.max(0, Math.min(this.debounceMs, this.maxWaitMs - elapsed))
      existing.timer = setTimeout(() => { void this.flushKey(subjectId) }, delay)
      existing.timer.unref?.()
      return
    }

    const entry: PendingBurst = {
      subjectId,
      issueId,
      issueKey,
      fromStatus: typeof event.change.before === 'string' ? event.change.before : null,
      toStatus: event.change.after,
      lastEventId: event.event_id,
      occurredAt,
      eventCount: 1,
      firstEnqueuedAt: Date.now(),
      handles: [handle],
      timer: setTimeout(() => { void this.flushKey(subjectId) }, this.debounceMs),
    }
    entry.timer.unref?.()
    this.pending.set(subjectId, entry)
    this.ensureHeartbeat()
  }

  private flushKey(subjectId: string) {
    const entry = this.pending.get(subjectId)
    if (!entry) return
    clearTimeout(entry.timer)
    this.pending.delete(subjectId)
    const { timer: _timer, firstEnqueuedAt: _firstEnqueuedAt, handles, ...burst } = entry
    return this.dispatch(burst, handles)
  }

  private async dispatch(burst: SettledStatusBurst, handles: Delivery[]) {
    for (const handle of handles) this.active.add(handle)
    this.ensureHeartbeat()
    const previous = this.inFlight.get(burst.subjectId)
    const run = (async () => {
      if (previous) await previous
      try {
        const recheckInMs = await this.onSettled(burst)
        // The last handle belongs to lastEventId, which names the wake.
        const returned = recheckInMs === undefined ? undefined : handles.at(-1)
        await Promise.all(handles.filter(h => h !== returned).map(h => h.ack()))
        if (returned) notifyBroker(returned, recheckInMs!)
      } catch (error) {
        this.onError(error, burst)
        for (const handle of handles) notifyBroker(handle, 5_000)
      }
    })()
    this.inFlight.set(burst.subjectId, run)
    try {
      await run
    } finally {
      for (const handle of handles) this.active.delete(handle)
      if (this.inFlight.get(burst.subjectId) === run) this.inFlight.delete(burst.subjectId)
      this.stopHeartbeatIfIdle()
    }
  }

  async flushAll() {
    await Promise.all([...this.pending.keys()].map(key => this.flushKey(key)))
    await Promise.all(this.inFlight.values())
  }

  async close({ nakPending = true } = {}) {
    this.closed = true
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer)
      if (nakPending) {
        for (const h of entry.handles) notifyBroker(h, 1_000)
      }
    }
    this.pending.clear()
    this.stopHeartbeatIfIdle()
    await Promise.all(this.inFlight.values())
  }

  get pendingCount() {
    return this.pending.size
  }
}
