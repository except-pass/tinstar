import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import ffmpegStatic from 'ffmpeg-static'
import { afterEach, describe, expect, it } from 'vitest'
import type { ReviewPacket, ReviewerVerdictRef } from '../../../shared/reviewPacket'
import { labelsAsAss } from '../../inspector/producer/narratedClip'
import {
  extractWholeQuoteLines,
  renderQuoteSlidePng,
  runClipJobForCard,
  stateLabelForScene,
  verifyClipPlan,
} from '../chapters/clipJob'
import { ChapterService } from '../chapters/service'
import { MemoryCardSource } from '../source'
import { TinsnipsStore } from '../store'

const tempDirs: string[] = []
function makeTestWav(wavPath: string, durationS = 0.6): number {
  execFileSync(ffmpegStatic!, ['-f', 'lavfi', '-i', `sine=frequency=440:duration=${durationS}`, '-y', wavPath])
  return durationS
}

function makeRoot(config?: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), 'tinsnips-partd-'))
  tempDirs.push(dir)
  if (config) writeFileSync(join(dir, 'config.json'), JSON.stringify(config, null, 2), 'utf8')
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makePacket(cardKey: string, remainingQuestion: string | null = null): ReviewPacket {
  return {
    schema: 'tinstar.review-packet.v1',
    card_key: cardKey,
    card_title: 'Counter skips duplicate samples cleanly',
    review_cycle_id: `rc-${cardKey}`,
    contract_version: null,
    build: { kind: 'app', revision: `rev-${cardKey}`, url: null },
    packet_version: `pkt-${cardKey}-1`,
    assembled_at: '2026-12-26T10:00:00Z',
    import_kind: 'live',
    related_cards: [],
    plan: [{
      criterion_id: 'AC-01',
      outcome: { given: 'Counter runs', when: 'Duplicate arrives', expect: 'Skips repeat events', fails_if: 'Counts repeat' },
      method: 'independent_check',
      setup: { environment: 'isolated', role: 'inspector', data: 'sample', equipment: 'read-only', steps: ['Check log'] },
      proof_required: 'Sample counter log',
      reviewer: 'inspector:gpt-6.3-astra',
      owner_reserved: null,
      release_checks: [],
    }],
    evidence: [{
      evidence_id: 'ev-1',
      criterion_ids: ['AC-01'],
      source: { kind: 'jira_attachment', id: 'm-log', url: null },
      captured_at: '2026-12-26T10:00:00Z',
      environment: 'isolated',
      role: 'worker',
      reported_by: 'worker',
      build_revision: `rev-${cardKey}`,
      access: { status: 'available', reason: null },
      media: [{ kind: 'file', url: 'counter.txt', caption: 'counter.txt' }],
    }],
    findings: [],
    recommendation: {
      action: 'accept',
      destination: 'Done',
      eligible: true,
      blockers: [],
      remaining_question: remainingQuestion,
      intent: 'Counter skipped both repeats and finished with 3.',
      unmet_criterion_ids: [],
    },
    tin_snip: null,
    owner_choice: null,
    playback_position_s: 0,
    evidence_requests: [],
    comment_marks: [],
    coverage_notes: { comments_complete: true, attachments_status: 'available' },
  }
}

function makeVerdict(pkt: ReviewPacket, openQuestion: string | null = null): ReviewerVerdictRef {
  return {
    review_cycle_id: pkt.review_cycle_id,
    packet_version: pkt.packet_version,
    logged_at: '2026-12-26T10:05:00Z',
    model: 'gpt-6.3-astra',
    sandbox: 'read-only',
    plan: pkt.plan,
    findings: [{
      criterion_id: 'AC-01',
      state: 'pass',
      basis: 'independent',
      verifier: 'inspector:gpt-6.3-astra',
      checked_at: '2026-12-26T10:05:00Z',
      evidence_ids: ['ev-1'],
      note: 'Verified cleanly',
    }],
    recommendation: { ...pkt.recommendation, remaining_question: null },
    ...(openQuestion !== null ? { open_question: openQuestion } : {}),
  } as ReviewerVerdictRef
}

describe('Last pass Part D clip generation repairs (D1-D4)', () => {
  it('D1: snaps quotes to whole proof lines, highlights decisive/repeated rows in mint, uses phone-readable fonts & state labels', async () => {
    const proofText = [
      'Prefix header line that was cut off before:',
      'Before: 5 events counted. Correct is 3.',
      'message m2 (closed): skipped duplicate',
      'message m2 (closed): skipped duplicate',
      'Total: 3 events counted. PASS',
      'Extra 6th line outside 4-row cap',
    ].join('\n')
    const snapped = extractWholeQuoteLines(proofText, 'm2 (closed): skipped')
    expect(snapped.lines).toEqual(['message m2 (closed): skipped duplicate'])
    expect(snapped.mintIndices.has(0)).toBe(true)

    const repeated = extractWholeQuoteLines(proofText, 'm2 (closed): skipped duplicate\nmessage m2 (closed): skipped duplicate')
    expect(repeated.lines).toEqual(['message m2 (closed): skipped duplicate', 'message m2 (closed): skipped duplicate'])
    expect(repeated.mintIndices.has(0)).toBe(true)
    expect(repeated.mintIndices.has(1)).toBe(true)

    const cap = extractWholeQuoteLines(proofText, proofText)
    expect(cap.lines).toHaveLength(4)
    expect(cap.lines[0]).toBe('Prefix header line that was cut off before:')

    // State labels unify recordings and written quotes cleanly
    expect([
      stateLabelForScene(0, 3, 'before', true),
      stateLabelForScene(1, 3, 'after', true),
      stateLabelForScene(2, 3, 'after', true),
    ]).toEqual(['Before', 'Verified result', 'Verified result'])
    expect([
      stateLabelForScene(0, 2, 'before', true),
      stateLabelForScene(1, 2, 'after', true),
    ]).toEqual(['Before', 'Verified result'])
    expect([
      stateLabelForScene(0, 2, 'none', false),
      stateLabelForScene(1, 2, 'none', false),
    ]).toEqual(['What changed', 'Verified result'])

    const ass = labelsAsAss({ frame: { width: 1280, height: 720 }, labels: [{ start_s: 0, end_s: 2, text: 'Before' }] })
    expect(ass).toContain('&H00A8D936')

    const dir = makeRoot()
    const slidePng = join(dir, 'quote-slide.png')
    await renderQuoteSlidePng(proofText, 'sample-counter.txt', slidePng, {
      headline: 'The updated counter skipped both repeats and finished with three.',
      wholeLines: ['Before: 5 events counted. Correct is 3.', 'Total: 3 events counted. PASS'],
      mintIndices: new Set([1]),
    })
    const buf = readFileSync(slidePng)
    expect(buf.subarray(0, 4).toString('hex')).toBe('89504e47')
    expect(buf.byteLength).toBeGreaterThan(2000)

    // Verify verifyClipPlan expands mid-line quote cleanly against corpus
    const verified = verifyClipPlan({
      plan: {
        kind: 'walkthrough',
        title: 'Counter skips repeats',
        missing_proof: null,
        sentences: [{
          text: 'It skipped both duplicate samples.',
          side: 'after',
          media_id: 'm-txt',
          quote: 'm2 (closed): skipped',
        }],
      },
      media: [{ media_id: 'm-txt', card_key: 'DEMO-701', filename: 'counter.txt', mime_type: 'text/plain', size_bytes: proofText.length, duration_s: null, media_url: '/m-txt', access: 'available', access_reason: null, current: true }],
      probes: {},
      textByMediaId: { 'm-txt': proofText },
      cardCorpus: '',
    })
    expect(verified.kept[0]!.quoteLines).toEqual([
      'message m2 (closed): skipped duplicate',
    ])
  })

  it('D2, D3, D4: uses verifier shorter before sentence without extra model call, drops unconfirmed before without fallback error, hides planner/verifier notes from page, and ignores stale packet.remaining_question', async () => {
    const dir = makeRoot()
    const store = new TinsnipsStore(join(dir, 'state.sqlite'))
    const chapters = new ChapterService({ dir: join(dir, 'chapters'), speak: async (_t, p) => makeTestWav(p, 0.7) })
    const logText = Buffer.from([
      'Before line: 5 events counted. Correct is 3.',
      'After line: Total 3 events counted. PASS',
    ].join('\n'))

    const packet = makePacket('DEMO-702', 'Collect missing, inaccessible, stale, or independent proof for AC-01.')
    const verdict = makeVerdict(packet, null)
    const src = new MemoryCardSource('live', [packet], null)
    src.listMedia = async () => [{
      media_id: 'm-log',
      card_key: 'DEMO-702',
      filename: 'counter.txt',
      mime_type: 'text/plain',
      size_bytes: logText.byteLength,
      duration_s: null,
      media_url: '/m-log',
      access: 'available',
      access_reason: null,
      current: true,
    }]
    src.openMedia = async () => ({ status: 200, headers: { 'Content-Type': 'text/plain' }, body: logText, closedReason: null })

    // Case A: verifier shrinks over-broad "before" sentence cleanly (D2) + returns verifier remark (D3) + packet has stale question (D4)
    let plannerCalls = 0
    let verifierCalls = 0
    const resShort = await runClipJobForCard({
      source: src,
      target: { id: '702', key: 'DEMO-702', title: packet.card_title },
      packet,
      verdict,
      cardKind: 'hard',
      chapters,
      dir: join(dir, 'chapters'),
      resultVersion: 'rv-702-a',
      speak: async (_t, p) => makeTestWav(p, 0.6),
      clipJobs: { lockFilePath: join(dir, 'lock-a') },
      invokePlanner: async () => {
        plannerCalls++
        return {
          tokens: { input: 10, output: 10, total: 20 },
          output: {
            kind: 'walkthrough',
            title: 'Counter fix verified',
            sentences: [
              { text: 'Before, it counted five messages because two repeats slipped in.', side: 'before', media_id: 'm-log', quote: 'Before line: 5 events counted. Correct is 3.' },
              { text: 'Now the counter finishes with three events.', side: 'after', media_id: 'm-log', quote: 'After line: Total 3 events counted. PASS' },
            ],
            missing_proof: null,
          },
        }
      },
      invokeVerifier: async () => {
        verifierCalls++
        return {
          tokens: { input: 10, output: 10, total: 20 },
          output: {
            sentences: [
              {
                sentence_index: 0,
                confirmed: true,
                side_confirmed: true,
                verified_text: 'Before, it counted five events instead of three.',
                note: 'The quote confirms five events counted instead of three, but does not identify repeats.',
              },
              {
                sentence_index: 1,
                confirmed: true,
                side_confirmed: true,
                verified_text: null,
                note: 'Confirmed.',
              },
            ],
            private_data_media_ids: [],
          },
        }
      },
    })
    expect(resShort.ok).toBe(true)
    expect(plannerCalls).toBe(1)
    expect(verifierCalls).toBe(1)

    const readA = chapters.read('DEMO-702', packet.packet_version, [{
      media_id: 'm-log', card_key: 'DEMO-702', filename: 'counter.txt', mime_type: 'text/plain', size_bytes: logText.byteLength,
      duration_s: null, access: 'available', access_reason: null, current: true, media_url: '/m-log',
    }], verdict.logged_at)
    const chA = readA.chapters[0]!
    expect(chA.captions.map(c => c.text)).toContain('Before, it counted five events instead of three.')
    // D3: planner/verifier remarks never reach page notes
    expect(readA.notes).toEqual([])
    // D4: stale packet.recommendation.remaining_question is NOT copied to chapter
    expect(chA.open_question).toBeNull()

    // Case B: when before sentence cannot be shrunk/confirmed, drop ONLY before scene without second planner call and still build clip!
    const packetB = { ...packet, card_key: 'DEMO-703', packet_version: 'pkt-DEMO-703-1' }
    const verdictB = makeVerdict(packetB, 'Keep this real verdict question?')
    const srcB = new MemoryCardSource('live', [packetB], null)
    srcB.listMedia = async () => [{
      media_id: 'm-log',
      card_key: 'DEMO-703',
      filename: 'counter.txt',
      mime_type: 'text/plain',
      size_bytes: logText.byteLength,
      duration_s: null,
      media_url: '/m-log',
      access: 'available',
      access_reason: null,
      current: true,
    }]
    srcB.openMedia = src.openMedia
    let plannerCallsB = 0
    const resDroppedBefore = await runClipJobForCard({
      source: srcB,
      target: { id: '703', key: 'DEMO-703', title: packetB.card_title },
      packet: packetB,
      verdict: verdictB,
      cardKind: 'hard',
      chapters,
      dir: join(dir, 'chapters'),
      resultVersion: 'rv-703',
      speak: async (_t, p) => makeTestWav(p, 0.6),
      clipJobs: { lockFilePath: join(dir, 'lock-b') },
      invokePlanner: async () => {
        plannerCallsB++
        return {
          tokens: { input: 10, output: 10, total: 20 },
          output: {
            kind: 'walkthrough',
            title: 'Result verified',
            sentences: [
              { text: 'Before, it counted wrong repeats.', side: 'before', media_id: 'm-log', quote: 'Before line: 5 events counted. Correct is 3.' },
              { text: 'Total three events counted.', side: 'after', media_id: 'm-log', quote: 'After line: Total 3 events counted. PASS' },
            ],
            missing_proof: null,
          },
        }
      },
      invokeVerifier: async () => ({
        tokens: { input: 10, output: 10, total: 20 },
        output: {
          sentences: [
            { sentence_index: 0, confirmed: false, side_confirmed: false, note: 'Verifier dropped unverified repeats claim.' },
            { sentence_index: 1, confirmed: true, side_confirmed: true, note: 'Confirmed.' },
          ],
          private_data_media_ids: [],
        },
      }),
    })
    expect(resDroppedBefore).toMatchObject({ ok: true })
    expect(plannerCallsB).toBe(1)
    const readB = chapters.read('DEMO-703', packetB.packet_version, [{
      media_id: 'm-log', card_key: 'DEMO-703', filename: 'counter.txt', mime_type: 'text/plain', size_bytes: logText.byteLength,
      duration_s: null, access: 'available', access_reason: null, current: true, media_url: '/m-log',
    }], verdictB.logged_at)
    expect(readB.notes).toEqual([])
    expect(readB.chapters[0]!.captions.map(c => c.text)).toEqual(['Total three events counted.'])
    expect(readB.chapters[0]!.open_question).toBe('Keep this real verdict question?')
    void execFileSync
    void ffmpegStatic
    store.close()
  }, 60_000)
})
