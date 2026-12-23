import { describe, expect, it } from 'vitest'
import { actionSentence, momentSentence, oneSentence, ownerQuestion, requestSentence } from '../narration'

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
    expect(ownerQuestion('Is the short dimming acceptable?')).toBe('Is the short dimming acceptable?')
    for (const text of [
      'Is the lamp blue, and 3 more, see the notes?', 'Collect missing, inaccessible, stale, or independent proof for AC-01.',
      'Can you provide the transcript of the lamp?', 'The lamp dims.', '', null,
    ]) expect(ownerQuestion(text)).toBeNull()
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
