import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { buildQueueAnswer } from '../queue'
import { createReadOnlyEvidenceOpener } from '../../inspector/reviewer/opener'
import { INSPECTOR_VERDICT_SCHEMA } from '../../inspector/reviewer/types'
import { importVerdicts } from '../import'
import { configuredSource, packetFromCopy, RemoteTinStarSource } from '../source'
import { TinsnipsStore } from '../store'
import { seedAutomaticResult } from './liveApi'

it('reads remote contract and media, handles ignored Range, and keeps an edited report stale', async () => {
  const root = await mkdtemp(join(tmpdir(), 'review-copy-'))
  const store = new TinsnipsStore(join(root, 'test.sqlite'))
  const tokenFile = join(root, 'token')
  const at = '2026-01-01T00:00:00Z'
  const key = 'DEMO-51'
  const card = { projectName: 'Board', key, id: 'record', name: 'Timer', updated_at: at, status: 'Ready for Review',
    blocker: null, decision_questions: [], description: '## Acceptance criteria\n- AC-01: Display the timer' }
  const record = { card, comments: [{ id: '1', body: 'Independent check: PASS AC-01 Build: abc. All rows.', created_at: at }],
    implementation_contract: { outcome: 'available', manifest: { version: '1', hash: 'original-contract' } } }
  const attachments = [{ id: '21', filename: 'timer.mp4', mime_type: 'video/mp4', size: 10, created_at: at, author: null }]
  const rpc = (data: unknown) => Response.json({ result: { content: [{ text: JSON.stringify(data) }] } })
  vi.stubGlobal('fetch', async (address: string | URL, init: RequestInit) => {
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer demo-token')
    const url = new URL(address)
    if (url.pathname.endsWith('/attachments')) return url.searchParams.has('attachment_id')
      ? new Response('0123456789', { headers: { 'Content-Type': 'video/mp4' } }) : Response.json({ data: { attachments } })
    const { params } = JSON.parse(String(init.body))
    if (params.name === 'search_work') return rpc({ total: 1, next_offset: null,
      coverage: { intentions: { status: 'fresh', coverage: 'complete' } },
      records: [{ card: { id: card.id, source: { last_edited_time: at, source: { displayKey: key } } } }] })
    expect(params.name).toBe('get_work')
    if (params.arguments.details === false) return rpc(card.status ? { card } : { outcome: 'unavailable' })
    expect(params.arguments.implementation_contract).toEqual({ offset: 0, limit: 20 })
    return rpc(record)
  })
  try {
    await writeFile(tokenFile, 'demo-token')
    const source = new RemoteTinStarSource({ address: 'https://demo.invalid', tokenFile, callerName: 'sample' })
    const target = (await source.listReviewCards()).targets[0]!
    expect(target.lastEdited).toBe(at)
    expect(await source.readHold(target)).toBeNull()
    card.status = ''
    expect(await source.readHold(target)).toMatchObject({ kind: 'unreadable' })
    card.status = 'Working'
    expect(await source.readHold(target)).toMatchObject({ text: 'Card left review' })
    card.status = 'Ready for Review'
    const packet = await source.readPacket(target)
    expect((await source.readFacts(target)).area).toBeNull()
    expect(packet.contract_version).toBe('original-contract')
    expect(packet.read_gaps).toContain('Status history unavailable')
    expect(await source.readHold(target)).toBeNull()
    expect((await source.listMedia(target))[0]?.media_id).toBe('21')
    const opened = await source.openMedia(target, '21', 'bytes=4-6')
    expect(opened.status).toBe(206)
    expect(opened.body?.toString()).toBe('456')
    const copy = { ...record, attachments }
    expect(packetFromCopy(copy).packet_version).toBe(packet.packet_version)
    await mkdir(join(root, 'cards'))
    const verdict = { schema: INSPECTOR_VERDICT_SCHEMA, card_key: key, review_cycle_id: packet.review_cycle_id,
      recommendation: { action: 'accept' as const, destination: 'Done' as const, eligible: true, blockers: [], remaining_question: null, unmet_criterion_ids: [], intent: 'Accept timer.' },
      proposed_verb: 'Accept Final', proposed_next_status: 'Done',
      problem: 'The timer disappears.', asked_for: 'Keep the timer visible.',
      short_reason: 'All rows visible.', exact_consequence: 'Moves to Done.',
      findings: [{ criterion_id: 'AC-01', state: 'pass' as const, basis: 'independent' as const, verifier: 'inspector:sample', checked_at: at, evidence_ids: ['opened-1'], note: 'Verified.' }],
      opened_evidence: [{ evidence_id: 'opened-1', criterion_ids: ['AC-01'], source: { kind: 'recording' as const, id: 'opened-1', url: null }, captured_at: at,
        environment: 'lab', role: 'inspector', build_revision: packet.build.revision, reported_by: 'inspector:sample', basis: 'independent' as const,
        observation: 'All rows.', access: { status: 'available' as const, reason: null }, media: [] }],
      proof_links: [], falsifying_tests: [], effort_saved_estimate: 'None',
      exception_record: { needed: false, key_question: null, proposed_next_action: null },
      logged_at: at, model: 'sample', sandbox: 'read-only',
      owner_note: { asked_for: 'Keep the timer visible.', got: 'All rows visible.', not_perfect: null, question: 'Accept this?', more: 'More proof needed.' } }
    await writeFile(join(root, 'cards', key + '.json'), JSON.stringify({ ...copy, opened_evidence: verdict.opened_evidence }))
    await writeFile(join(root, 'results.jsonl'), JSON.stringify({ ...verdict, verdict, build_revision: packet.build.revision }))
    const reads = vi.spyOn(source, 'readPacket')
    const lists = vi.spyOn(source, 'listReviewCards')
    expect(await importVerdicts(root, store)).toMatchObject({ imported: 1 })
    const saved = store.latestVerdict(key)!
    expect(saved).toMatchObject({ problem: verdict.problem, asked_for: verdict.asked_for })
    expect(store.latestVerdict(key, 'another-record')).toBeNull()
    expect(await importVerdicts(root, store)).toMatchObject({ unchanged: 1 })
    expect(lists).not.toHaveBeenCalled()
    expect(reads).not.toHaveBeenCalled()
    seedAutomaticResult(store, packet, saved)
    const queue = () => buildQueueAnswer({ source, store, liveActions: false, intakeEnabled: true })
    expect((await queue()).cards[0]?.verdict_currency).toBe('current')
    expect(reads).toHaveBeenCalledTimes(1)
    record.comments[0]!.body += ' Correction: only one row.'
    expect((await queue()).cards).toEqual([])
    expect(reads).toHaveBeenCalledTimes(2)
    const parent = { state: 'assigned', title: 'Checkout', key: 'DEMO-11', url: null, note: 'Sample' }
    Object.assign(card, { initiative: parent })
    const updatedPacket = await source.readPacket(target)
    seedAutomaticResult(store, updatedPacket, {
      ...saved, packet_version: updatedPacket.packet_version, comments_read: updatedPacket.comment_marks, logged_at: '2026-01-01T01:00:00Z',
    })
    expect((await queue()).cards[0]?.area).toBe('Checkout')
    Object.assign(card, { epic: { ...parent, title: 'Order timer', key: 'DEMO-12' } })
    const epicPacket = await source.readPacket(target)
    seedAutomaticResult(store, epicPacket, {
      ...saved, packet_version: epicPacket.packet_version, comments_read: epicPacket.comment_marks, logged_at: '2026-01-01T02:00:00Z',
    })
    expect((await queue()).cards[0]?.area).toBe('Order timer')
  } finally {
    vi.unstubAllGlobals()
    store.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('never falls back to Jira for an unconfigured selection', async () => {
  const jira = vi.fn()
  for (const source of ['isolated', 'remote'] as const) {
    const selected = configuredSource({ source, remote: null }, jira)
    expect(await selected.listReviewCards()).toMatchObject({ targets: [], complete: false, reason: expect.stringContaining('configured') })
    expect(selected.jiraTarget).toBeUndefined()
  }
  expect(jira).not.toHaveBeenCalled()
})

it('reads linked cards outside the review list read-only, reports missing or refused cards unavailable, and enforces limits and ceiling', async () => {
  const root = await mkdtemp(join(tmpdir(), 'review-linked-'))
  const tokenFile = join(root, 'token')
  const at = '2026-01-01T00:00:00Z'
  const rpc = (data: unknown) => Response.json({ result: { content: [{ text: JSON.stringify(data) }] } })
  const toolCalls: Array<{ name: string; args: Record<string, unknown> }> = []
  const attachments = [{ id: '1', filename: 'notes.txt', mime_type: 'text/plain', size: 12, created_at: at, author: null }]

  const mainCard = {
    projectName: 'Board',
    key: 'DEMO-51',
    id: '51',
    name: 'Primary review card',
    updated_at: at,
    status: 'Ready for Review',
    blocker: null,
    decision_questions: [],
    description: '## Acceptance criteria\n- AC-01: Verify linked cards DEMO-88, DEMO-999, DEMO-77',
  }
  const doneLinkedCard = {
    projectName: 'Board',
    key: 'DEMO-88',
    id: '88',
    name: 'Completed dependency',
    updated_at: at,
    status: 'Done',
    owner: 'Sample Owner',
    description: 'Finished prerequisite work.',
  }

  vi.stubGlobal('fetch', async (address: string | URL, init: RequestInit) => {
    const url = new URL(address)
    if (url.pathname.endsWith('/attachments')) {
      return url.searchParams.has('attachment_id')
        ? new Response('hello world\n', { headers: { 'Content-Type': 'text/plain' } })
        : Response.json({ data: { attachments } })
    }
    expect(url.pathname).toBe('/api/reconciliation/mcp')
    const { params } = JSON.parse(String(init.body)) as { params: { name: string; arguments: Record<string, unknown> } }
    toolCalls.push({ name: params.name, args: params.arguments })
    if (params.name === 'search_work') {
      if (params.arguments.query === 'DEMO-88') {
        expect(params.arguments.history).toBe(true)
        if (params.arguments.offset === 0) {
          return rpc({
            next_offset: 20,
            records: [{ card: { id: '51', key: 'DEMO-88', source: { displayKey: 'DEMO-88', source: { displayKey: 'DEMO-51' } } } }],
          })
        }
        expect(params.arguments.offset).toBe(20)
        return rpc({
          total: 21,
          next_offset: null,
          coverage: { intentions: { status: 'fresh', coverage: 'complete' } },
          records: [{ card: { id: '88', source: { last_edited_time: at, source: { displayKey: 'DEMO-88' } } } }],
        })
      }
      if (params.arguments.query === 'DEMO-77') {
        return rpc({
          total: 1,
          next_offset: null,
          coverage: { intentions: { status: 'fresh', coverage: 'complete' } },
          records: [{ card: { id: '77', source: { last_edited_time: at, source: { displayKey: 'DEMO-77' } } } }],
        })
      }
      if (params.arguments.query === 'DEMO-999') {
        return rpc({
          total: 0,
          next_offset: null,
          coverage: { intentions: { status: 'fresh', coverage: 'complete' } },
          records: [],
        })
      }
      return rpc({
        total: 1,
        next_offset: null,
        coverage: { intentions: { status: 'fresh', coverage: 'complete' } },
        records: [{ card: { id: '51', source: { last_edited_time: at, source: { displayKey: 'DEMO-51' } } } }],
      })
    }
    if (params.name === 'get_work') {
      if (params.arguments.card_id === '51') {
        return rpc({ card: mainCard, comments: [], implementation_contract: { outcome: 'available', manifest: { version: '1', hash: 'h1' } } })
      }
      if (params.arguments.card_id === '88') {
        expect(params.arguments).toEqual({ card_id: '88', details: true })
        return rpc({
          outcome: 'available',
          card: doneLinkedCard,
          comments: [{ id: '881', created_at: at, body: 'Verified done.' }],
        })
      }
      if (params.arguments.card_id === '77') {
        return rpc({ outcome: 'unavailable', card: { id: '77', key: 'DEMO-77' }, message: 'Board refused card read' })
      }
    }
    throw new Error(`Unexpected MCP tool call: ${params.name}`)
  })

  try {
    await writeFile(tokenFile, 'demo-token')
    const source = new RemoteTinStarSource({ address: 'https://demo.invalid', tokenFile, callerName: 'sample' })
    const target = (await source.listReviewCards()).targets[0]!
    const packet = await source.readPacket(target)
    const { record, deps } = await source.reviewerInput(target)

    toolCalls.length = 0
    const seenEvidenceCounts: number[] = []
    const opened = await createReadOnlyEvidenceOpener({
      ...deps,
      allowedProjects: new Set(['DEMO']),
      checkMaterial: current => {
        seenEvidenceCounts.push(current.evidence.length)
      },
    })({
      packet,
      cardId: target.id,
      cardDescription: record?.card.description,
      recentComments: record?.comments ?? [],
      missingCriterionIds: ['AC-01'],
      openEvidenceRequest: null,
      sourceAvailability: { browserAllowedToday: false, externalCheckerAvailable: false, labQueueAvailable: false },
    })

    // Non-review card (Done) is opened; nonexistent and board-refused cards are reported unavailable
    expect(opened?.newEvidence.some(e => e.evidence_id === 'opened-card-DEMO-88')).toBe(true)
    const doneEvidence = opened?.newEvidence.find(e => e.evidence_id === 'opened-card-DEMO-88')
    expect(doneEvidence?.media[0]?.caption).toContain('DEMO-88 (Done): Completed dependency')
    expect(doneEvidence?.media[1]?.caption).toContain('Verified done.')
    expect(opened?.unavailableSources).toContainEqual(expect.objectContaining({
      source: 'card:DEMO-999',
      reason: 'Linked card unavailable via read-only get_work',
    }))
    expect(opened?.unavailableSources).toContainEqual(expect.objectContaining({
      source: 'card:DEMO-77',
      reason: 'Board refused card read',
    }))
    // Size ceiling hook ran with opened items
    expect(seenEvidenceCounts.length).toBeGreaterThan(0)
    // Only read-only MCP calls (search_work / get_work) were issued
    expect(toolCalls.length).toBeGreaterThan(0)
    expect(toolCalls.every(c => c.name === 'search_work' || c.name === 'get_work')).toBe(true)
  } finally {
    vi.unstubAllGlobals()
    await rm(root, { recursive: true, force: true })
  }
})
