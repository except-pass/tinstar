import { records } from '../dataset'
import { sha } from '../corpus'
import { snipVersionId } from '../../../shared/snipVersion'
import { createServer } from 'node:http'
import { mkdirSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ReviewPacket, ReviewerVerdictRef } from '../../../shared/reviewPacket'
import {
  tinsnipsCardOkSchema,
  tinsnipsErrorSchema,
  tinsnipsOperationOkSchema,
  tinsnipsPlaceOkSchema,
  tinsnipsPlaceRequestSchema,
  tinsnipsQueueOkSchema,
  tinsnipsSelectionOkSchema,
  tinsnipsSnipOkSchema,
} from '../../../shared/tinsnipsApi'
import { installToken } from '../../reconciliation/mcp'
import { log } from '../../logger'
import { TinsnipsApi } from '../api'
import { assembleReviewPacket } from '../../inspector/assemblePacket'
import { JiraCardSource } from '../source'
import { IsolatedSource } from '../isolated'
import { TinsnipsStore } from '../store'
import { mapCardAnswer } from '../../../tinsnips/review/mapAnswer'
import { seedAutomaticResult } from './liveApi'

const tempRoots: string[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  for (const root of tempRoots.splice(0)) {
    await rm(root, { recursive: true, force: true })
  }
})

function makeInventedPacket(overrides: Partial<ReviewPacket> = {}): ReviewPacket {
  return {
    schema: 'tinstar.review-packet.v1',
    card_key: 'DEMO-901',
    card_title: 'Show battery reserve on summary tile',
    review_cycle_id: 'rc-901-1',
    submitted_at: '2026-12-27T10:00:00Z',
    contract_version: null,
    build: { kind: 'app', revision: 'rev-901', url: null },
    packet_version: 'pkt-901-1',
    assembled_at: '2026-12-27T10:05:00Z',
    import_kind: 'live',
    related_cards: [],
    plan: [
      {
        criterion_id: 'AC-01',
        source_kind: 'listed',
        outcome: { given: 'Reserve set', when: 'Open dashboard', expect: 'Reserve percentage shows', fails_if: 'Blank' },
        method: 'independent_check',
        setup: { environment: 'isolated', role: 'tester', data: 'sample', equipment: 'browser', steps: ['Open dashboard'] },
        proof_required: 'Screenshot',
        reviewer: 'inspector:sample',
        owner_reserved: null,
        release_checks: [],
      },
    ],
    evidence: [
      {
        evidence_id: 'ev-1',
        criterion_ids: ['AC-01'],
        role: 'worker',
        environment: 'isolated',
        reported_by: 'worker:sample',
        captured_at: '2026-12-27T10:02:00Z',
        build_revision: 'rev-901',
        source: { kind: 'jira_attachment', id: 'att-1', url: null },
        access: { status: 'available', reason: null },
        media: [{ kind: 'image', url: 'https://example.invalid/shot.png', caption: 'shot.png' }],
      },
    ],
    findings: [
      {
        criterion_id: 'AC-01',
        state: 'pass',
        basis: 'reported',
        verifier: null,
        checked_at: null,
        evidence_ids: ['ev-1'],
        note: 'Looks fine.',
      },
    ],
    recommendation: {
      action: 'gathering',
      destination: null,
      eligible: false,
      blockers: ['Needs independent check.'],
      remaining_question: null,
      intent: 'Gather proof.',
      unmet_criterion_ids: ['AC-01'],
    },
    tin_snip: null,
    owner_choice: null,
    playback_position_s: 0,
    evidence_requests: [],
    comment_marks: [{ id: 'c-1', at: '2026-12-27T09:50:00Z', hash: 'h-1' }],
    coverage_notes: { comments_complete: true, attachments_status: 'available' },
    ...overrides,
  }
}

async function setupPlaceEnv(packets: ReviewPacket[], existingRoot?: string, holds: Record<string, string> = {}) {
  const root = existingRoot ?? await mkdtemp(join(tmpdir(), 'tinsnips-place-'))
  if (!existingRoot) tempRoots.push(root)
  const token = installToken(root)
  const liveStore = new TinsnipsStore(join(root, 'live.sqlite'))
  const isolatedStore = new TinsnipsStore(join(root, 'isolated.sqlite'))
  const liveCards = new IsolatedSource(join(root, 'live'), liveStore, packets)
  if (!existingRoot) {
    await writeFile(join(root, 'config.json'), JSON.stringify({
      ask: { ownerLogins: ['owner'] },
      tinsnips: {
        liveActions: true,
        intake: false,
        owner_devices: ['owner-phone'],
      },
    }))
  }
  const readPackets: string[] = []
  let listCalls = 0
  const api = new TinsnipsApi(
    {
      kind: 'live',
      label: null,
      jiraTarget: liveCards.jiraTarget,
      resolveCard: key => liveCards.resolveCard(key),
      listReviewCards: () => {
        listCalls++
        return liveCards.listReviewCards()
      },
      readPacket: target => {
        readPackets.push(target.key)
        return liveCards.readPacket(target)
      },
      readFacts: target => liveCards.readFacts(target),
      listMedia: (target, packet) => liveCards.listMedia(target, packet),
      readHold: async target => {
        const text = holds[target.key]
        if (text) return { kind: 'blocker', text }
        return liveCards.readHold(target)
      },
    },
    new IsolatedSource(root, isolatedStore, packets),
    liveStore,
    root,
    isolatedStore,
    undefined,
    {
      intake: { reviewsEnabled: false },
      whois: async () => ({ Node: { ComputedName: 'owner-phone', Name: 'owner-phone.ts.net.' } }),
    },
  )
  const server = createServer((req, res) => {
    void api.handle(req, res).then(handled => {
      if (!handled) { res.writeHead(404); res.end() }
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/tinsnips/`

  const close = async () => {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await new Promise<void>(resolve => setImmediate(resolve))
    await api.corpus.settle()
    liveStore.close()
    isolatedStore.close()
  }

  const ownerCall = async (route: string, body?: unknown) => {
    const res = await fetch(base + route, {
      method: body ? 'POST' : 'GET',
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: {
        'Tailscale-User-Login': 'owner',
        'X-Forwarded-For': '100.64.0.1',
        'X-Tinstar-UI': '1',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
    })
    return { status: res.status, json: await res.json() }
  }

  const placeCall = async (body: unknown, opts: { token?: string | null; caller?: string; ownerHeaders?: boolean } = {}) => {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (opts.token !== null) headers.Authorization = `Bearer ${opts.token ?? token}`
    if (opts.caller !== undefined) headers['X-Tinstar-Caller'] = opts.caller
    if (opts.ownerHeaders) {
      headers['Tailscale-User-Login'] = 'owner'
      headers['X-Tinstar-UI'] = '1'
    }
    const res = await fetch(`${base}place`, { method: 'POST', body: JSON.stringify(body), headers })
    return { status: res.status, json: await res.json() }
  }

  return { root, token, liveStore, liveCards, base, api, readPackets, getListCalls: () => listCalls, ownerCall, placeCall, close }
}

describe('TinSnips way in (POST /api/tinsnips/place)', () => {
  it('keeps the waiting count on the displayed list throughout a background refresh', async () => {
    const packet = makeInventedPacket()
    const env = await setupPlaceEnv([packet])
    const queue = async (wait = false) => tinsnipsQueueOkSchema.parse(
      (await env.ownerCall('queue?scope=live' + (wait ? '&wait=1' : ''))).json,
    ).data
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    try {
      expect((await env.placeCall({
        card_key: packet.card_key, read_at: '2026-12-27T10:10:00Z', place: 'bulk', topic: 'Layout',
        line: 'The sample tile fits.', destination: 'Done',
      })).status).toBe(200)
      const initial = await queue(true)
      expect(initial.counts.waiting).toBe(1)
      const list = env.liveCards.listReviewCards.bind(env.liveCards)
      vi.spyOn(env.liveCards, 'listReviewCards').mockImplementationOnce(async () => {
        await held
        return list()
      })
      const starting = await queue()
      const during = await queue()
      const again = await queue()
      expect(during.refreshing).toBe(true)
      expect(again.refreshing).toBe(true)
      release()
      const complete = await queue(true)
      for (const answer of [starting, during, again, complete]) {
        expect(answer.topics?.[0]?.cards.map(card => card.card_key)).toEqual([packet.card_key])
        expect(answer.counts.waiting).toBe(initial.counts.waiting)
      }
    } finally {
      release()
      await env.close()
    }
  })

  it('adds and removes a row while an earlier card is still being read', async () => {
    const first = makeInventedPacket()
    const second = makeInventedPacket({ card_key: 'DEMO-902', packet_version: 'pkt-902', review_cycle_id: 'rc-902' })
    const env = await setupPlaceEnv([first, second])
    const place = (card_key: string) => env.placeCall({
      card_key, read_at: '2026-12-27T10:10:00Z', place: 'bulk', topic: 'Layout',
      line: 'The sample tile fits.', destination: 'Done',
    })
    const queue = async () => tinsnipsQueueOkSchema.parse((await env.ownerCall('queue?scope=live')).json).data
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    try {
      expect((await place(first.card_key)).status).toBe(200)
      const read = env.liveCards.readPacket.bind(env.liveCards)
      vi.spyOn(env.liveCards, 'readPacket').mockImplementation(async target => {
        if (target.key === first.card_key) await held
        return read(target)
      })
      expect((await queue()).cards).toHaveLength(1)
      expect((await place(second.card_key)).status).toBe(200)
      const both = await queue()
      expect(both.cards.map(card => card.card_key)).toEqual([first.card_key, second.card_key])
      expect(both.topics?.[0]?.cards).toHaveLength(2)
      expect((await queue()).topics_reading).toBeUndefined()
      expect((await env.placeCall({ card_key: second.card_key, place: 'off' })).status).toBe(200)
      const remaining = await queue()
      expect(remaining.cards.map(card => card.card_key)).toEqual([first.card_key])
      expect(remaining.topics?.[0]?.cards).toHaveLength(1)
      expect(remaining.coverage.expected).toBe(1)
    } finally {
      release()
      await env.ownerCall('queue?scope=live&wait=1')
      await env.close()
    }
  })

  it('validates shape rules: bulk requires topic and a line and refuses doubt; individual requires asked_for/got/more', () => {
    const withDoubt = tinsnipsPlaceRequestSchema.safeParse({
      card_key: 'DEMO-901',
      read_at: '2026-12-27T10:10:00Z',
      place: 'bulk',
      topic: 'Tiles',
      line: 'Shows reserve on tile.',
      doubt: 'Font looks tight.',
      destination: 'Done',
    })
    expect(withDoubt.success).toBe(false)
    if (!withDoubt.success) expect(withDoubt.error.issues[0]?.message).toMatch(/doubt/i)

    const missingLookingAt = tinsnipsPlaceRequestSchema.safeParse({
      card_key: 'DEMO-901',
      read_at: '2026-12-27T10:10:00Z',
      place: 'individual',
      asked_for: 'Show reserve.',
      got: 'Shows reserve.',
      more: 'Checked shot.png.',
      doubt: null,
      destination: 'Done',
    })
    expect(missingLookingAt.success).toBe(false)

    const bulkWithLookingAt = tinsnipsPlaceRequestSchema.safeParse({
      card_key: 'DEMO-901',
      read_at: '2026-12-27T10:10:00Z',
      place: 'bulk',
      topic: 'Tiles',
      line: 'Shows reserve on tile.',
      looking_at: 'Top corner.',
      doubt: null,
      destination: 'Done',
    })
    expect(bulkWithLookingAt.success).toBe(false)

    const missingMore = tinsnipsPlaceRequestSchema.safeParse({
      card_key: 'DEMO-901',
      read_at: '2026-12-27T10:10:00Z',
      place: 'individual',
      asked_for: 'Show reserve.',
      got: 'Shows reserve.',
      looking_at: 'Summary tile top corner.',
      doubt: null,
      destination: 'Done',
    })
    expect(missingMore.success).toBe(false)

    expect(tinsnipsPlaceRequestSchema.safeParse({ card_key: 'DEMO-901', place: 'off' }).success).toBe(true)
  })

  it('shows individual doubt, removes the card, then places and accepts it with an unreadable private list', async () => {
    const pkt = makeInventedPacket({ card_title: 'TEST CARD Show battery reserve on summary tile' })
    const env = await setupPlaceEnv([pkt])
    try {
      const logSpy = vi.spyOn(log, 'info')
      const placed = await env.placeCall({
        card_key: 'DEMO-901',
        read_at: '2026-12-27T10:10:00Z',
        place: 'individual',
        topic: null,
        line: null,
        asked_for: 'Display the reserve percentage on the summary tile.',
        got: 'Summary tile displays 20% reserve in the top corner.',
        looking_at: 'Screenshot shot.png showing the dashboard summary tile.',
        doubt: 'The percentage label wraps onto two lines on narrow phones.',
        more: 'Checked screenshot shot.png on rev-901.',
        destination: 'Done',
      }, { caller: 'agent-reader' })

      expect(placed.status).toBe(200)
      const placedData = tinsnipsPlaceOkSchema.parse(placed.json).data
      expect(placedData).toMatchObject({ card_key: 'DEMO-901', place: 'individual' })
      expect(env.liveStore.latestIntakeVerdictForCard('DEMO-901')?.model).toBe('agent-reader')
      expect(logSpy).toHaveBeenCalledWith('tinsnips', 'placement', expect.objectContaining({
        card_key: 'DEMO-901',
        place: 'individual',
        caller: 'agent-reader',
      }))

      // Queue (even without wait=1) immediately returns the placed card in Individual
      const q = tinsnipsQueueOkSchema.parse((await env.ownerCall('queue?scope=live')).json).data
      expect(q).toMatchObject({ live_actions_enabled: true, live_actions_notice: null })
      expect(q.cards).toHaveLength(1)
      expect(q.cards[0]).toMatchObject({
        live_action_allowed: true,
        card_key: 'DEMO-901',
        bucket: 'needs_input',
        eligible: false,
        destination: 'Done',
        open_text: 'The percentage label wraps onto two lines on narrow phones.',
        approval_text: null,
      })
      expect(q.counts).toEqual({ waiting: 1, needs_input: 1, recommended: 0, gathering: 0 })

      // Single card endpoint shows owner_note with doubt and open_text without duplicating approval_text
      const cardRes = tinsnipsCardOkSchema.parse((await env.ownerCall('card/DEMO-901?scope=live')).json).data
      expect(cardRes).toMatchObject({
        live_actions_enabled: true,
        bucket: 'needs_input',
        destination: 'Done',
        open_text: 'The percentage label wraps onto two lines on narrow phones.',
        approval_text: null,
        owner_note: {
          asked_for: 'Display the reserve percentage on the summary tile.',
          got: 'Summary tile displays 20% reserve in the top corner.',
          looking_at: 'Screenshot shot.png showing the dashboard summary tile.',
          not_perfect: 'The percentage label wraps onto two lines on narrow phones.',
          question: 'Accept this?',
          more: 'Checked screenshot shot.png on rev-901.',
        },
      })

      // Placing accepts nothing
      expect(env.liveCards.writes).toEqual([])

      // Test `off` removes placement immediately before accepting
      const removed = await env.placeCall({ card_key: 'DEMO-901', place: 'off' }, { caller: 'agent-reader' })
      expect(removed.status).toBe(200)
      expect(tinsnipsPlaceOkSchema.parse(removed.json).data.place).toBe('off')
      expect(logSpy).toHaveBeenCalledWith('tinsnips', 'placement', expect.objectContaining({
        card_key: 'DEMO-901',
        place: 'off',
        caller: 'agent-reader',
      }))

      const qAfterOff = tinsnipsQueueOkSchema.parse((await env.ownerCall('queue?scope=live')).json).data
      expect(qAfterOff.cards).toEqual([])
      expect(qAfterOff.live_actions_enabled).toBe(true)
      const refused = await env.ownerCall('skip', {
        operation_id: 'skip-after-off', scope: 'live', path: 'later', card_key: pkt.card_key,
        review_cycle_id: pkt.review_cycle_id, packet_version: pkt.packet_version, result_version: q.cards[0]!.result_version,
      })
      expect(refused.status).toBe(403)
      expect(env.liveCards.writes).toEqual([])
      expect(qAfterOff.counts).toEqual({ waiting: 0, needs_input: 0, recommended: 0, gathering: 0 })

      vi.stubEnv('TINSTAR_CONFIG_HOME', env.root)
      const list = join(env.root, 'tinsnips', 'private-words.txt')
      mkdirSync(list, { recursive: true })
      const rePlaced = await env.placeCall({
        card_key: 'DEMO-901',
        read_at: '2026-12-27T10:10:00Z',
        place: 'individual',
        asked_for: 'Display the reserve percentage on the summary tile.',
        got: 'Summary tile displays 20% reserve in the top corner.',
        looking_at: 'Screenshot shot.png showing the dashboard summary tile.',
        doubt: 'The percentage label wraps onto two lines on narrow phones.',
        more: 'Checked screenshot shot.png on rev-901.',
        destination: 'Waiting for Prod Release',
      }, { caller: 'agent-reader' })
      expect(rePlaced.status).toBe(200)

      const q2 = tinsnipsQueueOkSchema.parse((await env.ownerCall('queue?scope=live')).json).data
      const row = q2.cards[0]!
      const selRes = tinsnipsSelectionOkSchema.parse((await env.ownerCall('selection', {
        operation_id: 'sel-ind-1',
        scope: 'live',
        snapshot_id: q2.snapshot_id,
        purpose: 'single',
        items: [{
          card_key: 'DEMO-901',
          packet_version: row.packet_version,
          verdict_at: row.verdict_at,
          text_version: row.text_version,
          result_version: row.result_version,
          comment_marks: row.comment_marks,
          question: null,
        }],
      })).json).data
      const appRes = tinsnipsOperationOkSchema.parse((await env.ownerCall('approve', {
        operation_id: 'app-ind-1',
        selection_id: selRes.selection_id,
        confirmed: true,
      })).json).data
      expect(appRes.items[0]).toMatchObject({ card_key: 'DEMO-901', result: 'accepted', destination: 'Waiting for Prod Release' })
      expect(env.liveCards.writes).toEqual(['DEMO-901'])
      await env.api.corpus.sweep(env.liveStore)
      expect(env.api.corpus.health.lastFailure).toContain('EISDIR')
      await rm(list, { recursive: true })
      await writeFile(list, 'Summary tile')
      await env.api.corpus.sweep(env.liveStore)
      await rm(list)
      const placement = records(env.api.corpus).filter(row => row.stage === 'placement').at(-1)
      expect(placement?.payload.final).toMatchObject({
        owner_note: { got: '[omitted] displays 20% reserve in the top corner.' },
      })
    } finally {
      vi.unstubAllEnvs()
      await env.close()
    }
  })

  it('places a bulk pair in one topic with correct count and accepts both by one tap; refuses bulk with doubt', async () => {
    const pktA = makeInventedPacket({ card_key: 'DEMO-902', card_title: 'Export CSV header', review_cycle_id: 'rc-902-1', packet_version: 'pkt-902-1' })
    const pktB = makeInventedPacket({ card_key: 'DEMO-903', card_title: 'Export CSV date format', review_cycle_id: 'rc-903-1', packet_version: 'pkt-903-1' })
    const pktUnplaced = makeInventedPacket({ card_key: 'DEMO-904', card_title: 'Unplaced board card', review_cycle_id: 'rc-904-1', packet_version: 'pkt-904-1' })
    const env = await setupPlaceEnv([pktA, pktB, pktUnplaced])
    try {
      const bulkDoubtRefused = await env.placeCall({
        card_key: 'DEMO-902',
        read_at: '2026-12-27T10:10:00Z',
        place: 'bulk',
        topic: 'Exports',
        line: 'CSV header matches column names.',
        doubt: 'One column looks narrow.',
        destination: 'Done',
      })
      expect(bulkDoubtRefused.status).toBe(400)
      expect(tinsnipsErrorSchema.parse(bulkDoubtRefused.json).error.message).toMatch(/doubt/i)

      expect((await env.placeCall({
        card_key: 'DEMO-902',
        read_at: '2026-12-27T10:10:00Z',
        place: 'bulk',
        topic: 'Exports',
        line: 'CSV header matches column names.',
        doubt: null,
        destination: 'Done',
      }, { caller: 'agent-bulk' })).status).toBe(200)

      expect((await env.placeCall({
        card_key: 'DEMO-903',
        read_at: '2026-12-27T10:10:00Z',
        place: 'bulk',
        topic: 'Exports',
        line: 'CSV dates use ISO format.',
        doubt: null,
        destination: 'Done',
      }, { caller: 'agent-bulk' })).status).toBe(200)

      // Uses saved packets for placed cards and never reads the unplaced board card
      env.readPackets.length = 0
      const q = tinsnipsQueueOkSchema.parse((await env.ownerCall('queue?scope=live')).json).data
      expect([...new Set(env.readPackets)].sort()).toEqual(['DEMO-902', 'DEMO-903'])
      expect(env.getListCalls()).toBe(1)
      expect(q.cards.map(c => c.card_key).sort()).toEqual(['DEMO-902', 'DEMO-903'])
      expect(q.topics).toHaveLength(1)
      expect(q.topics![0]!.name).toBe('Exports')
      expect(q.topics![0]!.cards).toHaveLength(2)
      expect(q.topics![0]!.cards.every(card => card.live_action_allowed)).toBe(true)
      // Bulk topic cards are excluded from the single-card counts per tinsnipsQueueAnswerSchema
      expect(q.counts).toEqual({ waiting: 2, needs_input: 0, recommended: 0, gathering: 0 })

      const selRes = tinsnipsSelectionOkSchema.parse((await env.ownerCall('selection', {
        operation_id: 'sel-topic-1',
        scope: 'live',
        snapshot_id: q.snapshot_id,
        purpose: 'topic',
        items: q.topics![0]!.cards.map(card => ({
          card_key: card.card_key,
          packet_version: card.packet_version!,
          verdict_at: card.verdict_at ?? null,
          text_version: card.text_version,
          result_version: card.result_version,
          comment_marks: card.comment_marks,
          question: null,
        })),
      })).json).data
      const appRes = tinsnipsOperationOkSchema.parse((await env.ownerCall('approve', {
        operation_id: 'app-topic-1',
        selection_id: selRes.selection_id,
        confirmed: true,
      })).json).data
      expect(appRes.items.map(i => i.result)).toEqual(['accepted', 'accepted'])
      expect(env.liveCards.writes.sort()).toEqual(['DEMO-902', 'DEMO-903'])
    } finally {
      await env.close()
    }
  })

  it('rejects a held card with its blocker text before saving anything', async () => {
    const reason = 'Waiting for DEMO-900'
    const env = await setupPlaceEnv([makeInventedPacket()], undefined, { 'DEMO-901': reason })
    try {
      const result = await env.placeCall({
        card_key: 'DEMO-901', read_at: '2026-12-27T10:10:00Z', place: 'bulk',
        topic: 'Battery', line: 'Reserve shown', destination: 'Done',
      })
      expect(result.status).toBe(409)
      expect(tinsnipsErrorSchema.parse(result.json).error).toMatchObject({ code: 'CONFLICT', message: reason })
      expect(env.liveStore.latestIntakeVerdictForCard('DEMO-901')).toBeNull()
      expect(env.liveStore.latestVerdict('DEMO-901')).toBeNull()
    } finally {
      await env.close()
    }
  })

  it('keeps a placement after a comment when the review entry has no date', async () => {
    const env = await setupPlaceEnv([makeInventedPacket()])
    try {
      const result = await env.placeCall({
        card_key: 'DEMO-901', read_at: '2026-12-27T10:10:00Z', place: 'bulk',
        topic: 'Battery', line: 'Reserve shown', destination: 'Done',
      })
      const placedAt = tinsnipsPlaceOkSchema.parse(result.json).data.logged_at
      const jira = env.liveCards.jiraTarget
      vi.spyOn(jira, 'statusHistory').mockResolvedValue({
        cursor: { total: 1, last: '10' },
        changes: [{ field: 'status', from: 'Working', to: 'Ready for Review', entryId: '10', occurredAt: null, byService: false }],
      })
      vi.spyOn(jira, 'allNotes').mockResolvedValue({
        complete: true, total: 1, comments: [{ id: '2', body: 'Additional note', created_at: new Date().toISOString() }],
      })
      const source = new JiraCardSource(jira, () => env.liveCards.listReviewCards())
      const target = (await env.liveCards.resolveCard('DEMO-901'))!
      const edited = await source.readPacket(target)
      expect(Date.parse(edited.card_updated_at as string)).toBeGreaterThan(Date.parse(placedAt))
      expect(edited.comment_marks).toHaveLength(1)
      env.liveCards.replace([edited])
      const queue = tinsnipsQueueOkSchema.parse((await env.ownerCall('queue?scope=live&wait=1')).json).data
      expect(queue.cards[0]).toMatchObject({ card_key: 'DEMO-901', verdict_at: placedAt, packet_version: 'pkt-901-1' })
    } finally {
      await env.close()
    }
  })

  it.each([true, false])('does not recover a removed test card with a cached target of %s', async cached => {
    const env = await setupPlaceEnv([makeInventedPacket()])
    try {
      const listed = await env.liveCards.listReviewCards()
      let keys = ['DEMO-901']
      const scoped = new JiraCardSource(env.liveCards.jiraTarget, async () => listed, undefined, async () => keys)
      if (cached) await scoped.listReviewCards()
      expect((await env.placeCall({
        card_key: 'DEMO-901', read_at: '2026-12-27T10:10:00Z', place: 'bulk',
        topic: 'Battery', line: 'Reserve shown', destination: 'Done',
      })).status).toBe(200)
      keys = []
      listed.targets = []
      listed.expected = 0
      vi.spyOn(env.liveCards, 'listReviewCards').mockResolvedValue(listed)
      vi.spyOn(env.liveCards, 'resolveCard').mockImplementation(key => scoped.resolveCard(key))
      const direct = vi.spyOn(env.liveCards.jiraTarget, 'readCardByKey')
      env.readPackets.length = 0
      const queue = tinsnipsQueueOkSchema.parse((await env.ownerCall('queue?scope=live&wait=1')).json).data
      expect(queue.cards).toEqual([])
      expect(env.readPackets).toEqual([])
      expect(direct).not.toHaveBeenCalled()
      expect(env.liveStore.placedCardKeys()).toEqual(['DEMO-901'])
    } finally {
      await env.close()
    }
  })

  it('preserves a board listing shortfall when filtering to placed cards', async () => {
    const env = await setupPlaceEnv([makeInventedPacket(), makeInventedPacket({ card_key: 'DEMO-902' })])
    try {
      expect((await env.placeCall({
        card_key: 'DEMO-901', read_at: '2026-12-27T10:10:00Z', place: 'bulk',
        topic: 'Battery', line: 'Reserve shown', destination: 'Done',
      })).status).toBe(200)
      const listed = await env.liveCards.listReviewCards()
      vi.spyOn(env.liveCards, 'listReviewCards').mockResolvedValue({
        ...listed, targets: listed.targets.filter(target => target.key !== 'DEMO-901'),
        complete: true, reason: 'Board page repeated a card',
      })
      const queue = tinsnipsQueueOkSchema.parse((await env.ownerCall('queue?scope=live&wait=1')).json).data
      expect(queue.coverage).toEqual({ complete: false, expected: 2, read: 1, reason: 'Board page repeated a card' })
    } finally {
      await env.close()
    }
  })

  it.each([true, false])('keeps a manual Snip through restart until placement (clip %s)', async withClip => {
    const packet = makeInventedPacket()
    let env = await setupPlaceEnv([packet])
    const queue = async () => tinsnipsQueueOkSchema.parse((await env.ownerCall('queue?scope=live&wait=1')).json).data
    try {
      const placement = {
        card_key: packet.card_key, read_at: '2026-12-27T10:10:00Z', place: 'bulk',
        topic: 'Battery', line: 'Reserve shown', destination: 'Done',
      }
      expect((await env.placeCall(placement)).status).toBe(200)
      const initial = await queue()
      expect(initial.manual_snips).toBe(true)
      const first = initial.cards[0]!
      const body = {
        scope: 'live', operation_id: 'manual-snip-901', snip_version: first.snip_version, card_key: packet.card_key,
        review_cycle_id: packet.review_cycle_id, result_version: first.result_version, packet_version: packet.packet_version,
      }
      if (withClip) {
        expect((await env.ownerCall('skip', {
          ...body, operation_id: 'defer-901', path: 'later',
        })).status).toBe(200)
      }
      const request = tinsnipsSnipOkSchema.parse((await env.ownerCall('snip', body)).json).data
      expect(request.state).toBe('preparing')
      expect(request.snip_ready_at).toBeUndefined()
      const checkPending = async () => {
        const pending = await queue()
        expect(pending.topics).toEqual([])
        expect(pending.cards[0]).toMatchObject({
          card_key: packet.card_key, bucket: 'gathering', snip_state: 'preparing', fallback_line: null,
        })
        expect(env.liveStore.clipJobForVersion(packet.card_key, packet.review_cycle_id, first.result_version!)).toBeNull()
      }
      await checkPending()
      await env.close()
      env = await setupPlaceEnv([packet], env.root)
      await checkPending()
      expect(tinsnipsSnipOkSchema.parse((await env.ownerCall('snip', body)).json).data).toEqual(request)

      const progress = { card_key: packet.card_key, step: 'Reading the card' }
      expect((await env.placeCall({ ...progress, step: 'x'.repeat(61) })).status).toBe(400)
      expect((await env.placeCall(progress)).status).toBe(200)
      const updated = (await queue()).cards[0]!
      expect(updated.snip_step).toBe(progress.step)
      expect(updated.snip_ready_at).toBeUndefined()
      const placed = await env.placeCall({ ...placement, attempt_id: 'writer-attempt', line: 'Reserve now shows percent' })
      const resultAt = tinsnipsPlaceOkSchema.parse(placed.json).data.logged_at
      expect(env.liveStore.db.prepare('SELECT ready_at FROM snip_requests WHERE operation_id=?')
        .get(request.operation_id)).toMatchObject({ ready_at: resultAt })
      expect((await env.placeCall(progress)).status).toBe(409)
      if (withClip) {
        const dir = join(env.root, 'prepared-clips')
        mkdirSync(dir, { recursive: true })
        await writeFile(join(dir, 'reserve.mp4'), 'mp4-bytes')
        await writeFile(join(dir, 'reserve.vtt'), 'WEBVTT\n\n00:00.000 --> 00:02.000\nReserve.\n')
        await writeFile(join(dir, 'DEMO-901.json'), JSON.stringify({
          result_at: resultAt, video: 'reserve.mp4', captions: 'reserve.vtt',
        }))
      }
      await env.api.corpus.sweep(env.liveStore)
      const captured = records(env.api.corpus)
      const event = captured.find(r => r.stage === 'placement' && r.at === resultAt)!
      expect(event.parent).toBe('writer-attempt')
      expect(event.payload.request).toBe(request.operation_id)
      expect(first.snip_version).toMatch(/^[a-f0-9]{64}$/)
      expect(captured.find(r => r.stage === 'make_snip')?.version).toBe(first.snip_version)
      expect(env.api.corpus.health.generationMissing).toBe(1)
      if (withClip) expect(captured.find(r => r.parent === event.id)?.assets[0]?.hash).toBe(sha('mp4-bytes'))
      const finished = await queue()
      expect(finished.topics).toEqual([])
      expect(env.liveStore.listPreparingSnips()).toEqual([])
      const detail = tinsnipsCardOkSchema.parse((await env.ownerCall('card/DEMO-901?scope=live')).json).data
      expect(finished.cards[0]).toMatchObject({ has_clip: withClip, line: 'Reserve now shows percent' })
      expect(detail.review_line).toBe('Reserve now shows percent')
      expect(detail.snip_version).toBe(withClip ? 'unknown' : snipVersionId({ card_key: packet.card_key, review_cycle_id: packet.review_cycle_id,
        packet_version: packet.packet_version, result_version: detail.result_version!, text: 'Reserve now shows percent',
        clip_sha256: null }))
      expect(finished.cards[0]?.snip_version).toBe(detail.snip_version)
      for (const row of [finished.cards[0], detail]) {
        expect(row).toMatchObject({
          bucket: 'needs_input', eligible: false, snip_state: withClip ? 'ready' : null,
          fallback_line: null,
        })
        expect(row).not.toHaveProperty('snip_ready_at')
      }
      if (withClip) expect(detail.chapters[0]?.media_url).toBe('/api/tinsnips/media/DEMO-901/prepared')
    } finally {
      await env.close()
    }
  })

  it('lets a fresh Bulk placement supersede an earlier skip and Snip through owner acceptance', async () => {
    const packet = makeInventedPacket()
    const env = await setupPlaceEnv([packet])
    try {
      const placement = {
        card_key: packet.card_key, read_at: '2026-12-27T10:10:00Z', place: 'bulk',
        topic: 'Battery', line: 'Reserve shown', destination: 'Done',
      }
      expect((await env.placeCall(placement)).status).toBe(200)
      const first = tinsnipsQueueOkSchema.parse((await env.ownerCall('queue?scope=live')).json).data.cards[0]!
      const ref = { card_key: packet.card_key, review_cycle_id: packet.review_cycle_id, packet_version: packet.packet_version }
      expect((await env.ownerCall('skip', { ...ref, operation_id: 'later-901', scope: 'live', path: 'later' })).status).toBe(200)
      env.liveStore.saveSnipRequest({
        ...ref, result_version: first.result_version!, operation_id: 'clip-901', state: 'preparing', requested_at: new Date().toISOString(),
      })
      const skipped = tinsnipsQueueOkSchema.parse((await env.ownerCall('queue?scope=live&wait=1')).json).data
      expect(skipped.topics).toEqual([])
      expect((await env.placeCall(placement)).status).toBe(200)
      const queue = tinsnipsQueueOkSchema.parse((await env.ownerCall('queue?scope=live')).json).data
      const cached = tinsnipsQueueOkSchema.parse((await env.ownerCall('queue?scope=live')).json).data
      const detail = tinsnipsCardOkSchema.parse((await env.ownerCall('card/DEMO-901?scope=live')).json).data
      for (const card of [queue.cards[0], cached.cards[0], detail]) {
        expect(card).toMatchObject({ eligible: true, skip_path: null, snip_state: null })
      }
      const card = queue.topics![0]!.cards[0]!
      const selection = tinsnipsSelectionOkSchema.parse((await env.ownerCall('selection', {
        operation_id: 'select-replaced', scope: 'live', snapshot_id: queue.snapshot_id, purpose: 'topic',
        items: [{
          card_key: card.card_key, packet_version: card.packet_version, verdict_at: card.verdict_at,
          text_version: card.text_version, result_version: card.result_version, comment_marks: card.comment_marks, question: null,
        }],
      })).json).data
      const approval = tinsnipsOperationOkSchema.parse((await env.ownerCall('approve', {
        operation_id: 'approve-replaced', selection_id: selection.selection_id, confirmed: true,
      })).json).data
      expect(approval.items[0]?.result).toBe('accepted')
    } finally {
      await env.close()
    }
  })

  it('keeps placed cards unchanged after comment, text, or attachment changes, while removing cards that leave review', async () => {
    const pktComment = makeInventedPacket({ card_key: 'DEMO-910', review_cycle_id: 'rc-910-1', packet_version: 'pkt-910-1' })
    const pktText = makeInventedPacket({ card_key: 'DEMO-911', review_cycle_id: 'rc-911-1', packet_version: 'pkt-911-1' })
    const pktFile = makeInventedPacket({ card_key: 'DEMO-912', review_cycle_id: 'rc-912-1', packet_version: 'pkt-912-1' })
    const pktLeft = makeInventedPacket({ card_key: 'DEMO-913', review_cycle_id: 'rc-913-1', packet_version: 'pkt-913-1' })
    const pktReturned = makeInventedPacket({ card_key: 'DEMO-914' })
    const packets = [pktComment, pktText, pktFile, pktLeft, pktReturned]
    const env = await setupPlaceEnv(packets)
    try {
      for (const key of ['DEMO-910', 'DEMO-911', 'DEMO-912', 'DEMO-913', 'DEMO-914']) {
        expect((await env.placeCall({
          card_key: key,
          read_at: '2026-12-27T10:10:00Z',
          place: 'bulk',
          topic: 'Checks',
          line: 'Ready for release.',
          destination: 'Done',
        })).status).toBe(200)
      }

      const qBefore = tinsnipsQueueOkSchema.parse((await env.ownerCall('queue?scope=live')).json).data
      expect(qBefore.topics?.[0]?.cards.map(c => c.card_key).sort()).toEqual(['DEMO-910', 'DEMO-911', 'DEMO-912', 'DEMO-913', 'DEMO-914'])

      const later = new Date(Date.now() + 60_000).toISOString()
      for (const pkt of [pktComment, pktReturned]) {
        Object.assign(pkt, assembleReviewPacket({
          card: { id: pkt.card_key, key: pkt.card_key, title: pkt.card_title, status: 'Ready for Review', updated_at: later },
          status_history: pkt === pktReturned ? [
            { from: 'Ready for Review', to: 'Working', occurred_at: new Date().toISOString() },
            { from: 'Working', to: 'Ready for Review', occurred_at: later },
          ] : [],
          comments: { complete: true, items: [{ id: '123', body: 'Submit for Review: revised', created_at: later }] },
          attachments: { status: 'available', items: [] },
        }))
        expect(pkt.submitted_at).toBe(later)
      }
      pktText.card_title = 'Updated title after placing'
      pktFile.packet_version = 'pkt-912-2' // new attachment changes packet_version
      env.liveStore.db.prepare('INSERT OR REPLACE INTO demo_status VALUES (?, ?)').run('DEMO-913', 'In Progress')

      // Snapshot from before the changes still approves DEMO-910/911/912 and skips DEMO-913 which left Ready for Review
      const selChanged = await env.ownerCall('selection', {
        operation_id: 'sel-changed-all',
        scope: 'live',
        snapshot_id: qBefore.snapshot_id,
        purpose: 'topic',
        items: qBefore.topics![0]!.cards.map(card => ({
          card_key: card.card_key,
          packet_version: card.packet_version!,
          verdict_at: card.verdict_at ?? null,
          text_version: card.text_version,
          result_version: card.result_version,
          comment_marks: card.comment_marks,
          question: null,
        })),
      })
      const selData = tinsnipsSelectionOkSchema.parse(selChanged.json).data
      const appChanged = tinsnipsOperationOkSchema.parse((await env.ownerCall('approve', {
        operation_id: 'app-changed-all',
        selection_id: selData.selection_id,
        confirmed: true,
      })).json).data
      expect(appChanged.items.find(i => i.card_key === 'DEMO-913')?.result).toBe('skipped')
      expect(appChanged.items.find(i => i.card_key === 'DEMO-914')?.result).toBe('skipped')
      expect(env.liveStore.placement('DEMO-914')).toBeNull()
      expect(env.liveStore.placement('DEMO-910')).toBeNull()
      expect(env.liveCards.writes.sort()).toEqual(['DEMO-910', 'DEMO-911', 'DEMO-912'])

      // After DEMO-913 leaves Ready for Review, even moving it back does not restore its old placement
      const qAfter = tinsnipsQueueOkSchema.parse((await env.ownerCall('queue?scope=live&wait=1')).json).data
      expect(qAfter.cards).toEqual([])
      expect(qAfter.topics).toEqual([])
      env.liveStore.db.prepare('INSERT OR REPLACE INTO demo_status VALUES (?, ?)').run('DEMO-913', 'Ready for Review')
      const qReturned = tinsnipsQueueOkSchema.parse((await env.ownerCall('queue?scope=live&wait=1')).json).data
      expect(qReturned.cards).toEqual([])
    } finally {
      await env.close()
    }
  })

  it('refuses placing without token, with only owner network login, or with stale read_at; token cannot accept, skip, or select', async () => {
    const pkt = makeInventedPacket({
      card_key: 'DEMO-920',
      comment_marks: [{ id: 'c-1', at: '2026-12-27T10:00:00Z', hash: 'h-1' }],
      evidence: [{
        evidence_id: 'ev-1',
        criterion_ids: ['AC-01'],
        role: 'worker',
        environment: 'isolated',
        reported_by: 'worker:sample',
        captured_at: '2026-12-27T10:02:00Z',
        build_revision: 'rev-901',
        source: { kind: 'jira_attachment', id: 'att-1', url: null },
        access: { status: 'available', reason: null },
        media: [],
      }],
    })
    const env = await setupPlaceEnv([pkt])
    try {
      const validBody = {
        card_key: 'DEMO-920',
        read_at: '2026-12-27T10:10:00Z',
        place: 'bulk',
        topic: 'Auth',
        line: 'Card works.',
        destination: 'Done',
      }

      // 1. Without token
      const noToken = await env.placeCall(validBody, { token: null })
      expect(noToken.status).toBe(401)

      // 2. With only owner network login + UI handshake (no bearer token)
      const ownerOnly = await env.placeCall(validBody, { token: null, ownerHeaders: true })
      expect(ownerOnly.status).toBe(401)

      // 3. Wrong bearer token
      const badToken = await env.placeCall(validBody, { token: 'wrong-token' })
      expect(badToken.status).toBe(401)

      // 4. Stale read_at (before comment at 10:00:00Z)
      const staleRead = await env.placeCall({ ...validBody, read_at: '2026-12-27T09:55:00Z' })
      expect(staleRead.status).toBe(409)
      expect(tinsnipsErrorSchema.parse(staleRead.json).error.message).toMatch(/comment/i)

      // 5. Card not in review
      const missingCard = await env.placeCall({ ...validBody, card_key: 'DEMO-999' })
      expect(missingCard.status).toBe(409)

      // Place legitimately so we can verify token cannot read/select/accept/skip
      expect((await env.placeCall(validBody)).status).toBe(200)
      const bearerOnlyHeaders = {
        Authorization: `Bearer ${env.token}`,
        'Content-Type': 'application/json',
        'X-Tinstar-UI': '1',
      }
      for (const [method, path, body] of [
        ['GET', 'queue?scope=live'],
        ['GET', 'card/DEMO-920?scope=live'],
        ['POST', 'selection', { operation_id: 's1', scope: 'live', snapshot_id: 'snap-1', purpose: 'batch', items: [{ card_key: 'DEMO-920', packet_version: 'pkt-901-1', verdict_at: null, question: null }] }],
        ['POST', 'approve', { operation_id: 'a1', selection_id: 'sel-1', confirmed: true }],
        ['POST', 'skip', { operation_id: 'k1', scope: 'live', card_key: 'DEMO-920', review_cycle_id: 'rc-901-1', packet_version: 'pkt-901-1', path: 'later' }],
      ] as const) {
        const res = await fetch(env.base + path, {
          method,
          headers: bearerOnlyHeaders,
          ...(body ? { body: JSON.stringify(body) } : {}),
        })
        expect(res.status).toBe(403)
        expect(tinsnipsErrorSchema.parse(await res.json()).error.code).toBe('OWNER_AUTH_REQUIRED')
      }
    } finally {
      await env.close()
    }
  })

  it('hides old results without placement while the check is off, and honors placed cards that old rules would turn back', async () => {
    const pktOldAuto = makeInventedPacket({
      card_key: 'DEMO-930',
      review_cycle_id: 'rc-930-1',
      packet_version: 'pkt-930-1',
      recommendation: {
        action: 'accept',
        destination: 'Done',
        eligible: true,
        blockers: [],
        remaining_question: null,
        intent: 'Old auto result.',
        unmet_criterion_ids: [],
      },
      findings: [
        { criterion_id: 'AC-01', state: 'pass', basis: 'independent', verifier: 'inspector:old', checked_at: '2026-12-27T10:06:00Z', evidence_ids: ['ev-1'], note: 'Verified.' },
      ],
    })
    // A card whose proof the old rules would turn back: no criteria (`plan: []`) and a worker fail finding, no second look
    const pktOldWouldTurnBack = makeInventedPacket({
      card_key: 'DEMO-931',
      review_cycle_id: 'rc-931-1',
      packet_version: 'pkt-931-1',
      plan: [
        {
          criterion_id: 'no-criteria',
          source_kind: 'placeholder',
          outcome: { given: 'None', when: 'None', expect: 'None', fails_if: 'None' },
          method: 'independent_check',
          setup: { environment: 'isolated', role: 'tester', data: 'sample', equipment: 'none', steps: [] },
          proof_required: 'None',
          reviewer: 'inspector:sample',
          owner_reserved: null,
          release_checks: [],
        },
      ],
      findings: [
        { criterion_id: 'no-criteria', state: 'fail', basis: 'reported', verifier: null, checked_at: null, evidence_ids: [], note: 'Old rule would turn back.' },
      ],
      recommendation: {
        action: 'return',
        destination: 'Queued',
        eligible: false,
        blockers: ['Missing criteria'],
        remaining_question: null,
        intent: 'Return card.',
        unmet_criterion_ids: ['no-criteria'],
      },
    })

    const env = await setupPlaceEnv([pktOldAuto, pktOldWouldTurnBack])
    try {
      // Seed an old automatic result (without `placement`) for DEMO-930
      const oldVerdict: ReviewerVerdictRef = {
        review_cycle_id: pktOldAuto.review_cycle_id,
        packet_version: pktOldAuto.packet_version,
        logged_at: '2026-12-27T10:08:00Z',
        recommendation: pktOldAuto.recommendation,
      }
      seedAutomaticResult(env.liveStore, pktOldAuto, oldVerdict, 'Legacy', 'Old auto line.')

      // While intake is off, queue is empty and does not read DEMO-930
      const qEmpty = tinsnipsQueueOkSchema.parse((await env.ownerCall('queue?scope=live')).json).data
      expect(qEmpty.cards).toEqual([])
      expect(qEmpty.topics).toEqual([])
      expect(env.readPackets).toEqual([])

      // Old card is also hidden and un-approvable on /card
      const oldCard = tinsnipsCardOkSchema.parse((await env.ownerCall('card/DEMO-930?scope=live')).json).data
      expect(oldCard.verdict).toBeNull()
      expect(oldCard.destination).toBeNull()
      expect(oldCard.eligible).toBe(false)

      // Now place DEMO-931 (which old rules would turn back due to no criteria + reported fail + no second look)
      const placed = await env.placeCall({
        card_key: 'DEMO-931',
        read_at: '2026-12-27T10:10:00Z',
        place: 'bulk',
        topic: 'Judgment',
        line: 'Agent verified the change directly.',
        doubt: null,
        destination: 'Done',
      })
      expect(placed.status).toBe(200)

      const q = tinsnipsQueueOkSchema.parse((await env.ownerCall('queue?scope=live')).json).data
      expect(q.cards.map(c => c.card_key)).toEqual(['DEMO-931'])
      expect(q.topics).toHaveLength(1)
      expect(q.topics![0]!.cards[0]).toMatchObject({ card_key: 'DEMO-931', destination: 'Done' })

      const sel = tinsnipsSelectionOkSchema.parse((await env.ownerCall('selection', {
        operation_id: 'sel-931',
        scope: 'live',
        snapshot_id: q.snapshot_id,
        purpose: 'topic',
        items: [{
          card_key: 'DEMO-931',
          packet_version: pktOldWouldTurnBack.packet_version,
          verdict_at: q.cards[0]!.verdict_at ?? null,
          text_version: q.cards[0]!.text_version,
          result_version: q.cards[0]!.result_version,
          comment_marks: q.cards[0]!.comment_marks,
          question: null,
        }],
      })).json).data
      const app = tinsnipsOperationOkSchema.parse((await env.ownerCall('approve', {
        operation_id: 'app-931',
        selection_id: sel.selection_id,
        confirmed: true,
      })).json).data
      expect(app.items[0]?.result).toBe('accepted')
      expect(env.liveCards.writes).toEqual(['DEMO-931'])
    } finally {
      await env.close()
    }
  })

  it.each([1500, 12001])('keeps %i-character parts and 120-word bulk lines intact', async size => {
    const pktInd = makeInventedPacket({ card_key: 'DEMO-940', review_cycle_id: 'rc-940-1', packet_version: 'pkt-940-1' })
    const pktBulk = makeInventedPacket({ card_key: 'DEMO-941', review_cycle_id: 'rc-941-1', packet_version: 'pkt-941-1' })
    const env = await setupPlaceEnv([pktInd, pktBulk])
    try {
      const askedFor = 'A'.repeat(size)
      const got = 'G'.repeat(size)
      const lookingAt = 'L'.repeat(size)
      const doubt = 'D'.repeat(size)
      const more = 'M'.repeat(size)
      const bulkLine = Array.from({ length: 120 }, (_, i) => `item${i}`).join(' ').padEnd(size, 'x')

      expect((await env.placeCall({
        card_key: 'DEMO-940',
        read_at: '2026-12-27T10:10:00Z',
        place: 'individual',
        asked_for: askedFor,
        got,
        looking_at: lookingAt,
        doubt,
        more,
        destination: 'Done',
      })).status).toBe(200)

      expect((await env.placeCall({
        card_key: 'DEMO-941',
        read_at: '2026-12-27T10:10:00Z',
        place: 'bulk',
        topic: 'Long lines',
        line: bulkLine,
        looking_at: null,
        doubt: null,
        destination: 'Done',
      })).status).toBe(200)

      const cardRes = tinsnipsCardOkSchema.parse((await env.ownerCall('card/DEMO-940?scope=live')).json).data
      expect(cardRes.owner_note).toEqual({
        asked_for: askedFor,
        got,
        looking_at: lookingAt,
        not_perfect: doubt,
        question: 'Accept this?',
        more,
      })

      const q = tinsnipsQueueOkSchema.parse((await env.ownerCall('queue?scope=live')).json).data
      expect(q.topics?.[0]?.cards[0]?.line).toBe(bulkLine)
    } finally {
      await env.close()
    }
  })

  it('keeps a placed card with clip intact after comments, blocker, attachment, refresh, and server restart; supports single, group, send-back, and skip', async () => {
    const pktSingle = makeInventedPacket({
      card_key: 'DEMO-951',
      card_title: 'Placed individual card',
      review_cycle_id: 'rc-951-1',
      packet_version: 'pkt-951-1',
      evidence: [{
        evidence_id: 'ev-old',
        criterion_ids: ['AC-01'],
        role: 'worker',
        environment: 'isolated',
        reported_by: 'worker:sample',
        captured_at: '2026-12-27T10:02:00Z',
        build_revision: 'rev-old',
        source: { kind: 'jira_attachment', id: 'att-old', url: null },
        access: { status: 'available', reason: null },
        media: [{ kind: 'image', url: 'https://example.invalid/old.png', caption: 'old.png' }],
      }],
    })
    const pktBulk = makeInventedPacket({ card_key: 'DEMO-952', card_title: 'Placed bulk card', review_cycle_id: 'rc-952-1', packet_version: 'pkt-952-1' })
    const pktReturn = makeInventedPacket({ card_key: 'DEMO-953', card_title: 'Placed send-back card', review_cycle_id: 'rc-953-1', packet_version: 'pkt-953-1' })
    const pktSkip = makeInventedPacket({ card_key: 'DEMO-954', card_title: 'Placed skip card', review_cycle_id: 'rc-954-1', packet_version: 'pkt-954-1' })
    const packets = [pktSingle, pktBulk, pktReturn, pktSkip]
    const holds: Record<string, string> = {}
    let env = await setupPlaceEnv(packets, undefined, holds)
    try {
      vi.spyOn(env.liveCards, 'readFacts').mockResolvedValueOnce({
        area: 'Placed area', card_url: '/placed', parent: { key: 'DEMO-100', label: 'Placed parent', url: '/parent' },
      })
      vi.spyOn(env.liveCards, 'listMedia').mockResolvedValueOnce([{
        media_id: 'old', card_key: 'DEMO-951', filename: 'old.png', mime_type: 'image/png', size_bytes: 12,
        duration_s: null, access: 'available', access_reason: null, current: false, media_url: '/api/tinsnips/media/DEMO-951/old',
      }])
      const placed951 = await env.placeCall({
        card_key: 'DEMO-951',
        read_at: '2026-12-27T10:10:00Z',
        place: 'individual',
        asked_for: 'Show reserve.',
        got: 'Reserve shows cleanly.',
        looking_at: 'Prepared clip.',
        doubt: null,
        more: 'Checked clip.',
        destination: 'Done',
      })
      expect(placed951.status).toBe(200)
      const placedAt = tinsnipsPlaceOkSchema.parse(placed951.json).data.logged_at

      const clipDir = join(env.root, 'prepared-clips')
      mkdirSync(clipDir, { recursive: true })
      await writeFile(join(clipDir, 'DEMO-951.mp4'), 'mp4-bytes')
      await writeFile(join(clipDir, 'DEMO-951.vtt'), 'WEBVTT\n\n00:00.000 --> 00:02.000\nReserve shown.\n')
      await writeFile(join(clipDir, 'DEMO-951.json'), JSON.stringify({
        result_at: placedAt,
        video: 'DEMO-951.mp4',
        captions: 'DEMO-951.vtt',
        voice_available: true,
      }))

      for (const [key, place] of [
        ['DEMO-952', { place: 'bulk', topic: 'Batch', line: 'Bulk line stays.', destination: 'Done' }],
        ['DEMO-953', { place: 'individual', asked_for: 'A', got: 'G', looking_at: 'L', more: 'M', destination: 'Done' }],
        ['DEMO-954', { place: 'individual', asked_for: 'A', got: 'G', looking_at: 'L', more: 'M', destination: 'Done' }],
      ] as const) {
        expect((await env.placeCall({ card_key: key, read_at: '2026-12-27T10:10:00Z', ...place })).status).toBe(200)
      }

      // Add a new comment, an attachment, a blocking hold/comment, and edit an old comment after placing
      for (const pkt of packets) {
        pkt.comment_marks = [
          { id: 'c-1', at: '2026-12-27T09:50:00Z', hash: 'h-1-edited' },
          { id: 'c-new', at: '2026-12-27T10:20:00Z', hash: 'h-new' },
          { id: 'c-block', at: '2026-12-27T10:21:00Z', hash: 'h-block' },
        ]
        pkt.packet_version = `${pkt.packet_version}-after`
        pkt.card_title = `${pkt.card_title} (mutated)`
        pkt.evidence.push({
          evidence_id: 'ev-new',
          criterion_ids: ['AC-01'],
          role: 'worker',
          environment: 'isolated',
          reported_by: 'worker:sample',
          captured_at: '2026-12-27T10:22:00Z',
          build_revision: 'rev-new',
          source: { kind: 'jira_attachment', id: 'att-new', url: null },
          access: { status: 'available', reason: null },
          media: [{ kind: 'image', url: 'https://example.invalid/new.png', caption: 'new.png' }],
        })
        pkt.findings.push({
          criterion_id: 'AC-01',
          state: 'blocked',
          basis: 'reported',
          verifier: null,
          checked_at: null,
          evidence_ids: [],
          note: 'HOLD: Card is blocked after placing.',
        })
        holds[pkt.card_key] = 'Blocked by another ticket'
      }

      // Refresh and then restart the server
      vi.spyOn(env.liveCards, 'readPacket').mockRejectedValueOnce(new Error('Unavailable'))
      const qRefresh = tinsnipsQueueOkSchema.parse((await env.ownerCall('queue?scope=live&wait=1')).json).data
      expect(qRefresh.cards.find(c => c.card_key === 'DEMO-951')).toMatchObject({
        bucket: 'needs_input',
        has_clip: true,
        verdict_currency: 'current',
        verdict_stale_reason: null,
      })

      const root = env.root
      await env.close()
      env = await setupPlaceEnv(packets, root, holds)

      const qAfterRestart = tinsnipsQueueOkSchema.parse((await env.ownerCall('queue?scope=live&wait=1')).json).data
      expect(qAfterRestart.cards.find(c => c.card_key === 'DEMO-951')).toMatchObject({
        bucket: 'needs_input',
        has_clip: true,
        verdict_currency: 'current',
        verdict_stale_reason: null,
      })
      expect(qAfterRestart.topics?.[0]?.cards.map(c => c.card_key)).toEqual(['DEMO-952'])

      const cardRes = tinsnipsCardOkSchema.parse((await env.ownerCall('card/DEMO-951?scope=live')).json).data
      expect(cardRes.area).toBe('Placed area')
      expect(cardRes.media.map(item => item.filename)).toEqual(['old.png'])
      expect(cardRes.verdict_currency).toBe('current')
      expect(cardRes.verdict_stale_reason).toBeNull()
      expect(cardRes.chapters[0]).toMatchObject({ chapter_id: 'prepared', current: true, media_url: '/api/tinsnips/media/DEMO-951/prepared' })
      const mapped = mapCardAnswer(cardRes)
      expect(mapped.card.media.clipSrc).toBe('/api/tinsnips/media/DEMO-951/prepared')
      expect(mapped.card.media.sourceState).toBe('available')

      // Single accept works
      const row951 = qAfterRestart.cards.find(c => c.card_key === 'DEMO-951')!
      const sel951 = tinsnipsSelectionOkSchema.parse((await env.ownerCall('selection', {
        operation_id: 'sel-951',
        scope: 'live',
        snapshot_id: qAfterRestart.snapshot_id,
        purpose: 'single',
        items: [{
          card_key: 'DEMO-951',
          packet_version: row951.packet_version,
          verdict_at: row951.verdict_at,
          text_version: row951.text_version,
          result_version: row951.result_version,
          comment_marks: row951.comment_marks,
          question: null,
        }],
      })).json).data
      const app951 = tinsnipsOperationOkSchema.parse((await env.ownerCall('approve', {
        operation_id: 'app-951',
        selection_id: sel951.selection_id,
        confirmed: true,
      })).json).data
      expect(app951.items[0]?.result).toBe('accepted')

      // Group (topic) accept works
      const topicCard = qAfterRestart.topics![0]!.cards[0]!
      const sel952 = tinsnipsSelectionOkSchema.parse((await env.ownerCall('selection', {
        operation_id: 'sel-952',
        scope: 'live',
        snapshot_id: qAfterRestart.snapshot_id,
        purpose: 'topic',
        items: [{
          card_key: 'DEMO-952',
          packet_version: topicCard.packet_version,
          verdict_at: topicCard.verdict_at,
          text_version: topicCard.text_version,
          result_version: topicCard.result_version,
          comment_marks: topicCard.comment_marks,
          question: null,
        }],
      })).json).data
      const app952 = tinsnipsOperationOkSchema.parse((await env.ownerCall('approve', {
        operation_id: 'app-952',
        selection_id: sel952.selection_id,
        confirmed: true,
      })).json).data
      expect(app952.items[0]?.result).toBe('accepted')

      // Send back works
      const row953 = qAfterRestart.cards.find(c => c.card_key === 'DEMO-953')!
      const sendBack = tinsnipsOperationOkSchema.parse((await env.ownerCall('skip', {
        operation_id: 'sb-953',
        scope: 'live',
        card_key: 'DEMO-953',
        review_cycle_id: row953.review_cycle_id,
        packet_version: row953.packet_version,
        text_version: row953.text_version,
        result_version: row953.result_version,
        verdict_at: row953.verdict_at,
        comment_marks: row953.comment_marks,
        path: 'request_changes',
        reason: 'Please adjust spacing.',
      })).json).data
      expect(sendBack.items[0]).toMatchObject({ card_key: 'DEMO-953', result: 'skipped', destination: 'Queued' })

      // Skip works
      const row954 = qAfterRestart.cards.find(c => c.card_key === 'DEMO-954')!
      const skipLater = tinsnipsOperationOkSchema.parse((await env.ownerCall('skip', {
        operation_id: 'sk-954',
        scope: 'live',
        card_key: 'DEMO-954',
        review_cycle_id: row954.review_cycle_id,
        packet_version: row954.packet_version,
        path: 'later',
      })).json).data
      expect(skipLater.items[0]).toMatchObject({ card_key: 'DEMO-954', result: 'skipped' })
    } finally {
      await env.close()
    }
  })

  it.each(['readFacts', 'listMedia'] as const)('refuses incomplete placement when %s fails', async method => {
    const env = await setupPlaceEnv([makeInventedPacket()])
    try {
      vi.spyOn(env.liveCards, method).mockRejectedValueOnce(new Error('Unavailable'))
      const response = await env.placeCall({
        card_key: 'DEMO-901', read_at: '2026-12-27T10:10:00Z', place: 'bulk',
        topic: 'Battery', line: 'Reserve shown', destination: 'Done',
      })
      expect(response.status).toBe(503)
      expect(env.liveStore.placedCardKeys()).toEqual([])
    } finally {
      await env.close()
    }
  })

  it('keeps placement when a complete list misses the card once while direct read still says Ready for Review; re-placing replaces old result; legacy placement without packet behaves as before', async () => {
    const pktKeep = makeInventedPacket({ card_key: 'DEMO-961', review_cycle_id: 'rc-961-1', packet_version: 'pkt-961-1' })
    const pktReplace = makeInventedPacket({ card_key: 'DEMO-962', review_cycle_id: 'rc-962-1', packet_version: 'pkt-962-1' })
    const pktLegacy = makeInventedPacket({ card_key: 'DEMO-963', review_cycle_id: 'rc-963-1', packet_version: 'pkt-963-1' })
    const env = await setupPlaceEnv([pktKeep, pktReplace, pktLegacy])
    try {
      for (const [key, line] of [['DEMO-961', 'First card.'], ['DEMO-962', 'Old line.'], ['DEMO-963', 'Legacy line.']] as const) {
        expect((await env.placeCall({
          card_key: key,
          read_at: '2026-12-27T10:10:00Z',
          place: 'bulk',
          topic: 'Keepers',
          line,
          destination: 'Done',
        })).status).toBe(200)
      }

      const dir = join(env.root, 'prepared-clips')
      mkdirSync(dir, { recursive: true })
      await writeFile(join(dir, 'keep.mp4'), 'clip')
      await writeFile(join(dir, 'keep.vtt'), 'WEBVTT\n')
      await writeFile(join(dir, 'DEMO-961.json'), JSON.stringify({
        result_at: env.liveStore.placement('DEMO-961')!.logged_at, video: 'keep.mp4', captions: 'keep.vtt',
      }))

      // 1. Simulate a lagging complete list omitting DEMO-961 once while direct read (resolveCard) says Ready for Review
      const fullList = await env.liveCards.listReviewCards()
      vi.spyOn(env.liveCards, 'listReviewCards').mockResolvedValueOnce({
        ...fullList,
        targets: fullList.targets.filter(t => t.key !== 'DEMO-961'),
        expected: fullList.targets.length - 1,
        complete: true,
      })
      const first = tinsnipsQueueOkSchema.parse((await env.ownerCall('queue?scope=live&wait=1')).json).data
      expect(first.cards.find(card => card.card_key === 'DEMO-961')).toMatchObject({ has_clip: true })
      expect(first.coverage).toMatchObject({ complete: true, expected: 3, read: 3 })

      // Next refresh sees DEMO-961 still placed and on the page
      const qRecovered = tinsnipsQueueOkSchema.parse((await env.ownerCall('queue?scope=live&wait=1')).json).data
      expect(qRecovered.cards.map(c => c.card_key)).toContain('DEMO-961')

      // 2. Second placing after new comments on DEMO-962 shows new text and refuses Accept on older result
      const oldTopicCard = qRecovered.topics![0]!.cards.find(c => c.card_key === 'DEMO-962')!
      pktReplace.comment_marks = [...(pktReplace.comment_marks ?? []), { id: 'c-2', at: '2026-12-27T10:30:00Z', hash: 'h-2' }]
      expect((await env.placeCall({
        card_key: 'DEMO-962',
        read_at: '2026-12-27T10:35:00Z',
        place: 'bulk',
        topic: 'Keepers',
        line: 'New line after second placing.',
        destination: 'Done',
      })).status).toBe(200)

      const qReplaced = tinsnipsQueueOkSchema.parse((await env.ownerCall('queue?scope=live&wait=1')).json).data
      expect(qReplaced.topics?.[0]?.cards.find(c => c.card_key === 'DEMO-962')?.line).toBe('New line after second placing.')

      const staleSelection = await env.ownerCall('selection', {
        operation_id: 'sel-old-962',
        scope: 'live',
        snapshot_id: qRecovered.snapshot_id,
        purpose: 'topic',
        items: [{
          card_key: 'DEMO-962',
          packet_version: oldTopicCard.packet_version,
          verdict_at: oldTopicCard.verdict_at,
          text_version: oldTopicCard.text_version,
          result_version: oldTopicCard.result_version,
          comment_marks: oldTopicCard.comment_marks,
          question: null,
        }],
      })
      const sel962 = tinsnipsSelectionOkSchema.parse(staleSelection.json).data
      const appOld962 = tinsnipsOperationOkSchema.parse((await env.ownerCall('approve', {
        operation_id: 'app-old-962',
        selection_id: sel962.selection_id,
        confirmed: true,
      })).json).data
      expect(appOld962.items[0]?.result).toBe('skipped')

      // 3. Legacy placement without packet_json behaves as before (new comment invalidates it)
      env.liveStore.db.prepare('UPDATE intake_verdicts SET packet_json = NULL WHERE card_key = ?').run('DEMO-963')
      pktLegacy.comment_marks = [...(pktLegacy.comment_marks ?? []), { id: 'c-leg', at: '2026-12-27T10:40:00Z', hash: 'h-leg' }]
      const qLegacy = tinsnipsQueueOkSchema.parse((await env.ownerCall('queue?scope=live&wait=1')).json).data
      expect(qLegacy.cards.map(c => c.card_key)).not.toContain('DEMO-963')

      // 4. off removes placement and saved packet immediately
      expect((await env.placeCall({ card_key: 'DEMO-961', place: 'off' })).status).toBe(200)
      expect(env.liveStore.placement('DEMO-961')).toBeNull()
      const qAfterOff = tinsnipsQueueOkSchema.parse((await env.ownerCall('queue?scope=live&wait=1')).json).data
      expect(qAfterOff.cards.map(c => c.card_key)).not.toContain('DEMO-961')
    } finally {
      await env.close()
    }
  })
})

it('keeps feedback reads available on a read-only device without writing displays or voice jobs', async () => {
  const env = await setupPlaceEnv([])
  try {
    await writeFile(join(env.root, 'config.json'), JSON.stringify({
      ask: { ownerLogins: ['owner'] }, tinsnips: { liveActions: true, owner_devices: ['owner-tablet'] },
    }))
    const subject = { type: 'summary', version: { card_key: 'DEMO', review_cycle_id: 'cycle',
      packet_version: null, result_version: 'one', text: 'Sample', clip_sha256: null } }
    expect((await env.ownerCall('feedback', { scope: 'live', subject, events: [] })).status).toBe(200)
    const events = [{ event_id: 'rate', kind: 'rating', payload: { value: 'up' } }]
    const refusal = { status: 403, json: { error: { message: "You can look on this device, but not decide. This device is owner-phone. Decide on one of the owner's devices." } } }
    expect(await env.ownerCall('feedback', { scope: 'live', subject, events })).toMatchObject(refusal)
    expect(await env.ownerCall('feedback', { scope: 'live', subject, events: [
      { event_id: 'again', kind: 'remake', payload: { state: 'requested' } },
    ] })).toMatchObject(refusal)
    expect(env.liveStore.db.prepare('SELECT * FROM snip_versions').all()).toEqual([])
    expect(await env.ownerCall('voice/' + Date.now() + '-' + crypto.randomUUID(), {})).toMatchObject(refusal)
    expect((await env.ownerCall('feedback', { scope: 'isolated', subject, events })).status).toBe(200)
  } finally { await env.close() }
})

it('finishes only the named remake after review, without touching either card or its decision', async () => {
  const env = await setupPlaceEnv([])
  try {
    const feedback = (subject: unknown, events: unknown[] = []) => env.ownerCall('feedback', { scope: 'live', subject, events })
    const original = (key: string) => ({ type: 'summary', version: {
      card_key: key, review_cycle_id: 'cycle', packet_version: 'revision', result_version: 'first', text: 'Before', clip_sha256: null,
    } })
    const a = original('DEMO-1')
    const b = original('DEMO-2')
    const request = (event_id: string) => ({ kind: 'remake', event_id, payload: { state: 'requested' } })
    const rating = (value: string) => ({ kind: 'rating', event_id: value, payload: { value } })
    const result = { card_key: 'DEMO-1', place: 'individual', remake_request_id: 'first', line: 'After' }
    const saved = await feedback(a, [rating('down'), { event_id: 'text', kind: 'text', payload: { text: 'Simplify' } },
      request('first'), request('first'), request('duplicate')])
    expect(saved.json.data.remake.state).toBe('requested')
    await feedback(b, [request('second')])
    const progress = { card_key: result.card_key, remake_request_id: result.remake_request_id, step: 'Last check' }
    expect((await env.placeCall({ ...progress, card_key: b.version.card_key })).status).toBe(409)
    expect((await env.placeCall(progress)).status).toBe(200)
    const remake = (await feedback(a)).json.data.remake
    expect(remake.step).toBe(progress.step)
    expect(remake.expected_at).toBeUndefined()
    const pending = async () => tinsnipsQueueOkSchema.parse((await env.ownerCall('queue?scope=live')).json).data.pending_remakes
    expect(await pending()).toContainEqual(expect.objectContaining({ request_id: 'first', snip_step: progress.step }))
    expect((await env.placeCall({ ...result, line: undefined, got: 'After' })).status).toBe(400)
    expect((await env.placeCall({ ...result, card_key: 'DEMO-2' })).status).toBe(409)
    expect((await env.placeCall(result, { token: null })).status).not.toBe(200)
    const ready = await env.placeCall(result)
    expect(ready.json.data.state).toBe('ready')
    expect((await env.placeCall(progress)).status).toBe(409)
    expect(await pending()).toHaveLength(1)
    expect((await env.placeCall(result)).json.data).toEqual(ready.json.data)
    expect((await feedback(b)).json.data.remake.state).toBe('requested')
    const child = (await feedback(a)).json.data.remake.subject
    expect(child.version).toMatchObject({ text: 'After', packet_version: 'revision' })
    await feedback(child, [rating('up')])
    expect((await feedback(child)).json.data.rating).toBe('up')
    expect((await feedback(a)).json.data.rating).toBe('down')
    await env.placeCall({ ...result, card_key: 'DEMO-2', remake_request_id: 'second', remake_failure: 'Missing recording' })
    expect((await feedback(b)).json.data.remake).toMatchObject({ state: 'failed', reason: 'Missing recording' })
    const events = env.liveStore.db.prepare("SELECT payload FROM snip_feedback_events WHERE kind='remake' ORDER BY seq").all()
    expect(events).toHaveLength(4)
    expect(JSON.parse(String(events[0]!.payload))).toMatchObject({ feedback_seq: 2, request_id: 'first' })
    expect((await feedback(b, [request('retry')])).json.data.remake.state).toBe('requested')
    expect((await feedback(child, [request('child')])).json.data.remake.state).toBe('requested')
    expect((await feedback(a)).json.data.remake).toMatchObject({ state: 'ready', subject: child })
    expect(env.liveStore.placedCardKeys()).toHaveLength(0)
    expect(env.liveStore.db.prepare('SELECT * FROM operations').all()).toHaveLength(0)
    expect(env.readPackets).toEqual([])
    expect((await env.ownerCall('quality?type=summary')).json.data).toMatchObject({ generated: 3, rated: 2, up: 1 })
  } finally { await env.close() }
})

it('serves the archived remake even after the supplied clip changes', async () => {
  const env = await setupPlaceEnv([])
  try {
    const version = { card_key: 'DEMO', review_cycle_id: 'one', packet_version: 'rev',
      result_version: 'first', text: 'Original', clip_sha256: null }
    const subject = { type: 'summary', version }
    await env.ownerCall('feedback', { scope: 'live', subject,
      events: [{ kind: 'remake', event_id: 'video', payload: { state: 'requested' } }] })
    mkdirSync(join(env.root, 'prepared-clips'), { recursive: true })
    const path = join(env.root, 'prepared-clips', 'video.mp4')
    await writeFile(path, 'original bytes')
    const result = await env.placeCall({ card_key: 'DEMO', place: 'individual', line: 'Updated',
      remake_request_id: 'video', remake_clip: true })
    expect(result.status).toBe(200)
    await writeFile(path, 'new bytes')
    const state = await env.ownerCall('feedback', { scope: 'live', subject, events: [] })
    const hash = state.json.data.remake.subject.version.clip_sha256
    const response = await fetch(env.base + 'media/' + hash + '/remake-0', {
      headers: { 'Tailscale-User-Login': 'owner', 'X-Forwarded-For': '100.64.0.1', Range: 'bytes=0-7' },
    })
    expect(response.status).toBe(206)
    expect(await response.text()).toBe('original')
    expect((await env.ownerCall('quality')).json.data).toMatchObject({ generated: 1, shown: 0, rated: 0 })
  } finally { await env.close() }
})
it('uses placement authorization and immutable IDs for agent capture', async () => {
  const env = await setupPlaceEnv([makeInventedPacket()])
  try {
    const post = (body: unknown, token?: string) => fetch(env.base + 'corpus', {
      method: 'POST', headers: token ? { Authorization: 'Bearer ' + token } : {}, body: JSON.stringify(body),
    })
    const entry = { schema: 1, id: 'writer', card: 'sample', stage: 'writing', kind: 'attempt',
      at: '2026-01-01T00:00:00Z', outcome: 'partial', payload: { raw: 'draft' } }
    expect((await post(entry)).ok).toBe(false)
    expect((await post(entry, env.token)).status).toBe(200)
    expect((await post(entry, env.token)).status).toBe(200)
    expect((await post({ ...entry, payload: { raw: 'changed' } }, env.token)).status).toBe(409)
  } finally { await env.close() }
})

it('journals cleaned placement fields without changing the live verdict', async () => {
  const env = await setupPlaceEnv([makeInventedPacket()])
  try {
    const secret = 'TINSTAR_INSTALL_TOKEN=' + 'a'.repeat(40)
    const result = await env.placeCall({ card_key: 'DEMO-901', read_at: '2026-12-27T10:10:00Z',
      place: 'bulk', topic: 'Battery', line: secret, attempt_id: secret, destination: 'Done' })
    expect(result.status).toBe(200)
    expect(env.liveStore.latestIntakeVerdictForCard('DEMO-901')?.line).toBe(secret)
    const rows = env.liveStore.db.prepare('SELECT * FROM placement_history').all()
    expect(rows).toHaveLength(1)
    expect(JSON.stringify(rows)).not.toContain('a'.repeat(40))
    const event = JSON.parse(String(rows[0]!.payload))
    expect(event.payload.final.line).toContain('omitted')
    expect(event.payload).not.toHaveProperty('packet')
    expect(event.payload.final).not.toHaveProperty('comments_read')
    await env.api.corpus.sweep(env.liveStore)
    expect(records(env.api.corpus)[0]?.parent).toBe(event.parent)
  } finally { await env.close() }
})

it('uses a worker digest and the displayed prepared title when the line is absent', async () => {
  const packet = makeInventedPacket()
  const env = await setupPlaceEnv([packet])
  const worker = env.api.corpus.start(env.liveStore)
  try {
    const placed = await env.placeCall({ card_key: packet.card_key, read_at: '2026-12-27T10:10:00Z',
      place: 'individual', asked_for: 'Reserve', got: 'Percent', looking_at: 'Tile', more: 'Checked',
      doubt: 'Check wrapping', destination: 'Done' })
    const result_at = tinsnipsPlaceOkSchema.parse(placed.json).data.logged_at
    const dir = join(env.root, 'prepared-clips')
    mkdirSync(dir, { recursive: true })
    const path = join(dir, 'reserve.mp4')
    await writeFile(path, 'video')
    await writeFile(join(dir, 'reserve.vtt'), 'WEBVTT')
    const manifest = (title: string) => writeFile(join(dir, packet.card_key + '.json'),
      JSON.stringify({ result_at, title, video: 'reserve.mp4', captions: 'reserve.vtt' }))
    await manifest('Reserve')
    expect(env.liveStore.clipDigest?.(path)).toBeUndefined()
    await vi.waitFor(() => expect(env.liveStore.clipDigest?.(path)).toBe(sha('video')), { timeout: 10000 })
    for (const title of ['Reserve', 'Updated reserve']) {
      await manifest(title)
      const queue = tinsnipsQueueOkSchema.parse((await env.ownerCall('queue?scope=live&wait=1')).json).data
      const detail = tinsnipsCardOkSchema.parse((await env.ownerCall('card/DEMO-901?scope=live&wait=1')).json).data
      const expected = snipVersionId({ card_key: packet.card_key, review_cycle_id: packet.review_cycle_id,
        packet_version: packet.packet_version, result_version: detail.result_version!, text: title, clip_sha256: sha('video') })
      expect(detail.snip_version).toBe(expected)
      expect(queue.cards[0]?.snip_version).toBe(expected)
    }
    await writeFile(path, 'replacement')
    expect(env.liveStore.clipDigest?.(path)).toBeUndefined()
  } finally {
    worker.kill()
    await env.close()
  }
})
