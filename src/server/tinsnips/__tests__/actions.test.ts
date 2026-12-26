import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it, onTestFinished } from 'vitest'
import { TINSNIPS_API_FIXTURE_V1 as fixture } from '../../../shared/tinsnipsApi.fixture'
import { tinsnipsReviewOkSchema, tinsnipsCardOkSchema, tinsnipsOperationOkSchema, tinsnipsSelectionOkSchema, tinsnipsQueueOkSchema } from '../../../shared/tinsnipsApi'
import { QUESTION_INCOMPLETE } from '../../../shared/ownerDecision'
import { assembleReviewPacket } from '../../inspector/assemblePacket'
import type { Reviewer } from '../review'
import { QuotaRefusalError } from '../../inspector/reviewer/runner'
import { rankCard } from '../queue'
import { displayed } from './liveApi'
import { TinsnipsApi } from '../api'
import { IsolatedSource } from '../isolated'
import { TinsnipsStore } from '../store'

async function setup(reviewer?: Reviewer) {
  const root = await mkdtemp(join(tmpdir(), 'review-actions-'))
  await writeFile(join(root, 'config.json'), JSON.stringify({ ask: { ownerLogins: ['demo'], bridgeToken: 'x'.repeat(32) } }))
  const live = new TinsnipsStore(join(root, 'live.sqlite'))
  const store = new TinsnipsStore(join(root, 'isolated.sqlite'))
  const packets = structuredClone(fixture.cards.map(row => row.packet))
  const source = new IsolatedSource(root, store, packets)
  const other = new IsolatedSource(join(root, 'control'), live, packets)
  for (const row of fixture.cards) if (row.verdict) store.saveVerdict(row.packet.card_key, row.verdict)
  const api = new TinsnipsApi({ kind: 'live', label: null, jiraTarget: other.jiraTarget,
    listReviewCards: () => other.listReviewCards(), readPacket: target => other.readPacket(target) }, source, live, root, store, reviewer)
  const server = createServer((req, res) => void api.handle(req, res))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  onTestFinished(async () => {
    expect(other.writes).toEqual([])
    server.closeAllConnections()
    server.close()
    store.close()
    live.close()
    await rm(root, { recursive: true, force: true })
  })
  const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/api/tinsnips/'
  const call = async (route: string, body?: unknown) => {
    const response = await fetch(base + route, { method: body ? 'POST' : 'GET', body: JSON.stringify(body),
      headers: { 'Tailscale-User-Login': 'demo', 'X-Tinstar-UI': '1', 'Content-Type': 'application/json' } })
    return response.json()
  }
  const queue = tinsnipsQueueOkSchema.parse(await call('queue?scope=isolated&wait=1')).data
  const select = async () => tinsnipsSelectionOkSchema.parse(await call('selection',
    { ...fixture.requests.selection, snapshot_id: queue.snapshot_id })).data
  return { select, call, source, packets, store }
}

it('executes a frozen batch only once with native transitions, discarding changed cards', async () => {
  const { call, select, source, packets } = await setup()
  const selection = await select()
  expect(selection.destinations.map(item => item.destination)).toEqual(['Done', 'Waiting for Prod Release'])
  expect(source.writes).toEqual([])
  packets.find(item => item.card_key === 'DEMO-203')!.packet_version += '-edited'
  const request = { ...fixture.requests.approve, selection_id: selection.selection_id }
  const [first, second] = await Promise.all([call('approve', request), call('approve', request)])
  const answer = tinsnipsOperationOkSchema.parse(first).data
  expect(first).toEqual(second)
  expect(answer.items.map(item => item.result)).toEqual(['accepted', 'skipped'])
  expect(source.writes).toEqual(['DEMO-202'])
  expect(answer.approved_by).not.toBe(answer.recommended_by)
  expect(await call('approve', { ...request, selection_id: 'changed' })).toMatchObject({ error: { code: 'CONFLICT' } })
})

it('refuses to approve a card whose question names nothing, also when the question changed after the selection', async () => {
  const { call, select, store, source } = await setup()
  const selection = await select()
  const row = fixture.cards.find(item => item.packet.card_key === 'DEMO-202')!
  store.saveVerdict('DEMO-202', { ...row.verdict!, open_question: 'Do you approve the action shown below?' })
  const answer = tinsnipsOperationOkSchema.parse(await call('approve', { ...fixture.requests.approve, selection_id: selection.selection_id })).data
  expect(answer.items[0]).toMatchObject({ card_key: 'DEMO-202', result: 'skipped', reason: QUESTION_INCOMPLETE })
  expect(source.writes).toEqual(['DEMO-203'])
  const queue = tinsnipsQueueOkSchema.parse(await call('queue?scope=isolated&wait=1')).data
  expect(queue.cards.find(item => item.card_key === 'DEMO-202')).toMatchObject({ destination: null, question_incomplete: true, remaining_question: QUESTION_INCOMPLETE })
  expect(await call('selection', { ...fixture.requests.selection, operation_id: 'op-incomplete', snapshot_id: queue.snapshot_id }))
    .toMatchObject({ error: { message: QUESTION_INCOMPLETE } })
  const card = tinsnipsCardOkSchema.parse(await call('card/DEMO-202?scope=isolated')).data
  expect(card).toMatchObject({ destination: null, decision: { answerable: false } })
})

it('reconciles a lost answer without repeating a write and continues after failure', async () => {
  const { call, select, source } = await setup()
  source.failures.add('DEMO-202')
  source.loseReadback.add('DEMO-203')
  const selection = await select()
  const answer = tinsnipsOperationOkSchema.parse(await call('approve', { ...fixture.requests.approve, selection_id: selection.selection_id })).data
  expect(answer.items.map(item => item.result)).toEqual(['failed', 'uncertain'])
  const read = tinsnipsOperationOkSchema.parse(await call('operation/' + answer.operation_id)).data
  expect(read.items.map(item => item.result)).toEqual(['failed', 'accepted'])
  expect(source.writes).toEqual(['DEMO-203'])
})

it('keeps skip scope and reason exact and refuses a forged owner actor', async () => {
  const { call, source, store } = await setup()
  const skip = fixture.requests.skip_later
  expect(await call('skip', { ...skip, scope: 'live' })).toMatchObject({ error: { message: 'Live actions are switched off.' } })
  expect(await call('skip', { ...skip, path: 'request_changes' })).toMatchObject({ error: { code: 'BAD_REQUEST' } })
  tinsnipsOperationOkSchema.parse(await call('skip', skip))
  expect(store.skip(skip.card_key, 'new-cycle', skip.packet_version)).toBeNull()
  expect(await call('skip', { ...skip, path: 'more_evidence' })).toMatchObject({ error: { code: 'BAD_REQUEST' } })
  const id = (await source.resolveCard(skip.card_key))!.id
  expect(await source.jiraTarget.transition({ card_id: id, operation_id: 'forged', verb: 'Accept Final', evidence: 'Sample' },
    'tinsnips-owner:demo')).toMatchObject({ code: 'owner-only' })
  const response = tinsnipsOperationOkSchema.parse(await call('skip', displayed(fixture.requests.skip_request_changes)))
  expect(response.data.skip?.result).toBe('skipped')
  expect(source.status(skip.card_key)).toBe('Queued')
})

it('changes version on a same-ID edit and never trusts comment claims of independence', () => {
  const packet = (note: string) => assembleReviewPacket({
    card: { id: '1', key: 'DEMO-1', title: 'Sample', status: 'Ready for Review', updated_at: '2026-01-01T00:00:00Z',
      description: 'AC-01: Show all rows' },
    comments: { complete: true, items: [{ id: '7', body: 'Independent check: PASS AC-01 ' + note, created_at: '2026-01-01T00:00:00Z' }] },
    attachments: { status: 'available', items: [] },
  }, { trustIndependentComments: false })
  expect(packet('All rows').packet_version).not.toBe(packet('One row').packet_version)
  expect(packet('All rows').evidence.every(item => item.basis === 'reported')).toBe(true)
})

it('counts a note of the test identity as an ordinary comment, never as the owner\'s own', () => {
  const marks = (actor: string) => assembleReviewPacket({
    card: { id: '1', key: 'DEMO-1', title: 'Sample', status: 'Ready for Review', updated_at: '2026-01-01T00:00:00Z', description: 'AC-01: Show all rows' },
    comments: { complete: true, items: [{ id: '7', body: `Accepted on the review page.\n(pkt-1)\nvia Tin Star (${actor})`, created_at: '2026-01-01T00:00:00Z' }] },
    attachments: { status: 'available', items: [] },
  }).comment_marks
  expect(marks('tinsnips-owner:demo')).toEqual([])
  expect(marks('tinsnips-test:sample')).toHaveLength(1)
})

it('persists the requested revision with no automatic reviews or duplicate taps', async () => {
  let checks = 0
  const { call } = await setup(async (_source, _target, packet) => {
    checks++
    return { packet_version: packet.packet_version, review_cycle_id: packet.review_cycle_id,
      logged_at: new Date().toISOString(), recommendation: packet.recommendation, short_reason: 'Fresh review' }
  })
  expect(checks).toBe(0)
  const route = 'review/DEMO-202'
  const result = tinsnipsReviewOkSchema.parse(await call(route, fixture.requests.review)).data
  expect(result.review_run.state).toBe('succeeded')
  expect(result.review_run.revision_id).toBeTruthy()
  await call(route, fixture.requests.review)
  const card = tinsnipsCardOkSchema.parse(await call('card/DEMO-202?scope=isolated')).data
  expect(card.review_run).toEqual(result.review_run)
  expect(card.presentation?.context.takeaway_observed).toBe('Fresh review')
  expect(checks).toBe(1)
})

it('records an evidence blocker, leaves review open and keeps the card out of a batch', async () => {
  const { call, source } = await setup()
  const request = displayed(fixture.requests.skip_more_evidence)
  const result = tinsnipsOperationOkSchema.parse(await call('skip', request)).data
  expect(result.skip?.evidence_request?.state).toBe('blocked')
  expect(result.skip?.receipt).toBe('Evidence check blocked. ' + result.skip?.evidence_request?.result?.blocker)
  const card = tinsnipsCardOkSchema.parse(await call('card/DEMO-204?scope=isolated')).data
  expect(card.evidence_requests.at(-1)).toEqual(result.skip?.evidence_request)
  expect(card.bucket).toBe('needs_input')
  expect(source.writes).toEqual([])
})

it('reports model allowance refusal without exposing internal error text', async () => {
  const { call } = await setup(async () => { throw new QuotaRefusalError('internal') })
  const answer = tinsnipsReviewOkSchema.parse(await call('review/DEMO-202', fixture.requests.review)).data
  expect(answer.review_run.state).toBe('quota_exhausted')
  expect(answer.review_run.message).toMatch(/allowance/)
})

it('shows a pending evidence request and permits only one review at a time', async () => {
  let release!: () => void
  let started!: () => void
  const reviewing = new Promise<void>(resolve => { started = resolve })
  const finish = new Promise<void>(resolve => { release = resolve })
  const { call } = await setup(async (_source, _target, packet) => {
    started()
    await finish
    return { packet_version: packet.packet_version, review_cycle_id: packet.review_cycle_id,
      logged_at: new Date().toISOString(), recommendation: packet.recommendation }
  })
  const first = call('skip', displayed(fixture.requests.skip_more_evidence))
  await reviewing
  try {
    const card = tinsnipsCardOkSchema.parse(await call('card/DEMO-204?scope=isolated')).data
    expect(card.review_run.state).toBe('running')
    expect(card.evidence_requests.at(-1)?.state).toBe('open')
    const second = tinsnipsReviewOkSchema.parse(await call('review/DEMO-202', fixture.requests.review))
    expect(second.data.review_run.message).toMatch(/already checking/)
  } finally {
    release()
    await first
  }
})

it('uses the last worker result within the submission, excluding plans and later comments', () => {
  const at = (hour: number) => `2026-01-01T0${hour}:00:00Z`
  const comment = (hour: number, body: string) => ({ id: String(hour), body, created_at: at(hour) })
  const assemble = (items: ReturnType<typeof comment>[]) => assembleReviewPacket({
    card: { id: '1', key: 'DEMO-1', title: 'Sample', status: 'Ready for Review', updated_at: at(9) },
    status_history: [2, 7].map(hour => ({ from: 'Working', to: 'Ready for Review', occurred_at: at(hour) })),
    comments: { complete: true, items },
    attachments: { status: 'available', items: [] },
  }, { trustIndependentComments: false })
  const notes = [
    comment(1, 'All tests passed.'),
    comment(3, 'Planning the verification run.'),
    comment(6, 'In final validation. https://code.example/demo/example/pull/17'),
    comment(8, 'All checks failed after submission.'),
  ]
  expect(assemble(notes).submission_evidence_id).toBeUndefined()
  expect(assemble([...notes, comment(4, 'Tests passed.'), comment(5, 'Verified the last row.')]).submission_evidence_id)
    .toBe('comment-5')
  expect(assemble([...notes, comment(7, 'Proof: https://reports.example/test.png')]).submission_evidence_id)
    .toBe('comment-7')
})

it('keeps an owner question readable without granting approval', async () => {
  const { call, source } = await setup()
  const queue = tinsnipsQueueOkSchema.parse(await call('queue?scope=isolated')).data
  const row = queue.cards.find(item => item.card_key === 'DEMO-201')!
  expect(row).toMatchObject({ destination: null, eligible: false, owner_question: 'Does the sample spacing feel balanced?' })
  expect(await call('selection', {
    scope: 'isolated', purpose: 'single', operation_id: 'select-owner', snapshot_id: queue.snapshot_id,
    items: [{ card_key: row.card_key, packet_version: row.packet_version, verdict_at: row.verdict_at, question: row.owner_question }],
  })).toMatchObject({ error: { code: 'CONFLICT' } })
  expect(source.writes).toEqual([])
})

it.each(['Is the blue lamp acceptable?', 'Do you approve replacing the lamp?', 'Should the result be accepted?'])(
  'does not infer approval from %s', open_question => {
    const { packet, verdict } = fixture.cards[0]!
    expect(rankCard({ packet, readStatus: 'found', verdict: { ...verdict!, open_question,
      model_draft: { needs_release: true }, exception_record: { comparison: { what_was_done: 'The lamp was replaced.' } } },
    })).toMatchObject({ destination: null, eligible: false, approvalText: null })
  })

it('refuses a blank return reason before changing the card', async () => {
  const { call, source } = await setup()
  expect(await call('skip', { ...displayed(fixture.requests.skip_request_changes), reason: '   \n\t' }))
    .toMatchObject({ error: { code: 'BAD_REQUEST' } })
  expect(source.writes).toEqual([])
})

it('refuses a different displayed result for single and batch selections', async () => {
  const { call, source, store } = await setup()
  const queue = tinsnipsQueueOkSchema.parse(await call('queue?scope=isolated')).data
  const item = fixture.requests.selection.items[0]!
  const row = queue.cards.find(card => card.card_key === item.card_key)!
  const original = store.latestVerdict(item.card_key)!
  for (const purpose of ['single', 'batch']) {
    store.saveVerdict(item.card_key, { ...original, short_reason: 'Replaced at the same time' })
    expect(await call('selection', { ...fixture.requests.selection, snapshot_id: queue.snapshot_id, purpose,
      operation_id: 'replaced-' + purpose, items: [{ ...item, result_version: row.result_version }] }))
      .toMatchObject({ error: { code: 'CONFLICT' } })
    store.saveVerdict(item.card_key, original)
    expect(await call('selection', { ...fixture.requests.selection, snapshot_id: queue.snapshot_id, purpose,
      operation_id: 'changed-' + purpose, items: [{ ...fixture.requests.selection.items[0], verdict_at: '2026-01-01T00:00:00Z' }] }))
      .toMatchObject({ error: { code: 'CONFLICT' } })
  }
  expect(source.writes).toEqual([])
})

it('returns the same frozen selection when repeated with the same operation id', async () => {
  const { call, packets } = await setup()
  const queue = tinsnipsQueueOkSchema.parse(await call('queue?scope=isolated&wait=1')).data
  const request = { ...fixture.requests.selection, operation_id: 'op-repeat-sel', snapshot_id: queue.snapshot_id }
  const first = tinsnipsSelectionOkSchema.parse(await call('selection', request)).data
  // Even after the card changes later, repeating the exact same operation_id returns the stored selection.
  packets.find(item => item.card_key === 'DEMO-202')!.packet_version += '-later'
  const second = tinsnipsSelectionOkSchema.parse(await call('selection', request)).data
  expect(second).toEqual(first)
})
