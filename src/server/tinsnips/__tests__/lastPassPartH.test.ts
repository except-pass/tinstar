import { createServer } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ReviewPacket, ReviewerVerdictRef } from '../../../shared/reviewPacket'
import { TINSNIPS_API_FIXTURE_V1 as fixture } from '../../../shared/tinsnipsApi.fixture'
import {
  tinsnipsCardOkSchema,
  tinsnipsOperationOkSchema,
  tinsnipsQueueOkSchema,
  tinsnipsSelectionOkSchema,
} from '../../../shared/tinsnipsApi'
import { TinsnipsApi } from '../api'
import { IsolatedSource } from '../isolated'
import { TinsnipsStore, intakeVersionKey } from '../store'
import { log } from '../../logger'

const dirs: string[] = []
function makeRoot(liveCardKeys: string[] = ['DEMO-920', 'DEMO-921']) {
  const dir = mkdtempSync(join(tmpdir(), 'tinsnips-part-h-'))
  dirs.push(dir)
  writeFileSync(join(dir, 'config.json'), JSON.stringify({
    ask: { ownerLogins: ['demo'], bridgeToken: 'x'.repeat(32) },
    tinsnips: {
      intake: true,
      liveActions: true,
      live_action_cards: liveCardKeys,
      no_write_hosts: ['demo-computer'],
    },
  }))
  return dir
}

afterEach(() => {
  vi.restoreAllMocks()
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function makeIntakePacket(cardKey: string, title: string): ReviewPacket {
  const pkt = structuredClone(fixture.cards.find(c => c.packet.card_key === 'DEMO-202')!.packet)
  pkt.card_key = cardKey
  pkt.card_title = title
  pkt.review_cycle_id = `rc-${cardKey}`
  pkt.packet_version = `pkt-${cardKey}-1`
  pkt.build = { ...pkt.build, revision: `rev-${cardKey}` }
  pkt.plan = [{ ...pkt.plan[0]!, criterion_id: 'AC-01', owner_reserved: null }]
  pkt.evidence = [{
    evidence_id: 'ev-1',
    criterion_ids: ['AC-01'],
    role: 'inspector',
    environment: 'isolated',
    reported_by: 'inspector:gpt-6.3-astra',
    captured_at: '2026-12-27T01:05:00Z',
    build_revision: `rev-${cardKey}`,
    source: { kind: 'jira_attachment', id: 'm-log', url: null },
    access: { status: 'available', reason: null },
    media: [{ kind: 'file', url: 'log.txt', caption: 'log.txt' }],
  }]
  pkt.findings = [{
    criterion_id: 'AC-01',
    state: 'pass',
    basis: 'independent',
    verifier: 'inspector:gpt-6.3-astra',
    checked_at: '2026-12-27T01:06:00Z',
    evidence_ids: ['ev-1'],
    note: 'Confirmed cleanly.',
  }]
  pkt.recommendation = { action: 'accept', destination: 'Done', eligible: true, blockers: [], remaining_question: null, intent: 'Verified.', unmet_criterion_ids: [] }
  pkt.comment_marks = []
  pkt.coverage_notes = { comments_complete: true, attachments_status: 'available' }
  return pkt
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

async function setupIntakeHarness(
  dir: string,
  packets: ReviewPacket[],
  options: {
    onClipPlanner?: () => Promise<{ tokens: { input: number; output: number; total: number }; output: Record<string, unknown> }>
  } = {},
) {
  const store = new TinsnipsStore(join(dir, 'live.sqlite'))
  const isoStore = new TinsnipsStore(join(dir, 'isolated.sqlite'))
  const liveSource = new IsolatedSource(join(dir, 'live-src'), store, packets)
  liveSource.listMedia = async () => [{
    media_id: 'm-log',
    card_key: packets[0]!.card_key,
    filename: 'log.txt',
    mime_type: 'text/plain',
    size_bytes: 12,
    duration_s: null,
    media_url: '/m-log',
    access: 'available',
    access_reason: null,
    current: true,
  }]
  liveSource.openMedia = async () => ({
    status: 200,
    headers: { 'Content-Type': 'text/plain' },
    body: Buffer.from('Log output line'),
    closedReason: null,
  })
  let reviewRun = 0
  let nowCounter = 1_766_800_000_000
  const api = new TinsnipsApi(
    {
      kind: 'live',
      label: null,
      jiraTarget: liveSource.jiraTarget,
      listReviewCards: () => liveSource.listReviewCards(),
      readPacket: target => liveSource.readPacket(target),
      listMedia: (target, pkt) => liveSource.listMedia(target, pkt),
      openMedia: (target, mediaId, opts) => liveSource.openMedia(target, mediaId, opts),
    },
    new IsolatedSource(dir, isoStore, packets),
    store,
    dir,
    isoStore,
    undefined,
    {
      whois: async () => ({ Node: { ComputedName: 'demo-phone', Name: 'demo-phone.sample.example.' } }),
      intake: {
        reviewsEnabled: true,
        now: () => { nowCounter += 1000; return nowCounter },
        clipJobs: { lockFilePath: join(dir, 'clip.lock') },
        speak: async (_t, outPath) => makeTestWav(outPath, 0.7),
        runInspector: async (_source, _target, packet) => {
          reviewRun++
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
            line: `Review #${reviewRun} summary for ${packet.card_key}.`,
            card_kind: 'simple',
            logged_at: new Date(nowCounter).toISOString(),
            model: 'gpt-6.3-astra',
            sandbox: 'read-only',
          } as ReviewerVerdictRef
        },
        invokeSecondLook: async (input) => {
          const pkt = packets.find(p => p.card_key === input.cardKey)!
          return {
            criteria: pkt.plan.map(c => ({ criterion_id: c.criterion_id, confirmed: true, note: 'Verified.' })),
            line_supported: true,
            line_concern: null,
            concerns: [],
            summary: 'Confirmed.',
          }
        },
        invokeClipPlanner: options.onClipPlanner ?? (async () => ({
          tokens: { input: 1, output: 1, total: 2 },
          output: {
            kind: 'walkthrough',
            title: 'Checkout log verified',
            sentences: [{ text: 'Log confirms clean save.', side: 'none', media_id: 'm-log', quote: 'Log output line' }],
            missing_proof: null,
          },
        })),
      },
    },
  )
  const server = createServer((req, res) => void api.handle(req, res))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/tinsnips/`
  const call = async (route: string, body?: unknown) => {
    const res = await fetch(base + route, {
      method: body ? 'POST' : 'GET',
      body: body ? JSON.stringify(body) : undefined,
      headers: {
        'x-forwarded-for': '192.0.2.10',
        'Tailscale-User-Login': 'demo',
        'X-Tinstar-UI': '1',
        'Content-Type': 'application/json',
      },
    })
    return { status: res.status, json: await res.json() }
  }
  const close = async () => {
    api.intake?.stop()
    await api.intake?.waitForIdle()
    server.closeAllConnections()
    server.close()
    isoStore.close()
    store.close()
  }
  return { api, store, liveSource, call, getReviewRuns: () => reviewRun, close }
}

describe('Part H foreign changes after Make Snip or Skip and plain clip fallback lines', () => {
  it('starts one new review after foreign comment on Make Snip or Skip (0 jobs without change), leaves written Individual / Skipped card usable, and saves single Accept once', async () => {
    const dir = makeRoot(['DEMO-920', 'DEMO-921'])
    const pktSnip = makeIntakePacket('DEMO-920', 'Checkout card for Snip')
    const pktSkip = makeIntakePacket('DEMO-921', 'Checkout card for Skip')
    const ctx = await setupIntakeHarness(dir, [pktSnip, pktSkip])
    try {
      await ctx.call('queue?scope=live&wait=1')
      await ctx.api.intake!.waitForIdle()
      expect(ctx.getReviewRuns()).toBe(2)

      const q1 = tinsnipsQueueOkSchema.parse((await ctx.call('queue?scope=live&wait=1')).json).data
      const rowSnip1 = q1.cards.find(c => c.card_key === 'DEMO-920')!
      const rowSkip1 = q1.cards.find(c => c.card_key === 'DEMO-921')!
      expect(rowSnip1.bucket).toBe('recommended')
      expect(rowSkip1.bucket).toBe('recommended')

      // 1) Request Make Snip on DEMO-920 and let it settle; Skip DEMO-921 for later.
      const snipRes = await ctx.call('snip', {
        scope: 'live',
        operation_id: 'snip-920-1',
        card_key: 'DEMO-920',
        review_cycle_id: rowSnip1.review_cycle_id,
        result_version: rowSnip1.result_version,
        packet_version: rowSnip1.packet_version,
      })
      expect(snipRes.status).toBe(200)
      await ctx.api.intake!.waitForIdle()
      expect(ctx.store.snipRequest('DEMO-920', rowSnip1.review_cycle_id!, rowSnip1.result_version!)?.state).toBe('ready')
      const qReady = tinsnipsQueueOkSchema.parse((await ctx.call('queue?scope=live&wait=1')).json).data
      expect(qReady.cards.find(c => c.card_key === 'DEMO-920')).toMatchObject({ bucket: 'needs_input', snip_state: 'ready', has_clip: true })

      const skipRes = await ctx.call('skip', {
        scope: 'live',
        operation_id: 'skip-921-1',
        card_key: 'DEMO-921',
        path: 'later',
        review_cycle_id: rowSkip1.review_cycle_id,
        packet_version: rowSkip1.packet_version,
        result_version: rowSkip1.result_version,
        text_version: rowSkip1.text_version,
        comment_marks: rowSkip1.comment_marks,
        verdict_at: rowSkip1.verdict_at,
      })
      expect(skipRes.status).toBe(200)

      // Own traces alone -> 0 new review jobs, both cards remain visible.
      await ctx.call('queue?scope=live&wait=1')
      await ctx.api.intake!.waitForIdle()
      expect(ctx.getReviewRuns()).toBe(2)

      // 2) Foreign comment arrives on BOTH cards (packet_version unchanged!).
      pktSnip.comment_marks = [{ id: 'foreign-1', at: '2026-12-27T02:00:00Z', hash: 'comment-h2' }]
      pktSkip.comment_marks = [{ id: 'foreign-2', at: '2026-12-27T02:00:00Z', hash: 'comment-h3' }]

      await ctx.call('queue?scope=live&wait=1')
      await ctx.api.intake!.waitForIdle()
      expect(ctx.getReviewRuns()).toBe(4)

      // DEMO-920 is back in Individual as written review with Make Snip & Accept card (stays out of batches).
      // DEMO-921 stays skipped (at the end of Individual) with updated verdict ready if restored.
      const q2 = tinsnipsQueueOkSchema.parse((await ctx.call('queue?scope=live&wait=1')).json).data
      const rowSnip2 = q2.cards.find(c => c.card_key === 'DEMO-920')!
      const rowSkip2 = q2.cards.find(c => c.card_key === 'DEMO-921')!
      expect(rowSnip2).toMatchObject({
        bucket: 'needs_input',
        eligible: false,
        snip_state: null,
        has_clip: false,
        fallback_line: null,
        destination: 'Done',
      })
      expect(rowSkip2).toMatchObject({
        bucket: 'skipped',
        skip_id: 'skip-921-1',
        eligible: false,
      })

      const card920 = tinsnipsCardOkSchema.parse((await ctx.call('card/DEMO-920?scope=live')).json).data
      expect(card920).toMatchObject({
        bucket: 'needs_input',
        verdict_currency: 'current',
        snip_state: null,
        destination: 'Done',
        chapters: [],
      })

      // Single Accept on DEMO-920 saves once cleanly.
      const sel = tinsnipsSelectionOkSchema.parse((await ctx.call('selection', {
        operation_id: 'sel-single-920',
        scope: 'live',
        snapshot_id: q2.snapshot_id,
        purpose: 'single',
        items: [{
          card_key: 'DEMO-920',
          packet_version: rowSnip2.packet_version,
          result_version: rowSnip2.result_version,
          text_version: rowSnip2.text_version,
          comment_marks: rowSnip2.comment_marks,
          verdict_at: rowSnip2.verdict_at,
          question: rowSnip2.owner_question,
        }],
        filter: null,
      })).json).data
      const apr = tinsnipsOperationOkSchema.parse((await ctx.call('approve', {
        operation_id: 'apr-single-920',
        selection_id: sel.selection_id,
        confirmed: true,
      })).json).data
      expect(apr.items[0]).toMatchObject({ card_key: 'DEMO-920', result: 'accepted' })
      expect(ctx.liveSource.writes).toEqual(['DEMO-920'])
    } finally {
      await ctx.close()
    }
  }, 20_000)

  it('recovers a seen version stuck without a job or verdict on the next look', async () => {
    const dir = makeRoot(['DEMO-922'])
    const pkt = makeIntakePacket('DEMO-922', 'Stuck card recovery')
    pkt.comment_marks = [{ id: 'foreign-stuck', at: '2026-12-27T02:00:00Z', hash: 'stuck-h1' }]
    const ctx = await setupIntakeHarness(dir, [pkt])
    try {
      // Simulate the pre-fix stuck state: intake_seen has this version_key, with NO intake_jobs and NO intake_verdicts row.
      const stuckVersionKey = intakeVersionKey(pkt)
      ctx.store.saveIntakeSeen({
        cardKey: 'DEMO-922',
        lastEdited: null,
        versionKey: stuckVersionKey,
        nowIso: '2026-12-27T02:00:00Z',
      })
      expect(ctx.store.intakeJob(stuckVersionKey)).toBeNull()
      expect(ctx.store.intakeVerdict(stuckVersionKey)).toBeNull()

      await ctx.call('queue?scope=live&wait=1')
      await ctx.api.intake!.waitForIdle()
      expect(ctx.getReviewRuns()).toBe(1)
      expect(ctx.store.intakeJob(stuckVersionKey)?.state).toBe('completed')
      expect(ctx.store.intakeVerdict(stuckVersionKey)).not.toBeNull()
    } finally {
      await ctx.close()
    }
  })

  it('uses plain fallback lines while keeping the exact failure reason in job.error and logs', async () => {
    const dir = makeRoot(['DEMO-923'])
    const pkt = makeIntakePacket('DEMO-923', 'Fallback copy check')
    pkt.findings[0]!.evidence_ids = ['ev-quote']
    pkt.evidence = [{
      evidence_id: 'ev-quote',
      criterion_ids: ['AC-01'],
      role: 'worker',
      environment: 'isolated',
      reported_by: 'worker',
      captured_at: '2026-12-27T01:05:00Z',
      build_revision: 'rev-DEMO-923',
      source: { kind: 'jira_attachment', id: 'm-log', url: null },
      access: { status: 'available', reason: null },
      media: [{ kind: 'file', url: 'log.txt', caption: 'log.txt' }],
    }]
    const warnSpy = vi.spyOn(log, 'warn')
    const ctx = await setupIntakeHarness(dir, [pkt], {
      onClipPlanner: async () => ({
        tokens: { input: 1, output: 1, total: 2 },
        output: {
          kind: 'walkthrough',
          title: 'Log check',
          sentences: [{
            text: 'Log shows expected quote.',
            side: 'none',
            media_id: 'm-log',
            quote: 'Completely non-existent quote text',
          }],
          missing_proof: null,
        },
      }),
    })
    try {
      await ctx.call('queue?scope=live&wait=1')
      await ctx.api.intake!.waitForIdle()
      const q = tinsnipsQueueOkSchema.parse((await ctx.call('queue?scope=live&wait=1')).json).data
      const row = q.cards.find(c => c.card_key === 'DEMO-923')!

      const snipRes3 = await ctx.call('snip', {
        scope: 'live',
        operation_id: 'snip-923-fallback',
        card_key: 'DEMO-923',
        review_cycle_id: row.review_cycle_id,
        result_version: row.result_version,
        packet_version: row.packet_version,
      })
      expect(snipRes3.status).toBe(200)
      await ctx.api.intake!.waitForIdle()

      const snipReq = ctx.store.snipRequest('DEMO-923', row.review_cycle_id!, row.result_version!)
      expect(snipReq?.state).toBe('fallback')
      expect(snipReq?.fallback_line).toBe('A clip could not be made for this change.')
      expect(snipReq?.fallback_line).not.toContain('quote')

      const job = ctx.store.clipJobForVersion('DEMO-923', row.review_cycle_id!, row.result_version!)
      expect(job?.error).toContain('quote')
      expect(warnSpy.mock.calls.flat().join('\n')).toMatch(/Clip fallback for DEMO-923:.*quote/)
    } finally {
      await ctx.close()
    }
  })
})
