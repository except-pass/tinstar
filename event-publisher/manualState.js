import { createHash } from 'node:crypto'

export const manualStateSourceId = 'manual:state'
export const manualStateReceiptSchema = 'tinstar.manual-state-receipt.v1'
export const manualStateDefaultTtlSeconds = 3600
export const manualStateMaxTtlSeconds = 7 * 24 * 3600

const tokenPattern = /^[a-zA-Z0-9_-]+$/
const operationPattern = /^[^\u0000-\u001f\u007f]+$/u
const maxReasonLength = 1000
const maxOperationIdLength = 128

const isSafeText = value => typeof value === 'string' && value.length > 0 && value.trim() === value &&
  !/[\u0000-\u001f\u007f]/u.test(value) && value.isWellFormed()

export class ManualStateError extends Error {
  /** @param {string} code @param {string} message */
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

export class ManualStateConfigurationError extends ManualStateError {
  /** @param {string} message */
  constructor(message) { super('configuration-error', message) }
}

export class ManualStateAuthorizationError extends ManualStateError {
  /** @param {string} message */
  constructor(message) { super('unauthorized', message) }
}

export class ManualStateTopicError extends ManualStateError {
  /** @param {string} message */
  constructor(message) { super('unconfigured-topic', message) }
}

export class ManualStateValidationError extends ManualStateError {
  /** @param {string} message */
  constructor(message) { super('invalid-input', message) }
}

export class ManualStateConflictError extends ManualStateError {
  /** @param {string} message */
  constructor(message) { super('operation-conflict', message) }
}

/** @param {'live' | 'fixture'} [mode] */
export function manualStateSource(mode = 'live') {
  return {
    source_id: manualStateSourceId,
    provider: 'manual',
    type: 'resource',
    mode,
    home_path: null,
    coverage: 'operator-published manual resource state',
    command: 'manual-state',
  }
}

/** @param {unknown} rawTopic @returns {string} */
export function normalizeManualStateTopic(rawTopic) {
  if (typeof rawTopic !== 'string' || rawTopic.length === 0 || rawTopic.trim() !== rawTopic) {
    throw new ManualStateValidationError('topic must be a non-empty state topic string')
  }
  let suffix
  if (rawTopic.startsWith('tinstar.')) {
    if (!rawTopic.startsWith('tinstar.state.')) {
      throw new ManualStateValidationError('manual state topics must belong to the tinstar.state.* subject family')
    }
    suffix = rawTopic.slice('tinstar.state.'.length)
  } else {
    suffix = rawTopic
  }
  const parts = suffix.split('.')
  if (parts.length < 2 || parts.some(part => !tokenPattern.test(part))) {
    throw new ManualStateValidationError(
      'topic must have at least two dot-separated tokens of ASCII letters, digits, underscores, or hyphens (for example, lab.example-bench or tinstar.state.lab.example-bench)',
    )
  }
  return `tinstar.state.${suffix}`
}

/**
 * @typedef {object} ManualStateConfig
 * @property {string[]} topics
 * @property {string | null} operator
 * @property {string[]} operators
 * @property {number} defaultTtlSeconds
 * @property {number} maxTtlSeconds
 */

/**
 * @param {unknown} raw
 * @param {{ requireOperator?: boolean }} [options]
 * @returns {ManualStateConfig | null}
 */
export function manualStateConfig(raw, { requireOperator = true } = {}) {
  if (raw === undefined) return null
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ManualStateConfigurationError('manualState configuration must be an object')
  }
  const record = /** @type {Record<string, unknown>} */ (raw)
  if (!Array.isArray(record.topics) || record.topics.length === 0 || record.topics.some(item => typeof item !== 'string')) {
    throw new ManualStateConfigurationError('manualState.topics must list at least one state topic')
  }
  /** @type {string[]} */
  const topics = []
  const seenTopics = new Set()
  for (const item of record.topics) {
    let normalized
    try {
      normalized = normalizeManualStateTopic(item)
    } catch (error) {
      throw new ManualStateConfigurationError(error instanceof Error ? error.message : 'invalid topic in manualState.topics')
    }
    if (!seenTopics.has(normalized)) {
      seenTopics.add(normalized)
      topics.push(normalized)
    }
  }
  let operator = null
  if (record.operator !== undefined) {
    if (!isSafeText(record.operator) || record.operator.length > 128) {
      throw new ManualStateConfigurationError('manualState.operator must be a non-empty string up to 128 characters without control characters')
    }
    operator = record.operator
  }
  /** @type {string[]} */
  const extraOperators = []
  if (record.operators !== undefined) {
    if (!Array.isArray(record.operators) || record.operators.some(item => !isSafeText(item) || item.length > 128)) {
      throw new ManualStateConfigurationError('manualState.operators must list valid non-empty operator identities')
    }
    extraOperators.push(...record.operators)
  }
  const operators = [...new Set([...(operator ? [operator] : []), ...extraOperators])]
  if (requireOperator && operators.length === 0) {
    throw new ManualStateConfigurationError('manualState requires a configured operator identity')
  }
  const defaultTtlSeconds = record.defaultTtlSeconds === undefined ? manualStateDefaultTtlSeconds : record.defaultTtlSeconds
  const maxTtlSeconds = record.maxTtlSeconds === undefined ? manualStateMaxTtlSeconds : record.maxTtlSeconds
  if (typeof maxTtlSeconds !== 'number' || !Number.isSafeInteger(maxTtlSeconds) || maxTtlSeconds < 1) {
    throw new ManualStateConfigurationError('manualState.maxTtlSeconds must be an integer of at least 1')
  }
  if (typeof defaultTtlSeconds !== 'number' || !Number.isSafeInteger(defaultTtlSeconds) || defaultTtlSeconds < 1 || defaultTtlSeconds > maxTtlSeconds) {
    throw new ManualStateConfigurationError('manualState.defaultTtlSeconds must be an integer between 1 and manualState.maxTtlSeconds')
  }
  return { topics, operator, operators, defaultTtlSeconds, maxTtlSeconds }
}

/** @param {unknown} value @returns {boolean | number | string} */
function validateScalarValue(value) {
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new ManualStateValidationError('value must be a finite number')
    return value
  }
  if (typeof value === 'string') {
    if (value.length === 0 || /[\u0000-\u001f\u007f]/u.test(value) || !value.isWellFormed()) {
      throw new ManualStateValidationError('string value must be non-empty and free of control characters')
    }
    return value
  }
  throw new ManualStateValidationError('value must be a boolean, finite number, or non-empty string')
}

/** @param {ManualStateConfig | null | undefined} config @param {unknown} rawTopic @returns {string} */
export function assertConfiguredTopic(config, rawTopic) {
  if (!config || !Array.isArray(config.topics) || config.topics.length === 0) {
    throw new ManualStateTopicError('no manual state topics are configured')
  }
  const topic = normalizeManualStateTopic(rawTopic)
  if (!config.topics.includes(topic)) {
    throw new ManualStateTopicError(`topic "${topic}" is not listed in manualState configuration`)
  }
  return topic
}

/**
 * @typedef {object} ManualStateReceipt
 * @property {string} schema
 * @property {string} event_id
 * @property {number} sequence
 * @property {string} operation_id
 * @property {string} subject
 * @property {string} topic
 * @property {string} field
 * @property {boolean | number | string} value
 * @property {number} revision
 * @property {string} operator
 * @property {'cli' | 'mcp'} interface
 * @property {string} reason
 * @property {string} observed_at
 * @property {string} fresh_until
 * @property {number} ttl_seconds
 * @property {string} [supersedes_event_id]
 */

/**
 * @typedef {object} PublishManualStateParams
 * @property {import('./journal.js').Journal} journal
 * @property {ManualStateConfig | null | undefined} config
 * @property {unknown} topic
 * @property {unknown} field
 * @property {unknown} value
 * @property {unknown} reason
 * @property {unknown} operationId
 * @property {unknown} operator
 * @property {'cli' | 'mcp'} interfaceName
 * @property {unknown} [ttlSeconds]
 * @property {() => Date} [now]
 * @property {'live' | 'fixture'} [mode]
 * @returns {ManualStateReceipt}
 */
export function publishManualState({
  journal,
  config,
  topic: rawTopic,
  field,
  value,
  reason,
  operationId,
  operator,
  interfaceName,
  ttlSeconds,
  now = () => new Date(),
  mode = 'live',
}) {
  if (!config) {
    throw new ManualStateConfigurationError('manualState is not configured')
  }
  if (interfaceName !== 'cli' && interfaceName !== 'mcp') {
    throw new ManualStateValidationError('interfaceName must be cli or mcp')
  }
  if (!isSafeText(operator) || operator.length > 128) {
    throw new ManualStateAuthorizationError('an authenticated operator identity is required')
  }
  if (interfaceName === 'cli' && !config.operators.includes(operator)) {
    throw new ManualStateAuthorizationError(`operator "${operator}" is not authorized in manualState configuration`)
  }
  const topic = assertConfiguredTopic(config, rawTopic)
  if (typeof field !== 'string' || !tokenPattern.test(field)) {
    throw new ManualStateValidationError('field must use ASCII letters, digits, underscores, or hyphens')
  }
  const validatedValue = validateScalarValue(value)
  const trimmedReason = typeof reason === 'string' ? reason.trim() : ''
  if (!trimmedReason || trimmedReason.length > maxReasonLength || /[\u0000-\u001f\u007f]/u.test(trimmedReason) || !trimmedReason.isWellFormed()) {
    throw new ManualStateValidationError('reason must be a non-empty single-line string up to 1000 characters')
  }
  if (typeof operationId !== 'string' || operationId.length === 0 || operationId.length > maxOperationIdLength ||
      operationId.trim() !== operationId || !operationPattern.test(operationId)) {
    throw new ManualStateValidationError('operationId must be a non-empty string up to 128 characters without control characters')
  }
  const effectiveTtl = ttlSeconds === undefined ? config.defaultTtlSeconds : ttlSeconds
  if (typeof effectiveTtl !== 'number' || !Number.isSafeInteger(effectiveTtl) || effectiveTtl < 1 || effectiveTtl > config.maxTtlSeconds) {
    throw new ManualStateValidationError(`ttlSeconds must be an integer between 1 and ${config.maxTtlSeconds}`)
  }
  if (mode !== 'live' && mode !== 'fixture') {
    throw new ManualStateValidationError('mode must be live or fixture')
  }
  const instant = now()
  const observedMs = instant instanceof Date ? instant.getTime() : NaN
  if (!Number.isFinite(observedMs)) {
    throw new ManualStateValidationError('observation clock must return a valid Date')
  }
  const observedAt = new Date(observedMs).toISOString()
  const freshUntil = new Date(observedMs + effectiveTtl * 1000).toISOString()
  const requestSignature = JSON.stringify([topic, field, validatedValue, trimmedReason, effectiveTtl, operator, interfaceName, mode])

  return journal.publishManualState({
    topic,
    field,
    value: validatedValue,
    reason: trimmedReason,
    operationId,
    requestSignature,
    operator,
    interfaceName,
    ttlSeconds: effectiveTtl,
    observedAt,
    freshUntil,
    mode,
  })
}

/**
 * @param {string} sourceId
 * @param {string} topic
 * @param {string} field
 * @param {number} revision
 * @param {string} operationId
 */
export function manualStateEventId(sourceId, topic, field, revision, operationId) {
  return 'event:state-' + createHash('sha256')
    .update(JSON.stringify([sourceId, topic, field, revision, operationId]))
    .digest('hex')
}

/**
 * @param {{ journal: import('./journal.js').Journal; eventId: unknown; now?: () => Date }} params
 */
export function readManualStateReceipt({ journal, eventId, now = () => new Date() }) {
  if (typeof eventId !== 'string' || eventId.length === 0 || eventId.trim() !== eventId) {
    throw new ManualStateValidationError('eventId must be a non-empty string')
  }
  const stored = journal.manualStateReceipt(eventId)
  if (!stored) return null
  const nowMs = now().getTime()
  const fresh = Date.parse(stored.receipt.fresh_until) > nowMs
  const currentField = stored.currentFields?.[stored.receipt.field]
  const superseded = currentField ? currentField.event_id !== stored.receipt.event_id : false
  return {
    ...stored.receipt,
    fresh,
    superseded,
    status: superseded ? 'superseded' : fresh ? 'fresh' : 'expired',
    effective_state: fresh && !superseded ? { [stored.receipt.field]: stored.receipt.value } : null,
  }
}

/**
 * @param {{ journal: import('./journal.js').Journal; config: ManualStateConfig | null | undefined; topic: unknown; field?: unknown; now?: () => Date }} params
 */
export function readManualState({ journal, config, topic: rawTopic, field, now = () => new Date() }) {
  const topic = assertConfiguredTopic(config, rawTopic)
  if (field !== undefined && (typeof field !== 'string' || !tokenPattern.test(field))) {
    throw new ManualStateValidationError('field must use ASCII letters, digits, underscores, or hyphens')
  }
  const stored = journal.providerFields(manualStateSourceId, topic)
  if (!stored || !stored.fields) {
    return {
      topic,
      ...(field === undefined ? {} : { field }),
      status: 'unknown',
      state: null,
      revision: null,
      receipt: null,
    }
  }
  const nowMs = now().getTime()
  if (field !== undefined) {
    const entry = stored.fields[field]
    if (!entry) {
      return {
        topic,
        field,
        status: 'unknown',
        state: null,
        revision: stored.revision ?? null,
        receipt: null,
      }
    }
    const fresh = Date.parse(entry.fresh_until) > nowMs
    return {
      topic,
      field,
      status: fresh ? 'fresh' : 'expired',
      state: fresh ? { [field]: entry.value } : null,
      revision: entry.revision,
      receipt: {
        schema: manualStateReceiptSchema,
        event_id: entry.event_id,
        sequence: entry.sequence,
        operation_id: entry.operation_id,
        subject: topic,
        topic,
        field,
        value: entry.value,
        revision: entry.revision,
        operator: entry.operator,
        interface: entry.interface,
        reason: entry.reason,
        observed_at: entry.observed_at,
        fresh_until: entry.fresh_until,
        ttl_seconds: entry.ttl_seconds,
        ...(entry.supersedes_event_id ? { supersedes_event_id: entry.supersedes_event_id } : {}),
      },
    }
  }
  /** @type {Record<string, boolean | number | string>} */
  const state = {}
  let latestEntry = null
  for (const [name, entry] of Object.entries(stored.fields)) {
    if (!latestEntry || entry.revision > latestEntry.revision) latestEntry = { name, ...entry }
    if (Date.parse(entry.fresh_until) > nowMs) state[name] = entry.value
  }
  const hasFresh = Object.keys(state).length > 0
  return {
    topic,
    status: hasFresh ? 'fresh' : latestEntry ? 'expired' : 'unknown',
    state: hasFresh ? state : null,
    revision: stored.revision ?? null,
    latest_event_id: latestEntry?.event_id ?? null,
    fields: Object.fromEntries(Object.entries(stored.fields).map(([name, entry]) => [name, {
      value: Date.parse(entry.fresh_until) > nowMs ? entry.value : null,
      raw_value: entry.value,
      fresh: Date.parse(entry.fresh_until) > nowMs,
      revision: entry.revision,
      event_id: entry.event_id,
      observed_at: entry.observed_at,
      fresh_until: entry.fresh_until,
    }])),
  }
}
