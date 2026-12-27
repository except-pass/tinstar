import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runClipJobForCard } from '../chapters/clipJob'
import { ChapterService } from '../chapters/service'
import { MemoryCardSource } from '../source'
import type { ReviewPacket, ReviewerVerdictRef } from '../../../shared/reviewPacket'

const roots: string[] = []
afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true })
})

function makeRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tinsnips-partf-'))
  roots.push(dir)
  return dir
}

function makeTestWav(wavPath: string, durationS = 0.6): number {
  const rate = 16000
  const samples = Math.floor(rate * durationS)
  const dataBytes = samples * 2
  const buf = Buffer.alloc(44 + dataBytes)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + dataBytes, 4)
  buf.write('WAVE', 8)
  buf.write('fmt ', 12)
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(rate, 24)
  buf.writeUInt32LE(rate * 2, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36)
  buf.writeUInt32LE(dataBytes, 40)
  for (let i = 0; i < samples; i++) buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 2000), 44 + i * 2)
  writeFileSync(wavPath, buf)
  return durationS
}

describe('Last pass Part F standalone sentence & verified_text for every side (F1)', () => {
  const buildFixture = (cardKey: string, logContent: string) => {
    const packet: ReviewPacket = {
      schema: 'tinstar.review-packet.v1',
      card_key: cardKey,
      card_title: 'Sample counter ignores duplicate entries',
      review_cycle_id: `rc-${cardKey}-1`,
      contract_version: null,
      build: { kind: 'app', revision: `rev-${cardKey}`, url: null },
      packet_version: `pkt-${cardKey}-1`,
      assembled_at: '2026-12-27T02:00:00Z',
      import_kind: 'live',
      related_cards: [],
      plan: [{
        criterion_id: 'AC-01',
        outcome: { given: 'Input', when: 'Processed', expect: 'Total is 3 and test passes.', fails_if: 'Total is wrong' },
        method: 'independent_check',
        setup: { environment: 'isolated', role: 'inspector', data: 'sample', equipment: 'read-only', steps: ['Run'] },
        proof_required: 'Text log',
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
        captured_at: '2026-12-27T02:05:00Z',
        build_revision: `rev-${cardKey}`,
        source: { kind: 'jira_attachment', id: 'm-log', url: null },
        access: { status: 'available', reason: null },
        media: [{ kind: 'file', url: 'log.txt', caption: 'log.txt' }],
      }],
      findings: [{
        criterion_id: 'AC-01',
        state: 'pass',
        basis: 'independent',
        verifier: 'inspector:gpt-6.3-astra',
        checked_at: '2026-12-27T02:06:00Z',
        evidence_ids: ['ev-1'],
        note: 'Confirmed cleanly.',
      }],
      recommendation: { action: 'accept', destination: 'Done', eligible: true, blockers: [], remaining_question: null, intent: 'Verified.', unmet_criterion_ids: [] },
      tin_snip: null,
      owner_choice: null,
      playback_position_s: 0,
      evidence_requests: [],
      comment_marks: [{ id: 'c1', at: '2026-12-27T01:00:00Z', hash: 'h1' }],
      coverage_notes: { comments_complete: true, attachments_status: 'available' },
    }
    const verdict = {
      schema: 'tinstar.inspector-verdict.v1',
      plan: packet.plan,
      card_key: cardKey,
      review_cycle_id: packet.review_cycle_id,
      packet_version: packet.packet_version,
      text_version: packet.card_title,
      comments_read: packet.comment_marks,
      recommendation: packet.recommendation,
      findings: packet.findings,
      doubt: false,
      open_question: null,
      topic: 'Counters',
      line: 'Duplicates are skipped cleanly.',
      card_kind: 'hard',
      logged_at: '2026-12-27T02:10:00Z',
      model: 'gpt-6.3-astra',
      sandbox: 'read-only',
    } as ReviewerVerdictRef

    const logBuf = Buffer.from(logContent)
    const src = new MemoryCardSource('live', [packet], null)
    src.listMedia = async () => [{
      media_id: 'm-log',
      card_key: cardKey,
      filename: 'log.txt',
      mime_type: 'text/plain',
      size_bytes: logBuf.byteLength,
      duration_s: null,
      media_url: '/m-log',
      access: 'available',
      access_reason: null,
      current: true,
    }]
    src.openMedia = async () => ({ status: 200, headers: { 'Content-Type': 'text/plain' }, body: logBuf, closedReason: null })
    return { packet, verdict, src, logBuf }
  }

  it('F1: instructs standalone version-named sentences, applies verifier verified_text on after sentences preserving after side without extra AI calls, and enforces length limits', async () => {
    const dir = makeRoot()
    const chapters = new ChapterService({ dir: join(dir, 'chapters'), speak: async (_t, p) => makeTestWav(p, 0.5) })
    const logContent = [
      'Before row: 5 entries counted. FAIL',
      'After row: 3 entries counted. PASS',
    ].join('\n')

    // Case 1: verifier clarifies an ambiguous "after" sentence using verified_text while keeping side='after'
    const fxA = buildFixture('DEMO-991', logContent)
    let plannerCalls = 0
    let verifierCalls = 0
    let plannerPrompt = ''
    let verifyPrompt = ''
    const res = await runClipJobForCard({
      source: fxA.src,
      target: { id: '991', key: 'DEMO-991', title: fxA.packet.card_title },
      packet: fxA.packet,
      verdict: fxA.verdict,
      cardKind: 'hard',
      chapters,
      dir: join(dir, 'chapters'),
      resultVersion: 'rv-991',
      speak: async (_t, p) => makeTestWav(p, 0.5),
      clipJobs: { lockFilePath: join(dir, 'lock-a') },
      invokePlanner: async ({ prompt }) => {
        plannerCalls++
        plannerPrompt = prompt
        return {
          tokens: { input: 10, output: 10, total: 20 },
          output: {
            kind: 'walkthrough',
            title: 'Counter check',
            sentences: [
              { text: 'Before, the check counted five items and failed.', side: 'before', media_id: 'm-log', quote: 'Before row: 5 entries counted. FAIL' },
              { text: 'It counted three items and passed.', side: 'after', media_id: 'm-log', quote: 'After row: 3 entries counted. PASS' },
            ],
            missing_proof: null,
          },
        }
      },
      invokeVerifier: async ({ prompt }) => {
        verifierCalls++
        verifyPrompt = prompt
        return {
          tokens: { input: 10, output: 10, total: 20 },
          output: {
            sentences: [
              { sentence_index: 0, confirmed: true, side_confirmed: true, verified_text: null, note: null },
              { sentence_index: 1, confirmed: true, side_confirmed: true, verified_text: 'Now, the new version counts three items and passes.', note: null },
            ],
            private_data_media_ids: [],
          },
        }
      },
    })
    expect(res.ok).toBe(true)
    expect(plannerCalls).toBe(1)
    expect(verifierCalls).toBe(1)
    expect(plannerPrompt).toMatch(/stand alone/i)
    expect(plannerPrompt).toMatch(/Never use a pronoun/i)
    expect(verifyPrompt).toMatch(/in spoken order/i)
    expect(verifyPrompt).toMatch(/mistaken by a listener for the wrong version/i)

    const saved = chapters.read('DEMO-991', fxA.packet.packet_version, [{
      media_id: 'm-log', card_key: 'DEMO-991', filename: 'log.txt', mime_type: 'text/plain', size_bytes: fxA.logBuf.byteLength,
      duration_s: null, media_url: '/m-log', access: 'available', access_reason: null, current: true,
    }], fxA.verdict.logged_at)
    const ch = saved.chapters[0]!
    expect(ch.captions.map(c => c.text)).toEqual([
      'Before, the check counted five items and failed.',
      'Now, the new version counts three items and passes.',
    ])
    expect(ch.blocks?.[0]).toMatchObject({
      format: 'sequence',
      steps: [
        expect.objectContaining({ observation: 'Before row: 5 entries counted. FAIL' }),
        expect.objectContaining({ observation: 'After row: 3 entries counted. PASS' }),
      ],
    })

    // Case 2: verified_text on an "after" sentence still enforces the per-sentence / total word limits
    const fxB = buildFixture('DEMO-992', logContent)
    const tooLong = Array.from({ length: 24 }, (_, i) => `word${i}`).join(' ') + '.'
    const resTooLong = await runClipJobForCard({
      source: fxB.src,
      target: { id: '992', key: 'DEMO-992', title: fxB.packet.card_title },
      packet: fxB.packet,
      verdict: fxB.verdict,
      cardKind: 'hard',
      chapters,
      dir: join(dir, 'chapters'),
      resultVersion: 'rv-992',
      speak: async (_t, p) => makeTestWav(p, 0.5),
      clipJobs: { lockFilePath: join(dir, 'lock-b') },
      invokePlanner: async () => ({
        tokens: { input: 10, output: 10, total: 20 },
        output: {
          kind: 'walkthrough',
          title: 'Too long rewrite check',
          sentences: [
            { text: 'It counted three items and passed.', side: 'after', media_id: 'm-log', quote: 'After row: 3 entries counted. PASS' },
          ],
          missing_proof: null,
        },
      }),
      invokeVerifier: async () => ({
        tokens: { input: 10, output: 10, total: 20 },
        output: {
          sentences: [
            { sentence_index: 0, confirmed: true, side_confirmed: true, verified_text: tooLong, note: null },
          ],
          private_data_media_ids: [],
        },
      }),
    })
    expect(resTooLong.ok).toBe(false)
    expect(resTooLong.noProof).toBe(true)

    // Case 3: when "before" is dropped by verifier and "after" uses verified_text, remaining clip stays self-contained & preserves after side
    const fxC = buildFixture('DEMO-993', logContent)
    const resDropBefore = await runClipJobForCard({
      source: fxC.src,
      target: { id: '993', key: 'DEMO-993', title: fxC.packet.card_title },
      packet: fxC.packet,
      verdict: fxC.verdict,
      cardKind: 'hard',
      chapters,
      dir: join(dir, 'chapters'),
      resultVersion: 'rv-993',
      speak: async (_t, p) => makeTestWav(p, 0.5),
      clipJobs: { lockFilePath: join(dir, 'lock-c') },
      invokePlanner: async () => ({
        tokens: { input: 10, output: 10, total: 20 },
        output: {
          kind: 'walkthrough',
          title: 'Drop before keep after',
          sentences: [
            { text: 'Before, five wrong items appeared.', side: 'before', media_id: 'm-log', quote: 'Before row: 5 entries counted. FAIL' },
            { text: 'It counted three items and passed.', side: 'after', media_id: 'm-log', quote: 'After row: 3 entries counted. PASS' },
          ],
          missing_proof: null,
        },
      }),
      invokeVerifier: async () => ({
        tokens: { input: 10, output: 10, total: 20 },
        output: {
          sentences: [
            { sentence_index: 0, confirmed: false, side_confirmed: false, verified_text: null, note: 'Dropped.' },
            { sentence_index: 1, confirmed: true, side_confirmed: true, verified_text: 'Now, the new version counted three entries and passed.', note: null },
          ],
          private_data_media_ids: [],
        },
      }),
    })
    expect(resDropBefore.ok).toBe(true)
    const savedC = chapters.read('DEMO-993', fxC.packet.packet_version, [{
      media_id: 'm-log', card_key: 'DEMO-993', filename: 'log.txt', mime_type: 'text/plain', size_bytes: fxC.logBuf.byteLength,
      duration_s: null, media_url: '/m-log', access: 'available', access_reason: null, current: true,
    }], fxC.verdict.logged_at)
    expect(savedC.chapters[0]!.captions.map(c => c.text)).toEqual([
      'Now, the new version counted three entries and passed.',
    ])
  }, 60_000)
})
