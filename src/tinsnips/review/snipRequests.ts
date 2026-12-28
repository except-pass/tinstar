import { cardDisplayTitle } from '../../shared/snipText'
import type { QueueAnswer, QueueCard, SnipState, TopicCard } from './types'

export interface SnipRequestEntry {
  cardId: string
  title: string
  line?: string | null
  cardUrl: string | null
  destination: string | null
  reviewCycleId: string
  snipVersion?: string
  resultVersion: string
  packetVersion: string
  operationId: string
  snipReadyAt?: string
  snipStep?: string
  state: SnipState
  liveActionAllowed: boolean
  area: string
  topic?: string | null
  confirmed?: boolean
}

const storeKey = (sample: boolean) => sample ? 'tinsnips.snipRequests.sample' : 'tinsnips.snipRequests'

export function readSnipRequests(sample: boolean): Record<string, SnipRequestEntry> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(storeKey(sample)) ?? '{}')
    return parsed && typeof parsed === 'object' ? parsed as Record<string, SnipRequestEntry> : {}
  } catch {
    return {}
  }
}

export function writeSnipRequests(sample: boolean, requests: Record<string, SnipRequestEntry>) {
  try {
    if (Object.keys(requests).length === 0) localStorage.removeItem(storeKey(sample))
    else localStorage.setItem(storeKey(sample), JSON.stringify(requests))
  } catch { /* Keeps requests in memory for this session if storage is blocked. */ }
}

export function clearSnipRequests(sample: boolean) {
  try { localStorage.removeItem(storeKey(sample)) } catch { /* Ignore storage failures on clear. */ }
}

function sameVersion(entry: SnipRequestEntry, card: { reviewCycleId?: string | null; resultVersion?: string; packetVersion: string | null }): boolean {
  if (entry.reviewCycleId && card.reviewCycleId && entry.reviewCycleId !== card.reviewCycleId) return false
  if (entry.resultVersion && card.resultVersion && entry.resultVersion !== card.resultVersion) return false
  if (entry.packetVersion && card.packetVersion && entry.packetVersion !== card.packetVersion) return false
  return true
}

export function stillSnipRequested(requests: Record<string, SnipRequestEntry>, answer: QueueAnswer): Record<string, SnipRequestEntry> {
  const next: Record<string, SnipRequestEntry> = {}
  for (const [id, entry] of Object.entries(requests)) {
    const row = answer.cards.find(card => card.id === id)
    const topic = answer.topics.flatMap(group => group.cards).find(card => card.id === id)
    const target = row ?? topic
    if (!target || !sameVersion(entry, target)) continue
    next[id] = entry
  }
  return next
}

export function snipEntryFromTopic(card: TopicCard, operationId: string, topic?: string | null): SnipRequestEntry {
  return {
    cardId: card.id,
    title: card.line,
    line: card.line,
    cardUrl: card.cardUrl,
    destination: card.destination,
    reviewCycleId: card.reviewCycleId ?? '',
    snipVersion: card.snipVersion,
    resultVersion: card.resultVersion ?? '',
    packetVersion: card.packetVersion ?? '',
    operationId,
    state: 'preparing',
    liveActionAllowed: card.liveActionAllowed,
    area: '',
    ...(topic ? { topic } : {}),
  }
}

export function snipEntryFromCard(card: {
  id: string
  title: string
  line?: string | null
  preparedTitle?: string | null
  cardUrl?: string | null
  destination: string | null
  reviewCycleId?: string | null
  snipVersion?: string
  resultVersion?: string
  packetVersion: string | null
  liveActionAllowed?: boolean
  area?: string
}, operationId: string): SnipRequestEntry {
  const displayTitle = cardDisplayTitle(card)
  return {
    cardId: card.id,
    title: displayTitle,
    ...(card.line?.trim() ? { line: card.line.trim() } : {}),
    cardUrl: card.cardUrl ?? null,
    destination: card.destination,
    reviewCycleId: card.reviewCycleId ?? '',
    snipVersion: card.snipVersion,
    resultVersion: card.resultVersion ?? '',
    packetVersion: card.packetVersion ?? '',
    operationId,
    state: 'preparing',
    liveActionAllowed: card.liveActionAllowed !== false,
    area: card.area ?? '',
  }
}

export function withSnipRequests(answer: QueueAnswer, requests: Record<string, SnipRequestEntry>): QueueAnswer {
  const keys = Object.keys(requests)
  if (!keys.length) return answer

  const active = new Map<string, SnipRequestEntry>()
  const topicLines = new Map<string, string>()
  for (const group of answer.topics) {
    for (const card of group.cards) {
      if (card.line) topicLines.set(card.id, card.line)
    }
  }
  for (const [id, entry] of Object.entries(requests)) {
    const row = answer.cards.find(card => card.id === id)
    const topic = answer.topics.flatMap(group => group.cards).find(card => card.id === id)
    const target = row ?? topic
    if (target && sameVersion(entry, target)) active.set(id, entry)
  }
  if (!active.size) return answer

  const seen = new Set<string>()
  const cards = answer.cards.map(card => {
    const req = active.get(card.id)
    if (!req) return card
    seen.add(card.id)
    // A manual retry supersedes the previous failure while the queue refreshes.
    const fallback = req.state === 'fallback' || (card.snipState === 'fallback' && !answer.manualSnips)
    const hasClip = !fallback && Boolean(card.hasClip || card.preparedTitle || card.snipState === 'ready' || req.state === 'ready')
    const state: SnipState = fallback ? 'fallback' : hasClip ? 'ready' : 'preparing'
    const displayTitle = req.line?.trim() || card.line?.trim() || topicLines.get(card.id) || req.title || card.title
    return {
      ...card,
      title: displayTitle,
      line: req.line?.trim() || card.line || topicLines.get(card.id) || req.title || undefined,
      topic: null,
      ...(req.topic && !card.topicName ? { topicName: req.topic } : {}),
      batchEligible: false,
      snipState: state,
      snipReadyAt: card.snipReadyAt ?? req.snipReadyAt,
      snipStep: card.snipStep ?? req.snipStep,
      hasClip,
      group: card.group === 'skipped' ? 'skipped' as const : (state === 'ready' || state === 'fallback') ? 'needs_input' as const : 'gathering' as const,
    }
  })

  const topics = answer.topics.map(group => ({
    ...group,
    cards: group.cards.filter(card => !active.has(card.id)),
  })).filter(group => group.cards.length || group.reading)

  for (const [id, req] of active.entries()) {
    if (seen.has(id)) continue
    const displayTitle = req.line?.trim() || topicLines.get(id) || req.title
    const extra: QueueCard = {
      id,
      area: req.area,
      title: displayTitle,
      line: displayTitle,
      preparedTitle: null,
      group: req.state === 'ready' ? 'needs_input' : 'gathering',
      cardUrl: req.cardUrl,
      readReason: null,
      held: false,
      evidenceRequested: false,
      destination: req.destination,
      batchEligible: false,
      poster: null,
      reviewCycleId: req.reviewCycleId || null,
      snipVersion: req.snipVersion,
      resultVersion: req.resultVersion || undefined,
      packetVersion: req.packetVersion || null,
      liveActionAllowed: req.liveActionAllowed,
      topic: null,
      ...(req.topic ? { topicName: req.topic } : {}),
      snipState: req.state,
      snipReadyAt: req.snipReadyAt,
      snipStep: req.snipStep,
      hasClip: req.state === 'ready',
    }
    cards.push(extra)
  }

  const single = cards.filter(card => !card.topic)
  return {
    ...answer,
    cards,
    topics,
    counts: {
      needs: single.filter(card => card.group === 'needs_input').length,
      recommended: single.filter(card => card.group === 'recommended').length,
      gathering: single.filter(card => card.group === 'gathering').length,
    },
  }
}
