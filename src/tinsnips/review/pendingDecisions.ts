import type { ApproveIntent, ApproveItem } from './client'
import type { QueueAnswer } from './types'

export type PendingOutcome = 'saving' | 'failed'
export type FailureKind = 'changed' | 'retryable' | 'uncertain'

export interface PendingDecision {
  cardId: string
  cardTitle: string
  destination: string
  sample: boolean
  snapshotId: string
  purpose: 'single' | 'topic'
  item: ApproveItem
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
    && (entry.state === 'saving' || entry.state === 'failed')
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

export function writePendingDecisions(sample: boolean, list: PendingDecision[]): void {
  try {
    if (list.length === 0) sessionStorage.removeItem(storeKey(sample))
    else sessionStorage.setItem(storeKey(sample), JSON.stringify(list))
  } catch { /* Holds until the tab closes. */ }
}

export function upsertPending(list: PendingDecision[], entry: PendingDecision): PendingDecision[] {
  return [...list.filter(item => item.cardId !== entry.cardId), entry]
}

export function removePending(list: PendingDecision[], cardId: string): PendingDecision[] {
  return list.filter(item => item.cardId !== cardId)
}

export const savingDecisions = (list: PendingDecision[]) => list.filter(item => item.state === 'saving')

export const failedDecisions = (list: PendingDecision[]) => list.filter(item => item.state === 'failed')

export function savingSummary(saving: PendingDecision[]): string {
  const base = saving.length === 1 ? 'Saving 1 card' : `Saving ${saving.length} cards`
  return saving.some(item => item.lost)
    ? `${base} · No connection. Still checking what was done.`
    : `${base}…`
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
    ...(takenOut ? { takenOut } : {}),
    counts: {
      needs: single.filter(card => card.group === 'needs_input').length,
      recommended: single.filter(card => card.group === 'recommended').length,
      gathering: single.filter(card => card.group === 'gathering').length,
    },
  }
}
