import { createServer } from 'node:http'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { onTestFinished, vi } from 'vitest'
import { tinsnipsCardOkSchema, tinsnipsQueueOkSchema } from '../../../shared/tinsnipsApi'
import { INSPECTOR_VERDICT_SCHEMA } from '../../inspector/reviewer/types'
import { JiraWork } from '../../reconciliation/jiraWork'
import { jiraWorkReadback } from '../../reconciliation/workReadback'
import { TinsnipsApi } from '../api'
import { importVerdicts } from '../import'
import { JiraCardSource, MemoryCardSource, packetFromCopy } from '../source'
import { TinsnipsStore } from '../store'
import { seedAutomaticResult } from './liveApi'

export const checkedAt = '2026-01-02T00:00:00.000Z'
const id = 'jira:demo.atlassian.net:10001:51'
export const point = (criterion_id: string) => ({ source_kind: 'listed', criterion_id, method: 'automated_check',
  outcome: { given: 'A timer.', when: 'It is opened.', expect: `Point ${criterion_id} works.`, fails_if: 'It does not.' },
  setup: { environment: 'lab', role: 'tester', data: 'sample', equipment: 'A phone', steps: [] }, proof_required: 'A picture', reviewer: 'inspector',
  owner_reserved: null as string | null, release_checks: [] })
export const pass = (criterion_id: string) => ({ criterion_id, state: 'pass', basis: 'independent', verifier: 'inspector:sample',
  checked_at: checkedAt, evidence_ids: ['opened-comment-1'], note: 'Seen.' })

/** One invented card behind a fake Jira. Inspector's copy and this server's own read are made from the same record. */
export async function importedCard() {
  const root = await mkdtemp(join(tmpdir(), 'review-imported-'))
  const files = [{ id: '71', filename: 'log.txt', size: 9, mimeType: 'text/plain', created: '2026-01-01T09:30:00.000Z', author: { accountId: 'demo' } }]
  const jira = {
    status: 'Ready for Review', title: 'Timer', description: '## Acceptance criteria\n- AC-01: Show the timer in full.\n- AC-02: Update every second.', reads: 0, fails: '', moved: [] as string[], files,
    comments: [{ id: '1', body: 'Submit for Review via Tin Star (demo-mate)\nEvidence: Build: abc1234. Tested on the phone.',
      created: '2026-01-01T10:00:00.000Z', updated: '2026-01-01T10:00:00.000Z', author: { accountId: 'demo' } }] as Array<Record<string, unknown>>,
    history: [{ id: '900', created: '2026-01-01T10:00:00.000Z', to: 'Ready for Review' }],
  }
  const moves = [{ id: '1', name: 'Accept Final', to: { name: 'Done' } }]
  const work = new JiraWork({ mode: 'work', url: 'https://demo.atlassian.net', projectId: '10001', token: 'unused', cloudId: 'demo',
    issueTypes: { Task: '10100' }, blocksLinkTypeId: '10000',
    fields: { owner: 'owner', decisions: 'decisions', blockerType: 'blockerType', blockerTarget: 'blockerTarget', blockerCondition: 'blockerCondition' },
  }, root, (async (raw: string, init?: RequestInit) => {
    const url = new URL(raw)
    const path = url.pathname.split('/rest/api/3/')[1]!
    if (jira.fails && path.includes(jira.fails)) return Response.json({}, { status: 503, headers: { 'Retry-After': '0' } })
    if (path === 'myself') return Response.json({ accountId: 'demo-service' })
    if (path === 'serverInfo') return Response.json({ serverTime: new Date().toISOString() })
    if (path.startsWith('attachment/content/')) return new Response('All fine.')
    const [, , action, commentId] = path.split('/')
    const body = init?.body ? JSON.parse(String(init.body)) : {}
    if (action === 'changelog') {
      jira.reads++
      return Response.json({ startAt: 0, total: jira.history.length, values: jira.history.map(({ to, ...entry }) =>
        ({ ...entry, author: { accountId: 'demo' }, items: [{ field: 'status', fieldId: 'status', fromString: 'In Progress', toString: to }] })) })
    }
    if (action === 'transitions') {
      if (init?.method !== 'POST') return Response.json({ transitions: moves })
      jira.status = moves.find(move => move.id === body.transition.id)!.to.name
      jira.moved.push(jira.status)
      return new Response(null, { status: 204 })
    }
    if (action === 'comment') {
      if (init?.method === 'POST') {
        const now = new Date().toISOString()
        const note = { id: String(jira.comments.length + 1), body: body.body, created: now, updated: now, author: { accountId: 'demo-service' } }
        jira.comments.push(note)
        return Response.json(note)
      }
      return Response.json(commentId ? jira.comments.find(note => note.id === commentId) : { startAt: 0, total: jira.comments.length, comments: jira.comments })
    }
    return Response.json({ id: '51', key: 'DEMO-51', properties: {}, fields: { project: { id: '10001' }, issuetype: { id: '10100' }, summary: jira.title,
      status: { name: jira.status }, description: jira.description, issuelinks: [], attachment: jira.files, assignee: null, updated: checkedAt, duedate: null,
      owner: { value: 'Demo' }, decisions: null, blockerType: null, blockerTarget: null, blockerCondition: null } })
  }) as typeof fetch)
  const store = new TinsnipsStore(join(root, 'live.sqlite'))
  const isolated = new TinsnipsStore(join(root, 'isolated.sqlite'))
  const folder = join(root, 'saved')
  await writeFile(join(root, 'config.json'), JSON.stringify({ ask: { ownerLogins: ['demo'] },
    tinsnips: { liveActions: true, intake: true, no_write_hosts: ['demo-computer'], results: folder } }))

  await mkdir(join(folder, 'cards'), { recursive: true })
  /** What Inspector does: read the card over the other route, judge it, and save both as an automatic result. */
  const check = async (patch: Record<string, unknown> = {}, load = true) => {
    const copy = { ...jiraWorkReadback(await work.get(id, true)), attachments: await work.listAttachments(id),
      implementation_contract: { outcome: 'unavailable', reason: 'No completed contract with that version', versions: [] } }
    const packet = packetFromCopy(JSON.parse(JSON.stringify(copy)))
    const opened_evidence = [{
      evidence_id: 'opened-comment-1',
      criterion_ids: ['AC-01', 'AC-02'],
      role: 'inspector',
      environment: 'isolated',
      reported_by: 'inspector:sample',
      captured_at: checkedAt,
      build_revision: packet.build.revision,
      source: { kind: 'jira_comment', id: '1', url: null },
      access: { status: 'available', reason: null },
      media: [],
    }]
    const verdict = { schema: INSPECTOR_VERDICT_SCHEMA, card_key: 'DEMO-51', review_cycle_id: packet.review_cycle_id, logged_at: checkedAt,
      recommendation: { action: 'accept', eligible: true, intent: 'Accept', destination: 'Done', blockers: [], remaining_question: null, unmet_criterion_ids: [] },
      plan: [point('AC-01'), point('AC-02')], findings: [pass('AC-01'), pass('AC-02')], proposed_verb: 'Accept Final', proposed_next_status: 'Done',
      short_reason: 'Both points work.', exact_consequence: 'Done.', proof_links: [], falsifying_tests: [], effort_saved_estimate: 'None',
      owner_note: { asked_for: 'A timer.', got: 'The timer shows.', not_perfect: null, question: 'Accept this?', more: 'Seen on the phone.' },
      exception_record: { needed: false, key_question: null, proposed_next_action: null }, model: 'sample', sandbox: 'read-only',
      topic: 'Timer', line: 'The timer shows.', ...patch }
    await writeFile(join(folder, 'cards', 'DEMO-51.json'), JSON.stringify({ ...copy, opened_evidence }))
    await writeFile(join(folder, 'results.jsonl'), JSON.stringify({ card_key: 'DEMO-51', review_cycle_id: packet.review_cycle_id,
      build_revision: packet.build.revision, logged_at: checkedAt, verdict }))
    if (!load) return null
    const summary = await importVerdicts(folder, store)
    const saved = store.latestVerdict('DEMO-51')
    // Keep a missing plan missing instead of seeding the card's own plan as the result.
    if (saved) {
      seedAutomaticResult(store, packet, { ...saved, plan: saved.plan ?? [] })
      // Exercise Inspector ranking independently of the placement permission.
      vi.spyOn(store, 'placedCardKeys').mockReturnValue([packet.card_key])
    }
    return summary
  }

  /** The computer at the second address may only read. */
  const device = { address: '192.0.2.10' }
  const source = new JiraCardSource(work, async () => ({ expected: jira.status === 'Ready for Review' ? 1 : 0, complete: true, reason: null,
    targets: jira.status === 'Ready for Review' ? [{ id, key: 'DEMO-51', title: jira.title }] : [] }))
  const api = new TinsnipsApi(source, new MemoryCardSource('isolated', []), store, root, isolated, undefined,
    {
      intake: { reviewsEnabled: false },
      whois: async address => {
        const name = address.startsWith('192.0.2.10') ? 'demo-phone' : 'demo-computer'
        return { Node: { ComputedName: name, Name: name + '.sample.example.' } }
      },
    })
  const server = createServer((req, res) => void api.handle(req, res))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  onTestFinished(async () => {
    server.closeAllConnections()
    server.close()
    store.close()
    isolated.close()
    await rm(root, { recursive: true, force: true })
  })
  const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/api/tinsnips/'
  const call = async (route: string, body?: unknown) => (await fetch(base + route, { method: body ? 'POST' : 'GET', body: JSON.stringify(body),
    headers: { 'Tailscale-User-Login': 'demo', 'X-Tinstar-UI': '1', 'X-Forwarded-For': device.address } })).json()
  const queue = async () => {
    api['snapshots'].live.invalidate('live')
    return tinsnipsQueueOkSchema.parse(await call('queue?scope=live&wait=1')).data
  }
  const row = async () => (await queue()).cards[0]!
  const card = async () => tinsnipsCardOkSchema.parse(await call('card/DEMO-51?scope=live&wait=1')).data
  let operation = 0
  /** The owner taps Approve on the open card. Returns the result, or the refusal. */
  const accept = async (purpose = 'single', beforeConfirm?: () => unknown): Promise<string> => {
    const { snapshot_id, cards } = await queue()
    const chosen = await call('selection', { operation_id: 'select-' + ++operation, scope: 'live', snapshot_id, purpose,
      items: [{ card_key: 'DEMO-51', packet_version: cards[0]?.packet_version ?? 'pkt-unknown', verdict_at: cards[0]?.verdict_at ?? null, question: cards[0]?.owner_question ?? null }] })
    if (!chosen.ok) return chosen.error.code
    await beforeConfirm?.()
    const answer = await call('approve', { operation_id: 'approve-' + operation, selection_id: chosen.data.selection_id, confirmed: true })
    return answer.ok ? answer.data.items[0].result : answer.error.code
  }
  return { root, call, device, jira, store, check, row, card, accept, folder }
}
