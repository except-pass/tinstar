import type { CardDetail, QueueAnswer, QueueCard, TopicCard } from './types'

/**
 * Cards that the owner took out of a topic, with what they were shown with then. Only this browser knows
 * them. They say whether the card is still the same. Only the line is shown, as the title, and nothing is sent.
 */
export type TakenOut = Record<string, { textVersion: string; line: string; destination: TopicCard['destination']; topic?: string }>

const storeKey = (sample: boolean) => sample ? 'tinsnips.takenOut.sample' : 'tinsnips.takenOut'

export function readTakenOut(sample: boolean): TakenOut {
  try { return JSON.parse(localStorage.getItem(storeKey(sample)) ?? '{}') as TakenOut ?? {} } catch { return {} }
}

export function writeTakenOut(sample: boolean, taken: TakenOut) {
  try { localStorage.setItem(storeKey(sample), JSON.stringify(taken)) } catch { /* Then it holds until the page is closed. */ }
}

export function clearTakenOut(sample: boolean) {
  try { localStorage.removeItem(storeKey(sample)) } catch { /* Ignore storage failures on clear. */ }
}

export const takenOutRecord = (card: TopicCard, topic?: string): TakenOut[string] =>
  ({ textVersion: card.textVersion ?? '', line: card.line, destination: card.destination, ...(topic ? { topic } : {}) })

const same = (card: { textVersion?: string; line: string; destination: string | null }, saved: TakenOut[string] | undefined) => {
  return Boolean(saved && saved.textVersion === (card.textVersion ?? '') && saved.line === card.line && saved.destination === card.destination)
}

export const topicCard = (answer: QueueAnswer | null, id: string | undefined): TopicCard | undefined =>
  answer?.topics.flatMap(group => group.cards).find(card => card.id === id)

/** A pending decision can temporarily remove a card from every topic. */
export function stillTakenOut(taken: TakenOut, answer: QueueAnswer, pendingIds: ReadonlySet<string>): TakenOut {
  return Object.fromEntries(Object.entries(taken).filter(([id, saved]) => {
    const card = topicCard(answer, id)
    return card ? same(card, saved) : pendingIds.has(id)
  }))
}

/** The same answer with these cards beside the topics instead of in them. */
export function withTakenOut(answer: QueueAnswer, taken: TakenOut): QueueAnswer {
  const takenOut: QueueCard[] = []
  const takenIds = new Set<string>()
  const topics = answer.topics.map(group => ({ ...group, cards: group.cards.filter(card => {
    if (!same(card, taken[card.id])) return true
    takenIds.add(card.id)
    const row = answer.cards.find(item => item.id === card.id)
    takenOut.push({
      id: card.id, area: row?.area ?? '', title: card.line, line: card.line, preparedTitle: null, group: 'needs_input', cardUrl: card.cardUrl, readReason: null,
      held: false, evidenceRequested: false, destination: card.destination, batchEligible: false, poster: row?.poster ?? null,
      reviewCycleId: card.reviewCycleId ?? row?.reviewCycleId,
      textVersion: card.textVersion, snipVersion: card.snipVersion, resultVersion: card.resultVersion, verdictAt: card.verdictAt ?? null,
      ownerQuestion: card.ownerQuestion ?? null, packetVersion: card.packetVersion, liveActionAllowed: card.liveActionAllowed,
      commentMarks: card.commentMarks, topic: null, topicName: group.name, hasClip: row?.hasClip, snipState: row?.snipState ?? null,
    })
    return false
  }) })).filter(group => group.cards.length || group.reading)
  const cards = answer.cards.map(card => {
    if (!takenIds.has(card.id)) return card
    return {
      ...card,
      title: taken[card.id]!.line,
      line: taken[card.id]!.line,
      group: 'needs_input' as const,
      batchEligible: false,
      topic: null,
      topicName: card.topicName ?? card.topic ?? undefined,
    }
  })
  return { ...answer, cards, topics, takenOut }
}

/** The card as the owner knows it from the topic: the approved line, and no words about an Inspector result. */
export function takenOutDetail(card: CardDetail, { line, destination }: TopicCard): CardDetail {
  return {
    ...card, title: line, line, preparedTitle: null, gathering: false, stale: false, destination, batchEligible: false, approvalText: null, approvalBlocker: null,
    // The line is the title already.
    ownerNote: { askedFor: card.askedFor === 'Not recorded' ? '' : card.askedFor, got: '', notPerfect: null, question: '', more: '' },
    criteria: card.criteria.map(item => ({ ...item, independentResult: '', statusLabel: '', gap: null,
      ...(item.sourceState === 'available' ? {} : { sourceState: 'available' as const, sourceUrl: null, sourceUnavailableReason: null }) })),
  }
}
