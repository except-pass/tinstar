import { describe, expect, it } from 'vitest'
import { ownerDecision } from '../../../../shared/ownerDecision'
import { actionSentence, decisionLines, momentSentence, oneSentence, requestSentence } from '../narration'

const ask = (question: string | null, extra: object = {}) =>
  ownerDecision({ recommendation: { action: 'needs_owner', remaining_question: question }, ...extra })

describe('what the narrator says', () => {
  it('says the request in one short sentence without form words', () => {
    expect(requestSentence(['Bug: Demo Lamp - menu covers the switch (Lab, DEV)'])).toBe('Menu covers the switch.')
    expect(requestSentence(['Lamp — Keep the colour when the menu opens'])).toBe('Keep the colour when the menu opens.')
    expect(requestSentence([Array(20).fill('word').join(' '), 'Keep the colour'])).toBe('Keep the colour.')
    expect(requestSentence([Array(20).fill('word').join(' ')])).toBeNull()
    expect(requestSentence(['DEMO-12: Keep the colour'])).toBe('Keep the colour.')
    expect(requestSentence(['Finish what DEMO-12 left open'])).toBeNull()
  })

  it('never cuts a sentence', () => {
    expect(oneSentence('The lamp stays blue. Then a lot more follows here.', 8)).toBe('The lamp stays blue.')
    expect(oneSentence('The lamp stays blue while the...', 8)).toBeNull()
    expect(oneSentence('See https://example.test/a for the lamp', 8)).toBeNull()
  })

  it('asks only real questions to the owner', () => {
    expect(decisionLines(ask('Is the short dimming acceptable?'))).toEqual({ subject: [], question: 'Is the short dimming acceptable?', more: null })
    for (const text of [
      'Is the lamp blue, and 3 more, see the notes?', 'Do you approve the action shown below?', 'Can you fix the lamp and show the result?', 'Collect missing, inaccessible, stale, or independent proof for AC-01.',
      'Can you provide the transcript of the lamp?', 'The lamp dims.', '', null,
    ]) expect(decisionLines(ask(text)).question).toBeNull()
  })

  it('says what was done and what the owner had approved before it asks', () => {
    const exception_record = { comparison: {
      what_was_done: 'Replacing the bulbs in all five sample lamps with a warmer kind and changing the names on every lamp',
      owner: { text: 'B. Replace the bulb of lamp 2 only. Keep its name.', day: '2026-01-05', recorder: 'owner' },
    } }
    expect(decisionLines(ask('Do you approve the action shown below?', { exception_record }))).toEqual({
      subject: [
        'The worker did this: Replacing the bulbs in all five sample lamps with a warmer kind and changing the names on every lamp.',
        'You had approved: Replace the bulb of lamp 2 only.', 'Keep its name.',
      ],
      question: 'Do you approve this?', more: null,
    })
  })

  it('shortens only at the end of a sentence, says so, and asks nothing when the action cannot be said', () => {
    const long = `Swap ${'the red and blue '.repeat(10)}bulbs.`
    const told = (what_was_done: string) => decisionLines(ask('Do you approve the action shown below?', { exception_record: { comparison: { what_was_done } } }))
    expect(told(`Swap the first bulb. ${long}`)).toEqual({ subject: ['The worker did this, among other things: Swap the first bulb.'], question: 'Do you approve this?', more: null })
    expect(told(`${long} ${long}`.replaceAll('. ', ' and '))).toEqual({ subject: [], question: null, more: null })
  })

  it('keeps a named question silent if either comparison cannot be spoken', () => {
    const long = 'lamp '.repeat(50)
    for (const comparison of [{ what_was_done: long }, { what_was_done: 'Repainted the lamp.', owner: { text: long } }]) {
      expect(decisionLines(ask('Is the red lamp acceptable?', { exception_record: { comparison } })).question).toBeNull()
    }
  })

  it('says both quotes of a contradiction, but never a quote that was cut', () => {
    const lines = (last: string) => decisionLines(ask(`Which colour applies?\nRecorded: 'Blue'\nContradiction: '${last}'`))
    expect(lines('Red')).toEqual({ subject: ["Recorded: 'Blue'.", "Contradiction: 'Red'."], question: 'Which colour applies?', more: null })
    expect(lines('Red for the…')).toEqual({ subject: [], question: null, more: null })
  })

  it('asks one question and counts the other open points', () => {
    const findings = ['Test the red lamp.', 'Test the blue lamp.', 'Test the green lamp.'].map(remaining_gap => ({ state: 'unknown', remaining_gap }))
    expect(decisionLines(ask('Should the red lamp and 2 more, see the notes be tested first, or do you accept without it?', { findings })))
      .toEqual({ subject: [], question: 'Should the red lamp be tested first, or do you accept without it?', more: '2 more points are open.' })
  })

  it('leaves out machine text as a suggestion', () => {
    expect(actionSentence('Accept the dimming and close the card.')).toBe('The suggestion: Accept the dimming and close the card.')
    expect(actionSentence('Gather the missing evidence.')).toBeNull()
  })

  it('names the moment from the finding, else from its label', () => {
    expect(momentSentence({ text: 'lamp.mp4 stays blue', label: 'Lamp', at: '1:10' }, ['lamp.mp4'])).toBe('The recording stays blue.')
    expect(momentSentence({ text: 'lamp.mp4 stays blue', label: null, at: '1:10', reported: true }, ['lamp.mp4'])).toBe('The worker reports: The recording stays blue.')
    expect(momentSentence({ text: null, label: 'LED ring', at: '1:10' }, [])).toBe('Watch for the LED ring.')
  })
})
