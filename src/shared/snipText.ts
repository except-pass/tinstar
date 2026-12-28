// Missing fields in older packets can carry a literal placeholder.
export function supplied(value?: string | null): string | null {
  const text = value?.replace(/\bno-criteria\b/gi, 'unstated checks').trim()
  return text && !/^(?:Not recorded(?: · Not recorded)*|The card states no (?:criteria|checks)\.?)$/i.test(text) ? text : null
}

/** Picks the card's consistent plain title across Bulk, Individual, Preparing, and Detail. */
export function cardDisplayTitle(card: { line?: string | null; preparedTitle?: string | null; title: string }): string {
  return supplied(card.line) || card.preparedTitle?.trim() || card.title
}
