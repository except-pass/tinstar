import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { mapCardAnswer } from '../../../tinsnips/review/mapAnswer'
import { readReleases } from '../openPoints'
import { checkedAt, importedCard, pass, point } from './importedCard'

const gap = 'The timer stops when the phone is locked. DEMO-52 repairs it.'
const note = { asked_for: 'A timer.', got: 'The timer shows.', not_perfect: gap, question: 'Accept this?', more: 'Seen on the phone.' }
const asksWorker = 'Please test the locked phone again.'
const recommendation = { action: 'gathering', eligible: false, intent: 'One point fails.', destination: null, blockers: ['P-02 fails.'],
  remaining_question: asksWorker, unmet_criterion_ids: ['P-02'] }
const failed = { ...pass('P-02'), state: 'fail', basis: 'reported' }
const result = { recommendation, findings: [pass('P-01'), failed], owner_note: note, doubt: true, open_question: asksWorker,
  proposed_verb: 'Gather Evidence', proposed_next_status: 'Ready for Review', model_draft: { question_for: 'worker' } }
const release = { result: checkedAt, open_points: ['P-02'], destination: 'Done' }

async function gapCard(patch: Record<string, unknown> = {}, entry: unknown = release) {
  const made = await importedCard()
  expect(await made.check({ ...result, ...patch })).toMatchObject({ imported: 1, unreadable: 0 })
  await made.released(entry)
  return made
}

const nextStep = 'Return the card for correction.'
const returned = { recommendation: { ...recommendation, action: 'return' }, proposed_verb: 'Reject Review', proposed_next_status: 'Queued',
  exception_record: { needed: true, key_question: asksWorker, proposed_next_action: nextStep } }

it.each<[string, Record<string, unknown>]>([
  ['still gathers evidence', {}], ['would send it back', returned],
])('lets the owner accept a card with its named gap when Inspector %s, and writes the gap into the note', async (_name, patch) => {
  const { jira, row, card, accept } = await gapCard(patch)
  expect(await row()).toMatchObject({ bucket: 'needs_input', eligible: false, destination: 'Done', open_text: gap, remaining_question: null, owner_question: null })
  const answer = await card()
  expect(answer).toMatchObject({ bucket: 'needs_input', eligible: false, destination: 'Done', decision: null, approval_blocker: null })
  const shown = mapCardAnswer(answer).card
  expect(shown).toMatchObject({ gathering: false, destination: 'Done', finding: { remainingQuestion: null } })
  expect(shown.approvalText).toContain(gap)
  expect(shown.approvalText).toBe(`Accepts this card with one point open: “${gap}” The card moves to Done.`)
  expect(JSON.stringify(shown.finding)).not.toContain(asksWorker)
  expect(JSON.stringify(shown.finding)).not.toContain(nextStep)
  expect(await accept()).toBe('accepted')
  expect(jira.moved).toEqual(['Done'])
  expect(JSON.stringify(jira.comments.at(-1))).toContain('Accepted on the review page.')
  expect(JSON.stringify(jira.comments.at(-1))).toContain(`Still open, and accepted with it: ${gap}`)
})

it('never accepts such a card together with others', async () => {
  const { jira, accept } = await gapCard()
  expect(await accept('batch')).toBe('CONFLICT')
  expect(jira.moved).toEqual([])
})

it.each<[string, Record<string, unknown>, unknown]>([
  ['the release names no open point', {}, checkedAt],
  ['one more point is not proven', { findings: [{ ...pass('P-01'), evidence_ids: [] }, failed] }, release],
  ['a named point is proven', {}, { ...release, open_points: ['P-01', 'P-02'] }],
  ['no sentence says what is open', { owner_note: { ...note, not_perfect: null } }, release],
  ['the destination is unknown', {}, { ...release, destination: 'In Progress' }],
  ['another result is released', {}, { ...release, result: '2026-01-03T00:00:00.000Z' }],
  ['Inspector would send it back and the release names no open point', returned, checkedAt],
  ['Inspector asks the owner', { model_draft: { question_for: 'owner' } }, release],
  ['Inspector would send it back and asks the owner', { ...returned, model_draft: { question_for: 'owner' } }, release],
  ['a point is kept for the owner', { plan: [point('P-01'), { ...point('P-02'), owner_reserved: 'Look at it yourself.' }] }, release],
])('does not accept the card when %s', async (_name, patch, entry) => {
  const { jira, row, card, accept } = await gapCard(patch, entry)
  expect((await row()).open_text ?? null).toBeNull()
  expect((await card()).eligible).toBe(false)
  expect(await accept()).not.toBe('accepted')
  expect(jira.moved).toEqual([])
})

it.each<[string, (made: Awaited<ReturnType<typeof importedCard>>) => unknown]>([
  ['the release', made => made.released({ ...release, open_points: ['P-01'] })],
  ['the destination', made => made.released({ ...release, destination: 'Waiting for Prod Release' })],
  ['the open sentence', made => made.check({ ...result, owner_note: { ...note, not_perfect: 'Something else.' } })],
  ['the card', made => { made.jira.description = 'Show the timer in red.' }],
])('refuses when %s changes before the owner confirms', async (_name, change) => {
  const made = await gapCard()
  expect(await made.accept('single', () => change(made))).not.toBe('accepted')
  expect(made.jira.moved).toEqual([])
})

it('does not accept the card when its result is outdated or it is on hold', async () => {
  const { jira, row, accept } = await gapCard()
  jira.comments.push({ ...jira.comments[0], id: '2', body: 'On hold until DEMO-9 is done.', created: '2026-01-01T09:00:00.000Z' })
  expect((await row()).open_text ?? null).toBeNull()
  expect(await accept()).toBe('CONFLICT')
  jira.comments.splice(1)
  expect((await row()).open_text).toBe(gap)
  jira.comments.push({ ...jira.comments[0], id: '3', body: 'The timer is blue now.', created: '2026-01-03T00:00:00.000Z', updated: '2026-01-03T00:00:00.000Z' })
  expect((await row()).open_text ?? null).toBeNull()
  expect(await accept()).toBe('CONFLICT')
})

it('loads such a result from the configured folder, with its prepared clip', async () => {
  const { root, check, released, row, card, accept } = await importedCard()
  await check(result, false)
  await released(release)
  await mkdir(join(root, 'prepared-clips'))
  await writeFile(join(root, 'prepared-clips', 'DEMO-51.json'), JSON.stringify({ result_at: checkedAt, video: 'DEMO-51.mp4', captions: 'DEMO-51.vtt' }))
  await writeFile(join(root, 'prepared-clips', 'DEMO-51.mp4'), 'sample')
  await writeFile(join(root, 'prepared-clips', 'DEMO-51.vtt'), 'WEBVTT\n\n00:00.000 --> 00:02.000\nThe timer.')
  expect(await row()).toMatchObject({ bucket: 'needs_input', open_text: gap, live_action_allowed: true })
  expect((await card()).chapters.map(item => item.chapter_id)).toEqual(['prepared'])
  expect(await accept()).toBe('accepted')
})

it('shows a skipped card again only from a device that may decide', async () => {
  const { device, call, row } = await gapCard()
  const { review_cycle_id, packet_version } = await row()
  expect(await call('skip', { operation_id: 'later-1', scope: 'live', card_key: 'DEMO-51', review_cycle_id, packet_version, path: 'later' })).toMatchObject({ ok: true })
  device.address = '192.0.2.20'
  expect(await call('restore-skip', { scope: 'live', card_key: 'DEMO-51', skip_id: 'later-1' })).toMatchObject({ error: { code: 'FORBIDDEN' } })
  expect((await row()).skip_path).toBe('later')
  device.address = '192.0.2.10'
  expect(await call('restore-skip', { scope: 'live', card_key: 'DEMO-51', skip_id: 'later-1' })).toMatchObject({ ok: true })
  expect((await row()).skip_path).toBeNull()
})

it('leaves out only the entry of released.json that is not valid', async () => {
  const { root } = await importedCard()
  await writeFile(join(root, 'released.json'), JSON.stringify({
    'DEMO-1': checkedAt, 'DEMO-2': { ...release, open_points: [] }, 'DEMO-3': 7, 'DEMO-4': null, 'DEMO-5': { ...release, note: 'x' }, 'DEMO-51': release }))
  expect(readReleases(root)).toEqual({ results: { 'DEMO-1': checkedAt, 'DEMO-51': checkedAt }, open: { 'DEMO-51': release } })
})

it('keeps a recommended card with an owner gap out of batches and records it on single acceptance', async () => {
  const { check, row, card, accept, jira } = await importedCard()
  await check({ owner_note: note })
  for (const shown of [await row(), await card()])
    expect(shown).toMatchObject({ eligible: false, bucket: 'needs_input', destination: 'Done', open_text: gap })
  expect(await accept('batch')).toBe('CONFLICT')
  expect(await accept()).toBe('accepted')
  expect(JSON.stringify(jira.comments.at(-1))).toContain(gap)
})

it('keeps a newer deferral when an old restore arrives twice', async () => {
  const { call, row, store } = await gapCard()
  const { review_cycle_id, packet_version } = await row()
  const later = { scope: 'live', card_key: 'DEMO-51', review_cycle_id, packet_version, path: 'later' }
  const restore = { scope: 'live', card_key: 'DEMO-51', skip_id: 'first' }
  await call('skip', { ...later, operation_id: 'first' })
  expect(await call('restore-skip', restore)).toMatchObject({ ok: true })
  await call('skip', { ...later, operation_id: 'second' })
  expect(await call('restore-skip', restore)).toMatchObject({ error: { code: 'CONFLICT' } })
  expect(store.skip('DEMO-51', review_cycle_id!, packet_version!)?.operation_id).toBe('second')
})
