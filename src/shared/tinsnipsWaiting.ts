// Topic lines can also appear as queue cards. Count each decision only once.
export function waitingIds(
  cards: readonly { id: string; group: string; snipState?: string | null; liveActionAllowed: boolean }[],
  topics: readonly { cards: readonly { id: string; liveActionAllowed: boolean }[] }[],
) {
  const ids = new Set(topics.flatMap(group => group.cards.filter(card => card.liveActionAllowed).map(card => card.id)))
  for (const card of cards) {
    if (card.group === 'skipped' || card.snipState === 'preparing') ids.delete(card.id)
    else if (card.liveActionAllowed && (card.group !== 'gathering' || card.snipState)) ids.add(card.id)
  }
  return ids
}
