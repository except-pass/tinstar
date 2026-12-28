import { topicCard } from './takenOut'
import type { ApproveIntent, ApproveItem } from './client'
import type { CardDetail, QueueAnswer, QueueCard, TopicCard } from './types'

export type PendingOutcome = 'saving' | 'failed' | 'saved'
export type FailureKind = 'changed' | 'retryable' | 'uncertain' | 'missing' | 'gone'
export type PendingAction = 'approve' | 'skip' | 'send_back'

export interface PendingDecision {
  cardId: string
  cardTitle: string
  destination: string
  action?: PendingAction
  skipNote?: string | null
  createdAt?: number
  sample: boolean
  snapshotId: string
  purpose: 'single' | 'topic' | 'batch'
  item: ApproveItem & { reviewCycleId: string }
  runId?: string
  intent: ApproveIntent
  state: PendingOutcome
  error?: string
  failureKind?: FailureKind
  lost?: boolean
}

const storeKey = (sample: boolean) => sample ? 'tinsnips.pendingDecisions.sample' : 'tinsnips.pendingDecisions'
const acceptedKey = (sample: boolean) => sample ? 'tinsnips.acceptedToday.sample' : 'tinsnips.acceptedToday'

export function acceptedVersionKey(
  cardId: string,
  reviewCycleId: string | null | undefined,
  packetVersion: string | null | undefined,
  fallbackOpId = '',
): string {
  if (reviewCycleId || packetVersion) return `${cardId}:${reviewCycleId ?? ''}:${packetVersion ?? ''}`
  return `${cardId}:::${fallbackOpId}`
}

export function clearPendingAndAccepted(sample: boolean) {
  try {
    sessionStorage.removeItem(storeKey(sample))
    sessionStorage.removeItem(acceptedKey(sample))
  } catch { /* Ignore storage failures on clear. */ }
}

function localDayKey(now = new Date()): string {
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

interface AcceptedSessionRecord {
  day: string
  keys: string[]
  total: number
  goneIds: string[]
}

function readAcceptedRecord(sample: boolean): AcceptedSessionRecord {
  const day = localDayKey()
  try {
    const parsed: unknown = JSON.parse(sessionStorage.getItem(acceptedKey(sample)) ?? 'null')
    if (!parsed || typeof parsed !== 'object') return { day, keys: [], total: 0, goneIds: [] }
    const record = parsed as { day?: unknown; keys?: unknown; total?: unknown; goneIds?: unknown }
    if (record.day !== day) return { day, keys: [], total: 0, goneIds: [] }
    const keys = Array.isArray(record.keys) ? record.keys.filter((item): item is string => typeof item === 'string') : []
    const total = typeof record.total === 'number' && Number.isFinite(record.total) && record.total > 0 ? record.total : 0
    const goneIds = Array.isArray(record.goneIds) ? record.goneIds.filter((item): item is string => typeof item === 'string') : []
    return { day, keys, total, goneIds }
  } catch {
    return { day, keys: [], total: 0, goneIds: [] }
  }
}

function writeAcceptedRecord(sample: boolean, record: AcceptedSessionRecord) {
  try {
    sessionStorage.setItem(acceptedKey(sample), JSON.stringify(record))
  } catch { /* Then this tab keeps the count in memory. */ }
}

export function readAcceptedToday(sample: boolean): string[] {
  return readAcceptedRecord(sample).keys
}

export function recordAcceptedToday(sample: boolean, current: string[], keys: string[]): string[] {
  const existing = readAcceptedRecord(sample)
  const next = [...new Set([...current, ...keys])]
  writeAcceptedRecord(sample, { ...existing, keys: next })
  return next
}

export function readSessionTotal(sample: boolean): number {
  return readAcceptedRecord(sample).total
}

export function recordSessionTotal(sample: boolean, total: number): number {
  const existing = readAcceptedRecord(sample)
  const nextTotal = Math.max(existing.total, total)
  if (nextTotal > existing.total) {
    writeAcceptedRecord(sample, { ...existing, total: nextTotal })
  }
  return nextTotal
}

export function recordSessionGone(sample: boolean, cardIds: string[]): number {
  const existing = readAcceptedRecord(sample)
  const seenGone = new Set(existing.goneIds)
  const acceptedCardIds = new Set(existing.keys.map(key => key.split(':')[0]!).filter(Boolean))
  const newlyGone = [...new Set(cardIds)].filter(id => !seenGone.has(id) && !acceptedCardIds.has(id))
  if (!newlyGone.length) return existing.total
  const nextTotal = Math.max(0, existing.total - newlyGone.length)
  writeAcceptedRecord(sample, {
    ...existing,
    total: nextTotal,
    goneIds: [...existing.goneIds, ...newlyGone],
  })
  return nextTotal
}

function isValidDecision(value: unknown, sample: boolean): value is PendingDecision {
  if (!value || typeof value !== 'object') return false
  const entry = value as Partial<PendingDecision>
  return typeof entry.cardId === 'string'
    && typeof entry.cardTitle === 'string'
    && typeof entry.destination === 'string'
    && (entry.action === undefined || entry.action === 'approve' || entry.action === 'skip' || entry.action === 'send_back')
    && (entry.skipNote === undefined || entry.skipNote === null || typeof entry.skipNote === 'string')
    && entry.sample === sample
    && typeof entry.snapshotId === 'string'
    && (entry.purpose === 'single' || entry.purpose === 'topic' || entry.purpose === 'batch')
    && (entry.state === 'saving' || entry.state === 'failed' || entry.state === 'saved')
    && Boolean(entry.item && typeof entry.item.id === 'string' && typeof entry.item.packetVersion === 'string')
    && Boolean(entry.intent && typeof entry.intent.approveOperationId === 'string' && typeof entry.intent.selectionOperationId === 'string')
}

export function readPendingDecisions(sample: boolean): PendingDecision[] {
  try {
    const parsed: unknown = JSON.parse(sessionStorage.getItem(storeKey(sample)) ?? '[]')
    return Array.isArray(parsed) ? parsed.filter(item => isValidDecision(item, sample)) : []
  } catch {
    return []
  }
}

export function writePendingDecisions(sample: boolean, list: PendingDecision[]): boolean {
  try {
    if (list.length === 0) sessionStorage.removeItem(storeKey(sample))
    else sessionStorage.setItem(storeKey(sample), JSON.stringify(list))
    return true
  } catch { return false }
}

export const selectionVersion = (card: QueueCard | TopicCard | CardDetail | PendingDecision['item']) =>
  JSON.stringify([card.reviewCycleId, card.packetVersion, card.textVersion, card.resultVersion, card.commentMarks ?? [], card.verdictAt, card.ownerQuestion])

export function completeList(answer: QueueAnswer, fresh: boolean) {
  return answer.complete !== false && !answer.refreshing && (fresh || !answer.ageMs) && !answer.coverageReason && !answer.topicsReading &&
    !answer.topicUnread?.length && !answer.topics.some(group => group.reading)
}

function matchesSavedVersion(entry: PendingDecision, answer: QueueAnswer) {
  const row = answer.cards.find(card => card.id === entry.cardId)
  const card = topicCard(answer, entry.cardId) ?? row ?? answer.takenOut?.find(card => card.id === entry.cardId)
  if (!card) return false
  if (!card.packetVersion) return true
  const reviewCycleId = card.reviewCycleId ?? row?.reviewCycleId ?? entry.item.reviewCycleId
  return selectionVersion({ ...card, reviewCycleId }) === selectionVersion(entry.item)
    && (entry.action === 'skip' ? row?.group !== 'skipped' : card.destination === entry.destination)
}

export function reconcileSaved(list: PendingDecision[], answer: QueueAnswer, fresh: boolean) {
  if (!completeList(answer, fresh)) return list
  return list.filter(entry => entry.state !== 'saved' || matchesSavedVersion(entry, answer))
}

export function hiddenDecisionIds(list: PendingDecision[], skipping: string[], extra: ReadonlySet<string> = new Set()) {
  return new Set([
    ...skipping,
    ...extra,
    ...list
      .filter(entry => {
        if (entry.action === 'skip') return entry.failureKind === 'uncertain' || entry.failureKind === 'missing'
        return entry.state !== 'failed' || entry.failureKind === 'uncertain' || entry.failureKind === 'missing'
      })
      .map(entry => entry.cardId),
  ])
}

export const savingDecisions = (list: PendingDecision[]) => list.filter(item => item.state === 'saving')

export const failedDecisions = (list: PendingDecision[]) => list.filter(item => item.state === 'failed')

export function savingSummary(saving: PendingDecision[], persisted: boolean): string {
  const base = saving.length === 1 ? 'Saving 1 card' : `Saving ${saving.length} cards`
  const message = saving.some(item => item.lost)
    ? `${base} · No connection. Still checking what was done.`
    : `${base}…`
  return persisted ? message : `${message} Keep this page open until this is saved.`
}

export function withPending(answer: QueueAnswer, hiddenIds: ReadonlySet<string>, pending: PendingDecision[] = []): QueueAnswer {
  const skippedOps = new Map(
    pending
      .filter(entry => entry.action === 'skip' && !hiddenIds.has(entry.cardId)
        && (entry.state === 'saving' || (entry.state === 'saved' && matchesSavedVersion(entry, answer))))
      .map(entry => [entry.cardId, entry.intent.approveOperationId]),
  )
  if (!hiddenIds.size && !skippedOps.size) return answer
  const cards = answer.cards
    .filter(card => !hiddenIds.has(card.id))
    .map(card => skippedOps.has(card.id)
      ? { ...card, group: 'skipped' as const, topic: null, eligible: false, destination: null, skipId: skippedOps.get(card.id) }
      : card)
    .sort((a, b) => Number(a.group === 'skipped') - Number(b.group === 'skipped'))
  const excludedFromTopics = new Set([...hiddenIds, ...skippedOps.keys()])
  const topics = answer.topics
    .map(group => ({ ...group, cards: group.cards.filter(card => !excludedFromTopics.has(card.id)) }))
    .filter(group => group.cards.length || group.reading)
  const takenOut = answer.takenOut
    ?.filter(card => !hiddenIds.has(card.id))
    .map(card => skippedOps.has(card.id)
      ? { ...card, group: 'skipped' as const, topic: null, eligible: false, destination: null, skipId: skippedOps.get(card.id) }
      : card)
  const single = cards.filter(card => !card.topic)
  return {
    ...answer,
    cards,
    topics,
    topicUnread: answer.topicUnread?.filter(card => !hiddenIds.has(card.id)),
    ...(takenOut ? { takenOut } : {}),
    counts: {
      needs: single.filter(card => card.group === 'needs_input').length,
      recommended: single.filter(card => card.group === 'recommended').length,
      gathering: single.filter(card => card.group === 'gathering').length,
    },
  }
}
