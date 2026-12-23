import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { EventerEnvironment, EventerSourceHealth } from '../../shared/eventer'
import type { EventerCallerIdentity } from '../reconciliation/callerGrants'
import type { EventerConfig } from '../reconciliation/config'
import { log } from '../logger'
import { publishToolSchema, type PublishToolInput } from './schemas'
import { EventerOperationConflictError, EventerValidationError, PublishStop, type EventerStore } from './store'

type Policy = NonNullable<EventerConfig['publish']>
type Source = Policy['sources'][number]
export type PublishLimits = Policy['limits']
export type PublishMutation = Exclude<PublishToolInput, { action: 'list' }>
type Values = Extract<PublishMutation, { action: 'fact' }>['values']
export type PublisherType = Pick<Extract<PublishMutation, { action: 'register' }>, 'name' | 'version' | 'family' | 'fields'> & {
  event_type: string
}

export interface Observer {
  observer_id: string
  owner: string
  source: string
  environment: EventerEnvironment
  type: PublisherType
  topic: string
  interval_ms: number
  status: 'active' | 'paused' | 'cancelled'
  reason: string | null
  errors: number
  next_ms: number
  last_read_ms: number | null
  attempt: string | null
}

function namespace(owner: string) {
  return 'mate.' + encodeURIComponent(owner).replaceAll('.', '%2E') + '.'
}

function validateValues(type: PublisherType, values: Values) {
  if (Object.keys(values).length !== Object.keys(type.fields).length ||
      Object.entries(type.fields).some(([key, kind]) => !Object.hasOwn(values, key) || typeof values[key] !== kind ||
        (typeof values[key] === 'number' && !Number.isFinite(values[key])) ||
        (typeof values[key] === 'string' && (values[key].length > 512 || /bearer\s|-----BEGIN |:\/\/[^/]*@/i.test(values[key]))))) {
    throw new EventerValidationError('Supply only the declared fields with their registered types and no credentials.')
  }
}

// Only operator-configured, credential-free GETs. Bound decoded bytes even for
// compressed/chunked responses and never follow a redirect to a different URL.
async function readSource(source: Source, stop: AbortSignal) {
  const signal = AbortSignal.any([stop, AbortSignal.timeout(5000)])
  const response = await fetch(source.url, { signal, redirect: 'error', credentials: 'omit' })
  if (!response.ok || !response.body) {
    await response.body?.cancel()
    throw new Error('Read failed')
  }
  const chunks: Uint8Array[] = []
  let size = 0
  const reader = response.body.getReader()
  for (;;) {
    const { done, value: chunk } = await reader.read()
    if (done) break
    size += chunk.byteLength
    if (size > 65536) {
      await reader.cancel()
      throw new Error('Observation too large')
    }
    chunks.push(chunk)
  }
  const data = JSON.parse(Buffer.concat(chunks).toString()) as unknown
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Expected a JSON object')
  return data as Values
}

export class Publisher {
  private readonly reading = new Set<string>()

  constructor(
    private readonly policy: Policy,
    private readonly store: EventerStore,
    private readonly now: () => number,
    private readonly resolveTarget: Parameters<EventerStore['ingestFact']>[2],
  ) {}

  catalog() {
    return {
      enabled: true,
      environments: this.policy.environments,
      types: this.store.publisherTypes(),
      sources: this.policy.sources.map(({ name, fields, environments, minIntervalMs }) =>
        ({ name, fields, environments, minIntervalMs })),
    }
  }

  tool(raw: unknown, caller: EventerCallerIdentity) {
    if (caller.kind !== 'mate' || caller.verification !== 'proven') {
      return { ok: false, message: 'Publishing requires a verified mate key.' }
    }
    const parsed = publishToolSchema.safeParse(raw)
    if (!parsed.success) return { ok: false, message: 'Use the declared publish arguments for this action.' }
    const input = parsed.data
    if (input.action === 'list') {
      const observers = this.store.observers().filter(o => o.owner === caller.id)
      return { ok: true, namespace: namespace(caller.id), observers }
    }
    try {
      const result = this.store.publishOnce(caller.id, input, now => this.mutate(input, caller.id, now))
      if (result instanceof PublishStop) {
        const until = new Date(result.untilMs).toISOString()
        // The CLI also uses this path. Keep the stop notice on stderr so stdout stays valid JSON.
        if (result.started) log.error('eventer', 'Publishing stopped', { caller: caller.id, limit: result.limit, until })
        return { ok: false, message: `Publishing stopped until ${until} after reaching the limit of ${result.limit}.` }
      }
      return { ok: true, ...result }
    } catch (error) {
      if (error instanceof EventerValidationError || error instanceof EventerOperationConflictError) {
        return { ok: false, message: error.message }
      }
      throw error
    }
  }

  private mutate(input: PublishMutation, owner: string, now: number) {
    if ('observer_id' in input) {
      const o = this.store.observers().find(o => o.owner === owner && o.observer_id === input.observer_id)
      if (!o || o.status === 'cancelled') throw new EventerValidationError('Choose one of your non-cancelled observers.')
      if (input.action === 'resume') {
        this.authorize(o)
        if (o.status === 'paused') {
          o.errors = 0
          o.next_ms = now
          this.setStatus(o, 'active', 'Waiting for a successful observation.')
        }
      } else {
        this.setStatus(o, input.action === 'pause' ? 'paused' : 'cancelled',
          input.action === 'pause' ? 'Observer paused.' : 'Observer cancelled.')
      }
      return { observer: o }
    }
    const prefix = namespace(owner)
    if (!input.name.startsWith(prefix) || !/^[a-z][a-z0-9_-]*$/.test(input.name.slice(prefix.length))) {
      throw new EventerValidationError(`Use your own ${prefix} namespace followed by a lowercase name.`)
    }
    const event_type = input.name + '.v' + input.version
    const type = this.store.publisherTypes().find(t => t.event_type === event_type)
    if (input.action === 'register') {
      const { name, version, family, fields } = input
      if (family !== 'team' && family !== 'partner') throw new EventerValidationError('Use the team or partner family for custom events.')
      const keys = Object.keys(fields)
      if (!keys.length || keys.length > 32 || keys.some(k =>
        /token|password|secret|authorization|credential|cookie|api_?key|private_?key/i.test(k) ||
        ['source_id', 'family', 'environment', 'topic', 'event_type', 'constructor', 'prototype'].includes(k))) {
        throw new EventerValidationError('Declare 1 to 32 non-sensitive fields outside the event envelope.')
      }
      const definition = { name, version, event_type, family, fields }
      if (type && !isDeepStrictEqual(type, definition)) throw new EventerValidationError('Register a new version to change a schema.')
      if (!type) this.store.registerPublisher(definition)
      return { type: definition }
    }
    if (!type) throw new EventerValidationError('Register the event type and version first.')
    const { environment } = input
    if (input.action === 'create') {
      const observer_id = randomUUID()
      const observer: Observer = {
        owner, observer_id, source: input.source, type, environment, interval_ms: input.interval_ms,
        topic: `${event_type}:${environment}:${observer_id}`, status: 'active', reason: null,
        errors: 0, next_ms: now, last_read_ms: null, attempt: null,
      }
      this.authorize(observer)
      this.setStatus(observer, 'active', 'Waiting for a successful observation.')
      return { observer }
    }
    if (!this.policy.environments.includes(environment)) throw new EventerValidationError('Choose an enabled publishing environment.')
    const topic = `${event_type}:${environment}`
    return this.emit(type, environment, input.values, topic, input.action === 'state' ? input.ttl_ms : null, { owner, now })
  }

  private authorize(o: Observer) {
    const source = this.policy.sources.find(s => s.name === o.source)
    if (!source || !source.environments.includes(o.environment) || o.interval_ms < source.minIntervalMs ||
        Object.keys(o.type.fields).some(field => !source.fields.includes(field))) {
      throw new EventerValidationError('Choose a configured source with permitted fields, environment and interval.')
    }
    return source
  }

  private setStatus(o: Observer, status: Observer['status'], reason: string) {
    o.status = status
    o.reason = reason
    o.attempt = null
    this.store.saveObserver(o)
    const source_id = 'publish:' + o.topic
    const now = this.now()
    if (status === 'cancelled') return this.store.removeObservation(o.topic, now)
    const previous = this.store.publisherHealth(source_id)
    this.store.invalidateObservation(o.topic, now)
    this.store.upsertSourceHealth({
      source_id, provider: 'publish', family: o.type.family, reason,
      health: status === 'paused' || previous?.last_success_at ? 'stale' : 'unavailable',
      last_observed_at: previous?.last_observed_at ?? null, last_success_at: previous?.last_success_at ?? null,
      fresh_until: null, journal_accounting: previous?.journal_accounting ?? null,
    }, now)
  }

  private emit(type: PublisherType, environment: EventerEnvironment, values: Values, topic: string, ttl: number | null,
    manual?: { owner: string; now: number }) {
    validateValues(type, values)
    const now = manual?.now ?? this.now()
    if (manual) {
      const stop = this.store.checkPostLimit(manual.owner, now, this.policy.limits)
      if (stop) return stop
    }
    const observed_at = new Date(now).toISOString()
    const source_id = 'publish:' + topic + (ttl === null ? ':facts' : '')
    const count = (this.store.publisherHealth(source_id)?.journal_accounting?.journal_position ?? 0) + 1
    const fresh_until = ttl === null ? null : new Date(now + ttl).toISOString()
    const report: EventerSourceHealth = {
      source_id, provider: 'publish', family: type.family, health: 'ok', reason: null,
      last_observed_at: observed_at, last_success_at: observed_at, fresh_until,
      journal_accounting: { from_position: 0, journal_position: count, forwarded: count, not_selected: 0, restricted: 0 },
    }
    this.store.upsertSourceHealth(report, now)
    const common = {
      event_id: 'publish:' + randomUUID(), source_id, environment, family: type.family,
      subject: { type: 'publisher', id: topic }, observed_at, evidence_pointer: null, summary: type.event_type,
    }
    if (fresh_until) {
      this.store.ingestState({ ...common, kind: 'state', topic, freshness: 'fresh', fresh_until, revision: count, state: values }, now, this.resolveTarget)
    } else {
      this.store.ingestFact({ ...common, kind: 'fact', event_type: type.event_type, occurred_at: null,
        timing_honesty: 'observed_only', fields: values }, now, this.resolveTarget)
    }
    return { event_id: common.event_id, source_id, event_type: type.event_type, ...(fresh_until && { topic }) }
  }

  // Called by the existing timer. Never hold up deliveries while waiting for HTTP.
  tick(signal: AbortSignal) {
    const now = this.now()
    if (this.reading.size >= 4 || signal.aborted) return
    const groups = this.store.publishTransaction(() => {
      const observers = this.store.observers()
      const groups = new Map<Source, Observer[]>()
      const last = new Map<string, number>()
      for (const o of observers) {
        if (o.last_read_ms !== null) last.set(o.source, Math.max(o.last_read_ms, last.get(o.source) ?? 0))
      }
      for (const o of observers.sort((a, b) => a.next_ms - b.next_ms)) {
        if (o.status !== 'active' || this.reading.has(o.source)) continue
        let source: Source
        try { source = this.authorize(o) } catch {
          this.setStatus(o, 'paused', 'Observer paused because the source policy changed.')
          continue
        }
        let group = groups.get(source)
        if (!group) {
          if (o.next_ms > now || groups.size + this.reading.size >= 4 ||
              now - (last.get(o.source) ?? -Infinity) < source.minIntervalMs) continue
          group = []
          groups.set(source, group)
        }
        o.attempt = randomUUID()
        o.last_read_ms = now
        o.next_ms = now + o.interval_ms
        this.store.saveObserver(o)
        group.push(o)
      }
      return groups
    })
    for (const [source, group] of groups) {
      this.reading.add(source.name)
      void this.observe(source, group, signal)
        .catch(() => log.warn('eventer', 'Could not record scheduled observation'))
        .finally(() => this.reading.delete(source.name))
    }
  }

  private async observe(source: Source, group: Observer[], signal: AbortSignal) {
    const data = await readSource(source, signal).catch(() => null)
    if (signal.aborted) return
    this.store.publishTransaction(() => {
      // Pause/cancel or a newer attempt while the read was pending wins.
      const current = new Map(this.store.observers().map(o => [o.observer_id, o.attempt]))
      for (const o of group) {
        if (current.get(o.observer_id) !== o.attempt) continue
        try {
          if (!data) throw new EventerValidationError('Read failed.')
          const values = Object.fromEntries(Object.keys(o.type.fields).filter(k => Object.hasOwn(data, k)).map(k => [k, data[k]!]))
          this.emit(o.type, o.environment, values, o.topic, 2 * o.interval_ms)
          o.attempt = null
          o.errors = 0
          o.reason = null
          this.store.saveObserver(o)
        } catch (error) {
          if (!(error instanceof EventerValidationError)) throw error
          o.errors++
          if (o.errors >= 3) this.setStatus(o, 'paused', 'Observer paused after three failed reads.')
          else this.setStatus(o, 'active', 'Observation failed or returned invalid fields.')
        }
      }
    })
  }
}
