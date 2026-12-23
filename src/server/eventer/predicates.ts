import { workflowBranchTopic, workflowToken } from '../../../event-publisher/ownerRouting.js'
import { releaseTopic, shaPattern } from '../reconciliation/waitProtocol'
import type { EventerCondition, EventerFact, EventerFamily, EventerPredicateFilter, EventerStateObservation } from '../../shared/eventer'

export type ScalarValue = boolean | number | string

type FilterMode = 'register' | 'inspect'

function stateField(field: string) {
  return field.startsWith('state.') ? field.slice('state.'.length) : field
}

// The report inspects literal comparisons as stored. Only new registrations may
// translate a commit or fill in the publisher's exact release proof.
function checkStateFilters(topic: string, filters: EventerPredicateFilter[], mode: FilterMode): EventerPredicateFilter[] | string {
  if (workflowBranchTopic.test(topic)) {
    const result: EventerPredicateFilter[] = []
    for (const filter of filters) {
      if (stateField(filter.field) !== 'revision' || filter.op === 'exists') {
        result.push(filter)
        continue
      }
      const values = Array.isArray(filter.value) ? filter.value : [filter.value]
      const tokens: string[] = []
      for (const value of values) {
        if (typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)) {
          tokens.push(value)
        } else if (typeof value === 'string' && /^[a-f0-9]{40}$/i.test(value)) {
          if (mode === 'inspect') return 'workflow revisions require a hashed revision token instead of literal equality'
          tokens.push(workflowToken(value.toLowerCase()))
        } else {
          return 'For a workflow revision, provide a full 40-character hexadecimal commit ID or the published 64-character lowercase hexadecimal token.'
        }
      }
      result.push({ ...filter, value: filter.op === 'in' ? tokens : tokens[0] })
    }
    const revisions = result.filter(f => stateField(f.field) === 'revision')
    const exact = revisions.find(f => f.op === 'eq' || f.op === 'in')
    if (exact) {
      const candidates = Array.isArray(exact.value) ? exact.value : [exact.value]
      if (!candidates.some(value => revisions.every(f => matchesValue(f, value)))) {
        return 'Provide workflow revision filters that agree on at least one published token.'
      }
    }
    return result
  }

  if (!topic.startsWith('tinstar.state.release.')) return filters
  const equality = (name: string) => filters.find(f => stateField(f.field) === name && f.op === 'eq')
  const published = equality('publishedRevision')
  const revision = equality('revision')
  const status = equality('status')
  const exact = published ?? revision
  if (!exact) return filters
  // A tag revision alone could mean either tagged or published. Only the
  // publication-specific field on the known topic implies a particular status.
  if (!status && (!published || topic !== releaseTopic)) {
    return 'Include a status equality filter to specify which release state should wake this listener.'
  }
  if (topic !== releaseTopic || (!published && status?.value !== 'published')) return filters

  const value = exact.value
  if (typeof value !== 'string' || !shaPattern.test(value)) {
    return 'Provide a published release revision of 40 to 64 lowercase hexadecimal characters.'
  }
  const result = [...filters]
  for (const [field, expected] of [['status', 'published'], ['revision', value], ['publishedRevision', value]] as const) {
    if (filters.some(f => stateField(f.field) === field && !matchesValue(f, expected))) {
      return 'A published release requires status equal to published and matching revision and publishedRevision values.'
    }
    if (!equality(field)) {
      if (mode === 'inspect') return 'release publication requires published status and matching valid revisions'
      result.push({ field, op: 'eq', value: expected })
    }
  }
  return result
}

export function checkListenerCondition(condition: EventerCondition, mode: FilterMode): EventerCondition | string {
  if (condition.type === 'current_state') {
    const filters = checkStateFilters(condition.topic, condition.filters, mode)
    return typeof filters === 'string' ? filters : { ...condition, filters }
  }
  if (condition.type === 'all_of' || condition.type === 'any_of') {
    const parts = []
    for (const part of condition.parts) {
      if (part.kind === 'event_in_window') {
        parts.push(part)
        continue
      }
      const filters = checkStateFilters(part.topic, part.filters, mode)
      if (typeof filters === 'string') return filters
      parts.push({ ...part, filters })
    }
    return { ...condition, parts }
  }
  return condition
}

/**
 * Resolves an allowlisted field path on a canonical fact or state observation.
 * No dynamic code execution or regular expressions are used.
 */
export function readPredicateField(
  event: EventerFact | EventerStateObservation,
  field: string,
): ScalarValue | undefined {
  switch (field) {
    case 'environment':
      return event.environment
    case 'source_id':
      return event.source_id
    case 'family':
      return event.family
    case 'subject.type':
      return event.subject.type
    case 'subject.id':
      return event.subject.id
    case 'event_type':
      return event.kind === 'fact' ? event.event_type : undefined
    case 'topic':
      return event.kind === 'state' ? event.topic : undefined
    default: {
      if (event.kind === 'fact') {
        const key = field.startsWith('fields.') ? field.slice('fields.'.length) : field
        if (event.fields && Object.hasOwn(event.fields, key)) return event.fields[key]
        return undefined
      }
      const key = stateField(field)
      if (event.state && Object.hasOwn(event.state, key)) return event.state[key]
      return undefined
    }
  }
}

export function matchesFilter(
  filter: EventerPredicateFilter,
  event: EventerFact | EventerStateObservation,
): boolean {
  return matchesValue(filter, readPredicateField(event, filter.field))
}

function matchesValue(filter: EventerPredicateFilter, actual: ScalarValue | undefined): boolean {
  switch (filter.op) {
    case 'exists':
      return actual !== undefined
    case 'eq':
      return actual !== undefined && actual === filter.value
    case 'neq':
      return actual !== undefined && actual !== filter.value
    case 'in':
      return actual !== undefined && Array.isArray(filter.value) && filter.value.includes(actual)
    case 'contains':
      return typeof actual === 'string' && typeof filter.value === 'string' && actual.includes(filter.value)
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte': {
      if (actual === undefined || filter.value === undefined || Array.isArray(filter.value)) return false
      if (typeof actual === 'boolean' || typeof filter.value === 'boolean') return false
      if (typeof actual !== typeof filter.value) return false
      if (typeof actual === 'number' && !Number.isFinite(actual)) return false
      if (filter.op === 'gt') return actual > filter.value
      if (filter.op === 'gte') return actual >= filter.value
      if (filter.op === 'lt') return actual < filter.value
      return actual <= filter.value
    }
  }
}

export function matchesFilters(
  filters: readonly EventerPredicateFilter[],
  event: EventerFact | EventerStateObservation,
): boolean {
  return filters.every(filter => matchesFilter(filter, event))
}

export function matchesFactSpec(
  spec: { family?: EventerFamily; event_type?: string; filters: readonly EventerPredicateFilter[] },
  fact: EventerFact,
): boolean {
  if (spec.family !== undefined && fact.family !== spec.family) return false
  if (spec.event_type !== undefined && fact.event_type !== spec.event_type) return false
  return matchesFilters(spec.filters, fact)
}
