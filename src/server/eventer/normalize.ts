import { z } from 'zod'
import {
  eventerFactSchema,
  eventerFamilySchema,
  eventerStateObservationSchema,
  type EventerEnvironment,
  type EventerFact,
  type EventerFamily,
  type EventerStateObservation,
} from '../../shared/eventer'

// Routing metadata travels only as far as the delivery reservation, never into history.
const cardNoticeSchema = z.object({
  rules: z.record(z.enum(['held', 'self'])),
  notice: z.object({
    card: z.string().min(1),
    line: z.string().min(1).max(3940).regex(/^[^\r\n\0]+$/),
    url: z.string().url().startsWith('https://'),
  }).strict().optional(),
}).strict()

export type IncomingFact = EventerFact & { card_notice?: z.infer<typeof cardNoticeSchema> }

const validEnvironments = new Set<EventerEnvironment>(['prod', 'staging', 'dev', 'lab', 'test', 'fixture'])
const singleInstanceProviders = new Set(['jira', 'github', 'firstmate'])

function inferFamily(provider: unknown, eventType: unknown, topic: unknown): EventerFamily {
  if (typeof provider === 'string') {
    const parsed = eventerFamilySchema.safeParse(provider)
    if (parsed.success) return parsed.data
    if (provider === 'manual') return 'resource'
  }
  if (typeof topic === 'string') {
    if (topic.includes('.guardian.')) return 'guardian'
    if (topic.includes('.release.')) return 'release'
    if (topic.includes('.deployment.')) return 'deployment'
    if (topic.includes('.workflow')) return 'ci'
  }
  if (typeof eventType === 'string') {
    if (eventType.startsWith('ticket.')) return 'jira'
    if (eventType.startsWith('pr.') || eventType.startsWith('tag.')) return 'github'
    if (eventType.startsWith('worker.') || eventType.startsWith('task.')) return 'firstmate'
    if (eventType.startsWith('cmsandbox.release')) return 'release'
    if (eventType.startsWith('deployment.')) return 'deployment'
  }
  return 'resource'
}

/**
 * Infers canonical event environment strictly in deterministic priority order:
 * 1. Explicit valid environment (`raw.environment`, `source.environment`,
 *    `evidence.source_reference.environment`, state wrapper or state payload).
 * 2. `source.mode` when `'fixture'` or `'test'` (never treated as real).
 * 3. Canonical topic segment (`.lab.`, `.staging.`, `.dev.`, `.prod.`).
 * 4. Single-instance real providers (`jira`, `github`, `firstmate`) with mode
 *    `'live'` or absent -> `'prod'`.
 * 5. For states, a deployment environment from step 3 after the provider in
 *    a colon-separated `source_id` (e.g. `guardian:lab:<serial>`). With three
 *    or more parts, skip the last part because it can be an entity ID.
 * 6. `deployment` events whose fields report `environment: 'floor'`, OR
 *    `deployment.revision.changed` / state from the `/api/deployment` endpoint -> `'prod'`.
 * 7. Anything else (e.g. `guardian` without known environment, unknown providers) -> `null`.
 */
function inferEnvironment(input: {
  raw: Record<string, unknown>
  source: Record<string, unknown> | undefined
  evidenceRef: Record<string, unknown> | undefined
  stateObj: Record<string, unknown> | null
  topic: string
  sourceId: string
  provider: unknown
  eventType: unknown
}): EventerEnvironment | null {
  const { raw, source, evidenceRef, stateObj, topic, sourceId, provider, eventType } = input
  const statePayload = stateObj?.state && typeof stateObj.state === 'object' && !Array.isArray(stateObj.state)
    ? stateObj.state as Record<string, unknown>
    : undefined
  for (const candidate of [
    raw.environment,
    source?.environment,
    evidenceRef?.environment,
    stateObj?.environment,
    statePayload?.environment,
  ]) {
    if (typeof candidate === 'string') {
      if (validEnvironments.has(candidate as EventerEnvironment)) {
        return candidate as EventerEnvironment
      }
      if (candidate.trim() !== '' && candidate !== 'floor') {
        return null
      }
    }
  }

  const mode = source?.mode
  if (mode === 'fixture' || mode === 'test') {
    return mode
  }

  if (topic.includes('.lab.')) return 'lab'
  if (topic.includes('.staging.')) return 'staging'
  if (topic.includes('.dev.')) return 'dev'
  if (topic.includes('.prod.')) return 'prod'

  if (
    typeof provider === 'string' &&
    singleInstanceProviders.has(provider) &&
    (mode === 'live' || mode === undefined || mode === null)
  ) {
    return 'prod'
  }

  if (stateObj !== null && sourceId) {
    const parts = sourceId.split(':')
    for (const part of parts.slice(1, parts.length >= 3 ? -1 : undefined)) {
      if (part === 'prod' || part === 'staging' || part === 'dev' || part === 'lab') return part
    }
  }

  const isDeployment = provider === 'deployment' ||
    (typeof eventType === 'string' && eventType.startsWith('deployment.'))
  if (isDeployment) {
    const change = raw.change as Record<string, unknown> | undefined
    const after = change?.after && typeof change.after === 'object' && !Array.isArray(change.after)
      ? change.after as Record<string, unknown>
      : undefined
    const fields = raw.fields && typeof raw.fields === 'object' && !Array.isArray(raw.fields)
      ? raw.fields as Record<string, unknown>
      : undefined
    if (fields?.environment === 'floor' || after?.environment === 'floor' || change?.environment === 'floor' || evidenceRef?.environment === 'floor') {
      return 'prod'
    }
    const endpoint = typeof evidenceRef?.endpoint === 'string' ? evidenceRef.endpoint : ''
    if (
      (eventType === 'deployment.revision.changed' || stateObj !== null) &&
      endpoint.endsWith('/api/deployment')
    ) {
      return 'prod'
    }
  }

  return null
}

function asRecord(val: unknown): Record<string, unknown> | undefined {
  return val && typeof val === 'object' && !Array.isArray(val) ? val as Record<string, unknown> : undefined
}

function nonEmptyString(val: unknown): string | null {
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : null
}

function looksInternalOrHash(val: string): boolean {
  return /^[a-f0-9]{20,}$/i.test(val) || val.includes(':') || val.startsWith('tinstar.')
}

function shortRepoName(repo: string | null): string | null {
  if (!repo) return null
  const parts = repo.split('/').filter(Boolean)
  return parts.length > 0 ? parts[parts.length - 1]! : repo
}

const CONCLUSION_PHRASES: Record<string, { singular: string; plural?: string }> = {
  success: { singular: 'passed' },
  succeeded: { singular: 'passed' },
  failure: { singular: 'failed' },
  failed: { singular: 'failed' },
  error: { singular: 'failed' },
  partial_failure: { singular: 'partially failed' },
  cancelled: { singular: 'was cancelled', plural: 'were cancelled' },
  canceled: { singular: 'was cancelled', plural: 'were cancelled' },
  timed_out: { singular: 'timed out' },
  action_required: { singular: 'needs action', plural: 'need action' },
  skipped: { singular: 'was skipped', plural: 'were skipped' },
  startup_failure: { singular: 'failed to start' },
  neutral: { singular: 'finished' },
  stale: { singular: 'went stale' },
}

function hasKnownConclusion(raw: string): boolean {
  return Object.hasOwn(CONCLUSION_PHRASES, raw.trim().toLowerCase())
}

function humanizeConclusion(raw: string, plural = false): string {
  const key = raw.trim().toLowerCase()
  const entry = Object.hasOwn(CONCLUSION_PHRASES, key) ? CONCLUSION_PHRASES[key] : undefined
  if (!entry) return raw.replaceAll('_', ' ')
  return (plural ? entry.plural : undefined) ?? entry.singular
}

function humanizeReason(reason: string): string {
  const known: Record<string, string> = {
    missing_unblock_condition: 'Waiting card needs unblock condition',
    missing_owner: 'Waiting card needs owner',
    missing_waiting_on: 'Waiting card needs target',
    overdue: 'Waiting check-in overdue',
    check_in_due: 'Waiting check-in due',
  }
  if (Object.hasOwn(known, reason)) return known[reason]!
  const clean = reason.replace(/[_-]+/g, ' ').trim()
  if (!clean) return 'Check triggered'
  return clean.charAt(0).toUpperCase() + clean.slice(1)
}

function familyCategoryName(family: EventerFamily): string {
  switch (family) {
    case 'jira': return 'Ticket'
    case 'github': return 'Repository'
    case 'ci': return 'CI'
    case 'release': return 'Release'
    case 'deployment': return 'Deployment'
    case 'guardian': return 'Gateway'
    case 'firstmate': return 'Worker'
    case 'timer': return 'Schedule'
    case 'team': return 'Team'
    case 'partner': return 'Partner'
    case 'routing': return 'Routing'
    case 'resource': return 'System'
  }
}

function extractGuardianSerial(
  evidenceRef: Record<string, unknown> | undefined,
  rawSubject: { id?: unknown } | undefined,
  sourceId: string,
  topic: string,
): string | null {
  const fromRef = nonEmptyString(evidenceRef?.serial)
  if (fromRef && !looksInternalOrHash(fromRef)) return fromRef
  if (typeof rawSubject?.id === 'string') {
    const seg = rawSubject.id.split(':').pop()?.trim()
    if (seg && !looksInternalOrHash(seg)) return seg
  }
  if (sourceId.includes(':')) {
    const seg = sourceId.split(':').pop()?.trim()
    if (seg && !looksInternalOrHash(seg)) return seg
  }
  if (topic.startsWith('tinstar.state.guardian.')) {
    const seg = topic.slice('tinstar.state.guardian.'.length).trim()
    if (seg && !looksInternalOrHash(seg)) return seg
  }
  return null
}

function summarizeState(input: {
  topic: string
  family: EventerFamily
  sourceId: string
  rawSubject: { type?: unknown; id?: unknown } | undefined
  evidenceRef: Record<string, unknown> | undefined
  rawState: Record<string, boolean | number | string> | null
  freshness: EventerStateObservation['freshness']
}): string {
  const { topic, family, sourceId, rawSubject, evidenceRef, rawState, freshness } = input
  const unavailable = rawState === null || freshness === 'missing' || freshness === 'expired'

  if (topic.startsWith('tinstar.state.guardian.') || rawSubject?.type === 'guardian') {
    const serial = extractGuardianSerial(evidenceRef, rawSubject, sourceId, topic)
    const label = serial ? `Gateway ${serial}` : 'Gateway'
    if (unavailable) return `${label} status unavailable`
    if (typeof rawState.online === 'boolean') {
      return `${label} is ${rawState.online ? 'online' : 'offline'}`
    }
    return `${label} status updated`
  }

  if (topic.startsWith('tinstar.state.jira.ticket.') || rawSubject?.type === 'ticket') {
    const issueKey = nonEmptyString(evidenceRef?.issue_key)
    const ticket = issueKey && !looksInternalOrHash(issueKey) ? issueKey : 'Ticket'
    if (unavailable) return `${ticket} status unavailable`
    const status = nonEmptyString(rawState.status)
    return status ? `${ticket} is ${status}` : `${ticket} status updated`
  }

  if (topic.startsWith('tinstar.state.release.') || rawSubject?.type === 'release') {
    if (unavailable) return 'Release status unavailable'
    const tag = nonEmptyString(rawState.tag) ?? nonEmptyString(rawState.version) ?? nonEmptyString(evidenceRef?.tag)
    const status = nonEmptyString(rawState.status)
    if (tag && status) {
      return hasKnownConclusion(status) ? `Release ${tag} ${humanizeConclusion(status)}` : `Release ${tag} is ${status}`
    }
    if (tag) return `Release ${tag} active`
    return 'Release status updated'
  }

  if (
    topic.startsWith('tinstar.coordinator.workflow.') ||
    topic.startsWith('tinstar.state.github.workflow.') ||
    sourceId === 'github:workflow-deployment' ||
    sourceId === 'github:workflow-completion'
  ) {
    const workflow = nonEmptyString(evidenceRef?.workflow) ?? nonEmptyString(evidenceRef?.workflow_name)
    const repository = shortRepoName(nonEmptyString(evidenceRef?.repository))
    const label = workflow ? `CI: ${workflow}` : 'A CI run'
    const suffix = repository ? ` (${repository})` : ''
    if (unavailable) return `${label} status is unavailable${suffix}`
    const conclusion = nonEmptyString(rawState.conclusion)
    if (nonEmptyString(rawState.revision) && (!conclusion || conclusion === 'success')) {
      // GitHub's default provider environment does not identify the deployment target.
      const target = nonEmptyString(evidenceRef?.environment)
      const detail = target ? ` to ${target}` : workflow ? ` (${workflow})` : ''
      return repository ? `${repository} deployed${detail}` : `A deployment succeeded${detail}`
    }
    return `${label} ${conclusion ? humanizeConclusion(conclusion) : 'was updated'}${suffix}`
  }

  if (topic.startsWith('tinstar.state.deployment.') || rawSubject?.type === 'deployment') {
    if (unavailable) return 'Deployment status unavailable'
    const comp = topic.startsWith('tinstar.state.deployment.') ? topic.split('.').pop()?.trim() : undefined
    if (comp && !looksInternalOrHash(comp) && !validEnvironments.has(comp as EventerEnvironment)) {
      return `Service ${comp} deployed`
    }
    return 'Deployment status updated'
  }

  if (topic.startsWith('tinstar.state.firstmate.')) {
    const subjectLabel = topic.includes('.worker.') ? 'Worker' : topic.includes('.task.') ? 'Task' : 'Agent'
    return unavailable ? `${subjectLabel} status unavailable` : `${subjectLabel} status updated`
  }

  if (topic.startsWith('tinstar.state.lab.')) {
    if (unavailable) return 'Lab status unavailable'
    if (typeof rawState.calibrated === 'boolean') {
      return rawState.calibrated ? 'Lab bench is calibrated' : 'Lab bench is not calibrated'
    }
    return 'Lab status updated'
  }

  const category = familyCategoryName(family)
  return unavailable ? `${category} status unavailable` : `${category} status updated`
}

function summarizeFact(input: {
  raw: Record<string, unknown>
  family: EventerFamily
  eventType: string
  environment: EventerEnvironment
  ref: Record<string, unknown> | undefined
  isRestricted: boolean
}): string {
  const { raw, family, eventType, ref, isRestricted } = input
  const change = asRecord(raw.change)
  const after = asRecord(change?.after)
  const rawIssueKey = nonEmptyString(ref?.issue_key) ?? nonEmptyString(after?.key)
  const issueKey = rawIssueKey && !looksInternalOrHash(rawIssueKey) ? rawIssueKey : null

  if (eventType === 'ticket.status.changed') {
    const ticket = issueKey ?? 'Ticket'
    const before = nonEmptyString(change?.before)
    const afterStatus = nonEmptyString(change?.after)
    if (before && afterStatus) return `${ticket}: ${before} to ${afterStatus}`
    if (afterStatus) return `${ticket}: Status set to ${afterStatus}`
    return `${ticket}: Status changed`
  }

  if (eventType === 'ticket.blockerCondition.changed') {
    return `${issueKey ?? 'Ticket'}: Blocker updated`
  }

  if (eventType === 'ticket.tend.wake') {
    if (after?.reason === 'review_list' && Array.isArray(after.cards)) {
      return `${after.cards.length} ${after.cards.length === 1 ? 'card' : 'cards'} ready for review`
    }
    const ticket = issueKey ?? 'Ticket'
    const reason = nonEmptyString(after?.reason)
    if (reason) return `${ticket}: ${humanizeReason(reason)}`
    const toStatus = nonEmptyString(after?.to_status)
    if (toStatus) return `${ticket}: Check-in on ${toStatus}`
    return `${ticket}: Waiting check triggered`
  }

  if (eventType === 'ticket.comment.created') {
    const ticket = issueKey ?? 'Ticket'
    return isRestricted ? `${ticket}: Restricted comment added` : `${ticket}: Comment added`
  }

  if (eventType === 'ticket.created') return `${issueKey ?? 'Ticket'}: Ticket created`
  if (eventType === 'ticket.owner.changed') {
    const afterOwner = nonEmptyString(change?.after)
    return afterOwner ? `${issueKey ?? 'Ticket'}: Owner set to ${afterOwner}` : `${issueKey ?? 'Ticket'}: Owner changed`
  }
  if (eventType === 'ticket.dependency.changed') return `${issueKey ?? 'Ticket'}: Dependencies updated`
  if (eventType === 'ticket.actor.waiting') return `${issueKey ?? 'Ticket'}: Waiting on actor`
  if (eventType.startsWith('ticket.')) return `${issueKey ?? 'Ticket'}: Ticket updated`

  if (eventType === 'cmsandbox.release.deployed' || eventType.endsWith('.release.deployed') || eventType === 'release.deployed') {
    const tag = nonEmptyString(after?.tag) ?? nonEmptyString(ref?.tag)
    const evidence = asRecord(raw.evidence)
    const outcome = nonEmptyString(after?.outcome) ?? nonEmptyString(evidence?.action)
    if (outcome === 'partial_failure') return tag ? `Release ${tag} deployment partially failed` : 'Release deployment partially failed'
    if (outcome === 'failed' || outcome === 'failure') return tag ? `Release ${tag} deploy failed` : 'Release deploy failed'
    if (outcome && hasKnownConclusion(outcome) && !['success', 'succeeded'].includes(outcome.toLowerCase())) {
      const phrase = humanizeConclusion(outcome)
      return tag ? `Release ${tag} deploy ${phrase}` : `Release deploy ${phrase}`
    }
    return tag ? `Release ${tag} deployed` : 'Release deployed'
  }

  if (eventType === 'tag.pushed') {
    const tag = nonEmptyString(ref?.tag)
    const repo = shortRepoName(nonEmptyString(ref?.repo) ?? nonEmptyString(ref?.repository))
    if (tag && repo) return `Tag ${tag} pushed to ${repo}`
    if (tag) return `Tag ${tag} pushed`
    return 'Git tag pushed'
  }

  if (eventType.startsWith('pr.')) {
    const num = typeof ref?.number === 'number' ? `#${ref.number}` : null
    const repo = shortRepoName(nonEmptyString(ref?.repo) ?? nonEmptyString(ref?.repository))
    const prLabel = num ? (repo ? `${repo} PR ${num}` : `PR ${num}`) : (repo ? `${repo} pull request` : 'Pull request')
    if (eventType === 'pr.merged') return `${prLabel} merged`
    if (eventType === 'pr.opened') return `${prLabel} opened`
    if (eventType === 'pr.closed') return `${prLabel} closed`
    if (eventType === 'pr.checks.observed' || eventType === 'pr.checks.completed') {
      const stateStr = nonEmptyString(after?.conclusion) ?? nonEmptyString(after?.state)
      return stateStr ? `${prLabel} checks ${humanizeConclusion(stateStr, true)}` : `${prLabel} checks updated`
    }
    return `${prLabel} updated`
  }

  if (eventType.startsWith('deployment.')) {
    const fields = asRecord(raw.fields)
    const env = nonEmptyString(fields?.environment) ?? nonEmptyString(after?.environment)
      ?? input.environment
    const envLabel = env === 'prod' ? 'Production' : env.charAt(0).toUpperCase() + env.slice(1)
    if (eventType === 'deployment.revision.changed') return `${envLabel} deployment updated`
    if (eventType === 'deployment.started') return `${envLabel} deployment started`
    if (eventType === 'deployment.smoke_passed') return `${envLabel} smoke check passed`
    if (eventType === 'deployment.gate_failed') return `${envLabel} deployment check failed`
    if (eventType === 'deployment.running.observed') return `${envLabel} deployment running`
    return `${envLabel} deployment updated`
  }

  if (eventType.startsWith('worker.') || eventType.startsWith('task.')) {
    const label = eventType.startsWith('worker.') ? 'Worker' : 'Task'
    const status = nonEmptyString(after?.state) ??
      (change?.field === 'state' || change?.field === 'status' ? nonEmptyString(change.after) : null)
    if (!status || looksInternalOrHash(status)) return `${label} status updated`
    if (hasKnownConclusion(status)) return `${label} ${humanizeConclusion(status)}`
    return `${label} is ${status.replaceAll('_', ' ')}`
  }

  const category = familyCategoryName(family)
  return `${category} event recorded`
}

function scalarFieldsFrom(raw: Record<string, unknown>): Record<string, boolean | number | string> {
  const out: Record<string, boolean | number | string> = {}
  const addScalar = (key: string, val: unknown) => {
    if (typeof val === 'boolean' || typeof val === 'string' || (typeof val === 'number' && Number.isFinite(val))) {
      if (key.length > 0 && key.length <= 256) out[key] = val
    }
  }
  const change = raw.change as Record<string, unknown> | undefined
  if (change && typeof change === 'object') {
    if (typeof change.field === 'string') addScalar('changed_field', change.field)
    if (raw.event_type !== 'ticket.comment.created') {
      if (change.after !== null && typeof change.after === 'object' && !Array.isArray(change.after)) {
        for (const [k, v] of Object.entries(change.after as Record<string, unknown>)) {
          addScalar(k, v)
        }
      } else if (typeof change.field === 'string') {
        addScalar(change.field, change.after)
      }
    }
  }
  const ref = (raw.evidence as Record<string, unknown> | undefined)?.source_reference as Record<string, unknown> | undefined
  if (ref && typeof ref === 'object') {
    for (const key of ['repo', 'repository', 'issue_key', 'issue_id', 'comment_id', 'base_branch', 'tag', 'task_id', 'spawn_gen']) {
      if (Object.hasOwn(ref, key)) addScalar(key === 'repository' ? 'repo' : key, ref[key])
    }
    if (typeof ref.number === 'number') addScalar('pr_number', ref.number)
  }
  return out
}

/**
 * Normalizes either a canonical `tinstar.eventer.v1` record or a legacy
 * `event-publisher.event.v1` / `tinstar.state.v1` broker payload into a
 * canonical `EventerFact` or `EventerStateObservation`. Restricted comment
 * payloads are redacted to metadata-only summaries.
 */
export function normalizeIncomingEvent(
  subject: string,
  payload: unknown,
  nowIso = new Date().toISOString(),
): IncomingFact | EventerStateObservation | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null

  const canonicalFact = eventerFactSchema.safeParse(payload)
  if (canonicalFact.success) return canonicalFact.data

  const canonicalState = eventerStateObservationSchema.safeParse(payload)
  if (canonicalState.success) return canonicalState.data

  const raw = payload as Record<string, unknown>
  const nowMs = Date.parse(nowIso)

  // Legacy tinstar.state.v1 (or event-publisher wrapper with stateObservation)
  const stateObj = (raw.schema === 'tinstar.state.v1'
    ? raw
    : raw.stateObservation && typeof raw.stateObservation === 'object'
      ? raw.stateObservation as Record<string, unknown>
      : null)

  if (stateObj && stateObj.schema === 'tinstar.state.v1') {
    const topic = typeof stateObj.topic === 'string' ? stateObj.topic : subject
    const observedAt = typeof stateObj.observed_at === 'string' ? stateObj.observed_at : nowIso
    if (typeof stateObj.fresh_until !== 'string' || !Number.isFinite(Date.parse(stateObj.fresh_until))) {
      return null
    }
    const freshUntil = stateObj.fresh_until
    const source = raw.source && typeof raw.source === 'object' && !Array.isArray(raw.source)
      ? raw.source as Record<string, unknown>
      : undefined
    const evidenceRef = ((raw.evidence as Record<string, unknown> | undefined)?.source_reference
      ?? (stateObj.evidence as Record<string, unknown> | undefined)?.source_reference) as Record<string, unknown> | undefined
    const rawSubject = stateObj.subject as { type?: unknown; id?: unknown } | undefined
    const sourceId = typeof stateObj.source_id === 'string' && stateObj.source_id
      ? stateObj.source_id
      : (typeof source?.source_id === 'string' && source.source_id ? source.source_id : topic)
    const provider = source?.provider ?? (sourceId.includes(':') ? sourceId.split(':')[0] : undefined)
    const env = inferEnvironment({
      raw,
      source,
      evidenceRef,
      stateObj,
      topic,
      sourceId,
      provider,
      eventType: raw.event_type,
    })
    if (!env) return null
    const rawState = stateObj.state && typeof stateObj.state === 'object' && !Array.isArray(stateObj.state)
      ? Object.fromEntries(
          Object.entries(stateObj.state as Record<string, unknown>).filter(([, v]) =>
            typeof v === 'boolean' || typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v))),
        ) as Record<string, boolean | number | string>
      : null
    const freshUntilMs = Date.parse(freshUntil)
    const freshness: EventerStateObservation['freshness'] = rawState === null
      ? (Number.isFinite(freshUntilMs) && nowMs >= freshUntilMs ? 'expired' : 'missing')
      : (Number.isFinite(freshUntilMs) && nowMs >= freshUntilMs ? 'stale' : 'fresh')
    const family = inferFamily(provider, raw.event_type, topic)
    const normalized: EventerStateObservation = {
      kind: 'state',
      event_id: typeof stateObj.event_id === 'string' ? stateObj.event_id : String(raw.event_id ?? ''),
      source_id: sourceId,
      environment: env,
      family,
      topic,
      subject: {
        type: typeof rawSubject?.type === 'string' && rawSubject.type ? rawSubject.type : 'state',
        id: typeof rawSubject?.id === 'string' && rawSubject.id ? rawSubject.id : topic,
      },
      observed_at: observedAt,
      fresh_until: freshUntil,
      revision: typeof stateObj.revision === 'number' && Number.isInteger(stateObj.revision) && stateObj.revision >= 0
        ? stateObj.revision
        : null,
      freshness,
      state: freshness === 'expired' || freshness === 'missing' ? null : rawState,
      summary: summarizeState({
        topic,
        family,
        sourceId,
        rawSubject,
        evidenceRef,
        rawState,
        freshness,
      }),
      evidence_pointer: typeof stateObj.event_id === 'string' ? stateObj.event_id : null,
    }
    const checked = eventerStateObservationSchema.safeParse(normalized)
    return checked.success ? checked.data : null
  }

  // Legacy event-publisher.event.v1 fact (never fall through if payload explicitly claims kind: 'state')
  if (raw.kind !== 'state' && raw.schema === 'event-publisher.event.v1' && typeof raw.event_id === 'string' && typeof raw.event_type === 'string') {
    const source = raw.source as Record<string, unknown> | undefined
    const subj = raw.subject as Record<string, unknown> | undefined
    if (!subj || typeof subj.type !== 'string' || typeof subj.id !== 'string') return null

    const ref = (raw.evidence as Record<string, unknown> | undefined)?.source_reference as Record<string, unknown> | undefined
    const sourceId = typeof source?.source_id === 'string' && source.source_id
      ? source.source_id
      : `${String(source?.provider ?? 'event')}:${subj.type}`
    const env = inferEnvironment({
      raw,
      source,
      evidenceRef: ref,
      stateObj: null,
      topic: subject,
      sourceId,
      provider: source?.provider,
      eventType: raw.event_type,
    })
    if (!env) return null
    const isRestricted = raw.event_type === 'ticket.comment.created' && ref?.comment_visibility_restricted === true
    const observedAt = typeof raw.observed_at === 'string' ? raw.observed_at : nowIso
    const occurredAt = typeof raw.occurred_at === 'string' ? raw.occurred_at : null
    const fields = isRestricted ? {} : scalarFieldsFrom(raw)
    const family = inferFamily(source?.provider, raw.event_type, subject)
    const normalized: EventerFact = {
      kind: 'fact',
      event_id: raw.event_id,
      source_id: sourceId,
      environment: env,
      family,
      event_type: raw.event_type,
      subject: { type: subj.type, id: subj.id },
      observed_at: observedAt,
      occurred_at: occurredAt,
      timing_honesty: occurredAt ? 'source_occurred' : 'observed_only',
      summary: summarizeFact({
        raw,
        family,
        eventType: raw.event_type,
        environment: env,
        ref,
        isRestricted,
      }),
      evidence_pointer: typeof raw.event_id === 'string' ? raw.event_id : null,
      ...(Object.keys(fields).length ? { fields } : {}),
    }
    const checked = eventerFactSchema.safeParse(normalized)
    if (!checked.success) return null
    if (source?.provider === 'jira' && raw.event_type.startsWith('ticket.') && !isRestricted && raw.card_notice) {
      const parsed = cardNoticeSchema.safeParse(raw.card_notice)
      if (parsed.success) return { ...checked.data, card_notice: parsed.data }
    }
    return checked.data
  }

  return null
}
