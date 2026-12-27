import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TINSNIPS_API_FIXTURE_V1 as fixture } from '../../../shared/tinsnipsApi.fixture'
import {
  tinsnipsCardOkSchema,
  tinsnipsOperationOkSchema,
  tinsnipsQueueOkSchema,
  tinsnipsSelectionOkSchema,
  tinsnipsSnipOkSchema,
} from '../../../shared/tinsnipsApi'
import { TinsnipsApi } from '../api'
import { IsolatedSource } from '../isolated'
import { intakeVersionKey, TinsnipsStore } from '../store'
import { log } from '../../logger'

const keys = ['DEMO-701', 'DEMO-702', 'DEMO-703'] as const

function topicPackets() {
  return keys.map((key, index) => {
    const packet = structuredClone(fixture.cards[1]!.packet)
    packet.card_key = key
    packet.card_title = `Sample item ${index + 1}`
    packet.review_cycle_id = `cycle-${key}`
    packet.packet_version = `pkt-${key}-v1`
    packet.comment_marks = []
    packet.coverage_notes = { comments_complete: true, attachments_status: 'available' }
    packet.recommendation.remaining_question = null
    packet.evidence = packet.evidence.map(ev => ({
      ...ev,
      reported_by: 'inspector:test-model',
      build_revision: packet.build.revision,
      access: { status: 'available', reason: null },
    }))
    packet.findings = packet.plan.map(c => ({
      criterion_id: c.criterion_id,
      state: 'pass',
      basis: 'independent',
      verifier: 'inspector:test-model',
      checked_at: '2026-12-24T00:00:00Z',
      evidence_ids: [packet.evidence[0]!.evidence_id],
      note: 'Verified.',
    }))
    return packet
  })
}

function seedConfirmedTopic(store: TinsnipsStore, packet: ReturnType<typeof topicPackets>[number], topic = 'Checkout') {
  const verdict = {
    schema: 'tinstar.inspector-verdict.v1',
    card_key: packet.card_key,
    review_cycle_id: packet.review_cycle_id,
    packet_version: packet.packet_version,
    logged_at: fixture.cards[1]!.verdict!.logged_at,
    comments_read: packet.comment_marks,
    plan: packet.plan,
    findings: packet.findings,
    recommendation: {
      ...fixture.cards[1]!.verdict!.recommendation,
      action: 'accept' as const,
      destination: 'Done' as const,
      eligible: true,
      blockers: [],
      remaining_question: null,
      unmet_criterion_ids: [],
      intent: `${packet.card_title} line`,
    },
    short_reason: 'Verified.',
    topic,
    line: `${packet.card_title} line`,
    card_kind: 'simple' as const,
  }
  store.completeIntakeResult({
    versionKey: intakeVersionKey(packet),
    packet,
    verdict,
    secondLook: {
      card_key: packet.card_key,
      review_cycle_id: packet.review_cycle_id,
      packet_version: packet.packet_version,
      verdict_logged_at: verdict.logged_at,
      model: 'test-model',
      sandbox: 'read-only',
      checked_at: verdict.logged_at,
      tokens: { input: 1, output: 1, cached: 0, total: 2 },
      criteria: packet.plan.map(c => ({ criterion_id: c.criterion_id, confirmed: true, note: 'Verified.' })),
      line_supported: true,
      line_concern: null,
      concerns: [],
      summary: 'Verified.',
    },
    inspectorTokens: null,
    nowIso: verdict.logged_at,
  })
}

async function setupServer(packets = topicPackets(), { seedTopics = true }: { seedTopics?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'tinsnips-partg-'))
  await writeFile(join(root, 'config.json'), JSON.stringify({ ask: { ownerLogins: ['demo'], bridgeToken: 'x'.repeat(32) } }))
  const live = new TinsnipsStore(join(root, 'live.sqlite'))
  const store = new TinsnipsStore(join(root, 'isolated.sqlite'))
  const source = new IsolatedSource(root, store, packets)
  if (seedTopics) {
    for (const packet of packets) seedConfirmedTopic(store, packet)
  }
  const other = new IsolatedSource(join(root, 'control'), live, packets)
  const api = new TinsnipsApi(
    {
      kind: 'live',
      label: null,
      jiraTarget: other.jiraTarget,
      listReviewCards: () => other.listReviewCards(),
      readPacket: target => other.readPacket(target),
    },
    source,
    live,
    root,
    store,
  )
  const server = createServer((req, res) => void api.handle(req, res))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/tinsnips/`
  const post = async (route: string, body?: unknown) => {
    const response = await fetch(base + route, {
      method: body ? 'POST' : 'GET',
      body: body ? JSON.stringify(body) : undefined,
      headers: { 'Tailscale-User-Login': 'demo', 'X-Tinstar-UI': '1', 'Content-Type': 'application/json' },
    })
    return { status: response.status, json: await response.json() }
  }
  const queue = async () => tinsnipsQueueOkSchema.parse((await post('queue?scope=isolated&wait=1')).json).data
  const close = async () => {
    server.closeAllConnections()
    server.close()
    store.close()
    live.close()
    await rm(root, { recursive: true, force: true })
  }
  return { post, queue, source, store, packets, close }
}

function selectTopicBody(q: Awaited<ReturnType<typeof tinsnipsQueueOkSchema.parse>>['data'], cardKeys: string[], opId: string) {
  const cards = q.topics!.flatMap(group => group.cards).filter(card => cardKeys.includes(card.card_key))
  return {
    operation_id: opId,
    scope: 'isolated',
    snapshot_id: q.snapshot_id,
    purpose: 'topic',
    items: cards.map(card => ({
      card_key: card.card_key,
      packet_version: card.packet_version,
      text_version: card.text_version,
      comment_marks: card.comment_marks,
      result_version: card.result_version,
      verdict_at: card.verdict_at ?? null,
      question: card.owner_question ?? null,
    })),
    filter: { purpose: 'topic' },
  }
}

describe('Part G server refusal classification and retry-once read', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('retries once when card list is incomplete after sibling accepts, refuses as unread if still short, logs check, and saves once on Retry', async () => {
    const ctx = await setupServer()
    try {
      const warnSpy = vi.spyOn(log, 'warn')
      const q1 = await ctx.queue()
      const sel1 = tinsnipsSelectionOkSchema.parse((await ctx.post('selection', selectTopicBody(q1, ['DEMO-701', 'DEMO-702'], 'sel-sib'))).json).data
      const apr1 = tinsnipsOperationOkSchema.parse((await ctx.post('approve', { operation_id: 'apr-sib', selection_id: sel1.selection_id, confirmed: true })).json).data
      expect(apr1.items.map(i => i.result)).toEqual(['accepted', 'accepted'])
      expect(ctx.source.writes).toEqual(['DEMO-701', 'DEMO-702'])

      const q2 = await ctx.queue()
      const sel2 = tinsnipsSelectionOkSchema.parse((await ctx.post('selection', selectTopicBody(q2, ['DEMO-703'], 'sel-third'))).json).data

      // Short incomplete list after the 2 sibling accepts: resolveCard misses it and listReviewCards returns incomplete twice.
      const realList = ctx.source.listReviewCards.bind(ctx.source)
      const realResolve = ctx.source.resolveCard?.bind(ctx.source)
      let listCalls = 0
      vi.spyOn(ctx.source, 'resolveCard').mockImplementation(async key => {
        if (key === 'DEMO-703' && listCalls < 2) return null
        return realResolve ? realResolve(key) : null
      })
      vi.spyOn(ctx.source, 'listReviewCards').mockImplementation(async () => {
        listCalls++
        const listed = await realList()
        return listCalls <= 1
          ? { targets: listed.targets.filter(t => t.key !== 'DEMO-703'), complete: false, expected: 1, reason: 'Short answer' }
          : listed
      })

      const apr2 = tinsnipsOperationOkSchema.parse((await ctx.post('approve', { operation_id: 'apr-third', selection_id: sel2.selection_id, confirmed: true })).json).data
      expect(apr2.items[0]).toMatchObject({
        card_key: 'DEMO-703',
        result: 'skipped',
        reason: 'The card could not be read. It stays on the list.',
      })
      expect(apr2.items[0]?.reason).not.toContain('changed')
      expect(listCalls).toBe(1)
      expect(warnSpy.mock.calls.flat().join('\n')).toMatch(/Refused DEMO-703: list_incomplete/)
      expect(ctx.source.writes).toEqual(['DEMO-701', 'DEMO-702'])

      // Retry succeeds and writes DEMO-703 once cleanly.
      const qRetry = await ctx.queue()
      const selRetry = tinsnipsSelectionOkSchema.parse((await ctx.post('selection', selectTopicBody(qRetry, ['DEMO-703'], 'sel-third-retry'))).json).data
      const aprRetry = tinsnipsOperationOkSchema.parse((await ctx.post('approve', { operation_id: 'apr-third-retry', selection_id: selRetry.selection_id, confirmed: true })).json).data
      expect(aprRetry.items[0]).toMatchObject({ card_key: 'DEMO-703', result: 'accepted' })
      expect(ctx.source.writes).toEqual(['DEMO-701', 'DEMO-702', 'DEMO-703'])
    } finally {
      await ctx.close()
    }
  })

  it('refuses a topic selection with an unread snapshot row (packet_version: null) as unread (403), then Retry saves once', async () => {
    const ctx = await setupServer()
    try {
      const warnSpy = vi.spyOn(log, 'warn')
      const q1 = await ctx.queue()
      const selFirst = selectTopicBody(q1, ['DEMO-703'], 'sel-pre')

      // Simulate snapshot saved right after sibling accepts where DEMO-703 row is unread (packet_version: null).
      const degradedSnapshot = structuredClone(q1)
      degradedSnapshot.snapshot_id = 'snap-null-row'
      const row703 = degradedSnapshot.cards.find(c => c.card_key === 'DEMO-703')!
      row703.packet_version = null
      row703.read_status = 'failed'
      ctx.store.saveSnapshot('snap-null-row', 'isolated', degradedSnapshot)

      const selUnready = await ctx.post('selection', { ...selFirst, snapshot_id: 'snap-null-row', operation_id: 'sel-unready' })
      expect(selUnready.status).toBe(403)
      expect(JSON.stringify(selUnready.json)).toContain('The card could not be read.')
      expect(JSON.stringify(selUnready.json)).not.toContain('changed')
      expect(warnSpy.mock.calls.flat().join('\n')).toMatch(/Refused DEMO-703: snapshot_row_unread/)
      expect(ctx.source.writes).toEqual([])

      // Retry reloads the queue to get a ready snapshot and saves DEMO-703 once.
      const qRetry = await ctx.queue()
      const selRecover = await ctx.post('selection', selectTopicBody(qRetry, ['DEMO-703'], 'sel-recover'))
      expect(selRecover.status).toBe(200)
      const selData = tinsnipsSelectionOkSchema.parse(selRecover.json).data
      const apr = tinsnipsOperationOkSchema.parse((await ctx.post('approve', { operation_id: 'apr-recover', selection_id: selData.selection_id, confirmed: true })).json).data
      expect(apr.items[0]).toMatchObject({ card_key: 'DEMO-703', result: 'accepted' })
      expect(ctx.source.writes).toEqual(['DEMO-703'])
    } finally {
      await ctx.close()
    }
  })

  it.each([
    ['unreadable notes', 'attachments_unavailable', (p: ReturnType<typeof topicPackets>[number], fail: boolean) => {
      p.coverage_notes = { comments_complete: true, attachments_status: fail ? 'unavailable' : 'available' }
    }],
    ['unreadable build', 'build_revision_missing', (p: ReturnType<typeof topicPackets>[number], fail: boolean) => {
      p.build = { ...p.build, revision: fail ? '' : 'rev-202' }
    }],
  ])('retries once when %s, refuses as unread (never changed) with log, then Retry saves once', async (_label, expectedCheck, toggle) => {
    const ctx = await setupServer()
    try {
      const warnSpy = vi.spyOn(log, 'warn')
      const q = await ctx.queue()
      const sel = tinsnipsSelectionOkSchema.parse((await ctx.post('selection', selectTopicBody(q, ['DEMO-703'], 'sel-incomplete'))).json).data

      toggle(ctx.packets[2]!, true)
      const apr = tinsnipsOperationOkSchema.parse((await ctx.post('approve', { operation_id: 'apr-incomplete', selection_id: sel.selection_id, confirmed: true })).json).data
      expect(apr.items[0]).toMatchObject({
        card_key: 'DEMO-703',
        result: 'skipped',
        reason: 'The card could not be read. It stays on the list.',
      })
      expect(warnSpy.mock.calls.flat().join('\n')).toMatch(new RegExp(`Refused DEMO-703: ${expectedCheck}`))
      expect(ctx.source.writes).toEqual([])

      // Succeeds when source reads cleanly on Retry.
      toggle(ctx.packets[2]!, false)
      const q2 = await ctx.queue()
      const sel2 = tinsnipsSelectionOkSchema.parse((await ctx.post('selection', selectTopicBody(q2, ['DEMO-703'], 'sel-incomplete-retry'))).json).data
      const apr2 = tinsnipsOperationOkSchema.parse((await ctx.post('approve', { operation_id: 'apr-incomplete-retry', selection_id: sel2.selection_id, confirmed: true })).json).data
      expect(apr2.items[0]).toMatchObject({ card_key: 'DEMO-703', result: 'accepted' })
      expect(ctx.source.writes).toEqual(['DEMO-703'])
    } finally {
      await ctx.close()
    }
  })

  it('reads once more and accepts immediately when transient incomplete read clears on the second read', async () => {
    const ctx = await setupServer()
    try {
      const q = await ctx.queue()
      const sel = tinsnipsSelectionOkSchema.parse((await ctx.post('selection', selectTopicBody(q, ['DEMO-703'], 'sel-flaky'))).json).data
      const realRead = ctx.source.readPacket.bind(ctx.source)
      let reads = 0
      vi.spyOn(ctx.source, 'readPacket').mockImplementation(async target => {
        const pkt = await realRead(target)
        reads++
        if (target.key === 'DEMO-703' && reads === 1) {
          return { ...pkt, coverage_notes: { comments_complete: false, attachments_status: 'available' } }
        }
        return pkt
      })

      const apr = tinsnipsOperationOkSchema.parse((await ctx.post('approve', { operation_id: 'apr-flaky', selection_id: sel.selection_id, confirmed: true })).json).data
      expect(apr.items[0]).toMatchObject({ card_key: 'DEMO-703', result: 'accepted' })
      // 2 reads on the pre-move check (1 incomplete + 1 retry) + 1 read inside transition check = 3 reads.
      expect(reads).toBe(3)
      expect(ctx.source.writes).toEqual(['DEMO-703'])
    } finally {
      await ctx.close()
    }
  })

  it('still refuses by name when a fresh complete read shows a real text or status change', async () => {
    const ctx = await setupServer()
    try {
      const warnSpy = vi.spyOn(log, 'warn')
      const q = await ctx.queue()
      const sel = tinsnipsSelectionOkSchema.parse((await ctx.post('selection', selectTopicBody(q, ['DEMO-703'], 'sel-real-change'))).json).data

      ctx.packets[2]!.card_title = 'Updated title after selection'
      const apr = tinsnipsOperationOkSchema.parse((await ctx.post('approve', { operation_id: 'apr-real-change', selection_id: sel.selection_id, confirmed: true })).json).data
      expect(apr.items[0]).toMatchObject({
        card_key: 'DEMO-703',
        result: 'skipped',
        reason: 'The card changed. It stays on the list.',
      })
      expect(warnSpy.mock.calls.flat().join('\n')).toMatch(/Refused DEMO-703: text_version_changed/)
      expect(ctx.source.writes).toEqual([])
    } finally {
      await ctx.close()
    }
  })

  it('single accept still accepts a card with incomplete comment history or unavailable attachments as before G', async () => {
    const packet = structuredClone(fixture.cards.find(c => c.packet.card_key === 'DEMO-202')!.packet)
    const verdict = structuredClone(fixture.cards.find(c => c.packet.card_key === 'DEMO-202')!.verdict!)
    packet.coverage_notes = { comments_complete: false, comments_reason: 'Comment pagination cap reached', attachments_status: 'available' }
    const ctx = await setupServer([packet], { seedTopics: false })
    try {
      ctx.store.saveVerdict(packet.card_key, verdict)
      const q = await ctx.queue()
      const row = q.cards.find(c => c.card_key === packet.card_key)!
      const selRes = await ctx.post('selection', {
        operation_id: 'sel-single-long-comments',
        scope: 'isolated',
        snapshot_id: q.snapshot_id,
        purpose: 'single',
        items: [{
          card_key: row.card_key,
          packet_version: row.packet_version,
          result_version: row.result_version,
          text_version: row.text_version,
          comment_marks: row.comment_marks,
          verdict_at: row.verdict_at,
          question: row.owner_question,
        }],
        filter: null,
      })
      expect(selRes.status).toBe(200)
      const selData = tinsnipsSelectionOkSchema.parse(selRes.json).data

      // Also simulate comments_complete: false without truncation reason and attachments_status: unavailable during approve check.
      ctx.packets[0]!.coverage_notes = { comments_complete: false, attachments_status: 'unavailable' }
      const aprRes = await ctx.post('approve', {
        operation_id: 'apr-single-long-comments',
        selection_id: selData.selection_id,
        confirmed: true,
      })
      expect(aprRes.status).toBe(200)
      const aprData = tinsnipsOperationOkSchema.parse(aprRes.json).data
      expect(aprData.items[0]).toMatchObject({ card_key: 'DEMO-202', result: 'accepted' })
      expect(ctx.source.writes).toEqual(['DEMO-202'])
    } finally {
      await ctx.close()
    }
  })

  it('allows Send Back and single Accept for a topic card with a requested Snip, while topic selection and topic approval still leave it out', async () => {
    const ctx = await setupServer()
    try {
      const warnSpy = vi.spyOn(log, 'warn')
      const qBefore = await ctx.queue()
      const topicCards = qBefore.topics!.flatMap(g => g.cards)
      const topicRow702 = topicCards.find(c => c.card_key === 'DEMO-702')!
      const topicRow703 = topicCards.find(c => c.card_key === 'DEMO-703')!
      const staleSelection = tinsnipsSelectionOkSchema.parse(
        (await ctx.post('selection', selectTopicBody(qBefore, ['DEMO-703'], 'sel-topic-pre-snip'))).json,
      ).data

      // Request Make Snip on DEMO-702 (no verdict) and DEMO-703 (with verdict + ready clip).
      for (const [opId, card] of [['snip-702', topicRow702], ['snip-703', topicRow703]] as const) {
        const snipRes = await ctx.post('snip', {
          scope: 'isolated',
          operation_id: opId,
          card_key: card.card_key,
          review_cycle_id: card.review_cycle_id,
          result_version: card.result_version,
          packet_version: card.packet_version,
        })
        expect(snipRes.status).toBe(200)
      }
      const clipChapter = structuredClone(fixture.cards.find(c => c.packet.card_key === 'DEMO-202')!.chapters[0]!)
      ctx.store.saveChapter('DEMO-703', clipChapter.chapter_id, ctx.packets[2]!.packet_version, {
        ...clipChapter,
        current: true,
        media_url: '/api/tinsnips/media/DEMO-703/clip?scope=isolated',
      })

      // (c1) Old topic approval captured before the Snip request is still refused in checkApproval('topic').
      const aprPreSnip = tinsnipsOperationOkSchema.parse(
        (await ctx.post('approve', { operation_id: 'apr-topic-pre-snip', selection_id: staleSelection.selection_id, confirmed: true })).json,
      ).data
      expect(aprPreSnip.items[0]).toMatchObject({
        card_key: 'DEMO-703',
        result: 'skipped',
        reason: 'DEMO-703: A Snip was requested for this card.',
      })
      expect(warnSpy.mock.calls.flat().join('\n')).toMatch(/Refused DEMO-703: snip_requested/)

      // (c2) New queue moves DEMO-702 and DEMO-703 out of topics; topic selection also refuses them.
      const qAfter = await ctx.queue()
      expect(qAfter.topics!.flatMap(g => g.cards.map(c => c.card_key))).toEqual(['DEMO-701'])
      const row702 = qAfter.cards.find(c => c.card_key === 'DEMO-702')!
      const row703 = qAfter.cards.find(c => c.card_key === 'DEMO-703')!
      expect(row703.snip_state).toBe('ready')
      expect(row703.bucket).toBe('needs_input')
      const selTopicAfter = tinsnipsSelectionOkSchema.parse(
        (await ctx.post('selection', {
          operation_id: 'sel-topic-post-snip',
          scope: 'isolated',
          snapshot_id: qAfter.snapshot_id,
          purpose: 'topic',
          items: [{
            card_key: 'DEMO-703',
            packet_version: topicRow703.packet_version,
            text_version: topicRow703.text_version,
            comment_marks: topicRow703.comment_marks,
            result_version: topicRow703.result_version,
            verdict_at: topicRow703.verdict_at,
            question: null,
          }],
          filter: { purpose: 'topic' },
        })).json,
      ).data
      expect(selTopicAfter.items).toEqual([])
      expect(selTopicAfter.refused?.[0]?.reason).toBe('DEMO-703: A Snip was requested for this card.')

      // (a) Send Back with a written reason works on DEMO-702 despite the Snip request.
      const skipRes = await ctx.post('skip', {
        scope: 'isolated',
        operation_id: 'sendback-702',
        card_key: 'DEMO-702',
        path: 'request_changes',
        reason: 'Missing timer proof on screen.',
        review_cycle_id: row702.review_cycle_id,
        packet_version: row702.packet_version,
        text_version: row702.text_version,
        result_version: row702.result_version,
        comment_marks: row702.comment_marks,
        verdict_at: row702.verdict_at,
      })
      expect(skipRes.status).toBe(200)
      const skipData = tinsnipsOperationOkSchema.parse(skipRes.json).data
      expect(skipData.skip).toMatchObject({ result: 'skipped', reason: 'Missing timer proof on screen.' })
      expect(ctx.source.writes).toEqual(['DEMO-702'])
      expect(JSON.stringify(await ctx.source.jiraTarget.allNotes(String(row702.target_id)))).toContain('Missing timer proof on screen.')

      // (b) Single Accept saves DEMO-703 once despite the Snip request.
      const selSingle = await ctx.post('selection', {
        operation_id: 'sel-single-snip-703',
        scope: 'isolated',
        snapshot_id: qAfter.snapshot_id,
        purpose: 'single',
        items: [{
          card_key: row703.card_key,
          packet_version: row703.packet_version,
          result_version: row703.result_version,
          text_version: row703.text_version,
          comment_marks: row703.comment_marks,
          verdict_at: row703.verdict_at,
          question: row703.owner_question,
        }],
        filter: null,
      })
      expect(selSingle.status).toBe(200)
      const selSingleData = tinsnipsSelectionOkSchema.parse(selSingle.json).data
      const aprSingle = tinsnipsOperationOkSchema.parse(
        (await ctx.post('approve', { operation_id: 'apr-single-snip-703', selection_id: selSingleData.selection_id, confirmed: true })).json,
      ).data
      expect(aprSingle.items[0]).toMatchObject({ card_key: 'DEMO-703', result: 'accepted' })
      expect(ctx.source.writes).toEqual(['DEMO-702', 'DEMO-703'])
    } finally {
      await ctx.close()
    }
  })

  it('treats an outdated Snip on a card with a current intake check as a written review, keeps batches out, refuses stale checks, and lets Accept or new Make Snip run', async () => {
    const packet = structuredClone(fixture.cards.find(c => c.packet.card_key === 'DEMO-202')!.packet)
    const verdictV1 = structuredClone(fixture.cards.find(c => c.packet.card_key === 'DEMO-202')!.verdict!)
    const baseChapter = structuredClone(fixture.cards.find(c => c.packet.card_key === 'DEMO-202')!.chapters[0]!)
    packet.card_key = 'DEMO-704'
    packet.review_cycle_id = 'rc-704'
    packet.packet_version = 'pkt-704-1'
    verdictV1.card_key = 'DEMO-704'
    verdictV1.review_cycle_id = 'rc-704'
    verdictV1.packet_version = 'pkt-704-1'
    verdictV1.recommendation = { ...verdictV1.recommendation, action: 'accept', destination: 'Done', eligible: true }
    Object.assign(verdictV1, { topic: 'Checkout', line: 'Written result summary for DEMO-704.' })

    const ctx = await setupServer([packet], { seedTopics: false })
    try {
      const makeSecondLook = (pkt: typeof packet, v: typeof verdictV1) => ({
        card_key: pkt.card_key,
        review_cycle_id: pkt.review_cycle_id,
        packet_version: pkt.packet_version,
        verdict_logged_at: v.logged_at,
        model: 'test-model',
        sandbox: 'read-only' as const,
        checked_at: v.logged_at,
        tokens: { input: 1, output: 1, cached: 0, total: 2 },
        criteria: pkt.plan.map(c => ({ criterion_id: c.criterion_id, confirmed: true, note: 'Verified.' })),
        line_supported: true,
        line_concern: null,
        concerns: [],
        summary: 'Verified.',
      })
      ctx.store.completeIntakeResult({
        versionKey: 'vk-704-1',
        packet,
        verdict: verdictV1,
        secondLook: makeSecondLook(packet, verdictV1),
        inspectorTokens: null,
        nowIso: '2026-12-27T01:00:00Z',
      })

      // Request Make Snip on v1 and save a clip chapter + fallback for pkt-704-1.
      const qV1 = await ctx.queue()
      const rowV1 = qV1.cards.find(c => c.card_key === 'DEMO-704')!
      const snipV1 = tinsnipsSnipOkSchema.parse(
        (await ctx.post('snip', {
          scope: 'isolated',
          operation_id: 'snip-704-v1',
          card_key: 'DEMO-704',
          review_cycle_id: 'rc-704',
          result_version: rowV1.result_version,
          packet_version: 'pkt-704-1',
        })).json,
      ).data
      expect(snipV1.state).toBe('preparing')
      ctx.store.saveChapter('DEMO-704', baseChapter.chapter_id, 'pkt-704-1', {
        ...baseChapter,
        packet_version: 'pkt-704-1',
        current: true,
        media_url: '/api/tinsnips/media/DEMO-704/clip?scope=isolated',
      })

      // Card edits to pkt-704-2 WITHOUT a new intake check yet -> stale check result, not acceptable.
      packet.packet_version = 'pkt-704-2'
      packet.card_title = 'Updated DEMO-704 title'
      const qStale = await ctx.queue()
      const rowStale = qStale.cards.find(c => c.card_key === 'DEMO-704')!
      expect(rowStale.destination).toBeNull()
      const selStaleSingle = await ctx.post('selection', {
        operation_id: 'sel-stale-704',
        scope: 'isolated',
        snapshot_id: qStale.snapshot_id,
        purpose: 'single',
        items: [{
          card_key: 'DEMO-704',
          packet_version: rowStale.packet_version,
          result_version: rowStale.result_version,
          text_version: rowStale.text_version,
          comment_marks: rowStale.comment_marks,
          verdict_at: rowStale.verdict_at,
          question: rowStale.owner_question,
        }],
        filter: null,
      })
      expect(selStaleSingle.status).toBe(409)

      // Intake checks pkt-704-2 so the check result IS current while the v1 clip stays out of date.
      const verdictV2 = {
        ...structuredClone(verdictV1),
        packet_version: 'pkt-704-2',
        logged_at: '2026-12-27T02:00:00Z',
        recommendation: { ...verdictV1.recommendation, action: 'accept' as const, destination: 'Done' as const, eligible: true, intent: 'Current check intent.' },
      }
      ctx.store.completeIntakeResult({
        versionKey: 'vk-704-2',
        packet,
        verdict: verdictV2,
        secondLook: makeSecondLook(packet, verdictV2),
        inspectorTokens: null,
        nowIso: '2026-12-27T02:00:00Z',
      })

      const qV2 = await ctx.queue()
      const rowV2 = qV2.cards.find(c => c.card_key === 'DEMO-704')!
      expect(rowV2).toMatchObject({
        bucket: 'needs_input',
        eligible: false,
        snip_state: null,
        has_clip: false,
        fallback_line: null,
        topic: null,
        destination: 'Done',
      })

      const cardV2 = tinsnipsCardOkSchema.parse((await ctx.post('card/DEMO-704?scope=isolated')).json).data
      expect(cardV2).toMatchObject({
        bucket: 'needs_input',
        verdict_currency: 'current',
        snip_state: null,
        destination: 'Done',
        chapters: [],
      })

      // Batch selection still leaves DEMO-704 out by name.
      const batchAttempt = await ctx.post('selection', {
        operation_id: 'sel-batch-704-v2',
        scope: 'isolated',
        snapshot_id: qV2.snapshot_id,
        purpose: 'batch',
        items: [{
          card_key: 'DEMO-704',
          packet_version: rowV2.packet_version,
          result_version: rowV2.result_version,
          text_version: rowV2.text_version,
          comment_marks: rowV2.comment_marks,
          verdict_at: rowV2.verdict_at,
          question: rowV2.owner_question,
        }],
        filter: { filter: 'recommended' },
      })
      expect(batchAttempt.status).toBe(409)
      expect(JSON.stringify(batchAttempt.json)).toContain('DEMO-704')

      // Fresh Make Snip for v2 starts a new preparing request cleanly; then Single Accept still saves once if accepted.
      const snipV2 = tinsnipsSnipOkSchema.parse(
        (await ctx.post('snip', {
          scope: 'isolated',
          operation_id: 'snip-704-v2',
          card_key: 'DEMO-704',
          review_cycle_id: 'rc-704',
          result_version: rowV2.result_version,
          packet_version: 'pkt-704-2',
        })).json,
      ).data
      expect(snipV2.state).toBe('preparing')

      // Single Accept on the current written review (before or after stale clip) saves once cleanly.
      // Clear v2 preparing state so we also verify single accept on the pre-snip Individual state.
      ctx.store.closeSnipRequest('DEMO-704', 'rc-704')
      const selSingleV2 = tinsnipsSelectionOkSchema.parse(
        (await ctx.post('selection', {
          operation_id: 'sel-single-704-v2',
          scope: 'isolated',
          snapshot_id: qV2.snapshot_id,
          purpose: 'single',
          items: [{
            card_key: 'DEMO-704',
            packet_version: rowV2.packet_version,
            result_version: rowV2.result_version,
            text_version: rowV2.text_version,
            comment_marks: rowV2.comment_marks,
            verdict_at: rowV2.verdict_at,
            question: rowV2.owner_question,
          }],
          filter: null,
        })).json,
      ).data
      const aprSingleV2 = tinsnipsOperationOkSchema.parse(
        (await ctx.post('approve', {
          operation_id: 'apr-single-704-v2',
          selection_id: selSingleV2.selection_id,
          confirmed: true,
        })).json,
      ).data
      expect(aprSingleV2.items[0]).toMatchObject({ card_key: 'DEMO-704', result: 'accepted' })
      expect(ctx.source.writes).toEqual(['DEMO-704'])
    } finally {
      await ctx.close()
    }
  })
})
