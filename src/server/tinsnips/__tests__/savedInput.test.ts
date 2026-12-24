import { expect, it } from 'vitest'
import { importVerdicts } from '../import'
import { checkedAt, importedCard } from './importedCard'

const outdated = { verdict_currency: 'stale', eligible: false }
const later = '2026-01-03T00:00:00.000Z'

it('keeps an imported result current on a server that reads the same card in another way', async () => {
  const { jira, store, check, row, card, accept, folder } = await importedCard()
  expect(await check()).toMatchObject({ imported: 1 })
  const imported = store.latestVerdict('DEMO-51')!
  expect(await row()).toMatchObject({ verdict_currency: 'current', bucket: 'recommended', eligible: true, destination: 'Done' })
  const named = store.latestVerdict('DEMO-51')!
  // The copy has no status history and no text of the file, so both names differ.
  expect(named.packet_version).not.toBe(imported.packet_version)
  expect(named.review_cycle_id).not.toBe(imported.review_cycle_id)
  expect(named).toEqual({ ...imported, packet_version: named.packet_version, review_cycle_id: named.review_cycle_id })
  expect(await card()).toMatchObject({ verdict_currency: 'current', eligible: true })
  // The same results file again, for example after a restart, changes nothing.
  expect(await importVerdicts(folder, store)).toMatchObject({ unchanged: 1, refreshed: 0 })
  expect(await row()).toMatchObject({ verdict_currency: 'current' })
  expect(await accept()).toBe('accepted')
  expect(jira.moved).toEqual(['Done'])
})

it.each<[string, (jira: Awaited<ReturnType<typeof importedCard>>['jira']) => void]>([
  ['a comment was added after the result', jira => { jira.comments.push({ ...jira.comments[0], id: '2', body: 'It froze.', created: later }) }],
  ['a comment came in while Inspector was checking', jira => { jira.comments.push({ ...jira.comments[0], id: '2', body: 'It froze.', created: '2026-01-01T12:00:00.000Z' }) }],
  ['a comment was edited', jira => { jira.comments[0]!.body += ' It froze.' }],
  ['a file was added', jira => { jira.files.push({ ...jira.files[0]!, id: '72', filename: 'new.txt' }) }],
  ['a file was replaced', jira => { jira.files[0]!.size = 12 }],
  ['the text changed', jira => { jira.description = 'Show the timer in blue.' }],
  ['the title changed', jira => { jira.title = 'Blue timer' }],
  ['the card was returned and sent for review again', jira => { jira.history.push({ id: '901', created: later, to: 'Queued' }, { id: '902', created: later, to: 'Ready for Review' }) }],
])('treats an imported result as outdated when %s', async (_name, change) => {
  const { jira, check, row, card, accept } = await importedCard()
  await check()
  change(jira)
  expect(await row()).toMatchObject(outdated)
  expect(await card()).toMatchObject(outdated)
  expect(await accept()).toBe('CONFLICT')
  expect(jira.moved).toEqual([])
})

it.each<[string, (jira: Awaited<ReturnType<typeof importedCard>>['jira']) => void]>([
  ['a comment', jira => { jira.comments.push({ ...jira.comments[0], id: '2', body: 'It froze.', created: later }) }],
  ['a title-only edit', jira => { jira.title = 'A different timer' }],
  ['a description edit', jira => { jira.description = 'Show a different timer.' }],
  ['a file', jira => { jira.files.push({ ...jira.files[0]!, id: '72', filename: 'new.txt' }) }],
])('treats a result that was current as outdated after %s', async (_name, change) => {
  const { jira, check, row, accept } = await importedCard()
  await check()
  expect(await row()).toMatchObject({ verdict_currency: 'current' })
  change(jira)
  expect(await row()).toMatchObject(outdated)
  expect(await accept()).toBe('CONFLICT')
})

it.each(['changelog', 'attachment/content', 'comment'])('is outdated while %s cannot be read, and current after the next good read', async part => {
  const { jira, check, row } = await importedCard()
  await check()
  jira.fails = part
  expect((await row()).eligible).toBe(false)
  jira.fails = ''
  expect(await row()).toMatchObject({ verdict_currency: 'current', eligible: true })
})

it('compares only released results, and a changed card only once', async () => {
  const { jira, store, check, released, row } = await importedCard()
  await released(false)
  await check()
  const imported = store.latestVerdict('DEMO-51')!.packet_version
  expect((await row()).eligible).toBe(false)
  expect(store.latestVerdict('DEMO-51')!.packet_version).toBe(imported)
  await released(true)
  expect(await row()).toMatchObject({ verdict_currency: 'current' })

  jira.title = 'Blue timer'
  jira.files.push({ ...jira.files[0]!, id: '72', filename: 'new.txt' })
  await row()
  const [first] = [jira.reads]
  await row()
  const eachRead = jira.reads - first
  jira.files.pop()
  jira.title = 'Timer'
  expect(await row()).toMatchObject({ verdict_currency: 'current' })
  expect(eachRead).toBe(1)
})

it('never makes a result current that Inspector gave for an earlier copy', async () => {
  const { jira, store, check, row, folder } = await importedCard()
  await check()
  const { saved_input: _input, ...old } = store.latestVerdict('DEMO-51')!
  store.saveVerdict('DEMO-51', { ...old, packet_version: 'pkt-earlier' })
  await importVerdicts(folder, store)
  expect(await row()).toMatchObject({ ...outdated, verdict_at: checkedAt })
  expect(jira.moved).toEqual([])
})
