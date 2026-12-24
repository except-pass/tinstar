import { z } from 'zod'
import {
  NO_CRITERIA_ID, planCriterionSchema, reviewerVerdictCurrency, reviewFindingSchema,
  type ReviewFinding, type ReviewPacket, type ReviewerVerdictRef,
} from '../../shared/reviewPacket'
import { ownerDecision } from '../../shared/ownerDecision'
import { approvalDestination } from './hold'

const planSchema = z.array(planCriterionSchema).min(1)
  .refine(plan => new Set(plan.map(item => item.criterion_id)).size === plan.length)
const closed: ReviewFinding['state'][] = ['fail', 'waived', 'substitute']

/**
 * The criteria of a current result, when it covers every criterion of the card. Inspector works them
 * out itself for a card without a written list. Null when the result has no such plan.
 */
export function inspectorPlan(card: ReviewPacket, verdict: ReviewerVerdictRef | null): Pick<ReviewPacket, 'plan' | 'findings'> | null {
  const parsed = planSchema.safeParse(verdict?.plan)
  if (!parsed.success || !Array.isArray(verdict?.findings)) return null
  const own = card.plan.filter(item => item.criterion_id !== NO_CRITERIA_ID)
  if (parsed.data.some(item => item.criterion_id === NO_CRITERIA_ID)
    || own.some(item => !parsed.data.some(other => other.criterion_id === item.criterion_id))) return null
  const given = verdict.findings as Array<{ criterion_id?: unknown } | null>
  // The card's own wording and reservations stay.
  const plan = parsed.data.map(item => own.find(other => other.criterion_id === item.criterion_id) ?? item)
  const findings = plan.map(({ criterion_id }): ReviewFinding => {
    const original = card.findings.find(item => item.criterion_id === criterion_id)
    if (original && closed.includes(original.state)) return original
    const result = reviewFindingSchema.safeParse(given.find(item => item?.criterion_id === criterion_id))
    return result.success ? result.data : { criterion_id, state: 'missing', basis: 'independent', verifier: null, checked_at: null,
      evidence_ids: [], note: 'Inspector gave no result for this point.' }
  })
  return { plan, findings }
}

/**
 * Whether Inspector proved every point of this card itself. It checked the files behind each point
 * when it wrote the result, so the page does not need to have them again.
 */
export function inspectorProvedAll(packet: ReviewPacket, verdict: ReviewerVerdictRef | null, hold?: string | null): boolean {
  if (!verdict || hold?.trim() || reviewerVerdictCurrency(packet, verdict) !== 'current') return false
  const { recommendation } = verdict
  const plan = inspectorPlan(packet, verdict)
  return recommendation.action === 'accept' && recommendation.eligible === true && Boolean(approvalDestination(recommendation.destination))
    && !recommendation.blockers.length && !recommendation.unmet_criterion_ids.length
    && !verdict.doubt && !ownerDecision(verdict)
    && plan !== null && plan.plan.length === packet.plan.length && plan.plan.every(item => item.owner_reserved === null)
    && [...plan.findings, ...packet.findings, ...(verdict.findings as ReviewFinding[])].every(item =>
      item?.state === 'pass' && item.basis === 'independent' && Array.isArray(item.evidence_ids) && item.evidence_ids.length > 0)
    && packet.evidence_requests.every(item => item.state === 'answered')
    && (packet.owner_choice === null || (packet.owner_choice.kind === 'ship' && packet.owner_choice.destination === recommendation.destination))
}
