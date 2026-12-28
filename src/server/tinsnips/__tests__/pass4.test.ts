import { seedAutomaticResult } from './liveApi'
import { resultVersion } from '../queue'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import ffmpegStatic from 'ffmpeg-static'
import type { ReviewPacket, ReviewerVerdictRef } from '../../../shared/reviewPacket'
import { tinsnipsClipUsageOkSchema, type TinsnipsQueueAnswer } from '../../../shared/tinsnipsApi'
import { loadTinsnipsConfigSync } from '../config'
import {
  renderWalkthroughDiagramPng,
  runClipJobForCard,
  streamMediaToFile,
  verifyClipPlan,
} from '../chapters/clipJob'
import { ChapterService } from '../chapters/service'
import { IntakeWorker } from '../intake'
import { MemoryCardSource, type OpenedMedia } from '../source'
import { TinsnipsStore } from '../store'
import { TinsnipsApi } from '../api'
import type { JiraWork } from '../../reconciliation/jiraWork'

const tempDirs: string[] = []
function makeRoot(config?: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), 'tinsnips-pass4-'))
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
    card_key: 'DEMO-401',
    card_title: 'Persist saved filter bar',
    review_cycle_id: 'rc-401-1',
    contract_version: null,
    build: { kind: 'app', revision: 'rev-401', url: null },
    packet_version: 'pkt-401-1',
    assembled_at: '2026-12-26T10:00:00Z',
    import_kind: 'live',
    related_cards: [],
    plan: [{
      criterion_id: 'AC-01',
      source_kind: 'listed' as const,
      outcome: { given: 'List view', when: 'Reload', expect: 'Filter stays selected', fails_if: 'Resets' },
      method: 'independent_check',
      setup: { environment: 'isolated', role: 'inspector', data: 'sample', equipment: 'read-only', steps: ['Reload'] },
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
      captured_at: '2026-12-26T10:05:00Z',
      build_revision: 'rev-401',
      source: { kind: 'jira_attachment', id: 'm-rec', url: null },
      access: { status: 'available', reason: null },
      media: [{ kind: 'video', url: 'https://example.invalid/demo.mp4', caption: 'before-after.mp4' }],
    }],
    findings: [{
      criterion_id: 'AC-01',
      state: 'pass',
      basis: 'independent',
      verifier: 'inspector:gpt-6.3-astra',
      checked_at: '2026-12-26T10:06:00Z',
      evidence_ids: ['ev-1'],
      note: 'Filter stays selected across reload.',
    }],
    recommendation: {
      action: 'accept',
      destination: 'Done',
      eligible: true,
      blockers: [],
      remaining_question: null,
      intent: 'Saved filter selection survives reload.',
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

const shot: ReviewPacket['evidence'][number] = {
  ...makePacket().evidence[0]!,
  source: { kind: 'jira_attachment', id: 'm-pic', url: null },
  media: [{ kind: 'image', url: 'shot.png', caption: 'shot.png' }],
}

function makeVerdict(packet: ReviewPacket, cardKind: 'visual' | 'hard' | 'simple' = 'simple'): ReviewerVerdictRef {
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
    topic: 'Queue filters',
    line: `${packet.card_title}.`,
    card_kind: cardKind,
    logged_at: '2026-12-26T10:10:00Z',
    model: 'gpt-6.3-astra',
    sandbox: 'read-only',
  } as ReviewerVerdictRef
}

function fakeTargetWork(): JiraWork {
  return {
    get: async () => ({ outcome: 'unavailable', card: null, error: 'none' }),
    listAttachments: async () => [],
    statusHistory: async () => null,
    transition: async (w: { verb: string }) => ({
      outcome: 'saved',
      card: { key: 'DEMO-401', name: 'Accepted', status: w.verb === 'Accept Final' ? 'Done' : 'Waiting for Prod Release' } as unknown as Record<string, unknown>,
      receiptId: 'rec-4',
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

function makeSampleMedia(dir: string) {
  const ffmpeg = typeof ffmpegStatic === 'string' && ffmpegStatic.length > 0 ? ffmpegStatic : 'ffmpeg'
  const mp4 = join(dir, 'sample-rec.mp4')
  const png = join(dir, 'sample-shot.png')
  execFileSync(ffmpeg, [
    '-hide_banner', '-nostats', '-f', 'lavfi', '-i', 'color=c=0x1d2d3a:s=320x240:r=15:d=3',
    '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo:d=3',
    '-shortest', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-y', mp4,
  ], { stdio: 'ignore' })
  execFileSync(ffmpeg, [
    '-hide_banner', '-nostats', '-f', 'lavfi', '-i', 'color=c=0x2c4b3a:s=320x240:d=1',
    '-frames:v', '1', '-y', png,
  ], { stdio: 'ignore' })
  return { mp4Bytes: readFileSync(mp4), pngBytes: readFileSync(png) }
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

describe('Pass 4 (AC-04, AC-05) alternating jobs, verified clip planner, visual/hard auto-clips, fallbacks, quota & token route', () => {
  it('verifies clip plans strictly against card files, times, quotes, diagrams, and 40-word limit', () => {
    const media = [
      { media_id: 'm-vid', card_key: 'DEMO-401', filename: 'before-after.mp4', mime_type: 'video/mp4', size_bytes: 1000, duration_s: null, media_url: '/m-vid', access: 'available' as const, access_reason: null, current: true },
      { media_id: 'm-pic', card_key: 'DEMO-401', filename: 'screen.png', mime_type: 'image/png', size_bytes: 500, duration_s: null, media_url: '/m-pic', access: 'available' as const, access_reason: null, current: true },
      { media_id: 'm-txt', card_key: 'DEMO-401', filename: 'proof.txt', mime_type: 'text/plain', size_bytes: 200, duration_s: null, media_url: '/m-txt', access: 'available' as const, access_reason: null, current: true },
    ]
    const probes = {
      'm-vid': { duration_s: 4.5, width: 320, height: 240, has_audio: true, mono: false },
    }
    const textByMediaId = {
      'm-txt': 'Retry queue flushes all three batches in order without losing the second entry.',
    }

    const verified = verifyClipPlan({
      plan: {
        kind: 'before_after',
        title: 'Filter toggle',
        sentences: [
          { text: 'Valid clip excerpt from recording.', media_id: 'm-vid', start_s: 0.5, end_s: 2.5 },
          { text: 'Out of bounds time must be dropped.', media_id: 'm-vid', start_s: 9.0, end_s: 11.0 },
          { text: 'Missing file must be dropped.', media_id: 'm-missing', start_s: 0.1, end_s: 1.0 },
          {
            text: 'Walkthrough diagram must be stripped from before_after.',
            media_id: 'm-pic',
            diagram: { heading: 'Should strip', boxes: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], arrows: [{ from: 'a', to: 'b' }] },
          },
        ],
      },
      media,
      probes,
      textByMediaId,
      cardCorpus: '',
    })
    expect(verified.kept.map(k => k.text)).toEqual([
      'Valid clip excerpt from recording.',
      'Walkthrough diagram must be stripped from before_after.',
    ])
    expect(verified.kept[1]!.diagram).toBeNull()

    const walkthrough = verifyClipPlan({
      plan: {
        kind: 'walkthrough',
        title: 'Retry order',
        sentences: [
          {
            text: 'The retry queue flushes three batches cleanly.',
            media_id: 'm-txt',
            quote: 'flushes all three batches in order',
            diagram: { heading: 'Batch flow', boxes: [{ id: 'q', label: 'Queue' }, { id: 's', label: 'Save' }], arrows: [{ from: 'q', to: 's' }] },
          },
          {
            text: 'Invented quote must be dropped.',
            media_id: 'm-txt',
            quote: 'this exact sentence is invented and absent',
          },
          {
            text: 'Unsupported diagram only sentence must be dropped.',
            diagram: { heading: 'No proof', boxes: [{ id: 'x', label: 'X' }, { id: 'y', label: 'Y' }], arrows: [] },
          },
        ],
      },
      media,
      probes,
      textByMediaId,
      cardCorpus: '',
    })
    expect(walkthrough.kept).toHaveLength(1)
    expect(walkthrough.kept[0]!.quote).toBe('flushes all three batches in order')
    expect(walkthrough.kept[0]!.diagram?.heading).toBe('Batch flow')

    // Word budget > 40 words enforces cap cleanly
    const overBudget = verifyClipPlan({
      plan: {
        kind: 'walkthrough',
        title: 'Budget cap',
        sentences: [
          { text: Array.from({ length: 35 }, () => 'word').join(' '), media_id: 'm-pic' },
          { text: Array.from({ length: 10 }, () => 'extra').join(' '), media_id: 'm-pic' },
        ],
      },
      media,
      probes,
      textByMediaId,
      cardCorpus: '',
    })
    expect(overBudget.kept).toHaveLength(1)
  })

  it('alternates Make Snip jobs with queued intake reviews, renders real before_after and walkthrough clips, handles visual/hard auto-clips, fallbacks & snips_per_day', async () => {
    const mediaDir = makeRoot()
    const { mp4Bytes, pngBytes } = makeSampleMedia(mediaDir)
    const dir = makeRoot({
      ask: { ownerLogins: ['owner@example.ts.net'] },
      tinsnips: {
        intake: true,
        snips_per_day: 3,
        liveActions: true,
        no_write_hosts: ['demo-computer'],
        live_action_cards: ['DEMO-401', 'DEMO-402', 'DEMO-403', 'DEMO-404', 'DEMO-405'],
      },
    })
    expect(loadTinsnipsConfigSync(dir).snipsPerDay).toBe(3)

    const p1 = makePacket({
      card_key: 'DEMO-401',
      card_title: 'Persist saved filter bar',
      review_cycle_id: 'rc-401-1',
      packet_version: 'pkt-401-1',
    })
    const p2 = makePacket({
      card_key: 'DEMO-402',
      card_title: 'Walkthrough backend queue',
      review_cycle_id: 'rc-402-1',
      build: { kind: 'app', revision: 'rev-402', url: null },
      packet_version: 'pkt-402-1',
      evidence: [
        {
          evidence_id: 'ev-txt',
          criterion_ids: ['AC-01'],
          role: 'inspector',
          environment: 'isolated',
          reported_by: 'inspector:gpt-6.3-astra',
          captured_at: '2026-12-26T10:05:00Z',
          build_revision: 'rev-402',
          source: { kind: 'jira_attachment', id: 'm-txt', url: null },
          access: { status: 'available', reason: null },
          media: [{ kind: 'file', url: 'https://example.invalid/proof.txt', caption: 'proof.txt' }],
        },
        {
          evidence_id: 'ev-pic',
          criterion_ids: ['AC-01'],
          role: 'inspector',
          environment: 'isolated',
          reported_by: 'inspector:gpt-6.3-astra',
          captured_at: '2026-12-26T10:05:00Z',
          build_revision: 'rev-402',
          source: { kind: 'jira_attachment', id: 'm-pic', url: null },
          access: { status: 'available', reason: null },
          media: [{ kind: 'image', url: 'https://example.invalid/screen.png', caption: 'screen.png' }],
        },
      ],
      findings: [{
        criterion_id: 'AC-01',
        state: 'pass',
        basis: 'independent',
        verifier: 'inspector:gpt-6.3-astra',
        checked_at: '2026-12-26T10:06:00Z',
        evidence_ids: ['ev-txt', 'ev-pic'],
        note: 'Verified from proof text and screenshot.',
      }],
    })
    const p3NoProof = makePacket({
      card_key: 'DEMO-403',
      card_title: 'Fix missing recording item',
      review_cycle_id: 'rc-403-1',
      packet_version: 'pkt-403-1',
      evidence: [{
        evidence_id: 'ev-1',
        criterion_ids: ['AC-01'],
        role: 'inspector',
        environment: 'isolated',
        reported_by: 'inspector:gpt-6.3-astra',
        captured_at: '2026-12-26T10:05:00Z',
        build_revision: 'rev-401',
        source: { kind: 'other', id: 'note-1', url: null },
        access: { status: 'available', reason: null },
        media: [],
      }],
    })
    const p4Visual = makePacket({
      card_key: 'DEMO-404',
      card_title: 'Auto visual spacing tweak',
      review_cycle_id: 'rc-404-1',
      build: { kind: 'app', revision: 'rev-404', url: null },
      packet_version: 'pkt-404-1',
      evidence: [{
        evidence_id: 'ev-vpic',
        criterion_ids: ['AC-01'],
        role: 'inspector',
        environment: 'isolated',
        reported_by: 'inspector:gpt-6.3-astra',
        captured_at: '2026-12-26T10:05:00Z',
        build_revision: 'rev-404',
        source: { kind: 'jira_attachment', id: 'm-vpic', url: null },
        access: { status: 'available', reason: null },
        media: [{ kind: 'image', url: 'https://example.invalid/v.png', caption: 'v.png' }],
      }],
      findings: [{
        criterion_id: 'AC-01',
        state: 'pass',
        basis: 'independent',
        verifier: 'inspector:gpt-6.3-astra',
        checked_at: '2026-12-26T10:06:00Z',
        evidence_ids: ['ev-vpic'],
        note: 'Visual spacing confirmed.',
      }],
    })
    const p5Quota = makePacket({
      card_key: 'DEMO-405',
      card_title: 'Over daily quota card',
      review_cycle_id: 'rc-405-1',
      packet_version: 'pkt-405-1',
    })

    const source = new MemoryCardSource('live', [p1, p2, p3NoProof, p4Visual, p5Quota], null)
    ;(source as unknown as { jiraTarget: JiraWork }).jiraTarget = fakeTargetWork()
    ;(source as unknown as { readFacts: typeof source.readFacts }).readFacts = async target => ({
      area: 'Review',
      card_url: `https://example.invalid/browse/${target.key}`,
      parent: null,
      has_blocker: false,
    })
    source.listMedia = async (_target, pkt) => {
      if (!pkt) return []
      if (pkt.card_key === 'DEMO-401' || pkt.card_key === 'DEMO-405') {
        return [{ media_id: 'm-rec', card_key: pkt.card_key, filename: 'before-after.mp4', mime_type: 'video/mp4', size_bytes: mp4Bytes.length, duration_s: null, media_url: `/m-${pkt.card_key}`, access: 'available', access_reason: null, current: true }]
      }
      if (pkt.card_key === 'DEMO-402') {
        return [
          { media_id: 'm-txt', card_key: 'DEMO-402', filename: 'proof.txt', mime_type: 'text/plain', size_bytes: 120, duration_s: null, media_url: '/m-txt', access: 'available', access_reason: null, current: true },
          { media_id: 'm-pic', card_key: 'DEMO-402', filename: 'screen.png', mime_type: 'image/png', size_bytes: pngBytes.length, duration_s: null, media_url: '/m-pic', access: 'available', access_reason: null, current: true },
        ]
      }
      if (pkt.card_key === 'DEMO-404') {
        return [{ media_id: 'm-vpic', card_key: 'DEMO-404', filename: 'v.png', mime_type: 'image/png', size_bytes: pngBytes.length, duration_s: null, media_url: '/m-vpic', access: 'available', access_reason: null, current: true }]
      }
      return []
    }
    source.openMedia = async (_target, mediaId): Promise<OpenedMedia> => {
      if (mediaId === 'm-rec') return { status: 200, headers: { 'Content-Type': 'video/mp4' }, body: mp4Bytes, closedReason: null }
      if (mediaId === 'm-pic' || mediaId === 'm-vpic') return { status: 200, headers: { 'Content-Type': 'image/png' }, body: pngBytes, closedReason: null }
      if (mediaId === 'm-txt') return { status: 200, headers: { 'Content-Type': 'text/plain' }, body: Buffer.from('The background queue flushes items without dropping pending requests.'), closedReason: null }
      return { status: 404, headers: {}, body: null, closedReason: 'Missing' }
    }

    const dbPath = join(dir, 'tinsnips', 'tinsnips.sqlite')
    const store = new TinsnipsStore(dbPath)
    let fakeDay = '2026-12-26'
    const executionOrder: string[] = []

    const api = new TinsnipsApi(source, new MemoryCardSource('isolated', []), store, dir, new TinsnipsStore(join(dir, 'iso.sqlite')), undefined, {
      whois: async () => ({ Node: { ComputedName: 'demo-phone', Name: 'demo-phone.sample.example.' } }),
      intake: {
        now: () => Date.parse(`${fakeDay}T12:00:00Z`),
        speak: async (_text, wavPath) => makeTestWav(wavPath, 0.7),
        clipJobs: { lockFilePath: join(dir, 'clip-test.lock') },
        runInspector: async (_src, _t, pkt) => {
          executionOrder.push(`review:${pkt.card_key}`)
          return makeVerdict(pkt, pkt.card_key === 'DEMO-404' ? 'visual' : 'simple')
        },
        invokeSecondLook: async () => ({
          criteria: [{ criterion_id: 'AC-01', confirmed: true, note: 'Verified.' }],
          line_supported: true,
          line_concern: null,
          concerns: [],
          summary: 'Verified.',
        }),
        invokeClipVerifier: async ({ cardKey, prompt }) => {
          const rows = JSON.parse(prompt.split('sentences_to_check:\n')[1]!)
          if (cardKey === 'DEMO-402') expect(rows[0].diagram).toEqual({
            heading: 'Queue Flush Order', boxes: [{ id: 'b1', label: 'Intake' }, { id: 'b2', label: 'Clip' }],
            arrows: [{ from: 'b1', to: 'b2', label: 'alt' }],
          })
          return {
            tokens: { input: 1, output: 1, total: 2 },
            output: { sentences: rows.map((_: unknown, sentence_index: number) => ({
              sentence_index, confirmed: true, side_confirmed: true, diagram_confirmed: cardKey === 'DEMO-402' && sentence_index === 0,
            })), private_data_media_ids: [] },
          }
        },
        invokeClipPlanner: async ({ cardKey }) => {
          executionOrder.push(`clip:${cardKey}`)
          if (cardKey === 'DEMO-401' || cardKey === 'DEMO-405') {
            return {
              tokens: { input: 120, output: 45, total: 165 },
              output: {
                kind: 'before_after',
                title: 'Filter persistence',
                sentences: [{ text: 'The filter stays checked after reload.', media_id: 'm-rec', start_s: 0.2, end_s: 2.2 }],
                missing_proof: null,
              },
            }
          }
          if (cardKey === 'DEMO-402') {
            return {
              tokens: { input: 180, output: 60, total: 240 },
              output: {
                kind: 'walkthrough',
                title: 'Queue flush walkthrough',
                sentences: [{
                  text: 'Quoted logs confirm no pending requests are dropped.',
                  media_id: 'm-txt',
                  quote: 'flushes items without dropping pending requests',
                  diagram: {
                    heading: 'Queue Flush Order',
                    boxes: [{ id: 'b1', label: 'Intake' }, { id: 'b2', label: 'Clip' }],
                    arrows: [{ from: 'b1', to: 'b2', label: 'alt' }],
                  },
                }, {
                  text: 'Pending requests remain in the queue.',
                  media_id: 'm-txt',
                  quote: 'without dropping pending requests',
                  diagram: { heading: 'Unsupported', boxes: [{ id: 'a', label: 'Cache' }, { id: 'b', label: 'Backup' }], arrows: [] },
                }],
                missing_proof: null,
              },
            }
          }
          if (cardKey === 'DEMO-404') {
            return {
              tokens: { input: 90, output: 30, total: 120 },
              output: {
                kind: 'before_after',
                title: 'Visual spacing',
                sentences: [{ text: 'Updated margin matches card.', side: 'after', media_id: 'm-vpic' }],
                missing_proof: null,
              },
            }
          }
          // DEMO-403 has no proof files
          return {
            tokens: { input: 70, output: 20, total: 90 },
            output: {
              kind: 'before_after',
              title: 'Missing',
              sentences: [{ text: 'Invented claim.', media_id: null }],
              missing_proof: 'There is no recording of this change',
            },
          }
        },
      },
    })

    // Seed intake results via queue GET
    await invokeApi(api, 'GET', '/api/tinsnips/queue?scope=live')
    await api.intake!.waitForIdle()

    // DEMO-404 (visual) should automatically get a clip in Individual without Make Snip; DEMO-401, 402, 403, 405 are simple -> Bulk (0 auto-clip runs for them)
    expect(executionOrder.filter(x => x.startsWith('clip:'))).toEqual(['clip:DEMO-404'])
    const qAfterIntake = (await invokeApi(api, 'GET', '/api/tinsnips/queue?scope=live&wait=1')).json.data as TinsnipsQueueAnswer
    const c404 = qAfterIntake.cards.find(c => c.card_key === 'DEMO-404')!
    expect(c404.bucket).toBe('needs_input')
    expect(c404.has_clip).toBe(true)

    // Enqueue reviews again (by inserting a queued job) + Make Snip on DEMO-401, 403 (fallback uses 0 slots), 402 (fills slot 3), 405 (waits on quota)
    for (const [idx, card] of [p1, p3NoProof, p2, p5Quota].entries()) {
      const sRes = await invokeApi(api, 'POST', '/api/tinsnips/snip', {
        operation_id: `op-snip-${idx + 1}`,
        scope: 'live',
        card_key: card.card_key,
        review_cycle_id: card.review_cycle_id,
      })
      expect(sRes.status).toBe(200)
    }
    await api.intake!.waitForIdle()

    const qAfterSnips = (await invokeApi(api, 'GET', '/api/tinsnips/queue?scope=live&wait=1')).json.data as TinsnipsQueueAnswer
    const row401 = qAfterSnips.cards.find(c => c.card_key === 'DEMO-401')!
    const row402 = qAfterSnips.cards.find(c => c.card_key === 'DEMO-402')!
    const row403 = qAfterSnips.cards.find(c => c.card_key === 'DEMO-403')!
    const row405 = qAfterSnips.cards.find(c => c.card_key === 'DEMO-405')!

    // DEMO-401 & DEMO-402 succeeded (`ready`, `has_clip: true`)
    expect(row401.snip_state).toBe('ready')
    expect(row401.has_clip).toBe(true)
    expect(row402.snip_state).toBe('ready')
    expect(row402.has_clip).toBe(true)

    // Verify DEMO-402 walkthrough card carries Explanation diagram label & real quote proof
    const card402 = (await invokeApi(api, 'GET', '/api/tinsnips/card/DEMO-402?scope=live')).json.data as { chapters: Array<{ blocks?: Array<{ steps: Array<{ actor: string }> }> }> }
    expect(card402.chapters[0]!.blocks![0]!.steps.filter(s => s.actor === 'Explanation')).toHaveLength(1)

    // DEMO-403 had no proof -> moved out of Preparing to Individual (`fallback`) with fixed fallback_line preserving title
    expect(row403.snip_state).toBe('fallback')
    expect(row403.bucket).toBe('needs_input')
    expect(row403.has_clip).toBe(false)
    expect(row403.prepared_title).toBeNull()
    expect(row403.fallback_line).toBe('There is no recording of this change.')

    // Daily quota was 3: DEMO-404 (auto), DEMO-401, DEMO-402 used all 3 slots -> DEMO-405 stayed waiting_quota (`preparing`)!
    expect(row405.snip_state).toBe('preparing')
    expect(row405.bucket).toBe('gathering')

    // Usage & token GET route reports day, limit, used=3, remaining=0, and token totals
    const usageRes = tinsnipsClipUsageOkSchema.parse((await invokeApi(api, 'GET', '/api/tinsnips/clips/usage?day=2026-12-26')).json).data
    expect(usageRes.limit).toBe(3)
    expect(usageRes.used).toBe(3)
    expect(usageRes.remaining).toBe(0)
    expect(usageRes.tokens.total).toBeGreaterThan(0)

    // Next day arrives -> DEMO-405 completes out of waiting_quota!
    fakeDay = '2026-12-27'
    api.intake!.wake()
    await api.intake!.waitForIdle()
    const qNextDay = (await invokeApi(api, 'GET', '/api/tinsnips/queue?scope=live&wait=1')).json.data as TinsnipsQueueAnswer
    expect(qNextDay.cards.find(c => c.card_key === 'DEMO-405')?.snip_state).toBe('ready')

    // Also test explicit alternation when reviews & clips wait in the same queue
    store.enqueueClipJob({ card_key: 'DEMO-401', review_cycle_id: 'alt-1', packet_version: 'p', result_version: 'alt-rv-1', priority: 1, nowIso: '2026-12-27T12:00:00Z' })
    const altOrder: string[] = []
    const storeAlt = new TinsnipsStore(':memory:')
    const pA = makePacket({ card_key: 'DEMO-A', review_cycle_id: 'rA', packet_version: 'pA' })
    const pB = makePacket({ card_key: 'DEMO-B', review_cycle_id: 'rB', packet_version: 'pB' })
    const pC = makePacket({ card_key: 'DEMO-C', review_cycle_id: 'rC', packet_version: 'pC' })
    const altSrc = new MemoryCardSource('live', [pA, pB, pC], null, {},
      { 'DEMO-A:ev-1-1': mp4Bytes, 'DEMO-B:ev-1-1': mp4Bytes },
      { 'DEMO-A:ev-1-1': 'video/mp4', 'DEMO-B:ev-1-1': 'video/mp4' })
    const altWorker = new IntakeWorker(altSrc, storeAlt, {
      root: dir,
      snipsPerDay: 20,
      speak: async (_t, w) => makeTestWav(w, 0.5),
      clipJobs: { lockFilePath: join(dir, 'clip-test.lock') },
      runInspector: async (_s, _t, pkt) => {
        altOrder.push(`review:${pkt.card_key}`)
        return makeVerdict(pkt, 'simple')
      },
      invokeSecondLook: async () => ({ criteria: [{ criterion_id: 'AC-01', confirmed: true, note: 'ok' }], line_supported: true, line_concern: null, concerns: [], summary: 'ok' }),
      invokeClipPlanner: async ({ cardKey }) => {
        altOrder.push(`clip:${cardKey}`)
        return { tokens: { input: 10, output: 10, total: 20 }, output: { kind: 'before_after', title: 'X', sentences: [{ text: 'No file.', media_id: null }] } }
      },
    })
    altWorker.observeListed(
      [{ id: 'pA', key: 'DEMO-A', title: pA.card_title }, { id: 'pB', key: 'DEMO-B', title: pB.card_title }],
      new Map([['DEMO-A', pA], ['DEMO-B', pB]]),
    )
    for (const card of [pA, pB]) {
      storeAlt.saveSnipRequest({
        card_key: card.card_key, review_cycle_id: card.review_cycle_id, packet_version: card.packet_version,
        result_version: resultVersion(makeVerdict(card)), operation_id: 'snip-' + card.card_key,
        requested_at: '2026-12-27T10:00:02Z', state: 'preparing',
      })
    }
    altWorker.wake()
    await altWorker.waitForIdle()
    expect(altOrder).toEqual(['review:DEMO-A', 'clip:DEMO-A', 'review:DEMO-B', 'clip:DEMO-B'])
    altWorker.stop()
    storeAlt.close()

    api.intake!.stop()
    await api.intake!.waitForIdle()
    store.close()
    expect(existsSync(join(dir, 'tinsnips', 'chapters', 'cards', 'DEMO-401.json'))).toBe(true)
  }, 60_000)

  it('repairs 1-8 & 10-11: attaches visuals, verifies before/after & customer data, plays moving recordings, distinguishes proof vs card quotes, exact arrows, 40-word re-ask, voice gate & streamed download', async () => {
    const dir = makeRoot()
    const { mp4Bytes, pngBytes } = makeSampleMedia(dir)
    const pkt = makePacket({
      card_key: 'DEMO-420',
      card_title: 'Card headline text',
      recommendation: { action: 'accept', destination: 'Done', eligible: true, blockers: [], remaining_question: null, intent: 'Card summary body.', unmet_criterion_ids: [] },
      evidence: [
        ...makePacket().evidence,
        { ...shot, evidence_id: 'ev-pic', media: [{ kind: 'image', url: 'after-shot.png', caption: 'after-shot.png' }] },
        {
          ...shot, evidence_id: 'ev-txt',
          source: { kind: 'jira_attachment', id: 'm-txt', url: null },
          media: [{ kind: 'file', url: 'proof.log', caption: 'proof.log' }],
        },
      ],
    })
    const source = new MemoryCardSource('live', [pkt], null)
    source.listMedia = async () => [
      { media_id: 'm-rec', card_key: 'DEMO-420', filename: 'before-after.mp4', mime_type: 'video/mp4', size_bytes: mp4Bytes.length, duration_s: null, media_url: '/m-rec', access: 'available', access_reason: null, current: true },
      { media_id: 'm-pic', card_key: 'DEMO-420', filename: 'after-shot.png', mime_type: 'image/png', size_bytes: pngBytes.length, duration_s: null, media_url: '/m-pic', access: 'available', access_reason: null, current: true },
      { media_id: 'm-txt', card_key: 'DEMO-420', filename: 'proof.log', mime_type: 'text/plain', size_bytes: 80, duration_s: null, media_url: '/m-txt', access: 'available', access_reason: null, current: true },
    ]
    source.openMedia = async (_t, id): Promise<OpenedMedia> => {
      if (id === 'm-rec') return { status: 200, headers: { 'Content-Type': 'video/mp4' }, body: mp4Bytes, closedReason: null }
      if (id === 'm-pic') return { status: 200, headers: { 'Content-Type': 'image/png' }, body: pngBytes, closedReason: null }
      return { status: 200, headers: { 'Content-Type': 'text/plain' }, body: Buffer.from('Attached log confirms saved state.'), closedReason: null }
    }
    const chapters = new ChapterService({ dir: `${dir}/chapters` })
    const lockOpts = { lockFilePath: join(dir, 'clip420.lock') }
    let plannerImagesCount = 0
    let plannerPromptSeen = ''
    let verifierImagesCount = 0
    let plannerCalls = 0

    // Points 1, 2, 3, 6, 10: planner gets visuals, over-40 triggers re-ask, verifier drops contradicting sentence & rejects unconfirmed before
    const res1 = await runClipJobForCard({
      source,
      target: { id: '420', key: 'DEMO-420', title: pkt.card_title },
      packet: pkt,
      verdict: makeVerdict(pkt, 'visual'),
      cardKind: 'visual',
      chapters,
      dir: `${dir}/chapters`,
      resultVersion: 'rv-420-1',
      clipJobs: lockOpts,
      speak: async (_t, wav) => makeTestWav(wav, 1.2),
      invokePlanner: async ({ images, prompt }) => {
        plannerCalls++
        plannerImagesCount = images?.length ?? 0
        plannerPromptSeen = prompt
        if (plannerCalls === 1) {
          return {
            tokens: { input: 10, output: 10, total: 20 },
            output: {
              kind: 'before_after',
              title: 'Too long first pass',
              sentences: [{ text: Array.from({ length: 45 }, () => 'word').join(' '), side: 'after', media_id: 'm-pic' }],
              missing_proof: null,
            },
          }
        }
        return {
          tokens: { input: 10, output: 10, total: 20 },
          output: {
            kind: 'before_after',
            title: 'Moving filter clip',
            sentences: [
              { text: 'Contradicted claim about picture.', side: 'before', media_id: 'm-pic' },
              { text: 'Filter stays active while scrolling.', side: 'after', media_id: 'm-rec', start_s: 0.2, end_s: 2.2 },
            ],
            missing_proof: null,
          },
        }
      },
      invokeVerifier: async ({ images }) => {
        verifierImagesCount = images?.length ?? 0
        return {
          tokens: { input: 5, output: 5, total: 10 },
          output: {
            sentences: [
              { sentence_index: 0, confirmed: false, side_confirmed: false, note: 'Contradicts image.' },
              { sentence_index: 1, confirmed: true, side_confirmed: true, note: null },
            ],
            private_data_media_ids: [],
          },
        }
      },
    })
    expect(res1.error).toBeNull()
    expect(res1).toMatchObject({ ok: true })
    expect(plannerCalls).toBe(2)
    expect(plannerPromptSeen).toContain('Your previous plan had 45 spoken words')
    expect(plannerPromptSeen).toContain('time_s=')
    expect(plannerImagesCount).toBeGreaterThanOrEqual(2)
    expect(verifierImagesCount).toBeGreaterThanOrEqual(2)
    // No confirmed 'before' -> downgraded from 'before_after' to 'walkthrough'
    expect(res1.kind).toBe('walkthrough')
    // Single moving recording starts immediately at offset 0 and plays moving >= 2.0s
    const stored420 = chapters.chapters('DEMO-420', pkt.packet_version, [], null)[0]!
    expect(stored420.original_offset_s).toBe(0)
    expect(stored420.duration_s).toBeGreaterThanOrEqual(2.0)

    // Point 4: private customer data triggers fixed fallback 'The recording shows customer data.'
    const resPriv = await runClipJobForCard({
      source,
      target: { id: '420', key: 'DEMO-420', title: pkt.card_title },
      packet: pkt,
      verdict: makeVerdict(pkt, 'visual'),
      cardKind: 'visual',
      chapters,
      dir: `${dir}/chapters`,
      resultVersion: 'rv-420-priv',
      clipJobs: lockOpts,
      speak: async (_t, wav) => makeTestWav(wav, 0.8),
      invokePlanner: async () => ({
        tokens: { input: 5, output: 5, total: 10 },
        output: { kind: 'before_after', title: 'Private', sentences: [{ text: 'Shows billing address.', side: 'after', media_id: 'm-rec', start_s: 0.1, end_s: 1.5 }], missing_proof: 'Custom hint ignored' },
      }),
      invokeVerifier: async () => ({
        tokens: { input: 5, output: 5, total: 10 },
        output: { sentences: [{ sentence_index: 0, confirmed: true, side_confirmed: true, note: null }], private_data_media_ids: ['m-rec'] },
      }),
    })
    expect(resPriv.ok).toBe(false)
    expect(resPriv.noProof).toBe(true)
    expect(resPriv.fallbackLine).toBe('The recording shows customer data.')

    // Point 8: Voice returning null fails clip (never saves silent clip)
    const resNoVoice = await runClipJobForCard({
      source,
      target: { id: '420', key: 'DEMO-420', title: pkt.card_title },
      packet: pkt,
      verdict: makeVerdict(pkt, 'visual'),
      cardKind: 'visual',
      chapters,
      dir: `${dir}/chapters`,
      resultVersion: 'rv-420-nv',
      invokeVerifier: async () => ({
        tokens: { input: 1, output: 1, total: 2 },
        output: { sentences: [{ sentence_index: 0, confirmed: true, side_confirmed: true }], private_data_media_ids: [] },
      }),
      clipJobs: lockOpts,
      speak: async () => null,
      invokePlanner: async () => ({
        tokens: { input: 5, output: 5, total: 10 },
        output: { kind: 'before_after', title: 'No voice', sentences: [{ text: 'After shot shown.', side: 'after', media_id: 'm-pic' }], missing_proof: null },
      }),
    })
    expect(resNoVoice.ok).toBe(false)
    expect(resNoVoice.noProof).toBe(false)

    // Point 5 & 6 & 10: Quoted proof vs From the card, invalid arrow refusal & non-adjacent diagram PNG, end-only truncation
    const qVerify = verifyClipPlan({
      plan: {
        kind: 'walkthrough',
        title: 'Quotes and arrows',
        sentences: [
          { text: 'First log sentence.', side: 'none', media_id: 'm-txt', quote: 'Attached log confirms saved state.' },
          { text: 'Second card headline sentence.', side: 'none', media_id: null, quote: 'Card headline text' },
          { text: 'Bad arrow rejected.', side: 'none', media_id: 'm-txt', quote: 'Attached log confirms saved state.', diagram: { heading: 'Bad', boxes: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], arrows: [{ from: 'a', to: 'missing' }] } },
        ],
      },
      media: [{ media_id: 'm-txt', card_key: 'DEMO-420', filename: 'proof.log', mime_type: 'text/plain', size_bytes: 80, duration_s: null, media_url: '/m-txt', access: 'available', access_reason: null, current: true }],
      probes: {},
      textByMediaId: { 'm-txt': 'Attached log confirms saved state.' },
      cardCorpus: 'Card headline text',
    })
    expect(qVerify.kept).toHaveLength(2)
    expect(qVerify.kept[0]!.quoteSourceKind).toBe('proof')
    expect(qVerify.kept[1]!.quoteSourceKind).toBe('card')

    const endTrunc = verifyClipPlan({
      plan: {
        kind: 'walkthrough',
        title: 'Order check',
        sentences: [
          { text: Array.from({ length: 28 }, () => 'first').join(' '), side: 'none', media_id: null, quote: 'Card headline text' },
          { text: Array.from({ length: 16 }, () => 'second').join(' '), side: 'none', media_id: null, quote: 'Card headline text' },
          { text: 'short third.', side: 'none', media_id: null, quote: 'Card headline text' },
        ],
      },
      media: [],
      probes: {},
      textByMediaId: {},
      cardCorpus: 'Card headline text',
    })
    // Sentence 1 (28 words) stays; sentence 2 causes truncation from the end so sentence 3 NEVER skips ahead of 2!
    expect(endTrunc.overWordLimit).toBe(true)
    expect(endTrunc.kept).toHaveLength(1)

    const diagPath = join(dir, 'diag-jump.png')
    await renderWalkthroughDiagramPng(
      { heading: 'Jump', boxes: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }, { id: 'c', label: 'C' }], arrows: [{ from: 'a', to: 'c', label: 'skip' }] },
      diagPath,
      lockOpts,
    )
    expect(existsSync(diagPath)).toBe(true)

    // Point 11: streamMediaToFile enforces maxBytes cleanly without loading unbounded body
    const webOver = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(Buffer.alloc(60, 1))
        c.enqueue(Buffer.alloc(60, 2))
        c.close()
      },
    })
    const streamFail = await streamMediaToFile(webOver, join(dir, 'over.bin'), 100)
    expect(streamFail.ok).toBe(false)
    expect(existsSync(join(dir, 'over.bin'))).toBe(false)
  }, 60_000)

  it('repairs 9 & 12: clip quota pauses without counting attempt or leaving Preparing; version change mid-clip drops without fallback', async () => {
    const dir = makeRoot()
    const { pngBytes } = makeSampleMedia(dir)
    const pQ = makePacket({ evidence: [shot], card_key: 'DEMO-430', review_cycle_id: 'rc-430-1', packet_version: 'pkt-430-1' })
    const pSup1 = makePacket({ evidence: [shot], card_key: 'DEMO-431', review_cycle_id: 'rc-431-1', packet_version: 'pkt-431-1' })
    const pSup2 = makePacket({ evidence: [shot], card_key: 'DEMO-431', review_cycle_id: 'rc-431-1', packet_version: 'pkt-431-2' })
    const src = new MemoryCardSource('live', [pQ], null)
    src.listMedia = async (_t, p) => [{ media_id: 'm-pic', card_key: p?.card_key ?? 'DEMO-430', filename: 'shot.png', mime_type: 'image/png', size_bytes: pngBytes.length, duration_s: null, media_url: '/m-pic', access: 'available', access_reason: null, current: true }]
    src.openMedia = async () => ({ status: 200, headers: { 'Content-Type': 'image/png' }, body: pngBytes, closedReason: null })

    const store = new TinsnipsStore(join(dir, 't.sqlite'))
    let nowMs = Date.parse('2026-12-26T10:00:00Z')
    const rv430 = resultVersion(makeVerdict(pQ))
    const rv431 = resultVersion(makeVerdict(pSup1))
    seedAutomaticResult(store, pQ, makeVerdict(pQ))
    seedAutomaticResult(store, pSup1, makeVerdict(pSup1))
    let quotaCalls = 0
    const worker = new IntakeWorker(src, store, {
      root: dir,
      now: () => nowMs,
      quotaDelaysMs: [300_000, 1_800_000, 7_200_000],
      speak: async (_t, w) => makeTestWav(w, 0.7),
      clipJobs: { lockFilePath: join(dir, 'clip430.lock') },
      invokeClipVerifier: async () => ({
        tokens: { input: 1, output: 1, total: 2 },
        output: { sentences: [{ sentence_index: 0, confirmed: true, side_confirmed: true }], private_data_media_ids: [] },
      }),
      invokeClipPlanner: async ({ cardKey }) => {
        if (cardKey === 'DEMO-430') {
          quotaCalls++
          if (quotaCalls === 1) throw new Error('429 quota exceeded')
        }
        if (cardKey === 'DEMO-431') {
          // Simulate packet update mid-clip before storing finished clip
          src.replace([pQ, pSup2])
        }
        return {
          tokens: { input: 5, output: 5, total: 10 },
          output: { kind: 'walkthrough', title: 'OK', sentences: [{ text: 'Updated shot.', side: 'none', media_id: 'm-pic' }], missing_proof: null },
        }
      },
    })

    const obsolete = store.enqueueClipJob({ card_key: pQ.card_key, review_cycle_id: pQ.review_cycle_id,
      packet_version: pQ.packet_version, result_version: resultVersion(makeVerdict(pQ, 'visual')), nowIso: new Date(nowMs).toISOString() })
    worker.wake()
    await worker.waitForIdle()
    expect(store.clipJob(obsolete.job_key)).toBeNull()
    expect(quotaCalls).toBe(0)

    // Enqueue Make Snip + clip job on DEMO-430
    store.saveSnipRequest({ card_key: 'DEMO-430', review_cycle_id: 'rc-430-1', result_version: rv430, operation_id: 'op-430', requested_at: new Date(nowMs).toISOString(), state: 'preparing' })
    const job430 = store.enqueueClipJob({ card_key: 'DEMO-430', review_cycle_id: 'rc-430-1', packet_version: 'pkt-430-1', result_version: rv430, priority: 1, nowIso: new Date(nowMs).toISOString() })
    worker.wake()
    await worker.waitForIdle()
    expect(quotaCalls).toBe(1)
    expect(store.clipJob(job430.job_key)?.state).toBe('queued')
    expect(store.clipJob(job430.job_key)?.attempts).toBe(0)
    expect(store.snipRequest('DEMO-430', 'rc-430-1', rv430)?.state).toBe('preparing')

    nowMs += 300_001
    worker.wake()
    await worker.waitForIdle()
    expect(store.clipJob(job430.job_key)?.state).toBe('completed')
    expect(store.snipRequest('DEMO-430', 'rc-430-1', rv430)?.state).toBe('ready')

    // Point 12: DEMO-431 changes mid-clip -> stale job dropped without writing fallback line
    src.replace([pQ, pSup1])
    store.saveSnipRequest({ card_key: 'DEMO-431', review_cycle_id: 'rc-431-1', result_version: rv431, operation_id: 'op-431', requested_at: new Date(nowMs).toISOString(), state: 'preparing' })
    const job431 = store.enqueueClipJob({ card_key: 'DEMO-431', review_cycle_id: 'rc-431-1', packet_version: 'pkt-431-1', result_version: rv431, priority: 1, nowIso: new Date(nowMs).toISOString() })
    worker.wake()
    await worker.waitForIdle()
    expect(store.clipJob(job431.job_key)).toBeNull()
    expect(store.snipRequest('DEMO-431', 'rc-431-1', rv431)?.state).toBe('preparing')

    worker.stop()
    await worker.waitForIdle()
    store.close()
  }, 60_000)

  it('repairs 15 & 16: waits for placement when intake is off, drops delisted jobs quietly, retries transient reads, and closes round changes', async () => {
    // Point 15a: With intake off the review team makes the clip.
    const dirNoPlan = makeRoot({
      ask: { ownerLogins: ['owner@example.ts.net'] },
      tinsnips: { intake: false, liveActions: true, no_write_hosts: ['demo-computer'], live_action_cards: ['DEMO-440'] },
    })
    const p440 = makePacket({ card_key: 'DEMO-440', review_cycle_id: 'rc-440-1', packet_version: 'pkt-440-1' })
    const v440 = makeVerdict(p440)
    const srcNoPlan = new MemoryCardSource('live', [p440], null)
    srcNoPlan.jiraTarget = fakeTargetWork()
    const storeNoPlan = new TinsnipsStore(join(dirNoPlan, 'live.sqlite'))
    storeNoPlan.saveVerdict('DEMO-440', v440)
    const apiNoPlan = new TinsnipsApi(srcNoPlan, new MemoryCardSource('isolated', []), storeNoPlan, dirNoPlan, new TinsnipsStore(join(dirNoPlan, 'iso.sqlite')), undefined, {
      whois: async () => ({ Node: { ComputedName: 'demo-phone', Name: 'demo-phone.sample.example.' } }),
    })
    expect(apiNoPlan.intake).toBeNull()
    const snipNoPlan = await invokeApi(apiNoPlan, 'POST', '/api/tinsnips/snip', {
      scope: 'live',
      operation_id: 'op-snip-440',
      card_key: 'DEMO-440',
      review_cycle_id: p440.review_cycle_id,
      packet_version: p440.packet_version,
    })
    expect(snipNoPlan.status).toBe(200)
    expect(snipNoPlan.json.data).toMatchObject({ state: 'preparing' })
    expect(snipNoPlan.json.data).not.toHaveProperty('snip_ready_at')
    storeNoPlan.close()

    // R19: intake: false WITH planner config/invoker starts NO worker (checks and clips use one setting `intake`)
    const dirWithPlan = makeRoot({
      ask: { ownerLogins: ['owner@example.ts.net'] },
      tinsnips: { intake: false, liveActions: true, no_write_hosts: ['demo-computer'], live_action_cards: ['DEMO-441'] },
    })
    const { pngBytes } = makeSampleMedia(dirWithPlan)
    const p441 = makePacket({ evidence: [shot], card_key: 'DEMO-441', review_cycle_id: 'rc-441-1', packet_version: 'pkt-441-1' })
    const v441 = makeVerdict(p441)
    const src441 = new MemoryCardSource('live', [p441], null)
    src441.jiraTarget = fakeTargetWork()
    src441.listMedia = async () => [{ media_id: 'm-pic', card_key: 'DEMO-441', filename: 'shot.png', mime_type: 'image/png', size_bytes: pngBytes.length, duration_s: null, media_url: '/m-pic', access: 'available', access_reason: null, current: true }]
    src441.openMedia = async () => ({ status: 200, headers: { 'Content-Type': 'image/png' }, body: pngBytes, closedReason: null })
    const store441 = new TinsnipsStore(join(dirWithPlan, 'live.sqlite'))
    store441.saveVerdict('DEMO-441', v441)
    const apiWithPlan = new TinsnipsApi(src441, new MemoryCardSource('isolated', []), store441, dirWithPlan, new TinsnipsStore(join(dirWithPlan, 'iso.sqlite')), undefined, {
      whois: async () => ({ Node: { ComputedName: 'demo-phone', Name: 'demo-phone.sample.example.' } }),
      intake: {
        clipJobs: { lockFilePath: join(dirWithPlan, 'clip441.lock') },
        speak: async (_t, w) => makeTestWav(w, 0.7),
        invokeClipPlanner: async () => ({
          tokens: { input: 5, output: 5, total: 10 },
          output: { kind: 'walkthrough', title: 'OK', sentences: [{ text: 'Updated shot.', side: 'none', media_id: 'm-pic' }], missing_proof: null },
        }),
      },
    })
    expect(apiWithPlan.intake).toBeNull()
    const q441 = await invokeApi(apiWithPlan, 'GET', '/api/tinsnips/queue?scope=live&wait=1')
    expect((q441.json.data as TinsnipsQueueAnswer).cards).toEqual([])
    const snip441 = await invokeApi(apiWithPlan, 'POST', '/api/tinsnips/snip', {
      scope: 'live',
      operation_id: 'op-snip-441',
      card_key: 'DEMO-441',
      review_cycle_id: p441.review_cycle_id,
      packet_version: p441.packet_version,
    })
    expect(snip441.status).toBe(200)
    expect(snip441.json.data).toMatchObject({ state: 'preparing' })
    expect(snip441.json.data).not.toHaveProperty('snip_ready_at')
    store441.close()

    // Point 16: card leaving queue drops clip quietly; transient read retries once; round change closes Preparing
    const dir16 = makeRoot()
    const pDelisted = makePacket({ evidence: [shot], card_key: 'DEMO-442', review_cycle_id: 'rc-442-1', packet_version: 'pkt-442-1' })
    const pFlaky = makePacket({ evidence: [shot], card_key: 'DEMO-443', review_cycle_id: 'rc-443-1', packet_version: 'pkt-443-1' })
    const pRound1 = makePacket({ evidence: [shot], card_key: 'DEMO-444', review_cycle_id: 'rc-444-1', packet_version: 'pkt-444-1' })
    const pRound2 = makePacket({ evidence: [shot], card_key: 'DEMO-444', review_cycle_id: 'rc-444-2', packet_version: 'pkt-444-2' })
    const src16 = new MemoryCardSource('live', [pFlaky, pRound2], null)
    src16.listMedia = async (_t, p) => [{ media_id: 'm-pic', card_key: p?.card_key ?? 'DEMO-443', filename: 'shot.png', mime_type: 'image/png', size_bytes: pngBytes.length, duration_s: null, media_url: '/m-pic', access: 'available', access_reason: null, current: true }]
    src16.openMedia = async () => ({ status: 200, headers: { 'Content-Type': 'image/png' }, body: pngBytes, closedReason: null })
    const origReadPacket = src16.readPacket.bind(src16)
    let flakyReads = 0
    src16.readPacket = async target => {
      if (target.key === 'DEMO-443') {
        flakyReads++
        if (flakyReads === 1) throw new Error('temporary network blip')
      }
      return origReadPacket(target)
    }

    const store16 = new TinsnipsStore(join(dir16, 'pt16.sqlite'))
    seedAutomaticResult(store16, pFlaky, makeVerdict(pFlaky))
    const rv443 = resultVersion(makeVerdict(pFlaky))
    let nowMs16 = Date.parse('2026-12-26T10:00:00Z')
    const worker16 = new IntakeWorker(src16, store16, {
      root: dir16,
      reviewsEnabled: false,
      now: () => nowMs16,
      retryDelaysMs: [10, 20, 30],
      speak: async (_t, w) => makeTestWav(w, 0.7),
      clipJobs: { lockFilePath: join(dir16, 'clip16.lock') },
      invokeClipVerifier: async () => ({
        tokens: { input: 1, output: 1, total: 2 },
        output: { sentences: [{ sentence_index: 0, confirmed: true, side_confirmed: true }], private_data_media_ids: [] },
      }),
      invokeClipPlanner: async () => ({
        tokens: { input: 5, output: 5, total: 10 },
        output: { kind: 'walkthrough', title: 'OK', sentences: [{ text: 'Shot proved.', side: 'none', media_id: 'm-pic' }], missing_proof: null },
      }),
    })
    worker16.observeListed([
      { id: 'p-443', key: 'DEMO-443', title: pFlaky.card_title },
      { id: 'p-444', key: 'DEMO-444', title: pRound2.card_title },
    ])

    // 1) Delisted DEMO-442 -> dropped quietly without writing fallback line
    store16.saveSnipRequest({ card_key: pDelisted.card_key, review_cycle_id: pDelisted.review_cycle_id, result_version: 'rv-442', packet_version: pDelisted.packet_version, operation_id: 'op-442', requested_at: new Date(nowMs16).toISOString(), state: 'preparing' })
    const job442 = store16.enqueueClipJob({ card_key: pDelisted.card_key, review_cycle_id: pDelisted.review_cycle_id, packet_version: pDelisted.packet_version, result_version: 'rv-442', priority: 1, nowIso: new Date(nowMs16).toISOString() })
    // 2) Flaky DEMO-443 -> retried once on transient read error, then completes
    store16.saveSnipRequest({ card_key: 'DEMO-443', review_cycle_id: 'rc-443-1', result_version: rv443, packet_version: 'pkt-443-1', operation_id: 'op-443', requested_at: new Date(nowMs16).toISOString(), state: 'preparing' })
    const job443 = store16.enqueueClipJob({ card_key: 'DEMO-443', review_cycle_id: 'rc-443-1', packet_version: 'pkt-443-1', result_version: rv443, priority: 1, nowIso: new Date(nowMs16).toISOString() })
    // 3) Round changed DEMO-444 (job rc-444-1, packet rc-444-2) -> dropped and closes Preparing
    store16.saveSnipRequest({ card_key: 'DEMO-444', review_cycle_id: pRound1.review_cycle_id, result_version: 'rv-444', packet_version: pRound1.packet_version, operation_id: 'op-444', requested_at: new Date(nowMs16).toISOString(), state: 'preparing' })
    const job444 = store16.enqueueClipJob({ card_key: 'DEMO-444', review_cycle_id: pRound1.review_cycle_id, packet_version: pRound1.packet_version, result_version: 'rv-444', priority: 1, nowIso: new Date(nowMs16).toISOString() })

    worker16.wake()
    await worker16.waitForIdle()
    nowMs16 += 50
    worker16.wake()
    await worker16.waitForIdle()

    expect(store16.clipJob(job442.job_key)).toBeNull()
    expect(store16.snipRequest('DEMO-442', 'rc-442-1', 'rv-442')).toBeNull()
    expect(flakyReads).toBeGreaterThanOrEqual(2)
    expect(store16.clipJob(job443.job_key)?.state).toBe('completed')
    expect(store16.snipRequest('DEMO-443', 'rc-443-1', rv443)?.state).toBe('ready')
    expect(store16.clipJob(job444.job_key)).toBeNull()
    expect(store16.snipRequest('DEMO-444', 'rc-444-1', 'rv-444')).toBeNull()

    worker16.stop()
    await worker16.waitForIdle()
    store16.close()
  }, 60_000)
})
