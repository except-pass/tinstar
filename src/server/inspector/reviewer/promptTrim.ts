import type { EvidenceItem, ReviewPacket, ReviewerVerdictRef } from '../../../shared/reviewPacket'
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

export type PromptCommentEntry =
  | RawWorkComment
  | string

function currentSubmissionCutoffMs(packet: ReviewPacket, submittedAt?: string | null): number | null {
  const candidates: number[] = []
  if (submittedAt) {
    const ms = Date.parse(submittedAt)
    if (Number.isFinite(ms)) candidates.push(ms)
  }
  for (const item of packet.evidence) {
    if (item.source.kind === 'jira_comment') continue
    if (item.build_revision !== packet.build.revision) continue
    const ms = Date.parse(item.captured_at)
    if (Number.isFinite(ms)) candidates.push(ms)
  }
  return candidates.length > 0 ? Math.min(...candidates) : null
}

/**
 * Keeps notes of the current submission, owner-decision notes, and the newest tail in full,
 * shortening older notes to a single numbered line without repeating identical text twice.
 */
export function trimCommentsForPrompt(
  comments: RawWorkComment[] | undefined,
  options: {
    packet: ReviewPacket
    submittedAt?: string | null
    keepCommentIds?: ReadonlySet<string>
  },
): PromptCommentEntry[] {
  if (!comments?.length) return []
  const cutoffMs = currentSubmissionCutoffMs(options.packet, options.submittedAt)
  const hasAnyAtOrAfterCutoff = cutoffMs !== null && comments.some(c => {
    const ms = Date.parse(c.created_at)
    return Number.isFinite(ms) && ms >= cutoffMs
  })
  const tailStart = Math.max(0, comments.length - ALWAYS_FULL_TAIL_NOTES)
  const seenFullBodies = new Map<string, string>()

  return comments.map((comment, idx) => {
    const createdMs = Date.parse(comment.created_at)
    const isCurrent = Boolean(options.keepCommentIds?.has(comment.id))
      || (hasAnyAtOrAfterCutoff
        ? Number.isFinite(createdMs) && createdMs >= cutoffMs!
        : idx >= tailStart)
    const rawBody = (comment.body ?? '').trim()
    if (isCurrent) {
      const normalized = rawBody.replace(/\s+/g, ' ')
      const priorId = normalized.length > 80 ? seenFullBodies.get(normalized) : undefined
      if (priorId) {
        return `#${comment.id} (${comment.created_at}${comment.author_id ? `, ${comment.author_id}` : ''}): Same text as #${priorId}: ${shortenOneLine(rawBody, 80)}`
      }
      if (normalized.length > 80) seenFullBodies.set(normalized, comment.id)
      return comment
    }
    return `#${comment.id} (${comment.created_at}${comment.author_id ? `, ${comment.author_id}` : ''}): ${shortenOneLine(rawBody, OLD_NOTE_SUMMARY_CHARS)}`
  })
}

function trimEvidenceItem(item: EvidenceItem, packet: ReviewPacket, hasRecentComments: boolean): Record<string, unknown> {
  if (hasRecentComments && item.source.kind === 'jira_comment') {
    return {
      evidence_id: item.evidence_id,
      criterion_ids: item.criterion_ids,
      source: { kind: item.source.kind, id: item.source.id },
      captured_at: item.captured_at,
      build_revision: item.build_revision,
      reported_by: item.reported_by,
      access: item.access,
    }
  }
  const isCurrentFile = item.build_revision === packet.build.revision || item.reported_by.startsWith('inspector:')
  const obs = item.observation?.trim()
  if (isCurrentFile) {
    return {
      ...item,
      ...(obs && obs.length > MAX_CURRENT_OBSERVATION_CHARS
        ? { observation: `${obs.slice(0, MAX_CURRENT_OBSERVATION_CHARS)}…` }
        : {}),
    }
  }
  return {
    evidence_id: item.evidence_id,
    criterion_ids: item.criterion_ids,
    source: { kind: item.source.kind, id: item.source.id },
    captured_at: item.captured_at,
    build_revision: item.build_revision,
    reported_by: item.reported_by,
    access: item.access,
    media: item.media.map(m => ({ kind: m.kind, caption: shortenOneLine(m.caption, 100) })),
  }
}

/**
 * Strips duplicated comment prose (`hold_comments`, `jira_comment` observations) and verbose
 * historical observations from `review_packet` while keeping current-submission files intact.
 */
export function trimPacketForPrompt(packet: ReviewPacket, options: { hasRecentComments: boolean }): Record<string, unknown> {
  const { hold_comments: _droppedHoldComments, ...rest } = packet as ReviewPacket & { hold_comments?: unknown }
  const copy: Record<string, unknown> = options.hasRecentComments ? { ...rest } : { ...packet }
  const referenced = new Set(packet.findings.flatMap(f => f.evidence_ids))
  copy.evidence = packet.evidence
    .filter(item => !(options.hasRecentComments && item.source.kind === 'jira_comment' && !referenced.has(item.evidence_id)))
    .map(item => trimEvidenceItem(item, packet, options.hasRecentComments))
  return copy
}

/**
 * Builds compact non-duplicated `card_and_proof` and `first_result` payloads for the Second Look,
 * sending the plan once and avoiding duplicate comment prose and redundant setup boilerplate.
 */
export function buildCompactSecondLookPayloads(input: {
  packet: ReviewPacket
  verdict: ReviewerVerdictRef
  hasRecentComments: boolean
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
  const compactEvidence = input.packet.evidence
    .filter(item => !(input.hasRecentComments && item.source.kind === 'jira_comment'))
    .map(item => trimEvidenceItem(item, input.packet, input.hasRecentComments))
  const rawFindings = verdict.findings ?? input.packet.findings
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
