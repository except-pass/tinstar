import { topicCard } from './takenOut'
import type { ApproveIntent, ApproveItem } from './client'
import type { CardDetail, QueueAnswer, QueueCard, TopicCard } from './types'

export type PendingOutcome = 'saving' | 'failed' | 'saved'
export type FailureKind = 'changed' | 'retryable' | 'uncertain' | 'missing'

export interface PendingDecision {
  cardId: string
  cardTitle: string
  destination: string
  sample: boolean
  snapshotId: string
  purpose: 'single' | 'topic'
  item: ApproveItem & { reviewCycleId: string }
  intent: ApproveIntent
  state: PendingOutcome
  error?: string
  failureKind?: FailureKind
  lost?: boolean
}

const storeKey = (sample: boolean) => sample ? 'tinsnips.pendingDecisions.sample' : 'tinsnips.pendingDecisions'

function isValidDecision(value: unknown, sample: boolean): value is PendingDecision {
  if (!value || typeof value !== 'object') return false
  const entry = value as Partial<PendingDecision>
  return typeof entry.cardId === 'string'
    && typeof entry.cardTitle === 'string'
    && typeof entry.destination === 'string'
    && entry.sample === sample
    && typeof entry.snapshotId === 'string'
    && (entry.purpose === 'single' || entry.purpose === 'topic')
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

export const selectionVersion = (card: QueueCard | TopicCard | CardDetail | PendingDecision['item']) => JSON.stringify([card.reviewCycleId, card.packetVersion, card.textVersion, card.resultVersion, card.commentMarks ?? [], card.verdictAt, card.ownerQuestion])

export function completeList(answer: QueueAnswer, fresh: boolean) {
  return !answer.refreshing && (fresh || !answer.ageMs) && !answer.coverageReason && !answer.topicsReading &&
    !answer.topicUnread?.length && !answer.topics.some(group => group.reading)
}

export function reconcileSaved(list: PendingDecision[], answer: QueueAnswer, fresh: boolean) {
  if (!completeList(answer, fresh)) return list
  return list.filter(entry => {
    if (entry.state !== 'saved') return true
    const row = answer.cards.find(card => card.id === entry.cardId)
    const card = topicCard(answer, entry.cardId) ?? row
    if (!card) return false
    if (!card.packetVersion) return true
    const reviewCycleId = card.reviewCycleId ?? row?.reviewCycleId ?? entry.item.reviewCycleId
    return selectionVersion({ ...card, reviewCycleId }) === selectionVersion(entry.item) && card.destination === entry.destination
  })
}

export function hiddenDecisionIds(list: PendingDecision[], skipping: string[]) {
  return new Set([...skipping, ...list.filter(entry => entry.state !== 'failed' || entry.failureKind === 'uncertain' || entry.failureKind === 'missing')
    .map(entry => entry.cardId)])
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

export function withPending(answer: QueueAnswer, hiddenIds: ReadonlySet<string>): QueueAnswer {
  if (!hiddenIds.size) return answer
  const cards = answer.cards.filter(card => !hiddenIds.has(card.id))
  const topics = answer.topics
    .map(group => ({ ...group, cards: group.cards.filter(card => !hiddenIds.has(card.id)) }))
    .filter(group => group.cards.length || group.reading)
  const takenOut = answer.takenOut?.filter(card => !hiddenIds.has(card.id))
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
