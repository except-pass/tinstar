import { expect, it } from 'vitest'
import { mapCardAnswer } from '../../../tinsnips/review/mapAnswer'
import { importedCard, pass, point } from './importedCard'

const accept = { action: 'accept', eligible: true, intent: 'Accept', destination: 'Done', blockers: [] as string[], remaining_question: null, unmet_criterion_ids: [] as string[] }

it('offers a card whose points Inspector worked out and proved itself, and accepts it singly', { timeout: 15000 }, async () => {
  const { jira, check, row, card, accept: tap } = await importedCard()
  await check()
  expect(await row()).toMatchObject({ bucket: 'recommended', eligible: true, destination: 'Done' })
  const answer = await card()
  expect(answer).toMatchObject({ bucket: 'recommended', eligible: true, destination: 'Done' })
  expect(answer.packet.plan.map(item => item.criterion_id)).toEqual(['P-01', 'P-02'])
  expect(answer.packet.findings.map(item => item.state)).toEqual(['pass', 'pass'])
  // The page still says that the card itself has no list.
  const shown = mapCardAnswer(answer).card
  expect(shown.criteriaIntro).toContain('Inspector found these requirements')
  expect(shown.criteria.map(item => [item.id, item.statusLabel])).toEqual([['Found 1', 'Verified'], ['Found 2', 'Verified']])
  expect(await tap()).toBe('accepted')
  expect(jira.moved).toEqual(['Done'])
})

it.each<[string, Record<string, unknown>]>([
  ['one point is unknown', { findings: [pass('P-01'), { ...pass('P-02'), state: 'unknown' }] }],
  ['one point is only reported', { findings: [pass('P-01'), { ...pass('P-02'), basis: 'reported' }] }],
  ['one point has no proof', { findings: [pass('P-01'), { ...pass('P-02'), evidence_ids: [] }] }],
  ['one point has no result', { findings: [pass('P-01')] }],
  ['another result failed', { findings: [pass('P-01'), pass('P-02'), { ...pass('P-03'), state: 'fail' }] }],
  ['Inspector has a doubt', { doubt: true }],
  ['Inspector still asks something', { open_question: 'Is the smaller timer acceptable?' }],
  ['something blocks it', { recommendation: { ...accept, eligible: false, blockers: ['Wait for the other card.'] } }],
  ['a point is not met', { recommendation: { ...accept, eligible: false, unmet_criterion_ids: ['P-02'] } }],
  ['the result has no plan', { plan: undefined }],
])('does not accept the card when %s', { timeout: 15000 }, async (_name, patch) => {
  const { jira, check, row, card, accept: tap } = await importedCard()
  await check(patch)
  expect((await row())?.eligible ?? false).toBe(false)
  expect((await card()).eligible).toBe(false)
  expect(await tap()).toBe('CONFLICT')
  expect(jira.moved).toEqual([])
})

it('leaves a point that is kept for the owner to the owner, and never offers the card with others', { timeout: 15000 }, async () => {
  const { check, row } = await importedCard()
  await check({
    plan: [point('P-01'), { ...point('P-02'), owner_reserved: 'Look at it yourself.' }],
    recommendation: { action: 'needs_owner', eligible: false, intent: 'Owner checks P-02.', destination: 'Done', blockers: [], remaining_question: 'Look at it yourself.', unmet_criterion_ids: ['P-02'] },
  })
  expect(await row()).toMatchObject({ bucket: 'needs_input', eligible: false })
})

it('does not use a plan that misses a point of the card', { timeout: 15000 }, async () => {
  const { jira, check, row, card, accept: tap } = await importedCard()
  jira.description = '## Acceptance criteria\n- AC-01: Show the timer'
  await check()
  expect((await row())?.eligible ?? false).toBe(false)
  expect((await card()).packet.plan.map(item => item.criterion_id)).toEqual(['AC-01'])
  expect(await tap()).toBe('CONFLICT')
})

it('does not accept the card while it is on hold', async () => {
  const { jira, check, row, accept: tap } = await importedCard()
  await check()
  expect((await row()).eligible).toBe(true)
  jira.comments.push({ ...jira.comments[0], id: '2', body: 'On hold until DEMO-9 is done.', created: '2026-01-01T09:00:00.000Z' })
  expect((await row())?.eligible ?? false).toBe(false)
  expect(await tap()).toBe('CONFLICT')
})
