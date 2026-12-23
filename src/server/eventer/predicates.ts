import { workflowBranchTopic, workflowToken } from '../../../event-publisher/ownerRouting.js'
import { releaseTopic, shaPattern } from '../reconciliation/waitProtocol'
import type { EventerCondition, EventerFact, EventerFamily, EventerPredicateFilter, EventerStateObservation } from '../../shared/eventer'

export type ScalarValue = boolean | number | string

function stateField(field: string) {
  return field.startsWith('state.') ? field.slice('state.'.length) : field
}

function checkStateFilters(topic: string, filters: EventerPredicateFilter[]): string | null {
  if (workflowBranchTopic.test(topic)) {
    const revisions = filters.filter(f => stateField(f.field) === 'revision')
    for (const filter of revisions) {
      if (filter.op === 'exists') continue
      if (filter.op !== 'eq' && filter.op !== 'neq' && filter.op !== 'in') {
        return 'A workflow revision is an opaque token and cannot be compared by order or substring.'
      }
      const values = Array.isArray(filter.value) ? filter.value : [filter.value]
      for (const value of values) {
        if (typeof value === 'string' && /^[a-f0-9]{40}$/i.test(value)) {
          return `For workflow revision ${value}, use the published token ${workflowToken(value.toLowerCase())}.`
        }
        if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) {
          return 'A workflow revision requires the published 64-character lowercase hexadecimal token.'
        }
      }
    }
    const exact = revisions.find(f => f.op === 'eq' || f.op === 'in')
    if (exact) {
      const candidates = Array.isArray(exact.value) ? exact.value : [exact.value]
      if (!candidates.some(value => revisions.every(f => matchesValue(f, value)))) {
        return 'Provide workflow revision filters that agree on at least one published token.'
      }
    }
    if (filters.some(f => ['status', 'publishedRevision'].includes(stateField(f.field)))) {
      return 'A workflow branch publishes only revision in its state.'
    }
    return null
  }

  if (!topic.startsWith('tinstar.state.release.')) return null
  if (topic !== releaseTopic) {
    const hasEquality = (field: string) => filters.some(f => stateField(f.field) === field && f.op === 'eq')
    return (hasEquality('revision') || hasEquality('publishedRevision')) && !hasEquality('status')
      ? 'Include a status equality filter to specify which release state should wake this listener.'
      : null
  }

  const values = new Map<string, string>()
  for (const filter of filters) {
    const field = stateField(filter.field)
    if (!['revision', 'publishedRevision', 'status'].includes(field)) continue
    if (filter.op !== 'eq') return `Use an equality filter for release ${field}.`
    const value = filter.value
    if (field === 'status') {
      if (value !== 'published' && value !== 'tagged') return 'Set release status to published or tagged.'
    } else if (typeof value !== 'string' || !shaPattern.test(value)) {
      return `Set release ${field} to 40 to 64 lowercase hexadecimal characters.`
    }
    if (values.has(field) && values.get(field) !== value) return `Conflicting release ${field} filters must agree.`
    values.set(field, value)
  }
  const status = values.get('status')
  const revision = values.get('revision')
  const published = values.get('publishedRevision')
  if (status === 'tagged') {
    return published ? 'A tagged release has no publishedRevision. Set status to published for a publication wait.' : null
  }
  const sha = published ?? revision
  if (!sha) return null
  if (revision && published && revision !== published) return 'Release revision and publishedRevision must agree.'
  const missing = []
  if (!status) missing.push('status = published')
  if (!revision) missing.push(`revision = ${sha}`)
  if (!published) missing.push(`publishedRevision = ${sha}`)
  return missing.length ? `For a published release, add equality filters for ${missing.join(', ')}.` : null
}

export function checkListenerCondition(condition: EventerCondition): string | null {
  if (condition.type === 'current_state') return checkStateFilters(condition.topic, condition.filters)
  if (condition.type === 'all_of' || condition.type === 'any_of') {
    for (const part of condition.parts) {
      if (part.kind !== 'current_truth') continue
      const issue = checkStateFilters(part.topic, part.filters)
      if (issue) return issue
    }
  }
  return null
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
