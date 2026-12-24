import type { CardDetail, QueueAnswer, QueueCard, TopicCard } from './types'

/** Cards that the owner took out of a topic. Only this browser knows them. */
export type TakenOut = Record<string, { textVersion: string; line: string; destination: TopicCard['destination'] }>

const storeKey = (sample: boolean) => sample ? 'tinsnips.takenOut.sample' : 'tinsnips.takenOut'

export function readTakenOut(sample: boolean): TakenOut {
  try { return JSON.parse(localStorage.getItem(storeKey(sample)) ?? '{}') as TakenOut ?? {} } catch { return {} }
}

export function writeTakenOut(sample: boolean, taken: TakenOut) {
  try { localStorage.setItem(storeKey(sample), JSON.stringify(taken)) } catch { /* Then it holds until the page is closed. */ }
}

/** Without the cards that changed, and without those that are surely gone from the queue. */
export function stillTakenOut(taken: TakenOut, answer: QueueAnswer): TakenOut {
  const whole = !answer.coverageReason && !answer.topicsReading
  return Object.fromEntries(Object.entries(taken).filter(([id, saved]) => {
    const card = answer.topics.flatMap(group => group.cards).find(item => item.id === id) ?? answer.cards.find(item => item.id === id)
    if (!card) return !whole
    // A finished card that is not read yet has no text version.
    return card.textVersion === undefined || card.textVersion === saved.textVersion
  }))
}

/** The same answer with these cards beside the topics instead of in them. */
export function withTakenOut(answer: QueueAnswer, taken: TakenOut): QueueAnswer {
  const takenOut: QueueCard[] = []
  const topics = answer.topics.map(group => ({ ...group, cards: group.cards.filter(card => {
    if (!taken[card.id] || taken[card.id]!.textVersion !== (card.textVersion ?? '')) return true
    const row = answer.cards.find(item => item.id === card.id)
    takenOut.push({
      id: card.id, area: row?.area ?? '', title: card.title, group: 'needs_input', cardUrl: card.cardUrl, readReason: null,
      held: false, evidenceRequested: false, destination: card.destination, batchEligible: false, poster: row?.poster ?? null,
      textVersion: card.textVersion, resultVersion: card.resultVersion, verdictAt: card.verdictAt ?? null,
      ownerQuestion: card.ownerQuestion ?? null, packetVersion: card.packetVersion, liveActionAllowed: card.liveActionAllowed,
      commentMarks: card.commentMarks, topic: null,
    })
    return false
  }) })).filter(group => group.cards.length)
  return { ...answer, topics, takenOut }
}

export const isTakenOut = (card: { id: string; textVersion?: string } | null, taken: TakenOut) =>
  Boolean(card && taken[card.id] && taken[card.id]!.textVersion === (card.textVersion ?? ''))

/** The card as the owner knows it from the topic: the approved line, and no words about an Inspector result. */
export function takenOutDetail(card: CardDetail, taken: TakenOut): CardDetail {
  if (!isTakenOut(card, taken)) return card
  const { line, destination } = taken[card.id]!
  return {
    ...card, gathering: false, stale: false, destination, batchEligible: false, approvalText: null, approvalBlocker: null,
    ownerNote: { askedFor: card.askedFor === 'Not recorded' ? '' : card.askedFor, got: line, notPerfect: null, question: '', more: '' },
    criteria: card.criteria.map(item => ({ ...item, independentResult: '', statusLabel: '', gap: null,
      ...(item.sourceState === 'available' ? {} : { sourceState: 'available' as const, sourceUrl: null, sourceUnavailableReason: null }) })),
  }
}
