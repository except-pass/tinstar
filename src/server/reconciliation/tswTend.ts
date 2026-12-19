import { createHash } from 'node:crypto'
import { matchesDependencyTarget } from '../../../event-publisher/jira.js'
import { tendWakeEventId, tendWakeEventType, tendWakeTopic } from '../../../event-publisher/tendWake.js'
import { releasePull } from '../../shared/pullIdentity'
import type { TswTendConfig } from './config'
import type { TendIssue } from './jiraWork'

export const TEND_ACTOR = 'Tin Star Tend'

const TERMINAL_STATUSES = new Set(['Done', 'Canceled'])
const DEPENDENT_TRIGGER_STATUSES = new Set([
  'Done',
  'Canceled',
  'Ready for Review',
  'Verify in Prod',
  'Waiting for Prod Release',
])

export type TendWakeReason =
  | 'review_needed'
  | 'teammate_wait'
  | 'teammate_queued'
  | 'ambiguous_dependent'

export type TendDropReason =
  | 'non_project'
  | 'ignored_event_type'
  | 'in_progress_live_worker'
  | 'routine_in_progress'
  | 'worker_opened_decision'
  | 'routine_decision'
  | 'deferred_todo'
  | 'routine_todo'
  | 'routine_backlog'
  | 'waiting_for_validated'
  | 'review_assigned'
  | 'routine_queued'
  | 'routine_terminal'
  | 'routine_no_op'

export interface TicketStatusEvent {
  schema: string
  event_id: string
  event_type: string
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
  change: {
    field: string
    before?: unknown
    after: string
  }
  evidence?: {
    source_reference?: {
      issue_id?: string
      issue_key?: string
    }
  }
}

export interface SettledStatusBurst {
  subjectId: string
  issueId: string
  issueKey: string | null
  fromStatus: string | null
  toStatus: string
  lastEventId: string
  occurredAt: string
  eventCount: number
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
    }
  }
}

export interface TendActionRecord {
  action: 'set_flag' | 'clear_flag' | 'close_epic' | 'resolve_wait' | 'emit_wake' | 'skip_never_queue'
  key: string
  dryRun: boolean
  detail: string
}

export interface TendEvaluationResult {
  key: string | null
  fromStatus: string | null
  toStatus: string
  effectiveToStatus: string
  actions: TendActionRecord[]
  wakes: TendWakeFact[]
  dropped: TendDropReason | null
}

export interface TendJiraAdapter {
  readonly projectId: string
  readonly cloudId: string
  readonly jiraSite: string
  readonly epicIssueTypeId?: string
  readonly blocksLinkTypeId: string
  readTendIssue(
    identifier: string,
    options?: { flaggedField?: string; parentField?: string; includeCommentUrls?: boolean },
  ): Promise<TendIssue>
  setTendFlag(
    cardId: string,
    operationId: string,
    flagged: boolean,
    flaggedField: string,
    flaggedValue: string,
    actor: string,
  ): Promise<unknown>
  epicChildren(epicKey: string): Promise<Array<{ id: string; key: string; status: string; issueTypeId: string | null }>>
  closeTendEpic(
    cardId: string,
    operationId: string,
    transition: { id?: string; name?: string; to?: string },
    comment: string,
    actor: string,
  ): Promise<unknown>
  waitingForTendCards(options?: { flaggedField?: string; parentField?: string; waitingStatus?: string }): Promise<TendIssue[]>
  clearWaitAndFlagForTend(
    cardId: string,
    operationId: string,
    options: { clearBlocker: boolean; clearFlagField?: string },
    actor: string,
  ): Promise<unknown>
  transition(
    input: { card_id: string; operation_id: string; verb: 'Resolve Wait'; to: 'Queued'; evidence: string },
    actor: string,
    beforeWrite?: undefined,
    deferAudit?: boolean,
    handoffPreflight?: undefined,
    preferredTransition?: { id?: string; name?: string },
  ): Promise<{ outcome: string; message?: string }>
}

export interface TendRuntimeDependencies {
  jira: TendJiraAdapter
  config: TswTendConfig
  hasLiveWorker?: (cardId: string) => Promise<boolean>
  publishWake: (wake: TendWakeFact) => Promise<void>
  log?: (message: string, detail?: Record<string, unknown>) => void
  now?: () => number
}

const issueKeyPattern = /^([A-Z][A-Z0-9_]*)-[1-9]\d*$/
const prTokenPattern = /\b([\w.-]+\/[\w.-]+#[1-9]\d*)\b/gi
const prUrlPattern = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*(?:[/?#][^\s)>\]"']*)?/gi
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

export function parseTicketStatusEvent(raw: unknown): TicketStatusEvent | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const candidate = raw as Record<string, any>
  if (candidate.schema !== 'event-publisher.event.v1' ||
    candidate.event_type !== 'ticket.status.changed' ||
    typeof candidate.event_id !== 'string' ||
    candidate.subject?.type !== 'ticket' ||
    typeof candidate.subject?.id !== 'string' ||
    candidate.change?.field !== 'status' ||
    typeof candidate.change?.after !== 'string') {
    return null
  }
  return candidate as TicketStatusEvent
}

export function isInConfiguredProject(
  event: TicketStatusEvent,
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
  for (const match of text.match(prUrlPattern) ?? []) {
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

function parseStructuredEventWait(candidate: TendIssue): { target: string; field: string; equals: unknown } | null {
  if (candidate.externalBlocker.type !== 'Event') return null
  const firstLine = candidate.externalBlocker.unblocks_when.split(/\r?\n/)[0]?.trim() ?? ''
  const match = /^tinstar-wait-v1\s+(\{.*\})$/.exec(firstLine)
  if (!match) return null
  try {
    const parsed = JSON.parse(match[1]!) as { field?: unknown; equals?: unknown }
    if (typeof parsed.field !== 'string' || !Object.hasOwn(parsed, 'equals')) return null
    return { target: candidate.externalBlocker.target.trim(), field: parsed.field, equals: parsed.equals }
  } catch {
    return null
  }
}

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
  if (matchedStages.length > 1) return 'ambiguous'
  if (matchedStages.length === 1) {
    if (mentionsCompound && triggerStatus !== 'Done') return 'ambiguous'
    return matchedStages[0]!.satisfiedBy.includes(triggerStatus)
      ? (mentionsCompound ? 'ambiguous' : 'satisfied')
      : 'unsatisfied'
  }
  if (triggerStatus !== 'Done') return 'unsatisfied'
  return mentionsCompound ? 'ambiguous' : 'satisfied'
}

export function classifyDependentMatch(
  candidate: TendIssue,
  trigger: TendIssue,
  triggerStatus: string,
  cloudId: string,
  site: string,
  blocksLinkTypeId: string,
): DependentClassification {
  const blockerTarget = candidate.externalBlocker.target
  const unblocksWhen = candidate.externalBlocker.unblocks_when
  const targetMatches = matchesTextMention(blockerTarget, trigger, site)
  const conditionMatches = matchesTextMention(unblocksWhen, trigger, site)
  const inwardBlocks = candidate.links.filter(link => link.direction === 'inward' && link.type_id === blocksLinkTypeId)
  const linkMatches = inwardBlocks.some(link => link.target_id === trigger.issueId || link.target_key === trigger.key)

  if (!targetMatches && !conditionMatches && !linkMatches) {
    return { kind: 'no_match' }
  }

  const structuredWait = parseStructuredEventWait(candidate)
  if (structuredWait) {
    const encodedTicketTopic = `tinstar.state.jira.ticket.${Buffer.from(ticketSubjectId(cloudId, trigger.issueId)).toString('base64url')}`
    if (structuredWait.target !== encodedTicketTopic || structuredWait.field !== 'status') {
      return { kind: 'unsatisfied', reason: 'Managed by tinstar-wait-v1 external state wait' }
    }
    if (structuredWait.equals !== triggerStatus) {
      return { kind: 'unsatisfied', reason: `Waiting for status ${String(structuredWait.equals)}, currently ${triggerStatus}` }
    }
  } else {
    if (triggerStatus === 'Canceled') {
      return { kind: 'ambiguous', reason: `${trigger.key} moved to Canceled; dependent wait needs judgment` }
    }
    if (candidate.externalBlocker.type === 'Actor' && !targetMatches) {
      return { kind: 'ambiguous', reason: `Actor wait (${blockerTarget || 'unnamed'}) mentions ${trigger.key}` }
    }
    if (candidate.externalBlocker.type === 'Actor' && targetMatches && unblocksWhen.trim() && expectedWaitSatisfied(unblocksWhen, triggerStatus) === 'ambiguous') {
      return { kind: 'ambiguous', reason: `Actor wait on ${trigger.key} has conditional unblock text` }
    }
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

  if (!structuredWait) {
    if (linkMatches && !targetMatches && !conditionMatches) {
      if (triggerStatus !== 'Done') {
        return { kind: 'unsatisfied', reason: `Blocked by ${trigger.key}, which is ${triggerStatus} (not Done)` }
      }
    } else {
      const stageResult = expectedWaitSatisfied(unblocksWhen, triggerStatus)
      if (stageResult === 'unsatisfied') {
        return { kind: 'unsatisfied', reason: `Condition not yet satisfied at ${triggerStatus}` }
      }
      if (stageResult === 'ambiguous') {
        return { kind: 'ambiguous', reason: `Unblocks When requires judgment for ${trigger.key} -> ${triggerStatus}` }
      }
    }
  }

  if (!candidate.owner) {
    return { kind: 'ambiguous', reason: 'Dependent card has no Owner for Queued' }
  }
  if (!candidate.instructionText.trim()) {
    return { kind: 'ambiguous', reason: 'Dependent card lacks instructions/description for Queued' }
  }
  if (candidate.decisionSummary.error || candidate.decisionSummary.open.length > 0) {
    return { kind: 'ambiguous', reason: 'Dependent card has open or unreadable Decision Questions' }
  }
  return { kind: 'satisfied', reason: `${trigger.key} reached ${triggerStatus}` }
}

function isFutureDate(value: string | null, nowMs: number): boolean {
  if (!value) return false
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const today = new Date(nowMs).toISOString().slice(0, 10)
    return value > today
  }
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) && parsed > nowMs
}

export class TswTendHandler {
  private readonly now: () => number
  private readonly log: (message: string, detail?: Record<string, unknown>) => void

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
        after: {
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
          ...(relatedKey ? { related_key: relatedKey } : {}),
        },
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
      this.log('dry-run: would emit PM Bot tend wake', { key: after.key, reason: after.reason, detail: after.detail })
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

  private async handleWaitingForValidation(issue: TendIssue, lastEventId: string, actions: TendActionRecord[]) {
    const { config, jira } = this.deps
    const flaggedField = config.fields.flagged
    const blankCondition = !issue.externalBlocker.unblocks_when.trim()
    if (!flaggedField) {
      if (blankCondition) this.log('Waiting For card has blank Unblocks When, but fields.flagged is unconfigured', { key: issue.key })
      return
    }
    if (blankCondition && issue.flagged === false) {
      actions.push({ action: 'set_flag', key: issue.key, dryRun: config.dryRun, detail: 'Unblocks When is blank' })
      if (config.dryRun) {
        this.log('dry-run: would set yellow Flag', { key: issue.key, field: flaggedField })
        return
      }
      await jira.setTendFlag(
        issue.cardId,
        tendOperationId('flag', issue.issueId, lastEventId, 'set'),
        true,
        flaggedField,
        config.fields.flaggedValue,
        TEND_ACTOR,
      )
    } else if (!blankCondition && issue.flagged === true) {
      actions.push({ action: 'clear_flag', key: issue.key, dryRun: config.dryRun, detail: 'Unblocks When is filled' })
      if (config.dryRun) {
        this.log('dry-run: would clear yellow Flag', { key: issue.key, field: flaggedField })
        return
      }
      await jira.setTendFlag(
        issue.cardId,
        tendOperationId('flag', issue.issueId, lastEventId, 'clear'),
        false,
        flaggedField,
        config.fields.flaggedValue,
        TEND_ACTOR,
      )
    }
  }

  private async handleFinishedEpic(issue: TendIssue, lastEventId: string, actions: TendActionRecord[]) {
    const { config, jira } = this.deps
    const parent = issue.parent
    if (!parent) return
    if (parent.projectId && parent.projectId !== jira.projectId) return
    const isEpic = jira.epicIssueTypeId
      ? parent.issueTypeId === jira.epicIssueTypeId
      : parent.issueTypeName === 'Epic'
    if (!isEpic) return
    if (parent.status && TERMINAL_STATUSES.has(parent.status)) return

    const children = await jira.epicChildren(parent.key)
    if (!children.length || !children.every(child => TERMINAL_STATUSES.has(child.status))) return

    const childList = children.slice(0, 8).map(c => `${c.key} (${c.status})`).join(', ')
    const suffix = children.length > 8 ? `, and ${children.length - 8} more` : ''
    const comment = `All ${children.length} child issue(s) are terminal (${childList}${suffix}); closing Epic.`
    const closeTransition = config.transitions.epicClose
    this.assertSafeTransition(closeTransition.name ?? 'Close', closeTransition.to ?? 'Done', { key: parent.key, issueId: parent.id })

    actions.push({ action: 'close_epic', key: parent.key, dryRun: config.dryRun, detail: comment })
    if (config.dryRun) {
      this.log('dry-run: would close finished Epic', { epic: parent.key, comment })
      return
    }
    const epicCardId = `jira:${new URL(jira.jiraSite).hostname}:${jira.projectId}:${parent.id}`
    await jira.closeTendEpic(
      epicCardId,
      tendOperationId('close-epic', parent.id, lastEventId),
      closeTransition,
      comment,
      TEND_ACTOR,
    )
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
    const waitingCards = await jira.waitingForTendCards({
      flaggedField: config.fields.flagged,
      parentField: config.fields.parent,
      waitingStatus: 'Waiting For',
    })
    for (const candidate of waitingCards) {
      if (candidate.issueId === issue.issueId || candidate.key === issue.key) continue
      const match = classifyDependentMatch(
        candidate,
        issue,
        effectiveTo,
        jira.cloudId,
        jira.jiraSite,
        jira.blocksLinkTypeId,
      )
      if (match.kind === 'no_match' || match.kind === 'unsatisfied') continue
      if (isNeverQueueCard(candidate, config.neverQueue)) {
        actions.push({
          action: 'skip_never_queue',
          key: candidate.key,
          dryRun: config.dryRun,
          detail: `Skipped never-Queue dependent of ${issue.key}: ${match.reason}`,
        })
        continue
      }
      if (match.kind === 'ambiguous') {
        const wake = this.buildWakeFact(
          candidate,
          candidate.status,
          candidate.status,
          'ambiguous_dependent',
          match.reason,
          lastEventId,
          occurredAt,
          issue.issueId,
          issue.key,
        )
        await this.emitOrLogWake(wake, actions, wakes)
        continue
      }

      const evidence = `Dependency ${issue.key} reached ${effectiveTo}; resolved wait to Queued.`
      this.assertSafeTransition('Resolve Wait', 'Queued', candidate)
      actions.push({ action: 'resolve_wait', key: candidate.key, dryRun: config.dryRun, detail: evidence })
      if (config.dryRun) {
        this.log('dry-run: would Resolve Wait to Queued', { key: candidate.key, trigger: issue.key, evidence })
        continue
      }
      const opBase = tendOperationId('resolve', candidate.issueId, lastEventId)
      if (candidate.externalPresent || candidate.flagged === true) {
        await jira.clearWaitAndFlagForTend(
          candidate.cardId,
          `${opBase}:clr`,
          {
            clearBlocker: candidate.externalPresent,
            clearFlagField: candidate.flagged ? config.fields.flagged : undefined,
          },
          TEND_ACTOR,
        )
      }
      const res = await jira.transition(
        {
          card_id: candidate.cardId,
          operation_id: `${opBase}:res`,
          verb: 'Resolve Wait',
          to: 'Queued',
          evidence,
        },
        TEND_ACTOR,
        undefined,
        false,
        undefined,
        config.transitions.resolveWait,
      )
      if (res.outcome !== 'saved') {
        throw new Error(`Resolve Wait failed on ${candidate.key}: ${res.message ?? res.outcome}`)
      }
    }
  }

  private async hasLiveWorkerSignal(issue: TendIssue): Promise<boolean> {
    if (issue.firstMateTasks.workerLinks.status === 'valid' && issue.firstMateTasks.workerLinks.tasks.length > 0) return true
    if (issue.assignee || issue.lastTouchedBy) return true
    if (this.deps.hasLiveWorker) {
      return await this.deps.hasLiveWorker(issue.cardId).catch(() => false)
    }
    return false
  }

  async evaluateAndHandle(burst: SettledStatusBurst): Promise<TendEvaluationResult> {
    const { config, jira } = this.deps
    const actions: TendActionRecord[] = []
    const wakes: TendWakeFact[] = []

    const issue = await jira.readTendIssue(burst.issueId, {
      flaggedField: config.fields.flagged,
      parentField: config.fields.parent,
      includeCommentUrls: DEPENDENT_TRIGGER_STATUSES.has(burst.toStatus),
    })

    if (!config.projectKeys.includes(issue.projectKey)) {
      return {
        key: issue.key,
        fromStatus: burst.fromStatus,
        toStatus: burst.toStatus,
        effectiveToStatus: issue.status,
        actions,
        wakes,
        dropped: 'non_project',
      }
    }

    const effectiveTo = issue.status
    if (effectiveTo !== burst.toStatus) {
      this.log('Issue status moved after burst settled; evaluating live status', {
        key: issue.key,
        settledStatus: burst.toStatus,
        liveStatus: effectiveTo,
      })
    }

    if (effectiveTo === 'Waiting For') {
      await this.handleWaitingForValidation(issue, burst.lastEventId, actions)
    }
    if (TERMINAL_STATUSES.has(effectiveTo)) {
      await this.handleFinishedEpic(issue, burst.lastEventId, actions)
    }
    if (DEPENDENT_TRIGGER_STATUSES.has(effectiveTo)) {
      await this.handleDependents(issue, effectiveTo, burst.lastEventId, burst.occurredAt, actions, wakes)
    }

    // Evaluate whether PM Bot needs to wake for this card itself.
    if (effectiveTo === 'Ready for Review') {
      const noNamedReviewer = !issue.assignee || matchesConfiguredName(issue.assignee, config.ownerReviewers)
      if (noNamedReviewer) {
        const detail = issue.assignee
          ? `Ready for Review assigned to owner reviewer (${issue.assignee})`
          : 'Ready for Review with no named reviewer'
        await this.emitOrLogWake(
          this.buildWakeFact(issue, burst.fromStatus, effectiveTo, 'review_needed', detail, burst.lastEventId, burst.occurredAt),
          actions,
          wakes,
        )
        return { key: issue.key, fromStatus: burst.fromStatus, toStatus: burst.toStatus, effectiveToStatus: effectiveTo, actions, wakes, dropped: null }
      }
      return { key: issue.key, fromStatus: burst.fromStatus, toStatus: burst.toStatus, effectiveToStatus: effectiveTo, actions, wakes, dropped: wakes.length ? null : 'review_assigned' }
    }

    if (effectiveTo === 'Waiting For') {
      if (burst.fromStatus !== 'Waiting For' && matchesConfiguredName(issue.externalBlocker.target, config.teammates)) {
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

    if (effectiveTo === 'In Progress') {
      const live = Boolean(issue.owner) && await this.hasLiveWorkerSignal(issue)
      return {
        key: issue.key,
        fromStatus: burst.fromStatus,
        toStatus: burst.toStatus,
        effectiveToStatus: effectiveTo,
        actions,
        wakes,
        dropped: wakes.length ? null : (live ? 'in_progress_live_worker' : 'routine_in_progress'),
      }
    }

    if (effectiveTo === 'Decision') {
      const hasOpenQuestions = issue.decisionSummary.error === null && issue.decisionSummary.open.length > 0
      const workerOpened = hasOpenQuestions && (Boolean(issue.owner) || await this.hasLiveWorkerSignal(issue))
      return {
        key: issue.key,
        fromStatus: burst.fromStatus,
        toStatus: burst.toStatus,
        effectiveToStatus: effectiveTo,
        actions,
        wakes,
        dropped: wakes.length ? null : (workerOpened ? 'worker_opened_decision' : 'routine_decision'),
      }
    }

    if (effectiveTo === 'To Do') {
      const deferred = isNeverQueueCard(issue, config.neverQueue) ||
        issue.labels.some(label => config.deferredLabels.some(d => d.toLowerCase() === label.toLowerCase())) ||
        isFutureDate(issue.dueDate, this.now()) ||
        isFutureDate(issue.nextCheckInAt, this.now())
      return {
        key: issue.key,
        fromStatus: burst.fromStatus,
        toStatus: burst.toStatus,
        effectiveToStatus: effectiveTo,
        actions,
        wakes,
        dropped: wakes.length ? null : (deferred ? 'deferred_todo' : 'routine_todo'),
      }
    }

    if (effectiveTo === 'Backlog') {
      return { key: issue.key, fromStatus: burst.fromStatus, toStatus: burst.toStatus, effectiveToStatus: effectiveTo, actions, wakes, dropped: wakes.length ? null : 'routine_backlog' }
    }

    if (TERMINAL_STATUSES.has(effectiveTo)) {
      return { key: issue.key, fromStatus: burst.fromStatus, toStatus: burst.toStatus, effectiveToStatus: effectiveTo, actions, wakes, dropped: wakes.length ? null : 'routine_terminal' }
    }

    return { key: issue.key, fromStatus: burst.fromStatus, toStatus: burst.toStatus, effectiveToStatus: effectiveTo, actions, wakes, dropped: wakes.length ? null : 'routine_no_op' }
  }
}

interface PendingBurst {
  subjectId: string
  issueId: string
  issueKey: string | null
  fromStatus: string | null
  toStatus: string
  lastEventId: string
  occurredAt: string
  eventCount: number
  firstEnqueuedAt: number
  handles: Array<{ ack: () => Promise<void>; nak: (delayMs?: number) => void; working?: () => void }>
  timer: ReturnType<typeof setTimeout>
}

export class TswTendDebouncer {
  private readonly pending = new Map<string, PendingBurst>()
  private readonly inFlight = new Set<Promise<void>>()
  private readonly maxWaitMs: number
  private heartbeatTimer?: ReturnType<typeof setInterval>
  private closed = false

  constructor(
    private readonly debounceMs: number,
    private readonly onSettled: (burst: SettledStatusBurst) => Promise<void>,
    private readonly onError: (error: unknown, burst: SettledStatusBurst) => void = () => {},
    maxWaitMs?: number,
  ) {
    this.maxWaitMs = maxWaitMs ?? Math.max(debounceMs * 6, 120_000)
  }

  private ensureHeartbeat() {
    if (this.heartbeatTimer || this.debounceMs < 2_000) return
    const intervalMs = Math.min(10_000, Math.max(1_000, Math.floor(this.debounceMs / 2)))
    this.heartbeatTimer = setInterval(() => {
      for (const entry of this.pending.values()) {
        for (const item of entry.handles) item.working?.()
      }
    }, intervalMs)
    this.heartbeatTimer.unref?.()
  }

  private stopHeartbeatIfIdle() {
    if (this.pending.size === 0 && this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = undefined
    }
  }

  enqueue(
    event: TicketStatusEvent,
    handle: { ack: () => Promise<void>; nak: (delayMs?: number) => void; working?: () => void } = { ack: async () => {}, nak: () => {} },
  ) {
    if (this.closed) {
      handle.nak(1000)
      return
    }
    const issueId = event.evidence?.source_reference?.issue_id ?? parseIssueIdFromSubject(event.subject.id)
    if (!issueId) {
      void handle.ack().catch(() => {})
      return
    }
    const subjectId = event.subject.id
    const occurredAt = event.occurred_at ?? event.observed_at ?? new Date().toISOString()
    const issueKey = event.evidence?.source_reference?.issue_key ?? null
    const existing = this.pending.get(subjectId)
    if (existing) {
      clearTimeout(existing.timer)
      existing.toStatus = event.change.after
      existing.lastEventId = event.event_id
      existing.occurredAt = occurredAt
      if (issueKey) existing.issueKey = issueKey
      existing.eventCount += 1
      existing.handles.push(handle)
      for (const item of existing.handles) item.working?.()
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

  private async flushKey(subjectId: string) {
    const entry = this.pending.get(subjectId)
    if (!entry) return
    clearTimeout(entry.timer)
    this.pending.delete(subjectId)
    this.stopHeartbeatIfIdle()

    const burst: SettledStatusBurst = {
      subjectId: entry.subjectId,
      issueId: entry.issueId,
      issueKey: entry.issueKey,
      fromStatus: entry.fromStatus,
      toStatus: entry.toStatus,
      lastEventId: entry.lastEventId,
      occurredAt: entry.occurredAt,
      eventCount: entry.eventCount,
    }
    const run = (async () => {
      try {
        await this.onSettled(burst)
        await Promise.all(entry.handles.map(h => h.ack()))
      } catch (error) {
        this.onError(error, burst)
        for (const h of entry.handles) h.nak(5_000)
      }
    })()
    this.inFlight.add(run)
    try {
      await run
    } finally {
      this.inFlight.delete(run)
    }
  }

  async flushAll() {
    await Promise.all([...this.pending.keys()].map(key => this.flushKey(key)))
    await Promise.all([...this.inFlight])
  }

  async close({ nakPending = true } = {}) {
    this.closed = true
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer)
      if (nakPending) {
        for (const h of entry.handles) h.nak(1_000)
      }
    }
    this.pending.clear()
    this.stopHeartbeatIfIdle()
    await Promise.all([...this.inFlight])
  }

  get pendingCount() {
    return this.pending.size
  }
}
