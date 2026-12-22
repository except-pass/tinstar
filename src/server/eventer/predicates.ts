import type { EventerFact, EventerFamily, EventerPredicateFilter, EventerStateObservation } from '../../shared/eventer'

export type ScalarValue = boolean | number | string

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
      const key = field.startsWith('state.') ? field.slice('state.'.length) : field
      if (event.state && Object.hasOwn(event.state, key)) return event.state[key]
      return undefined
    }
  }
}

export function matchesFilter(
  filter: EventerPredicateFilter,
  event: EventerFact | EventerStateObservation,
): boolean {
  const actual = readPredicateField(event, filter.field)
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
