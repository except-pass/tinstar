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
import type { JiraWork } from '../../reconciliation/jiraWork'
import type { OpenedImageAttachment } from '../../inspector/reviewer/types'
import { buildReviewerPrompt } from '../../inspector/reviewer/runner'
import { evaluateBulkRule } from '../bulkRule'
import { TinsnipsApi } from '../api'
import { IntakeWorker } from '../intake'
import { inspectorProvedAll } from '../inspectorPlan'
import { inspect } from '../review'
import { openSecondLookProof, runSecondLook } from '../secondLook'
import { MemoryCardSource, type CardSource } from '../source'
import { TinsnipsStore, intakeVersionKey } from '../store'

const tempDirs: string[] = []
function makeRoot(config?: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), 'tinsnips-last-a-'))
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
    card_key: 'DEMO-701',
    card_title: 'Door lamp counter check',
    review_cycle_id: 'rc-701-1',
    contract_version: null,
    build: { kind: 'app', revision: 'rev-701', url: null },
    packet_version: 'pkt-701-1',
    assembled_at: '2026-12-26T10:00:00Z',
    import_kind: 'live',
    related_cards: [],
    plan: [
      {
        criterion_id: 'AC-01',
        source_kind: 'listed' as const,
        outcome: { given: 'Door opens', when: 'Counter increments', expect: 'Lamp turns green and count increments', fails_if: 'Lamp stays dark' },
        method: 'independent_check',
        setup: { environment: 'isolated', role: 'inspector', data: 'sample', equipment: 'read-only', steps: ['Run check'] },
        proof_required: 'Source script and recording',
        reviewer: 'inspector:gpt-6.3-astra',
        owner_reserved: null,
        release_checks: [],
      },
    ],
    evidence: [
      {
        evidence_id: 'ev-before',
        criterion_ids: ['AC-01'],
        role: 'worker',
        environment: 'isolated',
        reported_by: 'worker',
        captured_at: '2026-12-26T09:50:00Z',
        build_revision: 'rev-701',
        source: { kind: 'jira_attachment', id: 'att-before', url: null },
        access: { status: 'available', reason: null },
        media: [{ kind: 'file', url: 'https://example.invalid/before-fail.log', caption: 'before-fail.log' }],
      },
      {
        evidence_id: 'ev-after',
        criterion_ids: ['AC-01'],
        role: 'worker',
        environment: 'isolated',
        reported_by: 'worker',
        captured_at: '2026-12-26T09:55:00Z',
        build_revision: 'rev-701',
        source: { kind: 'jira_attachment', id: 'att-after', url: null },
        access: { status: 'available', reason: null },
        media: [{ kind: 'file', url: 'https://example.invalid/after-pass.log', caption: 'after-pass.log' }],
      },
    ],
    findings: [
      {
        criterion_id: 'AC-01',
        state: 'fail',
        basis: 'reported',
        verifier: null,
        checked_at: '2026-12-26T09:51:00Z',
        evidence_ids: ['ev-before'],
        note: 'Worker text mentioned FAIL in before-fail.log',
      },
    ],
    recommendation: {
      action: 'accept',
      destination: 'Done',
      eligible: true,
      blockers: [],
      remaining_question: null,
      intent: 'Door lamp counter updates cleanly.',
      unmet_criterion_ids: [],
    },
    tin_snip: null,
    owner_choice: null,
    playback_position_s: 0,
    evidence_requests: [],
    comment_marks: [{ id: 'c1', at: '2026-12-26T09:56:00Z', hash: 'h1' }],
    coverage_notes: { comments_complete: true, attachments_status: 'available' },
    ...overrides,
  }
}

function makePassVerdict(packet: ReviewPacket): ReviewerVerdictRef {
  return {
    review_cycle_id: packet.review_cycle_id,
    packet_version: packet.packet_version,
    logged_at: '2026-12-26T10:05:00Z',
    model: 'gpt-6.3-astra',
    sandbox: 'read-only',
    plan: packet.plan,
    findings: packet.plan.map(c => ({
      criterion_id: c.criterion_id,
      state: 'pass',
      basis: 'independent',
      verifier: 'inspector:gpt-6.3-astra',
      checked_at: '2026-12-26T10:05:00Z',
      evidence_ids: [packet.evidence.at(-1)?.evidence_id ?? 'ev-after'],
      note: 'Checked after-pass.log directly; FAIL in earlier log was pre-fix.',
    })),
    recommendation: {
      action: 'accept',
      destination: 'Done',
      eligible: true,
      blockers: [],
      remaining_question: null,
      intent: 'Door lamp updates cleanly after repair.',
      unmet_criterion_ids: [],
    },
    topic: 'Door counter',
    line: 'The door counter turns the lamp green cleanly.',
    card_kind: 'simple',
  } as unknown as ReviewerVerdictRef
}

function makeConfirmedSecondLook(packet: ReviewPacket, verdict: ReviewerVerdictRef) {
  return {
    criteria: packet.plan.map(c => ({ criterion_id: c.criterion_id, confirmed: true, note: 'Confirmed from after-pass.log' })),
    line_supported: true,
    line_concern: null,
    concerns: [],
    summary: 'Confirmed.',
    card_key: packet.card_key,
    review_cycle_id: packet.review_cycle_id,
    packet_version: packet.packet_version,
    verdict_logged_at: verdict.logged_at,
    checked_at: '2026-12-26T10:06:00Z',
    model: 'gpt-6.3-astra',
    sandbox: 'read-only' as const,
    tokens: { input: 50, output: 20, total: 70 },
  }
}

function fakeJira(): JiraWork {
  return {
    get: async () => ({ outcome: 'unavailable', card: null, error: 'none' }),
    listAttachments: async () => [],
    statusHistory: async () => null,
    transition: async (w: { card_id: string; verb: string }) => ({
      outcome: 'saved',
      card: { key: w.card_id, name: 'Accepted', status: 'Done' } as unknown as Record<string, unknown>,
      receiptId: `rec-${w.card_id}`,
    }),
    repairTransitionAudit: async () => ({ outcome: 'not-saved', message: 'not needed' }),
  } as unknown as JiraWork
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

describe('Last pass Part A: good cards reach Bulk and proof is shared cleanly', () => {
  it('preserves an old owner question and distinguishes a failure on the previous build', () => {
    const packet = makePacket()
    packet.evidence[0]!.build_revision = 'rev-700'
    const question = 'Owner question: May we ship without the lamp?'
    const comments = Array.from({ length: 10 }, (_, i) => ({
      id: 'n' + i, body: i ? 'Routine progress' : question, created_at: '2026-12-01T00:00:00Z',
    }))
    const prompt = buildReviewerPrompt({ packet, recentComments: comments })
    expect(prompt).toContain(question)
    expect(prompt).toContain('rev-700')
    const verdict = makePassVerdict(packet)
    const input = { packet, readStatus: 'found' as const, readComplete: true, hold: null, verdict,
      secondLook: makeConfirmedSecondLook(packet, verdict), skip: null, snipState: null }
    expect(evaluateBulkRule(input).eligible).toBe(true)
    expect(evaluateBulkRule({ ...input, verdict: { ...verdict, open_question: question } }).eligible).toBe(false)
  })

  it('Point 1: overrides prior reported FAIL when both looks pass/confirm, accepts tap, and keeps independent/un-cleared/newer fails blocked', async () => {
    const dir = makeRoot({
      ask: { ownerLogins: ['owner@example.ts.net'] },
      tinsnips: { intake: true, liveActions: true, no_write_hosts: ['demo-computer'] },
    })

    const pkt = makePacket()
    const verdict = makePassVerdict(pkt)
    const secondLook = makeConfirmedSecondLook(pkt, verdict)

    // Without secondLook, reported fail still blocks inspectorProvedAll (existing invariant unchanged)
    expect(inspectorProvedAll(pkt, verdict, null)).toBe(false)
    expect(inspectorProvedAll(pkt, verdict, null, secondLook)).toBe(true)

    // With secondLook, before FAIL + after PASS reaches Bulk in queue and accepts the tap
    const source = new MemoryCardSource('live', [pkt], null)
    source.jiraTarget = fakeJira()
    source.readFacts = async t => ({ area: 'Door counter', card_url: `https://example.invalid/browse/${t.key}`, parent: null, has_blocker: false })
    const store = new TinsnipsStore(join(dir, 't.sqlite'))
    vi.spyOn(store, 'placedCardKeys').mockReturnValue([pkt.card_key])
    const vk = intakeVersionKey(pkt)
    store.enqueueIntakeJob({
      version_key: vk,
      card_key: pkt.card_key,
      review_cycle_id: pkt.review_cycle_id,
      packet_version: pkt.packet_version,
      text_version: pkt.card_title,
      comments_hash: 'h1',
      last_edited: null,
      nowIso: '2026-12-26T10:04:00Z',
    })
    store.completeIntakeResult({
      versionKey: vk,
      packet: pkt,
      verdict,
      secondLook,
      inspectorTokens: { input: 100, output: 30, total: 130 },
      followUp: null,
      nowIso: '2026-12-26T10:06:00Z',
    })

    const api = new TinsnipsApi(source, new MemoryCardSource('isolated', []), store, dir, new TinsnipsStore(join(dir, 'iso.sqlite')), undefined, {
      whois: async () => ({ Node: { ComputedName: 'demo-phone', Name: 'demo-phone.sample.example.' } }),
      intake: { reviewsEnabled: false },
    })
    const q = (await invokeApi(api, 'GET', '/api/tinsnips/queue?scope=live&wait=1')).json.data as TinsnipsQueueAnswer
    expect(q.topics?.[0]?.cards.map(c => c.card_key)).toEqual(['DEMO-701'])
    const cardRow = q.cards.find(c => c.card_key === 'DEMO-701')!
    expect(cardRow.bucket).toBe('recommended')
    expect(cardRow.eligible).toBe(true)

    const selRes = await invokeApi(api, 'POST', '/api/tinsnips/selection', {
      scope: 'live',
      operation_id: 'sel-701',
      snapshot_id: q.snapshot_id,
      purpose: 'topic',
      filter: null,
      items: [{
        card_key: cardRow.card_key,
        target_id: cardRow.target_id,
        packet_version: cardRow.packet_version,
        text_version: cardRow.text_version,
        result_version: cardRow.result_version,
        comment_marks: cardRow.comment_marks,
        verdict_at: cardRow.verdict_at,
        topic: q.topics![0]!.name,
        line: cardRow.prepared_title,
        destination: cardRow.destination,
        question: null,
      }],
    })
    expect(selRes.status).toBe(200)
    const selectionId = (selRes.json.data as { selection_id: string }).selection_id
    const aprRes = await invokeApi(api, 'POST', '/api/tinsnips/approve', {
      scope: 'live',
      operation_id: 'apr-701',
      selection_id: selectionId,
      confirmed: true,
    })
    expect(aprRes.status).toBe(200)
    expect((aprRes.json.data as { items: Array<{ result: string }> }).items[0]?.result).toBe('accepted')

    // Case 2: Independent fail stays out
    const pktIndFail = makePacket({
      findings: [{ ...pkt.findings[0]!, basis: 'independent', verifier: 'inspector:other' }],
    })
    expect(evaluateBulkRule({
      packet: pktIndFail,
      readStatus: 'found',
      readComplete: true,
      hold: null,
      verdict: makePassVerdict(pktIndFail),
      secondLook: makeConfirmedSecondLook(pktIndFail, verdict),
      skip: null,
      snipState: null,
    }).bucket).toBe('follow_up')

    // Case 3: Current failure NOT cleared by first look (first look returned unknown/reported or failed) stays out
    const verdictUncleared: ReviewerVerdictRef = {
      ...verdict,
      findings: [{ criterion_id: 'AC-01', state: 'unknown', basis: 'reported', verifier: null, checked_at: null, evidence_ids: [], note: 'Still failing on current build.' }],
    }
    expect(evaluateBulkRule({
      packet: pkt,
      readStatus: 'found',
      readComplete: true,
      hold: null,
      verdict: verdictUncleared,
      secondLook: makeConfirmedSecondLook(pkt, verdictUncleared),
      skip: null,
      snipState: null,
    }).bucket).toBe('follow_up')

    // Case 4: New failing comment arriving after the looks stays out & tap is refused
    const pktAfterComment = makePacket({
      comment_marks: [
        { id: 'c1', at: '2026-12-26T09:56:00Z', hash: 'h1' },
        { id: 'c2', at: '2026-12-26T10:10:00Z', hash: 'h2' },
      ],
    })
    expect(evaluateBulkRule({
      packet: pktAfterComment,
      readStatus: 'found',
      readComplete: true,
      hold: null,
      verdict,
      secondLook,
      skip: null,
      snipState: null,
    }).bucket).toBe('follow_up')
    expect(inspectorProvedAll(pktAfterComment, verdict, null, secondLook)).toBe(false)

    api.intake?.stop()
    store.close()
  })

  it('Points 2, 3 & 4: opens proof once (including .mjs & sampled frames), feeds both looks without recording/browser excuses, passes comments to second look, and scopes unopened blockers', async () => {
    const dir = makeRoot({ tinsnips: { intake: true } })
    const ffmpeg = typeof ffmpegStatic === 'string' && ffmpegStatic.length > 0 ? ffmpegStatic : 'ffmpeg'
    const mp4 = join(dir, 'door-lamp.mp4')
    execFileSync(ffmpeg, [
      '-hide_banner', '-nostats', '-f', 'lavfi', '-i', 'color=c=0x11aa44:s=320x240:r=10:d=2',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-y', mp4,
    ], { stdio: 'ignore' })
    const mp4Bytes = readFileSync(mp4)
    const mjsBytes = Buffer.from('export const doorOpenCount = 1;\n')
    const txtBytes = Buffer.from('Button text verified: "Save door config"\n')

    const pkt = makePacket({
      card_key: 'DEMO-702',
      card_title: 'Verify count.mjs and door-lamp.mp4',
      review_cycle_id: 'rc-702-1',
      packet_version: 'pkt-702-1',
      plan: [
        {
          criterion_id: 'AC-01',
          source_kind: 'listed' as const,
          outcome: { given: 'Script runs', when: 'Door opens', expect: 'Counter increments cleanly', fails_if: 'No count' },
          method: 'independent_check',
          setup: { environment: 'isolated', role: 'inspector', data: 'sample', equipment: 'read-only', steps: ['Run script'] },
          proof_required: 'count.mjs',
          reviewer: 'inspector:gpt-6.3-astra',
          owner_reserved: null,
          release_checks: [],
        },
        {
          criterion_id: 'AC-02',
          source_kind: 'listed' as const,
          outcome: { given: 'Door page open', when: 'Lamp updates', expect: 'Lamp shows green in recording and button label matches', fails_if: 'Wrong color' },
          method: 'independent_check',
          setup: { environment: 'isolated', role: 'inspector', data: 'sample', equipment: 'read-only', steps: ['Watch frames'] },
          proof_required: 'door-lamp.mp4 and label.txt',
          reviewer: 'inspector:gpt-6.3-astra',
          owner_reserved: null,
          release_checks: [],
        },
      ],
      evidence: [
        {
          evidence_id: 'ev-mjs',
          criterion_ids: ['AC-01'],
          role: 'worker',
          environment: 'isolated',
          reported_by: 'worker',
          captured_at: '2026-12-26T09:50:00Z',
          build_revision: 'rev-701',
          source: { kind: 'jira_attachment', id: 'att-mjs', url: null },
          access: { status: 'available', reason: null },
          media: [{ kind: 'file', url: 'count.mjs', caption: 'count.mjs' }],
        },
        {
          evidence_id: 'ev-rec',
          criterion_ids: ['AC-02'],
          role: 'worker',
          environment: 'isolated',
          reported_by: 'worker',
          captured_at: '2026-12-26T09:51:00Z',
          build_revision: 'rev-701',
          source: { kind: 'jira_attachment', id: 'att-rec', url: null },
          access: { status: 'available', reason: null },
          media: [{ kind: 'video', url: 'door-lamp.mp4', caption: 'door-lamp.mp4' }],
        },
        {
          evidence_id: 'ev-zip',
          criterion_ids: ['AC-01'],
          role: 'worker',
          environment: 'isolated',
          reported_by: 'worker',
          captured_at: '2026-12-26T09:52:00Z',
          build_revision: 'rev-701',
          source: { kind: 'jira_attachment', id: 'att-zip', url: null },
          access: { status: 'available', reason: null },
          media: [{ kind: 'file', url: 'extra-bundle.zip', caption: 'extra-bundle.zip' }],
        },
      ],
      findings: [],
    })

    const source = new MemoryCardSource('live', [pkt]) as MemoryCardSource & CardSource
    source.listMedia = async () => [
      { media_id: 'att-mjs', card_key: 'DEMO-702', kind: 'attachment', filename: 'count.mjs', mime_type: 'application/javascript', access: 'available', access_reason: null, media_url: '/m/mjs', duration_s: null, size_bytes: mjsBytes.length, captured_at: '2026-12-26T09:50:00Z', current: true },
      { media_id: 'att-rec', card_key: 'DEMO-702', kind: 'attachment', filename: 'door-lamp.mp4', mime_type: 'video/mp4', access: 'available', access_reason: null, media_url: '/m/rec', duration_s: 2, size_bytes: mp4Bytes.length, captured_at: '2026-12-26T09:51:00Z', current: true },
      { media_id: 'att-zip', card_key: 'DEMO-702', kind: 'attachment', filename: 'extra-bundle.zip', mime_type: 'application/zip', access: 'available', access_reason: null, media_url: '/m/zip', duration_s: null, size_bytes: txtBytes.length, captured_at: '2026-12-26T09:52:00Z', current: true },
    ]
    const openCalls = new Map<string, number>()
    source.openMedia = async (_t, id) => {
      openCalls.set(id, (openCalls.get(id) ?? 0) + 1)
      if (id === 'att-mjs') return { status: 200, headers: { 'Content-Type': 'application/javascript' }, body: mjsBytes, closedReason: null }
      if (id === 'att-rec') return { status: 200, headers: { 'Content-Type': 'video/mp4' }, body: mp4Bytes, closedReason: null }
      return { status: 200, headers: { 'Content-Type': 'application/zip' }, body: Buffer.from('PK\x03\x04'), closedReason: null }
    }
    const comments = [
      { id: 'c-1', author_id: 'worker-1', created_at: '2026-12-26T09:56:00Z', body: 'Updated door-lamp.mp4 and count.mjs cleanly.' },
    ]
    source.reviewerInput = async () => ({
      record: {
        card: { id: 'p-702', key: 'DEMO-702', name: pkt.card_title, owner: 'owner', area: 'Portal', description: 'Lamp description.' },
        comments,
      },
      deps: {},
    })

    // Point 4 direct check: count.mjs opened as text; extra-bundle.zip recorded in unopenedProof,
    // and AC-01 stays confirmed when confirmed by model because ev-mjs is also opened on AC-01
    const directProof = await openSecondLookProof(source, { id: 'p-702', key: 'DEMO-702', title: pkt.card_title }, pkt, { lockFilePath: join(dir, 'sl.lock') })
    try {
      expect(directProof.textFiles.map(t => t.filename)).toEqual(['count.mjs'])
      expect(directProof.textFiles[0]?.content).toContain('doorOpenCount = 1')
      expect(directProof.images.length).toBeGreaterThanOrEqual(2)
      expect(directProof.images.every(img => typeof img.timeS === 'number')).toBe(true)
      expect(directProof.unopenedProof.map(u => u.filename)).toEqual(['extra-bundle.zip'])

      const slConfirmedOther = await runSecondLook({
        packet: pkt,
        verdict: makePassVerdict(pkt),
        firstStartedAt: '2026-12-26T09:55:00Z',
        textFiles: directProof.textFiles,
        images: directProof.images,
        unopenedProof: directProof.unopenedProof,
        recentComments: comments,
      }, {
        invokeModel: async ({ prompt }) => {
          expect(prompt).toContain('label="recent_comments"')
          expect(prompt).toContain('Updated door-lamp.mp4 and count.mjs cleanly.')
          expect(prompt).toContain('NOT a concern')
          return {
            criteria: [
              { criterion_id: 'AC-01', confirmed: true, note: 'Verified via count.mjs' },
              { criterion_id: 'AC-02', confirmed: true, note: 'Verified via video frames' },
            ],
            line_supported: true,
            line_concern: null,
            concerns: [],
            summary: 'Confirmed.',
          }
        },
      })
      expect(slConfirmedOther.criteria.every(c => c.confirmed)).toBe(true)
    } finally {
      directProof.cleanup()
    }

    // Reset openMedia counter and verify IntakeWorker opens each file ONCE across both looks,
    // gives sampled frames + count.mjs to first look without recording/browser excuses,
    // and passes comments to second look.
    openCalls.clear()
    let firstLookPrompt = ''
    let firstLookImages: OpenedImageAttachment[] = []
    let secondLookPrompt = ''

    const store = new TinsnipsStore(join(dir, 'intake.sqlite'))
    const worker = new IntakeWorker(source, store, {
      root: dir,
      clipJobs: { lockFilePath: join(dir, 'intake.lock') },
      runInspector: (src, tgt, p, opts) => inspect(src, tgt, p, {
        ...opts,
        invokeModel: async ({ prompt, images, onUsage }) => {
          onUsage?.({ input: 702, output: 24, total: 726, measured: true })
          firstLookPrompt = prompt
          firstLookImages = images ?? []
          return {
            problem: { sentence: 'Door counter needed verification.', quote: 'Lamp description.' },
            asked_for: { sentence: 'Verify count.mjs and door-lamp.mp4.', quote: 'Lamp description.' },
            topic: 'Door counter',
            line: 'The door counter lamp updates cleanly.',
            card_kind: 'simple',
            falsifying_tests: [
              { criterion_id: 'AC-01', hypothesis: 'Count fails', check_attempted: 'Checked count.mjs', result: 'confirmed_true', evidence_ids: ['ev-mjs'], note: 'Passed' },
              { criterion_id: 'AC-02', hypothesis: 'Lamp stays dark', check_attempted: 'Checked door-lamp.mp4 frames', result: 'confirmed_true', evidence_ids: ['ev-rec'], note: 'Passed' },
            ],
            findings: [
              { criterion_id: 'AC-01', state: 'pass', basis: 'independent', evidence_ids: ['ev-mjs'], opened_proof: 'count.mjs', needs_browser: false, disclosed: 'none', waiver_source: null, follow_up_card: null, follow_up_status: null, remaining_gap: null, action_beyond_owner_words: null, owner_decision_ref: null, note: 'Checked count.mjs' },
              { criterion_id: 'AC-02', state: 'pass', basis: 'independent', evidence_ids: ['ev-rec'], opened_proof: 'door-lamp.mp4 frames', needs_browser: true, disclosed: 'none', waiver_source: null, follow_up_card: null, follow_up_status: null, remaining_gap: null, action_beyond_owner_words: null, owner_decision_ref: null, note: 'Checked sampled recording frames' },
            ],
            omitted_criteria_caught: [],
            omitted_sources: [],
            proposed_action: 'accept',
            doubt: false,
            question_for: null,
            question_kind: null,
            open_question: null,
            needs_release: false,
            short_reason: 'Proven from opened script and sampled frames.',
            exact_consequence: 'Moves to Done.',
            key_question: null,
            proposed_next_action: null,
            playbook_refs_used: [],
            prompt_injection_detected: false,
          }
        },
      }),
      invokeSecondLook: async ({ prompt, onUsage }) => {
        onUsage?.({ input: 201, output: 31, total: 232, measured: true })
        secondLookPrompt = prompt
        return {
          criteria: [
            { criterion_id: 'AC-01', confirmed: true, note: 'Confirmed from count.mjs' },
            { criterion_id: 'AC-02', confirmed: true, note: 'Confirmed from frames' },
          ],
          line_supported: true,
          line_concern: null,
          concerns: [],
          summary: 'Confirmed.',
        }
      },
    })

    worker.observeListed([{ id: 'p-702', key: 'DEMO-702', title: pkt.card_title }])
    await worker.waitForIdle()
    worker.stop()

    expect(openCalls.get('att-mjs')).toBe(1)
    expect(openCalls.get('att-rec')).toBe(1)
    expect(firstLookImages.length).toBeGreaterThanOrEqual(2)
    expect(firstLookPrompt).toContain('"time_s":0')
    expect(firstLookPrompt).toContain('doorOpenCount = 1')
    expect(firstLookPrompt).not.toContain('cannot watch recordings')
    expect(firstLookPrompt).not.toContain('no browser allowed')
    expect(secondLookPrompt).not.toContain('Updated door-lamp.mp4 and count.mjs cleanly.')
    expect(secondLookPrompt).toContain('doorOpenCount = 1')
    expect(store.aiUsageRows()).toMatchObject([
      { kind: 'inspector', prompt_chars: firstLookPrompt.length, tokens_input: 702, tokens_total: 726 },
      { kind: 'second_look', prompt_chars: secondLookPrompt.length, tokens_input: 201, tokens_total: 232 },
    ])

    const saved = store.intakeVerdictForPacket(pkt)
    expect(saved?.verdict.recommendation.action).toBe('accept')
    const findingsList = (saved?.verdict.findings ?? []) as Array<{ state?: string; basis?: string; note?: string }>
    expect(findingsList.every(f => f.state === 'pass' && f.basis === 'independent')).toBe(true)
    expect(findingsList.some(f => String(f.note ?? '').includes('no browser allowed'))).toBe(false)
    expect(store.followUps().filter(f => !f.resolved_at)).toEqual([])
    store.close()
  }, 60_000)
})
