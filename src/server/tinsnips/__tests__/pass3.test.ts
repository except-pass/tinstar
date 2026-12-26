import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import type { ReviewPacket, ReviewerVerdictRef } from '../../../shared/reviewPacket'
import type { TinsnipsQueueAnswer } from '../../../shared/tinsnipsApi'
import { loadTinsnipsConfigSync } from '../config'
import { evaluateBulkRule } from '../bulkRule'
import { IntakeWorker } from '../intake'
import { MemoryCardSource, type CardSource } from '../source'
import { TinsnipsStore, intakeVersionKey } from '../store'
import { TinsnipsApi } from '../api'
import { buildReviewerPrompt, runStructuredModelCommand, type ModelVerdictDraftInput } from '../../inspector/reviewer/runner'
import type { SecondLookResult } from '../secondLook'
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
        media: [{ kind: 'image', url: 'https://example.invalid/att-1.png', caption: 'Sorted after reload' }],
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

    // Second look concern or unsupported summary line -> follow_up
    expect(evaluateBulkRule({
      packet,
      readStatus: 'found',
      readComplete: true,
      hold: null,
      verdict,
      secondLook: makeSecondLook(packet, verdict, { concerns: ['Edge case for empty sort was not checked.'] }),
      skip: null,
      snipState: null,
    })).toMatchObject({ bucket: 'follow_up', eligible: false, followUp: { kind: 'concern' } })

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
    const dir = makeRoot({ tinsnips: { liveActions: true, live_action_cards: ['DEMO-301'] } })
    expect(loadTinsnipsConfigSync(dir).intake).toBe(false)

    const dirOn = makeRoot({ tinsnips: { intake: true, liveActions: true, live_action_cards: ['DEMO-301'] } })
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
    expect(res.tokens).toEqual({ input: 321, output: 123, total: 444 })
    expect((res.output as ModelVerdictDraftInput).topic).toBe('Queue sorting')
  })

  it('processes arrivals without released.json/topics.json, deduplicates, retries 3 times, handles mid-run edits & restarts, and gates bulk acceptance', async () => {
    const dir = makeRoot({
      ask: { ownerLogins: ['owner@example.ts.net'] },
      tinsnips: { intake: true, liveActions: true, no_write_hosts: ['demo-computer'], live_action_cards: ['DEMO-301', 'DEMO-302', 'DEMO-303', 'DEMO-304'] },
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
    const seenTopicsPrompts: Array<string[] | undefined> = []

    const makeWorker = (s: TinsnipsStore) => new IntakeWorker(source, s, {
      root: dir,
      retryDelaysMs: [15, 25, 35],
      runInspector: async (_src, _target, packet, opts) => {
        inspectorCalls++
        seenTopicsPrompts.push(opts?.existingTopics)
        if (packet.card_key === 'DEMO-302') {
          failCount302++
          throw new Error('429 quota exceeded')
        }
        if (packet.card_key === 'DEMO-303' && packet.packet_version === 'pkt-303-1') {
          // Simulate edit arriving mid-run before completion
          entries.set('DEMO-303', pktEditV2)
          syncEntries()
        }
        return makeVerdict(packet, {
          topic: packet.card_key === 'DEMO-301' || packet.card_key === 'DEMO-303' ? 'Queue sorting' : 'Concern area',
          tokens: { input: 100, output: 40, total: 140 },
        })
      },
      invokeSecondLook: async ({ cardKey, prompt }) => {
        expect(prompt).not.toContain('Jira write')
        if (cardKey === 'DEMO-304') {
          return {
            criteria: [{ criterion_id: 'AC-01', confirmed: true, note: 'Checked' }],
            line_supported: true,
            line_concern: null,
            concerns: ['Missing error path check.'],
            summary: 'One concern found.',
          }
        }
        return {
          criteria: [{ criterion_id: 'AC-01', confirmed: true, note: 'Confirmed' }],
          line_supported: true,
          line_concern: null,
          concerns: [],
          summary: 'Verified cleanly.',
        }
      },
    })

    const whois = async () => ({ Node: { ComputedName: 'demo-phone', Name: 'demo-phone.sample.example.' } })
    const api = new TinsnipsApi(source, new MemoryCardSource('isolated', []), store1, dir, new TinsnipsStore(join(dir, 'isolated.sqlite')), undefined, {
      whois,
      intake: undefined,
    })
    // Wait: instantiate an Api wired cleanly with custom intake options:
    const worker = makeWorker(store1)
    const apiWithIntake = new TinsnipsApi(source, new MemoryCardSource('isolated', []), store1, dir, new TinsnipsStore(join(dir, 'isolated.sqlite')), undefined, {
      whois,
      intake: {
        retryDelaysMs: [15, 25, 35],
        runInspector: async (_src, _target, packet, opts) => {
          inspectorCalls++
          seenTopicsPrompts.push(opts?.existingTopics)
          if (packet.card_key === 'DEMO-302') {
            failCount302++
            throw new Error('429 quota exceeded')
          }
          if (packet.card_key === 'DEMO-303' && packet.packet_version === 'pkt-303-1') {
            entries.set('DEMO-303', pktEditV2)
            syncEntries()
          }
          return makeVerdict(packet, {
            topic: 'Queue sorting',
            tokens: { input: 100, output: 40, total: 140 },
          })
        },
        invokeSecondLook: async ({ cardKey }) => ({
          criteria: [{ criterion_id: 'AC-01', confirmed: true, note: 'Confirmed' }],
          line_supported: true,
          line_concern: null,
          concerns: cardKey === 'DEMO-304' ? ['Missing error path check.'] : [],
          summary: cardKey === 'DEMO-304' ? 'Concern raised.' : 'Confirmed.',
        }),
      },
    })
    worker.stop()
    void api

    // Initial queue fetch triggers intake without released.json/topics.json, and shows no 'gathering' cards
    const q1 = await invokeApi(apiWithIntake, 'GET', '/api/tinsnips/queue?scope=live')
    expect(q1.status).toBe(200)
    const q1Data = q1.json.data as TinsnipsQueueAnswer
    expect(q1Data.cards).toEqual([])
    expect(q1Data.counts.gathering).toBe(0)

    // Let intake drain retries as well
    await new Promise(resolve => setTimeout(resolve, 250))
    await apiWithIntake.intake!.waitForIdle()

    // DEMO-302 attempted 1 initial + 3 retries = 4 attempts, then moved to follow-up
    expect(failCount302).toBe(4)
    const followUpsRes = await invokeApi(apiWithIntake, 'GET', '/api/tinsnips/follow-ups')
    expect(followUpsRes.status).toBe(200)
    const followItems = (followUpsRes.json.data as { items: Array<{ card_key: string; kind: string }> }).items
    expect(followItems.map(i => `${i.card_key}:${i.kind}`).sort()).toEqual(['DEMO-302:run_failed', 'DEMO-304:concern'])

    // Queue shows ONLY DEMO-301 and DEMO-303 v2 in Bulk topic 'Queue sorting', NO released.json/topics.json needed
    const q2 = await invokeApi(apiWithIntake, 'GET', '/api/tinsnips/queue?scope=live')
    const q2Data = q2.json.data as TinsnipsQueueAnswer
    expect(q2Data.topics?.map(t => t.name)).toEqual(['Queue sorting'])
    expect(q2Data.topics?.[0]?.cards.map(c => c.card_key).sort()).toEqual(['DEMO-301', 'DEMO-303'])
    expect(q2Data.cards.some(c => c.card_key === 'DEMO-302' || c.card_key === 'DEMO-304' || c.bucket === 'gathering')).toBe(false)

    // Duplicate queue read creates 0 new jobs
    const callsBeforeDup = inspectorCalls
    await invokeApi(apiWithIntake, 'GET', '/api/tinsnips/queue?scope=live')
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
    await invokeApi(apiRestarted, 'GET', '/api/tinsnips/queue?scope=live')
    await apiRestarted.intake!.waitForIdle()
    expect(store2.intakeJob(crashVersionKey)?.state).toBe('completed')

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
    store2.close()
  })

  it('keeps prompt helper passing existingTopics cleanly', () => {
    const packet = makePacket()
    const prompt = buildReviewerPrompt({ packet, existingTopics: ['Queue sorting', 'Audio clips'] })
    expect(prompt).toContain('Queue sorting')
    expect(prompt).toContain('card_kind')
  })
})
