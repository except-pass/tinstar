import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ReviewPacket } from '../../../shared/reviewPacket'
import { installToken } from '../../reconciliation/mcp'
import { TinsnipsApi } from '../api'
import { IsolatedSource } from '../isolated'
import { TinsnipsStore } from '../store'

const tempRoots: string[] = []

export async function removePlaceRoots() {
  for (const root of tempRoots.splice(0)) {
    await rm(root, { recursive: true, force: true })
  }
}

export function makeInventedPacket(overrides: Partial<ReviewPacket> = {}): ReviewPacket {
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

export async function setupPlaceEnv(packets: ReviewPacket[], existingRoot?: string, holds: Record<string, string> = {}) {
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
