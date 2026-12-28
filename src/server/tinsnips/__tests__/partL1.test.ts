import { Corpus } from '../corpus'
import { captureJob } from '../capture'
import { records } from '../dataset'
import { SnapshotKeeper } from '../snapshot'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import ffmpegStatic from 'ffmpeg-static'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ReviewPacket, ReviewerVerdictRef } from '../../../shared/reviewPacket'
import { tinsnipsOperationOkSchema, tinsnipsQueueOkSchema, tinsnipsSelectionOkSchema } from '../../../shared/tinsnipsApi'
import { makeSegmentedClip, type FfmpegExecutor } from '../../inspector/producer'
import type { JiraWork } from '../../reconciliation/jiraWork'
import { TinsnipsApi } from '../api'
import { buildCardAnswer } from '../queue'
import { evaluateBulkRule, secondLookPassed } from '../bulkRule'
import { proofBuildProvenance } from '../chapters/plan'
import { runClipJobForCard, verifyClipPlan } from '../chapters/clipJob'
import { ChapterService } from '../chapters/service'
import { inspectorProvedAll } from '../inspectorPlan'
import { openSecondLookProof, type SecondLookResult } from '../secondLook'
import { JiraCardSource, MemoryCardSource, RemoteTinStarSource, type OpenedMedia } from '../source'
import { intakeVersionKey, TinsnipsStore } from '../store'

const tempDirs: string[] = []
function makeRoot(config?: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), 'tinsnips-l1-'))
  tempDirs.push(dir)
  if (config) writeFileSync(join(dir, 'config.json'), JSON.stringify(config, null, 2), 'utf8')
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makePacket(overrides: Partial<ReviewPacket> = {}): ReviewPacket {
  return {
    schema: 'tinstar.review-packet.v1',
    card_key: 'DEMO-L1',
    card_title: 'Show verified status pill',
    review_cycle_id: 'rc-l1-1',
    contract_version: null,
    build: { kind: 'app', revision: 'rev-cur', url: null },
    packet_version: 'pkt-l1-1',
    assembled_at: '2026-12-27T10:00:00Z',
    import_kind: 'live',
    related_cards: [],
    plan: [{
      criterion_id: 'AC-01',
      source_kind: 'listed' as const,
      outcome: { given: 'Open card', when: 'Save', expect: 'Shows current badge', fails_if: 'Stays blank' },
      method: 'independent_check',
      setup: { environment: 'isolated', role: 'inspector', data: 'sample', equipment: 'read-only', steps: ['Save'] },
      proof_required: 'Screenshot',
      reviewer: 'inspector:gpt-6.3-astra',
      owner_reserved: null,
      release_checks: [],
    }],
    evidence: [{
      evidence_id: 'ev-cur',
      criterion_ids: ['AC-01'],
      role: 'inspector',
      environment: 'isolated',
      reported_by: 'inspector:gpt-6.3-astra',
      captured_at: '2026-12-27T10:05:00Z',
      build_revision: 'rev-cur',
      source: { kind: 'jira_attachment', id: 'att-cur', url: null },
      access: { status: 'available', reason: null },
      media: [{ kind: 'image', url: null, caption: 'after.png' }],
    }],
    findings: [{
      criterion_id: 'AC-01',
      state: 'pass',
      basis: 'independent',
      verifier: 'inspector:gpt-6.3-astra',
      checked_at: '2026-12-27T10:06:00Z',
      evidence_ids: ['ev-cur'],
      note: 'Shows badge clearly.',
    }],
    recommendation: {
      action: 'accept',
      destination: 'Done',
      eligible: true,
      blockers: [],
      remaining_question: null,
      intent: 'Shows current badge.',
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
    topic: 'Review screen',
    line: `${packet.card_title}.`,
    card_kind: 'simple',
    logged_at: '2026-12-27T10:10:00Z',
    model: 'gpt-6.3-astra',
    sandbox: 'read-only',
    ...overrides,
  } as ReviewerVerdictRef
}

function makeSecondLook(packet: ReviewPacket, verdict: ReviewerVerdictRef, confirmed = true): SecondLookResult {
  return {
    card_key: packet.card_key,
    review_cycle_id: packet.review_cycle_id,
    packet_version: packet.packet_version,
    verdict_logged_at: verdict.logged_at,
    model: 'test-model',
    sandbox: 'read-only',
    checked_at: verdict.logged_at,
    tokens: { input: 5, output: 5, cached: 0, total: 10 },
    criteria: packet.plan.map(c => ({ criterion_id: c.criterion_id, confirmed, note: confirmed ? 'ok' : 'missing' })),
    line_supported: confirmed,
    line_concern: null,
    concerns: [],
    summary: confirmed ? 'ok' : 'missing',
  }
}

function makePng(dir: string, name = 'shot.png') {
  const ffmpeg = typeof ffmpegStatic === 'string' && ffmpegStatic.length > 0 ? ffmpegStatic : 'ffmpeg'
  const out = join(dir, name)
  execFileSync(ffmpeg, [
    '-hide_banner', '-nostats', '-f', 'lavfi', '-i', 'color=c=0x2c4b3a:s=320x240:d=1',
    '-frames:v', '1', '-y', out,
  ], { stdio: 'ignore' })
  return readFileSync(out)
}

function makeWav(wavPath: string, durationS = 0.7) {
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

describe('Owner-reserved criteria', () => {
  const question = 'Did you switch on the badge?'
  function review() {
    const packet = makePacket()
    packet.plan.push({ ...packet.plan[0]!, criterion_id: 'AC-02', owner_reserved: question })
    packet.findings.push({ ...packet.findings[0]!, criterion_id: 'AC-02', state: 'unknown', basis: 'reported', evidence_ids: [] })
    const verdict = makeVerdict(packet, {
      recommendation: { ...packet.recommendation, action: 'needs_owner', eligible: false,
        remaining_question: '  Did you  switch\n on the\tbadge?  ', unmet_criterion_ids: ['AC-02'] },
    })
    const secondLook = makeSecondLook(packet, verdict)
    secondLook.criteria[1]!.confirmed = false
    return { packet, verdict, secondLook, readStatus: 'found' as const, readComplete: true, hold: null, skip: null, snipState: null }
  }

  it('shows the same plain question in Individual and the opened card, never in Bulk', async () => {
    const input = review()
    const { packet, verdict, secondLook } = input
    const expected = { bucket: 'individual', eligible: false, ownerQuestion: question }
    expect(evaluateBulkRule(input)).toMatchObject(expected)
    expect(evaluateBulkRule({ ...input, priorSnipRequested: true })).toMatchObject(expected)
    secondLook.criteria.pop()
    expect(evaluateBulkRule(input)).toMatchObject(expected)

    const root = makeRoot({ tinsnips: { intake: true } })
    const source = new MemoryCardSource('live', [packet])
    const store = new TinsnipsStore(join(root, 'review.sqlite'))
    try {
      store.completeIntakeResult({ packet, versionKey: intakeVersionKey(packet), verdict, secondLook, inspectorTokens: null })
      const keeper = new SnapshotKeeper(store, () => true, undefined, root, undefined, undefined, () => true)
      const { answer } = await keeper.queue(source, { wait: true })
      expect(answer.cards).toMatchObject([{ bucket: 'needs_input', eligible: false, owner_question: question, owner_reserved: true }])
      expect(answer.topics ?? []).toEqual([])
      const opened = await buildCardAnswer({ source, store, root, liveActions: false, cardKey: packet.card_key, snapshotId: answer.snapshot_id })
      expect(opened.answer.decision?.question).toBe(question)
    } finally { store.close() }
  })

  it.each([
    ['Only the owner knows who enabled the badge.', 'Should we change the color?'],
    ['Please attach the missing screenshot?', 'Please attach the missing screenshot?'],
    ['Where is the test evidence?', 'Where is the test evidence?'],
  ])('refuses an exemption for %s even with one unmet point', (reserved, asked) => {
    const input = review()
    input.packet.plan[1]!.owner_reserved = reserved
    input.verdict.recommendation.remaining_question = asked
    expect(secondLookPassed(input.packet, input.verdict, input.secondLook).ok).toBe(false)
    input.secondLook.criteria[1]!.confirmed = true
    expect(evaluateBulkRule(input).bucket).toBe('follow_up')
  })

  it('still needs both checks on every other point and refuses missing proof', () => {
    const input = review()
    input.secondLook.criteria[0]!.confirmed = false
    expect(evaluateBulkRule(input).bucket).toBe('follow_up')
    input.secondLook.criteria[0]!.confirmed = true
    for (const i of [0, 1]) {
      input.verdict.findings = input.packet.findings.map((item, index) => i === index ? { ...item, state: 'missing' } : item)
      expect(evaluateBulkRule(input).bucket).toBe('follow_up')
    }
  })

  it('requires confirmation for a different question, a worker request, or a different action', () => {
    const { packet, verdict, secondLook } = review()
    const worker = { ...verdict, model_draft: { question_for: 'worker' } }
    expect(secondLookPassed(packet, worker, secondLook).ok).toBe(false)
    expect(secondLookPassed(packet, verdict, { ...secondLook, duplicate_criterion_ids: ['AC-02'] }).ok).toBe(false)
    for (const remaining_question of ['Should we change the color?', 'Could you provide proof?', null]) {
      verdict.recommendation.remaining_question = remaining_question
      expect(secondLookPassed(packet, verdict, secondLook).ok).toBe(false)
    }
    verdict.recommendation = { ...packet.recommendation, remaining_question: question }
    expect(secondLookPassed(packet, verdict, secondLook).ok).toBe(false)
    secondLook.criteria[1]!.confirmed = true
    expect(secondLookPassed(packet, verdict, secondLook).ok).toBe(true)
  })
})

describe('Part L1 server, result and proof fixes', () => {
  it('R4: rejects an unresolved evidence id and keeps the card out of Bulk', () => {
    const packet = makePacket({
      findings: [{
        criterion_id: 'AC-01',
        state: 'pass',
        basis: 'independent',
        verifier: 'inspector:gpt-6.3-astra',
        checked_at: '2026-12-27T10:06:00Z',
        evidence_ids: ['ev-missing'],
        note: 'Claims pass without a resolvable source.',
      }],
    })
    const verdict = makeVerdict(packet)
    const sl = makeSecondLook(packet, verdict, true)
    expect(inspectorProvedAll(packet, verdict, null, sl)).toBe(false)
    expect(evaluateBulkRule({
      packet,
      readStatus: 'found',
      readComplete: true,
      hold: null,
      verdict,
      secondLook: sl,
      skip: null,
      snipState: null,
    }).bucket).toBe('follow_up')
  })

  it('keeps missing proof out of reviewer questions, including prior Snips', () => {
    const packet = makePacket()
    const verdict = makeVerdict(packet, {
      recommendation: { ...packet.recommendation, action: 'needs_owner', eligible: false, remaining_question: 'Keep the short label?' },
      findings: [{ ...packet.findings[0]!, state: 'missing', evidence_ids: [] }],
    })
    const input = { packet, verdict, readStatus: 'found' as const, readComplete: true, hold: null,
      secondLook: makeSecondLook(packet, verdict), skip: null, snipState: null }
    expect(evaluateBulkRule(input)).toMatchObject({ bucket: 'follow_up', followUp: { kind: 'missing_proof' } })
    expect(evaluateBulkRule({ ...input, priorSnipRequested: true }).bucket).toBe('follow_up')
    expect(evaluateBulkRule({ ...input, verdict: { ...verdict, findings: packet.findings } }).bucket).toBe('individual')
  })

  it('stores the fast replacement with its new topic while another card is still loading', async () => {
    const dir = makeRoot({ tinsnips: { intake: true } })
    const packet = makePacket()
    const slow = makePacket({ card_key: 'DEMO-L2' })
    const source = new MemoryCardSource('live', [packet, slow])
    const store = new TinsnipsStore(join(dir, 'snap.sqlite'))
    const keeper = new SnapshotKeeper(store, () => true, undefined, dir, undefined, undefined, () => true)
    const seed = (p: ReviewPacket, topic: string, logged_at: string) => {
      const verdict = makeVerdict(p, { topic, logged_at })
      store.completeIntakeResult({ packet: p, versionKey: intakeVersionKey(p), verdict, secondLook: makeSecondLook(p, verdict), inspectorTokens: null })
    }
    seed(packet, 'Original', '2026-12-27T10:10:00Z')
    seed(slow, 'Other', '2026-12-27T10:10:00Z')
    const original = (await keeper.queue(source, { wait: true })).answer
    seed(packet, 'Revised', '2026-12-27T10:11:00Z')
    let release!: () => void
    const paused = new Promise<void>(resolve => { release = resolve })
    const read = source.readPacket.bind(source)
    source.readPacket = async target => {
      if (target.key === slow.card_key) await paused
      return read(target)
    }
    const pending = keeper.queue(source, { wait: true })
    try {
      const fast = await vi.waitFor(async () => {
        const answer = (await keeper.queue(source)).answer
        expect(answer.snapshot_id).not.toBe(original.snapshot_id)
        return answer
      })
      expect(fast.topics?.filter(group => group.cards.some(c => c.card_key === packet.card_key)).map(group => group.name)).toEqual(['Revised'])
      expect(store.snapshot(fast.snapshot_id)).toEqual(JSON.parse(JSON.stringify(fast)))
    } finally {
      release()
      await pending
      store.close()
    }
  })

  it('does not confirm uncited attachments sharing the only criterion with newer proof', () => {
    const packet = makePacket()
    const media = ['shot.png', 'log.txt'].map(filename => {
      packet.evidence.push({
        ...packet.evidence[0]!, evidence_id: filename, build_revision: 'unreported',
        captured_at: '2026-12-27T08:00:00Z', source: { kind: 'jira_attachment', id: filename, url: null },
        media: [],
      })
      return {
        media_id: filename, filename, card_key: packet.card_key, current: false,
        mime_type: filename.endsWith('.png') ? 'image/png' : 'text/plain',
        access: 'available' as const, access_reason: null, size_bytes: 100, duration_s: null, media_url: '/' + filename,
      }
    })
    const verdict = makeVerdict(packet)
    packet.findings = [{ ...packet.findings[0]!, state: 'unknown', evidence_ids: ['ev-cur', 'shot.png', 'log.txt'] }]
    const proof = { packet, verdict, secondLook: makeSecondLook(packet, verdict), media }
    expect.soft(proofBuildProvenance({ ...proof, item: media[0]! }).confirmedCurrent).toBe(false)
    const result = verifyClipPlan({
      ...proof, probes: {}, cardCorpus: '', textByMediaId: { 'log.txt': 'Saved successfully' },
      plan: {
        kind: 'walkthrough', title: 'Save status', missing_proof: null,
        sentences: [
          { text: 'The badge appears.', side: 'after', media_id: 'shot.png' },
          { text: 'The save succeeded.', media_id: 'log.txt', quote: 'Saved successfully' },
        ],
      },
    })
    expect(result.kept).toEqual([])
  })

  it.each([
    ['rev-cur', 'rev-old'],
    ['unreported', 'rev-old'],
    ['rev-cur', 'unreported'],
  ])('keeps the %s picture in both the check and clip ahead of six %s recordings', async (revision, recordingRevision) => {
    const dir = makeRoot()
    const packet = makePacket()
    packet.evidence[0]!.build_revision = revision
    const verdict = makeVerdict(packet)
    const target = { id: 'sample', key: packet.card_key, title: packet.card_title }
    const source = new MemoryCardSource('live', [packet], null)
    const picture = makePng(dir)
    const recording = join(dir, 'old.mp4')
    execFileSync(ffmpegStatic || 'ffmpeg', ['-f', 'lavfi', '-i', 'color=c=blue:s=320x240:d=2', '-y', recording], { stdio: 'ignore' })
    const video = readFileSync(recording)
    const older = Array.from({ length: 6 }, (_, i) => 'old-' + i)
    for (const id of older) {
      packet.evidence.push({
        ...packet.evidence[0]!, evidence_id: id, build_revision: recordingRevision,
        source: { kind: 'jira_attachment', id, url: null }, media: [{ kind: 'video', caption: id + '.mp4', url: null }],
      })
    }
    packet.findings = [{ ...packet.findings[0]!, state: 'unknown', evidence_ids: [...older, 'ev-cur'] }]
    source.listMedia = async () => [...older, 'att-cur'].map(id => ({
      media_id: id, card_key: packet.card_key, current: id === 'att-cur' && revision === 'rev-cur',
      filename: id === 'att-cur' ? 'after.png' : id + '.mp4',
      mime_type: id === 'att-cur' ? 'image/png' : 'video/mp4',
      size_bytes: id === 'att-cur' ? picture.length : video.length, duration_s: null,
      access: 'available', access_reason: null, media_url: '/' + id,
    }))
    source.openMedia = async (_target, id) => ({
      status: 200, headers: {}, body: id === 'att-cur' ? picture : video, closedReason: null,
    })
    const clipJobs = { lockFilePath: join(dir, 'clip.lock') }
    const proof = await openSecondLookProof(source, target, packet, clipJobs)
    try {
      expect.soft(proof.images.map(image => image.attachmentId)).toContain('att-cur')
      expect(proof.images.length).toBeLessThanOrEqual(12)
    } finally {
      proof.cleanup()
    }
    let planned: string[] = []
    const corpus = new Corpus(dir)
    await captureJob(corpus, packet, () => runClipJobForCard({
      source, target, packet, verdict, secondLook: makeSecondLook(packet, verdict), cardKind: 'visual', dir, clipJobs,
      chapters: new ChapterService({ dir }), resultVersion: 'sample',
      invokePlanner: async ({ images }) => {
        planned = (images ?? []).map(image => image.attachmentId)
        return { output: { kind: 'before_after', title: 'Save', sentences: [], missing_proof: 'No plan' },
          tokens: { input: 1, output: 1, total: 2 } }
      },
    }))
    await corpus.sweep()
    const plan = records(corpus).find(r => r.stage === 'snip_plan')!
    expect(plan.payload.raw).toBeUndefined()
    expect(plan.payload.partial).toBe(true)
    expect(plan.payload.parsed).toMatchObject({ missing_proof: 'No plan' })
    expect(plan.assets.some(a => a.role === 'image-0')).toBe(true)
    expect(planned).toContain('att-cur')
    expect(planned.length).toBeLessThanOrEqual(12)
  }, 30000)

  it('R12: marks source attachments current only from packet build relation, restricts older build proof to Before, checks second look for unstated build, and sets source_build_revision accurately', async () => {
    const dir = makeRoot()
    const pngBytes = makePng(dir)
    const recording = join(dir, 'old.mp4')
    execFileSync(ffmpegStatic || 'ffmpeg', ['-f', 'lavfi', '-i', 'color=c=blue:s=320x240:d=2', '-y', recording], { stdio: 'ignore' })
    const oldVideo = readFileSync(recording)
    const packet = makePacket({
      card_key: 'DEMO-L12',
      build: { kind: 'app', revision: 'rev-cur', url: null },
      evidence: [
        {
          evidence_id: 'ev-old',
          criterion_ids: ['AC-01'],
          role: 'inspector',
          environment: 'isolated',
          reported_by: 'inspector:gpt-6.3-astra',
          captured_at: '2026-12-27T08:00:00Z',
          build_revision: 'rev-old',
          source: { kind: 'jira_attachment', id: 'att-old', url: null },
          access: { status: 'available', reason: null },
          media: [{ kind: 'video', url: null, caption: 'old.mp4' }],
        },
        {
          evidence_id: 'ev-unstated',
          criterion_ids: ['AC-01'],
          role: 'inspector',
          environment: 'isolated',
          reported_by: 'inspector:gpt-6.3-astra',
          captured_at: '2026-12-27T09:00:00Z',
          build_revision: 'unreported',
          source: { kind: 'jira_attachment', id: 'att-unstated', url: null },
          access: { status: 'available', reason: null },
          media: [{ kind: 'image', url: null, caption: 'unstated.png' }],
        },
        {
          evidence_id: 'ev-cur',
          criterion_ids: ['AC-01'],
          role: 'inspector',
          environment: 'isolated',
          reported_by: 'inspector:gpt-6.3-astra',
          captured_at: '2026-12-27T10:00:00Z',
          build_revision: 'rev-cur',
          source: { kind: 'jira_attachment', id: 'att-cur', url: null },
          access: { status: 'available', reason: null },
          media: [{ kind: 'image', url: null, caption: 'cur.png' }],
        },
      ],
      findings: [{
        criterion_id: 'AC-01',
        state: 'pass',
        basis: 'independent',
        verifier: 'inspector:gpt-6.3-astra',
        checked_at: '2026-12-27T10:06:00Z',
        evidence_ids: ['ev-cur', 'ev-unstated'],
        note: 'Verified.',
      }],
    })

    const fakeJira = {
      listAttachments: async () => [
        { id: 'att-old', filename: 'old.mp4', mime_type: 'video/mp4', size: oldVideo.length, created_at: '2026-12-27T08:00:00Z', author: null },
        { id: 'att-unstated', filename: 'unstated.png', mime_type: 'image/png', size: pngBytes.length, created_at: '2026-12-27T09:00:00Z', author: null },
        { id: 'att-cur', filename: 'cur.png', mime_type: 'image/png', size: pngBytes.length, created_at: '2026-12-27T10:00:00Z', author: null },
      ],
    } as unknown as JiraWork
    const target = { id: '12', key: packet.card_key, title: packet.card_title }
    const jiraSource = new JiraCardSource(fakeJira, async () => ({ targets: [target], expected: 1, complete: true, reason: null }))
    jiraSource.readPacket = async () => packet
    const descriptors = await jiraSource.playbackMedia(target)
    expect(descriptors.find(d => d.media_id === 'att-old')?.current).toBe(false)
    expect(descriptors.find(d => d.media_id === 'att-unstated')?.current).toBe(false)
    expect(descriptors.find(d => d.media_id === 'att-cur')?.current).toBe(true)

    const tokenFile = join(dir, 'token')
    writeFileSync(tokenFile, 'tok')
    const remoteSource = new RemoteTinStarSource({ address: 'https://demo.invalid', tokenFile, callerName: 'sample' })
    const origFetch = globalThis.fetch
    globalThis.fetch = (async () => Response.json({
      data: {
        attachments: [
          { id: 'att-old', filename: 'old.mp4', mime_type: 'video/mp4', size: oldVideo.length, created_at: '2026-12-27T08:00:00Z', author: null },
          { id: 'att-cur', filename: 'cur.png', mime_type: 'image/png', size: pngBytes.length, created_at: '2026-12-27T10:00:00Z', author: null },
        ],
      },
    })) as typeof fetch
    try {
      remoteSource.readPacket = async () => packet
      const remoteMedia = await remoteSource.playbackMedia(target)
      expect(remoteMedia.find(d => d.media_id === 'att-old')?.current).toBe(false)
      expect(remoteMedia.find(d => d.media_id === 'att-cur')?.current).toBe(true)
    } finally {
      globalThis.fetch = origFetch
    }

    const memSource = new MemoryCardSource('live', [packet], null)
    memSource.listMedia = async (_t, p) => jiraSource.listMedia({ id: '12', key: p.card_key, title: p.card_title }, p)
    memSource.openMedia = async (_target, id) => ({ status: 200, headers: { 'Content-Type': id === 'att-old' ? 'video/mp4' : 'image/png' }, body: id === 'att-old' ? oldVideo : pngBytes, closedReason: null } satisfies OpenedMedia)

    const opened = structuredClone(packet.evidence[2]!)
    packet.evidence[2]!.build_revision = 'unreported'
    packet.evidence.push({ ...packet.evidence[1]!, evidence_id: 'ev-unscoped', criterion_ids: [],
      source: { kind: 'jira_attachment', id: 'att-unscoped', url: null } })
    const verdict = makeVerdict(packet, { card_kind: 'visual', opened_evidence: [
      opened, { ...opened, evidence_id: 'ev-video', source: { kind: 'jira_attachment', id: 'att-video', url: null } },
    ] })
    const lockOpts = { lockFilePath: join(dir, 'l12.lock') }
    const chaptersOld = new ChapterService({ dir: `${dir}/ch-old` })
    const olderAsAfter = await runClipJobForCard({
      source: memSource,
      target: { id: '12', key: 'DEMO-L12', title: packet.card_title },
      packet,
      verdict,
      secondLook: makeSecondLook(packet, verdict, false),
      cardKind: 'visual',
      chapters: chaptersOld,
      dir: `${dir}/ch-old`,
      resultVersion: 'rv-older-after',
      clipJobs: lockOpts,
      speak: async (_t, w) => makeWav(w),
      invokePlanner: async () => ({
        tokens: { input: 5, output: 5, total: 10 },
        output: {
          kind: 'before_after',
          title: 'Bad after',
          sentences: [{ text: 'Now shows badge.', side: 'after', media_id: 'att-old', start_s: 0, end_s: 1 }],
          missing_proof: null,
        },
      }),
    })
    expect(olderAsAfter.ok).toBe(false)
    expect(olderAsAfter.noProof).toBe(true)

    const chaptersUnstated = new ChapterService({ dir: `${dir}/ch-unstated` })
    const unstatedNoSecondLook = await runClipJobForCard({
      source: memSource,
      target: { id: '12', key: 'DEMO-L12', title: packet.card_title },
      packet,
      verdict,
      secondLook: null,
      cardKind: 'visual',
      chapters: chaptersUnstated,
      dir: `${dir}/ch-unstated`,
      resultVersion: 'rv-unstated-1',
      clipJobs: lockOpts,
      speak: async (_t, w) => makeWav(w),
      invokePlanner: async () => ({
        tokens: { input: 5, output: 5, total: 10 },
        output: {
          kind: 'before_after',
          title: 'Unstated after',
          sentences: [{ text: 'After shows badge.', side: 'after', media_id: 'att-unstated' }],
          missing_proof: null,
        },
      }),
    })
    expect(unstatedNoSecondLook.ok).toBe(false)
    expect(unstatedNoSecondLook.noProof).toBe(true)

    writeFileSync(join(dir, 'config.json'), JSON.stringify({ ask: { ownerLogins: ['demo'] } }))
    const live = new TinsnipsStore(join(dir, 'live.sqlite'))
    const isolated = new TinsnipsStore(join(dir, 'sample.sqlite'))
    live.completeIntakeResult({ packet, versionKey: intakeVersionKey(packet), verdict, secondLook: makeSecondLook(packet, verdict), inspectorTokens: null })
    const api = new TinsnipsApi(jiraSource, new MemoryCardSource('isolated', []), live, dir, isolated)
    const chaptersCur = api.clips.service
    const curConfirmed = await runClipJobForCard({
      source: memSource,
      target: { id: '12', key: 'DEMO-L12', title: packet.card_title },
      packet,
      verdict,
      secondLook: makeSecondLook(packet, verdict, true),
      cardKind: 'visual',
      chapters: chaptersCur,
      dir: `${dir}/ch-cur`,
      resultVersion: 'rv-cur-1',
      invokeVerifier: async () => ({
        tokens: { input: 1, output: 1, total: 2 },
        output: { sentences: [0, 1].map(sentence_index => ({ sentence_index, confirmed: true, side_confirmed: true })), private_data_media_ids: [] },
      }),
      clipJobs: lockOpts,
      speak: async (_t, w) => makeWav(w),
      invokePlanner: async () => ({
        tokens: { input: 5, output: 5, total: 10 },
        output: {
          kind: 'before_after',
          title: 'Cur confirmed',
          sentences: [
            { text: 'Before had no badge.', side: 'before', media_id: 'att-old', start_s: 0, end_s: 1 },
            { text: 'Now shows badge.', side: 'after', media_id: 'att-cur' },
          ],
          missing_proof: null,
        },
      }),
    })
    expect(curConfirmed.ok).toBe(true)
    const clip = chaptersCur.chapters(packet.card_key, packet.packet_version, descriptors, verdict.logged_at)[0]!
    expect(clip).toMatchObject({ current: true, source_build_revision: 'rev-cur', source_media_id: 'att-cur', before_media_ids: ['att-old'] })
    const video = readFileSync(chaptersCur.clipPath(packet.card_key, clip.media_id!)!)
    const attachments = await fakeJira.listAttachments(target.id)
    fakeJira.listAttachments = async () => [...attachments,
      { ...attachments[1]!, id: 'att-unscoped', filename: 'other.png' },
      { ...attachments[0]!, id: 'att-uncited', filename: 'other.mp4' },
      { ...attachments[0]!, id: 'att-video', filename: 'current.mp4', mime_type: 'video/mp4', size: video.length }]
    jiraSource.openMedia = async (_target, id) => ({ status: 200, headers: {}, body: id === 'att-video' ? video : id === 'att-old' ? oldVideo : pngBytes, closedReason: null })
    const server = createServer((req, res) => void api.handle(req, res))
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/api/tinsnips/media/DEMO-L12/'
    const open = (id: string) => fetch(base + id, { headers: { 'Tailscale-User-Login': 'demo' } })
    try {
      for (const id of ['att-cur', 'att-video', 'att-cur?poster=1', clip.media_id!, clip.media_id + '-poster', 'att-old?before=1']) {
        const response = await open(id)
        expect(response.status, id).toBe(200)
        expect((await response.arrayBuffer()).byteLength).toBeGreaterThan(0)
      }
      for (const id of ['att-old', 'att-unscoped', 'att-uncited', 'att-uncited?poster=1']) {
        expect((await open(id)).status, id).toBe(403)
      }
      const unstatedConfirmed = await runClipJobForCard({
        source: memSource,
        target: { id: '12', key: 'DEMO-L12', title: packet.card_title },
        packet,
        verdict,
        secondLook: makeSecondLook(packet, verdict, true),
        cardKind: 'visual',
        chapters: chaptersCur,
        dir: `${dir}/ch-unstated`,
        resultVersion: 'rv-unstated-2',
        clipJobs: lockOpts,
        speak: async (_t, w) => makeWav(w),
        invokePlanner: async () => ({
          tokens: { input: 5, output: 5, total: 10 },
          output: {
            kind: 'before_after',
            title: 'Unstated confirmed',
            sentences: [
              { text: 'Before had no badge.', side: 'before', media_id: 'att-old', start_s: 0, end_s: 1 },
              { text: 'Now shows badge.', side: 'after', media_id: 'att-unstated' },
            ],
            missing_proof: null,
          },
        }),
        invokeVerifier: async () => ({
          tokens: { input: 5, output: 5, total: 10 },
          output: {
            sentences: [
              { sentence_index: 0, confirmed: true, side_confirmed: true },
              { sentence_index: 1, confirmed: true, side_confirmed: true },
            ],
            private_data_media_ids: [],
          },
        }),
      })
      expect(unstatedConfirmed.ok).toBe(true)
      expect(unstatedConfirmed.kind).toBe('before_after')
      const chNullRev = chaptersCur.chapters(packet.card_key, packet.packet_version, undefined, verdict.logged_at)[0]!
      expect(chNullRev.source_build_revision).toBeNull()
      for (const id of ['att-unstated', 'att-unstated?poster=1', chNullRev.media_id!, chNullRev.media_id!]) {
        const response = await open(id)
        expect(response.status, id).toBe(200)
        expect((await response.arrayBuffer()).byteLength).toBeGreaterThan(0)
      }
      live.completeIntakeResult({ packet, versionKey: intakeVersionKey(packet), verdict, secondLook: makeSecondLook(packet, verdict, false), inspectorTokens: null })
      expect((await open('att-unstated?before=1')).status).toBe(403)
      expect((await open(chNullRev.media_id!)).status).toBe(404)
    } finally {
      server.close()
      live.close()
      isolated.close()
    }
  })

  it('R11: requires confirmed After on visual cards, keeps missing-before walkthroughs saying so first, and treats kind as a planner rule', async () => {
    const dir = makeRoot()
    const pngBytes = makePng(dir)
    const packet = makePacket({ card_key: 'DEMO-L11' })
    const source = new MemoryCardSource('live', [packet], null)
    source.listMedia = async () => [{
      media_id: 'att-cur', card_key: 'DEMO-L11', filename: 'after.png', mime_type: 'image/png',
      size_bytes: pngBytes.length, duration_s: null, media_url: '/att-cur', access: 'available', access_reason: null, current: true,
    }]
    source.openMedia = async () => ({ status: 200, headers: { 'Content-Type': 'image/png' }, body: pngBytes, closedReason: null })

    const verdict = makeVerdict(packet, { card_kind: 'visual' })
    const lockOpts = { lockFilePath: join(dir, 'l11.lock') }
    let promptSeen = ''
    const noAfterChapters = new ChapterService({ dir: `${dir}/ch-no-after` })
    const noAfter = await runClipJobForCard({
      source,
      target: { id: '11', key: 'DEMO-L11', title: packet.card_title },
      packet,
      verdict,
      secondLook: makeSecondLook(packet, verdict, true),
      cardKind: 'visual',
      chapters: noAfterChapters,
      dir: `${dir}/ch-no-after`,
      resultVersion: 'rv-no-after',
      clipJobs: lockOpts,
      speak: async (_t, w) => makeWav(w),
      invokePlanner: async ({ prompt }) => {
        promptSeen = prompt
        return {
          tokens: { input: 5, output: 5, total: 10 },
          output: {
            kind: 'walkthrough',
            title: 'Unconfirmed sides',
            sentences: [{ text: 'Shows badge.', side: 'none', media_id: 'att-cur' }],
            missing_proof: null,
          },
        }
      },
    })
    expect(promptSeen).toContain('Required kind: before_after')
    expect(noAfter.ok).toBe(false)
    expect(noAfter.noProof).toBe(true)

    const confirmed = { sentence_index: 0, confirmed: true, side_confirmed: true }
    for (const output of [
      { sentences: [{ sentence_index: 0, confirmed: true }], private_data_media_ids: [] },
      { sentences: [confirmed] },
      { sentences: [confirmed, confirmed], private_data_media_ids: [] },
      { sentences: [confirmed, { ...confirmed, sentence_index: 1 }], private_data_media_ids: [] },
    ]) {
      const long = output.sentences[1]?.sentence_index === 1
      const result = await runClipJobForCard({
        source, target: { id: '11', key: packet.card_key, title: packet.card_title }, packet, verdict,
        cardKind: 'visual', chapters: noAfterChapters, dir: `${dir}/ch-no-after`, resultVersion: 'rv-incomplete',
        clipJobs: lockOpts, speak: async (_t, w) => makeWav(w),
        invokePlanner: async () => ({
          tokens: { input: 1, output: 1, total: 2 },
          output: { kind: 'before_after', title: 'Badge', missing_proof: null, sentences: [
            ...(long ? [{ text: 'Context '.repeat(19), side: 'none', media_id: 'att-cur' }] : []),
            { text: long ? 'Result '.repeat(19) : 'Badge is visible.', side: 'after', media_id: 'att-cur' },
          ] },
        }),
        invokeVerifier: async () => ({ tokens: { input: 1, output: 1, total: 2 }, output }),
      })
      expect(result).toMatchObject({ ok: false, noProof: true })
    }
    const spokenLines: string[] = []
    const afterOnlyChapters = new ChapterService({ dir: `${dir}/ch-after-only` })
    const afterOnly = await runClipJobForCard({
      source,
      target: { id: '11', key: 'DEMO-L11', title: packet.card_title },
      packet,
      verdict,
      secondLook: makeSecondLook(packet, verdict, true),
      cardKind: 'visual',
      chapters: afterOnlyChapters,
      dir: `${dir}/ch-after-only`,
      resultVersion: 'rv-after-only',
      invokeVerifier: async () => ({
        tokens: { input: 1, output: 1, total: 2 },
        output: { sentences: [{ sentence_index: 0, confirmed: true, side_confirmed: true }], private_data_media_ids: [] },
      }),
      clipJobs: lockOpts,
      speak: async (text, w) => { spokenLines.push(text); return makeWav(w) },
      invokePlanner: async () => ({
        tokens: { input: 5, output: 5, total: 10 },
        output: {
          kind: 'before_after',
          title: 'After only visual',
          sentences: [{ text: 'Now the badge appears in mint.', side: 'after', media_id: 'att-cur' }],
          missing_proof: null,
        },
      }),
    })
    expect(afterOnly.ok).toBe(true)
    expect(afterOnly.kind).toBe('walkthrough')
    expect(spokenLines[0]).toMatch(/^There is no picture from before\./)
    expect(afterOnlyChapters.chapters('DEMO-L11', packet.packet_version, [], null)[0]!.captions[0]?.text)
      .toMatch(/^There is no picture from before\./)
  })

  it('R13: rechecks question, hold, approval text, and open text for automatic reviews on single and batch approve', async () => {
    const dir = makeRoot({
      ask: { ownerLogins: ['demo'], bridgeToken: 'x'.repeat(32) },
      tinsnips: { liveActions: true, intake: true, no_write_hosts: ['demo-computer'] },
    })
    const pSingle = makePacket({
      card_key: 'DEMO-L13A',
      card_title: 'Single choice card',
      review_cycle_id: 'rc-13a',
      packet_version: 'pkt-13a',
      plan: [{ ...makePacket().plan[0]!, owner_reserved: 'Keep short label?' }],
    })
    const pBatch = makePacket({
      card_key: 'DEMO-L13B',
      card_title: 'Batch card',
      review_cycle_id: 'rc-13b',
      packet_version: 'pkt-13b',
    })
    const vSingle = makeVerdict(pSingle, {
      open_question: 'Keep short label?',
      recommendation: { ...pSingle.recommendation, action: 'needs_owner', eligible: false, remaining_question: 'Keep short label?' },
    })
    const vBatch = makeVerdict(pBatch)
    const store = new TinsnipsStore(join(dir, 'live.sqlite'))
    vi.spyOn(store, 'placedCardKeys').mockReturnValue([pSingle.card_key, pBatch.card_key])
    store.completeIntakeResult({
      versionKey: intakeVersionKey(pSingle),
      packet: pSingle,
      verdict: vSingle,
      secondLook: makeSecondLook(pSingle, vSingle, true),
      inspectorTokens: null,
    })
    store.completeIntakeResult({
      versionKey: intakeVersionKey(pBatch),
      packet: pBatch,
      verdict: vBatch,
      secondLook: makeSecondLook(pBatch, vBatch, true),
      inspectorTokens: null,
    })
    const holds: Record<string, { kind: 'decision' | 'blocker'; text: string } | null> = { 'DEMO-L13A': null, 'DEMO-L13B': null }
    const source = new MemoryCardSource('live', [pSingle, pBatch], null)
    source.readFacts = async t => ({ area: 'Review', card_url: `https://example.invalid/${t.key}`, parent: null, has_blocker: false })
    source.jiraTarget = {
      get: async () => ({ outcome: 'unavailable', card: null, error: 'none' }),
      listAttachments: async () => [],
      statusHistory: async () => null,
      transition: async () => ({ outcome: 'saved', card: { key: 'DEMO-L13A', name: 'Accepted', status: 'Done' } as never, receiptId: 'r1' }),
      repairTransitionAudit: async () => ({ outcome: 'not-saved', message: 'not needed' }),
    } as unknown as JiraWork
    source.readHold = async t => holds[t.key] ?? null
    const api = new TinsnipsApi(source, new MemoryCardSource('isolated', []), store, dir, new TinsnipsStore(join(dir, 'iso.sqlite')), undefined, {
      whois: async () => ({ Node: { ComputedName: 'demo-phone', Name: 'demo-phone.sample.example.' } }),
      intake: { runInspector: async (_s, _t, p) => makeVerdict(p) },
    })
    const server = createServer((req, res) => void api.handle(req, res))
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/api/tinsnips/'
    const call = async (route: string, body?: unknown) => (await fetch(base + route, {
      method: body ? 'POST' : 'GET',
      body: body ? JSON.stringify(body) : undefined,
      headers: { 'Tailscale-User-Login': 'demo', 'X-Tinstar-UI': '1', 'X-Forwarded-For': '192.0.2.10', 'Content-Type': 'application/json' },
    })).json()
    try {
      for (const path of ['snip', 'later', 'request_changes']) {
        const refusal = await call(path === 'snip' ? 'snip' : 'skip', {
          scope: 'live', operation_id: 'old-' + path, card_key: pSingle.card_key,
          review_cycle_id: pSingle.review_cycle_id, packet_version: 'old', path, reason: 'Change the label.',
        })
        expect(refusal.error).toMatchObject({ code: 'CONFLICT', details: { recorded_at: expect.any(String) } })
      }
      const q = tinsnipsQueueOkSchema.parse(await call('queue?scope=live&wait=1')).data
      const rowA = q.cards.find(c => c.card_key === 'DEMO-L13A')!
      const selA = tinsnipsSelectionOkSchema.parse(await call('selection', {
        operation_id: 'sel-13a',
        scope: 'live',
        snapshot_id: q.snapshot_id,
        purpose: 'single',
        items: [{ card_key: rowA.card_key, packet_version: rowA.packet_version, text_version: rowA.text_version, result_version: rowA.result_version, comment_marks: rowA.comment_marks, verdict_at: rowA.verdict_at, question: rowA.owner_question }],
      })).data
      // Open a new decision hold after selection while packet_version, verdict, and destination stay identical
      holds['DEMO-L13A'] = { kind: 'decision', text: 'Hold pending confirmation?' }
      const appA = tinsnipsOperationOkSchema.parse(await call('approve', { operation_id: 'app-13a', selection_id: selA.selection_id, confirmed: true })).data
      expect(appA.items[0]).toMatchObject({ card_key: 'DEMO-L13A', result: 'skipped', reason: expect.stringContaining('DEMO-L13A') })

      // For batch selection, a decision hold opening on DEMO-L13B before approve refuses DEMO-L13B by name
      const rowB = q.cards.find(c => c.card_key === 'DEMO-L13B')!
      const selB = tinsnipsSelectionOkSchema.parse(await call('selection', {
        operation_id: 'sel-13b',
        scope: 'live',
        snapshot_id: q.snapshot_id,
        purpose: 'batch',
        items: [{ card_key: rowB.card_key, packet_version: rowB.packet_version, text_version: rowB.text_version, result_version: rowB.result_version, comment_marks: rowB.comment_marks, verdict_at: rowB.verdict_at, question: rowB.owner_question }],
      })).data
      holds['DEMO-L13B'] = { kind: 'decision', text: 'Wait for another check?' }
      const appB = tinsnipsOperationOkSchema.parse(await call('approve', { operation_id: 'app-13b', selection_id: selB.selection_id, confirmed: true })).data
      expect(appB.items[0]).toMatchObject({ card_key: 'DEMO-L13B', result: 'skipped', reason: expect.stringContaining('DEMO-L13B') })
    } finally {
      api.intake?.stop()
      await api.intake?.waitForIdle()
      server.closeAllConnections()
      server.close()
      store.close()
    }
  })

  it('R19: keeps intake disabled for both reviews and clips when intake is false even if a model command is configured', async () => {
    const dir = makeRoot({
      ask: { ownerLogins: ['demo'], bridgeToken: 'x'.repeat(32) },
      tinsnips: { intake: false, modelCommand: 'echo unused' },
    })
    const packet = makePacket({ card_key: 'DEMO-L19' })
    const store = new TinsnipsStore(join(dir, 'live.sqlite'))
    const api = new TinsnipsApi(new MemoryCardSource('live', [packet], null), new MemoryCardSource('isolated', []), store, dir, new TinsnipsStore(join(dir, 'iso.sqlite')))
    expect(api.intake).toBeNull()
    store.close()
  })

  it('holds the last confirmed frame without playing later video or sound', async () => {
    const dir = makeRoot()
    const ffmpeg = ffmpegStatic || 'ffmpeg'
    const path = join(dir, 'source.mkv')
    const outputPath = join(dir, 'short.mp4')
    const voicePath = join(dir, 'silent.wav')
    const voiceDurS = makeWav(voicePath, 0.8)
    execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=blue:s=320x240:r=30:d=1.1',
      '-f', 'lavfi', '-i', 'color=red:s=320x240:r=30:d=1',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
      '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0[v];[2:a]adelay=1100[a]',
      '-map', '[v]', '-map', '[a]', '-c:v', 'ffv1', '-c:a', 'pcm_s16le', path])
    const made = await makeSegmentedClip({
      frame: { width: 320, height: 240 }, outputPath, lockFilePath: join(dir, 'short.lock'),
      segments: [{ kind: 'recording', path, startS: 1, endS: 1.1, hasVideo: true, hasAudio: true,
        monoAudio: true, voicePath, voiceDurS, label: 'Verified result' }],
    })
    expect(made.durationS).toBe(1.2)
    const frame = execFileSync(ffmpeg, ['-v', 'error', '-ss', '0.25', '-i', outputPath, '-frames:v', '1',
      '-vf', 'crop=2:2', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'])
    expect(frame[2]).toBeGreaterThan(200)
    expect(frame[0]).toBeLessThan(40)
    const audio = execFileSync(ffmpeg, ['-v', 'error', '-ss', '0.2', '-i', outputPath, '-t', '0.1', '-f', 's16le', '-'])
    expect(audio.length).toBeGreaterThan(0)
    expect(audio.every(byte => byte === 0)).toBe(true)
  })

  it('R20: makeSegmentedClip renders narrated recording with original audio mix without silent original-audio-only path', async () => {
    const dir = makeRoot()
    const wav = join(dir, 'voice.wav')
    makeWav(wav, 0.8)
    const argsSeen: string[][] = []
    const ffmpegExec: FfmpegExecutor = async args => {
      argsSeen.push(args)
      writeFileSync(args.at(-1)!, 'mp4-bytes')
      return { exitCode: 0, stderr: '' }
    }
    const { durationS } = await makeSegmentedClip({
      frame: { width: 320, height: 240 },
      segments: [{
        kind: 'recording',
        path: join(dir, 'in.mp4'),
        startS: 0,
        endS: 1.5,
        hasVideo: true,
        hasAudio: true,
        monoAudio: false,
        voicePath: wav,
        voiceDurS: 0.8,
        label: 'Verified result',
      }],
      outputPath: join(dir, 'out.mp4'),
      ffmpegExec,
    })
    expect(durationS).toBe(1.5)
    expect(argsSeen[0]!.join(' ')).toContain('volume=0.18')
    expect(existsSync(join(dir, 'out.mp4'))).toBe(true)
  })
})
