import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import type { ReviewPacket, ReviewerVerdictRef } from '../../../shared/reviewPacket'
import type { TinsnipsCardAnswer, TinsnipsQueueAnswer } from '../../../shared/tinsnipsApi'
import type { JiraWork } from '../../reconciliation/jiraWork'
import { TinsnipsApi } from '../api'
import { evaluateBulkRule, secondLookPassed } from '../bulkRule'
import type { SecondLookResult } from '../secondLook'
import { MemoryCardSource } from '../source'
import { TinsnipsStore } from '../store'

const tempDirs: string[] = []
const apis: TinsnipsApi[] = []
const stores: TinsnipsStore[] = []
function makeRoot(config?: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), 'tinsnips-sl-remark-'))
  tempDirs.push(dir)
  if (config) {
    writeFileSync(join(dir, 'config.json'), JSON.stringify(config, null, 2), 'utf8')
  }
  return dir
}

afterEach(async () => {
  for (const api of apis.splice(0)) {
    api.intake?.stop()
    await api.intake?.waitForIdle()
  }
  for (const store of stores.splice(0)) store.close()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makePacket(overrides: Partial<ReviewPacket> = {}): ReviewPacket {
  return {
    schema: 'tinstar.review-packet.v1',
    card_key: 'DEMO-850',
    card_title: 'Verify calibration log check',
    review_cycle_id: 'rc-850-1',
    contract_version: null,
    build: { kind: 'app', revision: 'rev-850', url: null },
    packet_version: 'pkt-850-1',
    assembled_at: '2026-12-27T10:00:00Z',
    import_kind: 'live',
    related_cards: [],
    plan: [
      {
        criterion_id: 'AC-01',
        outcome: { given: 'Log uploaded', when: 'Check runs', expect: 'Shows calibrated status', fails_if: 'Status stays unknown' },
        method: 'independent_check',
        setup: { environment: 'isolated', role: 'inspector', data: 'sample', equipment: 'read-only', steps: ['Check log'] },
        proof_required: 'Calibration log',
        reviewer: 'inspector:gpt-6.3-astra',
        owner_reserved: null,
        release_checks: [],
      },
    ],
    evidence: [
      {
        evidence_id: 'ev-850',
        criterion_ids: ['AC-01'],
        role: 'inspector',
        environment: 'isolated',
        reported_by: 'inspector:gpt-6.3-astra',
        captured_at: '2026-12-27T10:02:00Z',
        build_revision: 'rev-850',
        source: { kind: 'jira_attachment', id: 'att-850', url: null },
        access: { status: 'available', reason: null },
        media: [{ kind: 'file', url: 'https://example.invalid/cal.log', caption: 'cal.log' }],
      },
    ],
    findings: [
      {
        criterion_id: 'AC-01',
        state: 'pass',
        basis: 'independent',
        verifier: 'inspector:gpt-6.3-astra',
        checked_at: '2026-12-27T10:03:00Z',
        evidence_ids: ['ev-850'],
        note: 'Verified calibrated status in cal.log.',
      },
    ],
    recommendation: {
      action: 'accept',
      destination: 'Done',
      eligible: true,
      blockers: [],
      remaining_question: null,
      intent: 'Calibration status reports cleanly.',
      unmet_criterion_ids: [],
    },
    tin_snip: null,
    owner_choice: null,
    playback_position_s: 0,
    evidence_requests: [],
    comment_marks: [{ id: 'c1', at: '2026-12-27T09:50:00Z', hash: 'h1' }],
    coverage_notes: { comments_complete: true, attachments_status: 'available' },
    ...overrides,
  }
}

function makeVerdict(packet: ReviewPacket): ReviewerVerdictRef {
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
    topic: 'Calibration',
    line: 'Calibration status updates cleanly after saving.',
    card_kind: 'simple',
    logged_at: '2026-12-27T10:05:00Z',
    model: 'gpt-6.3-astra',
    sandbox: 'read-only',
  } as unknown as ReviewerVerdictRef
}

function makeSecondLook(
  packet: ReviewPacket,
  verdict: ReviewerVerdictRef,
  overrides: Partial<SecondLookResult> = {},
): SecondLookResult {
  return {
    criteria: packet.plan.map(item => ({ criterion_id: item.criterion_id, confirmed: true, note: 'Confirmed in cal.log.' })),
    line_supported: true,
    line_concern: null,
    concerns: [],
    summary: 'All criteria confirmed.',
    card_key: packet.card_key,
    review_cycle_id: packet.review_cycle_id,
    packet_version: packet.packet_version,
    verdict_logged_at: verdict.logged_at,
    checked_at: '2026-12-27T10:06:00Z',
    model: 'gpt-6.3-astra',
    sandbox: 'read-only',
    tokens: { input: 50, output: 20, total: 70 },
    ...overrides,
  }
}

function fakeJira(): JiraWork {
  return {
    get: async () => ({ outcome: 'unavailable', card: null, error: 'none' }),
    listAttachments: async () => [],
    statusHistory: async () => null,
    transition: async (w: { card_id: string }) => ({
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

describe('Second look side remarks stay in Individual and never hide or enter Bulk', () => {
  it('separates side remarks in secondLookPassed and classifies them as individual in evaluateBulkRule', () => {
    const packet = makePacket()
    const verdict = makeVerdict(packet)

    const detail = 'Older attachment details. '.repeat(12).trim()
    const remark = `The current log is readable. I could not verify the older attachment. ${detail}`
    const remarkSecondLook = makeSecondLook(packet, verdict, {
      concerns: ['The current log is readable.\nI could not verify the older attachment.', detail],
    })
    expect(secondLookPassed(packet, verdict, remarkSecondLook)).toEqual({
      ok: true,
      remark,
    })
    expect(evaluateBulkRule({
      packet,
      readStatus: 'found',
      readComplete: true,
      hold: null,
      verdict,
      secondLook: remarkSecondLook,
      skip: null,
      snipState: null,
    })).toMatchObject({
      bucket: 'individual',
      eligible: false,
      destination: 'Done',
      secondLookRemark: remark,
      followUp: null,
    })

    // Unsupported summary line still goes to follow_up (concern).
    const unsupportedLineSecondLook = makeSecondLook(packet, verdict, {
      line_supported: false,
      line_concern: 'Summary claims extra retry behavior.',
      concerns: ['Older attachment unreadable.'],
    })
    expect(secondLookPassed(packet, verdict, unsupportedLineSecondLook)).toEqual({
      ok: false,
      kind: 'concern',
      reason: 'Summary claims extra retry behavior.',
    })
    expect(evaluateBulkRule({
      packet,
      readStatus: 'found',
      readComplete: true,
      hold: null,
      verdict,
      secondLook: unsupportedLineSecondLook,
      skip: null,
      snipState: null,
    })).toMatchObject({
      bucket: 'follow_up',
      eligible: false,
      followUp: { kind: 'concern' },
    })

    // Unconfirmed criterion still goes to follow_up (disagreement).
    const unconfirmedSecondLook = makeSecondLook(packet, verdict, {
      criteria: [{ criterion_id: 'AC-01', confirmed: false, note: 'Missing proof.' }],
      concerns: ['Side note.'],
    })
    expect(secondLookPassed(packet, verdict, unconfirmedSecondLook)).toEqual({
      ok: false,
      kind: 'disagreement',
      reason: 'Missing proof.',
    })
    expect(evaluateBulkRule({
      packet,
      readStatus: 'found',
      readComplete: true,
      hold: null,
      verdict,
      secondLook: unconfirmedSecondLook,
      skip: null,
      snipState: null,
    })).toMatchObject({
      bucket: 'follow_up',
      eligible: false,
      followUp: { kind: 'disagreement' },
    })
  })

  it('opens no follow-up, shows the remark only in Individual detail, refuses bulk accept, and allows single accept', async () => {
    const dir = makeRoot({
      ask: { ownerLogins: ['owner@example.ts.net'] },
      tinsnips: {
        intake: true,
        liveActions: true,
        no_write_hosts: ['demo-computer'],
        live_action_cards: ['DEMO-850', 'DEMO-851'],
      },
    })

    const pktRemark = makePacket({ card_key: 'DEMO-850', review_cycle_id: 'rc-850-1', packet_version: 'pkt-850-1' })
    const pktBadLine = makePacket({ card_key: 'DEMO-851', review_cycle_id: 'rc-851-1', packet_version: 'pkt-851-1' })
    const source = new MemoryCardSource('live', [pktRemark, pktBadLine], null)
    source.jiraTarget = fakeJira()
    source.readFacts = async target => ({
      area: 'Calibration',
      card_url: `https://example.invalid/browse/${target.key}`,
      parent: null,
      has_blocker: false,
    })

    const store = new TinsnipsStore(join(dir, 't.sqlite'))
    const isoStore = new TinsnipsStore(join(dir, 'iso.sqlite'))
    stores.push(store, isoStore)
    const api = new TinsnipsApi(source, new MemoryCardSource('isolated', []), store, dir, isoStore, undefined, {
      whois: async () => ({ Node: { ComputedName: 'demo-phone', Name: 'demo-phone.sample.example.' } }),
      intake: {
        runInspector: async (_src, _target, packet) => makeVerdict(packet),
        invokeSecondLook: async ({ cardKey }) => ({
          criteria: [{ criterion_id: 'AC-01', confirmed: true, note: 'Confirmed in cal.log.' }],
          line_supported: cardKey === 'DEMO-850',
          line_concern: cardKey === 'DEMO-851' ? 'Summary claims behavior not shown in cal.log.' : null,
          concerns: cardKey === 'DEMO-850' ? ['Could not verify the older attachment note. Extra detail here.', 'Another\nconcern.'] : [],
          summary: 'Checked.',
        }),
      },
    })
    apis.push(api)

    await invokeApi(api, 'GET', '/api/tinsnips/queue?scope=live&wait=1')
    await api.intake!.waitForIdle()

    const tracked = store.latestIntakeVerdictForCard(pktRemark.card_key)!
    expect(store.hasOpenFollowUpForVersion(tracked.card_key, tracked.version_key)).toBe(false)
    store.saveFollowUp({
      card_key: tracked.card_key,
      version_key: tracked.version_key,
      review_cycle_id: tracked.review_cycle_id,
      packet_version: tracked.packet_version,
      kind: 'concern',
      reason: 'Could not verify the older attachment note.',
      recorded_at: tracked.logged_at,
    })
    expect(store.hasOpenFollowUpForVersion(tracked.card_key, tracked.version_key)).toBe(true)
    expect(await api.intake!.syncObservedTargets()).toBe(0)
    expect(store.hasOpenFollowUpForVersion(tracked.card_key, tracked.version_key)).toBe(false)

    // Only DEMO-851 (unsupported line) opens a concern follow-up; DEMO-850 does not.
    const followUpsRes = await invokeApi(api, 'GET', '/api/tinsnips/follow-ups?scope=live')
    expect(followUpsRes.status).toBe(200)
    const followItems = (followUpsRes.json.data as { items: Array<{ card_key: string; kind: string }> }).items
    expect(followItems.map(item => `${item.card_key}:${item.kind}`)).toEqual(['DEMO-851:concern'])

    // Queue shows DEMO-850 in Individual (needs_input), never in Bulk topics, and hides DEMO-851.
    const qRes = await invokeApi(api, 'GET', '/api/tinsnips/queue?scope=live&wait=1')
    expect(qRes.status).toBe(200)
    const q = qRes.json.data as TinsnipsQueueAnswer
    expect(q.topics ?? []).toEqual([])
    expect(q.cards.map(c => c.card_key)).toEqual(['DEMO-850'])
    const row = q.cards[0]!
    expect(row.bucket).toBe('needs_input')
    expect(row.eligible).toBe(false)
    expect(row.topic).toBeNull()

    // Card detail carries second_look_remark.
    const cardRes = await invokeApi(api, 'GET', '/api/tinsnips/card/DEMO-850?scope=live')
    expect(cardRes.status).toBe(200)
    const cardAnswer = cardRes.json.data as TinsnipsCardAnswer
    expect(cardAnswer.second_look_remark).toBe('Could not verify the older attachment note. Extra detail here. Another concern.')
    expect(cardAnswer.bucket).toBe('needs_input')
    expect(cardAnswer.eligible).toBe(false)

    // Bulk (batch and topic) selection must refuse DEMO-850.
    const batchSel = await invokeApi(api, 'POST', '/api/tinsnips/selection', {
      scope: 'live',
      operation_id: 'sel-batch-850',
      snapshot_id: q.snapshot_id,
      purpose: 'batch',
      filter: null,
      items: [{
        card_key: row.card_key,
        target_id: row.target_id,
        packet_version: row.packet_version,
        text_version: row.text_version,
        result_version: row.result_version,
        comment_marks: row.comment_marks,
        verdict_at: row.verdict_at,
        question: row.owner_question ?? null,
      }],
    })
    expect(batchSel.status).toBe(409)

    const topicSel = await invokeApi(api, 'POST', '/api/tinsnips/selection', {
      scope: 'live',
      operation_id: 'sel-topic-850',
      snapshot_id: q.snapshot_id,
      purpose: 'topic',
      filter: null,
      items: [{
        card_key: row.card_key,
        target_id: row.target_id,
        packet_version: row.packet_version,
        text_version: row.text_version,
        result_version: row.result_version,
        comment_marks: row.comment_marks,
        verdict_at: row.verdict_at,
        question: row.owner_question ?? null,
      }],
    })
    expect(topicSel.status).toBe(200)
    expect(topicSel.json.data).toMatchObject({
      items: [],
      refused: [expect.objectContaining({ card_key: 'DEMO-850' })],
    })

    // Single selection and approval must succeed.
    const singleSel = await invokeApi(api, 'POST', '/api/tinsnips/selection', {
      scope: 'live',
      operation_id: 'sel-single-850',
      snapshot_id: q.snapshot_id,
      purpose: 'single',
      filter: null,
      items: [{
        card_key: row.card_key,
        target_id: row.target_id,
        packet_version: row.packet_version,
        text_version: row.text_version,
        result_version: row.result_version,
        comment_marks: row.comment_marks,
        verdict_at: row.verdict_at,
        question: row.owner_question ?? null,
      }],
    })
    expect(singleSel.status).toBe(200)
    const selectionId = (singleSel.json.data as { selection_id: string }).selection_id
    const approveRes = await invokeApi(api, 'POST', '/api/tinsnips/approve', {
      scope: 'live',
      operation_id: 'apr-single-850',
      selection_id: selectionId,
      confirmed: true,
    })
    expect(approveRes.status).toBe(200)
    expect((approveRes.json.data as { items: Array<{ result: string }> }).items[0]?.result).toBe('accepted')
  })
})
