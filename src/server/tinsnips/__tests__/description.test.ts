import { expect, it } from 'vitest'
import { descriptionSummary } from '../description'

it('prefers labeled sections and accepts punctuation and headings on their own line', () => {
  expect(descriptionSummary('The old screen is blue.\n## Why — The amount is hidden.\n**What:** Show the total.'))
    .toEqual({ request: 'Show the total.', problem: 'The amount is hidden.' })
  expect(descriptionSummary('Goal\nShow the clock\nProblem: The timer stops.'))
    .toEqual({ request: 'Show the clock', problem: 'The timer stops.' })
  expect(descriptionSummary('Done when: The clock ticks.')).toEqual({ request: 'The clock ticks.', problem: null })
})

it('keeps complete prose without copying commands, file names, or unfinished fragments', () => {
  expect(descriptionSummary('Attached proof.png (120 bytes).\n~~~\nRun this command.\n~~~\nShow the receipt. The order number is missing. More'))
    .toEqual({ request: null, problem: null, fromCard: 'Show the receipt. The order number is missing.' })
  expect(descriptionSummary('Needed: /tmp/sample.txt\n' + 'Very '.repeat(80) + 'long.\nA partial line'))
    .toEqual({ request: null, problem: null })
})

it('ignores file and machine metadata ahead of prose', () => {
  expect(descriptionSummary('Build: Example hidden.\nFile: report.csv\nstatus_code: Something hidden.\nWhat - Display the balance.\nWhy? It is missing.'))
    .toEqual({ request: 'Display the balance.', problem: 'It is missing.' })
})

it('keeps unlabelled prose in order without inferring a problem or a request', () => {
  expect(descriptionSummary('The counter flickers. Not caused by the timer. The screen is small.'))
    .toEqual({ problem: null, request: null, fromCard: 'The counter flickers. Not caused by the timer.' })
  expect(descriptionSummary('The problem. Rows overlap.\nWhat we asked for. Space them out.'))
    .toEqual({ problem: 'Rows overlap.', request: 'Space them out.' })
  expect(descriptionSummary('Why did the alarm sound? It sounded twice.'))
    .toEqual({ problem: null, request: null, fromCard: 'Why did the alarm sound? It sounded twice.' })
})

it('skips whole decision, answer and dated status lines before the description', () => {
  const text = [
    'D3 ANSWERED 15 May: Keep the small size. It was agreed.',
    'Answer: Use blue. The old colour was brighter.',
    '✓ Keep the current icon.',
    'Status 2026-05-15 10:30Z: Work started.',
    '2026-05-16: The build passed.',
    'Show the active timer. Its label should stay visible.',
  ].join('\n')
  expect(descriptionSummary(text).fromCard).toBe('Show the active timer. Its label should stay visible.')
})
