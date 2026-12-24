import type { TinsnipsHold } from '../../shared/tinsnipsApi'

const APPROVAL_DESTINATIONS = new Set(['Done', 'Waiting for Prod Release'])

export function approvalDestination(value: string | null | undefined): string | null {
  return value && APPROVAL_DESTINATIONS.has(value) ? value : null
}

export function holdFromCard(card: {
  status?: string | null
  decision_questions?: unknown
  blocker?: unknown
  follow_on_hold?: string | null
  prerequisite?: { state?: string | null } | null
} | null | undefined): TinsnipsHold | null {
  if (!card) return { kind: 'unreadable', text: 'Card hold could not be read' }
  const questions = card.decision_questions
  if (!Array.isArray(questions)) return { kind: 'unreadable', text: 'Card decisions could not be read' }
  const open = questions.find(item => item?.answer === undefined)
  if (open) return { kind: 'decision', text: open.question || 'Card is waiting on a decision' }
  if (card.status === 'Decision') {
    return { kind: 'decision', text: 'Card is waiting on a decision' }
  }
  if (card.status === 'Waiting For') {
    return { kind: 'waiting', text: 'Card is waiting' }
  }
  if (card.follow_on_hold) {
    return { kind: 'waiting', text: card.follow_on_hold }
  }
  if (card.blocker === undefined) {
    return { kind: 'unreadable', text: 'Card blocker could not be read' }
  }
  if (card.blocker) {
    if (card.prerequisite?.state === 'satisfied') return null
    return { kind: 'blocker', text: 'Card has an unresolved blocker' }
  }
  return null
}

export function holdFromText(text: string | null | undefined): TinsnipsHold | null {
  const value = text?.trim()
  return value ? { kind: 'other', text: value } : null
}
