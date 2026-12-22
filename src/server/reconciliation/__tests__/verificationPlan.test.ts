import { assembleReviewPacket } from '../../inspector/assemblePacket'
import { describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  submitHandoffSchema,
  verificationPlanSchema,
  type SubmitHandoffInput,
  type VerificationPlan,
} from '../../../shared/workflow'
import {
  changedCriteriaBetweenPlans,
  digest,
  extractVerificationPlan,
  implementationContract,
  ImplementationContracts,
  renderVerificationPlan,
} from '../implementationContract'
import { WorkflowContent } from '../workflowContent'
import { WorkflowOperations } from '../workflow'
import { WorkReader } from '../workReader'
import { NotionApi } from '../notionApi'
import { JIRA_SYNTHETIC_LABEL } from '../jira'
import { jiraCardPrefix } from '../../../shared/workIdentity'
import type { JiraConfig } from '../config'

const samplePlan: VerificationPlan = {
  schema: 'tinstar.verification-plan.v1',
  shared_setup: 'Use read-only board access for real examples and isolated fixtures for failure simulations. Final acceptance, waivers, and release authority stay with the owner.',
  criteria: [
    {
      criterion_id: 'AC-01',
      outcome: {
        given: 'Cards DEMO-425 and DEMO-470 have comment and attachment histories',
        when: 'The reviewer opens the assembled review packet and replays an unavailable attachment fixture',
        expect: 'Real evidence from comments and attachments is traceable with source IDs; unavailable attachments appear as inaccessible and missing proof appears as missing',
        fails_if: 'A blank review or unsupported pass appears when proof is missing or inaccessible',
      },
      method: 'automated_check + independent_test',
      setup: {
        environment: 'isolated-ci-inspector',
        role: 'independent-reviewer',
        data: 'Sample cards DEMO-425 and DEMO-470 plus unavailable-attachment fixture',
        build: 'build-demo-505-1',
        equipment: 'Node 22 test runner',
        steps: [
          'Assemble packets from comment and attachment histories',
          'Replay with an unavailable attachment and compare output against sources',
        ],
      },
      proof_required: 'Assembled review packets with retained source IDs and explicit inaccessible/missing findings',
      proof_location: 'Test artifact and packet JSON',
      reviewer: 'inspector:review-bot',
      owner_reserved: null,
      release_checks: [],
    },
    {
      criterion_id: 'AC-02',
      outcome: {
        given: 'Cards DEMO-431 and DEMO-432 share one fix PR but have distinct behavior criteria',
        when: 'Proof is supplied for only DEMO-431 in a fixture',
        expect: 'Both card links are retained after deduplication and DEMO-432 remains open/unmet',
        fails_if: 'Deduplicating the shared fix drops either link or marks DEMO-432 proven',
      },
      method: 'independent_test',
      setup: {
        environment: 'isolated-ci-inspector',
        role: 'independent-reviewer',
        data: 'Shared-fix fixture linking DEMO-431 and DEMO-432',
        build: 'build-demo-505-1',
        equipment: 'Node 22 test runner',
        steps: [
          'Supply passing independent proof for DEMO-431 only',
          'Assemble packets for both cards and inspect related_cards and findings',
        ],
      },
      proof_required: 'Separate review packets preserving both related_cards links and distinct criterion results',
      proof_location: 'Packet JSON output',
      reviewer: 'inspector:review-bot',
      owner_reserved: null,
      release_checks: [],
    },
    {
      criterion_id: 'AC-03',
      outcome: {
        given: 'A paginated review queue with an interrupted page and a replacement build',
        when: 'The read-only queue report runs before and after build replacement',
        expect: 'Counts for found, inaccessible, incomplete, and stale are reported; partial coverage and stale proof stay visible',
        fails_if: 'Coverage gaps are hidden or superseded build evidence still counts as passing',
      },
      method: 'automated_check + visual_comparison + human_experience',
      setup: {
        environment: 'isolated-ci-inspector',
        role: 'operator',
        data: 'Paginated review queue fixture with 429 interruption and build replacement',
        build: 'build-demo-505-2',
        equipment: 'CLI report runner',
        steps: [
          'Run report with interrupted pagination',
          'Replace build revision and re-run report',
        ],
      },
      proof_required: 'Both report snapshots showing partial coverage and stale evidence counts',
      proof_location: 'Report markdown and JSON snapshots',
      reviewer: 'inspector:review-bot',
      owner_reserved: 'Owner decides whether partial report coverage warrants follow-up.',
      release_checks: ['Run second pass after attachment route deployment'],
    },
    {
      criterion_id: 'AC-04',
      outcome: {
        given: 'A new sample handoff carries a verification plan alongside scope',
        when: 'The handoff is recorded, revised, and assembled into a review packet',
        expect: 'One scope approval suffices, criterion IDs persist, changed criteria turn stale, no automatic acceptance happens, and no old card is mutated',
        fails_if: 'An extra planning approval is required, final review is pre-authorized, or an old card is written',
      },
      method: 'explicit_authorization',
      setup: {
        environment: 'isolated-ci-handoff',
        role: 'owner-and-worker',
        data: 'Sample handoff payload and read-only legacy card',
        build: 'build-demo-505-1',
        equipment: 'In-memory Jira/Notion fixture',
        steps: [
          'Submit handoff with verification_plan',
          'Amend one criterion and inspect changed_criterion_ids',
        ],
      },
      proof_required: 'Handoff readback and assembled packet preserving criterion IDs and revision history',
      proof_location: 'Handoff receipt and review packet',
      reviewer: 'owner:demo-owner',
      owner_reserved: 'Final acceptance remains solely with the owner.',
      release_checks: ['Verify connector catalog refresh after deploy'],
    },
  ],
  release_boundary: 'Demonstration neither deploys to production nor approves any existing review.',
}

function createSyntheticJiraFixture() {
  const [, pilotSite, pilotProjectId] = jiraCardPrefix.split(':')
  const config: JiraConfig = {
    url: `https://${pilotSite}` as JiraConfig['url'],
    projectId: pilotProjectId as JiraConfig['projectId'],
    email: 'fixture@example.com',
    token: 'fixture-token',
  }
  const issueId = '71001'
  const cardId = jiraCardPrefix + issueId
  const attachments = new Map<string, unknown>()
  const notes: Array<{ id: string; body: unknown; created: string; author: { accountId: string } }> = []
  let nextAttachmentId = 2000
  const issue = {
    id: issueId,
    key: 'TSSPIKE-710',
    fields: {
      project: { id: '10638', key: 'TSSPIKE' },
      issuetype: { id: '10582', name: 'Task' },
      summary: 'Sample handoff card',
      status: { id: '10000', name: 'To Do' },
      updated: '2026-12-22T15:00:00.000Z',
      labels: [JIRA_SYNTHETIC_LABEL],
      description: { type: 'doc', version: 1, content: [] },
      attachment: [] as Array<{ id: string; filename: string; created: string }>,
      duedate: null,
      customfield_10015: null,
    },
    properties: {
      'tinstar.workflow.Owner': { type: 'select', value: 'Firstmate' },
      'tinstar.workflow.Area': { type: 'select', value: 'Engineering' },
    } as Record<string, unknown>,
  }
  const fetcher: typeof fetch = async (input, init) => {
    const parsed = new URL(String(input))
    const path = parsed.pathname.replace('/rest/api/3/', '')
    const method = init?.method ?? 'GET'
    if (path === 'project/10638') return Response.json({ id: '10638', key: 'TSSPIKE', style: 'next-gen' })
    if (path === 'project/10638/statuses') return Response.json([{ id: '10582', statuses: [{ id: '10000', name: 'To Do' }] }])
    if (path.startsWith(`issue/${issueId}/comment`) && method === 'GET') {
      return Response.json({ startAt: 0, maxResults: 100, total: notes.length, comments: notes })
    }
    if (path === `issue/${issueId}/comment` && method === 'POST') {
      const body = JSON.parse(String(init?.body))
      notes.push({ id: String(notes.length + 1), body: body.body, created: '2026-12-22T15:01:00.000Z', author: { accountId: 'fixture' } })
      return Response.json(notes.at(-1))
    }
    if (path === `issue/${issueId}/attachments` && method === 'POST') {
      const file = (init?.body as FormData).get('file') as File
      const aid = String(nextAttachmentId++)
      attachments.set(aid, JSON.parse(await file.text()))
      issue.fields.attachment.push({ id: aid, filename: file.name, created: new Date(Date.UTC(2026, 11, 22, 15, Number(aid) - 2000)).toISOString() })
      return Response.json([{ id: aid, filename: file.name }])
    }
    if (path === `issue/${issueId}` && method === 'GET') return Response.json(issue)
    if (path.startsWith('attachment/content/')) {
      const aid = path.split('/')[2]!
      return Response.json(attachments.get(aid))
    }
    if (path === `issue/${issueId}` && method === 'PUT') {
      const body = JSON.parse(String(init?.body))
      if (body.fields?.summary) issue.fields.summary = body.fields.summary
      for (const prop of body.properties ?? []) issue.properties[prop.key] = prop.value
      return new Response(null, { status: 204 })
    }
    throw new Error(`Unexpected Jira request: ${method} ${path}`)
  }
  return { config, cardId, fetcher }
}

describe('verification plan in implementation handoff', () => {
  it('validates the prepro template with all four worked criteria and rejects duplicate criterion IDs', () => {
    const parsed = verificationPlanSchema.parse(samplePlan)
    expect(parsed.criteria.map(c => c.criterion_id)).toEqual(['AC-01', 'AC-02', 'AC-03', 'AC-04'])

    const duplicate = {
      ...samplePlan,
      criteria: [samplePlan.criteria[0]!, { ...samplePlan.criteria[1]!, criterion_id: 'AC-01' }],
    }
    expect(verificationPlanSchema.safeParse(duplicate).success).toBe(false)
  })

  it('keeps legacy handoffs without a verification_plan byte-identical and extractVerificationPlan returns null', () => {
    const baseInput: SubmitHandoffInput = {
      submission_id: 'legacy-sub-1',
      target: { card_id: `${jiraCardPrefix}71001` },
      title: 'Legacy handoff',
      owner: 'Firstmate',
      area: 'Engineering',
      objective: 'Preserve legacy behavior',
      spec_markdown: 'Legacy spec body',
      acceptance_criteria: ['Works without plan'],
      decisions: [],
      forbidden_approaches: [],
      references: [],
    }
    expect(submitHandoffSchema.safeParse(baseInput).success).toBe(true)
    const contract = implementationContract(baseInput, 'Fixture', true)
    expect(contract.plan).toBeUndefined()
    expect(extractVerificationPlan(contract.text)).toBeNull()
    expect(contract.text).not.toContain('# Verification plan')
    const quoted = implementationContract({ ...baseInput, spec_markdown: renderVerificationPlan(samplePlan) }, 'Fixture')
    expect(extractVerificationPlan(quoted.text, quoted.manifest)).toBeNull()
    const actual = { ...samplePlan, criteria: samplePlan.criteria.slice(0, 1) }
    const planned = implementationContract({ ...baseInput, verification_plan: actual, decisions: [renderVerificationPlan(samplePlan)] }, 'Fixture')
    expect(extractVerificationPlan(planned.text, planned.manifest)).toEqual(actual)
  })

  it('renders and losslessly extracts the verification plan and identifies only changed criteria across revisions', () => {
    const rendered = renderVerificationPlan(samplePlan)
    expect(rendered).toContain('# Verification plan')
    expect(rendered).toContain('## AC-01')
    expect(rendered).toContain('Owner reserved: None')
    expect(rendered).toContain('Release checks: None')
    expect(extractVerificationPlan(rendered)).toEqual(samplePlan)

    const revised: VerificationPlan = {
      ...samplePlan,
      criteria: samplePlan.criteria.map(criterion =>
        criterion.criterion_id === 'AC-02'
          ? { ...criterion, proof_required: 'Updated proof: retain both links and screenshot of open second card' }
          : criterion,
      ),
    }
    expect([...changedCriteriaBetweenPlans(samplePlan, revised)]).toEqual(['AC-02'])

    const sharedSetupChanged: VerificationPlan = {
      ...samplePlan,
      shared_setup: 'Updated shared environment',
    }
    expect([...changedCriteriaBetweenPlans(samplePlan, sharedSetupChanged)]).toEqual(['AC-01', 'AC-02', 'AC-03', 'AC-04'])
  })

  it('records, reads back, and revises a handoff with verification_plan end-to-end without extra owner approval', async () => {
    const root = await mkdtemp(join(tmpdir(), 'verify-plan-handoff-'))
    try {
      const jira = createSyntheticJiraFixture()
      const api = new NotionApi(jira.fetcher, 0)
      const reader = new WorkReader(undefined, api, jira.config)
      const workflow = new WorkflowOperations(reader, async () => [], root)

      const initialInput: SubmitHandoffInput = {
        submission_id: 'plan-demo-1',
        target: { card_id: jira.cardId },
        title: 'Sample handoff card',
        owner: 'Firstmate',
        area: 'Engineering',
        objective: 'Verify prepro verification plan handoff',
        spec_markdown: 'Detailed specification text',
        acceptance_criteria: samplePlan.criteria.map(c => `${c.criterion_id}: ${c.outcome.expect}`),
        verification_plan: samplePlan,
        decisions: ['Plan approval rides with scope approval'],
        forbidden_approaches: ['No auto-acceptance'],
        references: [],
      }

      const first = await workflow.submitHandoff(initialInput, 'ChatGPT')
      expect(first).toMatchObject({
        outcome: 'saved',
        record: {
          state: 'updated',
          full_spec_readback: 'verified',
          verification_plan: {
            schema: 'tinstar.verification-plan.v1',
            criteria_count: 4,
            criterion_ids: ['AC-01', 'AC-02', 'AC-03', 'AC-04'],
          },
        },
        assignment: { status: 'Todo' },
      })

      const readInitial = await workflow.readImplementationContract(jira.cardId, { offset: 0, limit: 50 }) as any
      expect(readInitial).toMatchObject({
        outcome: 'available',
        verified: true,
        verification_plan: samplePlan,
      })

      // Amend only AC-03 (same submission_id, new revision_id + expected_contract_hash)
      const amendedPlan: VerificationPlan = {
        ...samplePlan,
        criteria: samplePlan.criteria.map(c =>
          c.criterion_id === 'AC-03'
            ? { ...c, setup: { ...c.setup, build: 'build-demo-505-3' } }
            : c,
        ),
      }
      const second = await workflow.submitHandoff({
        ...initialInput,
        revision_id: 'rev-2',
        expected_contract_hash: (first.record as any).spec_hash,
        verification_plan: amendedPlan,
      }, 'ChatGPT')
      expect(second).toMatchObject({
        outcome: 'saved',
        record: {
          verification_plan: {
            changed_criterion_ids: ['AC-03'],
          },
        },
      })

      const readRevised = await workflow.readImplementationContract(jira.cardId, { offset: 0, limit: 50 }) as any
      expect(readRevised).toMatchObject({
        outcome: 'available',
        verified: true,
        verification_plan: amendedPlan,
        changed_criterion_ids: ['AC-03'],
      })
      const third = await workflow.submitHandoff({
        ...initialInput, revision_id: 'rev-3', expected_contract_hash: readRevised.manifest.hash,
        verification_plan: { ...amendedPlan, criteria: amendedPlan.criteria.map(c =>
          c.criterion_id === 'AC-01' ? { ...c, proof_required: 'New screenshot' } : c) },
      }, 'ChatGPT')
      expect(third.outcome).toBe('saved')
      const latest = await workflow.readImplementationContract(jira.cardId, { offset: 0, limit: 50 }) as any
      expect(latest.criterion_changed_at['AC-03']).toBe(readRevised.criterion_changed_at['AC-03'])
      expect(Date.parse(latest.criterion_changed_at['AC-01'])).toBeGreaterThan(Date.parse(latest.criterion_changed_at['AC-03']))
      const packet = assembleReviewPacket({
        card: { id: jira.cardId, key: 'TSSPIKE-710', title: initialInput.title, status: 'Review', updated_at: '2026-12-22T18:00:00Z' },
        contract: latest,
        comments: { complete: true, items: [
          { id: '1', body: 'Independent check AC-03 PASS build: rev-3', created_at: '2026-12-22T14:00:00Z' },
          { id: '2', body: 'Independent check AC-01 PASS build: rev-3', created_at: '2026-12-22T17:00:00Z' },
        ] },
        attachments: { status: 'available', items: [] },
      })
      expect(packet.findings.map(f => f.state)).toEqual(['pass', 'missing', 'stale', 'missing'])
      // Prior version remains readable
      const readOld = await workflow.readImplementationContract(jira.cardId, {
        revision: (first.record as any).spec_version,
        offset: 0,
        limit: 50,
      }) as any
      expect(readOld).toMatchObject({
        outcome: 'available',
        verification_plan: samplePlan,
      })

      // Legacy contract check: ImplementationContracts works with no plan
      const content = new WorkflowContent(reader)
      const contracts = new ImplementationContracts(content)
      expect(digest(readOld.chunks.map((c: any) => c.text).join(''))).toBe((first.record as any).spec_hash)
      expect(await contracts.read(jira.cardId, { offset: 0, limit: 50 })).toMatchObject({ outcome: 'available' })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
