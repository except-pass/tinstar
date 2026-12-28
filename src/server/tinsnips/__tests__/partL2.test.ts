import { mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import ffmpegStatic from 'ffmpeg-static'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ReviewPacket, ReviewerVerdictRef } from '../../../shared/reviewPacket'
import { IntakeWorker } from '../intake'
import { resultVersion } from '../queue'
import { SnapshotKeeper } from '../snapshot'
import { MemoryCardSource, type CardSource } from '../source'
import { intakeVersionKey, TinsnipsStore } from '../store'

const tempDirs: string[] = []
function makeRoot() {
  const dir = mkdtempSync(join(tmpdir(), 'tinsnips-l2-'))
  tempDirs.push(dir)
  writeFileSync(join(dir, 'config.json'), JSON.stringify({
    ask: { ownerLogins: ['demo'], bridgeToken: 'x'.repeat(32) },
    tinsnips: { intake: true, snips_per_day: 1 },
  }), 'utf8')
  return dir
}

afterEach(() => {
  vi.useRealTimers()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makePacket(overrides: Partial<ReviewPacket> = {}): ReviewPacket {
  return {
    schema: 'tinstar.review-packet.v1',
    card_key: 'DEMO-L2',
    card_title: 'Queue work cleanly',
    review_cycle_id: 'rc-l2-1',
    contract_version: null,
    build: { kind: 'app', revision: 'rev-1', url: null },
    packet_version: 'pkt-1',
    assembled_at: '2026-12-27T10:00:00Z',
    import_kind: 'live',
    related_cards: [],
    plan: [{
      criterion_id: 'AC-01',
      source_kind: 'listed' as const,
      outcome: { given: 'Open queue', when: 'Sync', expect: 'Reviews once', fails_if: 'Loops' },
      method: 'independent_check',
      setup: { environment: 'isolated', role: 'inspector', data: 'sample', equipment: 'read-only', steps: ['Sync'] },
      proof_required: 'Screenshot',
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
      captured_at: '2026-12-27T10:05:00Z',
      build_revision: 'rev-1',
      source: { kind: 'other', id: 'log-1', url: null },
      access: { status: 'available', reason: null },
      media: [],
    }],
    findings: [{
      criterion_id: 'AC-01',
      state: 'pass',
      basis: 'independent',
      verifier: 'inspector:gpt-6.3-astra',
      checked_at: '2026-12-27T10:06:00Z',
      evidence_ids: ['ev-1'],
      note: 'Verified.',
    }],
    recommendation: {
      action: 'accept',
      destination: 'Done',
      eligible: true,
      blockers: [],
      remaining_question: null,
      intent: 'Queue work cleanly.',
      unmet_criterion_ids: [],
    },
    tin_snip: null,
    owner_choice: null,
    playback_position_s: 0,
    evidence_requests: [],
    comment_marks: [{ id: 'c1', at: '2026-12-27T09:00:00Z', hash: 'h1' }],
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
    topic: 'Queue sync',
    line: `${packet.card_title}.`,
    card_kind: 'simple',
    logged_at: '2026-12-27T10:10:00Z',
    model: 'gpt-6.3-astra',
    sandbox: 'read-only',
  } as ReviewerVerdictRef
}

function makePng(dir: string) {
  const ffmpeg = typeof ffmpegStatic === 'string' && ffmpegStatic.length > 0 ? ffmpegStatic : 'ffmpeg'
  const out = join(dir, 'shot.png')
  execFileSync(ffmpeg, [
    '-hide_banner', '-nostats', '-f', 'lavfi', '-i', 'color=c=0x2c4b3a:s=320x240:d=1',
    '-frames:v', '1', '-y', out,
  ], { stdio: 'ignore' })
  return readFileSync(out)
}

function makeWav(wavPath: string, durationS = 0.6) {
  mkdirSync(join(wavPath, '..'), { recursive: true })
  const sampleRate = 16000
  const samples = Math.floor(sampleRate * durationS)
  const buf = Buffer.alloc(44 + samples * 2)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + samples * 2, 4)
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
  buf.writeUInt32LE(samples * 2, 40)
  writeFileSync(wavPath, buf)
  return durationS
}

describe('Part L2 intake queue, snapshot & usage fixes', () => {
  it('R8: updates observed version when a mid-run packet replaces a job without repeating completed reviews, while detecting real reverts', async () => {
    const dir = makeRoot()
    const store = new TinsnipsStore(join(dir, 'r8.sqlite'))
    const pA = makePacket({ card_key: 'DEMO-L28', packet_version: 'pkt-a', review_cycle_id: 'rc-28' })
    const pB = makePacket({ card_key: 'DEMO-L28', packet_version: 'pkt-b', review_cycle_id: 'rc-28' })
    const source = new MemoryCardSource('live', [pA], null)
    const checkedVersions: string[] = []
    let readCount = 0
    const origRead = source.readPacket.bind(source)
    source.readPacket = async t => {
      readCount++
      if (readCount === 3) {
        // After first look of pkt-a finishes, board moves to pkt-b before afterFirst read
        source.replace([pB])
      }
      return origRead(t)
    }
    const worker = new IntakeWorker(source, store, {
      root: dir,
      runInspector: async (_s, _t, pkt) => {
        checkedVersions.push(pkt.packet_version)
        return makeVerdict(pkt)
      },
      invokeSecondLook: async () => ({
        criteria: [{ criterion_id: 'AC-01', confirmed: true, note: 'ok' }],
        line_supported: true,
        line_concern: null,
        concerns: [],
        summary: 'ok',
      }),
    })
    worker.observeListed([{ id: '28', key: 'DEMO-L28', title: pA.card_title, lastEdited: '2026-12-27T10:00:00Z' }])
    await worker.waitForIdle()
    expect(checkedVersions).toEqual(['pkt-a', 'pkt-b'])
    expect(store.getIntakeSeen('DEMO-L28')?.version_key).toBe(intakeVersionKey(pB))

    // Next listing of pkt-b with a new lastEdited still sees B and does NOT re-run or delete verdict
    worker.observeListed([{ id: '28', key: 'DEMO-L28', title: pB.card_title, lastEdited: '2026-12-27T10:05:00Z' }])
    await worker.waitForIdle()
    expect(checkedVersions).toEqual(['pkt-a', 'pkt-b'])

    // Real revert back to pkt-a IS noticed and re-reviewed
    source.replace([pA])
    worker.observeListed([{ id: '28', key: 'DEMO-L28', title: pA.card_title, lastEdited: '2026-12-27T10:10:00Z' }])
    await worker.waitForIdle()
    expect(checkedVersions).toEqual(['pkt-a', 'pkt-b', 'pkt-a'])

    worker.stop()
    await worker.waitForIdle()
    store.close()
  })

  it('R9: reactivates a delisted superseded job when the card returns with unchanged version and lastEdited', async () => {
    const dir = makeRoot()
    const store = new TinsnipsStore(join(dir, 'r9.sqlite'))
    const pkt = makePacket({ card_key: 'DEMO-L29', packet_version: 'pkt-29' })
    const source = new MemoryCardSource('live', [pkt], null)
    let reviews = 0
    const worker = new IntakeWorker(source, store, {
      root: dir,
      runInspector: async (_s, _t, p) => {
        reviews++
        return makeVerdict(p)
      },
      invokeSecondLook: async () => ({
        criteria: [{ criterion_id: 'AC-01', confirmed: true, note: 'ok' }],
        line_supported: true,
        line_concern: null,
        concerns: [],
        summary: 'ok',
      }),
    })
    // Seed a queued job & seen record as if card had been queued, then delisted from complete listing
    const vk = intakeVersionKey(pkt)
    store.saveIntakeSeen({ cardKey: 'DEMO-L29', lastEdited: '2026-12-27T10:00:00Z', versionKey: vk })
    store.enqueueIntakeJob({
      version_key: vk,
      card_key: 'DEMO-L29',
      review_cycle_id: pkt.review_cycle_id,
      packet_version: pkt.packet_version,
      text_version: pkt.card_title,
      comments_hash: 'h1',
      last_edited: '2026-12-27T10:00:00Z',
    })
    store.cancelIntakeJob(vk)
    expect(store.intakeJob(vk)?.state).toBe('superseded')
    expect(store.intakeVerdict(vk)).toBeNull()

    // Returning with the EXACT same packet and lastEdited must still reactivate and review
    worker.observeListed([{ id: '29', key: 'DEMO-L29', title: pkt.card_title, lastEdited: '2026-12-27T10:00:00Z' }])
    await worker.waitForIdle()
    expect(reviews).toBe(1)
    expect(store.intakeJob(vk)?.state).toBe('completed')

    worker.stop()
    await worker.waitForIdle()
    store.close()
  })

  it('R10: schedules UTC midnight wake automatically for waiting_quota clips and next-day follow-ups on a quiet board', async () => {
    vi.useFakeTimers()
    const dir = makeRoot()
    const pngBytes = makePng(dir)
    const store = new TinsnipsStore(join(dir, 'r10.sqlite'))
    const pWait = makePacket({ card_key: 'DEMO-L210C', packet_version: 'pkt-10c' })
    const pFollow = makePacket({ card_key: 'DEMO-L210F', packet_version: 'pkt-10f' })
    for (const packet of [pWait, pFollow]) {
      packet.evidence[0]!.source = { kind: 'jira_attachment', id: 'm-pic', url: null }
      packet.evidence[0]!.media = [{ kind: 'image', url: 'shot.png', caption: 'shot.png' }]
    }
    const source = new MemoryCardSource('live', [pWait, pFollow], null)
    source.listMedia = async (_t, p) => [{
      media_id: 'm-pic', card_key: p.card_key, filename: 'shot.png', mime_type: 'image/png',
      size_bytes: pngBytes.length, duration_s: null, media_url: '/m-pic', access: 'available', access_reason: null, current: true,
    }]
    source.openMedia = async () => ({ status: 200, headers: { 'Content-Type': 'image/png' }, body: pngBytes, closedReason: null })

    let nowMs = Date.parse('2026-12-27T23:55:00Z')
    let followAttempts = 0
    const worker = new IntakeWorker(source, store, {
      root: dir,
      snipsPerDay: 1,
      now: () => nowMs,
      retryDelaysMs: [],
      speak: async (_t, w) => makeWav(w),
      clipJobs: { lockFilePath: join(dir, 'r10.lock') },
      runInspector: async (_s, _t, p) => {
        if (p.card_key === 'DEMO-L210F' && followAttempts++ === 0) {
          throw new Error('temporary model failure')
        }
        return makeVerdict(p)
      },
      invokeSecondLook: async () => ({
        criteria: [{ criterion_id: 'AC-01', confirmed: true, note: 'ok' }],
        line_supported: true,
        line_concern: null,
        concerns: [],
        summary: 'ok',
      }),
      invokeClipVerifier: async () => ({
        tokens: { input: 1, output: 1, total: 2 },
        output: { sentences: [{ sentence_index: 0, confirmed: true, side_confirmed: true }], private_data_media_ids: [] },
      }),
      invokeClipPlanner: async () => ({
        tokens: { input: 5, output: 5, total: 10 },
        output: { kind: 'walkthrough', title: 'OK', sentences: [{ text: 'Updated screen.', side: 'none', media_id: 'm-pic' }], missing_proof: null },
      }),
    })
    // Seed pWait as already reviewed & exhaust today's daily clip quota (1 slot), plus enqueue a follow-up review
    const vWait = makeVerdict(pWait)
    const rvWait = resultVersion(vWait)
    store.completeIntakeResult({
      versionKey: intakeVersionKey(pWait),
      packet: pWait,
      verdict: vWait,
      secondLook: {
        card_key: pWait.card_key,
        review_cycle_id: pWait.review_cycle_id,
        packet_version: pWait.packet_version,
        verdict_logged_at: vWait.logged_at,
        model: 'gpt-6.3-astra',
        sandbox: 'read-only',
        checked_at: vWait.logged_at,
        tokens: { input: 1, output: 1, total: 2 },
        criteria: pWait.plan.map(c => ({ criterion_id: c.criterion_id, confirmed: true, note: 'ok' })),
        line_supported: true,
        line_concern: null,
        concerns: [],
        summary: 'ok',
      },
      inspectorTokens: null,
      nowIso: '2026-12-27T10:00:00Z',
    })
    store.saveIntakeSeen({ cardKey: pWait.card_key, lastEdited: null, versionKey: intakeVersionKey(pWait), nowIso: '2026-12-27T10:00:00Z' })
    store.enqueueClipJob({ card_key: 'DEMO-USED', review_cycle_id: 'rc-u', packet_version: 'p-u', result_version: 'rv-u', priority: 0, nowIso: '2026-12-27T10:00:00Z' })
    store.markClipJobRunning(store.nextRunnableClipJob('2026-12-27', 10, '2026-12-27T10:00:00Z')!.job_key, '2026-12-27T10:00:00Z')
    store.completeClipJob({ jobKey: 'DEMO-USED::rc-u::rv-u', kind: 'walkthrough', model: null, durationS: 1, nowIso: '2026-12-27T10:01:00Z' })

    const clipWaiting = store.enqueueClipJob({ card_key: 'DEMO-L210C', review_cycle_id: pWait.review_cycle_id, packet_version: pWait.packet_version, result_version: rvWait, priority: 1, nowIso: new Date(nowMs).toISOString() })
    store.saveSnipRequest({ card_key: 'DEMO-L210C', review_cycle_id: pWait.review_cycle_id, result_version: rvWait, operation_id: 'op-wait', requested_at: new Date(nowMs).toISOString(), state: 'preparing' })
    store.enqueueIntakeJob({ version_key: intakeVersionKey(pFollow), card_key: 'DEMO-L210F', review_cycle_id: pFollow.review_cycle_id, packet_version: pFollow.packet_version, text_version: pFollow.card_title, comments_hash: 'h1' })

    worker.observeListed([
      { id: '10c', key: 'DEMO-L210C', title: pWait.card_title },
      { id: '10f', key: 'DEMO-L210F', title: pFollow.card_title },
    ], new Map([['DEMO-L210C', pWait], ['DEMO-L210F', pFollow]]), true)
    await worker.waitForIdle()

    expect(store.clipJob(clipWaiting.job_key)?.state).toBe('waiting_quota')
    expect(store.intakeJob(intakeVersionKey(pFollow))?.state).toBe('follow_up')

    // Advance past UTC midnight WITHOUT calling worker.wake() manually: scheduled UTC-day timer wakes the worker!
    nowMs = Date.parse('2026-12-28T00:00:05Z')
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 100)
    await worker.waitForIdle()

    expect(store.clipJob(clipWaiting.job_key)?.state).toBe('completed')
    expect(store.snipRequest('DEMO-L210C', pWait.review_cycle_id, rvWait)?.state).toBe('ready')
    expect(store.intakeJob(intakeVersionKey(pFollow))?.state).toBe('completed')

    worker.stop()
    await worker.waitForIdle()
    store.close()
  })

  it('R16: cold-start partial SnapshotKeeper read attaches a rejection handler to background pending promise without unhandled rejections', async () => {
    const dir = makeRoot()
    const store = new TinsnipsStore(join(dir, 'r16.sqlite'))
    const failingSource: CardSource = {
      kind: 'live',
      label: null,
      listReviewCards: async () => {
        await new Promise(resolve => setTimeout(resolve, 10))
        throw new Error('temporary board failure')
      },
      readPacket: async () => { throw new Error('unused') },
    }
    const keeper = new SnapshotKeeper(store, async () => {
      await new Promise(resolve => setTimeout(resolve, 10))
      throw new Error('temporary board failure')
    }, undefined, dir)
    const unhandled: unknown[] = []
    const handler = (err: unknown) => { unhandled.push(err) }
    process.on('unhandledRejection', handler)
    try {
      await expect(keeper.queue(failingSource, { wait: false })).rejects.toThrow('temporary board failure')
      await new Promise(resolve => setTimeout(resolve, 25))
      expect(unhandled).toEqual([])
      await expect(keeper.queue(failingSource, { wait: true })).rejects.toThrow('temporary board failure')
    } finally {
      process.off('unhandledRejection', handler)
      store.close()
    }
  })

  it('R17: records second-look model tokens via onUsage even when structured output parsing fails, and never double-counts on success', async () => {
    const dir = makeRoot()
    const store = new TinsnipsStore(join(dir, 'r17.sqlite'))
    const pktBad = makePacket({ card_key: 'DEMO-L217B', packet_version: 'pkt-bad' })
    const pktGood = makePacket({ card_key: 'DEMO-L217G', packet_version: 'pkt-good' })
    const source = new MemoryCardSource('live', [pktBad, pktGood], null)
    const worker = new IntakeWorker(source, store, {
      root: dir,
      retryDelaysMs: [],
      runInspector: async (_s, _t, p) => makeVerdict(p),
      invokeSecondLook: async ({ cardKey, onUsage }) => {
        onUsage?.({ input: 111, output: 22, total: 133, measured: true })
        if (cardKey === 'DEMO-L217B') {
          return { bad: 'not-valid-schema' } as never
        }
        return {
          criteria: [{ criterion_id: 'AC-01', confirmed: true, note: 'ok' }],
          line_supported: true,
          line_concern: null,
          concerns: [],
          summary: 'ok',
        }
      },
    })
    worker.observeListed([
      { id: '17b', key: 'DEMO-L217B', title: pktBad.card_title },
      { id: '17g', key: 'DEMO-L217G', title: pktGood.card_title },
    ])
    await worker.waitForIdle()

    for (const [i, total] of [100, 200].entries()) {
      store.enqueueClipJob({ card_key: 'DEMO-L217B', review_cycle_id: 'rc', packet_version: 'pkt', result_version: String(i), nowIso: '2026-12-27T11:00:00Z' })
      store.recordAiUsage({ day: '2026-12-27', cardKey: 'DEMO-L217B', kind: i ? 'clip_verify' : 'clip_plan', tokens: { input: total, output: 0, total } })
    }
    const badUsage = store.todayClipUsage('2026-12-27', 10)
    // Usage route counts total recorded usage; check raw ai_usage rows directly via clip usage / SQL
    const rows = (store as unknown as { db: { prepare: (s: string) => { all: () => Array<{ card_key: string; kind: string; tokens_total: number }> } } })
      .db.prepare("SELECT card_key, kind, tokens_total FROM ai_usage WHERE kind = 'second_look' ORDER BY rowid").all()
    expect(badUsage.clips.reduce((sum, clip) => sum + clip.tokens_total, 0)).toBe(300)
    expect(rows).toEqual([
      { card_key: 'DEMO-L217B', kind: 'second_look', tokens_total: 133 },
      { card_key: 'DEMO-L217G', kind: 'second_look', tokens_total: 133 },
    ])

    worker.stop()
    await worker.waitForIdle()
    store.close()
  })
})
