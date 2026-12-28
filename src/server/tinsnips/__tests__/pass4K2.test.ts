import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import ffmpegStatic from 'ffmpeg-static'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ReviewPacket, ReviewerVerdictRef } from '../../../shared/reviewPacket'
import { tinsnipsClipUsageOkSchema, tinsnipsQueueOkSchema } from '../../../shared/tinsnipsApi'
import { buildRelation } from '../chapters/plan'
import { diagramArrowSchema, runClipJobForCard } from '../chapters/clipJob'
import { ChapterService } from '../chapters/service'
import { evaluateBulkRule } from '../bulkRule'
import { IntakeWorker } from '../intake'
import { buildQueueAnswer } from '../queue'
import { runSecondLook, type SecondLookResult } from '../secondLook'
import { SnapshotKeeper } from '../snapshot'
import { MemoryCardSource, type CardSource, type OpenedMedia } from '../source'
import { TinsnipsStore, intakeVersionKey } from '../store'
import { TinsnipsApi } from '../api'
import { isUnstatedBuild } from '../chapters/plan'
import { inspectorProvedAll } from '../inspectorPlan'

const dirs: string[] = []

function makeRoot(config?: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), 'tinsnips-k2-'))
  dirs.push(dir)
  if (config) writeFileSync(join(dir, 'config.json'), JSON.stringify(config), 'utf8')
  return dir
}

afterEach(() => {
  vi.restoreAllMocks()
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function makePacket(cardKey: string, title = `Sample ${cardKey}`, overrides: Partial<ReviewPacket> = {}): ReviewPacket {
  return {
    schema: 'tinstar.review-packet.v1',
    card_key: cardKey,
    card_title: title,
    review_cycle_id: `rc-${cardKey}`,
    contract_version: null,
    build: { kind: 'app', revision: 'rev-1234', url: null },
    packet_version: `pkt-${cardKey}-1`,
    assembled_at: '2026-12-27T01:00:00Z',
    import_kind: 'live',
    related_cards: [],
    plan: [{
      criterion_id: 'AC-01',
      source_kind: 'listed' as const,
      outcome: { given: 'Initial view', when: 'Action runs', expect: 'Matches spec', fails_if: 'Does not match' },
      method: 'independent_check',
      setup: { environment: 'isolated', role: 'inspector', data: 'sample', equipment: 'read-only', steps: ['Run'] },
      proof_required: 'Independent evidence',
      reviewer: 'inspector:gpt-6.3-astra',
      owner_reserved: null,
      release_checks: [],
    }],
    evidence: [{
      evidence_id: 'ev-1',
      criterion_ids: ['AC-01'],
      role: 'inspector',
      environment: 'isolated',
      reported_by: 'inspector:gpt-6.3-astra',
      captured_at: '2026-12-27T01:01:00Z',
      build_revision: 'rev-1234',
      source: { kind: 'jira_attachment', id: 'att-1', url: null },
      access: { status: 'available', reason: null },
      media: [{ kind: 'image', url: 'https://example.invalid/shot.png', caption: 'shot.png' }],
    }],
    findings: [{
      criterion_id: 'AC-01',
      state: 'pass',
      basis: 'independent',
      verifier: 'inspector:gpt-6.3-astra',
      checked_at: '2026-12-27T01:02:00Z',
      evidence_ids: ['ev-1'],
      note: 'Verified.',
    }],
    recommendation: {
      action: 'accept',
      destination: 'Done',
      eligible: true,
      blockers: [],
      remaining_question: null,
      intent: `${title} line`,
      unmet_criterion_ids: [],
    },
    tin_snip: null,
    owner_choice: null,
    playback_position_s: 0,
    evidence_requests: [],
    comment_marks: [],
    coverage_notes: { comments_complete: true, attachments_status: 'available' },
    ...overrides,
  }
}

function makeVerdict(packet: ReviewPacket, overrides: Record<string, unknown> = {}): ReviewerVerdictRef {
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
    topic: 'Checkout',
    line: `${packet.card_title}.`,
    card_kind: 'simple',
    logged_at: '2026-12-27T01:05:00Z',
    model: 'gpt-6.3-astra',
    sandbox: 'read-only',
    ...overrides,
  } as ReviewerVerdictRef
}

function makeSecondLook(packet: ReviewPacket, verdict: ReviewerVerdictRef, overrides: Partial<SecondLookResult> = {}): SecondLookResult {
  return {
    card_key: packet.card_key,
    review_cycle_id: packet.review_cycle_id,
    packet_version: packet.packet_version,
    verdict_logged_at: verdict.logged_at,
    checked_at: '2026-12-27T01:06:00Z',
    model: 'gpt-6.3-astra',
    sandbox: 'read-only',
    criteria: packet.plan.map(c => ({ criterion_id: c.criterion_id, confirmed: true, note: 'Confirmed independently' })),
    line_supported: true,
    line_concern: null,
    concerns: [],
    summary: 'Confirmed',
    tokens: { input: 20, output: 10, cached: 5, total: 30, measured: true },
    ...overrides,
  }
}

function makeTestMedia(dir: string) {
  const ffmpeg = typeof ffmpegStatic === 'string' && ffmpegStatic.length > 0 ? ffmpegStatic : 'ffmpeg'
  const mp4A = join(dir, 'before.mp4')
  const mp4B = join(dir, 'after.mp4')
  const png = join(dir, 'shot.png')
  execFileSync(ffmpeg, [
    '-hide_banner', '-nostats', '-f', 'lavfi', '-i', 'color=c=0x102030:s=320x240:r=15:d=2',
    '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo:d=2',
    '-shortest', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-y', mp4A,
  ], { stdio: 'ignore' })
  execFileSync(ffmpeg, [
    '-hide_banner', '-nostats', '-f', 'lavfi', '-i', 'color=c=0x203040:s=320x240:r=15:d=2',
    '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo:d=2',
    '-shortest', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-y', mp4B,
  ], { stdio: 'ignore' })
  execFileSync(ffmpeg, [
    '-hide_banner', '-nostats', '-f', 'lavfi', '-i', 'color=c=0x2c4b3a:s=320x240:d=1',
    '-frames:v', '1', '-y', png,
  ], { stdio: 'ignore' })
  return { mp4ABytes: readFileSync(mp4A), mp4BBytes: readFileSync(mp4B), pngBytes: readFileSync(png) }
}

function makeTestWav(wavPath: string, durationS = 0.8) {
  mkdirSync(join(wavPath, '..'), { recursive: true })
  const sampleRate = 16000
  const samples = Math.floor(sampleRate * durationS)
  const dataSize = samples * 2
  const buf = Buffer.alloc(44 + dataSize)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + dataSize, 4)
  buf.write('WAVE', 8)
  buf.write('fmt ', 12)
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(sampleRate, 24)
  buf.writeUInt32LE(sampleRate * 2, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36)
  buf.writeUInt32LE(dataSize, 40)
  writeFileSync(wavPath, buf)
  return durationS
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

describe('Part K2 server fixes', () => {
  it('R3: prioritizes team reasons ahead of Preparing/Skipped and keeps local states behind them', () => {
    const packet = makePacket('DEMO-K201')
    const verdict = makeVerdict(packet)
    const slBad = makeSecondLook(packet, verdict, {
      criteria: [{ criterion_id: 'AC-01', confirmed: false, note: 'Proof does not show expectation' }],
    })
    const prepTeamFail = evaluateBulkRule({
      packet,
      readStatus: 'found',
      readComplete: true,
      hold: null,
      verdict,
      secondLook: slBad,
      skip: null,
      snipState: 'preparing',
    })
    expect(prepTeamFail.bucket).toBe('follow_up')

    const skipReturnHold = evaluateBulkRule({
      packet,
      readStatus: 'found',
      readComplete: true,
      hold: { kind: 'blocker', text: 'Returned by testing.' },
      verdict,
      secondLook: makeSecondLook(packet, verdict),
      skip: { operation_id: 'op-skip', scope: 'live', card_key: packet.card_key, review_cycle_id: packet.review_cycle_id, packet_version: packet.packet_version, path: 'later', reason: null },
      snipState: null,
    })
    expect(skipReturnHold.bucket).toBe('follow_up')

    const prepInWork = evaluateBulkRule({
      packet,
      readStatus: 'found',
      readComplete: true,
      hold: null,
      verdict: null,
      secondLook: null,
      skip: null,
      snipState: 'preparing',
      inWork: true,
    })
    expect(prepInWork.bucket).toBe('preparing')

    const skipUnreadable = evaluateBulkRule({
      packet,
      readStatus: 'found',
      readComplete: false,
      hold: null,
      verdict: null,
      secondLook: null,
      skip: { operation_id: 'op-skip', scope: 'live', card_key: packet.card_key, review_cycle_id: packet.review_cycle_id, packet_version: packet.packet_version, path: 'later', reason: null },
      snipState: null,
    })
    expect(skipUnreadable.bucket).toBe('skipped')
  })

  it('R4 & R23: rejects duplicate criterion entries in second look and shares build-revision helpers', async () => {
    const packet = makePacket('DEMO-K202')
    const verdict = makeVerdict(packet)
    const res = await runSecondLook({
      packet,
      verdict,
      textFiles: [],
      images: [],
      unopenedProof: [],
    }, {
      invokeModel: async () => ({
        criteria: [
          { criterion_id: 'AC-01', confirmed: true, note: 'ok' },
          { criterion_id: 'AC-01', confirmed: false, note: 'contradiction' },
        ],
        line_supported: true,
        line_concern: null,
        concerns: [],
        summary: 'duplicate criterion',
      }),
    })
    expect(res.criteria).toEqual([{
      criterion_id: 'AC-01',
      confirmed: false,
      note: 'Second look returned duplicate entries for this criterion.',
    }])
    expect(res.tokens.measured).toBe(false)

    const slWithDup = makeSecondLook(packet, verdict, {
      criteria: [
        { criterion_id: 'AC-01', confirmed: true, note: 'ok' },
        { criterion_id: 'AC-01', confirmed: false, note: 'contradiction' },
      ],
    })
    expect(inspectorProvedAll(packet, verdict, null, slWithDup)).toBe(false)
    expect(isUnstatedBuild('unreported')).toBe(true)
    expect(buildRelation('a7f05bc433', 'a7f05bc4336fb2de2d63')).toBe('same')
  })

  it('R5: rejects topic approval when result_version, verdict_at, or review_cycle_id changed after selection', async () => {
    const dir = makeRoot({
      ask: { ownerLogins: ['owner@example.ts.net'] },
      tinsnips: { intake: true, liveActions: true, no_write_hosts: ['demo-computer'], live_action_cards: ['DEMO-K203'] },
    })
    const packet = makePacket('DEMO-K203', 'Topic drift guard')
    const verdict = makeVerdict(packet)
    const liveStore = new TinsnipsStore(join(dir, 'live.sqlite'))
    const isoStore = new TinsnipsStore(join(dir, 'iso.sqlite'))
    const source = new MemoryCardSource('live', [packet], null)
    source.jiraTarget = {
      get: async () => ({ outcome: 'unavailable', card: null, error: 'none' }),
      listAttachments: async () => [],
      statusHistory: async () => null,
      transition: async () => ({ outcome: 'saved', card: { key: 'DEMO-K203', status: 'Done' } as never, receiptId: 'r-1' }),
      repairTransitionAudit: async () => ({ outcome: 'not-saved', message: 'none' }),
    } as never
    source.readFacts = async target => ({
      area: 'Checkout',
      card_url: `https://example.test/browse/${target.key}`,
      parent: null,
      has_blocker: false,
    })
    liveStore.completeIntakeResult({
      versionKey: intakeVersionKey(packet),
      packet,
      verdict,
      secondLook: makeSecondLook(packet, verdict),
      inspectorTokens: null,
      followUp: null,
      nowIso: '2026-12-27T01:05:00Z',
    })
    const api = new TinsnipsApi(source, new MemoryCardSource('isolated', []), liveStore, dir, isoStore, undefined, {
      whois: async () => ({ Node: { ComputedName: 'demo-phone', Name: 'demo-phone.sample.example.' } }),
      intake: { reviewsPerHour: 10 },
    })
    const q = tinsnipsQueueOkSchema.parse((await invokeApi(api, 'GET', '/api/tinsnips/queue?scope=live&wait=1')).json).data
    const topicCard = q.topics![0]!.cards[0]!
    const selectFrom = async (snapshotId: string, card: typeof topicCard, opId: string) => {
      const selRes = await invokeApi(api, 'POST', '/api/tinsnips/selection', {
        scope: 'live',
        purpose: 'topic',
        snapshot_id: snapshotId,
        operation_id: opId,
        items: [{
          card_key: card.card_key,
          packet_version: card.packet_version,
          text_version: card.text_version,
          result_version: card.result_version,
          comment_marks: card.comment_marks ?? [],
          verdict_at: card.verdict_at ?? null,
          question: card.owner_question ?? null,
        }],
        filter: null,
      })
      expect(selRes.status).toBe(200)
      return (selRes.json.data as { selection_id: string }).selection_id
    }

    // Case 1: verdict result_version changes before topic accept
    const selRv = await selectFrom(q.snapshot_id, topicCard, 'op-sel-k203-1')
    const alteredVerdict = makeVerdict(packet, {
      line: 'Updated summary wording on the same packet.',
      logged_at: topicCard.verdict_at,
    })
    liveStore.completeIntakeResult({
      versionKey: intakeVersionKey(packet),
      packet,
      verdict: alteredVerdict,
      secondLook: makeSecondLook(packet, alteredVerdict),
      inspectorTokens: null,
      followUp: null,
      nowIso: '2026-12-27T01:10:00Z',
    })
    const rvRes = await invokeApi(api, 'POST', '/api/tinsnips/approve', {
      operation_id: 'op-app-k203-1',
      selection_id: selRv,
      confirmed: true,
    })
    expect(rvRes.status).toBe(200)
    expect((rvRes.json.data as { items: Array<{ result: string; reason: string }> }).items[0]).toMatchObject({
      result: 'skipped',
      reason: 'The line changed. It stays on the list.',
    })

    // Case 2: verdict_at changes (with identical result_version) before topic accept
    const q2 = tinsnipsQueueOkSchema.parse((await invokeApi(api, 'GET', '/api/tinsnips/queue?scope=live&wait=1')).json).data
    const tc2 = q2.topics![0]!.cards[0]!
    const selVa = await selectFrom(q2.snapshot_id, tc2, 'op-sel-k203-2')
    const sameResultLaterVerdict = makeVerdict(packet, {
      line: tc2.line,
      logged_at: '2026-12-27T02:00:00Z',
    })
    liveStore.completeIntakeResult({
      versionKey: intakeVersionKey(packet),
      packet,
      verdict: sameResultLaterVerdict,
      secondLook: makeSecondLook(packet, sameResultLaterVerdict),
      inspectorTokens: null,
      followUp: null,
      nowIso: '2026-12-27T02:00:00Z',
    })
    const vaRes = await invokeApi(api, 'POST', '/api/tinsnips/approve', {
      operation_id: 'op-app-k203-2',
      selection_id: selVa,
      confirmed: true,
    })
    expect(vaRes.status).toBe(200)
    expect((vaRes.json.data as { items: Array<{ result: string; reason: string }> }).items[0]).toMatchObject({
      result: 'skipped',
      reason: 'The line changed. It stays on the list.',
    })

    // Case 3: review_cycle_id changes before topic accept
    const q3 = tinsnipsQueueOkSchema.parse((await invokeApi(api, 'GET', '/api/tinsnips/queue?scope=live&wait=1')).json).data
    const tc3 = q3.topics![0]!.cards[0]!
    const selRc = await selectFrom(q3.snapshot_id, tc3, 'op-sel-k203-3')
    const newCyclePacket = makePacket('DEMO-K203', 'Topic drift guard', { review_cycle_id: 'rc-DEMO-K203-2' })
    const newCycleVerdict = makeVerdict(newCyclePacket, { logged_at: '2026-12-27T02:05:00Z' })
    source.replace([newCyclePacket])
    liveStore.completeIntakeResult({
      versionKey: intakeVersionKey(newCyclePacket),
      packet: newCyclePacket,
      verdict: newCycleVerdict,
      secondLook: makeSecondLook(newCyclePacket, newCycleVerdict),
      inspectorTokens: null,
      followUp: null,
      nowIso: '2026-12-27T02:05:00Z',
    })
    const rcRes = await invokeApi(api, 'POST', '/api/tinsnips/approve', {
      operation_id: 'op-app-k203-3',
      selection_id: selRc,
      confirmed: true,
    })
    expect(rcRes.status).toBe(200)
    expect((rcRes.json.data as { items: Array<{ result: string }> }).items[0]).toMatchObject({
      result: 'skipped',
    })
    api.intake?.stop()
    liveStore.close()
    isoStore.close()
  })

  it('R8 & R9 & R16: cold small queue warms up in priority order, keeps phase-2 identical to one-pass with hidden cards, and loads listMedia even when poster image exists', async () => {
    const dir = makeRoot({
      ask: { ownerLogins: ['owner@example.ts.net'] },
      tinsnips: { intake: true, liveActions: true, no_write_hosts: ['demo-computer'], live_action_cards: ['DEMO-K210', 'DEMO-K211'] },
    })
    const store = new TinsnipsStore(join(dir, 'live.sqlite'))
    const packets: ReviewPacket[] = []
    for (let i = 1; i <= 20; i++) {
      const key = `DEMO-K${210 + i}`
      const base = makePacket(key, `Cold card ${i}`)
      const pkt = makePacket(key, `Cold card ${i}`, {
        evidence: [{
          evidence_id: `ev-${i}`,
          criterion_ids: ['AC-01'],
          role: 'inspector',
          environment: 'isolated',
          reported_by: 'inspector:gpt-6.3-astra',
          captured_at: '2026-12-27T01:01:00Z',
          build_revision: 'rev-1234',
          source: { kind: 'jira_attachment', id: `att-${i}`, url: null },
          access: { status: 'available', reason: null },
          media: [{ kind: 'image', url: `https://example.invalid/${i}.png`, caption: `shot-${i}.png` }],
        }],
        findings: base.findings.map(f => ({ ...f, evidence_ids: [`ev-${i}`] })),
      })
      packets.push(pkt)
      if (i <= 16) {
        const isFollowUp = i === 3 || i === 4
        const verdict = makeVerdict(pkt, i % 2 === 0 ? { topic: 'Checkout' } : { topic: undefined, card_kind: 'hard' })
        const sl = isFollowUp
          ? makeSecondLook(pkt, verdict, { criteria: [{ criterion_id: 'AC-01', confirmed: false, note: 'Missing' }] })
          : makeSecondLook(pkt, verdict)
        store.completeIntakeResult({
          versionKey: intakeVersionKey(pkt),
          packet: pkt,
          verdict,
          secondLook: sl,
          inspectorTokens: null,
          followUp: isFollowUp ? { kind: 'missing_proof', reason: 'Unconfirmed' } : null,
          nowIso: '2026-12-27T01:05:00Z',
        })
      }
    }

    let listMediaCalls = 0
    const source = new MemoryCardSource('live', packets, null)
    source.jiraTarget = { get: async () => ({ outcome: 'unavailable', card: null, error: 'none' }), listAttachments: async () => [], statusHistory: async () => null, transition: async () => ({ outcome: 'saved', card: {}, receiptId: 'x' }), repairTransitionAudit: async () => ({ outcome: 'not-saved', message: 'none' }) } as never
    source.readFacts = async target => ({ area: 'Checkout', card_url: `https://example.test/browse/${target.key}`, parent: null, has_blocker: false })
    source.listMedia = async (_t, pkt) => {
      listMediaCalls++
      return pkt ? [{ media_id: 'm-1', card_key: pkt.card_key, filename: 'clip.mp4', mime_type: 'video/mp4', size_bytes: 100, duration_s: 2, media_url: '/m-1', access: 'available', access_reason: null, current: true }] : []
    }
    const clips = new ChapterService({ dir: join(dir, 'chapters') })
    const keeper = new SnapshotKeeper(store, () => true, clips, dir)
    const twoPhase = await keeper.queue(source, { wait: true })
    expect(listMediaCalls).toBeGreaterThan(0)
    expect(twoPhase.answer.topics?.length).toBeGreaterThan(0)
    expect(twoPhase.answer.cards.length).toBe(14)
    const onePass = await buildQueueAnswer({ source, store, liveActions: true, clips, root: dir, intakeEnabled: true })
    expect((twoPhase.answer.topics ?? []).map(t => ({ name: t.name, cards: t.cards.map(c => c.card_key).sort() })))
      .toEqual((onePass.topics ?? []).map(t => ({ name: t.name, cards: t.cards.map(c => c.card_key).sort() })))
    expect(twoPhase.answer.counts).toEqual(onePass.counts)
    expect(twoPhase.answer.cards.map(c => c.card_key).sort()).toEqual(onePass.cards.map(c => c.card_key).sort())

    // R9: small queue (<= 5 cards) still emits early partial answer on slow reads, sorted by topic+liveAction first
    const smallDir = makeRoot({
      ask: { ownerLogins: ['owner@example.ts.net'] },
      tinsnips: { intake: true, liveActions: true, no_write_hosts: ['demo-computer'], live_action_cards: ['DEMO-S3'] },
    })
    const smallStore = new TinsnipsStore(join(smallDir, 'live.sqlite'))
    const sUnready = makePacket('DEMO-S1', 'Unready first on board')
    const sIndiv = makePacket('DEMO-S2', 'Individual second on board')
    const sTopicLive = makePacket('DEMO-S3', 'Topic with live action third on board')
    for (const [pkt, extra] of [
      [sIndiv, { card_kind: 'hard' }],
      [sTopicLive, { topic: 'Checkout' }],
    ] as const) {
      const v = makeVerdict(pkt, extra)
      smallStore.completeIntakeResult({
        versionKey: intakeVersionKey(pkt),
        packet: pkt,
        verdict: v,
        secondLook: makeSecondLook(pkt, v),
        inspectorTokens: null,
        followUp: null,
      })
    }
    const readOrder: string[] = []
    const smallSrc: CardSource = {
      kind: 'live',
      label: null,
      jiraTarget: source.jiraTarget,
      listReviewCards: async () => ({
        complete: true,
        expected: 3,
        reason: null,
        targets: [
          { key: sUnready.card_key, id: '1', title: sUnready.card_title },
          { key: sIndiv.card_key, id: '2', title: sIndiv.card_title },
          { key: sTopicLive.card_key, id: '3', title: sTopicLive.card_title },
        ],
      }),
      readPacket: async target => {
        readOrder.push(target.key)
        await new Promise(r => setTimeout(r, target.key === sTopicLive.card_key ? 20 : 450))
        return target.key === sTopicLive.card_key ? sTopicLive : target.key === sIndiv.card_key ? sIndiv : sUnready
      },
    }
    const smallKeeper = new SnapshotKeeper(smallStore, () => true, undefined, smallDir)
    const earlySnap = await smallKeeper.queue(smallSrc)
    expect(earlySnap.answer.refreshing).toBe(true)
    expect(readOrder).toEqual(['DEMO-S3', 'DEMO-S2'])
    await smallKeeper.queue(smallSrc, { wait: true })
    store.close()
    smallStore.close()
  })

  it('R11 & R12 & R13: rechecks A->B->A revert, retries failed initial packet read, queues concurrent board refreshes, and respects hourly/quota wake time', async () => {
    const dir = makeRoot({ ask: { ownerLogins: ['owner@example.ts.net'] }, tinsnips: { intake: true, reviewsPerHour: 1 } })
    const store = new TinsnipsStore(join(dir, 'live.sqlite'))
    let nowMs = Date.parse('2026-12-27T02:00:00Z')
    let version = 'A'
    let failReads = 0
    const inspectedVersions: string[] = []

    const makeVersionPacket = (v: string) => makePacket('DEMO-K240', `Card v${v}`, { packet_version: `pkt-${v}` })
    const src: CardSource = {
      kind: 'live',
      label: null,
      listReviewCards: async () => ({ complete: true, expected: 1, reason: null, targets: [{ key: 'DEMO-K240', id: '240', title: `Card v${version}` }] }),
      readPacket: async () => {
        if (failReads > 0) {
          failReads--
          throw new Error('transient jira error')
        }
        return makeVersionPacket(version)
      },
    }
    const worker = new IntakeWorker(src, store, {
      root: dir,
      reviewsPerHour: 10,
      retryDelaysMs: [50, 100, 200],
      quotaDelaysMs: [5000],
      now: () => nowMs,
      runInspector: async (_s, _t, packet) => {
        inspectedVersions.push(packet.packet_version)
        return makeVerdict(packet)
      },
      invokeSecondLook: async () => ({
        criteria: [{ criterion_id: 'AC-01', confirmed: true, note: 'ok' }],
        line_supported: true,
        line_concern: null,
        concerns: [],
        summary: 'Confirmed',
      }),
    })

    // R12: first read fails transiently -> retry scheduled with delay and succeeds when retried
    failReads = 1
    worker.observeListed([{ key: 'DEMO-K240', id: '240', title: 'Card vA', lastEdited: 'e1' }], undefined, true)
    await worker.waitForIdle()
    expect(inspectedVersions).toEqual([])
    nowMs += 60
    worker.wake()
    await worker.waitForIdle()
    expect(inspectedVersions).toEqual(['pkt-A'])

    // Move to B
    version = 'B'
    nowMs += 1000
    worker.observeListed([{ key: 'DEMO-K240', id: '240', title: 'Card vB', lastEdited: 'e2' }], undefined, true)
    await worker.waitForIdle()
    expect(inspectedVersions).toEqual(['pkt-A', 'pkt-B'])

    // R11: revert back to A -> MUST recheck A instead of restoring stale verdict A
    version = 'A'
    nowMs += 1000
    worker.observeListed([{ key: 'DEMO-K240', id: '240', title: 'Card vA', lastEdited: 'e3' }], undefined, true)
    await worker.waitForIdle()
    expect(inspectedVersions).toEqual(['pkt-A', 'pkt-B', 'pkt-A'])

    // R13: overdue retry_wait under hourly limit schedules timer at future hourly slot, not 10ms
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')
    const pRate = makePacket('DEMO-K241', 'Rate limited card')
    const keyRate = intakeVersionKey(pRate)
    store.enqueueIntakeJob({
      version_key: keyRate,
      card_key: 'DEMO-K241',
      review_cycle_id: pRate.review_cycle_id,
      packet_version: pRate.packet_version,
      text_version: pRate.card_title,
      comments_hash: 'none',
      nowIso: new Date(nowMs).toISOString(),
    })
    store.markIntakeJobRunning(keyRate, new Date(nowMs).toISOString())
    store.rescheduleIntakeJob(keyRate, new Date(nowMs - 5_000).toISOString(), 'overdue retry', new Date(nowMs).toISOString())
    // Insert hourly log entry so hourly limit of 1 is hit for the next hour
    store.db.prepare('INSERT INTO intake_hourly_log (card_key, version_key, started_at) VALUES (?, ?, ?)')
      .run('DEMO-K240', intakeVersionKey(makeVersionPacket('A')), new Date(nowMs - 10_000).toISOString())
    const workerLimited = new IntakeWorker(new MemoryCardSource('live', [pRate]), store, {
      root: dir,
      reviewsPerHour: 1,
      now: () => nowMs,
      runInspector: async () => { throw new Error('Should not run while rate-limited') },
    })
    workerLimited.wake()
    await workerLimited.waitForIdle()
    const scheduledDelay = setTimeoutSpy.mock.calls.at(-1)?.[1] as number | undefined
    expect(scheduledDelay).toBeGreaterThan(3_000_000)

    // R12: concurrent refreshIntakeFromBoard coalesces into one follow-up pass rather than dropping
    let boardLists = 0
    let releaseList!: () => void
    const listGate = new Promise<void>(r => { releaseList = r })
    const apiSource: CardSource = {
      kind: 'live',
      label: null,
      listReviewCards: async () => {
        boardLists++
        if (boardLists === 1) await listGate
        return { complete: true, expected: 0, reason: null, targets: [] }
      },
      readPacket: async () => makePacket('DEMO-NONE'),
    }
    const api = new TinsnipsApi(apiSource, new MemoryCardSource('isolated', []), store, dir, new TinsnipsStore(join(dir, 'iso.sqlite')), undefined, {
      intake: { reviewsPerHour: 1 },
    })
    const first = api.refreshIntakeFromBoard()
    const second = api.refreshIntakeFromBoard()
    const third = api.refreshIntakeFromBoard()
    releaseList()
    await Promise.all([first, second, third])
    await vi.waitFor(() => {
      expect(boardLists).toBe(2)
    })

    worker.stop()
    workerLimited.stop()
    api.intake?.stop()
    store.close()
  })

  it('R15 & R17 & R18: enforces confirmed Before/After, null diagram arrow labels, and durable measured vs estimated ai_usage across drop and midnight', async () => {
    const dir = makeRoot()
    const { mp4ABytes, mp4BBytes } = makeTestMedia(dir)
    expect(diagramArrowSchema.parse({ from: 'a', to: 'b', label: null })).toEqual({ from: 'a', to: 'b', label: null })

    const packet = makePacket('DEMO-K250', 'Video proof check')
    packet.evidence[0]!.source = { kind: 'jira_attachment', id: 'm-after', url: null }
    packet.evidence[0]!.media = [{ kind: 'video', url: 'after.mp4', caption: 'after.mp4' }]
    const verdict = makeVerdict(packet)
    const target = { key: packet.card_key, id: '250', title: packet.card_title }
    const mediaList = [
      { media_id: 'm-before', card_key: packet.card_key, filename: 'before.mp4', mime_type: 'video/mp4', size_bytes: mp4ABytes.length, duration_s: 2, media_url: '/m-before', access: 'available' as const, access_reason: null, current: true },
      { media_id: 'm-after', card_key: packet.card_key, filename: 'after.mp4', mime_type: 'video/mp4', size_bytes: mp4BBytes.length, duration_s: 2, media_url: '/m-after', access: 'available' as const, access_reason: null, current: true },
    ]
    const source: CardSource = {
      kind: 'live',
      label: null,
      listReviewCards: async () => ({ complete: true, expected: 1, reason: null, targets: [target] }),
      readPacket: async () => packet,
      listMedia: async () => mediaList,
      openMedia: async (_t, id): Promise<OpenedMedia> => ({
        status: 200,
        headers: { 'Content-Type': 'video/mp4' },
        body: id === 'm-before' ? mp4ABytes : mp4BBytes,
        closedReason: null,
      }),
    }
    const chapters = new ChapterService({ dir: join(dir, 'chapters') })

    // 1) After-only confirmed downgrades before_after -> walkthrough with 'Verified result', dropping unconfirmed 'before' sentence
    const usages: Array<{ kind: 'clip_plan' | 'clip_verify'; tokens: { total: number; measured?: boolean } }> = []
    const afterOnly = await runClipJobForCard({
      source,
      target,
      packet,
      verdict,
      cardKind: 'visual',
      chapters,
      dir: join(dir, 'chapters-after'),
      resultVersion: 'rv-after',
      invokePlanner: async () => ({
        tokens: { input: 100, output: 20, total: 120, measured: false },
        output: {
          kind: 'before_after',
          title: 'After proof',
          sentences: [
            { text: 'Before state unclear.', side: 'before', media_id: 'm-before', start_s: 0, end_s: 1.5, quote: null, diagram: null },
            { text: 'Menu opens smoothly now.', side: 'after', media_id: 'm-after', start_s: 0, end_s: 1.5, quote: null, diagram: null },
          ],
          missing_proof: null,
        },
      }),
      invokeVerifier: async () => ({
        tokens: { input: 50, output: 10, total: 60, measured: true },
        output: {
          sentences: [
            { sentence_index: 0, confirmed: true, side_confirmed: false, verified_text: null, note: 'Unconfirmed before' },
            { sentence_index: 1, confirmed: true, side_confirmed: true, verified_text: null, note: 'After confirmed' },
          ],
          private_data_media_ids: [],
        },
      }),
      speak: async (_t, p) => makeTestWav(p, 0.7),
      onUsage: entry => usages.push(entry),
    })
    expect(afterOnly.ok).toBe(true)
    expect(afterOnly.kind).toBe('walkthrough')
    expect(usages).toEqual([
      { kind: 'clip_plan', tokens: { input: 100, output: 20, total: 120, measured: false } },
      { kind: 'clip_verify', tokens: { input: 50, output: 10, total: 60, measured: true } },
    ])

    // 2) Before-only confirmed falls back instead of pretending After passed
    const beforeOnly = await runClipJobForCard({
      source,
      target,
      packet,
      verdict,
      cardKind: 'visual',
      chapters: new ChapterService({ dir: join(dir, 'chapters-before') }),
      dir: join(dir, 'chapters-before'),
      resultVersion: 'rv-before',
      invokePlanner: async () => ({
        tokens: { input: 80, output: 20, total: 100, measured: true },
        output: {
          kind: 'before_after',
          title: 'Before only',
          sentences: [
            { text: 'Old screen froze.', side: 'before', media_id: 'm-before', start_s: 0, end_s: 1.5, quote: null, diagram: null },
          ],
          missing_proof: null,
        },
      }),
      invokeVerifier: async () => ({
        tokens: { input: 40, output: 10, total: 50, measured: true },
        output: {
          sentences: [{ sentence_index: 0, confirmed: true, side_confirmed: true, verified_text: null, note: 'Before only' }],
          private_data_media_ids: [],
        },
      }),
      speak: async (_t, p) => makeTestWav(p, 0.7),
    })
    expect(beforeOnly.ok).toBe(false)
    expect(beforeOnly.noProof).toBe(true)

    // R18: ai_usage preserves original day across dropClipJob / next day & separates measured vs estimated
    const store = new TinsnipsStore(join(dir, 'usage.sqlite'))
    store.recordAiUsage({ day: '2026-12-26', cardKey: 'DEMO-K250', kind: 'clip_plan', tokens: { input: 100, output: 20, total: 120, measured: false }, recordedAt: '2026-12-26T23:59:50Z' })
    store.recordAiUsage({ day: '2026-12-27', cardKey: 'DEMO-K250', kind: 'clip_verify', tokens: { input: 50, output: 10, total: 60, measured: true }, recordedAt: '2026-12-27T00:00:10Z' })
    const job = store.enqueueClipJob({ card_key: 'DEMO-K250', review_cycle_id: 'rc', packet_version: 'p1', result_version: 'rv1', nowIso: '2026-12-26T23:59:50Z' })
    store.dropClipJob(job.job_key)
    const day1 = tinsnipsClipUsageOkSchema.shape.data.parse(store.todayClipUsage('2026-12-26', 20))
    const day2 = tinsnipsClipUsageOkSchema.shape.data.parse(store.todayClipUsage('2026-12-27', 20))
    expect(day1.tokens.total).toBe(120)
    expect(day1.estimated_tokens).toMatchObject({ total: 120 })
    expect(day1.measured_tokens).toMatchObject({ total: 0 })
    expect(day2.tokens.total).toBe(60)
    expect(day2.measured_tokens).toMatchObject({ total: 60 })
    expect(day2.estimated_tokens).toMatchObject({ total: 0 })
    expect(existsSync(join(dir, 'chapters-after', 'clips'))).toBe(true)
    store.close()
  }, 60_000)
})
