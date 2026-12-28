import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { ReviewPacket } from '../../../shared/reviewPacket'
import { INSPECTOR_VERDICT_SCHEMA } from '../../inspector/reviewer/types'
import { importVerdicts } from '../import'
import { buildCardAnswer, buildQueueAnswer, type QueueCopy } from '../queue'
import { packetFromCopy, RemoteTinStarSource } from '../source'
import { TinsnipsStore } from '../store'
import { seedAutomaticResult } from './liveApi'

const at = '2026-01-01T00:00:00Z'
const checked = '2026-01-01T01:00:00Z'
const later = '2026-01-02T00:00:00Z'

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'review-freshness-'))
  const store = new TinsnipsStore(join(root, 'test.sqlite'))
  const card: Record<string, unknown> = { projectName: 'Board', key: 'DEMO-51', id: '51', name: 'Timer', updated_at: at, status: 'Ready for Review',
    blocker: null, decision_questions: [], description: '## Acceptance criteria\n- AC-01: Display the timer' }
  const comments = [{ id: '1', body: 'PASS AC-01 Build: abc1234. All rows.', created_at: at }]
  const record = { card, comments, implementation_contract: { outcome: 'available', manifest: { version: '1', hash: 'contract' } } }
  const remote = { attachmentsFail: false, packetReads: 0, pages: null as null | ((offset: number) => string[]), total: 1 }
  const rpc = (data: unknown) => Response.json({ result: { content: [{ text: JSON.stringify(data) }] } })
  vi.stubGlobal('fetch', async (address: string | URL, init: RequestInit) => {
    if (new URL(address).pathname.endsWith('/attachments'))
      return remote.attachmentsFail ? new Response('', { status: 503 }) : Response.json({ data: { attachments: [] } })
    const { params } = JSON.parse(String(init.body))
    if (params.name === 'search_work') {
      const { offset } = params.arguments
      const ids = remote.pages?.(offset) ?? ['51']
      return rpc({ total: remote.total, next_offset: offset + ids.length < remote.total ? offset + ids.length : null,
        coverage: { intentions: { status: 'fresh', coverage: 'complete' } },
        records: ids.map(id => ({ card: { id, source: { last_edited_time: card.updated_at, source: { displayKey: 'DEMO-' + id } } } })) })
    }
    if (params.name === 'get_work' && params.arguments.details === true) remote.packetReads++
    const id = params.arguments.card_id
    return rpc({ ...record, card: { ...card, id, key: 'DEMO-' + id } })
  })
  onTestFinished(async () => {
    vi.unstubAllGlobals()
    store.close()
    await rm(root, { recursive: true, force: true })
  })
  await writeFile(join(root, 'token'), 'demo-token')
  const source = new RemoteTinStarSource({ address: 'https://demo.invalid', tokenFile: join(root, 'token'), callerName: 'sample' })
  let copies = new Map<string, QueueCopy>()
  const queue = async () => {
    const previous = copies
    copies = new Map()
    return buildQueueAnswer({ source, store, liveActions: false, previous, copies, intakeEnabled: true })
  }
  const packet = () => packetFromCopy({ ...record, attachments: [] })
  return { root, store, source, card, comments, record, remote, queue, packet }
}

function positive(packet: ReviewPacket) {
  const evidence = { evidence_id: 'opened', criterion_ids: ['AC-01'], source: { kind: 'recording', id: 'opened', url: null as string | null }, captured_at: at,
    environment: 'lab', role: 'inspector', build_revision: packet.build.revision, reported_by: 'inspector:sample', basis: 'independent',
    observation: 'All rows are visible.', access: { status: 'available', reason: null }, media: [] as unknown[] }
  return { packet_version: packet.packet_version, review_cycle_id: packet.review_cycle_id, logged_at: checked, comments_read: packet.comment_marks,
    opened_evidence: [evidence],
    findings: [{ criterion_id: 'AC-01', state: 'pass', basis: 'independent', verifier: 'inspector:sample', checked_at: at, evidence_ids: ['opened'], note: 'All rows.', waiver: null }],
    recommendation: { action: 'accept' as const, eligible: true, intent: 'Accept', destination: 'Done', blockers: [], remaining_question: null, unmet_criterion_ids: [] },
    owner_note: { asked_for: 'Keep the timer visible.', got: 'All rows are visible.', not_perfect: null, question: 'Accept this?', more: 'Inspector recorded the sample proof for this card.' } }
}

it('treats a result as outdated after a comment is added or edited, but not after its own notes', async () => {
  const { store, source, comments, queue, packet } = await setup()
  comments.push({ id: '2', body: 'Tested on the phone.', created_at: at })
  const p0 = packet()
  seedAutomaticResult(store, p0, positive(p0), 'Timer', 'All rows are visible.')
  const version = p0.packet_version
  expect((await queue()).cards[0]).toMatchObject({ bucket: 'recommended', eligible: true, verdict_stale_reason: null })

  comments.push({ id: '3', body: 'Reject Review via Tin Star (tinsnips-owner:demo)\nReason: Sample', created_at: later })
  expect((await buildQueueAnswer({ source, store, liveActions: false, intakeEnabled: true })).cards[0]?.eligible).toBe(true)

  comments[2] = { id: '3', body: 'Please do not approve this yet.', created_at: later }
  expect(packet().packet_version).toBe(version)
  expect((await buildQueueAnswer({ source, store, liveActions: false, intakeEnabled: true })).cards).toEqual([])
  expect((await buildCardAnswer({ source, store, liveActions: false, cardKey: 'DEMO-51', snapshotId: 's', intakeEnabled: true })).answer).toMatchObject({ eligible: false, verdict: null })

  comments.pop()
  comments[1]!.body = 'Tested on the phone. It froze.'
  expect((await buildQueueAnswer({ source, store, liveActions: false, intakeEnabled: true })).cards).toEqual([])
})

it('takes the comments that an imported result has seen from its saved copy', async () => {
  const { root, store, comments, record, packet, queue } = await setup()
  const { opened_evidence, comments_read: _read, ...result } = positive(packet())
  const verdict = { schema: INSPECTOR_VERDICT_SCHEMA, card_key: 'DEMO-51', ...result, proposed_verb: 'Accept Final', proposed_next_status: 'Done',
    short_reason: 'All rows.', exact_consequence: 'Done.', proof_links: [], falsifying_tests: [], effort_saved_estimate: 'None',
    exception_record: { needed: false, key_question: null, proposed_next_action: null }, model: 'sample', sandbox: 'read-only' }
  await mkdir(join(root, 'cards'))
  const copy = () => writeFile(join(root, 'cards', 'DEMO-51.json'), JSON.stringify({ ...record, attachments: [], opened_evidence }))
  await copy()
  await writeFile(join(root, 'results.jsonl'), JSON.stringify({ ...verdict, verdict, build_revision: packet().build.revision }))
  // A result saved before comments were recorded receives them on the next import.
  store.saveVerdict('DEMO-51', { ...positive(packet()), comments_read: undefined })
  expect(await importVerdicts(root, store)).toMatchObject({ refreshed: 1, unreadable: 0 })
  const importedV = store.latestVerdict('DEMO-51')!
  expect(importedV.comments_read).toHaveLength(1)
  seedAutomaticResult(store, packet(), importedV, 'Timer', 'All rows are visible.')
  expect((await queue()).cards[0]?.eligible).toBe(true)
  comments[0]!.created_at = later
  await copy()
  store.db.exec('DELETE FROM verdicts')
  await importVerdicts(root, store)
  expect(store.latestVerdict('DEMO-51')?.comments_read).toEqual([])
})

it('keeps an earlier acceptance on its stored packet version', async () => {
  const { root, store, record, packet, queue } = await setup()
  const { opened_evidence, comments_read: _read, ...result } = positive(packet())
  const verdict = { schema: INSPECTOR_VERDICT_SCHEMA, card_key: 'DEMO-51', ...result, proposed_verb: 'Accept Final', proposed_next_status: 'Done',
    short_reason: 'All rows.', exact_consequence: 'Done.', proof_links: [], falsifying_tests: [], effort_saved_estimate: 'None',
    exception_record: { needed: false, key_question: null, proposed_next_action: null }, model: 'sample', sandbox: 'read-only' }
  await mkdir(join(root, 'cards'))
  await writeFile(join(root, 'cards', 'DEMO-51.json'), JSON.stringify({ ...record, attachments: [], opened_evidence }))
  await writeFile(join(root, 'results.jsonl'), JSON.stringify({ ...verdict, verdict, build_revision: packet().build.revision }))
  const earlierPkt = packet()
  seedAutomaticResult(store, { ...earlierPkt, packet_version: 'pkt-earlier' }, { ...positive(earlierPkt), packet_version: 'pkt-earlier' }, 'Timer', 'All rows are visible.')
  expect((await queue()).cards).toEqual([])
  expect(await importVerdicts(root, store)).toEqual({ imported: 0, refreshed: 0, unchanged: 1, unreadable: 0 })
  expect((await queue()).cards).toEqual([])
  expect(store.db.prepare('SELECT packet_version FROM verdicts').all()).toEqual([{ packet_version: 'pkt-earlier' }])
  expect(await importVerdicts(root, store)).toMatchObject({ refreshed: 0, unchanged: 1 })
  // A result made later on the page itself stays.
  store.saveVerdict('DEMO-51', { ...positive(packet()), logged_at: later, short_reason: 'Made on the page.' })
  expect(await importVerdicts(root, store)).toMatchObject({ refreshed: 0, unchanged: 1 })
  expect(store.latestVerdict('DEMO-51')?.short_reason).toBe('Made on the page.')
})

it('reports a queue as incomplete when its order shifts between pages', async () => {
  const { store, record, remote, queue } = await setup()
  const ids = Array.from({ length: 150 }, (_, index) => String(index + 1))
  store.db.exec('BEGIN')
  for (const id of ids) {
    const pkt = packetFromCopy({ ...record, card: { ...record.card as object, id, key: 'DEMO-' + id }, attachments: [] })
    seedAutomaticResult(store, pkt, positive(pkt), 'Timer', 'All rows are visible.')
  }
  store.db.exec('COMMIT')
  remote.total = 150
  remote.pages = offset => offset ? ['150', ...ids].slice(100, 150) : ids.slice(0, 100)
  const answer = await queue()
  expect(new Set(answer.cards.map(row => row.card_key)).size).toBe(answer.cards.length)
  expect(answer.coverage).toMatchObject({ complete: false, expected: 150, read: 149 })
})

it('reads a card again after its attachments could not be read', async () => {
  const { store, remote, queue, packet } = await setup()
  const p = packet()
  seedAutomaticResult(store, p, positive(p), 'Timer', 'All rows are visible.')
  remote.attachmentsFail = true
  expect((await queue()).cards).toEqual([])
  remote.attachmentsFail = false
  expect((await queue()).cards[0]).toMatchObject({ verdict_currency: 'current', bucket: 'recommended' })
  expect((await queue()).cards[0]?.bucket).toBe('recommended')
  expect(remote.packetReads).toBe(2)
})

it('follows a blocker on another card although this card was not edited', async () => {
  const { card, queue, store, packet } = await setup()
  const p = packet()
  seedAutomaticResult(store, p, positive(p), 'Timer', 'All rows are visible.')
  card.blocker = { type: 'Work' }
  card.prerequisite = { state: 'waiting' }
  expect((await queue()).cards).toEqual([])
  card.prerequisite = { state: 'satisfied' }
  expect((await queue()).cards[0]?.hold).toBeNull()
  card.prerequisite = { state: 'waiting' }
  expect((await queue()).cards).toEqual([])
})

it('links opened files through TinSnips and keeps the internal address out of the answer', async () => {
  const { store, source, packet } = await setup()
  const p = packet()
  const verdict = positive(p)
  const url = 'http://backend.invalid:5273/api/reconciliation/attachments?card_id=jira%3A51&attachment_id=4'
  verdict.opened_evidence[0]!.source.url = url
  verdict.opened_evidence[0]!.media = [{ kind: 'text_attachment', url, caption: 'Log' }]
  seedAutomaticResult(store, p, { ...verdict, proof_links: [{ label: 'Log', url, kind: 'attachment' },
    { label: 'Log', url: new URL(url).pathname + new URL(url).search, kind: 'attachment' }] }, 'Timer', 'All rows are visible.')
  const answer = (await buildCardAnswer({ source, store, liveActions: false, cardKey: 'DEMO-51', snapshotId: 's', intakeEnabled: true })).answer
  expect(JSON.stringify(answer)).not.toMatch(/backend\.invalid|api\/reconciliation/)
  expect(answer.packet.evidence.find(item => item.evidence_id === 'opened')?.media[0]?.url).toBe('/api/tinsnips/media/DEMO-51/4')
})

it('keeps every unresolved hold even when its comment is not proof', async () => {
  const { source, store, comments, packet } = await setup()
  comments.push({ id: '2', created_at: checked, body: 'Blocked by DEMO-91.' },
    { id: '3', created_at: later, body: 'Blocked by DEMO-92.' },
    { id: '4', created_at: later, body: 'DEMO-92 is unblocked.' })
  const p = packet()
  seedAutomaticResult(store, p, { ...positive(p), logged_at: later }, 'Timer', 'All rows are visible.')
  const card = async () => (await buildCardAnswer({ source, store, liveActions: false, cardKey: 'DEMO-51', snapshotId: 's', intakeEnabled: true })).answer
  expect((await card()).hold?.text).toBe('Blocked by DEMO-91.')
  comments.push({ id: '5', created_at: later, body: 'DEMO-91 is unblocked.' })
  expect((await card()).hold).toBeNull()
})
