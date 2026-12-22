import {
  eventerFactSchema,
  eventerFamilySchema,
  eventerStateObservationSchema,
  type EventerEnvironment,
  type EventerFact,
  type EventerFamily,
  type EventerStateObservation,
} from '../../shared/eventer'

const validEnvironments = new Set<EventerEnvironment>(['prod', 'staging', 'dev', 'lab', 'test', 'fixture'])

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

function inferEnvironment(rawEnv: unknown, rawMode: unknown, topic?: string): EventerEnvironment | null {
  if (typeof rawEnv === 'string' && validEnvironments.has(rawEnv as EventerEnvironment)) {
    return rawEnv as EventerEnvironment
  }
  if (typeof rawMode === 'string' && validEnvironments.has(rawMode as EventerEnvironment)) {
    return rawMode as EventerEnvironment
  }
  if (topic?.includes('.lab.')) return 'lab'
  if (topic?.includes('.staging.')) return 'staging'
  if (topic?.includes('.dev.')) return 'dev'
  if (topic?.includes('.prod.')) return 'prod'
  return null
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
    if (change.after !== null && typeof change.after === 'object' && !Array.isArray(change.after)) {
      for (const [k, v] of Object.entries(change.after as Record<string, unknown>)) {
        addScalar(k, v)
      }
    } else if (typeof change.field === 'string') {
      addScalar(change.field, change.after)
    }
  }
  const ref = (raw.evidence as Record<string, unknown> | undefined)?.source_reference as Record<string, unknown> | undefined
  if (ref && typeof ref === 'object') {
    for (const key of ['repo', 'repository', 'issue_key', 'issue_id', 'base_branch', 'tag', 'task_id', 'spawn_gen']) {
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
): EventerFact | EventerStateObservation | null {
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
    const env = inferEnvironment(raw.environment ?? stateObj.environment, (raw.source as { mode?: unknown } | undefined)?.mode, topic)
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
    const rawSubject = stateObj.subject as { type?: unknown; id?: unknown } | undefined
    const sourceId = typeof stateObj.source_id === 'string' && stateObj.source_id
      ? stateObj.source_id
      : (typeof (raw.source as { source_id?: unknown } | undefined)?.source_id === 'string'
          ? String((raw.source as { source_id: string }).source_id)
          : topic)
    const normalized: EventerStateObservation = {
      kind: 'state',
      event_id: typeof stateObj.event_id === 'string' ? stateObj.event_id : String(raw.event_id ?? ''),
      source_id: sourceId,
      environment: env,
      family: inferFamily((raw.source as { provider?: unknown } | undefined)?.provider, raw.event_type, topic),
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
      summary: `State ${topic} (${freshness})`,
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
    const env = inferEnvironment(raw.environment ?? source?.environment, source?.mode, subject)
    if (!env) return null
    const isRestricted = raw.event_type === 'ticket.comment.created' && ref?.comment_visibility_restricted === true
    const observedAt = typeof raw.observed_at === 'string' ? raw.observed_at : nowIso
    const occurredAt = typeof raw.occurred_at === 'string' ? raw.occurred_at : null
    const fields = isRestricted ? {} : scalarFieldsFrom(raw)
    const normalized: EventerFact = {
      kind: 'fact',
      event_id: raw.event_id,
      source_id: typeof source?.source_id === 'string' && source.source_id ? source.source_id : `${String(source?.provider ?? 'event')}:${subj.type}`,
      environment: env,
      family: inferFamily(source?.provider, raw.event_type, subject),
      event_type: raw.event_type,
      subject: { type: subj.type, id: subj.id },
      observed_at: observedAt,
      occurred_at: occurredAt,
      timing_honesty: occurredAt ? 'source_occurred' : 'observed_only',
      summary: isRestricted
        ? `${raw.event_type} on ${subj.type} ${subj.id} (restricted content omitted)`
        : `${raw.event_type} on ${subj.type} ${subj.id}`,
      evidence_pointer: typeof raw.event_id === 'string' ? raw.event_id : null,
      ...(Object.keys(fields).length ? { fields } : {}),
    }
    const checked = eventerFactSchema.safeParse(normalized)
    return checked.success ? checked.data : null
  }

  return null
}
