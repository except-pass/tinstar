import { expect, it } from 'vitest'
import example from '../../../shared/fixtures/designContext.v1.json'
import samplePacket from '../../../shared/fixtures/designPacket.v1.json'
import legacy from '../../../shared/fixtures/reviewPackets.v1.json'
import { designHistorySchema, isCriterionProven, isPacketEligibleForBatch, reviewPacketSchema } from '../../../shared/reviewPacket'
import { submitHandoffSchema, verificationPlanSchema } from '../../../shared/workflow'
import { implementationContract, ImplementationContracts, extractVerificationPlan } from '../../reconciliation/implementationContract'
import { contractDesign } from '../../reconciliation/designContext'
import { createBlockText, type WorkflowContent, type WorkflowCreateBlock } from '../../reconciliation/workflowContent'
import { assembleReviewPacket, type InspectorComment, type InspectorContractInput } from '../assemblePacket'

const card = { key: 'DEMO-1', id: '1', title: example.handoff.title, status: 'Review', updated_at: '2026-02-02T00:00:00Z' }
const input = {
  card, comments: { items: [], complete: true }, attachments: { status: 'available' as const, items: [] },
  build: { revision: 'r1', kind: 'test', url: null }, assembled_at: '2026-02-03T00:00:00Z',
}
const pass: InspectorComment = {
  id: '1', body: 'Both checks passed', kind: 'independent_check', outcome: 'pass',
  criterion_ids: ['AC-01', 'AC-02'], created_at: '2026-02-01T12:00:00Z', build_revision: 'r1',
}

it('AC1 assembles three cards with sourced context before results and keeps formal parents separate', () => {
  const epic = { ...example.handoff.design_context.epic, state: 'assigned' as const }
  const cards = [
    { ...card, description: 'Reader retries an export.', epic },
    { ...card, key: 'DEMO-2', description: 'Problem: A chart scrolls.', links: [{ target_key: epic.key, label: 'related' }] },
    { ...card, key: 'DEMO-3', description: null },
  ]
  const packets = cards.map(card => assembleReviewPacket({ ...input, card }))
  for (const [i, packet] of packets.entries()) {
    expect(packet.design_context?.original).toMatchObject({
      initiative: { state: 'unassigned' }, epic: i ? { state: 'unassigned' } : epic,
      background: cards[i]!.description, background_inferred: i !== 2,
      background_source: i === 2 ? null : expect.stringContaining(packet.card_key),
      problem: i === 1 ? 'A chart scrolls.' : null, original_design_intent: null, broader_objective: null,
    })
    expect(Object.keys(packet).indexOf('design_context')).toBeLessThan(Object.keys(packet).indexOf('findings'))
  }
})

it('AC2 reads the unchanged original and each approved revision and expires only affected proof', async () => {
  const sections: { id: string; text: string; type: string; createdAt: string }[] = []
  const contracts = new ImplementationContracts({
    sections: async () => sections, recoverAppliedWrite: () => undefined,
    appendBlocks: async (_id: string, blocks: WorkflowCreateBlock[]) => {
      for (const block of blocks) sections.push({ id: String(sections.length), type: block.type, text: createBlockText(block), createdAt: card.updated_at })
    },
  } as unknown as WorkflowContent)
  const save = async (raw: unknown) => {
    const contract = implementationContract(submitHandoffSchema.parse(raw), 'demo-writer', true)
    await contracts.write(card.id, contract, {}, async () => {})
    return contract
  }
  const readVersion = async (revision?: string) => {
    const result = await contracts.read(card.id, { revision, offset: 0, limit: 20 })
    if (!('chunks' in result)) throw new Error('Expected a completed contract')
    return result
  }
  const first = await save(example.handoff)
  expect(extractVerificationPlan(first.text, first.manifest)).toEqual(first.plan)
  const { revision_id, ...changes } = example.revision
  const amended = await save({
    ...example.handoff, revision_id, expected_contract_hash: first.manifest.hash,
    design_context: { ...example.handoff.design_context, ...changes },
  })
  const read = await readVersion()
  const packet = assembleReviewPacket({ ...input, contract: { ...read, hash: amended.manifest.hash },
    comments: { items: [pass], complete: true } })
  const history = packet.design_context!
  expect(history.original).toMatchObject({ ...example.handoff.design_context, verification_plan: first.plan,
    acceptance_criteria: example.handoff.acceptance_criteria, contract_version: first.manifest.hash })
  expect(history.amendments).toMatchObject([{ ...changes.amendment, revision: {
    revision_id, design_references: changes.design_references, original_design_intent: changes.original_design_intent,
  } }])
  expect(history.effective_revision).toBe(amended.manifest.hash)
  expect(history.effective_design_intent).toBe(changes.original_design_intent)
  expect(packet.findings.map(f => f.state)).toEqual(['stale', 'pass'])
  expect(designHistorySchema.parse(history)).toEqual(history)
  const sample = reviewPacketSchema.parse(samplePacket)
  expect(sample.design_context?.original.original_design_intent).toBe(history.original.original_design_intent)
  expect(sample.design_context?.amendments[0]?.criteria_affected).toEqual(changes.amendment.criteria_affected)
  expect(sample.findings.map(f => f.state)).toEqual(packet.findings.map(f => f.state))
  const third = await save({
    ...example.handoff, revision_id: 'add-filter-proof', expected_contract_hash: amended.manifest.hash,
    design_context: { ...example.handoff.design_context, ...changes, amendment: {
      ...changes.amendment, amendment_id: 'add-filter-proof', criteria_affected: [], summary: 'Require filter evidence.',
    } },
    verification_plan: { ...first.plan, criteria: first.plan!.criteria.map(c =>
      c.criterion_id === 'AC-02' ? { ...c, proof_required: 'Both filters and the response' } : c) },
  })
  const current = await readVersion()
  expect(current.design_context).toMatchObject({
    original: history.original, effective_revision: third.manifest.hash,
    amendments: [history.amendments[0], { criteria_affected: ['AC-02'] }],
  })
  expect(current.criterion_changed_at).toEqual({ 'AC-01': card.updated_at, 'AC-02': card.updated_at })
  const original = await readVersion(first.manifest.version)
  expect(original.chunks.map(c => c.text).join('')).toBe(first.text)
  expect(original).toMatchObject({ design_context: { original: history.original, amendments: [] } })
})

it('AC3 keeps six proof gaps distinct, traceable and ineligible after a passing review', () => {
  const plan = verificationPlanSchema.parse(example.handoff.verification_plan)
  const contract: InspectorContractInput = { verification_plan: { ...plan, criteria: plan.criteria.slice(0, 1) } }
  const assemble = (items: InspectorComment[]) => assembleReviewPacket({ ...input, contract, comments: { items, complete: true } })
  const before = assemble([pass])
  expect(isPacketEligibleForBatch(before)).toBe(true)
  const generation = assemble([pass, {
    id: '3', body: 'Proof not generated: AC-01 recording failed after PASS build: r1', created_at: card.updated_at,
  }])
  expect(generation.findings[0]).toMatchObject({ state: 'not_generated', evidence_ids: ['comment-3'] })
  expect(generation.evidence.at(-1)).toMatchObject({ basis: 'reported', observation: expect.stringContaining('recording failed') })
  const waiver = { source: 'DEMO-1 decision 3', scope: 'AC-01 only' }
  const cases: [string, Partial<InspectorComment>][] = [
    ['fail', { outcome: 'fail' }], ['missing', { outcome: 'missing' }], ['stale', { build_revision: 'r0' }],
    ['inaccessible', { access_status: 'inaccessible' }], ['waived', { kind: 'waiver', waiver, outcome: undefined }],
    ['not_generated', { outcome: 'not_generated' }],
  ]
  for (const [state, change] of cases) {
    const latest = { ...pass, id: '2', created_at: card.updated_at, body: 'Proof update', ...change }
    const packet = assemble(state === 'stale' ? [latest] : [pass, latest])
    expect(packet.findings[0]).toMatchObject({ state, evidence_ids: ['comment-2'] })
    expect(packet.evidence.at(-1)?.source.id).toBe('2')
    if (state === 'waived') expect(packet.findings[0]?.waiver).toEqual(waiver)
    expect(packet.packet_version).not.toBe(before.packet_version)
    expect(packet.owner_choice).toBeNull()
    expect(isCriterionProven(packet, 'AC-01')).toBe(false)
    expect(isPacketEligibleForBatch({ ...packet, owner_choice: { kind: 'ship', destination: 'Done' } })).toBe(false)
  }
})

it('AC4 preserves legacy contracts and packets and labels reconstructed history with its source', () => {
  const { design_context: _context, ...old } = example.handoff
  const contract = implementationContract(submitHandoffSchema.parse(old), 'demo-writer', true)
  expect(contract.text).not.toContain('# Design context')
  expect(extractVerificationPlan(contract.text, contract.manifest)).toEqual(contract.plan)
  expect(reviewPacketSchema.parse(legacy.packets[0])).not.toHaveProperty('design_context')
  const quoted = implementationContract(submitHandoffSchema.parse({
    ...old, initiative: 'Reliable exports',
    spec_markdown: implementationContract(submitHandoffSchema.parse(example.handoff), 'demo-writer').text,
  }), 'demo-writer', true)
  expect(contractDesign(quoted.text, quoted.manifest, quoted.plan ?? null).revision).toMatchObject({
    inferred: true, original_design_intent: old.objective, initiative: { state: 'inferred', title: 'Reliable exports' },
    epic: { state: 'unassigned' }, acceptance_criteria: old.acceptance_criteria,
  })
  const packet = assembleReviewPacket({ ...input, card: { ...card, description: 'Original card wording.' },
    contract: { verification_plan: contract.plan, hash: contract.manifest.hash } })
  expect(packet.design_context?.original).toMatchObject({
    inferred: true, background: 'Original card wording.', background_inferred: true,
    background_source: expect.stringContaining(card.key), verification_plan: contract.plan, rationale: null,
  })
})
