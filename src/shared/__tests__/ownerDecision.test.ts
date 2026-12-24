import { describe, expect, it } from 'vitest'
import { ownerDecision } from '../ownerDecision'

const result = (question: string | null, extra: object = {}, action = 'needs_owner') =>
  ownerDecision({ recommendation: { action, remaining_question: question }, ...extra })
const owner = { text: 'Repaint lamp 2 only.', day: '2026-01-05', recorder: 'owner' }
const compared = (comparison: object) => ({ exception_record: { comparison } })

describe('what the owner is asked', () => {
  it('keeps a long action and the earlier approval with the question', () => {
    const what_was_done = `Repainting ${'every lamp in the sample hall and '.repeat(20)}the door`
    expect(result('Do you approve the action shown below?', compared({ what_was_done, owner }))).toEqual({
      question: 'Do you approve this?', asks: 'owner', to_fix: null, details: [], what_was_done,
      approved: { text: 'Repaint lamp 2 only.', day: '2026-01-05' }, open_points: [], answerable: true,
    })
  })

  it('still shows the action when no approval is recorded, but not an approval without the action', () => {
    for (const comparison of [{ what_was_done: 'Repainting the door' }, { what_was_done: 'Repainting the door', owner: { text: '', day: '' } }]) {
      expect(result('Do you approve the action shown below?', compared(comparison)))
        .toMatchObject({ what_was_done: 'Repainting the door', approved: null, answerable: true })
    }
    expect(result('Do you approve the action shown below?', compared({ owner }))!.answerable).toBe(false)
    expect(result('Do you approve the action shown below?', compared({ what_was_done: 'Repainting', owner: { ...owner, day: 'unknown date' } }))!.approved)
      .toEqual({ text: 'Repaint lamp 2 only.', day: null })
  })

  it.each([
    'Do you approve it now, please proceed?', 'Do you approve this?\nSee notes.',
    'Do you approve the action shown below?', 'Do you accept the change described above?', 'Do you approve this action?',
    'Do you accept this action for the sample hall?', 'Which action needs your approval?', 'Do you approve?', 'Is this okay?',
    'Do you accept the remaining gaps, see the notes?', 'Is the lamp blue, and 3 more, see the notes?', 'Which choice applies for this item?', '', null,
  ])('does not count %s as a question the owner can answer', question => {
    expect(result(question)!.answerable).toBe(false)
  })

  it.each([
    'Is a lamp temperature above 40 degrees acceptable?', 'Do you accept the changes above the agreed budget?', 'Is this lamp ready to ship?',
    'After the extra restart of lamp 3, do you approve this action?', 'Do you approve “Repainting the door”?',
  ])('leaves %s alone', question => {
    expect(result(question)).toMatchObject({ question, answerable: true })
  })

  it('keeps quotes that stand below the question', () => {
    expect(result("Which answer applies?\nRecorded (2026-01-05, owner): 'Blue'\nContradiction (2026-01-06, owner): 'Red'"))
      .toMatchObject({ question: 'Which answer applies?', details: ["Recorded (2026-01-05, owner): 'Blue'", "Contradiction (2026-01-06, owner): 'Red'"], answerable: true })
  })

  it('lists the other open points for the owner and drops the ending for the worker', () => {
    const findings = [
      { state: 'pass', note: 'The door is painted.' },
      { state: 'unknown', note: 'No photo.', remaining_gap: 'Show the blue lamp at night.' },
      { state: 'missing', note: 'No photo of the red lamp. | proof: none', remaining_gap: null },
      { state: 'fail', note: 'x', remaining_gap: 'Show the door handle.' },
    ]
    const owned = 'Should the red lamp photo and 2 more, see the notes be taken first, or do you accept without it?'
    expect(result(owned, { findings })).toMatchObject({
      question: 'Should the red lamp photo be taken first, or do you accept without it?', asks: 'owner', answerable: true,
      open_points: ['Show the blue lamp at night.', 'Show the door handle.'],
    })
    for (const ending of [', and 7 more, see the notes', ' and seven more items, see the notes', ' (and 2 more, see the notes)']) {
      expect(result(`Can you fix the lamp and show the result${ending}?`, { findings }, 'return')).toMatchObject({
        question: 'Can you fix the lamp and show the result?', asks: 'worker', to_fix: 'Fix the lamp and show the result.', open_points: [], answerable: true,
      })
    }
  })

  it('takes an instruction on a returned card as work, not as a question', () => {
    expect(result('Correct the omitted requirement.', {}, 'return')).toMatchObject({ asks: 'worker', to_fix: 'Correct the omitted requirement.' })
  })

  it('asks nothing when a finished result has no question or evidence is still gathered', () => {
    expect(ownerDecision(null)).toBeNull()
    expect(result(null, {}, 'accept')).toBeNull()
    expect(result('Is the lamp blue, and 3 more, see the notes?', {}, 'gathering')).toMatchObject({ asks: 'worker', answerable: true })
  })
})

it('requires a subject beyond a pointer to a report', () => {
  expect(result('Is that all right?')?.answerable).toBe(false)
  expect(result('Is this acceptable?\nSee the report.')?.answerable).toBe(false)
  expect(result('Is the blue lamp all right?')?.answerable).toBe(true)
})
