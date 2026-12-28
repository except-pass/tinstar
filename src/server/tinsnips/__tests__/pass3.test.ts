import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import ffmpegStatic from 'ffmpeg-static'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ReviewPacket, ReviewerVerdictRef } from '../../../shared/reviewPacket'
import type { TinsnipsQueueAnswer } from '../../../shared/tinsnipsApi'
import { loadTinsnipsConfigSync } from '../config'
import { evaluateBulkRule } from '../bulkRule'
import { IntakeWorker } from '../intake'
import { MemoryCardSource, type CardSource } from '../source'
import { TinsnipsStore, intakeVersionKey } from '../store'
import { TinsnipsApi } from '../api'
import { buildReviewerPrompt, runStructuredModelCommand, type ModelVerdictDraftInput } from '../../inspector/reviewer/runner'
import { openSecondLookProof, runSecondLook, type SecondLookResult } from '../secondLook'
import type { JiraWork } from '../../reconciliation/jiraWork'

const tempDirs: string[] = []
function makeRoot(config?: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), 'tinsnips-pass3-'))
  tempDirs.push(dir)
  if (config) {
    writeFileSync(join(dir, 'config.json'), JSON.stringify(config, null, 2), 'utf8')
  }
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makePacket(overrides: Partial<ReviewPacket> = {}): ReviewPacket {
  return {
    schema: 'tinstar.review-packet.v1',
    card_key: 'DEMO-301',
    card_title: 'Keep user sort order on reload',
    review_cycle_id: 'rc-301-1',
    contract_version: null,
    build: { kind: 'app', revision: 'rev-301', url: null },
    packet_version: 'pkt-301-1',
    assembled_at: '2026-12-26T10:00:00Z',
    import_kind: 'live',
    related_cards: [],
    plan: [
      {
        criterion_id: 'AC-01',
        source_kind: 'listed' as const,
        outcome: { given: 'List sorted', when: 'Reload page', expect: 'Sort order persists', fails_if: 'Resets' },
        method: 'independent_check',
        setup: { environment: 'isolated', role: 'inspector', data: 'sample', equipment: 'read-only', steps: ['Reload'] },
        proof_required: 'Screenshot after reload',
        reviewer: 'inspector:gpt-6.3-astra',
        owner_reserved: null,
        release_checks: [],
      },
    ],
    evidence: [
      {
        evidence_id: 'ev-1',
        criterion_ids: ['AC-01'],
        role: 'inspector',
        environment: 'isolated',
        reported_by: 'inspector:gpt-6.3-astra',
        captured_at: '2026-12-26T10:05:00Z',
        build_revision: 'rev-301',
        source: { kind: 'jira_attachment', id: 'att-1', url: null },
        access: { status: 'available', reason: null },
        media: [{ kind: 'image', url: 'https://example.invalid/att-1.png', caption: 'sorted-after-reload.png' }],
      },
    ],
    findings: [
      {
        criterion_id: 'AC-01',
        state: 'pass',
        basis: 'independent',
        verifier: 'inspector:gpt-6.3-astra',
        checked_at: '2026-12-26T10:06:00Z',
        evidence_ids: ['ev-1'],
        note: 'Verified sort persists.',
      },
    ],
    recommendation: {
      action: 'accept',
      destination: 'Done',
      eligible: true,
      blockers: [],
      remaining_question: null,
      intent: 'The chosen sort order now stays after reloading.',
      unmet_criterion_ids: [],
    },
    tin_snip: null,
    owner_choice: null,
    playback_position_s: 0,
    evidence_requests: [],
    comment_marks: [{ id: 'c1', at: '2026-12-26T09:00:00Z', hash: 'h1' }],
    coverage_notes: { comments_complete: true, attachments_status: 'available' },
    ...overrides,
  }
}

function makeVerdict(packet: ReviewPacket, overrides: Partial<ReviewerVerdictRef & Record<string, unknown>> = {}): ReviewerVerdictRef {
  return {
    schema: 'tinstar.inspector-verdict.v1',
    plan: packet.plan,
    card_key: packet.card_key,
    review_cycle_id: packet.review_cycle_id,
    packet_version: packet.packet_version,
    text_version: packet.card_title,
    comments_read: packet.comment_marks,
    recommendation: packet.recommendation,
    findings: packet.findings,
    doubt: false,
    open_question: null,
    topic: 'Queue sorting',
    line: 'Sort order now stays saved after reloading the list.',
    card_kind: 'simple',
    logged_at: '2026-12-26T10:10:00Z',
    model: 'gpt-6.3-astra',
    sandbox: 'read-only',
    ...overrides,
  } as ReviewerVerdictRef
}

function makeSecondLook(packet: ReviewPacket, verdict: ReviewerVerdictRef, overrides: Partial<SecondLookResult> = {}): SecondLookResult {
  return {
    criteria: packet.plan.map(item => ({ criterion_id: item.criterion_id, confirmed: true, note: 'Directly shown in ev-1.' })),
    line_supported: true,
    line_concern: null,
    concerns: [],
    summary: 'All criteria confirmed by independent second look.',
    card_key: packet.card_key,
    review_cycle_id: packet.review_cycle_id,
    packet_version: packet.packet_version,
    verdict_logged_at: verdict.logged_at,
    checked_at: '2026-12-26T10:11:00Z',
    model: 'gpt-6.3-astra',
    sandbox: 'read-only',
    tokens: { input: 200, output: 80, total: 280 },
    ...overrides,
  }
}

function invokeApi(api: TinsnipsApi, method: string, path: string, body?: unknown) {
  const payload = body === undefined ? '' : JSON.stringify(body)
  const req = Readable.from(payload ? [Buffer.from(payload)] : []) as unknown as IncomingMessage
  ;(req as unknown as { socket: { remoteAddress: string } }).socket = { remoteAddress: '127.0.0.1' }
  req.method = method
  req.url = path
  req.headers = {
    'x-tinstar-ui': '1',
    'tailscale-user-login': 'owner@example.ts.net',
    'x-forwarded-for': '192.0.2.10',
  }
  return new Promise<{ status: number; json: Record<string, unknown> }>((resolve, reject) => {
    let status = 200
    let chunks = ''
    const res = {
      destroyed: false,
      writeHead(code: number) { status = code; return res },
      setHeader() { return res },
      end(data?: string | Buffer) {
        if (data) chunks += String(data)
        try {
          resolve({ status, json: chunks ? JSON.parse(chunks) as Record<string, unknown> : {} })
        } catch (err) {
          reject(err)
        }
      },
      on() { return res },
      off() { return res },
    } as unknown as ServerResponse
    void api.handle(req, res).catch(reject)
  })
}

function fakeTargetWork(): JiraWork {
  return {
    get: async () => ({ outcome: 'unavailable', card: null, error: 'none' }),
    listAttachments: async () => [],
    statusHistory: async () => null,
    transition: async (w: { verb: string }) => ({
      outcome: 'saved',
      card: { key: 'DEMO-301', name: 'Keep user sort order', status: w.verb === 'Accept Final' ? 'Done' : 'Waiting for Prod Release' } as unknown as Record<string, unknown>,
      receiptId: 'rec-1',
    }),
    repairTransitionAudit: async () => ({ outcome: 'not-saved', message: 'not needed' }),
  } as unknown as JiraWork
}

describe('Pass 3 (AC-03) automatic intake, second look, bulk rule, and follow-up list', () => {
  it('enforces every condition of evaluateBulkRule consistently', () => {
    const packet = makePacket()
    const verdict = makeVerdict(packet)
    const secondLook = makeSecondLook(packet, verdict)

    expect(evaluateBulkRule({
      packet, readStatus: 'found', readComplete: true, hold: null, verdict, secondLook, skip: null, snipState: null,
    })).toMatchObject({ bucket: 'bulk', eligible: true, destination: 'Done', topic: 'Queue sorting' })

    // Second look disagreement -> follow_up
    expect(evaluateBulkRule({
      packet,
      readStatus: 'found',
      readComplete: true,
      hold: null,
      verdict,
      secondLook: makeSecondLook(packet, verdict, { criteria: [{ criterion_id: 'AC-01', confirmed: false, note: 'Screenshot only shows page load.' }] }),
      skip: null,
      snipState: null,
    })).toMatchObject({ bucket: 'follow_up', eligible: false, followUp: { kind: 'disagreement' } })

    expect(evaluateBulkRule({
      packet,
      readStatus: 'found',
      readComplete: true,
      hold: null,
      verdict,
      secondLook: makeSecondLook(packet, verdict, { concerns: ['Edge case for empty sort was not checked.'] }),
      skip: null,
      snipState: null,
    })).toMatchObject({ bucket: 'individual', eligible: false, secondLookRemark: 'Edge case for empty sort was not checked.' })
    expect(evaluateBulkRule({
      packet,
      readStatus: 'found',
      readComplete: true,
      hold: null,
      verdict,
      secondLook: makeSecondLook(packet, verdict, { line_supported: false, line_concern: 'Summary claims more than proof shows.' }),
      skip: null,
      snipState: null,
    })).toMatchObject({ bucket: 'individual', eligible: false, secondLookRemark: 'Summary claims more than proof shows.' })

    // Blocker hold -> follow_up; decision hold -> individual; never Bulk
    expect(evaluateBulkRule({
      packet, readStatus: 'found', readComplete: true, hold: { kind: 'blocker', text: 'Waiting on dependency' }, verdict, secondLook, skip: null, snipState: null,
    })).toMatchObject({ bucket: 'follow_up', eligible: false, followUp: { kind: 'hold' } })
    expect(evaluateBulkRule({
      packet, readStatus: 'found', readComplete: true, hold: { kind: 'decision', text: 'Keep old sort default?' }, verdict, secondLook, skip: null, snipState: null,
    })).toMatchObject({ bucket: 'individual', eligible: false })

    // Owner question -> individual; visual or hard card -> individual
    const ownerPacket = makePacket({
      recommendation: { action: 'needs_owner', destination: 'Done', eligible: false, blockers: [], remaining_question: 'Allow empty sort?', intent: 'Needs choice', unmet_criterion_ids: [] },
    })
    const ownerVerdict = makeVerdict(ownerPacket, { open_question: 'Allow empty sort?' })
    expect(evaluateBulkRule({
      packet: ownerPacket, readStatus: 'found', readComplete: true, hold: null, verdict: ownerVerdict, secondLook: makeSecondLook(ownerPacket, ownerVerdict), skip: null, snipState: null,
    })).toMatchObject({ bucket: 'individual', eligible: false, ownerQuestion: 'Allow empty sort?' })
    expect(evaluateBulkRule({
      packet, readStatus: 'found', readComplete: true, hold: null, verdict: makeVerdict(packet, { card_kind: 'visual' }), secondLook, skip: null, snipState: null,
    })).toMatchObject({ bucket: 'individual', eligible: false })

    // Missing proof / fault / unreadable file / comments cut -> follow_up
    const gatherPacket = makePacket({
      recommendation: { action: 'gathering', destination: null, eligible: false, blockers: ['No log uploaded.'], remaining_question: null, intent: 'Need log.', unmet_criterion_ids: ['AC-01'] },
      findings: [{ criterion_id: 'AC-01', state: 'missing', basis: 'reported', verifier: null, checked_at: null, evidence_ids: [], note: 'Missing.' }],
    })
    const gatherVerdict = makeVerdict(gatherPacket)
    expect(evaluateBulkRule({
      packet: gatherPacket, readStatus: 'found', readComplete: true, hold: null, verdict: gatherVerdict, secondLook: makeSecondLook(gatherPacket, gatherVerdict), skip: null, snipState: null,
    })).toMatchObject({ bucket: 'follow_up', eligible: false, followUp: { kind: 'missing_proof' } })

    const faultPacket = makePacket({
      recommendation: { action: 'return', destination: 'Queued', eligible: false, blockers: ['Broken button on mobile.'], remaining_question: null, intent: 'Broken', unmet_criterion_ids: ['AC-01'] },
      findings: [{ criterion_id: 'AC-01', state: 'fail', basis: 'independent', verifier: 'inspector:gpt-6.3-astra', checked_at: '2026-12-26T10:06:00Z', evidence_ids: ['ev-1'], note: 'Fails' }],
    })
    const faultVerdict = makeVerdict(faultPacket)
    expect(evaluateBulkRule({
      packet: faultPacket, readStatus: 'found', readComplete: true, hold: null, verdict: faultVerdict, secondLook: makeSecondLook(faultPacket, faultVerdict), skip: null, snipState: null,
    })).toMatchObject({ bucket: 'follow_up', eligible: false, followUp: { kind: 'fault' } })

    const badFilePacket = makePacket({
      evidence: [{ ...makePacket().evidence[0]!, access: { status: 'inaccessible', reason: '403' } }],
    })
    expect(evaluateBulkRule({
      packet: badFilePacket, readStatus: 'found', readComplete: false, hold: null, verdict: makeVerdict(badFilePacket), secondLook, skip: null, snipState: null,
    })).toMatchObject({ bucket: 'follow_up', eligible: false, followUp: { kind: 'unreadable' } })

    const cutPacket = makePacket({ coverage_notes: { comments_complete: false, attachments_status: 'available' } })
    expect(evaluateBulkRule({
      packet: cutPacket, readStatus: 'found', readComplete: true, hold: null, verdict: makeVerdict(cutPacket), secondLook, skip: null, snipState: null,
    })).toMatchObject({ bucket: 'follow_up', eligible: false, followUp: { kind: 'comments_cut' } })

    // Skipped, Make Snip, and In Work
    expect(evaluateBulkRule({
      packet, readStatus: 'found', readComplete: true, hold: null, verdict, secondLook, skip: { scope: 'live', card_key: packet.card_key, path: 'later', operation_id: 'op-skip', review_cycle_id: packet.review_cycle_id, packet_version: packet.packet_version, comment_marks: packet.comment_marks, reason: null, request_text: null }, snipState: null,
    })).toMatchObject({ bucket: 'skipped', eligible: false })
    expect(evaluateBulkRule({
      packet, readStatus: 'found', readComplete: true, hold: null, verdict, secondLook, skip: null, snipState: 'preparing',
    })).toMatchObject({ bucket: 'preparing', eligible: false })
    expect(evaluateBulkRule({
      packet, readStatus: 'found', readComplete: true, hold: null, verdict, secondLook, skip: null, snipState: 'ready',
    })).toMatchObject({ bucket: 'individual', eligible: false })
    expect(evaluateBulkRule({
      packet: null, readStatus: 'found', readComplete: false, hold: null, verdict: null, secondLook: null, skip: null, snipState: null, inWork: true,
    })).toMatchObject({ bucket: 'in_work', eligible: false })
  })

  it('keeps intake off by default in config and supports stand-in command + token recording', async () => {
    const dir = makeRoot({ tinsnips: { liveActions: true } })
    expect(loadTinsnipsConfigSync(dir).intake).toBe(false)

    const dirOn = makeRoot({ tinsnips: { intake: true, liveActions: true } })
    expect(loadTinsnipsConfigSync(dirOn).intake).toBe(true)

    const standInScript = join(dirOn, 'standin.mjs')
    writeFileSync(standInScript, `
      import { readFileSync, writeFileSync } from 'node:fs'
      const outPath = process.env.TINSNIPS_OUTPUT_PATH
      const kind = process.env.TINSNIPS_MODEL_KIND
      const forbidden = Object.keys(process.env).filter(k => /JIRA|NOTION|SLACK|ANTHROPIC/i.test(k))
      if (forbidden.length) throw new Error('Leaked credentials: ' + forbidden.join(','))
      const payload = kind === 'second_look'
        ? { criteria: [{ criterion_id: 'AC-01', confirmed: true, note: 'Checked stand-in' }], line_supported: true, line_concern: null, concerns: [], summary: 'Confirmed' }
        : { topic: 'Queue sorting', line: 'Sorted view keeps user choice.', card_kind: 'simple', falsifying_tests: [{ criterion_id: 'AC-01', hypothesis: 'Fails reload', check_attempted: 'Checked ev-1', result: 'confirmed_true', evidence_ids: ['ev-1'], note: 'Passed' }], findings: [{ criterion_id: 'AC-01', state: 'pass', basis: 'independent', evidence_ids: ['ev-1'], opened_proof: 'Screenshot', needs_browser: false, disclosed: 'none', waiver_source: null, follow_up_card: null, follow_up_status: null, remaining_gap: null, action_beyond_owner_words: null, owner_decision_ref: null, note: 'Confirmed' }], omitted_criteria_caught: [], omitted_sources: [], proposed_action: 'accept', doubt: false, question_for: null, question_kind: null, open_question: null, needs_release: false, short_reason: 'All good', exact_consequence: 'Moves to Done', key_question: null, proposed_next_action: null, playbook_refs_used: [], prompt_injection_detected: false, problem: null, asked_for: null }
      writeFileSync(outPath, JSON.stringify({ result: payload, tokens: { input: 321, output: 123, total: 444 } }))
    `, 'utf8')

    const res = await runStructuredModelCommand({
      command: `node ${JSON.stringify(standInScript)}`,
      model: 'gpt-6.3-astra',
      prompt: 'Check this card',
      schema: { type: 'object' },
      env: { PATH: process.env.PATH ?? '' },
      timeoutMs: 5000,
      kind: 'inspector',
      cardKey: 'DEMO-301',
    })
    expect(res.tokens).toEqual({ input: 321, output: 123, total: 444, measured: true })
    expect((res.output as ModelVerdictDraftInput).topic).toBe('Queue sorting')
  })

  it('processes arrivals without released.json/topics.json, deduplicates, retries 3 times, handles mid-run edits & restarts, and gates bulk acceptance', async () => {
    const dir = makeRoot({
      ask: { ownerLogins: ['owner@example.ts.net'] },
      tinsnips: { intake: true, liveActions: true, no_write_hosts: ['demo-computer'] },
    })

    const pkt1 = makePacket({ card_key: 'DEMO-301', review_cycle_id: 'rc-301-1', packet_version: 'pkt-301-1' })
    const pktFail = makePacket({ card_key: 'DEMO-302', review_cycle_id: 'rc-302-1', packet_version: 'pkt-302-1', card_title: 'Flaky card' })
    const pktEdited = makePacket({ card_key: 'DEMO-303', review_cycle_id: 'rc-303-1', packet_version: 'pkt-303-1', card_title: 'Edited mid-run v1' })
    const pktEditV2 = makePacket({ card_key: 'DEMO-303', review_cycle_id: 'rc-303-1', packet_version: 'pkt-303-2', card_title: 'Edited mid-run v2' })
    const pktConcern = makePacket({ card_key: 'DEMO-304', review_cycle_id: 'rc-304-1', packet_version: 'pkt-304-1', card_title: 'Concern card' })

    const entries = new Map<string, ReviewPacket>([
      ['DEMO-301', pkt1],
      ['DEMO-302', pktFail],
      ['DEMO-303', pktEdited],
      ['DEMO-304', pktConcern],
    ])
    const source = new MemoryCardSource('live', [...entries.values()], null)
    ;(source as unknown as { jiraTarget: JiraWork }).jiraTarget = fakeTargetWork()
    ;(source as unknown as { readFacts: CardSource['readFacts'] }).readFacts = async target => ({
      area: 'Review',
      card_url: `https://example.invalid/browse/${target.key}`,
      parent: null,
      has_blocker: false,
    })
    const syncEntries = () => {
      source.replace([...entries.values()])
    }

    const dbPath = join(dir, 'tinsnips', 'tinsnips.sqlite')
    const store1 = new TinsnipsStore(dbPath)
    let inspectorCalls = 0
    let failCount302 = 0
    const longLine = 'The selected order stays saved after reloading the list. '.repeat(15).trim()
    const seenTopicsPrompts: Array<string[] | undefined> = []

    const whois = async () => ({ Node: { ComputedName: 'demo-phone', Name: 'demo-phone.sample.example.' } })
    const apiWithIntake = new TinsnipsApi(source, new MemoryCardSource('isolated', []), store1, dir, new TinsnipsStore(join(dir, 'isolated.sqlite')), undefined, {
      whois,
      intake: {
        // Keep all three retries runnable in the same drain before waitForIdle resolves.
        retryDelaysMs: [0, 0, 0],
        runInspector: async (_src, _target, packet, opts) => {
          inspectorCalls++
          seenTopicsPrompts.push(opts?.existingTopics)
          if (packet.card_key === 'DEMO-302') {
            failCount302++
            throw new Error('network timeout during inspection')
          }
          if (packet.card_key === 'DEMO-303' && packet.packet_version === 'pkt-303-1') {
            entries.set('DEMO-303', pktEditV2)
            syncEntries()
          }
          return makeVerdict(packet, {
            topic: 'Queue sorting',
            line: longLine,
            tokens: { input: 100, output: 40, total: 140 },
          })
        },
        invokeSecondLook: async ({ cardKey }) => ({
          criteria: [{ criterion_id: 'AC-01', confirmed: true, note: 'Confirmed' }],
          line_supported: cardKey !== 'DEMO-304',
          line_concern: cardKey === 'DEMO-304' ? 'Summary claims more than proof shows.' : null,
          concerns: cardKey === 'DEMO-304' ? ['Missing error path check.'] : [],
          summary: cardKey === 'DEMO-304' ? 'Concern raised.' : 'Confirmed.',
        }),
      },
    })
    // Initial queue fetch triggers intake without released.json/topics.json, and shows no 'gathering' cards
    const q1 = await invokeApi(apiWithIntake, 'GET', '/api/tinsnips/queue?scope=live&wait=1')
    expect(q1.status).toBe(200)
    const q1Data = q1.json.data as TinsnipsQueueAnswer
    expect(q1Data.cards).toEqual([])
    expect(q1Data.counts.gathering).toBe(0)

    await apiWithIntake.intake!.waitForIdle()

    // DEMO-302 attempted 1 initial + 3 retries = 4 attempts, then moved to follow-up
    expect(failCount302).toBe(4)
    const followUpsRes = await invokeApi(apiWithIntake, 'GET', '/api/tinsnips/follow-ups')
    expect(followUpsRes.status).toBe(200)
    const followItems = (followUpsRes.json.data as { items: Array<{ card_key: string; kind: string }> }).items
    expect(followItems.map(i => `${i.card_key}:${i.kind}`).sort()).toEqual(['DEMO-302:run_failed'])

    // Queue shows ONLY DEMO-301 and DEMO-303 v2 in Bulk topic 'Queue sorting', NO released.json/topics.json needed
    const q2 = await invokeApi(apiWithIntake, 'GET', '/api/tinsnips/queue?scope=live&wait=1')
    const q2Data = q2.json.data as TinsnipsQueueAnswer
    expect(q2Data.topics?.map(t => t.name)).toEqual(['Queue sorting'])
    expect(q2Data.topics?.[0]?.cards.map(c => c.card_key).sort()).toEqual(['DEMO-301', 'DEMO-303'])
    expect(q2Data.topics?.[0]?.cards[0]?.line).toBe(longLine)
    expect(q2Data.cards.some(c => c.card_key === 'DEMO-302' || c.bucket === 'gathering')).toBe(false)

    expect(q2Data.cards.find(c => c.card_key === 'DEMO-304')).toMatchObject({ bucket: 'needs_input', eligible: false })

    // Duplicate queue read creates 0 new jobs
    const callsBeforeDup = inspectorCalls
    await invokeApi(apiWithIntake, 'GET', '/api/tinsnips/queue?scope=live&wait=1')
    await apiWithIntake.intake!.waitForIdle()
    expect(inspectorCalls).toBe(callsBeforeDup)

    // Existing topic names passed to Inspector
    expect(seenTopicsPrompts.some(list => list?.includes('Queue sorting'))).toBe(true)

    // Simulate crash/restart mid-run on DEMO-305 in SQLite and verify IntakeWorker resumes it
    const pktCrash = makePacket({ card_key: 'DEMO-305', review_cycle_id: 'rc-305-1', packet_version: 'pkt-305-1' })
    entries.set('DEMO-305', pktCrash)
    syncEntries()
    const crashVersionKey = intakeVersionKey(pktCrash)
    store1.enqueueIntakeJob({
      version_key: crashVersionKey,
      card_key: 'DEMO-305',
      review_cycle_id: pktCrash.review_cycle_id,
      packet_version: pktCrash.packet_version,
      text_version: pktCrash.card_title,
      comments_hash: 'h',
    })
    store1.markIntakeJobRunning(crashVersionKey)
    expect(store1.intakeJob(crashVersionKey)?.state).toBe('running')

    apiWithIntake.intake!.stop()
    await apiWithIntake.intake!.waitForIdle()
    store1.close()

    const store2 = new TinsnipsStore(dbPath)
    const dir2 = dir
    const apiRestarted = new TinsnipsApi(source, new MemoryCardSource('isolated', []), store2, dir2, new TinsnipsStore(join(dir, 'isolated2.sqlite')), undefined, {
      whois,
      intake: {
        retryDelaysMs: [15, 25, 35],
        runInspector: async (_src, _target, packet) => makeVerdict(packet, { topic: 'Queue sorting' }),
        invokeSecondLook: async () => ({
          criteria: [{ criterion_id: 'AC-01', confirmed: true, note: 'Confirmed after restart' }],
          line_supported: true,
          line_concern: null,
          concerns: [],
          summary: 'Confirmed.',
        }),
      },
    })
    await invokeApi(apiRestarted, 'GET', '/api/tinsnips/queue?scope=live&wait=1')
    await apiRestarted.intake!.waitForIdle()
    expect(store2.intakeJob(crashVersionKey)?.state).toBe('completed')

    vi.spyOn(store2, 'placedCardKeys').mockReturnValue([pkt1.card_key])
    // Live bulk acceptance works on intake-reviewed cards without released.json or topics.json!
    const q3 = (await invokeApi(apiRestarted, 'GET', '/api/tinsnips/queue?scope=live')).json.data as TinsnipsQueueAnswer
    const demo301 = q3.topics![0]!.cards.find(c => c.card_key === 'DEMO-301')!
    const sel = await invokeApi(apiRestarted, 'POST', '/api/tinsnips/selection', {
      scope: 'live',
      snapshot_id: q3.snapshot_id,
      operation_id: 'sel-301',
      purpose: 'topic',
      filter: null,
      items: [{
        card_key: demo301.card_key,
        packet_version: demo301.packet_version,
        text_version: demo301.text_version,
        result_version: demo301.result_version,
        comment_marks: demo301.comment_marks,
        verdict_at: demo301.verdict_at,
        question: demo301.owner_question ?? null,
      }],
    })
    expect(sel.status).toBe(200)
    const selectionId = (sel.json.data as { selection_id: string }).selection_id
    const approved = await invokeApi(apiRestarted, 'POST', '/api/tinsnips/approve', {
      scope: 'live',
      operation_id: 'op-approve-301',
      selection_id: selectionId,
      confirmed: true,
    })
    expect(approved.status).toBe(200)
    expect((approved.json.data as { items: Array<{ result: string }> }).items[0]?.result).toBe('accepted')

    apiRestarted.intake!.stop()
    await apiRestarted.intake!.waitForIdle()
    store2.close()
  }, 20_000)

  it('keeps prompt helper passing existingTopics cleanly', () => {
    const packet = makePacket()
    const prompt = buildReviewerPrompt({ packet, existingTopics: ['Queue sorting', 'Audio clips'] })
    expect(prompt).toContain('Queue sorting')
    expect(prompt).toContain('card_kind')
  })

  it('repair 1: opens text, picture, and unopened proof fresh for second look and refuses contradicting text or unopened proof', async () => {
    const dir = makeRoot()
    const pkt = makePacket({
      card_key: 'DEMO-101',
      evidence: [
        {
          evidence_id: 'ev-txt',
          criterion_ids: ['AC-01'],
          role: 'inspector',
          environment: 'isolated',
          reported_by: 'inspector:gpt-6.3-astra',
          captured_at: '2026-12-26T10:05:00Z',
          build_revision: 'rev-301',
          source: { kind: 'jira_attachment', id: 'att-txt', url: null },
          access: { status: 'available', reason: null },
          media: [{ kind: 'file', url: 'https://example.invalid/check.log', caption: 'check.log' }],
        },
        {
          evidence_id: 'ev-img',
          criterion_ids: ['AC-01'],
          role: 'inspector',
          environment: 'isolated',
          reported_by: 'inspector:gpt-6.3-astra',
          captured_at: '2026-12-26T10:05:00Z',
          build_revision: 'rev-301',
          source: { kind: 'jira_attachment', id: 'att-img', url: null },
          access: { status: 'available', reason: null },
          media: [{ kind: 'image', url: 'https://example.invalid/screen.png', caption: 'screen.png' }],
        },
      ],
    })
    const original = pkt.evidence[1]!
    pkt.evidence.push({ ...original, evidence_id: 'ev-old-img', build_revision: 'rev-300',
      source: { ...original.source, id: 'att-old' }, media: [{ kind: 'image', url: null, caption: 'old.png' }] })
    const source = new MemoryCardSource('live', [pkt])
    const tinyPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    )
    source.listMedia = async () => [
      { media_id: 'att-txt', card_key: 'DEMO-101', kind: 'attachment', filename: 'check.log', mime_type: 'text/plain', access: 'available', access_reason: null, poster_url: null, media_url: '/m/att-txt', duration_s: null, size_bytes: 48, captured_at: '2026-12-26T10:05:00Z', current: true },
      { media_id: 'att-old', card_key: 'DEMO-101', kind: 'attachment', filename: 'old.png', mime_type: 'image/png', access: 'available', access_reason: null, poster_url: null, media_url: '/m/att-old', duration_s: null, size_bytes: tinyPng.length, captured_at: '2026-12-26T09:05:00Z', current: false },
      { media_id: 'att-img', card_key: 'DEMO-101', kind: 'attachment', filename: 'screen.png', mime_type: 'image/png', access: 'available', access_reason: null, poster_url: null, media_url: '/m/att-img', duration_s: null, size_bytes: tinyPng.length, captured_at: '2026-12-26T10:05:00Z', current: true },
    ]
    source.openMedia = async (_t, id) => {
      if (id === 'att-txt') return { status: 200, headers: { 'content-type': 'text/plain' }, body: Buffer.from('FAIL: reload dropped sort order back to default'), closedReason: null }
      return { status: 200, headers: { 'content-type': 'image/png' }, body: tinyPng, closedReason: null }
    }

    const store = new TinsnipsStore(join(dir, 'tinsnips.sqlite'))
    let seenPrompt = ''
    let seenImageCount = 0
    const worker = new IntakeWorker(source, store, {
      root: dir,
      runInspector: async (_s, _t, p) => makeVerdict(p, {
        findings: [{ ...p.findings[0]!, evidence_ids: ['ev-txt', 'ev-img'] }],
      }),
      invokeSecondLook: async ({ prompt, images }) => {
        seenPrompt = prompt
        seenImageCount = images?.length ?? 0
        if (prompt.includes('FAIL: reload dropped sort order')) {
          return {
            criteria: [{ criterion_id: 'AC-01', confirmed: false, note: 'check.log shows FAIL: reload dropped sort order' }],
            line_supported: false,
            line_concern: 'Log proof contradicts the summary.',
            concerns: [],
            summary: 'Contradicted by log proof.',
          }
        }
        return { criteria: [{ criterion_id: 'AC-01', confirmed: true, note: 'ok' }], line_supported: true, line_concern: null, concerns: [], summary: 'ok' }
      },
    })
    worker.observeListed([{ id: 'p-101', key: 'DEMO-101', title: pkt.card_title }])
    await worker.waitForIdle()
    expect(seenPrompt).toContain('FAIL: reload dropped sort order back to default')
    expect(seenImageCount).toBe(1)
    expect(seenPrompt).toContain('Pictures or frames omitted: 1')
    expect(seenPrompt).not.toContain('old.png')
    expect(store.followUps().filter(f => !f.resolved_at).map(f => `${f.card_key}:${f.kind}`)).toEqual(['DEMO-101:disagreement'])
    worker.stop()
    store.close()

    // Unopened proof forces confirmed: false on the criterion citing that proof
    const dir2 = makeRoot()
    const pkt2 = makePacket({
      card_key: 'DEMO-102',
      evidence: [
        {
          evidence_id: 'ev-unopen',
          criterion_ids: ['AC-01'],
          role: 'inspector',
          environment: 'isolated',
          reported_by: 'inspector:gpt-6.3-astra',
          captured_at: '2026-12-26T10:05:00Z',
          build_revision: 'rev-301',
          source: { kind: 'jira_attachment', id: 'att-bad', url: null },
          access: { status: 'available', reason: null },
          media: [{ kind: 'file', url: 'https://example.invalid/bad.log', caption: 'bad.log' }],
        },
      ],
    })
    const source2 = new MemoryCardSource('live', [pkt2])
    source2.listMedia = async () => [
      { media_id: 'att-bad', card_key: 'DEMO-102', kind: 'attachment', filename: 'bad.log', mime_type: 'text/plain', access: 'available', access_reason: null, poster_url: null, media_url: '/m/att-bad', duration_s: null, size_bytes: 10, captured_at: '2026-12-26T10:05:00Z', current: true },
    ]
    source2.openMedia = async () => ({ status: 404, headers: {}, body: null, closedReason: 'attachment missing' })
    const store2 = new TinsnipsStore(join(dir2, 'tinsnips.sqlite'))
    const worker2 = new IntakeWorker(source2, store2, {
      root: dir2,
      runInspector: async (_s, _t, p) => makeVerdict(p),
      invokeSecondLook: async () => ({
        criteria: [{ criterion_id: 'AC-01', confirmed: true, note: 'Blindly confirmed' }],
        line_supported: true,
        line_concern: null,
        concerns: [],
        summary: 'ok',
      }),
    })
    worker2.observeListed([{ id: 'p-102', key: 'DEMO-102', title: pkt2.card_title }])
    await worker2.waitForIdle()
    expect(store2.followUps().filter(f => !f.resolved_at).map(f => `${f.card_key}:${f.kind}`)).toEqual(['DEMO-102:disagreement'])
    worker2.stop()
    store2.close()
  })

  it('repair 2: reads 120 listed cards only once per unchanged lastEdited across polls and restarts', async () => {
    const dir = makeRoot()
    const packets = Array.from({ length: 120 }, (_, i) =>
      makePacket({ card_key: `DEMO-${1000 + i}`, review_cycle_id: `rc-${i}`, packet_version: `pkt-${i}-1`, card_title: `Card ${i}` }))
    const source = new MemoryCardSource('live', packets)
    let readCalls = 0
    const origReadPacket = source.readPacket.bind(source)
    source.readPacket = async target => {
      readCalls++
      return origReadPacket(target)
    }

    const dbPath = join(dir, 'tinsnips.sqlite')
    const store = new TinsnipsStore(dbPath)
    let ranJobs = 0
    const worker = new IntakeWorker(source, store, {
      root: dir,
      reviewsPerHour: 500,
      runInspector: async (_s, _t, p) => {
        ranJobs++
        return makeVerdict(p)
      },
      invokeSecondLook: async () => ({ criteria: [{ criterion_id: 'AC-01', confirmed: true, note: 'ok' }], line_supported: true, line_concern: null, concerns: [], summary: 'ok' }),
    })

    const targets = packets.map((p, i) => ({ id: `id-${i}`, key: p.card_key, title: p.card_title, lastEdited: '2026-12-26T10:00:00Z' }))
    worker.observeListed(targets.slice(0, 1))
    await worker.waitForIdle()
    expect(ranJobs).toBe(1)

    readCalls = 0
    // Poll all 120 targets once -> initial sync reads each unseen card at most once + reads during job execution.
    worker.observeListed(targets)
    await worker.waitForIdle()
    const afterFirstFullDrain = readCalls
    expect(afterFirstFullDrain).toBeLessThan(600)

    // Repeat observeListed 5 times with unchanged lastEdited -> 0 extra source.readPacket calls!
    readCalls = 0
    for (let n = 0; n < 5; n++) {
      worker.observeListed(targets)
      await worker.waitForIdle()
    }
    expect(readCalls).toBe(0)
    worker.stop()
    store.close()

    // Simulate server restart: unchanged lastEdited still causes 0 readPacket calls.
    const store2 = new TinsnipsStore(dbPath)
    const worker2 = new IntakeWorker(source, store2, {
      root: dir,
      runInspector: async (_s, _t, p) => makeVerdict(p),
      invokeSecondLook: async () => ({ criteria: [{ criterion_id: 'AC-01', confirmed: true, note: 'ok' }], line_supported: true, line_concern: null, concerns: [], summary: 'ok' }),
    })
    readCalls = 0
    worker2.observeListed(targets)
    await worker2.waitForIdle()
    expect(readCalls).toBe(0)
    worker2.stop()
    store2.close()
  }, 30_000)

  it('repair 3: quota pauses line without counting attempt or follow-up; normal errors get 1 extra try on restart or new day', async () => {
    const dir = makeRoot()
    const pkt = makePacket({ card_key: 'DEMO-350' })
    const source = new MemoryCardSource('live', [pkt])
    const dbPath = join(dir, 'tinsnips.sqlite')
    const store1 = new TinsnipsStore(dbPath)
    let nowMs = Date.parse('2026-12-26T10:00:00Z')
    let quotaHits = 0
    const worker1 = new IntakeWorker(source, store1, {
      root: dir,
      quotaDelaysMs: [300_000, 1_800_000, 7_200_000],
      now: () => nowMs,
      runInspector: async (_s, _t, p) => {
        quotaHits++
        if (quotaHits === 1) throw new Error('429 quota exceeded')
        return makeVerdict(p)
      },
      invokeSecondLook: async () => ({ criteria: [{ criterion_id: 'AC-01', confirmed: true, note: 'ok' }], line_supported: true, line_concern: null, concerns: [], summary: 'ok' }),
    })
    worker1.observeListed([{ id: 'p-350', key: 'DEMO-350', title: pkt.card_title }])
    await worker1.waitForIdle()
    const vKey = intakeVersionKey(pkt)
    expect(quotaHits).toBe(1)
    expect(store1.intakeJob(vKey)?.state).toBe('queued')
    expect(store1.intakeJob(vKey)?.attempts).toBe(0)
    expect(store1.intakeJob(vKey)?.quota_pauses).toBe(1)
    expect(store1.followUps().filter(f => !f.resolved_at)).toEqual([])
    expect(Date.parse(store1.getQuotaPausedUntil()!)).toBe(nowMs + 300_000)

    // Advancing past pause lets the queued card complete cleanly.
    nowMs += 300_001
    worker1.wake()
    await worker1.waitForIdle()
    expect(store1.intakeJob(vKey)?.state).toBe('completed')
    worker1.stop()

    // Normal failure exhausts 3 retries -> follow_up, then restart and new UTC day each grant one more try.
    const pktFail = makePacket({ card_key: 'DEMO-351', review_cycle_id: 'rc-351', packet_version: 'pkt-351-1' })
    source.replace([pkt, pktFail])
    let failAttempts = 0
    const workerFail = new IntakeWorker(source, store1, {
      root: dir,
      retryDelaysMs: [5, 5, 5],
      now: () => nowMs,
      runInspector: async (_s, _t, p) => {
        failAttempts++
        if (failAttempts <= 4) throw new Error('transient model error')
        return makeVerdict(p)
      },
      invokeSecondLook: async () => ({ criteria: [{ criterion_id: 'AC-01', confirmed: true, note: 'ok' }], line_supported: true, line_concern: null, concerns: [], summary: 'ok' }),
    })
    workerFail.observeListed([{ id: 'p-351', key: 'DEMO-351', title: pktFail.card_title }])
    for (let i = 0; i < 4; i++) {
      await workerFail.waitForIdle()
      nowMs += 10
      workerFail.wake()
    }
    await workerFail.waitForIdle()
    const failKey = intakeVersionKey(pktFail)
    expect(failAttempts).toBe(4)
    expect(store1.intakeJob(failKey)?.state).toBe('follow_up')
    workerFail.stop()
    store1.close()

    // Reopen next day: requeueFollowUpsOnNewDay gives one more try and completes.
    const storeNext = new TinsnipsStore(dbPath)
    const nextDayWorker = new IntakeWorker(source, storeNext, {
      root: dir,
      now: () => nowMs + 86_400_000,
      runInspector: async (_s, _t, p) => makeVerdict(p),
      invokeSecondLook: async () => ({ criteria: [{ criterion_id: 'AC-01', confirmed: true, note: 'ok' }], line_supported: true, line_concern: null, concerns: [], summary: 'ok' }),
    })
    nextDayWorker.observeListed([{ id: 'p-351', key: 'DEMO-351', title: pktFail.card_title }])
    await nextDayWorker.waitForIdle()
    expect(storeNext.intakeJob(failKey)?.state).toBe('completed')
    nextDayWorker.stop()
    storeNext.close()
  })

  it('repairs 4, 5, 6: test_identity scopes cards, hidden TEST CARD skipped on live, A->B->A resurrects, delisted card cancelled', async () => {
    // Point 4a: test_identity.cards limits intake
    const dirTest = makeRoot({ tinsnips: { test_identity: { name: 'bot', cards: ['TEST-901'] } } })
    const testPkt = makePacket({ card_key: 'TEST-901', card_title: 'TEST CARD alpha' })
    const realPkt = makePacket({ card_key: 'REAL-902', card_title: 'Real customer card' })
    const storeTest = new TinsnipsStore(join(dirTest, 't.sqlite'))
    const reviewedKeys: string[] = []
    const workerTest = new IntakeWorker(new MemoryCardSource('live', [testPkt, realPkt]), storeTest, {
      root: dirTest,
      runInspector: async (_s, _t, p) => { reviewedKeys.push(p.card_key); return makeVerdict(p) },
      invokeSecondLook: async () => ({ criteria: [{ criterion_id: 'AC-01', confirmed: true, note: 'ok' }], line_supported: true, line_concern: null, concerns: [], summary: 'ok' }),
    })
    workerTest.observeListed([
      { id: '1', key: 'TEST-901', title: testPkt.card_title },
      { id: '2', key: 'REAL-902', title: realPkt.card_title },
    ])
    await workerTest.waitForIdle()
    expect(reviewedKeys).toEqual(['TEST-901'])
    workerTest.stop()
    storeTest.close()

    // Point 4b: normal live server skips hidden TEST CARD unless placed
    const dirLive = makeRoot()
    const hiddenPkt = makePacket({ card_key: 'HIDDEN-903', card_title: 'TEST CARD hidden' })
    const visiblePkt = makePacket({ card_key: 'VIS-904', card_title: 'Visible card' })
    const storeLive = new TinsnipsStore(join(dirLive, 'l.sqlite'))
    const liveKeys: string[] = []
    const workerLive = new IntakeWorker(new MemoryCardSource('live', [hiddenPkt, visiblePkt]), storeLive, {
      root: dirLive,
      runInspector: async (_s, _t, p) => { liveKeys.push(p.card_key); return makeVerdict(p) },
      invokeSecondLook: async () => ({ criteria: [{ criterion_id: 'AC-01', confirmed: true, note: 'ok' }], line_supported: true, line_concern: null, concerns: [], summary: 'ok' }),
    })
    workerLive.observeListed([
      { id: '1', key: 'HIDDEN-903', title: hiddenPkt.card_title },
      { id: '2', key: 'VIS-904', title: visiblePkt.card_title },
    ])
    await workerLive.waitForIdle()
    expect(liveKeys).toEqual(['VIS-904'])
    workerLive.stop()
    storeLive.close()

    // Point 5: A -> B -> A resurrects superseded A without verdict
    const dirRes = makeRoot()
    const storeRes = new TinsnipsStore(join(dirRes, 'r.sqlite'))
    const pA = makePacket({ card_key: 'DEMO-RES', review_cycle_id: 'rc-1', packet_version: 'vA' })
    const pB = makePacket({ card_key: 'DEMO-RES', review_cycle_id: 'rc-1', packet_version: 'vB' })
    const kA = intakeVersionKey(pA)
    const kB = intakeVersionKey(pB)
    storeRes.enqueueIntakeJob({ version_key: kA, card_key: 'DEMO-RES', review_cycle_id: 'rc-1', packet_version: 'vA', text_version: pA.card_title, comments_hash: 'h' })
    storeRes.enqueueIntakeJob({ version_key: kB, card_key: 'DEMO-RES', review_cycle_id: 'rc-1', packet_version: 'vB', text_version: pB.card_title, comments_hash: 'h' })
    expect(storeRes.intakeJob(kA)?.state).toBe('superseded')
    storeRes.enqueueIntakeJob({ version_key: kA, card_key: 'DEMO-RES', review_cycle_id: 'rc-1', packet_version: 'vA', text_version: pA.card_title, comments_hash: 'h' })
    expect(storeRes.intakeJob(kA)?.state).toBe('queued')
    expect(storeRes.intakeJob(kB)?.state).toBe('superseded')
    storeRes.close()

    // Point 6: card leaves current list before processJob -> cancelled, 0 model runs, 0 follow-up
    const dirDel = makeRoot()
    const delPkt = makePacket({ card_key: 'DEMO-DEL' })
    const delSrc = new MemoryCardSource('live', [delPkt])
    const storeDel = new TinsnipsStore(join(dirDel, 'd.sqlite'))
    let delRuns = 0
    const workerDel = new IntakeWorker(delSrc, storeDel, {
      root: dirDel,
      runInspector: async (_s, _t, p) => { delRuns++; return makeVerdict(p) },
      invokeSecondLook: async () => ({ criteria: [{ criterion_id: 'AC-01', confirmed: true, note: 'ok' }], line_supported: true, line_concern: null, concerns: [], summary: 'ok' }),
    })
    storeDel.enqueueIntakeJob({ version_key: intakeVersionKey(delPkt), card_key: 'DEMO-DEL', review_cycle_id: delPkt.review_cycle_id, packet_version: delPkt.packet_version, text_version: delPkt.card_title, comments_hash: 'h' })
    workerDel.observeListed([])
    await workerDel.waitForIdle()
    expect(delRuns).toBe(0)
    expect(storeDel.followUps().filter(f => !f.resolved_at)).toEqual([])
    expect(storeDel.intakeJob(intakeVersionKey(delPkt))?.state).toBe('superseded')
    workerDel.stop()
    storeDel.close()
  })

  it('repairs 7 & 8: missing proof/fault before owner question, missing topic/kind re-asks then fails, visual without secondLook hidden', async () => {
    // Point 7: return or gathering + owner question -> follow_up naming question
    const pktReturnQ = makePacket({
      card_key: 'DEMO-701',
      findings: [{ criterion_id: 'AC-01', state: 'fail', basis: 'independent', verifier: 'inspector:a', checked_at: '2026-12-26T10:06:00Z', evidence_ids: [], note: 'Sort button fails on Safari.' }],
      recommendation: { action: 'return', destination: 'Queued', eligible: false, blockers: ['Sort fails'], remaining_question: 'Keep old sort fallback?', intent: 'Return for fix.', unmet_criterion_ids: ['AC-01'] },
    })
    const verdictReturnQ = makeVerdict(pktReturnQ, { recommendation: pktReturnQ.recommendation, open_question: 'Keep old sort fallback?' })
    const slReturnQ = makeSecondLook(pktReturnQ, verdictReturnQ)
    const ruleReturn = evaluateBulkRule({
      packet: pktReturnQ, readStatus: 'found', readComplete: true, hold: null, verdict: verdictReturnQ, secondLook: slReturnQ, skip: null, snipState: null,
    })
    expect(ruleReturn.bucket).toBe('follow_up')
    if (ruleReturn.bucket === 'follow_up') {
      expect(ruleReturn.followUp.reason).toContain('Keep old sort fallback?')
    }

    const pktGatherQ = makePacket({
      card_key: 'DEMO-702',
      recommendation: { action: 'gathering', destination: null, eligible: false, blockers: ['Missing Safari screenshot.'], remaining_question: 'Should we warn the user?', intent: 'Need screenshot.', unmet_criterion_ids: ['AC-01'] },
    })
    const verdictGatherQ = makeVerdict(pktGatherQ, { recommendation: pktGatherQ.recommendation })
    const ruleGather = evaluateBulkRule({
      packet: pktGatherQ, readStatus: 'found', readComplete: true, hold: null, verdict: verdictGatherQ, secondLook: makeSecondLook(pktGatherQ, verdictGatherQ), skip: null, snipState: null,
    })
    expect(ruleGather.bucket).toBe('follow_up')
    if (ruleGather.bucket === 'follow_up') {
      expect(ruleGather.followUp.reason).toContain('Should we warn the user?')
    }

    // Second look not confirmed on needs_owner -> still follow_up
    const pktSlFail = makePacket({
      card_key: 'DEMO-703',
      recommendation: { action: 'needs_owner', destination: 'Done', eligible: false, blockers: [], remaining_question: 'Pick layout A or B?', intent: 'Choice.', unmet_criterion_ids: [] },
    })
    const vSlFail = makeVerdict(pktSlFail, { recommendation: pktSlFail.recommendation })
    const slFail = makeSecondLook(pktSlFail, vSlFail, { criteria: [{ criterion_id: 'AC-01', confirmed: false, note: 'Proof does not cover AC-01.' }] })
    expect(evaluateBulkRule({
      packet: pktSlFail, readStatus: 'found', readComplete: true, hold: null, verdict: vSlFail, secondLook: slFail, skip: null, snipState: null,
    })).toMatchObject({ bucket: 'follow_up' })

    // Point 8: visual/hard/simple with no secondLook -> hidden ('in_work')
    const pktVisual = makePacket({ card_key: 'DEMO-801' })
    const vVisual = makeVerdict(pktVisual, { card_kind: 'visual' })
    expect(evaluateBulkRule({
      packet: pktVisual, readStatus: 'found', readComplete: true, hold: null, verdict: vVisual, secondLook: null, skip: null, snipState: null,
    })).toMatchObject({ bucket: 'in_work', eligible: false })

    // Point 8: missing topic or kind asks once more; still invalid fails run instead of guessing/truncating
    const dir = makeRoot()
    const pktBad = makePacket({ card_key: 'DEMO-802' })
    const store = new TinsnipsStore(join(dir, 't.sqlite'))
    let badCalls = 0
    const worker = new IntakeWorker(new MemoryCardSource('live', [pktBad]), store, {
      root: dir,
      retryDelaysMs: [60_000, 60_000, 60_000],
      runInspector: async (_s, _t, p) => {
        badCalls++
        const longLine = Array.from({ length: 24 }, (_, idx) => `word${idx + 1}`).join(' ')
        return makeVerdict(p, { topic: undefined, card_kind: undefined, line: longLine })
      },
      invokeSecondLook: async () => ({ criteria: [{ criterion_id: 'AC-01', confirmed: true, note: 'ok' }], line_supported: true, line_concern: null, concerns: [], summary: 'ok' }),
    })
    worker.observeListed([{ id: 'p-802', key: 'DEMO-802', title: pktBad.card_title }])
    await worker.waitForIdle()
    expect(badCalls).toBe(2)
    expect(store.intakeJob(intakeVersionKey(pktBad))?.state).toBe('retry_wait')
    worker.stop()
    store.close()
  })

  it('repairs 9 & 10: prepareApproval allows hold.kind decision for single; Skip/Snip/SendBack cause 0 model runs and skipped card stays at end', async () => {
    const dir = makeRoot({
      ask: { ownerLogins: ['owner@example.ts.net'] },
      tinsnips: {
        intake: true,
        liveActions: true,
        no_write_hosts: ['demo-computer'],
      },
    })
    const pktDecision = makePacket({ card_key: 'DEMO-901', card_title: 'Owner choice card' })
    const pktSkip = makePacket({ card_key: 'DEMO-902', card_title: 'Skip me card' })
    const source = Object.assign(new MemoryCardSource('live', [pktDecision, pktSkip]), {
      jiraTarget: fakeTargetWork(),
      readFacts: async (target: { key: string }) => ({ area: 'Review', card_url: `https://example.invalid/browse/${target.key}`, parent: null, has_blocker: false }),
    })
    source.readHold = async target => target.key === 'DEMO-901' ? { kind: 'decision', text: 'Ship with banner?' } : null
    const store = new TinsnipsStore(join(dir, 't.sqlite'))
    let modelRuns = 0
    const whois = async () => ({ Node: { ComputedName: 'demo-phone', Name: 'demo-phone.sample.example.' } })
    const api = new TinsnipsApi(source, new MemoryCardSource('isolated', []), store, dir, new TinsnipsStore(join(dir, 'iso.sqlite')), undefined, {
      whois,
      intake: {
        runInspector: async (_s, _t, p) => { modelRuns++; return makeVerdict(p) },
        invokeSecondLook: async () => ({ criteria: [{ criterion_id: 'AC-01', confirmed: true, note: 'ok' }], line_supported: true, line_concern: null, concerns: [], summary: 'ok' }),
      },
    })

    // Seed initial queue -> both cards reviewed once
    await invokeApi(api, 'GET', '/api/tinsnips/queue?scope=live&wait=1')
    await api.intake!.waitForIdle()
    const initialModelRuns = modelRuns
    expect(initialModelRuns).toBe(2)

    const q = (await invokeApi(api, 'GET', '/api/tinsnips/queue?scope=live&wait=1')).json.data as TinsnipsQueueAnswer
    const decisionRow = q.cards.find(c => c.card_key === 'DEMO-901')!
    expect(decisionRow.bucket).toBe('needs_input')
    expect(decisionRow.hold).toEqual({ kind: 'decision', text: 'Ship with banner?' })

    // Repair 9: prepareApproval single succeeds on hold.kind === 'decision'
    vi.spyOn(store, 'placedCardKeys').mockReturnValue([pktDecision.card_key, pktSkip.card_key])
    const sel = await invokeApi(api, 'POST', '/api/tinsnips/selection', {
      scope: 'live',
      snapshot_id: q.snapshot_id,
      operation_id: 'sel-901',
      purpose: 'single',
      filter: null,
      items: [{
        card_key: decisionRow.card_key,
        packet_version: decisionRow.packet_version,
        text_version: decisionRow.text_version,
        result_version: decisionRow.result_version,
        comment_marks: decisionRow.comment_marks,
        verdict_at: decisionRow.verdict_at,
        question: decisionRow.owner_question ?? null,
      }],
    })
    expect(sel.status).toBe(200)
    const apr = await invokeApi(api, 'POST', '/api/tinsnips/approve', {
      scope: 'live',
      operation_id: 'apr-901',
      selection_id: (sel.json.data as { selection_id: string }).selection_id,
      confirmed: true,
    })
    expect(apr.status).toBe(200)
    expect((apr.json.data as { items: Array<{ result: string }> }).items[0]?.result).toBe('accepted')

    // Repair 10: Skip a card -> 0 new model runs and card stays in Individual (skipped at end)
    const skipRow = q.cards.find(c => c.card_key === 'DEMO-902')!
    modelRuns = 0
    const skipRes = await invokeApi(api, 'POST', '/api/tinsnips/skip', {
      scope: 'live',
      operation_id: 'skip-902',
      card_key: 'DEMO-902',
      path: 'later',
      review_cycle_id: skipRow.review_cycle_id!,
      packet_version: skipRow.packet_version!,
      result_version: skipRow.result_version,
    })
    expect(skipRes.status).toBe(200)
    const qAfterSkip = (await invokeApi(api, 'GET', '/api/tinsnips/queue?scope=live')).json.data as TinsnipsQueueAnswer
    await api.intake!.waitForIdle()
    expect(modelRuns).toBe(0)
    expect(qAfterSkip.cards.at(-1)).toMatchObject({ card_key: 'DEMO-902', bucket: 'skipped' })

    // Part H: Skip and Make Snip on reviewed cards cause 0 new model runs while only own state changes; foreign change triggers 1 new run
    const pktOwn = makePacket({ card_key: 'DEMO-903', card_title: 'Reviewed skipped card', review_cycle_id: 'rc-903', packet_version: 'pkt-903-1' })
    const pktSnip = makePacket({ card_key: 'DEMO-904', card_title: 'Reviewed snip card', review_cycle_id: 'rc-904', packet_version: 'pkt-904-1' })
    vi.spyOn(store, 'placedCardKeys').mockReturnValue([pktOwn.card_key, pktSnip.card_key])
    source.replace([pktOwn, pktSnip])
    await invokeApi(api, 'GET', '/api/tinsnips/queue?scope=live&wait=1')
    await api.intake!.waitForIdle()
    expect(modelRuns).toBe(2)
    modelRuns = 0
    await invokeApi(api, 'POST', '/api/tinsnips/skip', {
      scope: 'live',
      operation_id: 'skip-903',
      card_key: 'DEMO-903',
      path: 'later',
      review_cycle_id: pktOwn.review_cycle_id,
      packet_version: pktOwn.packet_version,
      result_version: 'rv-any',
    })
    await invokeApi(api, 'POST', '/api/tinsnips/snip', {
      scope: 'live',
      card_key: 'DEMO-904',
      operation_id: 'snip-904',
      review_cycle_id: pktSnip.review_cycle_id,
      packet_version: pktSnip.packet_version,
    })
    await invokeApi(api, 'GET', '/api/tinsnips/queue?scope=live&wait=1')
    await api.intake!.waitForIdle()
    expect(modelRuns).toBe(0)
    pktSnip.comment_marks = [{ id: 'c-foreign-904', at: '2026-12-27T02:00:00Z', hash: 'h-904-2' }]
    await invokeApi(api, 'GET', '/api/tinsnips/queue?scope=live&wait=1')
    await api.intake!.waitForIdle()
    expect(modelRuns).toBe(1)

    // Send Back with its note on reviewed card causes 0 model runs even if board still lists packet
    const sbRow = q.cards.find(c => c.card_key === 'DEMO-901')!
    const pktBack = makePacket({ card_key: 'DEMO-905', card_title: 'Send back card', review_cycle_id: 'rc-905', packet_version: 'pkt-905-1' })
    const vBack = makeVerdict(pktBack)
    vi.spyOn(store, 'placedCardKeys').mockReturnValue([pktBack.card_key])
    source.replace([pktBack])
    store.saveVerdict('DEMO-905', vBack)
    const qBack = (await invokeApi(api, 'GET', '/api/tinsnips/queue?scope=live&wait=1')).json.data as TinsnipsQueueAnswer
    const rowBack = qBack.cards.find(c => c.card_key === 'DEMO-905')
    if (rowBack?.review_cycle_id && rowBack.packet_version) {
      await invokeApi(api, 'POST', '/api/tinsnips/skip', {
        scope: 'live',
        operation_id: 'sb-905',
        card_key: 'DEMO-905',
        path: 'request_changes',
        reason: 'Button still overlaps on mobile.',
        review_cycle_id: rowBack.review_cycle_id,
        packet_version: rowBack.packet_version,
        result_version: rowBack.result_version,
        verdict_at: rowBack.verdict_at,
        text_version: rowBack.text_version,
        comment_marks: rowBack.comment_marks,
      })
      modelRuns = 0
      await invokeApi(api, 'GET', '/api/tinsnips/queue?scope=live&wait=1')
      await api.intake!.waitForIdle()
      expect(modelRuns).toBe(0)
    }
    void sbRow

    api.intake!.stop()
    await api.intake!.waitForIdle()
    store.close()
  })

  it('repairs 13 & 14: samples multi-frame recordings with time_s, marks unsupported/unreadable files per criterion, and re-reviews changed versions after Make Snip', async () => {
    const dir = makeRoot({ ask: { ownerLogins: ['owner@example.ts.net'] }, tinsnips: { intake: true, liveActions: true } })
    const ffmpeg = typeof ffmpegStatic === 'string' && ffmpegStatic.length > 0 ? ffmpegStatic : 'ffmpeg'
    const mp4Path = join(dir, 'flow.mp4')
    execFileSync(ffmpeg, [
      '-hide_banner', '-nostats', '-f', 'lavfi', '-i', 'color=c=0x112233:s=320x240:r=10:d=3',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-y', mp4Path,
    ], { stdio: 'ignore' })
    const mp4Bytes = readFileSync(mp4Path)

    const pkt13 = makePacket({
      card_key: 'DEMO-390',
      plan: [
        { ...makePacket().plan[0]!, criterion_id: 'AC-01' },
        { ...makePacket().plan[0]!, criterion_id: 'AC-02', proof_required: 'PDF sheet' },
        { ...makePacket().plan[0]!, criterion_id: 'AC-03', proof_required: 'Missing archive' },
      ],
      evidence: [
        {
          evidence_id: 'ev-rec',
          criterion_ids: ['AC-01'],
          role: 'inspector',
          environment: 'isolated',
          reported_by: 'inspector:gpt-6.3-astra',
          captured_at: '2026-12-26T10:05:00Z',
          build_revision: 'rev-301',
          source: { kind: 'jira_attachment', id: 'att-rec', url: null },
          access: { status: 'available', reason: null },
          media: [{ kind: 'video', url: 'https://example.invalid/flow.mp4', caption: 'flow.mp4' }],
        },
        {
          evidence_id: 'ev-pdf',
          criterion_ids: ['AC-02'],
          role: 'inspector',
          environment: 'isolated',
          reported_by: 'inspector:gpt-6.3-astra',
          captured_at: '2026-12-26T10:05:00Z',
          build_revision: 'rev-301',
          source: { kind: 'jira_attachment', id: 'att-pdf', url: null },
          access: { status: 'available', reason: null },
          media: [{ kind: 'file', url: 'https://example.invalid/spec.pdf', caption: 'spec.pdf' }],
        },
        {
          evidence_id: 'ev-zip',
          criterion_ids: ['AC-03'],
          role: 'inspector',
          environment: 'isolated',
          reported_by: 'inspector:gpt-6.3-astra',
          captured_at: '2026-12-26T10:05:00Z',
          build_revision: 'rev-301',
          source: { kind: 'jira_attachment', id: 'att-zip', url: null },
          access: { status: 'available', reason: null },
          media: [{ kind: 'file', url: 'https://example.invalid/trace.zip', caption: 'trace.zip' }],
        },
      ],
      findings: [
        { criterion_id: 'AC-01', state: 'pass', basis: 'independent', verifier: 'inspector:gpt-6.3-astra', checked_at: '2026-12-26T10:06:00Z', evidence_ids: ['ev-rec'], note: 'ok' },
        { criterion_id: 'AC-02', state: 'pass', basis: 'independent', verifier: 'inspector:gpt-6.3-astra', checked_at: '2026-12-26T10:06:00Z', evidence_ids: ['ev-pdf'], note: 'ok' },
        { criterion_id: 'AC-03', state: 'pass', basis: 'independent', verifier: 'inspector:gpt-6.3-astra', checked_at: '2026-12-26T10:06:00Z', evidence_ids: ['ev-zip'], note: 'ok' },
      ],
    })
    const src13 = new MemoryCardSource('live', [pkt13])
    src13.listMedia = async () => [
      { media_id: 'att-rec', card_key: 'DEMO-390', kind: 'attachment', filename: 'flow.mp4', mime_type: 'video/mp4', access: 'available', access_reason: null, poster_url: null, media_url: '/m/rec', duration_s: 3, size_bytes: mp4Bytes.length, captured_at: '2026-12-26T10:05:00Z', current: true },
      { media_id: 'att-pdf', card_key: 'DEMO-390', kind: 'attachment', filename: 'spec.pdf', mime_type: 'application/pdf', access: 'available', access_reason: null, poster_url: null, media_url: '/m/pdf', duration_s: null, size_bytes: 20, captured_at: '2026-12-26T10:05:00Z', current: true },
      { media_id: 'att-zip', card_key: 'DEMO-390', kind: 'attachment', filename: 'trace.zip', mime_type: 'application/zip', access: 'available', access_reason: null, poster_url: null, media_url: '/m/zip', duration_s: null, size_bytes: 20, captured_at: '2026-12-26T10:05:00Z', current: true },
    ]
    src13.openMedia = async (_t, id) => {
      if (id === 'att-rec') return { status: 200, headers: { 'Content-Type': 'video/mp4' }, body: mp4Bytes, closedReason: null }
      return { status: 200, headers: { 'Content-Type': 'application/octet-stream' }, body: Buffer.from('raw-binary'), closedReason: null }
    }
    const proof = await openSecondLookProof(src13, { id: 'p-390', key: 'DEMO-390', title: pkt13.card_title }, pkt13, { lockFilePath: join(dir, 'sl.lock') })
    try {
      expect(proof.images.length).toBeGreaterThanOrEqual(3)
      expect(proof.images[0]?.timeS).toBe(0)
      expect(proof.images.at(-1)?.timeS).toBeGreaterThan(2)
      expect(proof.unopenedProof.map(u => u.filename)).toEqual(['spec.pdf', 'trace.zip'])

      let promptSeen = ''
      const sl = await runSecondLook(
        { packet: pkt13, verdict: makeVerdict(pkt13), images: proof.images, unopenedProof: proof.unopenedProof },
        {
          invokeModel: async ({ prompt }) => {
            promptSeen = prompt
            return {
              criteria: [
                { criterion_id: 'AC-01', confirmed: true, note: 'Checked recording' },
                { criterion_id: 'AC-02', confirmed: true, note: 'Claimed' },
                { criterion_id: 'AC-03', confirmed: true, note: 'Claimed' },
              ],
              line_supported: true,
              line_concern: null,
              concerns: [],
              summary: 'Partial',
            }
          },
        },
      )
      expect(promptSeen).toContain('"time_s":0')
      expect(sl.criteria.find(c => c.criterion_id === 'AC-01')?.confirmed).toBe(true)
      expect(sl.criteria.find(c => c.criterion_id === 'AC-02')?.note).toContain('spec.pdf')
      expect(sl.criteria.find(c => c.criterion_id === 'AC-03')?.note).toContain('trace.zip')
      expect(sl.criteria.find(c => c.criterion_id === 'AC-03')?.note).not.toContain('spec.pdf')
    } finally {
      proof.cleanup()
    }

    // Missing openMedia marks listed proof descriptors unopened
    const srcNoReader: CardSource = {
      kind: 'live',
      label: null,
      listReviewCards: src13.listReviewCards.bind(src13),
      readPacket: src13.readPacket.bind(src13),
      listMedia: src13.listMedia,
    }
    const closedProof = await openSecondLookProof(srcNoReader, { id: 'p-390', key: 'DEMO-390', title: pkt13.card_title }, pkt13)
    expect(closedProof.unopenedProof).toHaveLength(3)
    closedProof.cleanup()

    // Point 14: Make Snip and Skip leave no card trace, so foreign changes on the same packet_version are never hidden
    const store14 = new TinsnipsStore(join(dir, 'pt14.sqlite'))
    store14.saveSnipRequest({
      card_key: 'DEMO-391',
      review_cycle_id: 'rc-391-1',
      result_version: 'rv-391-1',
      packet_version: 'pkt-391-1',
      operation_id: 'op-391-1',
      requested_at: '2026-12-26T10:00:00Z',
      state: 'preparing',
    })
    expect(store14.hasOwnActionOnPacket('DEMO-391', 'rc-391-1', 'pkt-391-1')).toBe(false)
    expect(store14.hasOwnActionOnPacket('DEMO-391', 'rc-391-1', 'pkt-391-2')).toBe(false)
    store14.close()
  }, 60_000)
})
