import { z } from 'zod'
import { DESIGN_CONTEXT_SCHEMA, storedDesignContextSchema, hierarchyRefSchema, type HierarchyRef } from '../../shared/designContext'
import type { DesignHistory, DesignRevision } from '../../shared/reviewPacket'
import { submitHandoffSchema, type SubmitHandoffInput, type VerificationPlan } from '../../shared/workflow'
import type { ContractManifest } from './implementationContract'

export function unassignedParent(): HierarchyRef {
  return { state: 'unassigned', key: null, title: null, url: null, note: 'No parent assigned.' }
}

function classifiedParent(value: SubmitHandoffInput['initiative']): HierarchyRef {
  if (!value || !value.length) return unassignedParent()
  return {
    state: 'inferred', key: Array.isArray(value) ? value.join(', ') : null,
    title: typeof value === 'string' ? value : null, url: null, note: 'From the handoff classification.',
  }
}

const savedDesignSchema = storedDesignContextSchema.extend({
  initiative: hierarchyRefSchema, epic: hierarchyRefSchema, acceptance_criteria: z.array(z.string()),
})
const heading = '\n\n# Design context\n'
const marker = 'Tin Star design context: '

export function renderDesignContext(input: SubmitHandoffInput, canonical: (value: unknown) => string): string {
  if (!input.design_context) return ''
  const design = savedDesignSchema.parse({
    ...input.design_context,
    initiative: input.design_context.initiative ?? classifiedParent(input.initiative),
    epic: input.design_context.epic ?? classifiedParent(input.epic),
    acceptance_criteria: input.acceptance_criteria,
  })
  const { background, broader_objective, problem, original_design_intent, rationale, amendment } = design
  // Indent quoted prose so a heading in the design cannot end the plan section.
  const parentLabel = (ref: HierarchyRef) => [ref.state, ref.key, ref.title].filter(Boolean).join(' · ')
  const prose = [
    ['Initiative', parentLabel(design.initiative)], ['Epic', parentLabel(design.epic)],
    ['Background', background], ['Broader objective', broader_objective], ['Problem', problem],
    ['Design intent', original_design_intent], ['Rationale', rationale],
    ...design.design_references.map(ref => [ref.label, ref.version + ' ' + ref.url]),
    ...(amendment ? [['Amendment', amendment.summary + ' — ' + amendment.reason]] : []),
  ].map(([label, value]) => ('- ' + label + ': ' + value).replaceAll('\n', '\n  '))
  return heading + marker + canonical(design) + '\n' + prose.join('\n')
}

// Only the generated slot immediately after the exact specification can supply
// context. Examples quoted in the specification or decisions have no authority.
export function extractDesignContext(text: string, manifest: ContractManifest) {
  const suffix = text.slice(manifest.spec_offset + manifest.spec_length)
  const start = heading + marker
  if (!suffix.startsWith(start)) return null
  return savedDesignSchema.parse(JSON.parse(suffix.slice(start.length).split('\n', 1)[0]!))
}

export function designHistory(original: DesignRevision, amendments: DesignHistory['amendments'] = []): DesignHistory {
  const effective = amendments.at(-1)?.revision ?? original
  return {
    schema: DESIGN_CONTEXT_SCHEMA, original, amendments,
    effective_revision: effective.contract_version, effective_design_intent: effective.original_design_intent,
  }
}

// The old Jira renderer saved the classification as a JSON object. Treat it as
// a historical hint, never as confirmation of the current board hierarchy.
function legacyDesign(text: string, manifest: ContractManifest) {
  const suffix = text.slice(manifest.spec_offset + manifest.spec_length)
  const criteria = suffix.split('\n\n# Acceptance criteria\n')[1]?.split(/\n\n# (?:Verification plan|Approved decisions)\n/)[0]
  const objective = text.slice('# Objective\n'.length, manifest.spec_offset - '\n\n# Approved specification\n'.length)
  const classification = suffix.split('\n# Handoff classification\n').at(-1)?.match(/^\{\n[\s\S]*?\n\}/)?.[0]
  let parents: Pick<SubmitHandoffInput, 'initiative' | 'epic'> | undefined
  if (classification) {
    try {
      parents = submitHandoffSchema.pick({ initiative: true, epic: true }).strip().parse(JSON.parse(classification))
    } catch { /* Unstructured legacy text supplies no parent information. */ }
  }
  return {
    initiative: classifiedParent(parents?.initiative), epic: classifiedParent(parents?.epic),
    amendment: undefined,
    background: null, background_inferred: false, background_source: null,
    broader_objective: null, problem: null, original_design_intent: objective || null,
    rationale: null, design_references: [],
    acceptance_criteria: criteria?.split(/\n(?=\d+\. )/).map(line => line.replace(/^\d+\. /, '')) ?? [],
  }
}

export function contractDesign(text: string, manifest: ContractManifest, plan: VerificationPlan | null) {
  const design = extractDesignContext(text, manifest)
  const { amendment, ...fields } = design ?? legacyDesign(text, manifest)
  const source = 'Implementation contract ' + manifest.version
  const revision: DesignRevision = {
    ...fields, schema: DESIGN_CONTEXT_SCHEMA, source, inferred: !design,
    background_source: fields.background_source ?? (fields.background_inferred ? source : null),
    verification_plan: plan, contract_version: manifest.hash, revision_id: manifest.revision_id,
  }
  return { revision, amendment }
}

export function contractAmendment(
  design: ReturnType<typeof contractDesign>, manifest: ContractManifest, timestamp: string | undefined, changed: Set<string>,
): DesignHistory['amendments'][number] {
  return {
    ...(design.amendment ?? {
      amendment_id: manifest.revision_id, author: manifest.actor, date: timestamp ?? 'unknown',
      reason: 'unknown', approval_source: 'unknown', summary: manifest.revision_id,
    }),
    criteria_affected: [...changed], inferred: !design.amendment, revision: design.revision,
  }
}
