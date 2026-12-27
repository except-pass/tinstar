import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TINSNIPS_API_FIXTURE_V1 as fixture } from '../../../shared/tinsnipsApi.fixture'
import {
  tinsnipsOperationOkSchema,
  tinsnipsQueueOkSchema,
  tinsnipsSelectionOkSchema,
} from '../../../shared/tinsnipsApi'
import { TinsnipsApi } from '../api'
import { IsolatedSource } from '../isolated'
import { TinsnipsStore } from '../store'
import { type TopicEntry } from '../topics'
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
    return packet
  })
}

function topicEntries(packets: ReturnType<typeof topicPackets>): Record<string, TopicEntry> {
  return Object.fromEntries(packets.map(packet => [packet.card_key, {
    topic: 'Checkout',
    line: `${packet.card_title} line`,
    destination: 'Done' as const,
    text_version: packet.card_title,
    comment_marks: [],
  }]))
}

async function setupServer(packets = topicPackets()) {
  const root = await mkdtemp(join(tmpdir(), 'tinsnips-partg-'))
  await writeFile(join(root, 'config.json'), JSON.stringify({ ask: { ownerLogins: ['demo'], bridgeToken: 'x'.repeat(32) } }))
  const live = new TinsnipsStore(join(root, 'live.sqlite'))
  const store = new TinsnipsStore(join(root, 'isolated.sqlite'))
  const source = new IsolatedSource(root, store, packets)
  source.sampleTopics = topicEntries(packets)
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
      p.build = { ...p.build, revision: fail ? '' : 'rev-restored' }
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
    const ctx = await setupServer([packet])
    try {
      ctx.source.sampleTopics = {}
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
})
