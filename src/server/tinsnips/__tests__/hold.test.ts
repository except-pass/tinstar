import { expect, it } from 'vitest'
import { holdFromCard } from '../hold'

it('only holds unanswered decisions and shows the actual question', () => {
  const answered = { question: 'Keep the labels?', answer: 'Yes' }
  expect(holdFromCard({ blocker: null, decision_questions: [answered] })).toBeNull()
  expect(holdFromCard({ blocker: null, decision_questions: [answered, { question: 'Which size?' }] }))
    .toEqual({ kind: 'decision', text: 'Which size?' })
})

it('keeps unreadable blockers closed across JSON and clears resolved links', () => {
  expect(holdFromCard({ blocker: null })?.kind).toBe('unreadable')
  const card = { decision_questions: [], blocker: undefined }
  expect(holdFromCard(card)?.kind).toBe('unreadable')
  expect(holdFromCard(JSON.parse(JSON.stringify(card)))?.kind).toBe('unreadable')
  expect(holdFromCard({ decision_questions: [], blocker: { type: 'Jira' }, prerequisite: { state: 'satisfied' } })).toBeNull()
  expect(holdFromCard({ decision_questions: [], blocker: { type: 'Jira' } })?.kind).toBe('blocker')
})
