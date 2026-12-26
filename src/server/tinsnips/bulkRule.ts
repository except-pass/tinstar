import { ownerDecision } from '../../shared/ownerDecision'
import {
  commentAddedSince,
  reviewerVerdictCurrency,
  type ReviewPacket,
  type ReviewerVerdictRef,
} from '../../shared/reviewPacket'
import type { TinsnipsFollowUpKind, TinsnipsHold, TinsnipsSkipRequest } from '../../shared/tinsnipsApi'
import { approvalDestination } from './hold'
import { inspectorPlan, inspectorProvedAll } from './inspectorPlan'
import type { SecondLookResult } from './secondLook'
import { textChanged } from './savedInput'
import { hasAllComments } from './topics'

export type BulkRuleBucket = 'bulk' | 'individual' | 'follow_up' | 'preparing' | 'in_work' | 'skipped'

export interface BulkRuleInput {
  packet: ReviewPacket | null
  readStatus: 'found' | 'inaccessible' | 'incomplete' | 'stale' | 'failed'
  readComplete: boolean
  hold: TinsnipsHold | null
  verdict: ReviewerVerdictRef | null
  secondLook: SecondLookResult | null
  skip: TinsnipsSkipRequest | null
  snipState: 'preparing' | 'ready' | 'fallback' | null
  /** True when the card is currently queued/running/waiting retry in intake. */
  inWork?: boolean
  /** True when intake already exhausted retries and moved the run to follow-up. */
  intakeFailedReason?: string | null
  /** Optional open-point release override when present in legacy files. */
  openPointDecision?: { text: string; destination: string; approvalText: string } | null
}

export type BulkRuleClassification =
  | {
    bucket: 'bulk'
    eligible: true
    destination: 'Done' | 'Waiting for Prod Release'
    topic: string
    line: string
    followUp: null
  }
  | {
    bucket: 'individual'
    eligible: false
    destination: 'Done' | 'Waiting for Prod Release' | 'Queued' | null
    ownerQuestion: string | null
    openText: string | null
    reason: string | null
    followUp: null
  }
  | {
    bucket: 'follow_up'
    eligible: false
    destination: null
    followUp: { kind: TinsnipsFollowUpKind; reason: string }
  }
  | {
    bucket: 'preparing'
    eligible: false
    destination: null
    followUp: null
  }
  | {
    bucket: 'skipped'
    eligible: false
    destination: null
    followUp: null
  }
  | {
    bucket: 'in_work'
    eligible: false
    destination: null
    followUp: null
  }

function oneSentence(raw: string | null | undefined, fallback: string): string {
  const clean = (raw ?? '').replace(/\s+/g, ' ').trim()
  if (!clean) return fallback
  const first = clean.split(/(?<=[.!?])\s+/, 1)[0]?.trim() || clean
  const capped = first.slice(0, 220).trim()
  return /[.!?]$/.test(capped) ? capped : `${capped}.`
}

export function secondLookPassed(
  packet: ReviewPacket,
  verdict: ReviewerVerdictRef,
  secondLook: SecondLookResult | null,
): { ok: true } | { ok: false; kind: 'disagreement' | 'concern'; reason: string } {
  if (!secondLook) {
    return { ok: false, kind: 'disagreement', reason: 'The independent second look has not verified this result yet.' }
  }
  if (
    secondLook.review_cycle_id !== packet.review_cycle_id
    || secondLook.packet_version !== packet.packet_version
    || secondLook.verdict_logged_at !== verdict.logged_at
  ) {
    return { ok: false, kind: 'disagreement', reason: 'The second look belongs to another review version.' }
  }
  const plan = inspectorPlan(packet, verdict)?.plan ?? packet.plan
  const byId = new Map(secondLook.criteria.map(item => [item.criterion_id, item]))
  for (const criterion of plan) {
    const entry = byId.get(criterion.criterion_id)
    if (!entry || !entry.confirmed) {
      return {
        ok: false,
        kind: 'disagreement',
        reason: oneSentence(entry?.note, 'The second look did not confirm every criterion against the proof.'),
      }
    }
  }
  if (!secondLook.line_supported) {
    return {
      ok: false,
      kind: 'concern',
      reason: oneSentence(secondLook.line_concern, 'The summary line claims more than the proof shows.'),
    }
  }
  if (secondLook.concerns.length > 0) {
    return {
      ok: false,
      kind: 'concern',
      reason: oneSentence(secondLook.concerns[0], 'The second look raised a concern that needs a fix.'),
    }
  }
  return { ok: true }
}

/**
 * Single authoritative rule for whether a card enters Bulk, goes to Individual,
 * belongs in Preparing, or goes off the page into the follow-up list.
 * Used identically when building the queue/topics list and at every acceptance.
 */
export function evaluateBulkRule(input: BulkRuleInput): BulkRuleClassification {
  const { packet, hold, verdict, secondLook, skip, snipState } = input

  if (snipState === 'preparing') {
    return { bucket: 'preparing', eligible: false, destination: null, followUp: null }
  }
  if (skip?.path === 'later') {
    return { bucket: 'skipped', eligible: false, destination: null, followUp: null }
  }
  if (input.intakeFailedReason) {
    return {
      bucket: 'follow_up',
      eligible: false,
      destination: null,
      followUp: { kind: 'run_failed', reason: oneSentence(input.intakeFailedReason, 'Review did not finish after three retries.') },
    }
  }
  if (input.inWork && !verdict) {
    return { bucket: 'in_work', eligible: false, destination: null, followUp: null }
  }

  // Unreadable card or attachment or truncated attachment read
  const notes = packet?.coverage_notes as { attachments_status?: string; comments_complete?: boolean } | undefined
  const inaccessibleAttachment = packet?.evidence.some(item => item.source.kind === 'jira_attachment' && item.access.status !== 'available')
  if (
    !packet
    || input.readStatus !== 'found'
    || packet.read_failed === true
    || hold?.kind === 'unreadable'
    || !input.readComplete
    || (notes?.attachments_status !== undefined && notes.attachments_status !== 'available')
    || inaccessibleAttachment
  ) {
    return {
      bucket: 'follow_up',
      eligible: false,
      destination: null,
      followUp: {
        kind: 'unreadable',
        reason: oneSentence(hold?.text, 'The card or its proof files could not be read completely.'),
      },
    }
  }

  // Incomplete or unverified comment history
  if (!hasAllComments(packet)) {
    return {
      bucket: 'follow_up',
      eligible: false,
      destination: null,
      followUp: {
        kind: 'comments_cut',
        reason: 'Comment history was cut off before every comment could be read.',
      },
    }
  }

  if (!verdict || reviewerVerdictCurrency(packet, verdict) !== 'current' || textChanged(packet, verdict) || commentAddedSince(packet, verdict)) {
    if (input.inWork || !verdict) {
      return { bucket: 'in_work', eligible: false, destination: null, followUp: null }
    }
    return {
      bucket: 'follow_up',
      eligible: false,
      destination: null,
      followUp: {
        kind: 'missing_proof',
        reason: 'The card changed after review and needs a current check.',
      },
    }
  }

  // Snip ready or written fallback -> moves out of Bulk and into Individual
  if (snipState === 'ready' || snipState === 'fallback') {
    return {
      bucket: 'individual',
      eligible: false,
      destination: approvalDestination(verdict.recommendation.destination) as 'Done' | 'Waiting for Prod Release' | null,
      ownerQuestion: verdict.recommendation.remaining_question ?? null,
      openText: null,
      reason: null,
      followUp: null,
    }
  }

  const verdictExt = verdict as ReviewerVerdictRef & {
    topic?: string
    line?: string
    card_kind?: 'visual' | 'hard' | 'simple'
    open_question?: string | null
    model_draft?: { question_for?: unknown }
    doubt?: boolean
  }

  const holdBlocking = Boolean(hold && hold.kind !== 'decision')
  const decision = ownerDecision(verdict)
  const hasOwnerQuestion = Boolean(
    hold?.kind === 'decision'
    || decision
    || input.openPointDecision
    || verdict.recommendation.action === 'needs_owner'
    || verdictExt.model_draft?.question_for === 'owner'
    || packet.plan.some(c => c.owner_reserved !== null)
    || (packet.owner_choice !== null && packet.owner_choice.kind !== 'ship'),
  )
  const needsJudgmentKind = verdictExt.card_kind === 'visual' || verdictExt.card_kind === 'hard'

  // If Inspector proposed accept (or secondLook raised an explicit concern), secondLook disagreement/concern sends to follow-up.
  if (secondLook) {
    const slCheck = secondLookPassed(packet, verdict, secondLook)
    if (!slCheck.ok && (verdict.recommendation.action === 'accept' || secondLook.concerns.length > 0 || !secondLook.line_supported)) {
      return {
        bucket: 'follow_up',
        eligible: false,
        destination: null,
        followUp: { kind: slCheck.kind, reason: slCheck.reason },
      }
    }
  }

  // Faults reported by Inspector (`return`) belong on the follow-up list unless waiting on a real owner decision.
  if (verdict.recommendation.action === 'return' && !hasOwnerQuestion && !input.openPointDecision) {
    return {
      bucket: 'follow_up',
      eligible: false,
      destination: null,
      followUp: {
        kind: 'fault',
        reason: oneSentence(verdict.recommendation.blockers[0] ?? verdict.recommendation.intent, 'Inspector found a fault that needs to be fixed.'),
      },
    }
  }

  // Missing proof (`gathering` or blocked evidence requests without an owner question) -> follow-up.
  const hasOpenOrBlockedEvidence = packet.evidence_requests.some(item => item.state === 'open' || item.state === 'blocked')
  if ((verdict.recommendation.action === 'gathering' || hasOpenOrBlockedEvidence) && !hasOwnerQuestion && !input.openPointDecision) {
    return {
      bucket: 'follow_up',
      eligible: false,
      destination: null,
      followUp: {
        kind: 'missing_proof',
        reason: oneSentence(verdict.recommendation.blockers[0] ?? verdict.recommendation.remaining_question ?? verdict.recommendation.intent, 'Proof is missing for one or more criteria.'),
      },
    }
  }

  // Blocker/waiting hold without owner decision -> follow-up, never Bulk.
  if (holdBlocking) {
    return {
      bucket: 'follow_up',
      eligible: false,
      destination: null,
      followUp: {
        kind: 'hold',
        reason: oneSentence(hold?.text, 'The card is on hold and cannot move yet.'),
      },
    }
  }

  // Real owner question or visual/hard change needing owner judgment -> Individual.
  if (hasOwnerQuestion || needsJudgmentKind) {
    const dest = (input.openPointDecision?.destination ?? approvalDestination(verdict.recommendation.destination)) as 'Done' | 'Waiting for Prod Release' | null
    return {
      bucket: 'individual',
      eligible: false,
      destination: dest,
      ownerQuestion: decision?.question ?? (hold?.kind === 'decision' ? hold.text : verdictExt.open_question ?? verdict.recommendation.remaining_question ?? null),
      openText: input.openPointDecision?.text ?? null,
      reason: oneSentence(verdict.recommendation.intent, packet.card_title),
      followUp: null,
    }
  }

  // Check every remaining Bulk requirement: Inspector accept + proved all + Second Look confirmed + clean destination
  const destination = approvalDestination(verdict.recommendation.destination) as 'Done' | 'Waiting for Prod Release' | null
  const slCheck = secondLookPassed(packet, verdict, secondLook)
  if (!slCheck.ok) {
    return {
      bucket: 'follow_up',
      eligible: false,
      destination: null,
      followUp: { kind: slCheck.kind, reason: slCheck.reason },
    }
  }

  const proved = inspectorProvedAll(packet, verdict, hold?.text ?? null)
  if (
    verdict.recommendation.action !== 'accept'
    || !verdict.recommendation.eligible
    || !destination
    || !proved
    || Boolean(verdictExt.doubt)
    || Boolean(verdictExt.open_question)
    || Boolean(verdict.recommendation.remaining_question)
  ) {
    return {
      bucket: 'follow_up',
      eligible: false,
      destination: null,
      followUp: {
        kind: 'missing_proof',
        reason: oneSentence(verdict.recommendation.blockers[0] ?? verdict.recommendation.intent, 'The proof does not establish every criterion for bulk acceptance.'),
      },
    }
  }

  const topic = verdictExt.topic?.trim() || 'General fixes'
  const line = oneSentence(verdictExt.line || verdict.recommendation.intent, packet.card_title)
  return {
    bucket: 'bulk',
    eligible: true,
    destination,
    topic,
    line,
    followUp: null,
  }
}
