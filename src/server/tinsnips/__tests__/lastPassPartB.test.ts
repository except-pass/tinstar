import { seedAutomaticResult } from './liveApi'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import ffmpegStatic from 'ffmpeg-static'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ReviewPacket, ReviewerVerdictRef } from '../../../shared/reviewPacket'
import type { JiraWork } from '../../reconciliation/jiraWork'
import { buildReviewerPrompt } from '../../inspector/reviewer/runner'
import type { RawWorkComment } from '../../inspector/reviewer/types'
import { TinsnipsApi } from '../api'
import { loadTinsnipsConfigSync } from '../config'
import { IntakeWorker } from '../intake'
import { buildSecondLookPrompt } from '../secondLook'
import { MemoryCardSource } from '../source'
import { TinsnipsStore, intakeVersionKey } from '../store'

const tempDirs: string[] = []
function makeRoot(config?: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), 'tinsnips-last-b-'))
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
    card_key: 'DEMO-801',
    card_title: 'Verify board arrival and clip retry',
    review_cycle_id: 'rc-801-1',
    contract_version: null,
    build: { kind: 'app', revision: 'rev-801', url: null },
    packet_version: 'pkt-801-1',
    assembled_at: '2026-12-26T10:00:00Z',
    import_kind: 'live',
    related_cards: [],
    plan: [
      {
        criterion_id: 'AC-01',
        source_kind: 'listed' as const,
        outcome: { given: 'Board updates', when: 'Sync runs', expect: 'Card is queued once per version', fails_if: 'Skipped or duplicated' },
        method: 'independent_check',
        setup: { environment: 'isolated', role: 'inspector', data: 'sample', equipment: 'read-only', steps: ['Check sync'] },
        proof_required: 'Screenshot or log',
        reviewer: 'inspector:gpt-6.3-astra',
        owner_reserved: null,
        release_checks: [],
      },
    ],
    evidence: [
      {
        evidence_id: 'ev-cur',
        criterion_ids: ['AC-01'],
        role: 'worker',
        environment: 'isolated',
        reported_by: 'worker',
        captured_at: '2026-12-26T10:00:00Z',
        build_revision: 'rev-801',
        source: { kind: 'jira_attachment', id: 'm-pic', url: null },
        access: { status: 'available', reason: null },
        media: [{ kind: 'image', url: 'pic.png', caption: 'pic.png' }],
      },
    ],
    findings: [],
    recommendation: {
      action: 'accept',
      destination: 'Done',
      eligible: true,
      blockers: [],
      remaining_question: null,
      intent: 'Synced cleanly.',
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

function makeVerdict(packet: ReviewPacket, overrides: Partial<ReviewerVerdictRef & { topic: string; line: string; card_kind: 'visual' | 'hard' | 'simple' }> = {}): ReviewerVerdictRef {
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
      evidence_ids: [packet.evidence[0]?.evidence_id ?? 'ev-cur'],
      note: 'Verified',
    })),
    recommendation: packet.recommendation,
    topic: 'Queue arrivals',
    line: 'Queued reviews handle arrivals cleanly.',
    card_kind: 'simple',
    ...overrides,
  } as ReviewerVerdictRef
}

function makeTestWav(wavPath: string, durationS = 0.8) {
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

describe('Last pass Part B: arrivals, prompt trimming, hourly limits, and clip job recovery', () => {
  it('Point 5: processes arrivals, edits, and repeated refreshes with no page open into one job per version', async () => {
    const dir = makeRoot({ tinsnips: { intake: true, reviews_per_hour: 20 } })
    const pktV1 = makePacket({ card_key: 'DEMO-801', packet_version: 'pkt-801-1' })
    const pktV2 = makePacket({ card_key: 'DEMO-801', packet_version: 'pkt-801-2', card_title: 'Verify edited arrival' })
    const src = new MemoryCardSource('live', [pktV1], null)
    const origList = src.listReviewCards.bind(src)
    let targetEdit = '2026-12-26T10:00:00Z'
    src.listReviewCards = async () => {
      const listed = await origList()
      return {
        ...listed,
        targets: listed.targets.map(t => ({ ...t, lastEdited: targetEdit })),
      }
    }

    const store = new TinsnipsStore(join(dir, 'live.sqlite'))
    const reviewedVersions: string[] = []
    const api = new TinsnipsApi(src, new MemoryCardSource('isolated', []), store, dir, new TinsnipsStore(join(dir, 'iso.sqlite')), undefined, {
      intake: {
        runInspector: async (_s, _t, p) => {
          reviewedVersions.push(p.packet_version)
          return makeVerdict(p)
        },
        invokeSecondLook: async () => ({ criteria: [{ criterion_id: 'AC-01', confirmed: true, note: 'ok' }], line_supported: true, line_concern: null, concerns: [], summary: 'ok' }),
      },
    })

    // Board refresh #1 & repeat #2 without opening any /api/tinsnips/queue page
    await api.refreshIntakeFromBoard()
    await api.intake!.waitForIdle()
    await api.refreshIntakeFromBoard()
    await api.intake!.waitForIdle()
    expect(reviewedVersions).toEqual(['pkt-801-1'])
    await vi.waitFor(() => expect(store.latestSnapshot('live')?.payload).toMatchObject({
      cards: [expect.objectContaining({ packet_version: pktV1.packet_version })],
    }))

    // Card changes while still no page open -> edited version gets one new job; repeat stays 1
    src.replace([pktV2])
    targetEdit = '2026-12-26T10:05:00Z'
    await api.refreshIntakeFromBoard()
    await api.intake!.waitForIdle()
    await api.refreshIntakeFromBoard()
    await api.intake!.waitForIdle()
    expect(reviewedVersions).toEqual(['pkt-801-1', 'pkt-801-2'])
    await vi.waitFor(() => expect(store.latestSnapshot('live')?.payload).toMatchObject({
      cards: [expect.objectContaining({ packet_version: pktV2.packet_version })],
    }))
    expect(store.allIntakeJobs().map(j => j.packet_version)).toEqual(['pkt-801-1', 'pkt-801-2'])

    api.intake!.stop()
    store.close()

    // Restart with no lastEdited in the list: changed text creates 1 new job; unchanged creates 0
    const restartDir = makeRoot({ tinsnips: { intake: true, reviews_per_hour: 50 } })
    const restartDb = join(restartDir, 'restart.sqlite')
    const basePkt = makePacket({ card_key: 'DEMO-805', packet_version: 'pkt-805-1' })
    const unchangedSrc = new MemoryCardSource('live', [basePkt], null)
    const runStore1 = new TinsnipsStore(restartDb)
    const ranRestart: string[] = []
    const worker1 = new IntakeWorker(unchangedSrc, runStore1, {
      root: restartDir,
      runInspector: async (_s, _t, p) => {
        ranRestart.push(p.card_title)
        return makeVerdict(p)
      },
      invokeSecondLook: async () => ({ criteria: [{ criterion_id: 'AC-01', confirmed: true, note: 'ok' }], line_supported: true, line_concern: null, concerns: [], summary: 'ok' }),
    })
    worker1.observeListed([{ id: '805', key: 'DEMO-805', title: basePkt.card_title }])
    await worker1.waitForIdle()
    expect(ranRestart).toEqual(['Verify board arrival and clip retry'])
    expect(runStore1.allIntakeJobs()).toHaveLength(1)
    worker1.stop()
    await worker1.waitForIdle()
    runStore1.close()

    // Restart 2: no lastEdited, same card text -> 0 new jobs
    const runStore2 = new TinsnipsStore(restartDb)
    const worker2 = new IntakeWorker(unchangedSrc, runStore2, {
      root: restartDir,
      runInspector: async (_s, _t, p) => {
        ranRestart.push(p.card_title)
        return makeVerdict(p)
      },
      invokeSecondLook: async () => ({ criteria: [{ criterion_id: 'AC-01', confirmed: true, note: 'ok' }], line_supported: true, line_concern: null, concerns: [], summary: 'ok' }),
    })
    worker2.observeListed([{ id: '805', key: 'DEMO-805', title: basePkt.card_title }])
    await worker2.waitForIdle()
    expect(ranRestart).toEqual(['Verify board arrival and clip retry'])
    expect(runStore2.allIntakeJobs()).toHaveLength(1)
    worker2.stop()
    await worker2.waitForIdle()
    runStore2.close()

    // Restart 3: no lastEdited, text changed -> exactly 1 new job
    const editedPkt = makePacket({
      card_key: 'DEMO-805',
      card_title: 'Updated card wording after restart.',
      packet_version: 'pkt-805-1',
    })
    unchangedSrc.replace([editedPkt])
    const runStore3 = new TinsnipsStore(restartDb)
    const worker3 = new IntakeWorker(unchangedSrc, runStore3, {
      root: restartDir,
      runInspector: async (_s, _t, p) => {
        ranRestart.push(p.card_title)
        return makeVerdict(p)
      },
      invokeSecondLook: async () => ({ criteria: [{ criterion_id: 'AC-01', confirmed: true, note: 'ok' }], line_supported: true, line_concern: null, concerns: [], summary: 'ok' }),
    })
    worker3.observeListed([{ id: '805', key: 'DEMO-805', title: editedPkt.card_title }])
    await worker3.waitForIdle()
    expect(ranRestart).toEqual(['Verify board arrival and clip retry', 'Updated card wording after restart.'])
    expect(runStore3.allIntakeJobs()).toHaveLength(2)
    worker3.stop()
    await worker3.waitForIdle()
    runStore3.close()
  })

  it('Point 6: trims long histories cleanly without duplicating notes/plan and enforces persistent reviews_per_hour with changed & new first', async () => {
    // 1. Default setting check
    expect(loadTinsnipsConfigSync(makeRoot()).reviewsPerHour).toBe(6)

    const oldNotes: RawWorkComment[] = Array.from({ length: 500 }, (_, i) => ({
      id: 'c-old-' + (i + 1),
      author_id: 'worker-1',
      created_at: new Date(Date.parse('2026-12-20T00:00:00Z') + i * 60000).toISOString(),
      body: 'Older check round ' + i + ': verified batch flush step with long diagnostic trace ' + 'detail '.repeat(60),
    }))
    oldNotes[0]!.body = 'Owner question: Which release should receive the change?'
    oldNotes[1]!.body = 'FAIL on revision rev-801-old: the lamp was dark.'
    oldNotes[2]!.body = 'Hold deployment for the next maintenance window.'
    const currentNotes: RawWorkComment[] = [
      {
        id: 'c-cur-1',
        author_id: 'worker-2',
        created_at: '2026-12-26T10:02:00Z',
        body: 'Current submission proof log uploaded and door lamp check passed on revision rev-802.',
      },
    ]
    const allComments = [...oldNotes, ...currentNotes]
    const duplicatedOldEvidence = oldNotes.map((note, idx) => ({
      evidence_id: `ev-old-cmt-${idx + 1}`,
      criterion_ids: ['AC-01'],
      role: 'worker' as const,
      environment: 'isolated',
      reported_by: 'worker',
      captured_at: note.created_at,
      build_revision: 'rev-801-old',
      source: { kind: 'jira_comment', id: note.id, url: null },
      access: { status: 'available' as const, reason: null },
      observation: note.body ?? '',
      media: [{ kind: 'file', url: null, caption: (note.body ?? '').slice(0, 200) }],
    }))
    const longPkt = makePacket({
      card_key: 'DEMO-802',
      comment_marks: oldNotes.map(n => ({ id: n.id, at: n.created_at, hash: 'mark-' + n.id })),
      build: { kind: 'app', revision: 'rev-802', url: null },
      evidence: [
        ...duplicatedOldEvidence,
        {
          evidence_id: 'ev-cur-802',
          criterion_ids: ['AC-01'],
          role: 'worker',
          environment: 'isolated',
          reported_by: 'worker',
          captured_at: '2026-12-26T10:01:00Z',
          build_revision: 'rev-802',
          source: { kind: 'jira_attachment', id: 'att-cur-802', url: null },
          access: { status: 'available', reason: null },
          media: [{ kind: 'image', url: 'door.png', caption: 'door.png' }],
        },
      ],
    })
    const firstPrompt = buildReviewerPrompt({ packet: longPkt, cardDescription: 'Door lamp config check.', recentComments: allComments })
    const secondPrompt = buildSecondLookPrompt({ packet: longPkt, verdict: makeVerdict(longPkt, {
      findings: [{ criterion_id: 'AC-01', state: 'pass', basis: 'reported', evidence_ids: ['ev-old-cmt-5'], note: 'Checked.' }],
    }), cardDescription: 'Door lamp config check.', recentComments: allComments, firstStartedAt: '2026-12-26T10:01:00Z' })

    for (const prompt of [firstPrompt, secondPrompt]) {
      expect(prompt).toContain(currentNotes[0]!.body!)
      expect(prompt).toContain(oldNotes[0]!.body!)
      expect(prompt).toContain(oldNotes[2]!.body!)
      expect(prompt).not.toContain('Older check round 9:')
      expect(prompt).not.toContain('mark-c-old-')
      expect(prompt).not.toContain('worker-1')
    }
    expect(firstPrompt).toContain('494 older notes omitted')
    expect(firstPrompt).toContain(oldNotes[1]!.body!)
    expect(secondPrompt).toContain('Older check round 4:')
    expect(secondPrompt).not.toContain('Older check round 499:')
    expect(secondPrompt).not.toContain(oldNotes[1]!.body!)
    // Plan appears once in card_and_proof and is not duplicated inside first_result
    const firstResSection = secondPrompt.split('label="first_result"')[1]!
    expect(firstResSection).not.toContain('"proof_required"')
    expect(firstPrompt.length).toBeLessThan(35_000)
    expect(secondPrompt.length).toBeLessThan(20_000)

    // 3. Persistent reviews_per_hour = 2 across restarts + changed & new cards run before older backlog
    const dir = makeRoot({ tinsnips: { intake: true, reviews_per_hour: 2 } })
    const dbPath = join(dir, 'rate.sqlite')
    const p1 = makePacket({ card_key: 'DEMO-811', packet_version: 'p1' })
    const p2 = makePacket({ card_key: 'DEMO-812', packet_version: 'p2' })
    const p3 = makePacket({ card_key: 'DEMO-813', packet_version: 'p3' })
    const p4 = makePacket({ card_key: 'DEMO-814', packet_version: 'p4' })
    const src = new MemoryCardSource('live', [p1, p2, p3, p4], null)

    let nowMs = Date.parse('2026-12-26T10:00:00Z')
    const ranOrder: string[] = []
    const runInspector = async (_s: unknown, _t: unknown, pkt: ReviewPacket) => {
      ranOrder.push(`${pkt.card_key}:${pkt.packet_version}`)
      return makeVerdict(pkt)
    }
    const invokeSecondLook = async () => ({ criteria: [{ criterion_id: 'AC-01', confirmed: true, note: 'ok' }], line_supported: true, line_concern: null, concerns: [], summary: 'ok' })

    const store1 = new TinsnipsStore(dbPath)
    const worker1 = new IntakeWorker(src, store1, { root: dir, now: () => nowMs, reviewsPerHour: 2, runInspector, invokeSecondLook })
    worker1.observeListed([
      { id: '11', key: 'DEMO-811', title: '1', lastEdited: 't1' },
      { id: '12', key: 'DEMO-812', title: '2', lastEdited: 't1' },
      { id: '13', key: 'DEMO-813', title: '3', lastEdited: 't1' },
      { id: '14', key: 'DEMO-814', title: '4', lastEdited: 't1' },
    ])
    await worker1.waitForIdle()
    expect(ranOrder).toEqual(['DEMO-811:p1', 'DEMO-812:p2'])
    expect(store1.intakeJob(intakeVersionKey(p3))?.state).toBe('queued')
    expect(store1.followUps()).toEqual([])
    worker1.stop()
    store1.close()

    // Restart 10 minutes later: count does NOT reset; C3 & C4 remain quietly queued
    nowMs += 600_000
    const store2 = new TinsnipsStore(dbPath)
    const worker2 = new IntakeWorker(src, store2, { root: dir, now: () => nowMs, reviewsPerHour: 2, runInspector, invokeSecondLook })
    worker2.observeListed([
      { id: '11', key: 'DEMO-811', title: '1', lastEdited: 't1' },
      { id: '12', key: 'DEMO-812', title: '2', lastEdited: 't1' },
      { id: '13', key: 'DEMO-813', title: '3', lastEdited: 't1' },
      { id: '14', key: 'DEMO-814', title: '4', lastEdited: 't1' },
    ])
    await worker2.waitForIdle()
    expect(ranOrder).toEqual(['DEMO-811:p1', 'DEMO-812:p2'])

    // Advance past 1 hour: C1 changes to p1-v2 and C5 arrives brand new -> changed (C1) and new (C5) run BEFORE C3, C4
    const slot = store2.nextHourlySlotAt(2, new Date(nowMs).toISOString())!
    expect(slot).toBe('2026-12-26T11:00:00.000Z')
    nowMs = Date.parse(slot)
    expect(store2.nextHourlySlotAt(2, slot)).toBeNull()
    const p1v2 = makePacket({ card_key: 'DEMO-811', packet_version: 'p1-v2', card_title: 'Edited' })
    const p5 = makePacket({ card_key: 'DEMO-815', packet_version: 'p5', card_title: 'New card' })
    src.replace([p1v2, p2, p3, p4, p5])
    worker2.observeListed([
      { id: '11', key: 'DEMO-811', title: 'Edited', lastEdited: 't2' },
      { id: '12', key: 'DEMO-812', title: '2', lastEdited: 't1' },
      { id: '13', key: 'DEMO-813', title: '3', lastEdited: 't1' },
      { id: '14', key: 'DEMO-814', title: '4', lastEdited: 't1' },
      { id: '15', key: 'DEMO-815', title: 'New card', lastEdited: 't2' },
    ])
    await worker2.waitForIdle()
    expect(ranOrder.slice(2)).toEqual(['DEMO-811:p1-v2', 'DEMO-815:p5'])
    worker2.stop()
    store2.close()
  })

  it('Point 7: re-queues clip jobs on same-round packet changes and retries transient read failures before written fallback', async () => {
    const dir = makeRoot({
      ask: { ownerLogins: ['owner@example.ts.net'] },
      tinsnips: { intake: false, liveActions: true, no_write_hosts: ['demo-computer'], live_action_cards: ['DEMO-821', 'DEMO-822'] },
    })
    const ffmpeg = typeof ffmpegStatic === 'string' && ffmpegStatic.length > 0 ? ffmpegStatic : 'ffmpeg'
    const pngPath = join(dir, 'pic.png')
    execFileSync(ffmpeg, ['-hide_banner', '-nostats', '-f', 'lavfi', '-i', 'color=c=0x224466:s=320x240:d=1', '-frames:v', '1', '-y', pngPath], { stdio: 'ignore' })
    const pngBytes = readFileSync(pngPath)

    // Case A: packet_version changes mid-clip inside the same review_cycle_id -> enqueues new job & finishes ready
    const pChange1 = makePacket({ card_key: 'DEMO-821', review_cycle_id: 'rc-821-1', packet_version: 'pkt-821-1' })
    const pChange2 = makePacket({ card_key: 'DEMO-821', review_cycle_id: 'rc-821-1', packet_version: 'pkt-821-2' })
    const pFail = makePacket({ card_key: 'DEMO-822', review_cycle_id: 'rc-822-1', packet_version: 'pkt-822-1' })

    const src = new MemoryCardSource('live', [pChange1, pFail], null)
    const jira: JiraWork = {
      get: async () => ({ outcome: 'unavailable', card: null, error: 'none' }),
      listAttachments: async () => [],
      statusHistory: async () => null,
      transition: async () => ({ outcome: 'saved', card: {}, receiptId: 'r' }),
      repairTransitionAudit: async () => ({ outcome: 'not-saved', message: 'ok' }),
    } as unknown as JiraWork
    src.jiraTarget = jira
    src.listMedia = async (_t, p) => [{
      media_id: 'm-pic',
      card_key: p?.card_key ?? 'DEMO-821',
      filename: 'pic.png',
      mime_type: 'image/png',
      size_bytes: pngBytes.length,
      duration_s: null,
      media_url: '/m-pic',
      access: 'available',
      access_reason: null,
      current: true,
    }]
    src.openMedia = async () => ({ status: 200, headers: { 'Content-Type': 'image/png' }, body: pngBytes, closedReason: null })

    let failChecksRemaining = 2
    let alwaysFailRead = false
    let flipMidRun = true
    const origRead = src.readPacket.bind(src)
    src.readPacket = async target => {
      if (target.key === 'DEMO-822' && alwaysFailRead) {
        throw new Error('temporary network outage')
      }
      return origRead(target)
    }

    const store = new TinsnipsStore(join(dir, 'clip.sqlite'))
    const v821 = makeVerdict(pChange1)
    const v822 = makeVerdict(pFail)
    const revised = makeVerdict(pChange2)
    seedAutomaticResult(store, pChange1, v821)
    seedAutomaticResult(store, pFail, v822)

    let nowMs = Date.parse('2026-12-26T10:00:00Z')
    const worker = new IntakeWorker(src, store, {
      root: dir,
      reviewsEnabled: false,
      now: () => nowMs,
      retryDelaysMs: [10, 20, 30],
      speak: async (_t, w) => makeTestWav(w, 0.7),
      clipJobs: { lockFilePath: join(dir, 'clip-pt7.lock') },
      invokeClipVerifier: async () => ({
        tokens: { input: 1, output: 1, total: 2 },
        output: { sentences: [{ sentence_index: 0, confirmed: true, side_confirmed: true }], private_data_media_ids: [] },
      }),
      invokeClipPlanner: async ({ cardKey }) => {
        if (cardKey === 'DEMO-821' && flipMidRun) {
          flipMidRun = false
          src.replace([pChange2, pFail])
          seedAutomaticResult(store, pChange2, revised)
        }
        if (cardKey === 'DEMO-822' && failChecksRemaining > 0) {
          failChecksRemaining--
          // Make post-render isStillCurrent fail during initial attempt & retry, then recover on manual Retry
          alwaysFailRead = true
        }
        return {
          tokens: { input: 5, output: 5, total: 10 },
          output: { kind: 'walkthrough', title: 'OK', sentences: [{ text: 'Updated screenshot.', side: 'none', media_id: 'm-pic' }], missing_proof: null },
        }
      },
    })
    worker.observeListed([
      { id: '821', key: 'DEMO-821', title: pChange1.card_title },
      { id: '822', key: 'DEMO-822', title: pFail.card_title },
    ])

    const rv821 = store.latestSnipRequest('DEMO-821')
    void rv821
    // Enqueue via saveSnipRequest matching current result_version
    const { resultVersion } = await import('../queue')
    const r821 = resultVersion(v821)
    const r822 = resultVersion(v822)
    store.saveSnipRequest({
      card_key: 'DEMO-821',
      review_cycle_id: 'rc-821-1',
      result_version: r821,
      packet_version: 'pkt-821-1',
      operation_id: 'op-821',
      requested_at: new Date(nowMs).toISOString(),
      state: 'preparing',
    })
    store.enqueueClipJob({
      card_key: 'DEMO-821',
      review_cycle_id: 'rc-821-1',
      packet_version: 'pkt-821-1',
      result_version: r821,
      priority: 1,
      nowIso: new Date(nowMs).toISOString(),
    })

    worker.wake()
    await worker.waitForIdle()
    expect(store.clipJobForVersion('DEMO-821', 'rc-821-1', r821)).toBeNull()
    expect(store.snipRequest('DEMO-821', 'rc-821-1', resultVersion(revised))?.state).toBe('ready')
    expect(store.clipJobForVersion('DEMO-821', 'rc-821-1', resultVersion(revised))?.packet_version).toBe('pkt-821-2')

    // Case B: readPacket fails during isStillCurrent -> retries later -> fallback appears -> retry succeeds
    store.saveSnipRequest({
      card_key: 'DEMO-822',
      review_cycle_id: 'rc-822-1',
      result_version: r822,
      packet_version: 'pkt-822-1',
      operation_id: 'op-822',
      requested_at: new Date(nowMs).toISOString(),
      state: 'preparing',
    })
    store.enqueueClipJob({
      card_key: 'DEMO-822',
      review_cycle_id: 'rc-822-1',
      packet_version: 'pkt-822-1',
      result_version: r822,
      priority: 1,
      nowIso: new Date(nowMs).toISOString(),
    })
    worker.wake()
    await worker.waitForIdle()
    // After 1st unreadable check it stays queued (Preparing) for retry, NOT silently dropped
    expect(store.snipRequest('DEMO-822', 'rc-822-1', r822)?.state).toBe('preparing')
    nowMs += 25
    worker.wake()
    await worker.waitForIdle()
    // After retry exhausts attempts, short written fallback appears
    const fb = store.snipRequest('DEMO-822', 'rc-822-1', r822)
    expect(fb?.state).toBe('fallback')
    expect(fb?.fallback_line).toContain('could not be read')

    // Retry clears fallback -> back to preparing -> succeeds when reads recover
    failChecksRemaining = 0
    alwaysFailRead = false
    store.saveSnipRequest({
      card_key: 'DEMO-822',
      review_cycle_id: 'rc-822-1',
      result_version: r822,
      packet_version: 'pkt-822-1',
      operation_id: 'op-822-retry',
      requested_at: new Date(nowMs).toISOString(),
      state: 'preparing',
    })
    store.enqueueClipJob({
      card_key: 'DEMO-822',
      review_cycle_id: 'rc-822-1',
      packet_version: 'pkt-822-1',
      result_version: r822,
      priority: 1,
      nowIso: new Date(nowMs).toISOString(),
    })
    worker.wake()
    await worker.waitForIdle()
    expect(store.snipRequest('DEMO-822', 'rc-822-1', r822)?.state).toBe('ready')

    worker.stop()
    await worker.waitForIdle()
    store.close()
  }, 60_000)
})
