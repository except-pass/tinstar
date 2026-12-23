import { designContextSchema } from './designContext'
import { releasePull } from './pullIdentity'
import { reviewEvidenceSchema, reviewResponseSchema } from './reviews'
import { z } from 'zod'
import { decisionProposalSchema } from './decisionProposal'
import { firstMateRequestSchema } from './deskSource'
import { cardIdSchema, jiraWorkIdSchema } from './workIdentity'
import { waitingForTypes } from './waitingForPolicy'
export { cardIdSchema } from './workIdentity'
export const leaseTokenSchema = z.string().min(1).max(256).optional()
const identity = z.string().min(1).max(1024).refine(value => value === value.trim() && !/[\u0000-\u001f\u007f]/.test(value), 'Use an exact nonempty identity')
export const firstmateWorkerSchema = z.object({ kind: z.literal('firstmate'), fm_home: identity, task_id: identity, first_observed_spawn_gen: identity }).strict()
const buildWorkerSchema = (idSchema: z.ZodType<string> = cardIdSchema) => z.discriminatedUnion('kind', [
  firstmateWorkerSchema,
  z.object({ kind: z.literal('external'), system: identity, run_id: identity, reference: z.string().url().max(2048).refine(value => /^https?:/.test(value), 'Use an HTTP run reference'),
    card_id: idSchema, observed_at: z.string().datetime({ offset: true }), state: z.literal('running'), evidence: z.string().min(12).max(2000) }).strict(),
])
export const workerSchema = buildWorkerSchema()
export const buildStartWorkSchema = (idSchema: z.ZodType<string> = cardIdSchema) => z.object({ lease_token: leaseTokenSchema, card_id: idSchema, operation_id: z.string().min(1).max(128), worker: buildWorkerSchema(idSchema),
  expected: z.object({ owner: z.string().nullable(), status: z.string().nullable(), worker_links: z.string().nullable() }).strict().optional(),
}).strict()
export const startWorkSchema = buildStartWorkSchema()
export type StartWorkInput = z.infer<typeof startWorkSchema>
export const searchWorkSchema = z.object({ owner: z.string().min(1).max(200).optional(), statuses: z.array(z.string().min(1).max(100)).min(1).max(30).optional(),
  initiative: z.string().min(1).max(200).optional(), epic: z.string().min(1).max(200).optional(), checkpoint_before: z.string().datetime({ offset: true }).optional(),
  history: z.boolean().default(false), query: z.string().max(500).default(''), patterns: z.array(z.enum(['active', 'blocked', 'decision', 'stalled', 'unstaffed', 'mismatch', 'stale', 'idle'])).max(8).default([]),
  offset: z.number().int().min(0).max(2000).default(0), limit: z.number().int().min(1).max(100).default(50), refresh: z.boolean().default(false),
}).strict()
export type SearchWorkInput = z.infer<typeof searchWorkSchema>
export const getWorkSchema = z.object({ lease_token: leaseTokenSchema, card_id: cardIdSchema, details: z.boolean().default(true), refresh: z.boolean().default(false),
  implementation_contract: z.object({ revision: z.string().max(128).optional(), offset: z.number().int().nonnegative().default(0), limit: z.number().int().min(1).max(20).default(10) }).strict().optional(),
}).strict()
// Ordinary properties are explicit; policy fields have operations so neither
// the Inspector nor MCP can bypass coupled transitions through a raw editor.
const prose = z.string().trim().min(1).max(12000)
const label = z.string().trim().min(1).max(200)
export const ordinaryPropertiesSchema = z.object({
  Name: label.optional(), Area: label.optional(), Priority: label.nullable().optional(),
  'Sub-area': label.nullable().optional(), Attention: label.nullable().optional(),
  Initiative: z.union([label, z.array(cardIdSchema).max(100)]).nullable().optional(),
  Epic: z.union([label, z.array(cardIdSchema).max(100)]).nullable().optional(),
  'Parent item': z.array(cardIdSchema).max(100).optional(),
  Link: z.string().url().max(2048).nullable().optional(),
  'Due Date': z.string().max(100).nullable().optional(), 'Start Date': z.string().max(100).nullable().optional(),
  'Next action': prose.optional(),
}).strict()
const contentSchema = z.object({ brief: prose.optional(), acceptance_criteria: prose.optional() }).strict()
const base = { lease_token: leaseTokenSchema, card_id: cardIdSchema, operation_id: z.string().min(1).max(128),
  expected: z.record(z.unknown()).optional() }
const resolvedWait = z.string().min(1)
const waitId = z.string().trim().min(1).max(2048)
export const waitSchema = z.object({
  type: z.enum(waitingForTypes).describe('Actor, Event or Work.'),
  id: waitId.describe('Actor identity, stable event reference or exact Work card ID.'),
  dependency: prose.describe('Actual blocker.'),
  unblocks_when: prose.describe('Observable unblock condition.'),
  follow_up_by: label.describe('Follow-up owner.'),
  next_check_in: z.string().trim().min(1).max(100).describe('Future ISO 8601 date or timestamp. Notion stores minutes.'),
}).strict()
const next = { owner: label, status: z.enum(['Queued', 'Todo', 'Backlog', 'In Progress', 'Waiting For', 'Done', 'Archived']),
  worker: workerSchema.optional(), disposition: prose.optional(), evidence: prose.optional(),
  wait: waitSchema.optional() }
const checkpointSchema = z.object({ assessment: prose, evidence: prose, next_action: prose,
  next_check_in: z.string().min(1).max(100), confirmation: z.enum(['provisional', 'owner-confirmed']),
  request_id: z.string().uuid().optional(), blocker: prose.optional() }).strict()
export const decisionOptionsSchema = z.array(z.object({ id: identity.refine(value => value.length <= 128, 'Use an identity of at most 128 characters'), label }).strict()).min(1).max(5)
  .refine(options => new Set(options.map(option => option.id)).size === options.length, 'Option ids must be unique')
const cardDecisionSchema = z.object({
  request_id: z.string().min(1).max(128), question: prose, requested_from: label, options: decisionOptionsSchema.optional(),
}).strict()
const reviewRecovery = z.object({ reason: prose, confirmed_absent: z.literal(true) }).strict().optional()
export const answerDecisionSchema = z.object({ ...base, kind: z.literal('answer_decision'), request_id: z.string().min(1).max(128), answer: z.string().min(1).max(12000).refine(value => value.trim().length > 0, 'An answer is required'), option_id: identity.refine(value => value.length <= 128, 'Use an identity of at most 128 characters').optional(),
    next: z.object(next).strict(), source_request: firstMateRequestSchema.optional(), resolve_wait: resolvedWait.optional(), legacy_action: label.optional() }).strict()
export const updateWorkSchema = z.discriminatedUnion('kind', [
  z.object({ ...base, kind: z.literal('not_for_me'), reason: z.string().trim().min(1).max(1000).refine(value => !/[\r\n]/.test(value), 'Use a one-line reason') }).strict(),
  z.object({ ...base, kind: z.literal('submit_for_review'), retry_missing_note: reviewRecovery, review: reviewEvidenceSchema }).strict(),
  z.object({ ...base, kind: z.literal('accept_review'), retry_missing_note: reviewRecovery, ...reviewResponseSchema.shape }).strict(),
  z.object({ ...base, kind: z.literal('request_review_changes'), retry_missing_note: reviewRecovery, ...reviewResponseSchema.shape }).strict(),
  z.object({ ...base, kind: z.literal('close_worker'), worker: firstmateWorkerSchema, disposition: z.enum(['done', 'failed', 'absent', 'cancelled']), evidence: prose }).strict(),
  z.object({ ...base, kind: z.literal('release_wait'), pulls: z.array(z.string().max(2048).refine(value => releasePull(value) !== null, 'Use a GitHub PR URL')).min(1).max(100), evidence: prose }).strict(),
  z.object({ ...base, kind: z.literal('edit'), properties: ordinaryPropertiesSchema.optional(), content: contentSchema.optional(), note: prose.optional() }).strict(),
  z.object({ ...base, kind: z.literal('assign'), owner: label, status: z.enum(['Queued', 'Todo', 'Backlog']).default('Queued'), note: prose.optional(), resolve_wait: resolvedWait.optional() }).strict(),
  z.object({ ...base, kind: z.literal('checkpoint'), checkpoint: checkpointSchema }).strict(),
  z.object({ ...base, kind: z.literal('wait'), ...waitSchema.shape, replace_wait: resolvedWait.describe('Exact current entry to replace. Include every line of a multiline wait.').optional(), note: prose.optional() }).strict(),
  z.object({ ...base, kind: z.literal('request_decision'), ...cardDecisionSchema.shape, proposal: decisionProposalSchema.optional(),
    action: label.default('Decision'), source_request: firstMateRequestSchema.optional() }).strict(),
  z.object({ ...base, kind: z.literal('withdraw_decision'), request_id: cardDecisionSchema.shape.request_id, reason: prose }).strict(),
  z.object({ ...base, kind: z.literal('supersede_decision'), request_id: cardDecisionSchema.shape.request_id, reason: prose, replacement: cardDecisionSchema }).strict(),
  answerDecisionSchema,
  z.object({ ...base, kind: z.literal('complete'), disposition: prose, evidence: prose }).strict(),
  z.object({ ...base, kind: z.literal('park'), disposition: prose, status: z.enum(['Backlog', 'Archived']).default('Backlog') }).strict(),
])
export type UpdateWorkInput = z.infer<typeof updateWorkSchema>
export const createWorkSchema = z.object({ operation_id: z.string().min(1).max(128), name: label, owner: label, area: label,
  status: z.enum(['Queued', 'Todo', 'Backlog']).default('Queued'),
  properties: ordinaryPropertiesSchema.omit({ Name: true, Area: true }).optional(), content: contentSchema.optional(),
}).strict()
export type CreateWorkInput = z.infer<typeof createWorkSchema>
const jiraCreationTargetMessage = 'Jira is the only creation target. Use provider "jira".'
export const jiraCreationProvider = z.literal('jira', { errorMap: () => ({ message: jiraCreationTargetMessage }) })
const reference = z.string().url().max(2048).refine(value => /^https?:/.test(value), 'Use a durable HTTP reference')
export const verificationMethods = [
  'automated_check',
  'independent_test',
  'visual_comparison',
  'human_experience',
  'explicit_authorization',
] as const
export const verificationCriterionOutcomeSchema = z.object({
  given: prose.describe('Starting state before the check runs.'),
  when: prose.describe('Action or trigger exercised by the check.'),
  expect: prose.describe('Observable result or threshold that proves success.'),
  fails_if: prose.describe('Explicit counterexample or failure condition.'),
}).strict()
export const verificationCriterionSetupSchema = z.object({
  environment: prose.describe('Target environment where the check runs (e.g. isolated-ci, staging-web, lab-rig).'),
  role: label.describe('Actor or permission role used during the check.'),
  data: prose.describe('Fixture, account or sample dataset used.'),
  build: z.string().trim().min(1).max(256).nullable().optional().default(null).describe('Build ID, commit SHA or deliverable under test, if fixed up front.'),
  equipment: prose.describe('Browser, device, runner or hardware rig required.'),
  steps: z.array(prose).min(1).max(100).describe('Ordered steps to reproduce the check.'),
}).strict()
export const verificationPlanCriterionSchema = z.object({
  criterion_id: z.string().trim().min(1).max(256).describe('Stable criterion ID (e.g. AC-01) preserved across revisions.'),
  outcome: verificationCriterionOutcomeSchema,
  method: z.string().trim().min(1).max(256).describe('Verification method: automated_check, independent_test, visual_comparison, human_experience, explicit_authorization (combined as needed).'),
  setup: verificationCriterionSetupSchema,
  proof_required: prose.describe('What the worker must provide and what it must show, plus any approved reference for comparisons.'),
  proof_location: prose.optional().describe('Where the worker must attach or link the proof (e.g. Jira comment, Jira attachment, CI artifact URL).'),
  reviewer: label.describe('Who independently checks this criterion and how.'),
  owner_reserved: prose.nullable().default(null).describe('Judgment, authority or exception reserved solely for the owner, or null.'),
  release_checks: z.array(prose).max(100).default([]).describe('Post-acceptance release checks (where, by whom, with what proof), or empty array for none.'),
}).strict()
export const verificationPlanSchema = z.object({
  schema: z.literal('tinstar.verification-plan.v1').default('tinstar.verification-plan.v1'),
  shared_setup: prose.optional().describe('Shared setup, build identity and boundaries applying across criteria.'),
  criteria: z.array(verificationPlanCriterionSchema).min(1).max(200),
  release_boundary: prose.optional().describe('Separate deployment/production release boundary; plan approval never pre-authorizes final acceptance.'),
}).strict().superRefine((plan, ctx) => {
  const seen = new Set<string>()
  for (const [index, criterion] of plan.criteria.entries()) {
    if (seen.has(criterion.criterion_id)) {
      ctx.addIssue({
        code: 'custom',
        path: ['criteria', index, 'criterion_id'],
        message: `Duplicate criterion_id in verification_plan: ${criterion.criterion_id}`,
      })
    }
    seen.add(criterion.criterion_id)
  }
})
export type VerificationPlanCriterion = z.infer<typeof verificationPlanCriterionSchema>
export type VerificationPlan = z.infer<typeof verificationPlanSchema>
export const submitHandoffSchema = z.object({
  lease_token: leaseTokenSchema,
  submission_id: identity.refine(value => value.length <= 128, 'Maximum 128 characters'),
  target: z.union([
    z.object({ card_id: z.union([cardIdSchema, jiraWorkIdSchema]) }).strict(),
    z.object({ external_ref: identity.refine(value => value.length <= 512, 'Maximum 512 characters'), candidate_ids: z.array(cardIdSchema).max(20).default([]) }).strict(),
  ]),
  title: label, area: label, owner: label,
  initiative: ordinaryPropertiesSchema.shape.Initiative, epic: ordinaryPropertiesSchema.shape.Epic,
  priority: label.optional(), parent_card_id: cardIdSchema.optional(),
  objective: z.string().min(1).max(12000), spec_markdown: z.string().min(1).max(1000000),
  acceptance_criteria: z.array(z.string().min(1).max(100000)).min(1).max(200),
  design_context: designContextSchema.optional(),
  verification_plan: verificationPlanSchema.optional(),
  decisions: z.array(z.string().min(1).max(100000)).max(200),
  forbidden_approaches: z.array(z.string().min(1).max(100000)).max(200),
  references: z.array(z.object({ url: reference, description: label, durable: z.literal(true) }).strict()).max(100),
  source_conversation: reference.optional(),
  ui_prototype: reference.optional(),
  revision_id: identity.refine(value => value.length <= 128, 'Maximum 128 characters').optional(), expected_contract_hash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  // A specification never implicitly reassigns/reopens an existing card.
  assignment: z.object({ owner: label, status: z.enum(['Queued', 'Todo', 'Backlog']), expected_owner: z.string().nullable(), expected_status: z.string().nullable() }).strict().optional(),
}).strict()
export type SubmitHandoffInput = z.infer<typeof submitHandoffSchema>
export const workflowRules = {
  pr_authorization: 'PR details require owner authorization through the existing trusted Tailscale ask.ownerLogins check. MCP work views retain asks with an explicit authorization placeholder.',
  version: 'tinstar.workflow.s4', enforced: [
    'New board work goes to Jira TSW. Direct creation starts in Backlog. An implementation handoff verifies the contract before queuing work.',
    'Start work requires Owner and current worker evidence. Legacy Start also requires Area.',
    'First Mate workers retain exact home, task and spawn-generation identities. External runs retain their system, run reference, card and authenticated reporter; their evidence is consumer-reported, not independently verified.',
    'Unknown, stale or historical worker evidence does not authorize a new start. Existing worker state is never silently repaired; unrelated notes/corrections remain possible.',
    'Waiting For is an independent blocker. The wait writes Status, Waiting For Type (Actor, Event or Work), Waiting For ID, the dependency line and a future Next check-in together. Worker assignment, First Mate pickup, queue position and a check-in date alone stay Queued. Leaving Waiting For resolves one exact wait and stays Waiting For while another wait remains.',
    'A decision answer names the next Owner/Status and clears only that request. Other asks, waits and worker history survive.',
    'Completion/parking requires a caller-supported disposition; a merge or worker exit never implies business completion.',
    'Next check-in uses America/New_York, date-only means 9 AM. Checkpoints require assessment, evidence, next action and provisional/owner-confirmed attribution. In Progress appointments obey the board ceiling. Ordinary activity never advances them.',
    'Notion remains authoritative for existing work; explicitly configured synthetic Jira cards have Jira as their sole source. Unconfirmed writes report not-saved or partially-saved. Ordinary workflow has no offline write queue or automatic replay/restart recovery; bounded review operations use durable source reconciliation; other operations repair only a missing note in-process while the card remains unchanged after a confirmed property write. Otherwise review current state and re-issue with a new operation_id. Source-bound recorded decisions have the narrow recovery exception described in operations.repair.',
    'UI and MCP use the same serialized operations and authenticated actor. Firstmate pickup is Queued only; active edits are contextual updates, never worker dispatch.',
  ],
  operations: {
    read: ['search_work: current assigned cards, independent of UI filters; history is explicit', 'get_work: exact card, properties/worker evidence and optional bounded body/comments', 'get_work_views: shared Needs Will/PR evidence and advisory execution warnings; no window required'],
    write: ['submit_handoff: stable submission_id, exact existing card_id or external_ref to create a Jira TSW ticket, declared title/area/owner, objective, entire spec_markdown, explicit acceptance_criteria/decisions/forbidden_approaches/references, and optional verification_plan (tinstar.verification-plan.v1 with stable criterion_id, outcome {given,when,expect,fails_if}, method, setup {environment,role,data,build?,equipment,steps}, proof_required/proof_location, reviewer, owner_reserved, release_checks). Plan approval rides with scope approval and never pre-authorizes final review; revisions require revision_id and expected_contract_hash and invalidate evidence for changed criteria. Exact full contract is paginated by get_work implementation_contract; read every chunk and verify hash. Same-ID retries reconcile durable receipts; uncertain appends are never replayed. Separate record/assignment/delivery/execution outcomes; inbox delivery is not worker acceptance.', 'create_work: Jira TSW ticket with operation_id and name; optional owner, description and issue_type', 'start_work: card_id, operation_id, worker (firstmate exact home/task/spawn generation, or external system/run_id/reference/card_id/observed_at/state/evidence)', 'update_work: card_id, operation_id, kind (not_for_me,submit_for_review,accept_review,request_review_changes,close_worker,release_wait,edit,assign,checkpoint,wait,request_decision,withdraw_decision,supersede_decision,answer_decision,complete,park); use tool schema for coupled fields'],
    reviews: 'submit_for_review binds canonical card/deliverable/SHA, explicit PR heads, guarded deployment and smoke receipt, live URL, acceptance scope and UI screenshots (or non-UI proof). accept_review/request_review_changes record explicit owner feedback. Full-scope acceptance checks current waits/children before Done; unfinished work returns to Firstmate Queued. Durable same-identity recovery preserves existing feedback. Never infer owner acceptance from CI or deployment.',
    returns: 'not_for_me requires a held lease and a one-line reason. It records the owner return, clears Will action, replaces the owner wait with the declared mate blocker, queues an existing Firstmate bridge notice, then releases the lease. Unknown mate or unconfirmed note/notice retains the lease. Read get_work after a lost final response.',
    decisions: 'request_decision records request_id, question, requested_from and action; optional options [{id,label}] publishes up to five choices. Optional proposal captures tinstar.decision-proposal.v1 advisory data (proposal_id, exact queue request_key, optional card_id, question, rationale, recommended_action_id, actions [{id,label,instruction,merge?}], HTTPS references, source {kind:firstmate-request,id,revision}, published_at, supersedes) at publication time; bind First Mate work/hold proposals with source_request. A selection uses the existing Ask receipt path and never closes a card. answer_decision option_id must name an existing published choice; answer preserves verbatim owner wording and can qualify that choice. answer_decision requires that request_id, answer and next {owner,status}; In Progress also requires worker, Waiting For requires the full wait (type, id, dependency, unblock, follow-up, future Next check-in), Done/Archived requires disposition/evidence. legacy_action and resolve_wait clear only explicitly identified legacy asks/waits. A resolved wait leaves Waiting For in place while another wait remains.',
    decision_withdrawals: 'withdraw_decision takes the exact open card-native request_id and a reason. supersede_decision also takes replacement {request_id,question,requested_from,options?} with a fresh ID and the original action tag. The audit comment records the authenticated caller, timestamp and reason, and includes the replacement in the same comment. Both retire the old request and invalidate its Desk packet while preserving other requests, waits, worker links, owner and status. Absent, answered and withdrawn requests are refused. Close First Mate-bound requests at their source.',
    checkpoints: 'checkpoint requires assessment, evidence, next_action, next_check_in, confirmation (provisional or owner-confirmed); include the original watchdog request_id when responding, and blocker when applicable. Business days 8 AM–8 PM Eastern: at most four hours; otherwise no later than 10 AM next business morning. Date-only is 9 AM Eastern; Due Date is a separate delivery deadline.',
    repair: 'Retry identical operation_id and intent after an uncertain response. A definite result with requires_new_operation_id means refresh and explicitly re-issue. Ordinary repair is limited to a missing history note in-process while its confirmed card state is unchanged. Exception: existing refresh/pickup reconciliation can resume an immutable Notion-recorded decision answer after restart against its original preconditions, bound to the exact First Mate home/task/request kind/id, published question, generation and canonical card link (authoritative explicit source reference, otherwise one validated First Mate tasks home/task match under fresh complete coverage). Unrelated edits prevent replay. The existing outbox delivers the answer; resolution requires both acknowledgment of that exact delivery and fresh, complete source closure, confirmed in Notion. Missing/ambiguous binding, contradictory answers, changed question/generation or ambiguous card linkage require verification; stale/incomplete source evidence never authorizes delivery. See docs/features/workflow.md#first-mate-decision-reconciliation for the authoritative recovery and direct-answer contract.',
  },
  views: ['Associated PR absence suppresses only the merge ask when repository open inventory is fresh, complete and covers that identity: all-open, or authored-or-associated with an active association. Unknown scope and Link/Evidence-only identities outside the scope remain PR state unverified with unknown readiness and no extra lookup. Partial/stale/unavailable coverage retains it as PR state unverified. This infers not-open, never merged, delivered or complete; no extra PR lookups or history are added.', 'Needs Will requires a current explicit ask; green PRs alone do not create merge permission. Request age is unknown unless request history supplies a timestamp; PR creation is labelled separately.', 'In Progress warnings inspect linked sources with their existing freshness windows. Stale or missing evidence is unknown, never stranded. Warnings do not mutate or block existing cards.'],
  retained_dependencies: ['First Mate owns worker dispatch/supervision and its inbox. Tin Star owns pickup/update notices and the mechanical check-in watchdog.', 'The Mac poller and duplicate PM Bot monitors are retired by their owners only after guarded live feed validation. No paused routine is restarted; PM Bot reasoning/reporting remains.'],
}
export interface DecisionResolutionStatus {
  state: 'pending' | 'resolved' | 'verification-needed'
  message: string
  delivery_id?: string
  source_anchor?: string
  request_id?: string
  requests?: DecisionResolutionStatus[]
}
export interface StartWorkResult {
  outcome: 'saved' | 'not-saved' | 'partially-saved'
  code: string
  message: string
  operation_id: string
  saved_fields: string[]
  decision_resolution?: DecisionResolutionStatus
  requires_new_operation_id?: boolean
  card?: unknown
}

/** External runs are deliberately separate from native FM identities/claims.
 * A recent report is attribution, not independent runtime verification. */
const reportedWorkerSchema = buildWorkerSchema(cardIdSchema.or(jiraWorkIdSchema))

export function externalWorkers(value: unknown, now = Date.now()) {
  if (typeof value !== 'string') return []
  return value.split('\n').flatMap(line => {
    try {
      const row = JSON.parse(line)
      if (row.schema !== 'tinstar.external-worker.v1' || typeof row.reported_by !== 'string') return []
      const { schema: _schema, reported_by, ...input } = row
      const parsed = reportedWorkerSchema.safeParse(input)
      if (!parsed.success || parsed.data.kind !== 'external') return []
      const age = now - Date.parse(parsed.data.observed_at)
      return [{ ...parsed.data, reported_by, verification: 'consumer-reported' as const,
        freshness: age >= -30_000 && age < 300_000 ? 'current-report' as const : 'unknown' as const }]
    } catch { return [] }
  })
}
