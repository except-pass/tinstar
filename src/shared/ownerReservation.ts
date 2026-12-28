import type { OwnerDecision } from './ownerDecision'
import type { ReviewPacket, ReviewerVerdictRef } from './reviewPacket'

export const requestsProof = (question: string) =>
  /\b(?:proofs?|evidence|files?|screen[ -]?shots?|logs?|test[ -]+results?)\b/i.test(question)

export function ownerOnlyCriterion(verdict: ReviewerVerdictRef | null, plan: ReviewPacket['plan'], decision: OwnerDecision | null) {
  if (verdict?.recommendation.action !== 'needs_owner'
    || (verdict.model_draft as { question_for?: string } | undefined)?.question_for === 'worker') return null
  if (!decision?.question || decision.asks !== 'owner' || requestsProof(decision.question)) return null
  const reserved = plan.filter(item => item.owner_reserved)
  return reserved.length === 1 && reserved[0]!.owner_reserved?.replace(/\s+/g, ' ').trim() === decision.question
    ? reserved[0]!.criterion_id : null
}
