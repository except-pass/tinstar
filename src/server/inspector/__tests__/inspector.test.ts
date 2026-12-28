import { afterEach, describe, expect, it, vi } from 'vitest'
import { createServer, type Server } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  assembleReviewPacket,
  attachSharedFixLinks,
  buildQueueReport,
  formatQueueReportMarkdown,
  InspectorReader,
  type AttachmentReadState,
} from '../index'
import {
  isCriterionProven,
  isPacketEligibleForBatch,
  queueReportSchema,
  reviewPacketSchema,
} from '../../../shared/reviewPacket'
import type { VerificationPlan } from '../../../shared/workflow'
import { JiraWork } from '../../reconciliation/jiraWork'
import type { JiraWorkConfig } from '../../reconciliation/config'
import { ReconciliationMcp } from '../../reconciliation/mcp'
import { jiraWorkReadback } from '../../reconciliation/workReadback'
import { log } from '../../logger'
import { seedOriginAllowlist } from '../../api/originAllowlist'
import { buildQueue } from '../../reconciliation/queue'
import { fixtureQueue, fixtureScene } from '../../../../test-fixtures/reconciliation/scenes'
import { buildWorkerLinkReport } from '../../reconciliation/workerLinkReport'
import { TswTendHandler, type TendJiraAdapter } from '../../reconciliation/tswTend'
import type { TswTendConfig } from '../../reconciliation/config'

const basePlan: VerificationPlan = {
  schema: 'tinstar.verification-plan.v1',
  criteria: [
    {
      criterion_id: 'AC-01',
      outcome: {
        given: 'Sample state A',
        when: 'Action A runs',
        expect: 'Expected result A',
        fails_if: 'Failure condition A',
      },
      method: 'automated_check',
      setup: {
        environment: 'isolated-ci',
        role: 'runner',
        data: 'Sample dataset A',
        build: 'rev-1',
        equipment: 'Node 22',
        steps: ['Run automated check A'],
      },
      proof_required: 'Test log for AC-01',
      reviewer: 'inspector:review-bot',
      owner_reserved: null,
      release_checks: [],
    },
    {
      criterion_id: 'AC-02',
      outcome: {
        given: 'Sample state B',
        when: 'Action B runs',
        expect: 'Expected result B',
        fails_if: 'Failure condition B',
      },
      method: 'independent_test',
      setup: {
        environment: 'staging-web',
        role: 'reviewer',
        data: 'Sample dataset B',
        build: 'rev-1',
        equipment: 'Headless browser',
        steps: ['Verify behavior B independently'],
      },
      proof_required: 'Attachment trace for AC-02',
      reviewer: 'inspector:review-bot',
      owner_reserved: null,
      release_checks: [],
    },
  ],
}

const jiraWorkConfig: JiraWorkConfig = {
  mode: 'work',
  url: 'https://example.atlassian.net',
  cloudId: '11111111-2222-4333-8444-555555555555',
  projectId: '10001',
  issueTypes: { Task: '10100', Epic: '10101' },
  fields: {
    owner: 'customfield_10010',
    decisions: 'customfield_10011',
    blockerType: 'customfield_10012',
    blockerTarget: 'customfield_10013',
    blockerCondition: 'customfield_10014',
  },
  blocksLinkTypeId: '10000',
  token: 'fixture-jira-token',
}

const servers: Server[] = []
const dirs: string[] = []

afterEach(async () => {
  while (servers.length) {
    const server = servers.pop()!
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
  while (dirs.length) {
    await rm(dirs.pop()!, { recursive: true, force: true })
  }
})

describe('Inspector assembler', () => {
  it('retrieves comment & attachment proof, marks missing proof as missing, and flags inaccessible attachments without calling them missing', () => {
    const card = {
      id: 'jira:example.atlassian.net:10001:425',
      key: 'DEMO-425',
      title: 'Verify comment and attachment evidence',
      status: 'Ready for Review',
      url: 'https://example.atlassian.net/browse/DEMO-425',
      updated_at: '2026-12-22T14:00:00Z',
      owner: 'Firstmate',
      assignee: null,
      description: 'Verification target',
      links: [],
    }

    const packet = assembleReviewPacket({
      card,
      contract: { hash: 'a'.repeat(64), verification_plan: basePlan },
      comments: {
        items: [
          {
            id: '101',
            body: '[independent check] AC-01 PASS on build: rev-1 env: isolated-ci',
            created_at: '2026-12-22T13:50:00Z',
            author: 'inspector:review-bot',
            kind: 'independent_check',
            criterion_ids: ['AC-01'],
            outcome: 'pass',
            build_revision: 'rev-1',
            environment: 'isolated-ci',
          },
        ],
        complete: true,
      },
      attachments: {
        status: 'available',
        items: [
          {
            id: '9001',
            filename: 'ac02-trace.log',
            mime_type: 'text/plain',
            size: 120,
            created_at: '2026-12-22T13:55:00Z',
            author: 'worker:builder-1',
            access: 'inaccessible',
            access_reason: 'HTTP 403 from attachment store',
            criterion_ids: ['AC-02'],
            build_revision: 'rev-1',
          },
        ],
      },
      assembled_at: '2026-12-22T14:05:00Z',
    })

    expect(reviewPacketSchema.parse(packet)).toBeTruthy()
    expect(packet.import_kind).toBe('live')
    expect(isCriterionProven(packet, 'AC-01')).toBe(true)
    expect(packet.findings.find(f => f.criterion_id === 'AC-02')?.state).toBe('inaccessible')
    expect(packet.recommendation.action).toBe('gathering')
    expect(packet.recommendation.eligible).toBe(false)

    // With complete comments and empty attachment inventory, missing AC-02 is marked missing (not pass or blank)
    const missingPacket = assembleReviewPacket({
      card: { ...card, key: 'DEMO-470', id: 'jira:example.atlassian.net:10001:470' },
      contract: { hash: 'b'.repeat(64), verification_plan: basePlan },
      comments: { items: [], complete: true },
      attachments: { status: 'available', items: [] },
      assembled_at: '2026-12-22T14:05:00Z',
    })
    expect(missingPacket.findings.map(f => f.state)).toEqual(['missing', 'missing'])

    // When attachment route is not deployed yet, never call unverified criteria "missing"
    const notReadablePacket = assembleReviewPacket({
      card: { ...card, key: 'DEMO-470', id: 'jira:example.atlassian.net:10001:470' },
      contract: { hash: 'b'.repeat(64), verification_plan: basePlan },
      comments: { items: [], complete: true },
      attachments: { status: 'not_readable_yet', reason: 'Attachments not readable yet' },
      assembled_at: '2026-12-22T14:05:00Z',
    })
    expect(notReadablePacket.findings.map(f => f.state)).toEqual(['unknown', 'unknown'])

    // When comments are truncated, never call unverified criteria "missing"
    const truncatedComments = assembleReviewPacket({
      card,
      contract: { hash: 'a'.repeat(64), verification_plan: basePlan },
      comments: { items: [], complete: false, truncated_reason: 'Truncated at 50' },
      attachments: { status: 'available', items: [] },
      assembled_at: '2026-12-22T14:05:00Z',
    })
    expect(truncatedComments.findings.map(f => f.state)).toEqual(['unknown', 'unknown'])
  })

  it('keeps reported, independent, owner-reserved, waived, blocked, substitute, stale, and inferred states distinct', () => {
    const ownerPlan: VerificationPlan = {
      schema: 'tinstar.verification-plan.v1',
      criteria: [
        basePlan.criteria[0]!,
        {
          ...basePlan.criteria[1]!,
          criterion_id: 'AC-02',
          owner_reserved: 'Only the owner may judge visual parity.',
        },
        { ...basePlan.criteria[0]!, criterion_id: 'AC-03' },
        { ...basePlan.criteria[0]!, criterion_id: 'AC-04' },
        { ...basePlan.criteria[0]!, criterion_id: 'AC-05' },
        { ...basePlan.criteria[0]!, criterion_id: 'AC-06' },
      ],
    }

    const packet = assembleReviewPacket({
      card: {
        id: 'jira:example.atlassian.net:10001:505',
        key: 'DEMO-505',
        title: 'Mixed evidence states',
        status: 'Ready for Review',
        updated_at: '2026-12-22T14:00:00Z',
        links: [],
      },
      contract: {
        hash: 'c'.repeat(64),
        verification_plan: ownerPlan,
        criterion_changed_at: { 'AC-06': '2026-12-22T13:15:00Z' },
      },
      build: { kind: 'web', revision: 'rev-2', url: 'https://demo.example.com/builds/rev-2' },
      comments: {
        complete: true,
        items: [
          {
            id: '1',
            body: 'Worker report: AC-01 PASS on build: rev-2',
            created_at: '2026-12-22T13:30:00Z',
            author: 'worker:builder-1',
            kind: 'worker_report',
            criterion_ids: ['AC-01'],
            outcome: 'pass',
            build_revision: 'rev-2',
          },
          {
            id: '2',
            body: 'Captured screenshot for AC-02 build: rev-2',
            created_at: '2026-12-22T13:35:00Z',
            author: 'inspector:review-bot',
            kind: 'independent_check',
            criterion_ids: ['AC-02'],
            build_revision: 'rev-2',
          },
          {
            id: '3',
            body: 'Waive AC-03: legacy Safari tested manually by owner on rev-2',
            created_at: '2026-12-22T13:40:00Z',
            author: 'owner:demo-owner',
            kind: 'waiver',
            criterion_ids: ['AC-03'],
            waiver: { source: 'owner:demo-owner', scope: 'AC-03 single cycle waiver' },
            build_revision: 'rev-2',
          },
          {
            id: '4',
            body: 'AC-04 blocked by lab rig maintenance',
            created_at: '2026-12-22T13:45:00Z',
            author: 'inspector:review-bot',
            kind: 'blocker',
            criterion_ids: ['AC-04'],
            outcome: 'blocked',
            build_revision: 'rev-2',
          },
          {
            id: '5',
            body: 'AC-05 ran on simulator substitute only',
            created_at: '2026-12-22T13:46:00Z',
            author: 'worker:builder-1',
            kind: 'substitute',
            criterion_ids: ['AC-05'],
            outcome: 'substitute',
            build_revision: 'rev-2',
          },
          {
            id: '6',
            body: 'AC-06 passed before revision on rev-2',
            created_at: '2026-12-22T13:00:00Z',
            author: 'inspector:review-bot',
            kind: 'independent_check',
            criterion_ids: ['AC-06'],
            outcome: 'pass',
            build_revision: 'rev-2',
          },
        ],
      },
      attachments: { status: 'available', items: [] },
      assembled_at: '2026-12-22T14:00:00Z',
    })

    const byId = (id: string) => packet.findings.find(f => f.criterion_id === id)!
    expect(byId('AC-01')).toMatchObject({ state: 'pass', basis: 'reported' })
    expect(isCriterionProven(packet, 'AC-01')).toBe(false)
    expect(byId('AC-02')).toMatchObject({ state: 'unknown' })
    expect(byId('AC-03')).toMatchObject({ state: 'waived', waiver: { source: 'owner:demo-owner', scope: 'AC-03 single cycle waiver' } })
    expect(byId('AC-04')).toMatchObject({ state: 'blocked' })
    expect(byId('AC-05')).toMatchObject({ state: 'substitute' })
    expect(byId('AC-06')).toMatchObject({ state: 'stale' })
    expect(isPacketEligibleForBatch(packet)).toBe(false)

    // Legacy card without verification_plan is marked inferred
    const inferred = assembleReviewPacket({
      card: {
        id: 'jira:example.atlassian.net:10001:107',
        key: 'DEMO-107',
        title: 'Legacy review card',
        status: 'Ready for Review',
        updated_at: '2026-12-22T12:00:00Z',
        description: '- unrelated\n## Acceptance criteria\n1. Export CSV works\n2. Totals match\n## Notes\n- unrelated',
      },
      comments: { items: [], complete: true },
      attachments: { status: 'available', items: [] },
    })
    expect(inferred.import_kind).toBe('inferred')
    expect(inferred.contract_version).toBeNull()
    expect(inferred.plan.map(c => c.criterion_id)).toEqual(['AC-01', 'AC-02'])
  })

  it('keeps both card links and separate behavior checks when two cards share one PR fix', () => {
    const sharedPr = 'https://github.com/example/repo/pull/405'
    const singleCriterionPlan: VerificationPlan = {
      schema: 'tinstar.verification-plan.v1',
      criteria: [basePlan.criteria[0]!],
    }

    const p1 = assembleReviewPacket({
      card: {
        id: 'jira:example.atlassian.net:10001:431',
        key: 'DEMO-431',
        title: 'First card sharing fix',
        status: 'Ready for Review',
        updated_at: '2026-12-22T14:00:00Z',
        links: [{ label: 'relates to', target_key: 'DEMO-432' }],
      },
      contract: { hash: 'd'.repeat(64), verification_plan: singleCriterionPlan },
      build: { kind: 'pr', revision: 'rev-shared-405', url: sharedPr },
      comments: {
        complete: true,
        items: [
          {
            id: '11',
            body: `Independent check PASS on ${sharedPr} build: rev-shared-405`,
            created_at: '2026-12-22T13:55:00Z',
            author: 'inspector:review-bot',
            kind: 'independent_check',
            criterion_ids: ['AC-01'],
            outcome: 'pass',
            build_revision: 'rev-shared-405',
          },
        ],
      },
      attachments: { status: 'available', items: [] },
      assembled_at: '2026-12-22T14:00:00Z',
    })

    const p2 = assembleReviewPacket({
      card: {
        id: 'jira:example.atlassian.net:10001:432',
        key: 'DEMO-432',
        title: 'Second card sharing fix',
        status: 'Ready for Review',
        updated_at: '2026-12-22T14:00:00Z',
        links: [],
      },
      contract: { hash: 'e'.repeat(64), verification_plan: singleCriterionPlan },
      build: { kind: 'pr', revision: 'rev-shared-405', url: sharedPr },
      comments: { complete: true, items: [] },
      attachments: { status: 'available', items: [] },
      assembled_at: '2026-12-22T14:00:00Z',
    })

    const linked = attachSharedFixLinks([p1, p2])
    expect(linked[0]!.related_cards.some(r => r.key === 'DEMO-432')).toBe(true)
    expect(linked[1]!.related_cards.some(r => r.key === 'DEMO-431' && r.reason === 'same fix')).toBe(true)
    expect(linked[0]!.recommendation.action).toBe('accept')
    expect(linked[1]!.findings[0]!.state).toBe('missing')
    expect(linked[1]!.recommendation.action).toBe('gathering')
  })

  it('demonstrates interrupted paging, replaced build staleness, and counts in queue reports', () => {
    const singlePlan: VerificationPlan = {
      schema: 'tinstar.verification-plan.v1',
      criteria: [basePlan.criteria[0]!],
    }

    const foundPacket = assembleReviewPacket({
      card: { id: 'jira:example.atlassian.net:10001:101', key: 'DEMO-101', title: 'Found card', status: 'Ready for Review', updated_at: '2026-12-22T14:00:00Z' },
      contract: { hash: 'a'.repeat(64), verification_plan: singlePlan },
      build: { kind: 'backend', revision: 'rev-1', url: null },
      comments: {
        complete: true,
        items: [{
          id: '1', body: 'Independent check PASS', created_at: '2026-12-22T13:55:00Z',
          author: 'inspector:review-bot', kind: 'independent_check', criterion_ids: ['AC-01'], outcome: 'pass', build_revision: 'rev-1',
        }],
      },
      attachments: { status: 'available', items: [] },
      assembled_at: '2026-12-22T14:00:00Z',
    })

    // Replaced build: evidence was on rev-1, current build is rev-2
    const stalePacket = assembleReviewPacket({
      card: { id: 'jira:example.atlassian.net:10001:106', key: 'DEMO-106', title: 'Replaced build card', status: 'Ready for Review', updated_at: '2026-12-22T14:05:00Z' },
      contract: { hash: 'b'.repeat(64), verification_plan: singlePlan },
      build: { kind: 'backend', revision: 'rev-2', url: null },
      comments: {
        complete: true,
        items: [{
          id: '2', body: 'Independent check PASS on rev-1', created_at: '2026-12-22T13:00:00Z',
          author: 'inspector:review-bot', kind: 'independent_check', criterion_ids: ['AC-01'], outcome: 'pass', build_revision: 'rev-1',
        }],
      },
      attachments: { status: 'available', items: [] },
      assembled_at: '2026-12-22T14:06:00Z',
    })

    const report = buildQueueReport({
      snapshot_id: 'snap-demo-1',
      taken_at: '2026-12-22T14:10:00Z',
      expected: 4,
      paging_complete: false,
      paging_reason: 'Paging interrupted at offset 3 (HTTP 429)',
      entries: [
        { card_key: 'DEMO-101', card_title: 'Found card', packet: foundPacket },
        { card_key: 'DEMO-106', card_title: 'Replaced build card', packet: stalePacket },
        { card_key: 'DEMO-111', card_title: 'Failed card', error: 'HTTP 502 from board' },
      ],
    })

    expect(queueReportSchema.parse(report)).toBeTruthy()
    expect(report.coverage).toEqual({
      complete: false,
      expected: 4,
      read: 3,
      reason: 'Paging interrupted at offset 3 (HTTP 429); Read 3 of 4 expected cards; 1 card read(s) failed',
    })
    expect(report.counts).toEqual({ found: 2, inaccessible: 0, incomplete: 0, stale: 1, failed: 1 })
    const md = formatQueueReportMarkdown(report)
    expect(md).toContain('Counts: found=2 inaccessible=0 incomplete=0 stale=1 failed=1')
    expect(md).toContain('DEMO-106 | stale |')
  })

  it('paginates every comment in InspectorReader and bounds concurrency to <= 4', async () => {
    let activeReads = 0
    let maxConcurrent = 0
    const commentsPage1 = Array.from({ length: 50 }, (_, idx) => ({
      id: String(1000 + idx),
      body: `Note ${idx}`,
      created: '2026-12-22T13:00:00.000Z',
      author: { accountId: 'worker-1' },
    }))
    const commentsPage2 = [{
      id: '1050',
      body: '[independent check] AC-01 PASS build: rev-9 token=private-value https://example.org/proof?sig=hidden-signature',
      created: '2026-12-22T13:55:00.000Z',
      author: { accountId: 'inspector:review-bot' },
    }]

    const fetcher: typeof fetch = async (input) => {
      const parsed = new URL(String(input))
      const path = parsed.pathname.replace(/^.*\/rest\/api\/3\//, '')
      if (path.startsWith('issue/') && !path.includes('/comment') && !path.includes('/changelog')) {
        activeReads++
        maxConcurrent = Math.max(maxConcurrent, activeReads)
        await new Promise(resolve => setTimeout(resolve, 10))
        activeReads--
        const issueId = path.split('/')[1]!
        return Response.json({
          id: issueId,
          key: `DEMO-${issueId}`,
          fields: {
            project: { id: '10001', key: 'DEMO' },
            issuetype: { id: '10100', name: 'Task' },
            summary: `Card ${issueId}`,
            parent: { key: 'DEMO-10', fields: { issuetype: { name: 'Epic' }, summary: 'Reliable exports' } },
            status: { id: '10078', name: 'Ready for Review' },
            updated: '2026-12-22T14:00:00.000Z',
            duedate: null,
            labels: [],
            assignee: null,
            description: { type: 'doc', version: 1, content: [
              { type: 'heading', content: [{ type: 'text', text: 'Acceptance criteria' }] },
              { type: 'paragraph', content: [{ type: 'text', text: 'AC-01: Must handle:' }] },
              { type: 'paragraph', content: [{ type: 'text', text: 'Given user signs in:' }] },
              { type: 'heading', content: [{ type: 'text', text: 'Other information' }] },
              { type: 'paragraph', content: [{ type: 'text', text: 'Unrelated text' }] },
            ] },
            issuelinks: [],
            attachment: [
              { id: '501', filename: 'proof.txt', mimeType: 'text/plain', size: 15, created: '2026-12-22T13:50:00.000Z', author: { displayName: 'worker' } },
              { id: '502', filename: 'large.log', mimeType: 'text/plain', size: 65537 },
              { id: '503', filename: 'stream.json', mimeType: 'application/json' },
            ],
            customfield_10010: { value: 'Firstmate' },
            customfield_10011: '',
            customfield_10012: null,
            customfield_10013: null,
            customfield_10014: null,
          },
          properties: {},
        })
      }
      if (path.endsWith('/comment')) {
        const startAt = Number(parsed.searchParams.get('startAt') ?? '0')
        return Response.json(
          startAt === 0
            ? { startAt: 0, total: 51, comments: commentsPage1 }
            : { startAt: 50, total: 51, comments: commentsPage2 },
        )
      }
      if (path.endsWith('/changelog')) {
        return Response.json({ startAt: 0, total: 0, values: [] })
      }
      if (path === 'attachment/content/503') return new Response('x'.repeat(65537))
      if (path === 'attachment/content/501') {
        return new Response('AC-01 PASS rev-9', { status: 200 })
      }
      throw new Error(`Unexpected path: ${path}`)
    }

    const root = await mkdtemp(join(tmpdir(), 'inspector-reader-'))
    dirs.push(root)
    const jira = new JiraWork(jiraWorkConfig, root, fetcher)
    const reader = new InspectorReader(jira, {
      readImplementationContract: async () => ({
        outcome: 'available',
        manifest: { version: 'v1', revision_id: 'initial', hash: 'f'.repeat(64) },
        verification_plan: { schema: 'tinstar.verification-plan.v1', criteria: [basePlan.criteria[0]!] },
      }),
    })

    const targets = Array.from({ length: 6 }, (_, i) => ({
      id: `jira:example.atlassian.net:10001:${200 + i}`,
      key: `DEMO-${200 + i}`,
      title: `Card ${200 + i}`,
    }))

    const { report, packets } = await reader.readQueue(
      targets,
      { expected: 6, paging_complete: true },
      { snapshot_id: 'snap-reader-1', concurrency: 8, read_attachment_previews: true },
    )
    expect(JSON.stringify(packets)).not.toMatch(/private-value|hidden-signature/)
    const failed = await new InspectorReader(jira, {
      readImplementationContract: async () => ({ outcome: 'unavailable', code: 'source-unavailable', message: 'secret=private-value' }),
    }).readQueue(targets.slice(0, 1), { expected: 1, paging_complete: true }, { snapshot_id: 'failed' })
    expect(failed.report.counts.failed).toBe(1)
    expect(failed.report.cards[0]?.error).toContain('source-unavailable')
    expect(JSON.stringify(failed)).not.toContain('private-value')
    const inferred = await new InspectorReader(jira).readCard(targets[0]!.id)
    expect(inferred.plan.map(c => c.outcome.expect)).toEqual(['Must handle:', 'Given user signs in:'])
    const ordinary = await jira.get(targets[0]!.id, false)
    expect(ordinary.card?.description).toBe('Acceptance criteria\nAC-01: Must handle:\nGiven user signs in:\nOther information\nUnrelated text')
    expect(maxConcurrent).toBeLessThanOrEqual(4)
    expect(packets).toHaveLength(6)
    expect(packets[0]?.design_context?.original.epic).toMatchObject({ state: 'assigned', key: 'DEMO-10', title: 'Reliable exports' })
    expect(report.counts.found).toBe(6)
    expect(report.counts.inaccessible).toBe(0)
    for (const id of ['att-502', 'att-503']) {
      expect(packets[0]!.evidence.find(e => e.evidence_id === id)?.access.status).toBe('available')
    }
    expect(packets[0]!.evidence.some(ev => ev.evidence_id === 'comment-1050')).toBe(true)
    expect(packets[0]!.evidence.some(ev => ev.evidence_id === 'att-501')).toBe(true)
  })

  const card = { id: '101', key: 'DEMO-101', title: 'Legacy title', status: 'Review', updated_at: '2026-12-22T14:00:00Z' }
  const old = '2026-12-22T12:00:00Z'
  const recent = '2026-12-22T13:00:00Z'
  const attachment = { id: '11', filename: 'proof.png', size: 12, mime_type: 'image/png', created_at: old, author: null, access: 'available' as const }

  function logPacket(content: string, plan = basePlan) {
    return assembleReviewPacket({
      card, contract: { verification_plan: plan },
      comments: { complete: true, items: [] },
      attachments: { status: 'available', items: [{
        ...attachment, filename: 'checks.log', mime_type: 'text/plain', build_revision: 'rev-2', content_text: content,
      }] },
    })
  }

  it('keeps a recovered regression local to its section and leaves descriptions undecided', () => {
    const plan = { ...basePlan, criteria: ['load', 'edit', 'sort', 'undo', 'save'].map(criterion_id =>
      ({ ...basePlan.criteria[0]!, criterion_id })) }
    const packet = logPacket([
      '## load', 'Opened the sample dataset.',
      '## edit', 'Changed a label.',
      '## sort', 'Order check FAILED (`b !== a`) before fix, PASSED (`8ms`) after it.',
      '## undo', 'Restored the label.',
      '## save', 'Wrote the updated dataset.',
    ].join('\n'), plan)
    expect(packet.findings.map(f => f.state)).toEqual(['unknown', 'unknown', 'pass', 'unknown', 'unknown'])
    expect(packet.recommendation.action).toBe('gathering')
    expect(packet.evidence).toHaveLength(1)
  })

  it('quotes the masked failing line only for the affected section', () => {
    const packet = logPacket('## AC-01\nPASS\n## AC-02\nChecking rows\nFAIL row count token=sample-value\nFinished')
    expect(packet.findings.map(f => f.state)).toEqual(['pass', 'fail'])
    expect(packet.findings[1]?.note).toContain('FAIL row count token=[credential omitted]')
    expect(packet.findings[1]?.note).not.toContain('Finished')
    expect(JSON.stringify(packet)).not.toContain('sample-value')
  })

  it.each([
    ['build | FAILED before fix, PASSED after fix', 'pass'],
    ['FAILED on the original, PASSED after the fix', 'fail'],
    ['FAILED on the original code, PASSED after the fix', 'pass'],
    ['FAILED `unexpected order` before the change, PASSED', 'pass'],
    ['Baseline: FAILED, now PASSED', 'fail'],
    ['FAILED before fix, passed after fix', 'fail'],
    ['FAILED before fix, did not PASS', 'fail'],
    ['FAILED before fix, waiting for a first pass review', 'fail'],
    ['FAILED before fix', 'fail'],
    ['PASSED before fix, FAILED after fix', 'fail'],
    ['PASSED before fix, failed after fix', 'fail'],
    ['FAILED after fix, baseline PASSED', 'fail'],
    ['FAILED, baseline PASSED', 'fail'],
    ['FAILED before fix, PASSED after fix, then FAILED again', 'fail'],
    ['FAILED before fix\nPASSED', 'fail'],
    ['FAILED, before fix PASSED', 'fail'],
    ['FAILED; before the change PASSED', 'fail'],
    ['FAILED, on the original PASSED', 'fail'],
    ['Baseline: FAILED (expected 1, got 2) after fix, PASSED', 'fail'],
    ['FAILED (`[1, 2] !== [2, 1]`) before fix, PASSED', 'pass'],
    ['PASSED before the change, failed after the change', 'fail'],
    ['Baseline: FAILED after the patch, PASSED', 'fail'],
    ['FAILED before the patch; PASSED after the patch', 'pass'],
    ['FAILED before the change, PASSED', 'pass'],
    ['Original code: FAILED, PASSED', 'fail'],
    ['FAILED "before fix", PASSED', 'fail'],
    ['FAILED `before fix`, PASSED', 'fail'],
    ['FAILED (before fix), PASSED', 'fail'],
    ['FAILED before fix, PASSED, PASSED', 'fail'],
    ['FAILED "PASSED"', 'fail'],
    ['"FAILED" (FAIL) `FAILED` PASS', 'fail'],
    ['FAILED (`2 !== 3`) before fix, PASSED (`11.6ms`)', 'pass'],
    ['- New unit test (`failed purge waits 30s after each failure`): FAILED (`2 !== 3`) before fix, PASSED (`11.6ms`) on PR #12; 3/3 live disposable-database scenarios passed in PR #12.', 'pass'],
    ['- New unit test (`failed purge waits 30s after each failure`): FAILED (`2 !== 3`) before fix, PASSED (`11.6ms`) on PR #12; 2 checks failed.', 'fail'],
    ['FAILED before fix, PASSED; 0/0 live scenarios passed.', 'fail'],
    ['FAILED before fix, PASSED; 0/3 live scenarios passed.', 'fail'],
    ['FAILED before fix, PASSED; 2/3 live scenarios passed.', 'fail'],
    ['FAILED before fix, PASSED; 2 failures.', 'fail'],
    ['FAILED before fix, PASSED; still failing', 'fail'],
    ['FAILED before fix, PASSED; still broken', 'fail'],
    ['After the fix, FAILED before fix, PASSED', 'fail'],
    ['Did not pass after fix, FAILED before fix, PASSED', 'fail'],
    ['FAILED before fix, PASSED (2 tests failed)', 'fail'],
    ['FAILED before fix, PASSED (did not pass)', 'fail'],
    ['FAILED (after the fix) before fix, PASSED', 'fail'],
    ['FAILED before fix, PASSED but still broken', 'fail'],
    ['FAIL: invalid token passed to handler', 'fail'],
    ['not ok 1 - null value passed', 'fail'],
    ['FAIL: wrong order, tests passed', 'fail'],
    ['not ok 3 - row order', 'fail'],
  ])('reads the current result of %s without changing the other criterion', (line, state) => {
    const packet = logPacket(`AC-01\n${line}\nAC-02: unchanged`)
    expect(packet.findings.map(f => f.state)).toEqual([state, 'unknown'])
    if (state === 'fail') expect(packet.findings[0]?.note).toContain(line.split('\n')[0])
  })

  it.each([
    'FAIL setup\n## AC-01\nPASS\n## AC-02\nNo observations',
    'AC-01: PASS\nAC-02: PASS\nFAIL setup',
  ])('applies a failure outside criterion sections to all named criteria in %s', text => {
    const packet = logPacket(text)
    expect(packet.findings.map(f => f.state)).toEqual(['fail', 'fail'])
    for (const finding of packet.findings) expect(finding.note).toContain('FAIL setup')
  })

  function commentPacket(body: string, plan = basePlan) {
    return assembleReviewPacket({
      card, contract: { verification_plan: plan },
      comments: { complete: true, items: [{ id: 'check', created_at: recent, body, build_revision: 'rev-2' }] },
      attachments: { status: 'available', items: [] },
    })
  }

  it.each([
    'PASS src/a.test.ts\nFAIL src/b.test.ts\nTests: 1 failed, 12 passed, 13 total',
    'Chrome: PASS\nSafari: FAIL',
    'FAIL: e2e\n12 unit tests passed.',
    'FAIL: smoke\nStatus: passed, 1 failed',
    'FAIL src/app.test.ts\nTests: 1 failed, 12 passed, 13 total',
    '1 failed, 12 passed',
    '1 failed, 12 tests passed',
    'FAIL: step 2 passed invalid token',
    'FAIL: 3 passed to handler',
    'FAIL: test passed null to handler',
    'FAIL: check passed to the handler',
  ])('keeps a failed run despite counts or prose in %s', result => {
    const text = `## AC-01\n${result}`
    for (const packet of [commentPacket(text), logPacket(text)]) {
      expect(packet.findings[0]?.state).toBe('fail')
      expect(packet.recommendation.action).toBe('return')
    }
  })

  it.each([
    'Existing checks: PASS',
    'Second check FAILED before the patch, PASSED',
  ])('accepts independent recoveries alongside %s', other => {
    const text = ['## AC-01', other, 'Order check FAILED (`b !== a`) before fix, PASSED (`8ms`) after it.'].join('\n')
    for (const packet of [commentPacket(text), logPacket(text)]) {
      expect(packet.findings[0]?.state).toBe('pass')
    }
  })

  it('quotes the remaining failure after a recovered check', () => {
    const text = '## AC-01\nFAILED before fix, PASSED\nFAIL: setup crashed'
    for (const packet of [commentPacket(text), logPacket(text)]) {
      expect(packet.findings[0]).toMatchObject({ state: 'fail', note: 'FAIL: setup crashed' })
    }
  })

  it.each([
    ['FAIL: setup crashed', 'fail'],
    ['Waiver: legacy Safari skipped', 'waived'],
  ])('ends an inline failure before shared text %s', (shared, state) => {
    const packet = commentPacket(`AC-01: PASS (2 tests failed)\n${shared}\n## AC-02\nPASS`)
    expect(packet.findings.map(f => f.state)).toEqual(['fail', state])
  })

  it.each(['AC-01: Safari FAIL — waived', 'AC-01: Firefox PASS, Safari FAIL — waived'])(
    'honors a structured waiver for %s', body => {
      const packet = assembleReviewPacket({
        card, contract: { verification_plan: basePlan },
        comments: { complete: true, items: [{
          id: 'check', created_at: recent, build_revision: 'rev-2', kind: 'waiver', body,
          waiver: { source: 'owner', scope: 'Safari only' },
        }] },
        attachments: { status: 'available', items: [] },
      })
      expect(packet.findings[0]?.state).toBe('waived')
    },
  )

  it.each([
    ['AC-01: PASS (simulation only)', 'substitute'],
    ['AC-01: PASS (substitute evidence)', 'substitute'],
    ['AC-01 (simulation only)', 'substitute'],
    ['AC-01: PASS (2 tests failed)', 'fail'],
    ['AC-01: PASS (FAILED on Safari)', 'fail'],
    ['AC-01 (FAIL)', 'fail'],
    ['AC-01: `FAIL: timeout`', 'fail'],
    ['AC-01: "FAIL: 500"', 'fail'],
    ['## AC-01\nPassed an empty payload.\nFAIL: returned 200', 'fail'],
    ['AC-01: PASS (0 tests failed)', 'pass'],
  ])('distinguishes examples and qualifiers in %s', (text, state) => {
    for (const packet of [logPacket(text), commentPacket(text)]) {
      expect(packet.findings[0]?.state).toBe(state)
    }
  })

  it.each([
    ['## AC-01\nOK\n## AC-02\nObserved B (1 failed)', 'pass', 'fail'],
    ['## AC-01\nOK\n## AC-02\nObserved B (not ok 1 - row order)', 'pass', 'fail'],
    ['## AC-01\nOK\n## AC-02\nObserved B ("check failed")', 'pass', 'fail'],
    ['## AC-01\nPASS\n## AC-02\nObserved B\n## Summary\nFAIL: AC-02 crashed', 'pass', 'fail'],
    ['## Results for AC-01 and AC-02\n- AC-01: PASS\n- AC-02: FAIL', 'pass', 'fail'],
    ['## AC-01\nPASS\n## AC-02\nNo observations\n## Summary\nFAIL setup', 'fail', 'fail'],
    ['AC-01\nPASS\nAC-02\nNo observations\n## Summary\nFAIL setup', 'fail', 'fail'],
    ['## AC-01\nObserved A\n## AC-02\nObserved B\n# Summary\nOverall run: PASS', 'unknown', 'unknown'],
    ['## AC-01\nAC-02 fixture was loaded first.\nFAIL: wrong order\n## AC-02\nPASS', 'fail', 'pass'],
    ['## AC-01\nAC-01: ran regression test\nFAIL: wrong order\n## AC-02\nObserved B', 'fail', 'unknown'],
    ['## AC-01\nAC-02 and\nPASS\n## AC-02\nObserved B', 'pass', 'unknown'],
    ['Test AC-01: PASS\nTest AC-02: FAIL', 'fail', 'fail'],
    ['AC-01\nVerified against AC-02\nPASS', 'pass', 'missing'],
    ['AC-01\nVerified against AC-02\nFAIL: wrong order\nAC-02\nPASS', 'fail', 'pass'],
    ['AC-01:\nFAIL: broke when AC-02 fixture was loaded\nAC-02\nPASS', 'fail', 'pass'],
    ['AC-01\nNote: AC-02 fixture loaded; PASS\nAC-02\nObserved B', 'pass', 'unknown'],
    ['Note: using AC-02 fixture.\n## AC-01\nPASS', 'pass', 'missing'],
    ['## AC-01\nProof not generated: blocked on AC-02 fixture\n## AC-02\nPASS', 'not_generated', 'pass'],
    ['## AC-01\nProof missing: blocked on AC-02 fixture\n## AC-02\nPASS', 'missing', 'pass'],
    ['# AC-01: FAIL\n## AC-02\nPASS', 'fail', 'pass'],
    ['# AC-01: FAIL\n- AC-02: PASS', 'fail', 'pass'],
    ['# Check AC-01\nObserved A\n# Check AC-02\nPASS', 'unknown', 'pass'],
    ['# AC-01: Regression check\n## AC-01\nPASS\n## AC-02\nFAIL', 'pass', 'fail'],
    ['## Verification for AC-02\n### AC-01\nFAIL: crash\n### AC-02\nPASS', 'fail', 'pass'],
    ['## Regression check for AC-01\n- AC-01: PASS\n- AC-02: FAIL', 'pass', 'fail'],
    ['- AC-01: PASS\n- AC-02: Observed B\nFAIL setup', 'fail', 'fail'],
    ['# Verification for AC-02\n## AC-01\nFAIL: crash\n## AC-02\nPASS', 'fail', 'pass'],
    ['# Regression check for AC-01\n- AC-01: PASS\n- AC-02: FAIL', 'pass', 'fail'],
    ['# Regression check for AC-01\n## AC-01\nPASS\n## AC-02\nFAIL: wrong order', 'pass', 'fail'],
    ['## Results for AC-01 and AC-02\n### AC-01\nPASS\n### AC-02\nFAIL: wrong order', 'pass', 'fail'],
    ['## Check AC-01\nPASS\n## Check AC-02\nFAIL', 'pass', 'fail'],
    ['## AC-01\nObserved A\n## Check AC-02\nPASS', 'unknown', 'pass'],
    ['1. AC-01: PASS\n2. AC-02: FAIL', 'pass', 'fail'],
    ['- [x] AC-01: PASS\n- [ ] AC-02: FAIL', 'pass', 'fail'],
    ['## AC-01\nnot ok 1 - row order\n## AC-02\nOK', 'fail', 'pass'],
  ])('reads titled sections and list results in %s', (text, first, second) => {
    for (const packet of [logPacket(text), commentPacket(text)]) {
      expect(packet.findings.map(f => f.state)).toEqual([first, second])
    }
  })

  it.each([
    ['Summary:\nRun complete.\nAC-01\nPASS\nAC-02 supplied the input. FAIL: count mismatch\nAC-02\nPASS', 'fail', 'pass'],
    ['## Summary for AC-01\nPASS\nAC-02 supplied the input. FAIL: count mismatch\n## AC-02\nPASS', 'fail', 'pass'],
    ['## AC-01\nPASS\nAC-02 passed an empty payload. FAIL: returned 200\n## AC-02\nPASS', 'fail', 'pass'],
    ['## AC-01\nAC-02 passed the sample input. PASS\n## AC-02\nObserved B', 'unknown', 'unknown'],
    ...['', '[x] ', 'Criterion: ', '- ', '1. '].map(prefix =>
      ['## AC-01 and AC-02\n' + prefix + 'AC-01: PASS\n' + prefix + 'AC-02: queued\nOverall run: PASS', 'pass', 'unknown']),
    ['## AC-01\nAC-02 supplied the input. FAIL: count mismatch\n## AC-02\nPASS', 'fail', 'pass'],
    ['## AC-01 and AC-02\n- AC-01: recorded\n- AC-02: recorded\nOverall run: PASS', 'unknown', 'unknown'],
    ['## AC-01\nPASS\n## AC-02\nPending\n## Summary\nFAIL while saving AC-02', 'pass', 'fail'],
    ['## AC-01\nPASS\n## AC-02\nPending\n## Summary\nFAIL during setup', 'fail', 'fail'],
    ...[': FAIL', ' — FAIL', ' [FAIL]', ' (FAIL)', ' FAILED'].map(label =>
      [`## AC-01\nPASS\nAC-02${label}`, 'pass', 'fail']),
  ])('scopes log results without accepting the packet: %s', (text, first, second) => {
    for (const packet of [logPacket(text!), commentPacket(text!)]) {
      expect(packet.findings.map(f => f.state)).toEqual([first, second])
      expect(packet.recommendation.action).not.toBe('accept')
      expect(packet.recommendation.eligible).toBe(false)
    }
  })

  it.each([
    '## AC-01\nPASS\nAC-02 passed the sample input. PASS\n## AC-02\nObserved B',
    '## AC-01 and AC-02\nAC-01: PASS\nAC-02: queued\nOverall run: PASS',
    '## AC-01 and AC-02\n[x] AC-01: PASS\n[ ] AC-02: queued\nOverall run: PASS',
    '## AC-01\nAC-02 sample had a PASS badge.\n## AC-02\nPASS',
    'AC-01 sample had a PASS badge.\nAC-02 sample was blank.',
    'AC-01\nAC-02 supplied the input.\nPASS\nAC-02\nPASS',
    '## AC-01 and AC-02\n1. AC-01: PASS\n2. AC-02: queued\nOverall run: PASS',
  ])('never promotes ambiguous prose or group totals to an independent accept: %s', body => {
    const packet = assembleReviewPacket({
      card, contract: { verification_plan: basePlan },
      comments: { complete: true, items: [{ id: 'check', created_at: recent, body, build_revision: 'rev-2', kind: 'independent_check' }] },
      attachments: { status: 'available', items: [] },
    })
    expect(packet.recommendation.action).not.toBe('accept')
    expect(packet.recommendation.eligible).toBe(false)
  })

  const threePlan = { ...basePlan, criteria: ['AC-01', 'AC-02', 'AC-03'].map(criterion_id => ({ ...basePlan.criteria[0]!, criterion_id })) }

  function expectStates(text: string, expected: readonly string[], plan = basePlan) {
    for (const packet of [logPacket(text, plan), commentPacket(text, plan)]) {
      expect(packet.findings.map(f => f.state), text).toEqual([...expected])
    }
  }

  it("does not prove a requirement from a bare label in another requirement's section", () => {
    expectStates('## AC-01\nObserved A\nAC-02\nPASS', ['unknown', 'unknown'])
    expectStates('## AC-01\nPASS\nDepends on:\n- AC-02\nOverall run: PASS', ['pass', 'unknown'])
    expectStates('## AC-01\nObserved A\nAC-02\nPASS\n## AC-02\nPASS', ['unknown', 'pass'])
  })

  it('does not count a general pass under a heading that names several requirements', () => {
    expectStates('## AC-01 and AC-02\nPASS', ['unknown', 'unknown'])
    expectStates('## AC-01 and AC-02\nPASS\nAC-01: PASS', ['pass', 'unknown'])
    expectStates('## AC-01 and AC-02\nPASS\n## AC-02\nPASS', ['unknown', 'pass'])
  })

  it.each([
    ['## AC-01 and AC-02\nPASS\n## AC-02\nPASS using the AC-01 fixture', ['unknown', 'pass', 'missing']],
    ['## AC-01 and AC-02\nPASS\n## AC-03\nPASS, same fixture as AC-01', ['unknown', 'unknown', 'pass']],
    ['## AC-01\nObserved\nAC-02\nPASS\n## AC-02\nRerun PASS after AC-01', ['unknown', 'pass', 'missing']],
    ['## AC-01 and AC-02\nPASS\nAC-01 should show PASS but was not run', ['unknown', 'unknown', 'missing']],
  ] as const)('counts an own pass only for the requirement that receives the line in %s', (text, expected) => {
    expectStates(text, expected, threePlan)
  })

  it.each([
    ['## AC-01\nPASS\n## AC-02\nFAIL: broke after loading the AC-01 fixture', ['pass', 'fail']],
    ...['1 test failed: AC-02', 'FAIL: AC-02 crashed', '- **AC-02**: 2 failed', '| AC-02 | 2 failed |'].map(line =>
      [`## AC-01\nPASS\n## AC-02\nPASS\n## Summary\n${line}`, ['pass', 'fail']] as const),
    ['## AC-01\nPASS\n## AC-02\nPASS\n## Summary\n3 failed', ['fail', 'fail']],
    ['[independent check] AC-01 PASS, AC-02 PASS', ['pass', 'pass']],
    ['AC-01: \nPASS\nAC-02: \nPASS', ['pass', 'pass']],
    ['## AC-01\nObserved A\nAC-02:\nPASS', ['unknown', 'pass']],
    ...['Criterion AC-02', '- Criterion AC-02', '1. Criterion AC-02', '2) Criterion: AC-02', '- [x] Criterion AC-02'].map(label =>
      [`## AC-01\nObserved A\n${label}\nPASS`, ['unknown', 'pass']] as const),
    ['## AC-01\n**Login works**\nPASS\n## AC-02\n**Depends on AC-01**\nPASS', ['pass', 'pass']],
    ['## AC-01 and AC-02\nAC-01\nPASS\nAC-02\nPASS', ['pass', 'pass']],
  ] as const)('keeps the clear reading of %s', (text, expected) => {
    expectStates(text, expected)
  })

  it('reads a test case name in a proof table as a name, not as a failed result', () => {
    const table = [
      '| Point | File | Version |', '| --- | --- | --- |',
      '| AC-05: failed restore, reserved, repaired | failed-restore.png | v2.4.1 |',
      '| AC-05: failed restore | `failed-restore.png` | v2 |',
      '| AC-06 | retries after a failed login |',
    ]
    // The table stands outside every section, so one failure in it counts for all requirements.
    const proof = (rows: string[]) => [...rows, '## AC-01', 'PASS', '## AC-02', 'PASS'].join('\n')
    table.push('| REQ-06: failed sign-in | proof.log | v2 |')
    expectStates(proof(table), ['pass', 'pass'])
    for (const result of ['failed', 'failed twice', 'failed unexpectedly', 'failed update after reboot']) {
      expectStates(proof([...table, `| REQ-05: ${result} | run.log | v2 |`]), ['fail', 'fail'])
    }
  })

  it.each([
    'AC-01: failed', 'AC-01: FAILED', 'AC-01 failed: reason', 'AC-01: 3 tests failed', 'AC-01: 3 failed',
    'AC-01: failed restore', 'AC-01 failed validation',
    '| AC-01: failed | run.log | v2 |', '| AC-01: FAILED | run.log | v2 |', '| AC-01 failed: timeout | run.log | v2 |',
    '| AC-01: failed restore | failed on Safari |',
    '| AC-01: failed restore, failed | run.log |',
    '| AC-01: failed on Safari | run.log | v2 |', '| AC-01 failed validation | run.log | v2 |',
    '| AC-01: failed restore | failed | v2 |', '| AC-01: failed restore | 3 tests failed | v2 |',
    '| AC-01: failed restore: failed | run.log | v2 |', '| AC-01: failed restore | FAILED | v2 |',
  ])('keeps the failure in %s', line => {
    for (const packet of [logPacket(line), commentPacket(line)]) expect(packet.findings[0]?.state).toBe('fail')
  })

  it('keeps the clear reading of a bare label under a heading that names several requirements', () => {
    expectStates('# Verification AC-01 to AC-03\nAC-01\nPASS\nAC-02\nPASS\nAC-03\nPASS', ['pass', 'pass', 'pass'], threePlan)
    expectStates('## AC-01 and AC-03\nAC-02\nPASS', ['unknown', 'pass', 'unknown'], threePlan)
  })

  it('keeps the existing reading of a pass that lists three requirements', () => {
    expectStates('[independent check] AC-01, AC-02, and AC-03 PASS', ['pass', 'pass', 'pass'], threePlan)
    expectStates('AC-01, AC-02, and AC-03 PASS', ['missing', 'missing', 'missing'], threePlan)
  })

  it('never applies the unclear mark to an explicit outcome', () => {
    const body = '## AC-01 and AC-02\nPASS'
    const packet = assembleReviewPacket({
      card, contract: { verification_plan: basePlan },
      comments: { complete: true, items: [{ id: 'check', created_at: recent, body, build_revision: 'rev-2', outcome: 'pass' }] },
      attachments: { status: 'available', items: [] },
    })
    expect(packet.findings.map(f => f.state)).toEqual(['pass', 'pass'])
  })

  function passThenUnclear(kind: 'worker_report' | 'independent_check', failed: boolean) {
    return assembleReviewPacket({
      card, contract: { verification_plan: basePlan },
      comments: { complete: true, items: [
        { id: '1', created_at: old, body: 'AC-01: PASS\nAC-02: PASS', build_revision: 'rev-2', kind },
        ...(failed ? [{ id: '2', created_at: recent, body: 'AC-01: FAIL timeout\nAC-02: FAIL timeout', build_revision: 'rev-2', kind }] : []),
        { id: '3', created_at: '2026-12-22T13:30:00Z', body: '## AC-01 and AC-02\nPASS', build_revision: 'rev-2', kind },
      ] },
      attachments: { status: 'available', items: [] },
    }).findings
  }

  it.each(['worker_report', 'independent_check'] as const)('keeps an earlier clear %s pass when no failure followed it', kind => {
    for (const finding of passThenUnclear(kind, false)) {
      expect(finding).toMatchObject({ state: 'pass', evidence_ids: ['comment-1'] })
    }
  })

  it.each([
    ['worker_report', 'fail'],
    ['independent_check', 'unknown'],
  ] as const)('does not revive an earlier clear %s pass after a failure', (kind, state) => {
    expect(passThenUnclear(kind, true).map(f => f.state)).toEqual([state, state])
  })

  it.each([
    ['before', ['worker pass', 'unclear check'], 'pass'],
    ['after', ['unclear check', 'worker pass'], 'pass'],
    ['before, with a worker failure in between', ['worker pass', 'worker fail', 'unclear check'], 'unknown'],
    ['before, with an independent failure in between', ['worker pass', 'independent fail', 'unclear check'], 'unknown'],
    ['after, with a later worker failure', ['unclear check', 'worker pass', 'worker fail'], 'fail'],
  ] as const)('shows a clear worker pass %s an unclear independent pass as the worker report', (_, steps, state) => {
    const packet = assembleReviewPacket({
      card, contract: { verification_plan: basePlan },
      comments: { complete: true, items: steps.map((step, i) => ({
        id: step, created_at: `2026-12-22T12:0${i}:00Z`, build_revision: 'rev-2',
        kind: step.startsWith('worker') ? 'worker_report' as const : 'independent_check' as const,
        body: step === 'unclear check' ? '## AC-01 and AC-02\nPASS'
          : step === 'worker pass' ? 'AC-01: PASS\nAC-02: PASS' : 'AC-01: FAIL\nAC-02: FAIL',
      })) },
      attachments: { status: 'available', items: [] },
    })
    for (const finding of packet.findings) {
      expect(finding.state).toBe(state)
      if (state === 'pass') {
        expect(finding).toMatchObject({
          basis: 'reported', evidence_ids: ['comment-worker pass'],
          checked_at: `2026-12-22T12:0${steps.findIndex(step => step === 'worker pass')}:00.000Z`,
        })
        expect(finding.note).toContain('Worker reported pass (not yet independently verified): ')
      }
    }
    expect(packet.recommendation.action).not.toBe('accept')
  })

  it('narrows a group heading to each named section', () => {
    const plan = { ...basePlan, criteria: ['load', 'edit', 'sort', 'undo', 'save'].map(criterion_id =>
      ({ ...basePlan.criteria[0]!, criterion_id })) }
    const grouped = [
      '# Verification log (load, edit, sort, undo, save)', '## load', 'Opened dataset.', '## edit', 'Changed label.',
      '## sort', 'Order check FAILED (`b !== a`) before fix, PASSED (`8ms`) after it.',
      '## undo', 'Restored label.', '## save', 'Wrote dataset.',
    ].join('\n')
    for (const packet of [commentPacket, logPacket]) {
      expect(packet(grouped, plan).findings.map(f => f.state)).toEqual(['unknown', 'unknown', 'pass', 'unknown', 'unknown'])
    }
  })

  it('keeps a recovery local to its list item or titled section', () => {
    const plan = { ...basePlan, criteria: ['load', 'sort'].map(criterion_id =>
      ({ ...basePlan.criteria[0]!, criterion_id })) }
    const result = 'Order check FAILED (`b !== a`) before fix, PASSED (`8ms`) after it.'
    for (const text of [
      '# Verification (load, sort)\n1. load: Opened dataset.\n2. sort: ' + result,
      '# Regression check after load fix\n## 1. load\nOpened dataset.\n## 2. sort\n' + result,
      '# Regression check after load fix\n## load\nOpened dataset.\n## sort\n' + result,
    ]) {
      for (const packet of [commentPacket(text, plan), logPacket(text, plan)]) {
        expect(packet.findings.map(f => f.state)).toEqual(['unknown', 'pass'])
      }
    }
  })

  it('reads numbered headings without counting prose as a second pass', () => {
    const plan = { ...basePlan, criteria: ['load', 'edit', 'sort', 'undo', 'save'].map(criterion_id =>
      ({ ...basePlan.criteria[0]!, criterion_id })) }
    const text = [
      '## 1. load', 'Opened dataset.', '## 2. edit', 'Changed label.',
      '## 3. sort', 'First pass over list.', 'Order check FAILED (`b !== a`) before fix, PASSED (`8ms`) after it.',
      '## 4. undo', 'Restored label.', '## 5. save', 'Wrote dataset.',
    ].join('\n')
    for (const packet of [logPacket(text, plan), commentPacket(text, plan)]) {
      expect(packet.findings.map(f => f.state)).toEqual(['unknown', 'unknown', 'pass', 'unknown', 'unknown'])
    }
  })

  it.each([
    ['AC-01\nObserved A\nWaiver: AC-02 — skipped on Safari\nFAIL: setup crashed', 'fail', 'missing'],
    ['Waiver: AC-01 — skipped on Safari\nFAIL: setup crashed\n## AC-02\nPASS', 'fail', 'fail'],
    ['Overall run: PASS\nWaiver: legacy Safari test failed — skipped\n## AC-01\nFAIL: crashed on Chrome\n## AC-02\nObserved B', 'fail', 'waived'],
  ])('separates inline waivers from shared results in %s', (text, first, second) => {
    const packet = commentPacket(text)
    expect(packet.findings.map(f => f.state)).toEqual([first, second])
    if (first === 'fail') expect(packet.findings[0]?.note).toContain('FAIL:')
  })

  it.each(['comment', 'attachment'])('keeps a prose reference out of fresh %s evidence', source => {
    const text = '## AC-01\nVerified against AC-02 fixture.\nPASS'
    const prior = { id: 'prior', created_at: old, body: 'Independent check AC-02 PASS build: rev-1' }
    const plan = { ...basePlan, criteria: [basePlan.criteria[0]!, { ...basePlan.criteria[1]!, owner_reserved: 'Owner checks layout' }] }
    function packetFor(stale: boolean, criterion_ids?: string[]) {
      const current = { criterion_ids, created_at: recent, build_revision: 'rev-2' }
      return assembleReviewPacket({
        card, contract: { verification_plan: plan }, build: { kind: 'web', revision: 'rev-2', url: null },
        comments: { complete: true, items: [
          ...(stale ? [prior] : []),
          ...(source === 'comment' ? [{ ...current, id: 'current', kind: 'independent_check' as const, body: text + '\nhttps://example.org/proof' }] : []),
        ] },
        attachments: { status: 'available', items: source === 'attachment'
          ? [{ ...attachment, ...current, basis: 'independent', content_text: text }] : [] },
      })
    }
    const fresh = packetFor(false)
    expect(fresh.findings.map(f => f.state)).toEqual(['pass', 'missing'])
    expect(fresh.evidence[0]?.criterion_ids).toEqual(['AC-01'])
    expect(fresh.recommendation.action).toBe('gathering')
    expect(packetFor(true).findings[1]).toMatchObject({ state: 'stale', evidence_ids: ['comment-prior'] })
    const tagged = packetFor(false, ['AC-01', 'AC-02'])
    expect(tagged.evidence[0]?.criterion_ids).toEqual(['AC-01', 'AC-02'])
    expect(tagged.findings[1]?.state).toBe('unknown')
  })

  it.each(['## sort\nAfter load,', 'sort\nAfter load:'])('keeps recovery with the section in %s', prefix => {
    const plan = { ...basePlan, criteria: ['load', 'sort'].map(criterion_id =>
      ({ ...basePlan.criteria[0]!, criterion_id })) }
    const text = prefix + ' order check FAILED (`b !== a`) before fix, PASSED (`8ms`) after it.'
    for (const packet of [commentPacket(text, plan), logPacket(text, plan)]) {
      expect(packet.findings.map(f => f.state)).toEqual(['missing', 'pass'])
      expect(packet.evidence[0]?.criterion_ids).toEqual(['sort'])
    }
  })

  it('keeps a waiver mentioning a fixture with its section', () => {
    const packet = commentPacket('## AC-01\nWaiver: blocked on AC-02 fixture\n## AC-02\nPASS')
    expect(packet.findings.map(f => f.state)).toEqual(['waived', 'pass'])
  })

  it.each([
    '## AC-01\nVerified against AC-02 fixture.\nFAIL: wrong order\n## AC-02\nPASS',
    '## AC-01\nVerified against AC-02 fixture.\n### Verification\nFAIL: wrong order\n## AC-02\nPASS',
    'AC-01\nVerified against AC-02 fixture.\nFAIL: wrong order\nAC-02\nPASS',
    'Criterion: AC-01\nVerified against AC-02 fixture.\nFAIL: wrong order\nCriterion: AC-02\nPASS',
  ])('keeps body references with the owning criterion in %s', text => {
    for (const packet of [commentPacket(text), logPacket(text)]) {
      expect(packet.findings.map(f => f.state)).toEqual(['fail', 'pass'])
      expect(packet.findings[0]?.note).toContain('FAIL: wrong order')
    }
  })

  it('retains an unscoped waiver when suppressing a general pass', () => {
    const packet = commentPacket('Overall run: PASS\nWaiver: legacy Safari skipped\n## AC-01\nObserved A\n## AC-02\nObserved B')
    expect(packet.findings.map(f => f.state)).toEqual(['waived', 'waived'])
    for (const finding of packet.findings) expect(finding.waiver?.scope).toBe('legacy Safari skipped')
  })

  it('does not promote descriptions from a general pass or a recovery without a build', () => {
    const text = 'PASS\n## AC-01\nRead the file.\n## AC-02\nRead the rows.'
    expect(logPacket(text).findings.map(f => f.state)).toEqual(['unknown', 'unknown'])
    const packet = assembleReviewPacket({
      card, contract: { verification_plan: basePlan },
      comments: { complete: true, items: [] },
      attachments: { status: 'available', items: [{
        ...attachment, content_text: 'AC-01: FAILED before fix, PASSED after fix\nAC-02: observed',
      }] },
    })
    expect(packet.findings.map(f => f.state)).toEqual(['unknown', 'unknown'])
  })

  it('scopes inline results in both notes and logs, including a shared result', () => {
    const text = 'AC-01, AC-02: PASS\nAC-02: not ok 4 - missing row'
    const note = assembleReviewPacket({
      card, contract: { verification_plan: basePlan },
      comments: { complete: true, items: [{ id: 'check', created_at: recent, body: text, build_revision: 'rev-2' }] },
      attachments: { status: 'available', items: [] },
    })
    for (const packet of [note, logPacket(text)]) {
      expect(packet.findings.map(f => f.state)).toEqual(['pass', 'fail'])
      expect(packet.findings[1]?.note).toContain('not ok 4 - missing row')
    }
  })

  it.each([
    ['PASS', 'pass', 'accept'],
    ['FAIL', 'fail', 'return'],
  ])('preserves independent %s notes on binary attachments', (verdict, state, action) => {
    const packet = assembleReviewPacket({
      card, contract: { verification_plan: { ...basePlan, criteria: [basePlan.criteria[0]!] } },
      comments: { complete: true, items: [{
        id: '1', author_id: 'reviewer', created_at: recent,
        body: `Attached proof.png (12 bytes) via Tin Star (mate) [Jira attachment 11]\n\n[independent check] AC-01 ${verdict} build: rev-2 — header alignment in proof.png`,
      }] },
      attachments: { status: 'available', items: [attachment] },
    })
    expect(packet.findings[0]).toMatchObject({ state, basis: 'independent', verifier: 'reviewer', note: expect.stringContaining('header alignment') })
    expect(packet.recommendation.action).toBe(action)
    expect(packet.evidence.find(e => e.evidence_id === 'att-11')?.build_revision).toBe('rev-2')
  })

  const singlePlan = { ...basePlan, criteria: [basePlan.criteria[0]!] }
  const deniedFile = { ...attachment, access: 'inaccessible' as const, access_reason: 'HTTP 403' }

  function withAttachmentNote(note: string, attachments: AttachmentReadState) {
    return assembleReviewPacket({
      card, contract: { verification_plan: singlePlan },
      comments: { complete: true, items: [{
        id: '1', created_at: recent,
        body: `Attached proof.png (12 bytes) via Tin Star (mate) [Jira attachment 11]\n\n${note}`,
      }] },
      attachments,
    })
  }

  it.each(['unavailable', 'not_readable_yet'] as const)('reports %s inventory separately from readable verdicts', status => {
    const packet = withAttachmentNote('[independent check] AC-01 FAIL build: rev-2', { status, reason: 'Cannot list files' })
    expect(packet.findings[0]?.state).toBe('fail')
    expect(packet.recommendation.action).toBe('return')
    expect(packet.evidence[0]).toMatchObject({ source: { kind: 'jira_comment', id: '1' }, access: { status: 'available' } })
    const report = buildQueueReport({ snapshot_id: 'gap', expected: 1, paging_complete: true, entries: [{ card_key: card.key, card_title: card.title, packet }] })
    expect(report.counts).toMatchObject({ found: 1, inaccessible: 0 })
    expect(report.coverage).toMatchObject({ complete: false, reason: expect.stringContaining('Attachments unknown') })
    expect(withAttachmentNote('[independent check] AC-01 PASS build: rev-2', { status, reason: 'Cannot list files' }).findings[0]?.state).toBe('unknown')
  })

  it.each([
    ['[independent check] AC-01 FAIL build: rev-2', 'fail'],
    ['Waiver: AC-01 on mobile only', 'waived'],
    ['AC-01 simulation only', 'substitute'],
  ])('preserves %s when the referenced file is unreadable', (note, state) => {
    const packet = withAttachmentNote(note, { status: 'available', items: [deniedFile] })
    expect(packet.findings[0]?.state).toBe(state)
    expect(packet.evidence.map(e => e.access.status)).toEqual(['available', 'inaccessible'])
  })

  it('retains a structured blocker despite an inaccessible companion file', () => {
    const packet = assembleReviewPacket({
      card, contract: { verification_plan: singlePlan },
      comments: { complete: true, items: [{
        id: '1', created_at: recent, outcome: 'blocked',
        body: 'Attached proof.png (12 bytes) via Tin Star (mate) [Jira attachment 11]\nAC-01 pending access',
      }] },
      attachments: { status: 'available', items: [deniedFile] },
    })
    expect(packet.findings[0]?.state).toBe('blocked')
  })

  it('does not let the later companion pass clear its own unreadable or missing file', () => {
    for (const items of [[deniedFile], []]) {
      const packet = withAttachmentNote('[independent check] AC-01 PASS build: rev-2', { status: 'available', items })
      expect(packet.findings[0]?.state).toBe(items.length ? 'inaccessible' : 'missing')
      expect(packet.recommendation).toMatchObject({ action: 'gathering', eligible: false })
    }
  })

  it.each([
    'did not pass', 'first pass review', 'did not PASS', "didn't PASS", 'never PASSED',
    '0 tests PASSED', 'no PASS', 'not verified correct', 'not ok 1 - login renders', 'not OK',
  ])('does not infer a passing verdict from "%s" in comments or logs', text => {
    const packet = assembleReviewPacket({
      card, contract: { verification_plan: basePlan },
      comments: { complete: true, items: [{ id: '1', created_at: recent, body: `[independent check] AC-01 build: rev-2 — ${text}` }] },
      attachments: { status: 'available', items: [{ ...attachment, basis: 'independent', build_revision: 'rev-2', content_text: `AC-02\n${text}` }] },
    })
    expect(packet.findings.map(f => f.state)).not.toContain('pass')
    expect(packet.recommendation.eligible).toBe(false)
  })

  it.each([
    ['[independent check] AC-01 build: rev-2\nnot ok 1 - login renders', 'fail', 'return'],
    ['AC-01 simulation only build: rev-2', 'substitute', 'needs_owner'],
  ])('retains standalone verdicts and supersedes earlier passes for %s', (body, state, action) => {
    const prior = { id: '1', created_at: old, body: 'Independent check AC-01 PASS build: rev-2' }
    for (const earlier of [[], [prior]]) {
      const packet = assembleReviewPacket({
        card, contract: { verification_plan: singlePlan },
        comments: { complete: true, items: [...earlier, { id: '2', created_at: recent, body }] },
        attachments: { status: 'available', items: [] },
      })
      expect(packet.findings[0]).toMatchObject({ state, evidence_ids: ['comment-2'] })
      expect(packet.recommendation).toMatchObject({ action, eligible: false })
    }
  })

  it.each([
    'PASS build: rev-2 — verified no errors, all 5 tests passed',
    'build: rev-2 — verified old card was not modified; PASS',
    'build: rev-2 — 0 tests PASSED initially; all 5 tests passed',
  ])('keeps affirmative checks alongside unrelated negations in %s', body => {
    const packet = assembleReviewPacket({
      card, contract: { verification_plan: basePlan },
      comments: { complete: true, items: [{ id: '1', created_at: recent, body: '[independent check] AC-01 ' + body }] },
      attachments: { status: 'available', items: [{ ...attachment, basis: 'independent', content_text: 'AC-02 build: rev-2\nTests: 0 failed, no warnings, 12 passed\nPASS' }] },
    })
    expect(packet.findings.map(f => f.state)).toEqual(['pass', 'pass'])
    expect(packet.recommendation.eligible).toBe(true)
  })

  it.each([null, 'Owner judges layout'])('keeps replaced checks stale despite submission notices or unattributed files (%s)', owner_reserved => {
    const prior = { id: '1', created_at: old, body: 'Independent check AC-01 PASS build: rev-1' }
    const submission = { id: '2', created_at: recent, body: 'Submit for Review via Tin Star (mate)\nUpdated build: rev-2' }
    const contract = { verification_plan: { ...singlePlan, criteria: [{ ...singlePlan.criteria[0]!, owner_reserved }] } }
    const comments = { complete: true, items: [prior, submission] }
    for (const items of [[], [attachment]]) {
      const packet = assembleReviewPacket({ card, contract, comments, attachments: { status: 'available', items } })
      expect(packet.findings[0]).toMatchObject({ state: 'stale', evidence_ids: ['comment-1'] })
      expect(packet.recommendation.action).toBe('gathering')
      const report = buildQueueReport({ snapshot_id: 'replacement', expected: 1, paging_complete: true, entries: [{ card_key: card.key, card_title: card.title, packet }] })
      expect(report.cards[0]?.read_status).toBe('stale')
      expect(report.counts.stale).toBe(1)
    }
    const fresh = assembleReviewPacket({
      card, contract, comments,
      attachments: { status: 'available', items: [{ ...attachment, created_at: recent, build_revision: 'rev-2' }] },
    })
    expect(fresh.findings[0]?.state).toBe('unknown')
    expect(fresh.recommendation.action).toBe(owner_reserved ? 'needs_owner' : 'gathering')
  })

  it('keeps an attached waiver and its scope separate from attachment text', () => {
    const packet = assembleReviewPacket({
      card, contract: { verification_plan: basePlan },
      comments: { complete: true, items: [{
        id: '1', author: 'owner', created_at: recent,
        body: 'Attached proof.txt (12 bytes) via Tin Star (mate) [Jira attachment 11]\n\nWaiver: AC-01 on mobile only',
      }] },
      attachments: { status: 'available', items: [{ ...attachment, filename: 'proof.txt', content_text: 'AC-01 PASS' }] },
    })
    expect(packet.findings[0]).toMatchObject({ state: 'waived', waiver: { source: 'owner (comment 1)', scope: 'AC-01 on mobile only' } })
  })

  it.each([null, 'Owner judges layout'])('keeps inaccessible proof ahead of worker reports with owner reservation %s', owner_reserved => {
    const packet = assembleReviewPacket({
      card, contract: { verification_plan: { ...basePlan, criteria: [{ ...basePlan.criteria[0]!, owner_reserved }] } },
      comments: { complete: true, items: [{ id: '1', created_at: recent, body: 'Submit for Review: AC-01 PASS build: rev-1' }] },
      attachments: { status: 'available', items: [{ ...attachment, access: 'inaccessible', access_reason: 'HTTP 403' }] },
    })
    expect(packet.findings[0]).toMatchObject({ state: 'inaccessible', evidence_ids: ['att-11'], note: 'HTTP 403' })
    expect(packet.recommendation.action).toBe('gathering')
  })

  it.each([
    { owner: null, check: old, denied: recent, state: 'inaccessible' },
    { owner: null, check: recent, denied: old, state: 'pass' },
    { owner: null, check: recent, denied: recent, state: 'inaccessible' },
    { owner: 'Owner judges layout', check: recent, denied: old, state: 'inaccessible' },
  ])('resolves inaccessible attachments against independent checks ($owner, $check, $denied)', ({ owner, check, denied, state }) => {
    const packet = assembleReviewPacket({
      card, contract: { verification_plan: { ...basePlan, criteria: [{ ...basePlan.criteria[0]!, owner_reserved: owner }] } },
      comments: { complete: true, items: [{ id: '1', created_at: check, body: 'Independent check AC-01 PASS Build revision: rev-2' }] },
      attachments: { status: 'available', items: [{ ...attachment, created_at: denied, access: 'inaccessible', access_reason: 'HTTP 403' }] },
    })
    expect(packet.findings[0]).toMatchObject({ state, evidence_ids: [state === 'pass' ? 'comment-1' : 'att-11'] })
    expect(packet.recommendation).toMatchObject({ action: state === 'pass' ? 'accept' : 'gathering', eligible: state === 'pass' })
  })

  it('reserves stated IDs before numbering unlabelled and repeated legacy criteria', () => {
    const packet = assembleReviewPacket({
      card: { ...card, description: '## Acceptance criteria\nThe reviewer must verify:\n- AC-02: Logout works\n- Login works\n- AC-01: Search works\n- ac-01: Results are sorted' },
      comments: { complete: true, items: [{ id: '1', created_at: recent, body: 'Independent check AC-01 PASS build: rev-1' }] },
      attachments: { status: 'available', items: [] },
    })
    expect(packet.plan.map(c => c.criterion_id)).toEqual(['AC-03', 'AC-02', 'AC-04', 'AC-01', 'AC-05'])
    expect(packet.plan[3]?.outcome.expect).toBe('Search works')
    expect(packet.findings.map(f => f.state)).toEqual(['missing', 'missing', 'missing', 'pass', 'missing'])
  })

  it('distinguishes authentication checks from evidence fetch errors', () => {
    const packet = assembleReviewPacket({
      card, contract: { verification_plan: basePlan },
      comments: { complete: true, items: [
        { id: '1', created_at: recent, body: '[independent check] AC-01 PASS build: rev-1 — verified HTTP 401 and inaccessible attachments' },
        { id: '2', created_at: recent, access_status: 'available', body: '[independent check] AC-02 FAIL build: rev-1 — missing HTTP 403 access denied response' },
      ] },
      attachments: { status: 'available', items: [] },
    })
    expect(packet.evidence.map(e => e.access.status)).toEqual(['available', 'available'])
    expect(packet.findings.map(f => f.state)).toEqual(['pass', 'fail'])
  })

  it.each([
    ['Build revision: rev-2', 'rev-2'],
    ['Merge commit: a1b2c3d', 'a1b2c3d'],
    ['Build SHA: a1b2c3d', 'a1b2c3d'],
    ['Merged commit a1b2c3d', 'a1b2c3d'],
    ['Merged 2026-12-22T14:00:00Z on commit a1b2c3d', 'a1b2c3d'],
    ['Merged: 2026-12-22T14:00:00Z\nCommit: a1b2c3d', 'a1b2c3d'],
    ['Merged: 2026-12-22T14:00:00Z', 'unidentified'],
    ['Merged 2026-12-22 via https://github.com/org/repo/pull/405\nCommit: a1b2c3d', 'a1b2c3d'],
    ['Commit 1 of 2: https://github.com/org/repo/commit/a1b2c3d', 'a1b2c3d'],
    ['Build 2 tests passed on commit a1b2c3d', 'a1b2c3d'],
    ['Merged DEMO-505 into main', 'unidentified'],
    ['Merge AC-01', 'unidentified'],
    ['Build 1234567 SHA=abcdef1', 'abcdef1'],
    ['Commit: abcdef1 https://github.com/org/repo/commits/1234567', '1234567'],
    ['build: 42', '42'],
  ])('resolves build provenance consistently for %s', (text, revision) => {
    const packet = assembleReviewPacket({
      card: { ...card, description: text },
      comments: { complete: true, items: [{ id: '1', created_at: recent, body: `Evidence: ${text}` }] },
      attachments: { status: 'available', items: [{ ...attachment, content_text: text }] },
    })
    expect(packet.build.revision).toBe(revision)
    const evidenceRevision = revision === 'unidentified' ? 'unreported' : revision
    expect(packet.evidence.map(e => e.build_revision)).toEqual([evidenceRevision, evidenceRevision])
  })

  it('keeps untagged evidence unmapped and resolves custom IDs and newest submissions', () => {
    const plan = { ...basePlan, criteria: [{ ...basePlan.criteria[0]!, criterion_id: 'ui.1+' }, basePlan.criteria[1]!] }
    const packet = assembleReviewPacket({
      card, contract: { verification_plan: plan },
      comments: { complete: true, items: [
        { id: '4', body: 'Submit for Review failed yesterday', created_at: new Date(Date.parse(recent) + 1000).toISOString() },
        { id: '3', body: 'Submit for Review build: rev-2', created_at: recent },
        { id: '2', body: 'Independent check ui.1+ PASS build: rev-2', created_at: recent },
        { id: '1', body: 'Submit for Review build: rev-1', created_at: old },
        { id: '0', body: 'Independent check PASS build: rev-2', created_at: old },
      ] },
      attachments: { status: 'available', items: [attachment] },
    })
    expect(packet.review_cycle_id).toBe('rc-DEMO-101-c3')
    expect(packet.findings.map(f => f.state)).toEqual(['pass', 'missing'])
    expect(packet.evidence.filter(e => e.evidence_id !== 'comment-2').every(e => !e.criterion_ids.length)).toBe(true)
  })

  it('keeps an attachment unlabelled when only the previous result has a build', () => {
    const packet = assembleReviewPacket({
      card, contract: { verification_plan: basePlan },
      comments: { complete: true, items: [
        { id: '1', body: 'Previous build: rev-2 failed.\nAttached proof.png (12 bytes) via Tin Star (mate) [Jira attachment 11]', created_at: old },
      ] },
      attachments: { status: 'available', items: [attachment] },
    })
    expect(packet.evidence.find(e => e.evidence_id === 'att-11')?.build_revision).toBe('unreported')
  })

  it('retains attachment provenance, separates unreported builds and ignores zero failures', () => {
    const packet = assembleReviewPacket({
      card, contract: { verification_plan: basePlan },
      comments: { complete: true, items: [
        { id: '1', body: 'Attached proof.png (12 bytes) via Tin Star (mate) [Jira attachment 11]\nproof.png AC-01 build: rev-2 env: lab role: tester', created_at: old },
        { id: '2', body: 'Independent check AC-02 PASS', created_at: recent },
        { id: '3', body: 'Independent check AC-01 PASS build: rev-2', created_at: old },
      ] },
      attachments: { status: 'available', items: [attachment, { ...attachment, id: '12', created_at: recent, content_text: 'AC-01 0 failed "error": null' }] },
    })
    expect(packet.evidence.find(e => e.evidence_id === 'att-11')).toMatchObject({ criterion_ids: ['AC-01'], build_revision: 'rev-2', environment: 'lab', role: 'tester' })
    expect(packet.findings.map(f => f.state)).toEqual(['pass', 'unknown'])
  })

  it('respects later checks, negative waiver language and independent report buckets', () => {
    const packet = assembleReviewPacket({
      card, contract: { verification_plan: basePlan },
      comments: { complete: true, items: [
        { id: '4', body: 'Independent check AC-01 PASS build: rev-2', created_at: recent },
        { id: '3', body: 'Cannot waive AC-02 — FAIL build: rev-2', created_at: recent },
        { id: '2', body: 'Waiver: AC-01 build: rev-2', created_at: old },
        { id: '1', body: 'AC-01 blocked build: rev-1', kind: 'blocker', created_at: old },
      ] },
      attachments: { status: 'not_readable_yet', reason: 'Inventory unavailable' },
    })
    expect(packet.findings.map(f => f.state)).toEqual(['pass', 'fail'])
    const report = buildQueueReport({ snapshot_id: 'example', expected: 1, paging_complete: true, entries: [{ card_key: card.key, card_title: card.title, packet }] })
    expect(report.counts).toMatchObject({ found: 1, inaccessible: 0 })
    expect(report.coverage.complete).toBe(false)
    expect(report.coverage.reason).toContain('Attachments unknown')
  })

  it('counts overlapping evidence states once per card', () => {
    const packet = assembleReviewPacket({
      card, contract: { verification_plan: basePlan },
      build: { kind: 'web', revision: 'rev-2', url: null },
      comments: { complete: true, items: [{ id: '1', body: 'AC-01 PASS commit 1234567', created_at: old }] },
      attachments: { status: 'available', items: [{ ...attachment, access: 'inaccessible' }] },
    })
    const entry = { card_key: card.key, card_title: card.title, packet }
    const report = buildQueueReport({ snapshot_id: 'counts', expected: 1, paging_complete: true, entries: [entry, entry] })
    expect(report.counts).toEqual({ found: 1, inaccessible: 1, incomplete: 1, stale: 1, failed: 0 })
  })

  it('does not infer criteria or a build from unrelated lists, dates or IDs', () => {
    const packet = assembleReviewPacket({
      card: { ...card, description: '- Run 123456789\n- deployed 20261222' },
      comments: { complete: true, items: [{ id: '1', created_at: old, body: 'Independent check PASS build pending account 12345678' }] },
      attachments: { status: 'available', items: [] },
    })
    expect(packet.build.revision).toBe('unidentified')
    expect(packet.plan[0]).toMatchObject({ criterion_id: 'no-criteria', source_kind: 'placeholder' })
    expect(packet.findings[0]).toMatchObject({ state: 'missing', note: 'The card states no checks.' })
  })

  it.each([null, 'rev-1'])('accepts unattributed post-revision screenshots on build %s without returning pass', priorBuild => {
    const ownerPlan = {
      ...singlePlan,
      criteria: [{ ...singlePlan.criteria[0]!, owner_reserved: 'Owner judges layout' }],
    }
    const packet = assembleReviewPacket({
      card,
      contract: {
        verification_plan: ownerPlan,
        criterion_changed_at: { 'AC-01': '2026-12-22T12:30:00Z' },
      },
      ...(priorBuild ? { build: { kind: 'web', revision: priorBuild, url: null } } : {}),
      comments: { complete: true, items: [] },
      attachments: {
        status: 'available',
        items: [
          { ...attachment, id: '11', created_at: old, criterion_ids: ['AC-01'], ...(priorBuild ? { build_revision: priorBuild } : {}) },
          { ...attachment, id: '12', created_at: recent, criterion_ids: ['AC-01'] },
        ],
      },
    })
    expect(packet.findings[0]).toMatchObject({ state: 'unknown', evidence_ids: ['att-12'] })
    expect(packet.recommendation.action).toBe('needs_owner')
  })

  it.each(['check', 'screenshot'])('recognizes fresh proof after a prior build was replaced by a %s', source => {
    const packet = assembleReviewPacket({
      card,
      contract: {
        verification_plan: { ...singlePlan, criteria: [{ ...singlePlan.criteria[0]!, owner_reserved: 'Owner judges layout' }] },
        criterion_changed_at: { 'AC-01': '2026-12-22T12:30:00Z' },
      },
      build: { kind: 'web', revision: 'rev-2', url: null },
      comments: { complete: true, items: [
        { id: '1', created_at: '2026-12-22T11:00:00Z', body: 'Independent check AC-01 PASS build: rev-1' },
        ...(source === 'check' ? [{ id: '2', created_at: old, body: 'Independent check AC-01 PASS build: rev-2' }] : []),
      ] },
      attachments: { status: 'available', items: [
        ...(source === 'screenshot' ? [{ ...attachment, build_revision: 'rev-2' }] : []),
        { ...attachment, id: '12', created_at: recent },
      ] },
    })
    expect(packet.findings[0]).toMatchObject({ state: 'unknown', evidence_ids: ['att-12'] })
    expect(packet.recommendation.action).toBe('needs_owner')
  })

  it.each([
    ['Independent check AC-01 PASS build: rev-2', 'fail', 'return'],
    ['Submit for Review build: rev-2', 'fail', 'return'],
    ['Independent check AC-01 PASS build: rev-2', 'inaccessible', 'gathering'],
  ])('retains unattributed %s follow-up evidence (%s) despite late old checks', (body, state, action) => {
    const created_at = '2026-12-22T13:15:00Z'
    const packet = assembleReviewPacket({
      card, contract: { verification_plan: singlePlan },
      build: { kind: 'backend', revision: 'rev-2', url: null },
      comments: { complete: true, items: [
        { id: '1', created_at: recent, body },
        ...(state === 'fail' ? [{ id: '2', created_at, body: 'AC-01 FAIL' }] : []),
        { id: '3', created_at: '2026-12-22T13:30:00Z', body: 'Independent check AC-01 PASS build: rev-1' },
      ] },
      attachments: { status: 'available', items: state === 'inaccessible' ? [{ ...deniedFile, created_at }] : [] },
    })
    expect(packet.findings[0]?.state).toBe(state)
    expect(packet.recommendation).toMatchObject({ action, eligible: false })
  })

  it('does not let a late old-build comment hide fresh proof for the new build', () => {
    const ownerPlan = {
      ...singlePlan,
      criteria: [{ ...singlePlan.criteria[0]!, owner_reserved: 'Owner judges layout' }],
    }
    const packet = assembleReviewPacket({
      card,
      contract: { verification_plan: ownerPlan },
      build: { kind: 'backend', revision: 'rev-2', url: null },
      comments: {
        complete: true,
        items: [
          { id: '2', created_at: '2026-12-22T13:30:00Z', body: 'Independent check AC-01 PASS build: rev-1' },
        ],
      },
      attachments: {
        status: 'available',
        items: [
          { ...attachment, id: '21', created_at: '2026-12-22T13:00:00Z', criterion_ids: ['AC-01'], build_revision: 'rev-2' },
        ],
      },
    })
    expect(packet.findings[0]).toMatchObject({ state: 'unknown', evidence_ids: ['att-21'] })
    expect(packet.recommendation.action).toBe('needs_owner')
  })

  it.each([
    { body: 'AC-01 FAIL' },
    { body: 'AC-01 FAIL', created_at: '2026-12-22T12:30:00Z' },
    { body: 'AC-01 blocked', kind: 'blocker' as const },
    { body: 'Waiver: AC-01 — temporary exception' },
  ])('keeps superseded unreported verdict "$body" stale after build replacement', oldVerdict => {
    const packet = assembleReviewPacket({
      card,
      contract: { verification_plan: singlePlan },
      build: { kind: 'backend', revision: 'rev-2', url: null },
      comments: {
        complete: true,
        items: [
          { id: '1', created_at: '2026-12-22T12:00:00Z', ...oldVerdict },
          { id: '2', created_at: '2026-12-22T12:30:00Z', body: 'Independent check AC-01 PASS build: rev-1' },
        ],
      },
      attachments: { status: 'available', items: [] },
    })
    expect(packet.findings[0]).toMatchObject({ state: 'stale', evidence_ids: ['comment-2'] })
    expect(packet.recommendation.action).toBe('gathering')
  })

  it.each([
    ['blocker', 'blocked', 'gathering'],
    ['substitute', 'substitute', 'needs_owner'],
  ] as const)('honors structured %s over failure and waiver prose', (kind, state, action) => {
    const packet = assembleReviewPacket({
      card, contract: { verification_plan: singlePlan },
      comments: { complete: true, items: [{
        id: '1', created_at: recent, kind, criterion_ids: ['AC-01'], build_revision: 'rev-2',
        body: 'AC-01 test failed on hardware\nWaiver: AC-01 temporary exception',
      }] },
      attachments: { status: 'available', items: [] },
    })
    expect(packet.findings[0]?.state).toBe(state)
    expect(packet.recommendation.action).toBe(action)
  })

  it('retains both waiver scopes when each describes a failure', () => {
    const scopes = ['AC-01 — test failed on Safari', 'AC-02 — test failed on mobile']
    const packet = assembleReviewPacket({
      card, contract: { verification_plan: basePlan },
      comments: { complete: true, items: [{
        id: '1', created_at: recent, build_revision: 'rev-2',
        body: scopes.map(scope => `Waiver: ${scope}`).join('\n'),
      }] },
      attachments: { status: 'available', items: [] },
    })
    expect(packet.findings.map(f => f.state)).toEqual(['waived', 'waived'])
    packet.findings.forEach((finding, i) => expect(finding.waiver?.scope).toContain(scopes[i]))
    expect(packet.recommendation.action).toBe('needs_owner')
  })

  it('keeps a single-line waiver mentioning a failure as waived', () => {
    const textWaiver = assembleReviewPacket({
      card,
      contract: { verification_plan: singlePlan },
      comments: {
        complete: true,
        items: [{
          id: '1',
          author: 'owner',
          created_at: recent,
          body: 'Waiver: AC-01 — test failed; accepted for this cycle build: rev-2',
        }],
      },
      attachments: { status: 'available', items: [] },
    })
    expect(textWaiver.findings[0]).toMatchObject({
      state: 'waived',
      waiver: { source: 'owner (comment 1)', scope: 'AC-01 — test failed; accepted for this cycle build: rev-2' },
    })
    expect(textWaiver.recommendation.action).toBe('needs_owner')
  })

  it('keeps a structured waiver whose body mentions a failure as waived', () => {
    const structuredWaiver = assembleReviewPacket({
      card,
      contract: { verification_plan: singlePlan },
      comments: {
        complete: true,
        items: [{
          id: '2',
          author: 'owner',
          kind: 'waiver',
          criterion_ids: ['AC-01'],
          build_revision: 'rev-2',
          waiver: { source: 'owner:demo-owner', scope: 'AC-01 cycle waiver' },
          body: 'Waive AC-01: test failed in CI',
          created_at: recent,
        }],
      },
      attachments: { status: 'available', items: [] },
    })
    expect(structuredWaiver.findings[0]).toMatchObject({
      state: 'waived',
      waiver: { source: 'owner:demo-owner', scope: 'AC-01 cycle waiver' },
    })
    expect(structuredWaiver.recommendation.action).toBe('needs_owner')
  })

  it.each([
    ['blocked', 'AC-01 test failed while waiting for rig build: rev-2', 'blocked'],
    ['substitute', 'AC-01 test failed on hardware; simulation only build: rev-2', 'substitute'],
    ['pass', 'AC-01 simulation only note: prior test failed; verified OK build: rev-2', 'pass'],
  ] as const)('honors explicit comment.outcome %s over prose in comment.body', (outcome, body, expectedState) => {
    const packet = assembleReviewPacket({
      card,
      contract: { verification_plan: singlePlan },
      comments: {
        complete: true,
        items: [{
          id: '3',
          kind: 'independent_check',
          criterion_ids: ['AC-01'],
          outcome,
          build_revision: 'rev-2',
          body,
          created_at: recent,
        }],
      },
      attachments: { status: 'available', items: [] },
    })
    expect(packet.findings[0]?.state).toBe(expectedState)
  })

  it('still marks denied waivers, failures outside the waiver line, and unreadable companion passes appropriately', () => {
    for (const body of [
      'Waiver: AC-01 — denied because test failed build: rev-2',
      'Waiver: AC-01 — accepted for this cycle build: rev-2\nAC-01 FAIL on Chrome',
    ]) {
      const packet = assembleReviewPacket({
        card,
        contract: { verification_plan: singlePlan },
        comments: { complete: true, items: [{ id: '4', body, created_at: recent }] },
        attachments: { status: 'available', items: [] },
      })
      expect(packet.findings[0]?.state).toBe('fail')
      expect(packet.recommendation.action).toBe('return')
    }

    const guardedPass = assembleReviewPacket({
      card,
      contract: { verification_plan: singlePlan },
      comments: {
        complete: true,
        items: [{
          id: '5',
          kind: 'independent_check',
          criterion_ids: ['AC-01'],
          outcome: 'pass',
          build_revision: 'rev-2',
          body: 'Attached proof.png (12 bytes) via Tin Star (mate) [Jira attachment 11]\nAC-01 PASS',
          created_at: recent,
        }],
      },
      attachments: { status: 'available', items: [deniedFile] },
    })
    expect(guardedPass.findings[0]?.state).toBe('inaccessible')
  })

  it.each(['unavailable', 'not_readable_yet'] as const)('counts cards with %s attachments as incomplete rather than found in queue reports', status => {
    const packet = assembleReviewPacket({
      card,
      contract: { verification_plan: singlePlan },
      comments: {
        complete: true,
        items: [{
          id: '1',
          body: 'Independent check AC-01 PASS build: rev-1',
          created_at: recent,
        }],
      },
      attachments: { status, reason: 'Attachment inventory unreachable' },
    })
    const report = buildQueueReport({
      snapshot_id: `unread-${status}`,
      expected: 1,
      paging_complete: true,
      entries: [{ card_key: card.key, card_title: card.title, packet }],
    })
    expect(report.cards[0]).toMatchObject({ read_status: 'incomplete', eligible: false })
    expect(report.counts).toMatchObject({ found: 1, incomplete: 1 })
  })
})

describe('Signed-in read-only attachment route', () => {
  it('enforces auth, project scoping, size bounds, and safe headers on /api/reconciliation/attachments', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tinstar-att-route-'))
    dirs.push(root)
    await writeFile(join(root, 'config.json'), JSON.stringify({ ask: { ownerLogins: ['demo-owner'] } }))

    const fetcher: typeof fetch = async (input) => {
      const path = new URL(String(input)).pathname.replace(/^.*\/rest\/api\/3\//, '')
      if (path === 'issue/425') {
        return Response.json({
          id: '425',
          key: 'DEMO-425',
          fields: {
            project: { id: '10001', key: 'DEMO' },
            attachment: [
              { id: '701', filename: 'report\u202fPM.html', mimeType: 'text/html', size: 12, created: '2026-12-22T12:00:00Z', author: { displayName: 'worker-a' } },
              { id: '702', filename: 'huge.bin', mimeType: 'application/octet-stream', size: 20 * 1024 * 1024, created: '2026-12-22T12:00:00Z', author: { displayName: 'worker-a' } },
            ],
          },
        })
      }
      if (path === 'attachment/content/701') {
        return new Response('<b>hello</b>', { status: 200 })
      }
      throw new Error(`Unexpected path: ${path}`)
    }

    const jira = new JiraWork(jiraWorkConfig, root, fetcher)
    const mcp = new ReconciliationMcp({
      jiraWork: jira,
      authorizePulls: async req => req?.headers['tailscale-user-login'] === 'demo-owner',
      scene: async () => fixtureScene(),
      queue: async () => buildQueue(fixtureQueue() as any),
      card: async () => ({}),
      workerLinkReport: async () => buildWorkerLinkReport({ fleet: [], warnings: [] } as any),
    }, root)

    const server = createServer((req, res) => {
      void mcp.handle(req, res).then(handled => {
        if (!handled) { res.writeHead(404); res.end() }
      })
    })
    servers.push(server)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    seedOriginAllowlist(port)
    const base = `http://127.0.0.1:${port}/api/reconciliation/attachments`
    const cardId = 'jira:example.atlassian.net:10001:425'
    const token = (await readFile(join(root, 'mcp-token'), 'utf8')).trim()

    // Unauthenticated request is rejected
    expect((await fetch(`${base}?card_id=${encodeURIComponent(cardId)}`)).status).toBe(401)

    // Wrong project is rejected
    expect((await fetch(`${base}?card_id=${encodeURIComponent('jira:example.atlassian.net:99999:425')}`, {
      headers: { Authorization: `Bearer ${token}` },
    })).status).toBe(400)

    // Bearer-signed-in list works
    const listRes = await fetch(`${base}?card_id=${encodeURIComponent(cardId)}`, {
      headers: { Authorization: `Bearer ${token}` },
    })
    expect(listRes.status).toBe(200)
    const listJson = await listRes.json()
    expect(listJson.data.attachments).toHaveLength(2)
    expect(listJson.data.attachments[0]).toMatchObject({
      id: '701',
      filename: 'report\u202fPM.html',
      mime_type: 'text/html',
      size: 12,
      author: 'worker-a',
    })

    // Tailscale owner signed-in content fetch serves HTML safely as attachment with nosniff + sandbox CSP
    const contentRes = await fetch(`${base}?card_id=${encodeURIComponent(cardId)}&attachment_id=701`, {
      headers: { 'Tailscale-User-Login': 'demo-owner' },
    })
    expect(contentRes.status).toBe(200)
    expect(contentRes.headers.get('content-type')).toBe('application/octet-stream')
    expect(contentRes.headers.get('content-disposition')).toBe('attachment; filename="report_PM.html"')
    expect(contentRes.headers.get('x-content-type-options')).toBe('nosniff')
    expect(contentRes.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox")
    expect(await contentRes.text()).toBe('<b>hello</b>')

    // Missing attachment on card returns 404
    expect((await fetch(`${base}?card_id=${encodeURIComponent(cardId)}&attachment_id=9999`, {
      headers: { Authorization: `Bearer ${token}` },
    })).status).toBe(404)

    // Oversized attachment returns 413
    expect((await fetch(`${base}?card_id=${encodeURIComponent(cardId)}&attachment_id=702`, {
      headers: { Authorization: `Bearer ${token}` },
    })).status).toBe(413)
  })
})

describe('Signed-in read-only comment history route', () => {
  const cardId = 'jira:example.atlassian.net:10001:425'
  const at = (n: number) => new Date(Date.UTC(2026, 11, 1, 0, n)).toISOString()
  // Newest first, as Jira returns them. One text needs the same redaction as get_work.
  const all = Array.from({ length: 60 }, (_, i) => 60 - i).map(n => ({
    id: String(n), created: at(n), updated: at(n), author: { accountId: 'worker-a' },
    body: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: n === 55 ? 'token=private-value' : `Note ${n} – “ok”` }] }] },
  }))

  async function start(secondPage: () => Response) {
    const root = await mkdtemp(join(tmpdir(), 'tinstar-comments-route-'))
    dirs.push(root)
    const fetcher: typeof fetch = async input => {
      const url = new URL(String(input))
      const path = url.pathname.replace(/^.*\/rest\/api\/3\//, '')
      if (path === 'issue/425') {
        return Response.json({ id: '425', key: 'DEMO-425', fields: {
          project: { id: '10001', key: 'DEMO' }, issuetype: { id: '10100', name: 'Task' }, summary: 'Sample',
          status: { id: '10078', name: 'Ready for Review' }, updated: at(60), duedate: null, labels: [], assignee: null,
          description: null, issuelinks: [], customfield_10010: { value: 'Firstmate' }, customfield_10011: '',
          customfield_10012: null, customfield_10013: null, customfield_10014: null,
        }, properties: {} })
      }
      if (path === 'issue/425/comment') {
        const startAt = Number(url.searchParams.get('startAt'))
        return startAt ? secondPage() : Response.json({ startAt, total: 60, comments: all.slice(0, 50) })
      }
      throw new Error(`Unexpected path: ${path}`)
    }
    const jira = new JiraWork(jiraWorkConfig, root, fetcher)
    const mcp = new ReconciliationMcp({
      jiraWork: jira,
      authorizePulls: async req => req?.headers['tailscale-user-login'] === 'demo-owner',
      scene: async () => fixtureScene(),
      queue: async () => buildQueue(fixtureQueue() as any),
      card: async () => ({}),
      workerLinkReport: async () => buildWorkerLinkReport({ fleet: [], warnings: [] } as any),
    }, root)
    const server = createServer((req, res) => {
      void mcp.handle(req, res).then(handled => { if (!handled) { res.writeHead(404); res.end() } })
    })
    servers.push(server)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    seedOriginAllowlist(port)
    const token = (await readFile(join(root, 'mcp-token'), 'utf8')).trim()
    const url = `http://127.0.0.1:${port}/api/reconciliation/comments?card_id=`
    return { jira, url, headers: { Authorization: `Bearer ${token}` } }
  }

  it('returns all 60 comments over two pages with the same text as get_work', async () => {
    const { jira, url, headers } = await start(() => Response.json({ startAt: 50, total: 60, comments: all.slice(50) }))
    const res = await fetch(url + encodeURIComponent(cardId), { headers })
    expect(res.status).toBe(200)
    const { data } = await res.json()
    expect(data).toMatchObject({ total: 60, complete: true, reason: null })
    expect(data.comments.map((c: { id: string }) => c.id)).toEqual(all.map(c => c.id))
    const card = jiraWorkReadback(await jira.get(cardId, true)) as { comments: unknown[]; more_comments: boolean }
    expect(card.more_comments).toBe(true)
    expect(JSON.stringify(data.comments.slice(0, 50))).toBe(JSON.stringify(card.comments))
    expect(JSON.stringify(data)).not.toContain('private-value')
  })

  it.each([
    ['fails', () => Response.json({}, { status: 500 })],
    ['repeats one ID', () => Response.json({ startAt: 50, total: 60, comments: all.slice(49, 59) })],
    ['shows that a comment was deleted meanwhile', () => Response.json({ startAt: 50, total: 59, comments: all.slice(51) })],
  ])('never calls the history complete when the second page %s', async (_, secondPage) => {
    const { url, headers } = await start(secondPage)
    const res = await fetch(url + encodeURIComponent(cardId), { headers })
    const { data } = await res.json()
    expect(data.complete).toBe(false)
    expect(data.reason).toEqual(expect.any(String))
  })

  it('uses the sign-in, origin, method and logging rules of the attachments route', async () => {
    const { url, headers } = await start(() => Response.json({ startAt: 50, total: 60, comments: all.slice(50) }))
    const info = vi.spyOn(log, 'info').mockImplementation(() => {})
    try {
      const card = url + encodeURIComponent(cardId)
      expect((await fetch(card)).status).toBe(401)
      expect((await fetch(card, { headers: { ...headers, Origin: 'https://other.example' } })).status).toBe(403)
      expect(info).not.toHaveBeenCalled()
      expect((await fetch(card, { method: 'POST', headers })).status).toBe(405)
      expect((await fetch(url + 'bad-card', { headers })).status).toBe(400)
      expect((await fetch(card, { headers: { 'Tailscale-User-Login': 'demo-owner' } })).status).toBe(200)
      expect(info.mock.calls).toEqual([
        ['reconciliation.comments', 'comments_read', { card: cardId, address: '127.0.0.1', auth: 'server-token', result: 'refused' }],
        ['reconciliation.comments', 'comments_read', { card: 'invalid', address: '127.0.0.1', auth: 'server-token', result: 'refused' }],
        ['reconciliation.comments', 'comments_read', { card: cardId, address: '127.0.0.1', auth: 'owner-session', result: 'served' }],
      ])
    } finally {
      info.mockRestore()
    }
  })
})

describe('Ready for Review event hook', () => {
  it('stays off by default and assembles read-only packet only when assembleReviewPacket is enabled', async () => {
    const baseConfig: TswTendConfig = {
      enabled: true,
      dryRun: true,
      server: 'nats://127.0.0.1:4222',
      stream: 'TINSTAR_FACTS',
      durable: 'tsw-tend',
      filterSubject: 'tinstar.fact.jira.ticket.>',
      projectKeys: ['DEMO'],
      debounceMs: 0,
      missingUnblockLabel: 'missing-unblock-condition',
      fields: {},
      transitions: { epicClose: { name: 'Close' }, resolveWait: { name: 'Resolve Wait' } },
      teammates: [],
      ownerReviewers: [],
      reviewListHourUtc: 13,
      neverQueue: [],
      holdOwners: [],
      holdPhrases: [],
    }
    const tendIssue = {
      unsupportedReason: null,
      cardId: 'jira:example.atlassian.net:10001:425',
      issueId: '425',
      key: 'DEMO-425',
      url: 'https://example.atlassian.net/browse/DEMO-425',
      projectId: '10001',
      projectKey: 'DEMO',
      issueTypeId: '10100',
      issueType: 'Task',
      status: 'Ready for Review',
      summary: 'Review event check',
      owner: 'Firstmate',
      assignee: null,
      assigneeId: null,
      description: 'Test',
      instructionText: 'Test',
      externalBlocker: { type: null, target: '', unblocks_when: '' },
      externalPresent: false,
      dueDate: null,
      nextCheckInAt: null,
      labels: [],
      flagged: false,
      parent: null,
      links: [],
      decisionSummary: { open: [], answered: [], error: null },
      prUrls: [],
    }
    const jiraAdapter: TendJiraAdapter = {
      projectId: '10001',
      cloudId: '11111111-2222-4333-8444-555555555555',
      jiraSite: 'https://example.atlassian.net',
      blocksLinkTypeId: '10000',
      readTendIssue: async () => tendIssue,
      readTendComments: async () => [],
      writeDispatched: async () => false,
      setTendLabel: async () => ({ outcome: 'saved' }),
      epicChildren: async () => [],
      closeTendEpic: async () => ({ outcome: 'saved' }),
      waitingForTendCards: async () => [],
      offersResolveWait: async () => false,
      clearWaitForTend: async () => ({ outcome: 'saved' }),
      transition: async () => ({ outcome: 'saved' }),
    }
    const burst = {
      subjectId: '425',
      issueId: '425',
      issueKey: 'DEMO-425',
      fromStatus: 'In Progress',
      toStatus: 'Ready for Review',
      lastEventId: 'evt-1',
      occurredAt: '2026-12-22T14:00:00Z',
      eventCount: 1,
    }

    const onReadyOff = vi.fn(async () => {})
    const handlerOff = new TswTendHandler({
      jira: jiraAdapter,
      config: baseConfig,
      publishWake: async () => {},
      recordReviewArrival: () => {},
      onReadyForReview: onReadyOff,
    })
    await handlerOff.evaluateAndHandle(burst)
    expect(onReadyOff).not.toHaveBeenCalled()

    const onReadyOn = vi.fn(async () => {})
    const handlerOn = new TswTendHandler({
      jira: jiraAdapter,
      config: { ...baseConfig, assembleReviewPacket: true },
      publishWake: async () => {},
      recordReviewArrival: () => {},
      onReadyForReview: onReadyOn,
    })
    await handlerOn.evaluateAndHandle(burst)
    expect(onReadyOn).toHaveBeenCalledTimes(1)
    expect(onReadyOn).toHaveBeenCalledWith(tendIssue)
  })
})
