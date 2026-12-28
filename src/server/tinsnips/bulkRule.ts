import { ownerOnlyCriterion } from '../../shared/ownerReservation'
import {
  commentAddedSince,
  reviewerVerdictCurrency,
  findingStateSchema,
  reviewFindingSchema,
  type ReviewPacket,
  type ReviewerVerdictRef,
} from '../../shared/reviewPacket'
import type { TinsnipsFollowUpKind, TinsnipsHold, TinsnipsSkipRequest } from '../../shared/tinsnipsApi'
import { inspectorFindings } from './findings'
import { approvalDestination } from './hold'
import {
  DUPLICATE_CRITERION_NOTE, indexUniqueSecondLookCriteria, inspectorPlan, inspectorPlanSchema,
  inspectorProofComplete, inspectorProvedAll, isOwnCriterion, proofForFinding, reviewDecision,
} from './inspectorPlan'
import type { SecondLookResult } from './secondLook'
import { textChanged } from './savedInput'
import { hasAllComments } from './topics'

export const NO_CRITERIA_FOLLOW_UP = {
  kind: 'no_criteria',
  reason: 'no acceptance criteria on the card: please add the list, then it is checked',
} as const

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
  /** True when a Snip was already requested in this review cycle (even on an earlier packet/result). */
  priorSnipRequested?: boolean
  /** True when the card is currently queued/running/waiting retry in intake. */
  inWork?: boolean
  /** True when intake already exhausted retries and moved the run to follow-up. */
  intakeFailedReason?: string | null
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
    secondLookRemark: string | null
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

const plainLine = (value: string) => value.replace(/\s+/g, ' ').trim()

function additionalFindings(packet: ReviewPacket, verdict: ReviewerVerdictRef, secondLook: SecondLookResult) {
  const result = inspectorPlan(packet, verdict, secondLook)
  if (!result) return []
  const confirmations = indexUniqueSecondLookCriteria(secondLook.criteria)
  const proved = proofForFinding(packet, verdict, secondLook)
  const points = new Map(result.plan.filter(item => !isOwnCriterion(item)).map(item => [item.criterion_id, item.outcome.expect]))
  const findings = new Map(result.findings.map(item => [item.criterion_id, item]))
  // The first check can report an omission outside its plan.
  if (Array.isArray(verdict.omitted_criteria_caught)) {
    for (const text of verdict.omitted_criteria_caught) {
      const match = typeof text === 'string' && /^(OMITTED-\d+):\s*(.+)$/is.exec(text)
      if (match && !findings.has(match[1]!)) points.set(match[1]!, match[2]!)
    }
  }
  if (Array.isArray(verdict.findings)) {
    for (const item of verdict.findings) {
      if (findings.has(item?.criterion_id)) continue
      const finding = reviewFindingSchema.safeParse(item).data
      if (!finding) continue
      findings.set(finding.criterion_id, finding)
      if (!points.has(finding.criterion_id)) points.set(finding.criterion_id, finding.criterion_id)
    }
  }
  const { draft } = inspectorFindings(verdict, points)
  const remarks: string[] = []
  for (const [id, wording] of points) {
    const finding = findings.get(id)
    const confirmation = confirmations.get(id)
    const notes: string[] = []
    if (!finding || !proved(finding)) {
      const detail = draft.find(item => item.criterion_id === id) ?? finding
      const state = detail?.state === 'pass' ? 'No verified proof' : detail?.state ?? 'missing'
      notes.push([state, detail?.note, detail?.remaining_gap].filter(Boolean).join(' — '))
    }
    if (!confirmation?.confirmed) {
      notes.push(confirmation === null ? DUPLICATE_CRITERION_NOTE : confirmation?.note || 'The second check did not confirm this point.')
    }
    if (notes.length) remarks.push(plainLine([wording, ...notes].join(' — ')))
  }
  return remarks
}

export function secondLookPassed(
  packet: ReviewPacket | Pick<ReviewPacket, 'review_cycle_id' | 'packet_version'>,
  verdict: ReviewerVerdictRef,
  secondLook: SecondLookResult | null,
): { ok: true; remark: string | null } | { ok: false; kind: 'disagreement' | 'missing_proof'; reason: string } {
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
  const plan = 'plan' in packet
    ? packet.plan
    : inspectorPlanSchema.safeParse(verdict.plan).data
  if (!plan) return { ok: false, kind: 'disagreement', reason: 'The first check has no valid plan.' }
  const byId = indexUniqueSecondLookCriteria(secondLook.criteria)
  const own = plan.filter(isOwnCriterion)
  const ownerOnly = ownerOnlyCriterion(verdict, own, reviewDecision(verdict, own))
  for (const criterion of own) {
    const entry = byId.get(criterion.criterion_id)
    if (!entry || !entry.confirmed) {
      const finding = Array.isArray(verdict.findings)
        ? verdict.findings.find(item => item?.criterion_id === criterion.criterion_id)
        : undefined
      const state = findingStateSchema.safeParse(finding?.state)
      const duplicate = entry === null || (secondLook.duplicate_criterion_ids?.includes(criterion.criterion_id)
        ?? (entry?.note === DUPLICATE_CRITERION_NOTE))
      if (!duplicate && criterion.criterion_id === ownerOnly) continue
      return {
        ok: false,
        kind: state.success && state.data !== 'pass' && !duplicate ? 'missing_proof' : 'disagreement',
        reason: oneSentence(entry?.note, 'The second look did not confirm every criterion against the proof.'),
      }
    }
  }
  const remarks = secondLook.concerns.map(plainLine)
  if (!secondLook.line_supported) {
    remarks.unshift(plainLine(secondLook.line_concern ?? '') || 'The summary line claims more than the proof shows.')
  }
  return { ok: true, remark: remarks.join('\n') || null }
}

/**
 * Single authoritative rule for whether a card enters Bulk, goes to Individual,
 * belongs in Preparing, or goes off the page into the follow-up list.
 * Used identically when building the queue/topics list and at every acceptance.
 */
export function evaluateBulkRule(input: BulkRuleInput): BulkRuleClassification {
  const { packet, hold, verdict, secondLook, skip, snipState } = input

  const notes = packet?.coverage_notes as { attachments_status?: string; comments_complete?: boolean } | undefined
  const inaccessibleAttachment = packet?.evidence.some(item => item.source.kind === 'jira_attachment' && item.access.status !== 'available')
  const packetReadable = Boolean(
    packet
    && input.readStatus === 'found'
    && packet.read_failed !== true
    && hold?.kind !== 'unreadable'
    && input.readComplete
    && (notes?.attachments_status === undefined || notes.attachments_status === 'available')
    && !inaccessibleAttachment,
  )

  const verdictExt = (verdict ?? {}) as ReviewerVerdictRef & {
    topic?: string
    line?: string
    card_kind?: 'visual' | 'hard' | 'simple'
    open_question?: string | null
    model_draft?: { question_for?: unknown; needs_release?: boolean }
    doubt?: boolean
    placement?: { place: 'individual' | 'bulk'; doubt?: string | null }
  }

  const holdBlocking = Boolean(hold && hold.kind !== 'decision' && hold.kind !== 'unreadable')

  if (verdictExt.placement && (verdictExt.placement.place === 'individual' || verdictExt.placement.place === 'bulk')) {
    if (holdBlocking) {
      return {
        bucket: 'follow_up', eligible: false, destination: null,
        followUp: { kind: 'hold', reason: oneSentence(hold?.text, 'The card is on hold and cannot move yet.') },
      }
    }
    if (snipState === 'preparing') return { bucket: 'preparing', eligible: false, destination: null, followUp: null }
    if (skip?.path === 'later') return { bucket: 'skipped', eligible: false, destination: null, followUp: null }
    if (!packetReadable || !packet) {
      return {
        bucket: 'follow_up', eligible: false, destination: null,
        followUp: { kind: 'unreadable', reason: oneSentence(hold?.text, 'The card or its proof files could not be read completely.') },
      }
    }
    if (!hasAllComments(packet)) {
      return {
        bucket: 'follow_up', eligible: false, destination: null,
        followUp: { kind: 'comments_cut', reason: 'Comment history was cut off before every comment could be read.' },
      }
    }
    if (!verdict || reviewerVerdictCurrency(packet, verdict) !== 'current' || textChanged(packet, verdict) || commentAddedSince(packet, verdict)) {
      return {
        bucket: 'follow_up', eligible: false, destination: null,
        followUp: { kind: 'missing_proof', reason: 'The card changed after review and needs a current check.' },
      }
    }
    const destination = approvalDestination(verdict?.recommendation.destination) as 'Done' | 'Waiting for Prod Release' | null
    if (!destination) {
      return {
        bucket: 'follow_up', eligible: false, destination: null,
        followUp: { kind: 'missing_proof', reason: 'The placement is missing a destination.' },
      }
    }
    if (verdictExt.placement.place === 'bulk' && snipState !== 'ready' && snipState !== 'fallback' && !input.priorSnipRequested) {
      const topic = verdictExt.topic?.trim()
      const rawLine = verdictExt.line?.replace(/\s+/g, ' ').trim() ?? ''
      if (topic && rawLine) {
        const line = /[.!?]$/.test(rawLine) ? rawLine : `${rawLine}.`
        return { bucket: 'bulk', eligible: true, destination, topic, line, followUp: null }
      }
    }
    return {
      bucket: 'individual',
      eligible: false,
      destination,
      ownerQuestion: null,
      openText: verdictExt.placement.doubt ?? null,
      reason: oneSentence(verdict?.recommendation.intent, packet.card_title),
      secondLookRemark: null,
      followUp: null,
    }
  }

  const own = packet?.plan.filter(isOwnCriterion) ?? []
  if (packet && !packet.read_failed && !own.length) {
    return { bucket: 'follow_up', eligible: false, destination: null, followUp: NO_CRITERIA_FOLLOW_UP }
  }

  if (input.intakeFailedReason) {
    return {
      bucket: 'follow_up',
      eligible: false,
      destination: null,
      followUp: { kind: 'run_failed', reason: oneSentence(input.intakeFailedReason, 'Review did not finish after three retries.') },
    }
  }

  const packetCurrent = Boolean(
    packetReadable
    && packet
    && hasAllComments(packet)
    && verdict
    && reviewerVerdictCurrency(packet, verdict) === 'current'
    && !textChanged(packet, verdict)
    && !commentAddedSince(packet, verdict),
  )
  const decision = reviewDecision(verdict, own)
  const ownerQuestionText = decision?.question ?? (hold?.kind === 'decision' ? hold.text : verdictExt.open_question ?? verdict?.recommendation.remaining_question ?? null)
  const withQuestionSuffix = (reason: string) => {
    const base = oneSentence(reason, reason)
    if (!ownerQuestionText || base.includes(ownerQuestionText)) return base
    const qClean = oneSentence(ownerQuestionText, '')
    return qClean ? `${base.replace(/[.!?]+$/, '')} — Question: ${qClean}` : base
  }

  // Team reasons (second look not confirmed, fault, missing proof, hold) take priority over preparing and skipped.
  let secondLookRemark: string | null = null
  let addedPointsOnly = false
  if (packetCurrent && packet && verdict && secondLook) {
    const ownIds = new Set(own.map(item => item.criterion_id))
    const failed = Array.isArray(verdict.findings) && verdict.findings
      .find(item => item?.state === 'fail' && ownIds.has(item.criterion_id))
    if (failed) {
      return {
        bucket: 'follow_up', eligible: false, destination: null,
        followUp: { kind: 'fault', reason: withQuestionSuffix(failed.note || verdict.recommendation.intent) },
      }
    }
    const slCheck = secondLookPassed(packet, verdict, secondLook)
    if (!slCheck.ok) {
      return {
        bucket: 'follow_up',
        eligible: false,
        destination: null,
        followUp: { kind: slCheck.kind, reason: withQuestionSuffix(slCheck.reason) },
      }
    }
    const added = additionalFindings(packet, verdict, secondLook)
    secondLookRemark = [...added, slCheck.remark].filter(Boolean).join('\n') || null
    const unmetOwn = verdict.recommendation.unmet_criterion_ids.some(id => ownIds.has(id))
    addedPointsOnly = added.length > 0 && !unmetOwn
    if (verdict.recommendation.action === 'return' && !addedPointsOnly) {
      return {
        bucket: 'follow_up',
        eligible: false,
        destination: null,
        followUp: {
          kind: 'fault',
          reason: withQuestionSuffix(oneSentence(verdict.recommendation.blockers[0] ?? verdict.recommendation.intent, 'Inspector found a fault that needs to be fixed.')),
        },
      }
    }
    const proved = inspectorProofComplete(packet, verdict, secondLook)
    if (!proved || (!addedPointsOnly && verdict.recommendation.action === 'gathering')
      || (verdict.recommendation.action === 'accept' && (unmetOwn || (verdict.recommendation.eligible && decision)))) {
      return {
        bucket: 'follow_up',
        eligible: false,
        destination: null,
        followUp: {
          kind: 'missing_proof',
          reason: withQuestionSuffix(oneSentence(verdict.recommendation.blockers[0] ?? verdict.recommendation.remaining_question ?? verdict.recommendation.intent, 'Proof is missing for one or more criteria.')),
        },
      }
    }
  }
  if (holdBlocking) {
    return {
      bucket: 'follow_up',
      eligible: false,
      destination: null,
      followUp: {
        kind: 'hold',
        reason: withQuestionSuffix(oneSentence(hold?.text, 'The card is on hold and cannot move yet.')),
      },
    }
  }

  // "Check still running", "not readable just now", and "older result" stay after preparing and skipped.
  if (snipState === 'preparing') {
    return { bucket: 'preparing', eligible: false, destination: null, followUp: null }
  }
  if (skip?.path === 'later') {
    return { bucket: 'skipped', eligible: false, destination: null, followUp: null }
  }
  if (input.inWork && !verdict) {
    return { bucket: 'in_work', eligible: false, destination: null, followUp: null }
  }

  if (!packetReadable || !packet) {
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

  const hasOwnerQuestion = Boolean(
    hold?.kind === 'decision'
    || decision
    || verdict.recommendation.action === 'needs_owner'
    || verdictExt.model_draft?.question_for === 'owner'
    || own.some(c => c.owner_reserved !== null)
    || (packet.owner_choice !== null && packet.owner_choice.kind !== 'ship'),
  )
  const needsJudgmentKind = verdictExt.card_kind === 'visual' || verdictExt.card_kind === 'hard'

  // Point 8: an intake-reviewed card without a stored second look must not be shown (also visual/hard).
  if (!secondLook) {
    return { bucket: 'in_work', eligible: false, destination: null, followUp: null }
  }

  let destination = approvalDestination(verdict.recommendation.destination) as 'Done' | 'Waiting for Prod Release' | null
  // Gathering and return have no approval destination. Use the same release choice as the first check.
  if (!destination && addedPointsOnly && verdict.recommendation.action !== 'needs_owner') {
    const proposed = verdictExt.model_draft?.needs_release || packet.plan.some(item => item.release_checks.length)
      ? 'Waiting for Prod Release' : 'Done'
    if (!packet.owner_choice || (packet.owner_choice.kind === 'ship' && packet.owner_choice.destination === proposed)) {
      destination = proposed
    }
  }

  // Snip ready, written fallback, or prior Snip in cycle -> stays out of Bulk and in Individual until decided
  if (snipState === 'ready' || snipState === 'fallback' || input.priorSnipRequested) {
    return {
      bucket: 'individual',
      eligible: false,
      destination,
      ownerQuestion: own.some(c => c.owner_reserved) ? ownerQuestionText : verdict.recommendation.remaining_question ?? null,
      openText: null,
      reason: null,
      secondLookRemark,
      followUp: null,
    }
  }

  // Questions, visual/hard cards and added findings need an individual decision.
  if (hasOwnerQuestion || needsJudgmentKind || addedPointsOnly || !secondLook.line_supported) {
    return {
      bucket: 'individual',
      eligible: false,
      destination,
      ownerQuestion: ownerQuestionText,
      openText: null,
      reason: oneSentence(verdict.recommendation.intent, packet.card_title),
      secondLookRemark,
      followUp: null,
    }
  }

  // Point 8: never guess topic, line, or card_kind; missing fields fail instead of defaulting.
  const topic = verdictExt.topic?.trim()
  const rawLine = verdictExt.line?.replace(/\s+/g, ' ').trim() ?? ''
  const lineWords = rawLine.split(' ').filter(Boolean).length
  const proved = inspectorProvedAll(packet, verdict, null, secondLook)
  if (
    verdict.recommendation.action !== 'accept'
    || !verdict.recommendation.eligible
    || !destination
    || !proved
    || !topic
    || !rawLine
    || lineWords > 20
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
        reason: withQuestionSuffix(oneSentence(verdict.recommendation.blockers[0] ?? verdict.recommendation.intent, 'The proof does not establish every criterion for bulk acceptance.')),
      },
    }
  }

  if (secondLookRemark || verdict?.short_reading) {
    return {
      bucket: 'individual',
      eligible: false,
      destination,
      ownerQuestion: null,
      openText: null,
      reason: oneSentence(verdict.recommendation.intent, packet.card_title),
      secondLookRemark,
      followUp: null,
    }
  }

  const line = /[.!?]$/.test(rawLine) ? rawLine : `${rawLine}.`
  return {
    bucket: 'bulk',
    eligible: true,
    destination,
    topic,
    line,
    followUp: null,
  }
}
