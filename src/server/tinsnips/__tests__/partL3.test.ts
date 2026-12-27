import { createServer } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ReviewPacket, ReviewerVerdictRef } from '../../../shared/reviewPacket'
import { tinsnipsOperationOkSchema, tinsnipsQueueOkSchema, tinsnipsSelectionOkSchema } from '../../../shared/tinsnipsApi'
import type { JiraWork } from '../../reconciliation/jiraWork'
import { TinsnipsApi } from '../api'
import { buildQueueAnswer } from '../queue'
import type { SecondLookResult } from '../secondLook'
import { MemoryCardSource } from '../source'
import { intakeVersionKey, TinsnipsStore } from '../store'

const tempDirs: string[] = []
function makeRoot(config: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), 'tinsnips-srv-l3-'))
  tempDirs.push(dir)
  writeFileSync(join(dir, 'config.json'), JSON.stringify(config, null, 2), 'utf8')
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makePacket(overrides: Partial<ReviewPacket> = {}): ReviewPacket {
  return {
    schema: 'tinstar.review-packet.v1',
    card_key: 'DEMO-SL3',
    card_title: 'Server L3 check',
    review_cycle_id: 'rc-sl3-1',
    contract_version: null,
    build: { kind: 'app', revision: 'rev-1', url: null },
    packet_version: 'pkt-sl3-1',
    assembled_at: '2026-12-27T10:00:00Z',
    import_kind: 'live',
    related_cards: [],
    plan: [{
      criterion_id: 'AC-01',
      outcome: { given: 'Open', when: 'Save', expect: 'Clean save', fails_if: 'Err' },
      method: 'independent_check',
      setup: { environment: 'isolated', role: 'inspector', data: 'sample', equipment: 'read-only', steps: ['Save'] },
      proof_required: 'Screenshot',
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
      captured_at: '2026-12-27T10:05:00Z',
      build_revision: 'rev-1',
      source: { kind: 'other', id: 'note-1', url: null },
      access: { status: 'available', reason: null },
      media: [],
    }],
    findings: [{
      criterion_id: 'AC-01',
      state: 'pass',
      basis: 'independent',
      verifier: 'inspector:gpt-6.3-astra',
      checked_at: '2026-12-27T10:06:00Z',
      evidence_ids: ['ev-1'],
      note: 'Verified.',
    }],
    recommendation: {
      action: 'accept',
      destination: 'Done',
      eligible: true,
      blockers: [],
      remaining_question: null,
      intent: 'Clean save.',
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

function makeVerdict(packet: ReviewPacket): ReviewerVerdictRef {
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
    topic: 'Checkout flow',
    line: `${packet.card_title}.`,
    card_kind: 'simple',
    logged_at: '2026-12-27T10:10:00Z',
    model: 'gpt-6.3-astra',
    sandbox: 'read-only',
  } as ReviewerVerdictRef
}

function makeSecondLook(packet: ReviewPacket, verdict: ReviewerVerdictRef): SecondLookResult {
  return {
    card_key: packet.card_key,
    review_cycle_id: packet.review_cycle_id,
    packet_version: packet.packet_version,
    verdict_logged_at: verdict.logged_at,
    model: 'gpt-6.3-astra',
    sandbox: 'read-only',
    checked_at: verdict.logged_at,
    tokens: { input: 5, output: 5, total: 10 },
    criteria: packet.plan.map(c => ({ criterion_id: c.criterion_id, confirmed: true, note: 'ok' })),
    line_supported: true,
    line_concern: null,
    concerns: [],
    summary: 'ok',
  }
}

describe('Part L3 server fixes and R7 test', () => {
  it('R5 & K4: distinguishes OWNER_AUTH_REQUIRED from FORBIDDEN write refusals and starts fresh reading on changed refusal', async () => {
    const dir = makeRoot({
      ask: { ownerLogins: ['demo'], bridgeToken: 'x'.repeat(32) },
      tinsnips: { liveActions: true, intake: true, no_write_hosts: ['demo-computer'], live_action_cards: ['DEMO-SL31', 'DEMO-SL32'] },
    })
    const p1 = makePacket({ card_key: 'DEMO-SL31', card_title: 'Card one', review_cycle_id: 'rc-31', packet_version: 'pkt-31' })
    const p2 = makePacket({ card_key: 'DEMO-SL32', card_title: 'Card two', review_cycle_id: 'rc-32', packet_version: 'pkt-32' })
    const v1 = makeVerdict(p1)
    const v2 = makeVerdict(p2)
    const store = new TinsnipsStore(join(dir, 'live.sqlite'))
    store.completeIntakeResult({ versionKey: intakeVersionKey(p1), packet: p1, verdict: v1, secondLook: makeSecondLook(p1, v1), inspectorTokens: null })
    store.completeIntakeResult({ versionKey: intakeVersionKey(p2), packet: p2, verdict: v2, secondLook: makeSecondLook(p2, v2), inspectorTokens: null })

    const source = new MemoryCardSource('live', [p1, p2], null)
    source.readFacts = async t => ({ area: 'Review', card_url: `https://example.invalid/${t.key}`, parent: null, has_blocker: false })
    const writes: string[] = []
    source.jiraTarget = {
      get: async (id: string) => ({ outcome: 'available', card: { id, key: id, name: 'Accepted', status: 'Done' } }),
      listAttachments: async () => [],
      statusHistory: async () => null,
      transition: async (w: { card_id: string }) => {
        writes.push(w.card_id)
        return { outcome: 'saved', card: { key: w.card_id, name: 'Accepted', status: 'Done' } as never, receiptId: 'r1' }
      },
      repairTransitionAudit: async () => ({ outcome: 'not-saved', message: 'none' }),
    } as unknown as JiraWork
    const api = new TinsnipsApi(source, new MemoryCardSource('isolated', []), store, dir, new TinsnipsStore(join(dir, 'iso.sqlite')), undefined, {
      whois: async ip => ip === '192.0.2.20'
        ? { Node: { ComputedName: 'demo-computer', Name: 'demo-computer.sample.example.' } }
        : { Node: { ComputedName: 'demo-phone', Name: 'demo-phone.sample.example.' } },
      intake: {
        runInspector: async (_s, _t, p) => makeVerdict(p),
        invokeSecondLook: async ({ cardKey }) => makeSecondLook(cardKey === p1.card_key ? p1 : p2, cardKey === p1.card_key ? v1 : v2),
      },
    })
    const server = createServer((req, res) => void api.handle(req, res))
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/api/tinsnips/'
    const call = async (route: string, body?: unknown, headers: Record<string, string> = {}) => {
      const res = await fetch(base + route, {
        method: body ? 'POST' : 'GET',
        body: body ? JSON.stringify(body) : undefined,
        headers: { 'Tailscale-User-Login': 'demo', 'X-Tinstar-UI': '1', 'X-Forwarded-For': '192.0.2.10', 'Content-Type': 'application/json', ...headers },
      })
      return { status: res.status, json: await res.json() as Record<string, unknown> }
    }
    try {
      // Missing/revoked owner login returns 403 OWNER_AUTH_REQUIRED
      const badOwner = await call('queue?scope=live', undefined, { 'Tailscale-User-Login': 'intruder' })
      expect(badOwner.status).toBe(403)
      expect((badOwner.json.error as { code: string }).code).toBe('OWNER_AUTH_REQUIRED')

      // Device write refusal keeps 403 FORBIDDEN (ordinary refusal, not login rejection)
      const q = tinsnipsQueueOkSchema.parse((await call('queue?scope=live&wait=1')).json).data
      const selHost = await call('selection', {
        operation_id: 'sel-host',
        scope: 'live',
        snapshot_id: q.snapshot_id,
        purpose: 'topic',
        items: q.topics![0]!.cards.map(c => ({
          card_key: c.card_key,
          packet_version: c.packet_version,
          text_version: c.text_version,
          result_version: c.result_version,
          comment_marks: c.comment_marks,
          verdict_at: c.verdict_at,
          question: c.owner_question,
        })),
      }, { 'X-Forwarded-For': '192.0.2.20' })
      expect(selHost.status).toBe(403)
      expect((selHost.json.error as { code: string }).code).toBe('FORBIDDEN')

      // K4: Refused approve triggers a fresh reading with taken_at strictly after the refusal
      const selOk = tinsnipsSelectionOkSchema.parse((await call('selection', {
        operation_id: 'sel-k4-srv',
        scope: 'live',
        snapshot_id: q.snapshot_id,
        purpose: 'topic',
        items: q.topics![0]!.cards.map(c => ({
          card_key: c.card_key,
          packet_version: c.packet_version,
          text_version: c.text_version,
          result_version: c.result_version,
          comment_marks: c.comment_marks,
          verdict_at: c.verdict_at,
          question: c.owner_question,
        })),
      })).json).data
      // Comment added to DEMO-SL32 -> DEMO-SL32 refused as changed during approve; SL31 removed/accepted
      p2.comment_marks = [{ id: 'c2', at: '2026-12-27T11:00:00Z', hash: 'h2' }]
      const appRes = tinsnipsOperationOkSchema.parse((await call('approve', {
        operation_id: 'op-k4-srv',
        selection_id: selOk.selection_id,
        confirmed: true,
      })).json).data
      expect(appRes.items.find(i => i.card_key === 'DEMO-SL32')?.result).toBe('skipped')

      // Server has started a fresh reading whose taken_at > appRes.recorded_at
      const qAfter = tinsnipsQueueOkSchema.parse((await call('queue?scope=live&wait=1')).json).data
      expect(Date.parse(qAfter.taken_at)).toBeGreaterThan(Date.parse(appRes.recorded_at))
      expect(writes).toHaveLength(1)
    } finally {
      api.intake?.stop()
      await api.intake?.waitForIdle()
      server.closeAllConnections()
      server.close()
      store.close()
    }
  }, 30_000)

  it('R14: reused queue row after transient packet or media read failure preserves its topic and place', async () => {
    const dir = makeRoot({ ask: { ownerLogins: ['demo'], bridgeToken: 'x'.repeat(32) }, tinsnips: { intake: true } })
    const p1 = makePacket({ card_key: 'DEMO-SL14A', card_title: 'Card A' })
    const p2 = makePacket({ card_key: 'DEMO-SL14B', card_title: 'Card B' })
    const v1 = makeVerdict(p1)
    const v2 = makeVerdict(p2)
    const store = new TinsnipsStore(join(dir, 'live.sqlite'))
    store.completeIntakeResult({ versionKey: intakeVersionKey(p1), packet: p1, verdict: v1, secondLook: makeSecondLook(p1, v1), inspectorTokens: null })
    store.completeIntakeResult({ versionKey: intakeVersionKey(p2), packet: p2, verdict: v2, secondLook: makeSecondLook(p2, v2), inspectorTokens: null })

    const source = new MemoryCardSource('live', [p1, p2], null)
    const previousInputs = new Map<string, string>()
    const prevAnswer = await buildQueueAnswer({ source, store, liveActions: true, root: dir, intakeEnabled: true, inputs: previousInputs })
    expect(prevAnswer.topics?.[0]?.cards.map(c => c.card_key)).toEqual(['DEMO-SL14A', 'DEMO-SL14B'])

    // Transient failure on p1 packet read reuses previous row -> must keep DEMO-SL14A in topic Checkout flow at index 0
    const prevRead = source.readPacket.bind(source)
    source.readPacket = async target => {
      if (target.key === 'DEMO-SL14A') throw new Error('transient packet blip')
      return prevRead(target)
    }
    const inputs = new Map<string, string>()
    const nextAnswer = await buildQueueAnswer({
      source,
      store,
      liveActions: true,
      root: dir,
      intakeEnabled: true,
      previousAnswer: prevAnswer,
      previousInputs,
      inputs,
    })
    expect(nextAnswer.topics?.[0]?.cards.map(c => c.card_key)).toEqual(['DEMO-SL14A', 'DEMO-SL14B'])
    expect(nextAnswer.counts.needs_input).toBe(0)
    store.close()
  })

  it('R7: executes exactly one move when a delayed original approve arrives late after a repeat with the same operation ID', async () => {
    const dir = makeRoot({
      ask: { ownerLogins: ['demo'], bridgeToken: 'x'.repeat(32) },
      tinsnips: { liveActions: true, intake: true, no_write_hosts: ['demo-computer'], live_action_cards: ['DEMO-R7'] },
    })
    const pkt = makePacket({ card_key: 'DEMO-R7', card_title: 'Idempotent move card' })
    const v = makeVerdict(pkt)
    const store = new TinsnipsStore(join(dir, 'live.sqlite'))
    store.completeIntakeResult({ versionKey: intakeVersionKey(pkt), packet: pkt, verdict: v, secondLook: makeSecondLook(pkt, v), inspectorTokens: null })

    const source = new MemoryCardSource('live', [pkt], null)
    source.readFacts = async t => ({ area: 'Review', card_url: `https://example.invalid/${t.key}`, parent: null, has_blocker: false })
    const transitionCalls: string[] = []
    source.jiraTarget = {
      get: async (id: string) => ({ outcome: 'available', card: { id, key: id, name: 'Accepted', status: 'Done' } }),
      listAttachments: async () => [],
      statusHistory: async () => null,
      transition: async (w: { card_id: string }) => {
        transitionCalls.push(w.card_id)
        return { outcome: 'saved', card: { key: w.card_id, name: 'Accepted', status: 'Done' } as never, receiptId: 'r7' }
      },
      repairTransitionAudit: async () => ({ outcome: 'not-saved', message: 'none' }),
    } as unknown as JiraWork
    const api = new TinsnipsApi(source, new MemoryCardSource('isolated', []), store, dir, new TinsnipsStore(join(dir, 'iso.sqlite')), undefined, {
      whois: async () => ({ Node: { ComputedName: 'demo-phone', Name: 'demo-phone.sample.example.' } }),
      intake: {
        runInspector: async (_s, _t, p) => makeVerdict(p),
        invokeSecondLook: async () => makeSecondLook(pkt, v),
      },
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
      const q = tinsnipsQueueOkSchema.parse(await call('queue?scope=live&wait=1')).data
      const sel = tinsnipsSelectionOkSchema.parse(await call('selection', {
        operation_id: 'sel-r7',
        scope: 'live',
        snapshot_id: q.snapshot_id,
        purpose: 'topic',
        items: q.topics![0]!.cards.map(c => ({
          card_key: c.card_key,
          packet_version: c.packet_version,
          text_version: c.text_version,
          result_version: c.result_version,
          comment_marks: c.comment_marks,
          verdict_at: c.verdict_at,
          question: c.owner_question,
        })),
      })).data

      // Repeat (with the same operation_id) reaches the server first and moves the card once.
      const approveBody = { operation_id: 'op-r7-same', selection_id: sel.selection_id, confirmed: true }
      const repeatRes = tinsnipsOperationOkSchema.parse(await call('approve', approveBody)).data
      expect(repeatRes.items[0]?.result).toBe('accepted')
      expect(transitionCalls).toHaveLength(1)

      // Delayed original arrives late with the exact same operation_id -> returns stored receipt with NO second move.
      const lateOriginalRes = tinsnipsOperationOkSchema.parse(await call('approve', approveBody)).data
      expect(lateOriginalRes).toEqual(repeatRes)
      expect(transitionCalls).toHaveLength(1)
    } finally {
      api.intake?.stop()
      await api.intake?.waitForIdle()
      server.closeAllConnections()
      server.close()
      store.close()
    }
  }, 30_000)
})
