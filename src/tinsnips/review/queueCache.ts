import type { QueueAnswer, QueueCard, TopicCard, TopicGroup } from './types'

const QUEUE_CACHE_VERSION = 1
const withoutOwnerNotes = (key: string, value: unknown) => key === 'ownerNote' ? undefined : value

const cacheKey = (sample: boolean) => sample ? 'tinsnips.queueCache.v1.sample' : 'tinsnips.queueCache.v1'

interface CachedQueueRecord {
  version: number
  queue: QueueAnswer
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)

function isValidQueueCard(value: unknown): value is QueueCard {
  if (!isRecord(value)) return false
  return typeof value.id === 'string'
    && typeof value.title === 'string'
    && (value.group === 'needs_input' || value.group === 'recommended' || value.group === 'gathering' || value.group === 'skipped')
    && typeof value.batchEligible === 'boolean'
    && (typeof value.packetVersion === 'string' || value.packetVersion === null)
    && (value.commentMarks === undefined || Array.isArray(value.commentMarks))
}

function isValidTopicCard(value: unknown): value is TopicCard {
  if (!isRecord(value)) return false
  return typeof value.id === 'string'
    && typeof value.title === 'string'
    && typeof value.line === 'string'
    && typeof value.destination === 'string'
    && (typeof value.packetVersion === 'string' || value.packetVersion === null)
    && (value.commentMarks === undefined || Array.isArray(value.commentMarks))
}

function isValidTopicGroup(value: unknown): value is TopicGroup {
  if (!isRecord(value)) return false
  return typeof value.name === 'string'
    && Array.isArray(value.cards)
    && value.cards.every(isValidTopicCard)
}

function isValidQueueAnswer(value: unknown, sample: boolean): value is QueueAnswer {
  if (!isRecord(value)) return false
  if (value.sample !== sample) return false
  if (typeof value.snapshotId !== 'string' || !value.snapshotId) return false
  if (!isRecord(value.counts)
    || typeof value.counts.needs !== 'number'
    || typeof value.counts.recommended !== 'number'
    || typeof value.counts.gathering !== 'number') return false
  if (!Array.isArray(value.cards) || !value.cards.every(isValidQueueCard)) return false
  if (!Array.isArray(value.topics) || !value.topics.every(isValidTopicGroup)) return false
  return typeof value.liveActionsEnabled === 'boolean'
}

export function clearCachedQueue(sample: boolean): void {
  dropCachedQueue(sample)
}

function dropCachedQueue(sample: boolean) {
  try {
    localStorage.removeItem(cacheKey(sample))
  } catch { /* Ignore unavailable storage. */ }
}

/**
 * Restores the last usable queue snapshot on this device for instant display.
 * Dropped automatically if the stored version or data shape no longer matches.
 */
export function readCachedQueue(sample: boolean): QueueAnswer | null {
  try {
    const raw = localStorage.getItem(cacheKey(sample))
    if (!raw) return null
    const parsed: unknown = JSON.parse(raw, withoutOwnerNotes)
    if (!isRecord(parsed) || parsed.version !== QUEUE_CACHE_VERSION || !isValidQueueAnswer(parsed.queue, sample)) {
      dropCachedQueue(sample)
      return null
    }
    return {
      ...parsed.queue,
      ageMs: typeof parsed.queue.ageMs === 'number' && parsed.queue.ageMs > 0 ? parsed.queue.ageMs : 1,
      refreshing: true,
    }
  } catch {
    dropCachedQueue(sample)
    return null
  }
}

export function writeCachedQueue(answer: QueueAnswer): void {
  // Partial snapshots during initial loading still belong to the same device display only when usable cards exist.
  const payload: CachedQueueRecord = { version: QUEUE_CACHE_VERSION, queue: answer }
  try {
    localStorage.setItem(cacheKey(answer.sample), JSON.stringify(payload, withoutOwnerNotes))
  } catch { /* Keep operating without persisting if storage is full or disabled. */ }
}
