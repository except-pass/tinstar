import { z } from 'zod'
import {
  NO_CRITERIA_ID, planCriterionSchema, reviewerVerdictCurrency, reviewFindingSchema,
  type ReviewFinding, type ReviewPacket, type ReviewerVerdictRef,
} from '../../shared/reviewPacket'
import { ownerDecision } from '../../shared/ownerDecision'
import { approvalDestination } from './hold'
import { buildRelation, isUnstatedBuild } from './chapters/plan'

export const DUPLICATE_CRITERION_NOTE = 'Second look returned duplicate entries for this criterion.'

export interface SecondLookCriterionConfirmation {
  review_cycle_id: string
  packet_version: string
  verdict_logged_at: string
  criteria: Array<{ criterion_id: string; confirmed: boolean }>
}

/** Rejects duplicate or contradictory second-look rows; returns entries only when every criterion appears once. */
export function indexUniqueSecondLookCriteria<T extends { criterion_id: string; confirmed: boolean }>(
  criteria: ReadonlyArray<T>,
): Map<string, T> | null {
  const byId = new Map<string, T>()
  for (const entry of criteria) {
    if (byId.has(entry.criterion_id)) return null
    byId.set(entry.criterion_id, entry)
  }
  return byId
}

export const inspectorPlanSchema = z.array(planCriterionSchema).min(1)
  .refine(plan => new Set(plan.map(item => item.criterion_id)).size === plan.length)
const closed: ReviewFinding['state'][] = ['fail', 'waived', 'substitute']

/**
 * Shared guard: a text-scan `fail` with basis `reported` no longer blocks a criterion when
 * BOTH the current first look (independent pass with opened proof) AND a matching current
 * second look confirmed that exact criterion, and the reported failure did not arrive after
 * the first look ran. Independent failures, waivers, substitutes, and newer failures stay intact.
 */
export function reportedFailClearedByBothLooks(
  packet: ReviewPacket,
  verdict: ReviewerVerdictRef | null,
  secondLook: SecondLookCriterionConfirmation | null | undefined,
  criterionId: string,
): boolean {
  if (!verdict || !secondLook) return false
  if (reviewerVerdictCurrency(packet, verdict) !== 'current') return false
  if (
    secondLook.review_cycle_id !== packet.review_cycle_id
    || secondLook.packet_version !== packet.packet_version
    || secondLook.verdict_logged_at !== verdict.logged_at
  ) {
    return false
  }
  const original = packet.findings.find(item => item.criterion_id === criterionId)
  if (!original || original.state !== 'fail' || original.basis !== 'reported') return false
  if (original.checked_at) {
    const failMs = Date.parse(original.checked_at)
    const loggedMs = Date.parse(verdict.logged_at)
    if (Number.isFinite(failMs) && Number.isFinite(loggedMs) && failMs > loggedMs) return false
  }
  const given = Array.isArray(verdict.findings) ? (verdict.findings as Array<{ criterion_id?: unknown } | null>) : []
  const current = reviewFindingSchema.safeParse(given.find(item => item?.criterion_id === criterionId))
  if (!current.success) return false
  if (current.data.state !== 'pass' || current.data.basis !== 'independent' || current.data.evidence_ids.length === 0) {
    return false
  }
  const byId = indexUniqueSecondLookCriteria(secondLook.criteria)
  return Boolean(byId?.get(criterionId)?.confirmed === true)
}

export function effectivePacketFindings(
  packet: ReviewPacket,
  verdict: ReviewerVerdictRef | null,
  secondLook?: SecondLookCriterionConfirmation | null,
): ReviewFinding[] {
  const current = Boolean(verdict && reviewerVerdictCurrency(packet, verdict) === 'current')
  const given = Array.isArray(verdict?.findings) ? (verdict.findings as Array<{ criterion_id?: unknown } | null>) : []
  return packet.findings.map(original => {
    const parsed = reviewFindingSchema.safeParse(given.find(item => item?.criterion_id === original.criterion_id))
    if (reportedFailClearedByBothLooks(packet, verdict, secondLook, original.criterion_id) && parsed.success) {
      return parsed.data
    }
    if (
      current
      && !closed.includes(original.state)
      && parsed.success
      && parsed.data.state === 'pass'
      && parsed.data.basis === 'independent'
      && parsed.data.evidence_ids.length > 0
    ) {
      return parsed.data
    }
    return original
  })
}

/**
 * The criteria of a current result, when it covers every criterion of the card. Inspector works them
 * out itself for a card without a written list. Null when the result has no such plan.
 */
export function inspectorPlan(
  card: ReviewPacket,
  verdict: ReviewerVerdictRef | null,
  secondLook?: SecondLookCriterionConfirmation | null,
): Pick<ReviewPacket, 'plan' | 'findings'> | null {
  const parsed = inspectorPlanSchema.safeParse(verdict?.plan)
  if (!parsed.success || !Array.isArray(verdict?.findings)) return null
  const own = card.plan.filter(item => item.criterion_id !== NO_CRITERIA_ID)
  if (parsed.data.some(item => item.criterion_id === NO_CRITERIA_ID)
    || own.some(item => !parsed.data.some(other => other.criterion_id === item.criterion_id))) return null
  const given = verdict.findings as Array<{ criterion_id?: unknown } | null>
  // The card's own wording and reservations stay.
  const plan = parsed.data.map(item => own.find(other => other.criterion_id === item.criterion_id) ?? item)
  const findings = plan.map(({ criterion_id }): ReviewFinding => {
    const original = card.findings.find(item => item.criterion_id === criterion_id)
    if (original && closed.includes(original.state) && !reportedFailClearedByBothLooks(card, verdict, secondLook, criterion_id)) {
      return original
    }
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
export function inspectorProvedAll(
  packet: ReviewPacket,
  verdict: ReviewerVerdictRef | null,
  hold?: string | null,
  secondLook?: SecondLookCriterionConfirmation | null,
): boolean {
  if (!verdict || hold?.trim() || reviewerVerdictCurrency(packet, verdict) !== 'current') return false
  const { recommendation } = verdict
  return recommendation.action === 'accept' && recommendation.eligible === true && Boolean(approvalDestination(recommendation.destination))
    && !recommendation.blockers.length && !recommendation.unmet_criterion_ids.length
    && !verdict.doubt && !ownerDecision(verdict)
    && inspectorProofComplete(packet, verdict, secondLook)
    && (packet.owner_choice === null || (packet.owner_choice.kind === 'ship' && packet.owner_choice.destination === recommendation.destination))
}

/** Join wrapped question text before ownerDecision separates any quotes below it. */
export function reviewDecision(verdict: ReviewerVerdictRef | null, plan?: ReviewPacket['plan']) {
  if (!verdict || !plan?.some(item => item.owner_reserved)) return ownerDecision(verdict)
  const raw = (typeof verdict.open_question === 'string' && verdict.open_question.trim())
    || verdict.recommendation.remaining_question
  if (!raw) return ownerDecision(verdict)
  const [question = '', ...details] = raw.split(/(?<=\?)\s*\n/)
  return ownerDecision({ ...verdict, open_question: [question.replace(/\s+/g, ' '), ...details].join('\n') })
}

function ownerOnlyQuestion(verdict: ReviewerVerdictRef, plan: ReviewPacket['plan']) {
  if (verdict.recommendation.action !== 'needs_owner'
    || (verdict.model_draft as { question_for?: string } | undefined)?.question_for === 'worker') return null
  const decision = reviewDecision(verdict, plan)
  return decision?.asks === 'owner' ? decision.question : null
}

/** A new reservation records the exact question. Older plans can instead describe the judgment in prose. */
export function ownerOnlyCriterion(verdict: ReviewerVerdictRef, plan: ReviewPacket['plan']) {
  const question = ownerOnlyQuestion(verdict, plan)
  if (!question) return null
  const matches = plan.filter(item => {
    const reserved = item.owner_reserved?.replace(/\s+/g, ' ').trim()
    if (!reserved) return false
    if (item.owner_reserved_at || reserved.endsWith('?')) return question === reserved
    const unmet = verdict.recommendation.unmet_criterion_ids
    return !unmet.length || unmet.includes(item.criterion_id)
  })
  return matches.length === 1 ? matches[0]!.criterion_id : null
}

export function inspectorProofComplete(
  packet: ReviewPacket, verdict: ReviewerVerdictRef, secondLook?: SecondLookCriterionConfirmation | null,
): boolean {
  const plan = inspectorPlan(packet, verdict, secondLook)
  const packetFindings = effectivePacketFindings(packet, verdict, secondLook)
  const maybeOpened = (verdict as { opened_evidence?: ReviewPacket['evidence'] }).opened_evidence
  const openedEvidence = Array.isArray(maybeOpened) ? maybeOpened : []
  const evById = new Map([...packet.evidence, ...openedEvidence].map(item => [item.evidence_id, item]))
  const secondLookMatches = Boolean(
    secondLook
    && secondLook.review_cycle_id === packet.review_cycle_id
    && secondLook.packet_version === packet.packet_version
    && secondLook.verdict_logged_at === verdict.logged_at,
  )
  const uniqueSecondLook = secondLook ? indexUniqueSecondLookCriteria(secondLook.criteria) : null
  if (secondLook && !uniqueSecondLook) return false
  const evidenceSupportsCriterion = (finding: ReviewFinding): boolean => {
    let hasUsable = false
    for (const id of finding.evidence_ids) {
      const ev = evById.get(id)
      if (!ev) continue
      const relation = buildRelation(ev.build_revision, packet.build.revision)
      // A proof known to be from an older/different build never counts as current proof.
      if (relation === 'different') return false
      if (ev.access.status !== 'available') continue
      if (relation === 'same') {
        hasUsable = true
      } else if (
        isUnstatedBuild(ev.build_revision)
        && secondLookMatches
        && uniqueSecondLook?.get(finding.criterion_id)?.confirmed === true
      ) {
        hasUsable = true
      }
    }
    return hasUsable
  }
  const ownerOnly = ownerOnlyQuestion(verdict, packet.plan)
  return plan !== null && plan.plan.length === packet.plan.length
    && plan.plan.every(item => item.owner_reserved === null || (ownerOnly
      && (!item.owner_reserved_at || item.owner_reserved === ownerOnly)))
    && [...plan.findings, ...packetFindings, ...(verdict.findings as ReviewFinding[])].every(item =>
      (item?.state === 'pass' && item.basis === 'independent' && Array.isArray(item.evidence_ids) && item.evidence_ids.length > 0
        && evidenceSupportsCriterion(item))
      || (ownerOnly && item?.state === 'unknown' && plan.plan.some(c => c.criterion_id === item.criterion_id && c.owner_reserved)))
    && packet.evidence_requests.every(item => item.state === 'answered')
}
