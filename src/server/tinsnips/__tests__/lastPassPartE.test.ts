import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import sharp from 'sharp'
import { zodToJsonSchema } from 'zod-to-json-schema'
import { planDraftSchema } from '../../inspector/reviewer/criteria'
import { modelVerdictDraftSchema } from '../../inspector/reviewer/runner'
import { secondLookDraftSchema } from '../secondLook'
import {
  CLIP_PLAN_JSON_SCHEMA,
  CLIP_VERIFY_JSON_SCHEMA,
  extractWholeQuoteLines,
  renderQuoteSlidePng,
  runClipJobForCard,
  verifyClipPlan,
} from '../chapters/clipJob'
import { ChapterService } from '../chapters/service'
import { buildCardAnswer } from '../queue'
import { MemoryCardSource } from '../source'
import { intakeVersionKey, TinsnipsStore } from '../store'
import { mapCardAnswer } from '../../../tinsnips/review/mapAnswer'
import type { ReviewPacket, ReviewerVerdictRef } from '../../../shared/reviewPacket'

const roots: string[] = []
afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true })
})

function makeRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tinsnips-parte-'))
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

function collectSchemaStrictnessViolations(node: unknown, path: string, out: string[]): void {
  if (!node || typeof node !== 'object') return
  if (Array.isArray(node)) {
    node.forEach((child, idx) => collectSchemaStrictnessViolations(child, `${path}[${idx}]`, out))
    return
  }
  const obj = node as Record<string, unknown>
  const isObjectSchema = obj.type === 'object'
    || (Array.isArray(obj.type) && obj.type.includes('object'))
    || obj.properties !== undefined
  if (isObjectSchema) {
    if (obj.additionalProperties !== false) {
      out.push(`${path}: expected additionalProperties=false, got ${JSON.stringify(obj.additionalProperties)}`)
    }
    const propKeys = Object.keys((obj.properties ?? {}) as Record<string, unknown>).sort()
    const requiredKeys = Array.isArray(obj.required) ? [...obj.required].map(String).sort() : []
    if (JSON.stringify(propKeys) !== JSON.stringify(requiredKeys)) {
      out.push(`${path}: required ${JSON.stringify(requiredKeys)} !== properties ${JSON.stringify(propKeys)}`)
    }
  }
  for (const key of ['properties', 'definitions', '$defs'] as const) {
    const map = obj[key]
    if (map && typeof map === 'object' && !Array.isArray(map)) {
      for (const [childKey, childVal] of Object.entries(map as Record<string, unknown>)) {
        collectSchemaStrictnessViolations(childVal, `${path}.${key}.${childKey}`, out)
      }
    }
  }
  for (const key of ['items', 'anyOf', 'oneOf', 'allOf'] as const) {
    if (obj[key] !== undefined) {
      collectSchemaStrictnessViolations(obj[key], `${path}.${key}`, out)
    }
  }
}

describe('Last pass Part E schemas and quote minting (E1-E2)', () => {
  it('E1: every structured model-command schema enforces additionalProperties:false and required=all properties (including verified_text)', () => {
    const schemas: Array<[string, Record<string, unknown>]> = [
      ['first_look.planDraft', zodToJsonSchema(planDraftSchema, { $refStrategy: 'none' }) as Record<string, unknown>],
      ['first_look.modelVerdictDraft', zodToJsonSchema(modelVerdictDraftSchema, { $refStrategy: 'none' }) as Record<string, unknown>],
      ['second_look.secondLookDraft', zodToJsonSchema(secondLookDraftSchema, { $refStrategy: 'none' }) as Record<string, unknown>],
      ['clip.CLIP_PLAN_JSON_SCHEMA', CLIP_PLAN_JSON_SCHEMA as unknown as Record<string, unknown>],
      ['clip.CLIP_VERIFY_JSON_SCHEMA', CLIP_VERIFY_JSON_SCHEMA as unknown as Record<string, unknown>],
    ]
    const allViolations: string[] = []
    for (const [name, schema] of schemas) {
      collectSchemaStrictnessViolations(schema, name, allViolations)
    }
    expect(allViolations).toEqual([])
    expect(CLIP_VERIFY_JSON_SCHEMA.properties.sentences.items.required).toContain('verified_text')
    expect(CLIP_VERIFY_JSON_SCHEMA.properties.sentences.items.properties.verified_text.type).toEqual(['string', 'null'])
  })

  it('E1 & E2: verify prompt asks for verified_text=null when absent, and keeps wholeLines + mintIndices aligned for mid-second-row quotes', async () => {
    const proofText = [
      'worker step started normally.',
      'second row prefix: total events verified count=3 PASS',
    ].join('\n')
    const midSecondRowSpan = 'started normally.\nsecond row prefix: total'
    const extracted = extractWholeQuoteLines(proofText, midSecondRowSpan)
    expect(extracted.lines).toEqual([
      'worker step started normally.',
      'second row prefix: total events verified count=3 PASS',
    ])
    expect([...extracted.mintIndices]).toEqual([1])

    const verified = verifyClipPlan({
      plan: {
        kind: 'walkthrough',
        title: 'Mid-row quote test',
        missing_proof: null,
        sentences: [{
          text: 'The counter finished cleanly.',
          side: 'after',
          media_id: 'm-log',
          quote: midSecondRowSpan,
        }],
      },
      media: [{
        media_id: 'm-log',
        card_key: 'DEMO-810',
        filename: 'run.txt',
        mime_type: 'text/plain',
        size_bytes: proofText.length,
        duration_s: null,
        media_url: '/m-log',
        access: 'available',
        access_reason: null,
        current: true,
      }],
      probes: {},
      textByMediaId: { 'm-log': proofText },
      cardCorpus: '',
    })
    expect(verified.kept[0]!.quoteLines).toEqual(extracted.lines)
    expect([...(verified.kept[0]!.quoteMintIndices ?? [])]).toEqual([1])

    const dir = makeRoot()
    const slidePng = join(dir, 'slide.png')
    await renderQuoteSlidePng(midSecondRowSpan, 'run.txt', slidePng, {
      headline: 'The counter finished cleanly.',
      wholeLines: verified.kept[0]!.quoteLines,
      mintIndices: verified.kept[0]!.quoteMintIndices,
    })

    // Confirm row 0 renders cream (#E6DDD6) and row 1 renders mint (#36D9A8) on the rendered slide
    const { data, info } = await sharp(slidePng).raw().toBuffer({ resolveWithObject: true })
    const countMint = (yStart: number, yEnd: number) => {
      let n = 0
      for (let y = yStart; y < yEnd; y++) {
        for (let x = 60; x < 900; x++) {
          const i = (y * info.width + x) * info.channels
          const r = data[i]!
          const g = data[i + 1]!
          const b = data[i + 2]!
          if (g > 175 && r < 110 && b > 120 && b < 200) n++
        }
      }
      return n
    }
    // Row 0 (~y 188..240) should have near-zero mint pixels; Row 1 (~y 244..340) should have mint glyphs.
    expect(countMint(188, 240)).toBeLessThan(10)
    expect(countMint(244, 340)).toBeGreaterThan(80)

    // Verify runClipJobForCard passes null instruction + verified_text schema and keeps E2 quoteLines cleanly
    const packet: ReviewPacket = {
      schema: 'tinstar.review-packet.v1',
      card_key: 'DEMO-811',
      card_title: 'Verify mid-row quote clip job',
      review_cycle_id: 'rc-811-1',
      contract_version: null,
      build: { kind: 'app', revision: 'rev-811', url: null },
      packet_version: 'pkt-811-1',
      assembled_at: '2026-12-26T10:00:00Z',
      import_kind: 'live',
      related_cards: [],
      plan: [{
        criterion_id: 'AC-01',
        outcome: { given: 'Initial', when: 'Run', expect: 'Passes', fails_if: 'Fails' },
        method: 'independent_check',
        setup: { environment: 'isolated', role: 'inspector', data: 'sample', equipment: 'read-only', steps: ['Check'] },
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
        captured_at: '2026-12-26T10:02:00Z',
        build_revision: 'rev-811',
        source: { kind: 'jira_attachment', id: 'm-log', url: null },
        access: { status: 'available', reason: null },
        media: [{ kind: 'file', url: 'run.txt', caption: 'run.txt' }],
      }],
      findings: [{
        criterion_id: 'AC-01',
        state: 'pass',
        basis: 'independent',
        verifier: 'inspector:gpt-6.3-astra',
        checked_at: '2026-12-26T10:05:00Z',
        evidence_ids: ['ev-1'],
        note: 'Verified cleanly.',
      }],
      recommendation: { action: 'accept', destination: 'Done', eligible: true, blockers: [], remaining_question: null, intent: 'Verified.', unmet_criterion_ids: [] },
      tin_snip: null,
      owner_choice: null,
      playback_position_s: 0,
      evidence_requests: [],
      comment_marks: [{ id: 'c1', at: '2026-12-26T09:00:00Z', hash: 'h1' }],
      coverage_notes: { comments_complete: true, attachments_status: 'available' },
    }
    const verdict = {
      schema: 'tinstar.inspector-verdict.v1',
      plan: packet.plan,
      card_key: 'DEMO-811',
      review_cycle_id: packet.review_cycle_id,
      packet_version: packet.packet_version,
      text_version: packet.card_title,
      comments_read: packet.comment_marks,
      recommendation: packet.recommendation,
      findings: packet.findings,
      doubt: false,
      open_question: null,
      topic: 'Counter',
      line: 'Passes cleanly.',
      card_kind: 'hard',
      logged_at: '2026-12-26T10:10:00Z',
      model: 'gpt-6.3-astra',
      sandbox: 'read-only',
    } as ReviewerVerdictRef

    const chapters = new ChapterService({ dir: join(dir, 'chapters'), speak: async (_t, p) => makeTestWav(p, 0.5) })
    const logBuf = Buffer.from(proofText)
    const src = new MemoryCardSource('live', [packet], null)
    src.listMedia = async () => [{
      media_id: 'm-log', card_key: 'DEMO-811', filename: 'run.txt', mime_type: 'text/plain', size_bytes: logBuf.byteLength,
      duration_s: null, media_url: '/m-log', access: 'available', access_reason: null, current: true,
    }]
    src.openMedia = async () => ({ status: 200, headers: { 'Content-Type': 'text/plain' }, body: logBuf, closedReason: null })

    let seenVerifyPrompt = ''
    let seenVerifySchemaReq: string[] = []
    const res = await runClipJobForCard({
      source: src,
      target: { id: '811', key: 'DEMO-811', title: packet.card_title },
      packet,
      verdict,
      cardKind: 'hard',
      chapters,
      dir: join(dir, 'chapters'),
      resultVersion: 'rv-811',
      speak: async (_t, p) => makeTestWav(p, 0.5),
      clipJobs: { lockFilePath: join(dir, 'lock') },
      invokePlanner: async () => ({
        tokens: { input: 10, output: 10, total: 20 },
        output: {
          kind: 'walkthrough',
          title: 'Mid-row quote clip',
          sentences: [{ text: 'The counter finished cleanly.', side: 'after', media_id: 'm-log', quote: midSecondRowSpan }],
          missing_proof: null,
        },
      }),
      invokeVerifier: async ({ prompt, schema }) => {
        seenVerifyPrompt = prompt
        const items = ((schema.properties as Record<string, unknown>).sentences as Record<string, unknown>).items as Record<string, unknown>
        seenVerifySchemaReq = (items.required as string[]) ?? []
        return {
          tokens: { input: 10, output: 10, total: 20 },
          output: {
            sentences: [{ sentence_index: 0, confirmed: true, side_confirmed: true, verified_text: null, note: null }],
            private_data_media_ids: [],
          },
        }
      },
    })
    expect(res.ok).toBe(true)
    expect(seenVerifyPrompt).toContain('verified_text=null')
    expect(seenVerifySchemaReq).toContain('verified_text')
  }, 60_000)

  it('E5: orders the recording cited by the current verdict for the submitted build first and preserves short review line on card answer', async () => {
    const dir = makeRoot()
    const store = new TinsnipsStore(join(dir, 'state.sqlite'))
    try {
      const oldBuild = 'rev-old-001'
      const curBuild = 'rev-cur-002'
      const packet: ReviewPacket = {
        schema: 'tinstar.review-packet.v1',
        card_key: 'DEMO-812',
        card_title: 'Sample visual lamp follows door state',
        review_cycle_id: 'rc-812-1',
        contract_version: null,
        build: { kind: 'app', revision: curBuild, url: null },
        packet_version: 'pkt-812-1',
        assembled_at: '2026-12-27T01:00:00Z',
        import_kind: 'live',
        related_cards: [],
        plan: [{
          criterion_id: 'AC-01',
          outcome: { given: 'Door closed', when: 'Door opens', expect: 'Lamp turns on when door opens and off when it closes.', fails_if: 'Stays off' },
          method: 'independent_check',
          setup: { environment: 'isolated', role: 'inspector', data: 'sample', equipment: 'read-only', steps: ['Record door toggle'] },
          proof_required: 'Video recording',
          reviewer: 'inspector:gpt-6.3-astra',
          owner_reserved: null,
          release_checks: [],
        }],
        evidence: [
          {
            evidence_id: 'ev-old',
            criterion_ids: ['AC-01'],
            role: 'worker',
            environment: 'isolated',
            reported_by: 'worker:sample',
            captured_at: '2026-12-26T20:00:00Z',
            build_revision: oldBuild,
            source: { kind: 'jira_attachment', id: 'm-old', url: null },
            access: { status: 'available', reason: null },
            media: [{ kind: 'video', url: 'door-old.mp4', caption: 'door-old.mp4' }],
          },
          {
            evidence_id: 'ev-cur',
            criterion_ids: ['AC-01'],
            role: 'inspector',
            environment: 'isolated',
            reported_by: 'inspector:gpt-6.3-astra',
            captured_at: '2026-12-27T01:05:00Z',
            build_revision: curBuild,
            source: { kind: 'jira_attachment', id: 'm-cur', url: null },
            access: { status: 'available', reason: null },
            media: [{ kind: 'video', url: 'door-cur.mp4', caption: 'door-cur.mp4' }],
          },
        ],
        findings: [{
          criterion_id: 'AC-01',
          state: 'pass',
          basis: 'independent',
          verifier: 'inspector:gpt-6.3-astra',
          checked_at: '2026-12-27T01:06:00Z',
          evidence_ids: ['ev-cur'],
          note: `The recording for ${curBuild} independently confirms the lamp follows the door.`,
        }],
        recommendation: { action: 'accept', destination: 'Done', eligible: false, blockers: [], remaining_question: 'Verify lighting timing?', intent: 'Verified.', unmet_criterion_ids: [] },
        tin_snip: null,
        owner_choice: null,
        playback_position_s: 0,
        evidence_requests: [],
        comment_marks: [{ id: 'c1', at: '2026-12-27T00:00:00Z', hash: 'h1' }],
        coverage_notes: { comments_complete: true, attachments_status: 'available' },
      }
      const shortLine = 'The indicator light turns green when the switch opens and off when it closes.'
      const verdict = {
        schema: 'tinstar.inspector-verdict.v1',
        plan: packet.plan,
        card_key: 'DEMO-812',
        review_cycle_id: packet.review_cycle_id,
        packet_version: packet.packet_version,
        text_version: packet.card_title,
        comments_read: packet.comment_marks,
        recommendation: packet.recommendation,
        findings: packet.findings,
        doubt: false,
        open_question: 'Verify lighting timing?',
        topic: 'Sample lamps',
        line: shortLine,
        card_kind: 'visual',
        logged_at: '2026-12-27T01:10:00Z',
        model: 'gpt-6.3-astra',
        sandbox: 'read-only',
      } as ReviewerVerdictRef

      store.completeIntakeResult({
        versionKey: intakeVersionKey(packet),
        packet,
        verdict,
        secondLook: {
          card_key: 'DEMO-812',
          review_cycle_id: packet.review_cycle_id,
          packet_version: packet.packet_version,
          verdict_logged_at: verdict.logged_at,
          criteria: [{ criterion_id: 'AC-01', confirmed: true, note: 'Confirmed on submitted build.' }],
          line_supported: true,
          line_concern: null,
          concerns: [],
          summary: 'Confirmed.',
          checked_at: '2026-12-27T01:11:00Z',
          model: 'gpt-6.3-astra',
          sandbox: 'read-only',
          tokens: { input: 10, output: 10, total: 20 },
        },
        inspectorTokens: { input: 10, output: 10, total: 20 },
        nowIso: '2026-12-27T01:11:00Z',
      })

      const source = new MemoryCardSource('live', [packet], null)
      source.listMedia = async () => [
        { media_id: 'm-old', card_key: 'DEMO-812', filename: 'door-old.mp4', mime_type: 'video/mp4', size_bytes: 1000, duration_s: 2, media_url: '/api/tinsnips/media/DEMO-812/m-old', access: 'available', access_reason: null, current: true },
        { media_id: 'm-cur', card_key: 'DEMO-812', filename: 'door-cur.mp4', mime_type: 'video/mp4', size_bytes: 1200, duration_s: 2, media_url: '/api/tinsnips/media/DEMO-812/m-cur', access: 'available', access_reason: null, current: true },
      ]

      const { answer } = await buildCardAnswer({
        source,
        store,
        liveActions: true,
        cardKey: 'DEMO-812',
        snapshotId: 'snap-812',
        root: dir,
        intakeEnabled: true,
      })

      expect(answer.media.map(m => m.media_id)).toEqual(['m-cur', 'm-old'])
      const mapped = mapCardAnswer(answer)
      expect(mapped.card.recordings.map(r => r.label)).toEqual(['door-cur.mp4', 'door-old.mp4'])
      expect(mapped.card.media.originalSrc).toBe('/api/tinsnips/media/DEMO-812/m-cur')
      expect(mapped.card.line).toBe(shortLine)
    } finally {
      store.close()
    }
  })
})
