import { z } from 'zod'
import {
  planCriterionSchema, reviewerVerdictCurrency, reviewFindingSchema,
  type ReviewFinding, type ReviewPacket, type ReviewerVerdictRef,
} from '../../shared/reviewPacket'
import { ownerOnlyCriterion } from '../../shared/ownerReservation'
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

export function isOwnCriterion(item: ReviewPacket['plan'][number]) {
  return item.source_kind === 'contract' || item.source_kind === 'listed'
}

/** A duplicate invalidates confirmation for that point alone. */
export function indexUniqueSecondLookCriteria<T extends { criterion_id: string; confirmed: boolean }>(
  criteria: ReadonlyArray<T>,
): Map<string, T | null> {
  const byId = new Map<string, T | null>()
  for (const entry of criteria) {
    byId.set(entry.criterion_id, byId.has(entry.criterion_id) ? null : entry)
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
  return byId.get(criterionId)?.confirmed === true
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
 * Keep the card's own wording and reservations. A result must cover every explicit criterion.
 * Points supplied only by the check can never add acceptance criteria.
 */
export function inspectorPlan(
  card: ReviewPacket,
  verdict: ReviewerVerdictRef | null,
  secondLook?: SecondLookCriterionConfirmation | null,
): Pick<ReviewPacket, 'plan' | 'findings'> | null {
  const parsed = inspectorPlanSchema.safeParse(verdict?.plan)
  if (!parsed.success || !Array.isArray(verdict?.findings)) return null
  const own = card.plan.filter(isOwnCriterion)
  if (own.some(item => !parsed.data.some(other => other.criterion_id === item.criterion_id))) return null
  const given = verdict.findings as Array<{ criterion_id?: unknown } | null>
  const plan = [...card.plan, ...parsed.data.filter(item => !card.plan.some(other => other.criterion_id === item.criterion_id))
    .map(item => isOwnCriterion(item) ? { ...item, source_kind: 'inspector_found' as const } : item)]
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
 * Whether Inspector recommends approval and proved the card's explicit criteria. It checked the files behind each point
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

export function proofForFinding(
  packet: ReviewPacket, verdict: ReviewerVerdictRef, secondLook?: SecondLookCriterionConfirmation | null,
) {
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
  return (finding: ReviewFinding): boolean => {
    if (finding.state !== 'pass' || finding.basis !== 'independent' || !Array.isArray(finding.evidence_ids)) return false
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
}

export function inspectorProofComplete(
  packet: ReviewPacket, verdict: ReviewerVerdictRef, secondLook?: SecondLookCriterionConfirmation | null,
): boolean {
  const plan = inspectorPlan(packet, verdict, secondLook)
  const own = packet.plan.filter(isOwnCriterion)
  if (!plan || !own.length) return false
  const ownerOnly = ownerOnlyCriterion(verdict, own, reviewDecision(verdict, own))
  const proved = proofForFinding(packet, verdict, secondLook)
  const confirmations = secondLook && indexUniqueSecondLookCriteria(secondLook.criteria)
  const ownIds = new Set(own.map(item => item.criterion_id))
  const findings = [...plan.findings, ...effectivePacketFindings(packet, verdict, secondLook), ...(verdict.findings as ReviewFinding[])]
  return own.every(({ criterion_id, owner_reserved }) => {
    const entry = confirmations?.get(criterion_id)
    if (criterion_id === ownerOnly) return entry !== null
    return owner_reserved === null && (!confirmations || entry?.confirmed)
  }) && findings.every(item => !ownIds.has(item?.criterion_id) || proved(item)
      || (item.criterion_id === ownerOnly && item.state === 'unknown'))
    && packet.evidence_requests.every(item => item.state === 'answered')
}
