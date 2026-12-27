import { createServer } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ReviewPacket, ReviewerVerdictRef } from '../../../shared/reviewPacket'
import { TINSNIPS_API_FIXTURE_V1 as fixture } from '../../../shared/tinsnipsApi.fixture'
import { tinsnipsQueueOkSchema } from '../../../shared/tinsnipsApi'
import { TinsnipsApi } from '../api'
import { IntakeWorker } from '../intake'
import { IsolatedSource } from '../isolated'
import { resultVersion } from '../queue'
import { TinsnipsStore, intakeVersionKey } from '../store'

const dirs: string[] = []
function makeRoot(liveCardKeys: string[], snipsPerDay = 5) {
  const dir = mkdtempSync(join(tmpdir(), 'tinsnips-part-h2-'))
  dirs.push(dir)
  writeFileSync(join(dir, 'config.json'), JSON.stringify({
    ask: { ownerLogins: ['demo'], bridgeToken: 'x'.repeat(32) },
    tinsnips: {
      intake: true,
      liveActions: true,
      live_action_cards: liveCardKeys,
      no_write_hosts: ['demo-computer'],
      snips_per_day: snipsPerDay,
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

function makeTestWav(wavPath: string, durationS = 0.7) {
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

async function startServer(
  dir: string,
  packets: ReviewPacket[],
  options: {
    store?: TinsnipsStore
    isoStore?: TinsnipsStore
    nowMs?: () => number
    snipsPerDay?: number
    onReview?: (packet: ReviewPacket, runNumber: number) => Promise<void> | void
    secondLookConfirmed?: (cardKey: string, runNumber: number) => boolean
    onClipPlanned?: (cardKey: string) => void
  } = {},
) {
  const store = options.store ?? new TinsnipsStore(join(dir, 'live.sqlite'))
  const isoStore = options.isoStore ?? new TinsnipsStore(join(dir, 'isolated.sqlite'))
  const liveSource = new IsolatedSource(join(dir, 'live-src'), store, packets)
  liveSource.listMedia = async (_t, p) => [{
    media_id: 'm-log',
    card_key: p?.card_key ?? packets[0]!.card_key,
    filename: 'log.txt',
    mime_type: 'text/plain',
    size_bytes: 15,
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
  let clipCalls = 0
  let nowCounter = 1_766_800_000_000
  const getNowMs = options.nowMs ?? (() => { nowCounter += 1000; return nowCounter })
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
        now: getNowMs,
        ...(typeof options.snipsPerDay === 'number' ? { snipsPerDay: options.snipsPerDay } : {}),
        clipJobs: { lockFilePath: join(dir, `clip-${Date.now()}-${Math.random()}.lock`) },
        speak: async (_t, outPath) => makeTestWav(outPath, 0.7),
        runInspector: async (_source, _target, packet) => {
          reviewRun++
          await options.onReview?.(packet, reviewRun)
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
            logged_at: new Date(getNowMs()).toISOString(),
            model: 'gpt-6.3-astra',
            sandbox: 'read-only',
          } as ReviewerVerdictRef
        },
        invokeSecondLook: async (input) => {
          const pkt = packets.find(p => p.card_key === input.cardKey)!
          const ok = options.secondLookConfirmed ? options.secondLookConfirmed(input.cardKey, reviewRun) : true
          return {
            criteria: pkt.plan.map(c => ({
              criterion_id: c.criterion_id,
              confirmed: ok,
              note: ok ? 'Verified.' : 'Missing proof for the update.',
            })),
            line_supported: ok,
            line_concern: ok ? null : 'Not confirmed.',
            concerns: ok ? [] : ['Not confirmed.'],
            summary: ok ? 'Confirmed.' : 'Not confirmed.',
          }
        },
        invokeClipPlanner: async ({ cardKey }) => {
          clipCalls++
          options.onClipPlanned?.(cardKey)
          return {
            tokens: { input: 1, output: 1, total: 2 },
            output: {
              kind: 'walkthrough',
              title: 'Checkout log verified',
              sentences: [{ text: 'Log confirms clean save.', side: 'none', media_id: 'm-log', quote: 'Log output line' }],
              missing_proof: null,
            },
          }
        },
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
  const stop = async (closeStore = true) => {
    api.intake?.stop()
    await api.intake?.waitForIdle()
    server.closeAllConnections()
    server.close()
    if (closeStore) {
      isoStore.close()
      store.close()
    }
  }
  return { api, store, isoStore, liveSource, call, getReviewRuns: () => reviewRun, getClipCalls: () => clipCalls, stop }
}

describe('Part H2 Make Snip persistence across foreign changes and recovery', () => {
  it('keeps card in Preparing during new review, carries request to new result version with 1 row & 1 clip job, and moves to Individual once ready', async () => {
    const dir = makeRoot(['DEMO-940'], 0)
    const pkt = makeIntakePacket('DEMO-940', 'Card waiting on daily limit')
    let nowMs = Date.parse('2026-12-27T08:00:00Z')
    let releaseReview2!: () => void
    let review2StartResolve: (() => void) | null = null
    const waitReview2Start = new Promise<void>(r => { review2StartResolve = r })
    let gateReview2 = false

    const ctx = await startServer(dir, [pkt], {
      nowMs: () => { nowMs += 1000; return nowMs },
      snipsPerDay: 0,
      onReview: async (_packet, n) => {
        if (gateReview2 && n >= 2) {
          review2StartResolve?.()
          await new Promise<void>(r => { releaseReview2 = r })
        }
      },
    })
    try {
      await ctx.call('queue?scope=live&wait=1')
      await ctx.api.intake!.waitForIdle()
      const q1 = tinsnipsQueueOkSchema.parse((await ctx.call('queue?scope=live&wait=1')).json).data
      const row1 = q1.cards.find(c => c.card_key === 'DEMO-940')!
      expect(row1.bucket).toBe('recommended')

      const snipRes = await ctx.call('snip', {
        scope: 'live',
        operation_id: 'op-snip-940',
        card_key: 'DEMO-940',
        review_cycle_id: row1.review_cycle_id,
        result_version: row1.result_version,
        packet_version: row1.packet_version,
      })
      expect(snipRes.status).toBe(200)
      await ctx.api.intake!.waitForIdle()
      const initialSnip = ctx.store.snipRequest('DEMO-940', 'rc-DEMO-940', row1.result_version!)!
      expect(initialSnip.state).toBe('preparing')
      expect(ctx.getClipCalls()).toBe(0)

      // Foreign comment arrives while Make Snip is waiting; review #2 runs slowly.
      gateReview2 = true
      pkt.comment_marks = [{ id: 'c-940-foreign', at: '2026-12-27T08:05:00Z', hash: 'h-foreign-940' }]
      await ctx.call('queue?scope=live&wait=1')
      await waitReview2Start

      // While review #2 is actively running, the card MUST show in Preparing, not vanish.
      const qDuring = tinsnipsQueueOkSchema.parse((await ctx.call('queue?scope=live&wait=1')).json).data
      const rowDuring = qDuring.cards.find(c => c.card_key === 'DEMO-940')!
      expect(rowDuring).toMatchObject({
        card_key: 'DEMO-940',
        bucket: 'gathering',
        snip_state: 'preparing',
        has_clip: false,
      })

      releaseReview2()
      await ctx.api.intake!.waitForIdle()
      expect(ctx.getReviewRuns()).toBe(2)

      // Still waiting on quota (day 27 snipsPerDay=0), but request already moved to V2 (1 row, same op id & requested_at).
      const v2 = ctx.store.latestVerdict('DEMO-940')!
      const rv2 = resultVersion(v2)
      expect(rv2).not.toBe(row1.result_version)
      const rowsInDb = ctx.store.db.prepare('SELECT * FROM snip_requests WHERE card_key = ?').all('DEMO-940') as Array<{
        result_version: string
        operation_id: string
        requested_at: string
        state: string
      }>
      expect(rowsInDb).toHaveLength(1)
      expect(rowsInDb[0]).toMatchObject({
        result_version: rv2,
        operation_id: 'op-snip-940',
        requested_at: initialSnip.requested_at,
        state: 'preparing',
      })
      const clipJobsInDb = ctx.store.db.prepare('SELECT * FROM clip_jobs WHERE card_key = ?').all('DEMO-940') as Array<{
        result_version: string
        state: string
      }>
      expect(clipJobsInDb).toHaveLength(1)
      expect(clipJobsInDb[0]!.result_version).toBe(rv2)

      // Next day / quota available -> clip finishes -> Individual with clip.
      nowMs = Date.parse('2026-12-28T09:00:00Z')
      ctx.api.intake!.stop()
      await ctx.api.intake!.waitForIdle()
      await ctx.stop(false)

      const ctx2 = await startServer(dir, [pkt], {
        store: ctx.store,
        isoStore: ctx.isoStore,
        nowMs: () => { nowMs += 1000; return nowMs },
        snipsPerDay: 5,
      })
      try {
        await ctx2.call('queue?scope=live&wait=1')
        await ctx2.api.intake!.waitForIdle()
        expect(ctx2.getReviewRuns()).toBe(0)
        expect(ctx2.getClipCalls()).toBe(1)

        const qDone = tinsnipsQueueOkSchema.parse((await ctx2.call('queue?scope=live&wait=1')).json).data
        expect(qDone.cards.find(c => c.card_key === 'DEMO-940')).toMatchObject({
          bucket: 'needs_input',
          snip_state: 'ready',
          has_clip: true,
        })
      } finally {
        await ctx2.stop(true)
      }
    } finally {
      // ctx2 closes the stores if reached; guard double close if failed earlier
      try { ctx.store.latestVerdict('DEMO-940') } catch { /* already closed */ }
    }
  }, 20_000)

  it('survives a restart when foreign comment arrives after stop, then creates 1 clip for the new result', async () => {
    const dir = makeRoot(['DEMO-941'], 0)
    const pkt = makeIntakePacket('DEMO-941', 'Restart persistence card')
    let nowMs = Date.parse('2026-12-27T08:00:00Z')

    const ctx1 = await startServer(dir, [pkt], {
      nowMs: () => { nowMs += 1000; return nowMs },
      snipsPerDay: 0,
    })
    await ctx1.call('queue?scope=live&wait=1')
    await ctx1.api.intake!.waitForIdle()
    const q1 = tinsnipsQueueOkSchema.parse((await ctx1.call('queue?scope=live&wait=1')).json).data
    const row1 = q1.cards.find(c => c.card_key === 'DEMO-941')!
    expect((await ctx1.call('snip', {
      scope: 'live',
      operation_id: 'op-snip-941',
      card_key: 'DEMO-941',
      review_cycle_id: row1.review_cycle_id,
      result_version: row1.result_version,
      packet_version: row1.packet_version,
    })).status).toBe(200)
    await ctx1.api.intake!.waitForIdle()
    const initialReq = ctx1.store.snipRequest('DEMO-941', 'rc-DEMO-941', row1.result_version!)!
    await ctx1.stop(false)

    // Foreign comment arrives while stopped.
    pkt.comment_marks = [{ id: 'c-941-foreign', at: '2026-12-27T09:00:00Z', hash: 'h-foreign-941' }]
    nowMs = Date.parse('2026-12-28T09:00:00Z')

    const ctx2 = await startServer(dir, [pkt], {
      store: ctx1.store,
      isoStore: ctx1.isoStore,
      nowMs: () => { nowMs += 1000; return nowMs },
      snipsPerDay: 5,
    })
    try {
      await ctx2.call('queue?scope=live&wait=1')
      await ctx2.api.intake!.waitForIdle()
      expect(ctx2.getReviewRuns()).toBe(1)
      expect(ctx2.getClipCalls()).toBe(1)

      const qAfter = tinsnipsQueueOkSchema.parse((await ctx2.call('queue?scope=live&wait=1')).json).data
      expect(qAfter.cards.find(c => c.card_key === 'DEMO-941')).toMatchObject({
        bucket: 'needs_input',
        snip_state: 'ready',
        has_clip: true,
      })
      const rowsInDb = ctx2.store.db.prepare('SELECT * FROM snip_requests WHERE card_key = ?').all('DEMO-941') as Array<{
        operation_id: string
        requested_at: string
        state: string
      }>
      expect(rowsInDb).toHaveLength(1)
      expect(rowsInDb[0]).toMatchObject({
        operation_id: 'op-snip-941',
        requested_at: initialReq.requested_at,
        state: 'ready',
      })
    } finally {
      await ctx2.stop(true)
    }
  }, 20_000)

  it('recovers already-stuck Make Snip requests at the next start and at the next look', async () => {
    // 1) Next start recovery with IntakeWorker
    const dir1 = makeRoot(['DEMO-942'], 5)
    const store1 = new TinsnipsStore(join(dir1, 'live.sqlite'))
    const pktStart = makeIntakePacket('DEMO-942', 'Stuck request next start')
    pktStart.comment_marks = [{ id: 'c-942', at: '2026-12-27T02:00:00Z', hash: 'h-942' }]
    const src1 = new IsolatedSource(join(dir1, 'live-src'), store1, [pktStart])
    src1.listMedia = async () => [{
      media_id: 'm-log',
      card_key: 'DEMO-942',
      filename: 'log.txt',
      mime_type: 'text/plain',
      size_bytes: 15,
      duration_s: null,
      media_url: '/m-log',
      access: 'available',
      access_reason: null,
      current: true,
    }]
    src1.openMedia = async () => ({ status: 200, headers: { 'Content-Type': 'text/plain' }, body: Buffer.from('Log output line'), closedReason: null })

    // Seed pre-fix stuck state: snip_requests still on old rv1 ('preparing'), while V2 already completed in intake_verdicts with 0 clip jobs.
    store1.saveSnipRequest({
      card_key: 'DEMO-942',
      review_cycle_id: pktStart.review_cycle_id,
      result_version: 'old-rv-942',
      packet_version: pktStart.packet_version,
      operation_id: 'op-stuck-942',
      requested_at: '2026-12-27T01:10:00Z',
      state: 'preparing',
    })
    const v2Start: ReviewerVerdictRef = {
      schema: 'tinstar.inspector-verdict.v1',
      plan: pktStart.plan,
      card_key: 'DEMO-942',
      review_cycle_id: pktStart.review_cycle_id,
      packet_version: pktStart.packet_version,
      comments_read: pktStart.comment_marks,
      recommendation: pktStart.recommendation,
      findings: pktStart.findings,
      logged_at: '2026-12-27T02:05:00Z',
      model: 'gpt-6.3-astra',
      sandbox: 'read-only',
    } as ReviewerVerdictRef
    const v2StartFull = Object.assign({}, v2Start, { topic: 'Checkout', line: 'Recovered summary.', card_kind: 'simple' })
    const rv2Start = resultVersion(v2StartFull)
    const vk2 = intakeVersionKey(pktStart)
    store1.enqueueIntakeJob({ version_key: vk2, card_key: 'DEMO-942', review_cycle_id: pktStart.review_cycle_id, packet_version: pktStart.packet_version, text_version: 'tv', comments_hash: 'ch', nowIso: '2026-12-27T02:04:00Z' })
    store1.completeIntakeResult({
      versionKey: vk2,
      packet: pktStart,
      verdict: v2StartFull,
      secondLook: {
        card_key: 'DEMO-942',
        review_cycle_id: pktStart.review_cycle_id,
        packet_version: pktStart.packet_version,
        verdict_logged_at: v2Start.logged_at,
        checked_at: '2026-12-27T02:05:10Z',
        model: 'gpt-6.3-astra',
        sandbox: 'read-only',
        tokens: { input: 1, output: 1, total: 2 },
        criteria: [{ criterion_id: 'AC-01', confirmed: true, note: 'Verified.' }],
        line_supported: true,
        line_concern: null,
        concerns: [],
        summary: 'ok',
      },
      inspectorTokens: null,
      followUp: null,
    })

    let clipCallsStart = 0
    const worker = new IntakeWorker(src1, store1, {
      root: dir1,
      speak: async (_t, p) => makeTestWav(p, 0.7),
      clipJobs: { lockFilePath: join(dir1, 'lock-start.lock') },
      invokeClipPlanner: async () => {
        clipCallsStart++
        return {
          tokens: { input: 1, output: 1, total: 2 },
          output: { kind: 'walkthrough', title: 'Recovered clip', sentences: [{ text: 'Log confirms clean save.', side: 'none', media_id: 'm-log', quote: 'Log output line' }], missing_proof: null },
        }
      },
    })
    worker.observeListed((await src1.listReviewCards()).targets)
    await worker.waitForIdle()
    expect(clipCallsStart).toBe(1)
    expect(store1.snipRequest('DEMO-942', pktStart.review_cycle_id, rv2Start)).toMatchObject({
      operation_id: 'op-stuck-942',
      requested_at: '2026-12-27T01:10:00Z',
      state: 'ready',
    })
    worker.stop()
    await worker.waitForIdle()
    store1.close()

    // 2) Next look recovery via GET /queue
    const dir2 = makeRoot(['DEMO-943'], 5)
    const store2 = new TinsnipsStore(join(dir2, 'live.sqlite'))
    const isoStore2 = new TinsnipsStore(join(dir2, 'iso.sqlite'))
    const pktLook = makeIntakePacket('DEMO-943', 'Stuck request next look')
    pktLook.comment_marks = [{ id: 'c-943', at: '2026-12-27T02:00:00Z', hash: 'h-943' }]
    store2.saveSnipRequest({
      card_key: 'DEMO-943',
      review_cycle_id: pktLook.review_cycle_id,
      result_version: 'old-rv-943',
      packet_version: pktLook.packet_version,
      operation_id: 'op-stuck-943',
      requested_at: '2026-12-27T01:15:00Z',
      state: 'preparing',
    })
    const v2Look: ReviewerVerdictRef = {
      schema: 'tinstar.inspector-verdict.v1',
      plan: pktLook.plan,
      card_key: 'DEMO-943',
      review_cycle_id: pktLook.review_cycle_id,
      packet_version: pktLook.packet_version,
      comments_read: pktLook.comment_marks,
      recommendation: pktLook.recommendation,
      findings: pktLook.findings,
      logged_at: '2026-12-27T02:06:00Z',
      model: 'gpt-6.3-astra',
      sandbox: 'read-only',
    } as ReviewerVerdictRef
    const v2LookFull = Object.assign({}, v2Look, { topic: 'Checkout', line: 'Recovered summary.', card_kind: 'simple' })
    const rv2Look = resultVersion(v2LookFull)
    const vkLook = intakeVersionKey(pktLook)
    store2.saveIntakeSeen({ cardKey: 'DEMO-943', lastEdited: null, versionKey: vkLook, nowIso: '2026-12-27T02:05:00Z' })
    store2.enqueueIntakeJob({ version_key: vkLook, card_key: 'DEMO-943', review_cycle_id: pktLook.review_cycle_id, packet_version: pktLook.packet_version, text_version: 'tv', comments_hash: 'ch', nowIso: '2026-12-27T02:05:00Z' })
    store2.completeIntakeResult({
      versionKey: vkLook,
      packet: pktLook,
      verdict: v2LookFull,
      secondLook: {
        card_key: 'DEMO-943',
        review_cycle_id: pktLook.review_cycle_id,
        packet_version: pktLook.packet_version,
        verdict_logged_at: v2Look.logged_at,
        checked_at: '2026-12-27T02:06:10Z',
        model: 'gpt-6.3-astra',
        sandbox: 'read-only',
        tokens: { input: 1, output: 1, total: 2 },
        criteria: [{ criterion_id: 'AC-01', confirmed: true, note: 'Verified.' }],
        line_supported: true,
        line_concern: null,
        concerns: [],
        summary: 'ok',
      },
      inspectorTokens: null,
      followUp: null,
    })

    const ctxLook = await startServer(dir2, [pktLook], { store: store2, isoStore: isoStore2 })
    try {
      await ctxLook.call('queue?scope=live&wait=1')
      await ctxLook.api.intake!.waitForIdle()
      expect(ctxLook.getClipCalls()).toBe(1)
      expect(ctxLook.store.snipRequest('DEMO-943', pktLook.review_cycle_id, rv2Look)?.state).toBe('ready')
      const qAfter = tinsnipsQueueOkSchema.parse((await ctxLook.call('queue?scope=live&wait=1')).json).data
      expect(qAfter.cards.find(c => c.card_key === 'DEMO-943')).toMatchObject({
        bucket: 'needs_input',
        snip_state: 'ready',
        has_clip: true,
      })
    } finally {
      await ctxLook.stop(true)
    }
  }, 20_000)

  it('hides card with 0 clips when new review is not confirmed, and leaves already-ready requests as written review with Make Snip', async () => {
    const dir = makeRoot(['DEMO-944', 'DEMO-945'], 5)
    const pktHide = makeIntakePacket('DEMO-944', 'Turns unconfirmed after Make Snip')
    const pktReady = makeIntakePacket('DEMO-945', 'Already ready before comment')
    let hideSecondLook = false

    const ctx = await startServer(dir, [pktHide, pktReady], {
      secondLookConfirmed: cardKey => !(cardKey === 'DEMO-944' && hideSecondLook),
    })
    try {
      await ctx.call('queue?scope=live&wait=1')
      await ctx.api.intake!.waitForIdle()
      const q1 = tinsnipsQueueOkSchema.parse((await ctx.call('queue?scope=live&wait=1')).json).data
      const rowHide1 = q1.cards.find(c => c.card_key === 'DEMO-944')!
      const rowReady1 = q1.cards.find(c => c.card_key === 'DEMO-945')!

      // DEMO-945 completes Make Snip -> ready BEFORE foreign comment.
      expect((await ctx.call('snip', {
        scope: 'live',
        operation_id: 'op-945-ready',
        card_key: 'DEMO-945',
        review_cycle_id: rowReady1.review_cycle_id,
        result_version: rowReady1.result_version,
        packet_version: rowReady1.packet_version,
      })).status).toBe(200)
      await ctx.api.intake!.waitForIdle()
      expect(ctx.getClipCalls()).toBe(1)

      // Request Make Snip on DEMO-944 with a blocked clip job (quota hit / queued directly by testing follow-up verdict on foreign comment).
      ctx.store.saveSnipRequest({
        card_key: 'DEMO-944',
        review_cycle_id: pktHide.review_cycle_id,
        result_version: rowHide1.result_version!,
        packet_version: pktHide.packet_version,
        operation_id: 'op-944-prep',
        requested_at: '2026-12-27T08:10:00Z',
        state: 'preparing',
      })

      hideSecondLook = true
      pktHide.comment_marks = [{ id: 'c-944-bad', at: '2026-12-27T08:15:00Z', hash: 'h-944-bad' }]
      pktReady.comment_marks = [{ id: 'c-945-new', at: '2026-12-27T08:15:00Z', hash: 'h-945-new' }]

      await ctx.call('queue?scope=live&wait=1')
      await ctx.api.intake!.waitForIdle()

      // Still 1 clip call total (neither DEMO-944 nor DEMO-945 made a clip on V2).
      expect(ctx.getClipCalls()).toBe(1)

      const q2 = tinsnipsQueueOkSchema.parse((await ctx.call('queue?scope=live&wait=1')).json).data
      expect(q2.cards.find(c => c.card_key === 'DEMO-944')).toBeUndefined()
      expect(q2.cards.find(c => c.card_key === 'DEMO-945')).toMatchObject({
        bucket: 'needs_input',
        eligible: false,
        snip_state: null,
        has_clip: false,
      })
    } finally {
      await ctx.stop(true)
    }
  }, 20_000)
})
