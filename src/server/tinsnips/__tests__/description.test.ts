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
    .toEqual({ request: 'Show the receipt.', problem: 'The order number is missing.' })
  expect(descriptionSummary('Needed: /tmp/sample.txt\n' + 'Very '.repeat(80) + 'long.\nA partial line'))
    .toEqual({ request: null, problem: null })
})

it('ignores file and machine metadata ahead of prose', () => {
  expect(descriptionSummary('Build: Example hidden.\nFile: report.csv\nstatus_code: Something hidden.\nWhat - Display the balance.\nWhy? It is missing.'))
    .toEqual({ request: 'Display the balance.', problem: 'It is missing.' })
})
