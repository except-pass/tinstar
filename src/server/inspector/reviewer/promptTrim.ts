import { attachmentSentences, type EvidenceItem, type ReviewPacket, type ReviewerVerdictRef } from '../../../shared/reviewPacket'
import { buildRelation } from '../../tinsnips/chapters/plan'
import {
  extractRecordedOwnerDecisions,
  extractRelayedOwnerAnswers,
  hasReviewConflict,
  isOwnerAuthoredComment,
} from './history'
import type { RawWorkComment } from './types'

const MAX_CURRENT_OBSERVATION_CHARS = 800
const OLD_NOTE_SUMMARY_CHARS = 140
const ALWAYS_FULL_TAIL_NOTES = 4

export function shortenOneLine(text: string | null | undefined, maxChars = OLD_NOTE_SUMMARY_CHARS): string {
  const clean = (text ?? '').replace(/\s+/g, ' ').trim()
  if (!clean) return ''
  if (clean.length <= maxChars) return clean
  const firstSentence = clean.split(/(?<=[.!?])\s+/, 1)[0]?.trim()
  if (firstSentence && firstSentence.length <= maxChars) return firstSentence
  return `${clean.slice(0, maxChars - 1).trimEnd()}…`
}

export function citedEvidence(packet: ReviewPacket, verdict?: ReviewerVerdictRef): Set<string> {
  const findings = verdict ? (verdict.findings as ReviewPacket['findings'] | undefined) ?? [] : packet.findings
  const tests = (verdict?.falsifying_tests as Array<{ evidence_ids: string[] }> | undefined) ?? []
  const ids = new Set([...findings, ...tests].flatMap(f => f.evidence_ids ?? []))
  const resolution = verdict?.evidence_request_resolution as { evidence_ids?: string[] } | undefined
  for (const id of resolution?.evidence_ids ?? []) ids.add(id)
  for (const item of [...packet.evidence, ...((verdict?.opened_evidence as EvidenceItem[] | undefined) ?? [])]) {
    if (ids.has(item.evidence_id) && item.source.kind !== 'jira_comment') ids.add(item.source.id)
  }
  return ids
}

export function trimCommentsForPrompt(
  comments: RawWorkComment[] = [],
  options: {
    packet: ReviewPacket
    submittedAt?: string | null
    keepCommentIds?: ReadonlySet<string>
    verdict?: ReviewerVerdictRef
    firstStartedAt?: string
    shortReading?: boolean
    cardOwner?: string | null
    cardUrl?: string | null
  },
) {
  const { packet, verdict, shortReading = false } = options
  const keepCommentIds = new Set(options.keepCommentIds)
  const cited = citedEvidence(packet, verdict)
  const notes = new Map(comments.map(c => [c.id, c]))
  const submission = packet.evidence.find(e => e.evidence_id === packet.submission_evidence_id)
  const times = packet.evidence.filter(e => e.source.kind !== 'jira_comment'
    && buildRelation(e.build_revision, packet.build.revision) === 'same').map(e => Date.parse(e.captured_at))
  const proofNames = packet.evidence.filter(e => e.source.kind === 'jira_attachment'
    && buildRelation(e.build_revision, packet.build.revision) === 'same')
    .flatMap(e => e.media.map(m => m.caption.toLowerCase())).filter(Boolean)
  const cutoff = verdict ? Date.parse(options.firstStartedAt ?? verdict.logged_at)
    : Math.min(Date.parse(options.submittedAt ?? submission?.captured_at ?? '') || Infinity, ...times)
  const revisions = new Map<string, string>()
  for (const item of packet.evidence) {
    if (item.source.kind !== 'jira_comment') continue
    const id = item.source.id
    if (!notes.get(id)?.body && item.observation) notes.set(id, { id, body: item.observation, created_at: item.captured_at })
    if (item.build_revision) revisions.set(id, item.build_revision)
    if (!shortReading && (cited.has(item.evidence_id) || (!verdict && (item === submission
      || buildRelation(item.build_revision, packet.build.revision) === 'same')))) keepCommentIds.add(id)
  }
  const ordered = [...notes.values()].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))
  const held = new Set(packet.hold_comments?.map(h => h.observation.trim()))

  let handInIndex = -1
  let handInCutoff = Infinity
  if (shortReading) {
    for (const decision of extractRecordedOwnerDecisions(ordered, options.cardUrl)) {
      keepCommentIds.add(decision.comment_id)
    }
    for (const relayed of extractRelayedOwnerAnswers(ordered, { ownerName: options.cardOwner, cardKey: packet.card_key })) {
      keepCommentIds.add(relayed.comment_id)
    }
    for (let i = ordered.length - 1; i >= 0; i--) {
      if (/^Submit for Review\b/i.test((ordered[i]!.body ?? '').trim())) {
        handInIndex = i
        break
      }
    }
    if (handInIndex < 0 && submission?.source.kind === 'jira_comment') {
      handInIndex = ordered.findIndex(c => c.id === submission.source.id)
    }
    if (handInIndex < 0) {
      handInCutoff = Date.parse(options.submittedAt ?? submission?.captured_at ?? '') || Infinity
    }
  }

  const omitted: string[] = []
  const kept = ordered.flatMap(({ id, body = '', created_at, updated_at }, index) => {
    const at = Date.parse(created_at)
    const include = shortReading
      ? (keepCommentIds.has(id) || held.has(body.trim())
        || (handInIndex >= 0 ? index >= handInIndex : Number.isFinite(handInCutoff) && (!Number.isFinite(at) || at >= handInCutoff)))
      : (() => {
          const protectedNote = keepCommentIds.has(id) || cited.has(id) || held.has(body.trim())
            || isOwnerAuthoredComment(body)
            || /\?|\b(?:owner|decision|question|answer|D\d+|waiv\w*|approv\w*|reject\w*|hold|blocker|blocked|unblocked|stop|wait|concern|withdrawn|cancelled|do not|don't)\b/i.test(body)
          return protectedNote || !Number.isFinite(at) || at >= cutoff
            || (updated_at && Date.parse(updated_at) >= cutoff)
            || (!verdict && (index >= ordered.length - ALWAYS_FULL_TAIL_NOTES || hasReviewConflict(body)
              || proofNames.some(name => body.toLowerCase().includes(name) && attachmentSentences(body, name).length > 0)
              || /\b(?:fail\w*|fault\w*|defect\w*|bug\w*|error\w*|crash\w*|broken|breaks|wrong|missing|unresolved|cannot|can't|not|never|still|doesn't|didn't|isn't|won't|unable|issue\w*|problem\w*|timeout\w*|regress\w*|hangs?|hung|freeze\w*|froze|stuck|lost|disappears?|incorrect|unexpected|unusable|unresponsive|denied|refused|unavailable)\b/i.test(body)))
        })()
    if (!include) {
      omitted.push(created_at)
      return []
    }
    held.delete(body.trim())
    return [{ id, created_at, body, build_revision: revisions.get(id) }]
  })
  const omittedNotice = shortReading
    ? (omitted.length
      ? [`${omitted.length} older comments before the latest hand-in for review were left out (from ${omitted[0]} to ${omitted.at(-1)}); only comments from the latest hand-in onward and comments carrying owner decisions or relayed owner answers are shown, so a missing older statement is not a contradiction.`]
      : [])
    : (!verdict && omitted.length ? [omitted.length + ' older notes omitted from ' + omitted[0] + ' to ' + omitted.at(-1)] : [])
  return [
    ...omittedNotice,
    ...kept,
    ...(packet.hold_comments ?? []).filter(h => held.has(h.observation.trim())),
  ]
}

function trimEvidenceItem(item: EvidenceItem, packet: ReviewPacket): Record<string, unknown> {
  if (item.source.kind === 'jira_comment') return { evidence_id: item.evidence_id, comment_id: item.source.id }
  const isCurrentFile = item.build_revision === packet.build.revision || item.reported_by.startsWith('inspector:')
  const obs = item.observation?.trim()
  if (isCurrentFile) {
    return {
      evidence_id: item.evidence_id, criterion_ids: item.criterion_ids, source: item.source,
      captured_at: item.captured_at, build_revision: item.build_revision, access: item.access,
      environment: item.environment, role: item.role, basis: item.basis, media: item.media,
      opened_scope: item.opened_scope, proves_behavior: item.proves_behavior,
      reported_by: item.reported_by.startsWith('inspector:') ? item.reported_by : item.role,
      observation: obs && obs.length > MAX_CURRENT_OBSERVATION_CHARS
        ? obs.slice(0, MAX_CURRENT_OBSERVATION_CHARS) + '…' : obs,
    }
  }
  return {
    evidence_id: item.evidence_id,
    criterion_ids: item.criterion_ids,
    source: { kind: item.source.kind, id: item.source.id },
    captured_at: item.captured_at,
    build_revision: item.build_revision,
    reported_by: item.role,
    access: item.access,
    media: item.media.map(m => ({ kind: m.kind, caption: shortenOneLine(m.caption, 100) })),
  }
}

export function trimPacketForPrompt(packet: ReviewPacket) {
  const cited = citedEvidence(packet)
  return {
    card_key: packet.card_key, card_title: packet.card_title, build: packet.build,
    plan: packet.plan, findings: packet.findings, recommendation: packet.recommendation,
    related_cards: packet.related_cards, owner_choice: packet.owner_choice,
    evidence_requests: packet.evidence_requests, coverage_notes: packet.coverage_notes,
    evidence: packet.evidence.filter(item => item.source.kind !== 'jira_comment' || cited.has(item.evidence_id))
      .map(item => trimEvidenceItem(item, packet)),
  }
}

/**
 * Builds compact non-duplicated `card_and_proof` and `first_result` payloads for the Second Look,
 * sending the plan once and avoiding duplicate comment prose and redundant setup boilerplate.
 */
export function buildCompactSecondLookPayloads(input: {
  packet: ReviewPacket
  verdict: ReviewerVerdictRef
}) {
  const verdict = input.verdict as ReviewerVerdictRef & {
    plan?: ReviewPacket['plan']
    findings?: Array<{ criterion_id: string; state: string; basis?: string; evidence_ids?: string[]; note?: string | null }>
    short_reason?: string
    open_question?: string | null
  }
  const plan = verdict.plan?.length ? verdict.plan : input.packet.plan
  const compactPlan = plan.map(c => ({
    criterion_id: c.criterion_id,
    expect: c.outcome.expect,
    fails_if: c.outcome.fails_if,
    proof_required: c.proof_required,
    ...(c.owner_reserved ? { owner_reserved: c.owner_reserved } : {}),
  }))
  const cited = citedEvidence(input.packet, verdict)
  const evidence = [...input.packet.evidence, ...((verdict.opened_evidence as EvidenceItem[] | undefined) ?? [])]
  const compactEvidence = [...new Map(evidence.map(item => [item.evidence_id, item])).values()]
    .filter(item => cited.has(item.evidence_id))
    .map(item => trimEvidenceItem(item, input.packet))
  const rawFindings = verdict.findings ?? []
  const compactFindings = rawFindings.map(f => ({
    criterion_id: f.criterion_id,
    state: f.state,
    ...(f.basis ? { basis: f.basis } : {}),
    evidence_ids: f.evidence_ids ?? [],
    ...(f.note ? { note: shortenOneLine(f.note, 300) } : {}),
  }))

  return {
    cardAndProof: {
      card_key: input.packet.card_key,
      build: input.packet.build,
      card_title: input.packet.card_title,
      review_cycle_id: input.packet.review_cycle_id,
      packet_version: input.packet.packet_version,
      plan: compactPlan,
      evidence: compactEvidence,
      ...(input.packet.evidence_requests.length ? { evidence_requests: input.packet.evidence_requests } : {}),
      ...(input.packet.coverage_notes ? { coverage_notes: input.packet.coverage_notes } : {}),
    },
    firstResult: {
      recommendation: input.verdict.recommendation,
      ...(verdict.short_reason ? { short_reason: verdict.short_reason } : {}),
      ...(verdict.open_question ? { open_question: verdict.open_question } : {}),
      findings: compactFindings,
      logged_at: input.verdict.logged_at,
    },
  }
}
