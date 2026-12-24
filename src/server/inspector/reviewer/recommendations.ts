import { appendFile, readFile } from 'node:fs/promises'
import { assessLaterComments } from './history'
import type {
  InspectorVerdict,
  ProofLink,
  QueueAuditCardLine,
  QueueAuditReport,
  RawWorkComment,
  UnavailableSourceNotice,
} from './types'

export const MAX_QUESTION_WORDS = 25

export function countQuestionWords(text: string): number {
  const trimmed = text.trim()
  return trimmed ? trimmed.split(/\s+/).length : 0
}

/**
 * Remove criterion IDs and comment numbers from a question string while
 * keeping ordinary card keys and plain words intact.
 */
export function stripTechnicalIdsFromQuestion(text: string, criterionIds: readonly string[] = []): string {
  let cleaned = text
  for (const id of criterionIds) {
    const trimmed = id.trim()
    if (!trimmed) continue
    const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    cleaned = cleaned.replace(new RegExp(`(?:\\b(?:for|on|in|to|of)\\s+)?\\(?(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])\\)?(?:\\s*[:\\-])?`, 'giu'), ' ')
  }
  cleaned = cleaned
    .replace(/(?:\b(?:for|on|in|to|of)\s+)?\(?\b(?:AC|OMITTED)-\d+\b\)?(?:\s*[:\-])?/gi, ' ')
    .replace(/(?:\b(?:from|in|on|at|see)\s+)?\bcomments?\s*(?:id\s*)?#?\d+\b/gi, ' ')
    .replace(/\s+([,.;:!?])/g, '$1')
    .replace(/^\s*[:\-–—]+\s*/, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
  return cleaned
}

/**
 * Shorten text to fit both `maxChars` and `maxWords` without cutting any word.
 */
export function shortenWordsWithoutCutting(
  text: string,
  maxChars: number,
  maxWords: number,
  ellipsis = '...',
): string {
  const normalized = text.replace(/\s+/g, ' ').trim()
  if (!normalized) return ''
  const words = normalized.split(/\s+/)
  if (words.length <= maxWords && normalized.length <= maxChars) {
    return normalized
  }
  const kept: string[] = []
  for (const word of words) {
    if (kept.length >= maxWords) break
    const candidate = [...kept, word].join(' ')
    if (candidate.length + ellipsis.length > maxChars) break
    kept.push(word)
  }
  if (kept.length === 0) {
    return ellipsis.length <= maxChars ? ellipsis : ''
  }
  const joined = kept.join(' ').replace(/[,;:\-]+$/, '')
  return `${joined || kept.join(' ')}${ellipsis}`
}

export function questionFragment(text: string, maxWords: number, maxChars = 300): string {
  const plain = text.replace(/[!?]+|\.+(?=\s|$)/g, ' ').trim()
  return shortenWordsWithoutCutting(plain, maxChars, maxWords, '…')
}

/**
 * Enforce at most one plain-sentence question of at most 25 words without
 * criterion or comment numbers, never cutting a word mid-token.
 */
export function formatPlainQuestion(
  raw: string | null | undefined,
  options: { criterionIds?: readonly string[]; maxWords?: number; maxChars?: number } = {},
): string | null {
  const maxWords = options.maxWords ?? MAX_QUESTION_WORDS
  const maxChars = options.maxChars ?? 1000
  const normalized = (raw ?? '').replace(/\s+/g, ' ').trim()
  if (!normalized) return null

  const stripped = stripTechnicalIdsFromQuestion(normalized, options.criterionIds)
  if (!stripped) return null
  const sentences = stripped
    .split(/(?<=[.!])\s+|(?<=\?)\s*/)
    .map(s => s.trim())
    .filter(Boolean)
  const firstQuestion = sentences.find(s => s.endsWith('?')) ?? sentences[0] ?? stripped
  const suffix = firstQuestion.endsWith('?') ? '...?' : '...'
  const result = shortenWordsWithoutCutting(firstQuestion, maxChars, maxWords, suffix)
  return result && result !== suffix ? result : null
}

export function formatRelevantEvidence({ label, url }: ProofLink): string {
  if (url.length > 500) return label
  if (url.length >= 498) return url
  return `${label.slice(0, 498 - url.length)}: ${url}`
}

export function ownerNextAction(verdict: InspectorVerdict): string | null {
  const { action, unmet_criterion_ids } = verdict.recommendation
  const step = verdict.exception_record.proposed_next_action
  if (action === 'accept' || !step || !/(?:^|[.!?]\s+|\n)\s*(?:accept|approve)\b/i.test(step)) return step
  const unmet = verdict.findings.filter(f => unmet_criterion_ids.includes(f.criterion_id))
  return unmet.length
    ? `${verdict.proposed_verb} — ${unmet.map(f => f.criterion_id).join(', ')}`.slice(0, 1000)
    : verdict.proposed_verb
}

function formatExceptionQuestion(verdict: InspectorVerdict): string | null {
  const { key_question, comparison } = verdict.exception_record
  if (!key_question || !comparison) return key_question
  const { owner, what_was_done } = comparison
  return [
    key_question,
    `What the owner said (${owner.day}, recorded by ${owner.recorder}): ${owner.text}`,
    `What was done: ${what_was_done}`,
  ].join('\n')
}

export interface LoggedRecommendationEntry {
  logged_at: string
  card_key: string
  review_cycle_id: string
  build_revision: string
  requirements_hash?: string
  proposed_verb: InspectorVerdict['proposed_verb']
  proposed_next_status: string
  batch_eligible: boolean
  owner_acted_at: string | null
  verdict: InspectorVerdict
}

/**
 * Append a recommendation with its logged timestamp before the owner acts.
 * Fails loudly if a provided `ownerActedAt` already precedes `logged_at`.
 */
export async function logRecommendationBeforeOwnerAction(
  logPath: string,
  verdict: InspectorVerdict,
  buildRevision: string,
  ownerActedAt: string | null = null,
  requirementsHash?: string,
): Promise<LoggedRecommendationEntry> {
  if (ownerActedAt && Date.parse(verdict.logged_at) > Date.parse(ownerActedAt)) {
    throw new Error(`Recommendation for ${verdict.card_key} was logged after owner action (${verdict.logged_at} > ${ownerActedAt})`)
  }
  const entry: LoggedRecommendationEntry = {
    logged_at: verdict.logged_at,
    card_key: verdict.card_key,
    review_cycle_id: verdict.review_cycle_id,
    build_revision: buildRevision,
    requirements_hash: requirementsHash,
    proposed_verb: verdict.proposed_verb,
    proposed_next_status: verdict.proposed_next_status,
    batch_eligible: verdict.recommendation.eligible,
    owner_acted_at: ownerActedAt,
    verdict,
  }
  await appendFile(logPath, JSON.stringify(entry) + '\n', { encoding: 'utf8', mode: 0o600 })
  return entry
}

export async function readLoggedRecommendations(logPath: string): Promise<LoggedRecommendationEntry[]> {
  try {
    const raw = await readFile(logPath, 'utf8')
    return raw.split('\n').filter(Boolean).map(line => JSON.parse(line) as LoggedRecommendationEntry)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

/**
 * Re-evaluate a previously computed verdict against fresh comments. Later
 * owner comments, new faults, or withdrawn claims cancel an accept recommendation
 * and name both the comment and what in it matters. Same-worker comments that
 * only narrow a claim are recorded without cancelling by themselves.
 */
export function applyConflictingComments(
  verdict: InspectorVerdict,
  comments: RawWorkComment[],
  proofTimestampIso: string | null,
  flagged = false,
  submitterAuthorId?: string | null,
): InspectorVerdict {
  const { findings: allFresh, proofReview } = assessLaterComments(comments, proofTimestampIso, flagged, submitterAuthorId)
  if (!allFresh.length && !proofReview) return verdict

  const existingIds = new Set(verdict.conflicting_comments.map(c => c.comment_id))
  const combined = [
    ...verdict.conflicting_comments,
    ...allFresh.filter(c => !existingIds.has(c.comment_id)),
  ]
  const cancelling = combined.filter(c => c.cancels_recommendation)
  if (!cancelling.length && proofReview && verdict.recommendation.action === 'accept') {
    const { reason, question } = proofReview
    return {
      ...verdict,
      recommendation: {
        ...verdict.recommendation, action: 'gathering', destination: null, eligible: false,
        blockers: [reason], remaining_question: question, intent: reason,
      },
      proposed_verb: 'Gather Evidence',
      proposed_next_status: 'Ready for Review (Open)',
      short_reason: reason,
      open_question: question,
      exact_consequence: `Dry-run: ${verdict.card_key} stays out of batch acceptance pending verification.`,
      conflicting_comments: combined,
      exception_record: { ...verdict.exception_record, needed: true, key_question: question, proposed_next_action: question },
    }
  }
  if (cancelling.length === 0) {
    return {
      ...verdict,
      conflicting_comments: combined,
    }
  }

  const first = cancelling[0]!
  const blockers = [
    `Later conflicting comment ${first.comment_id}: ${first.summary}`,
    ...verdict.recommendation.blockers.filter(b => !b.includes(first.comment_id)),
  ]
  const wasPositive = verdict.recommendation.action === 'accept'
  const reasonText = wasPositive
    ? `Cancelled positive proposal due to comment ${first.comment_id}: ${first.summary}`
    : `Hold due to later comment ${first.comment_id}: ${first.summary}`
  const summary = stripTechnicalIdsFromQuestion(first.summary, verdict.findings.map(f => f.criterion_id))
  const question = formatPlainQuestion(
    `Does the later comment (${questionFragment(summary, 16)}) require a hold or return?`,
  ) ?? 'Does the later comment require a hold or return?'

  return {
    ...verdict,
    open_question: question,
    recommendation: {
      action: 'needs_owner',
      destination: null,
      eligible: false,
      blockers,
      remaining_question: question,
      intent: reasonText.slice(0, 1000),
      unmet_criterion_ids: verdict.recommendation.unmet_criterion_ids,
    },
    proposed_verb: 'Hold / Needs Owner',
    proposed_next_status: 'Ready for Review (Hold)',
    short_reason: reasonText.slice(0, 1000),
    exact_consequence: wasPositive
      ? `Dry-run hold: ${verdict.card_key} removed from batch acceptance because later comment ${first.comment_id} (${first.summary}) conflicts with earlier proof.`
      : `Dry-run hold: ${verdict.card_key} requires owner review due to later comment ${first.comment_id} (${first.summary}).`,
    conflicting_comments: combined,
    exception_record: {
      needed: true,
      key_question: question,
      relevant_evidence: verdict.proof_links.map(formatRelevantEvidence),
      proposed_next_action: 'Hold / Needs Owner',
    },
  }
}

export interface FailedQueueCardInput {
  card_key: string
  card_title: string
  source_url: string
  read_status: 'inaccessible' | 'incomplete' | 'stale' | 'failed'
  error: string
}

export interface BuildQueueAuditInput {
  snapshotId: string
  takenAt: string
  verdicts: InspectorVerdict[]
  cardMetaByKey: Map<string, { card_title: string; source_url: string }>
  failedCards?: FailedQueueCardInput[]
  routingExcluded?: Array<{ card_key: string; card_title: string; source_url: string; reason: string }>
  quotaNotReviewed?: Array<{ card_key: string; card_title: string; source_url: string; reason: string }>
  additionalUnavailableSources?: UnavailableSourceNotice[]
}

/**
 * Build a complete queue accounting report ensuring every card stays visible
 * even when a read, tool, or quota fails.
 */
export function buildQueueAuditReport(input: BuildQueueAuditInput): QueueAuditReport {
  const cards: QueueAuditCardLine[] = []
  const sourceIndex = new Map<string, UnavailableSourceNotice>()

  const registerSource = (notice: UnavailableSourceNotice) => {
    const key = `${notice.source}::${notice.reason}`
    if (!sourceIndex.has(key)) sourceIndex.set(key, notice)
  }

  for (const src of input.additionalUnavailableSources ?? []) registerSource(src)

  for (const verdict of input.verdicts) {
    const meta = input.cardMetaByKey.get(verdict.card_key)
    for (const src of verdict.unavailable_sources) registerSource(src)

    const hasInaccessible = verdict.unavailable_sources.length > 0
      || verdict.findings.some(f => f.state === 'inaccessible')
    const hasStale = verdict.findings.some(f => f.state === 'stale')
    const backgroundContext = verdict.findings
      .filter(f => f.state === 'context')
      .map(f => ({
        criterion_id: f.criterion_id,
        reason: f.note || 'read as background, not judged',
      }))

    cards.push({
      plan: verdict.plan,
      ...(verdict.problem && { problem: verdict.problem, problem_quote: verdict.problem_quote }),
      ...(verdict.asked_for && { asked_for: verdict.asked_for, asked_for_quote: verdict.asked_for_quote }),
      judging_passes: verdict.judging_passes,
      model_calls: verdict.model_calls,
      elapsed_seconds: verdict.elapsed_seconds,
      card_key: verdict.card_key,
      card_title: meta?.card_title ?? verdict.card_key,
      source_url: meta?.source_url ?? verdict.proof_links[0]?.url ?? '',
      read_status: hasStale ? 'stale' : hasInaccessible ? 'inaccessible' : 'found',
      proposed_verb: verdict.proposed_verb,
      proposed_next_status: verdict.proposed_next_status,
      batch_eligible: verdict.recommendation.eligible,
      short_reason: verdict.short_reason,
      ...(verdict.owner_note ? { owner_note: verdict.owner_note } : {}),
      exact_consequence: verdict.exact_consequence,
      proof_links: verdict.proof_links,
      effort_saved_estimate: verdict.effort_saved_estimate,
      awaiting_short: verdict.exception_record.needed,
      exception_question: formatExceptionQuestion(verdict),
      proposed_next_action: ownerNextAction(verdict),
      conflicting_comments: verdict.conflicting_comments,
      unavailable_sources: verdict.unavailable_sources,
      ...(backgroundContext.length > 0 ? { background_context: backgroundContext } : {}),
      ...(verdict.limits_named_by_reviewer?.length ? { limits_named_by_reviewer: verdict.limits_named_by_reviewer } : {}),
      ...(verdict.relied_owner_decisions?.length ? { relied_owner_decisions: verdict.relied_owner_decisions } : {}),
    })
  }

  for (const excluded of input.routingExcluded ?? []) {
    cards.push({
      card_key: excluded.card_key,
      card_title: excluded.card_title,
      source_url: excluded.source_url,
      read_status: 'found',
      proposed_verb: 'Exclude (Routing)',
      proposed_next_status: 'Unchanged (routing move only)',
      batch_eligible: false,
      short_reason: excluded.reason,
      exact_consequence: 'Excluded from review queue recommendations.',
      proof_links: excluded.source_url ? [{ label: excluded.card_key, url: excluded.source_url, kind: 'card' }] : [],
      effort_saved_estimate: '~2 min skipped noise',
      awaiting_short: false,
      exception_question: null,
      proposed_next_action: null,
      conflicting_comments: [],
      unavailable_sources: [],
    })
  }

  for (const failed of input.failedCards ?? []) {
    const notice: UnavailableSourceNotice = {
      source: `card:${failed.card_key}`,
      reason: failed.error,
      blocked_action: 'model review or card read',
    }
    registerSource(notice)
    const isNotReviewed = /^not reviewed:/i.test(failed.error)
    cards.push({
      card_key: failed.card_key,
      card_title: failed.card_title,
      source_url: failed.source_url,
      read_status: failed.read_status,
      proposed_verb: isNotReviewed ? 'Not Reviewed' : 'Unavailable',
      proposed_next_status: null,
      batch_eligible: false,
      short_reason: failed.error,
      exact_consequence: 'Kept visible in report without a review verdict; zero actions proposed.',
      proof_links: failed.source_url ? [{ label: failed.card_key, url: failed.source_url, kind: 'card' }] : [],
      effort_saved_estimate: '0 min (not reviewed)',
      awaiting_short: false,
      exception_question: null,
      proposed_next_action: null,
      conflicting_comments: [],
      unavailable_sources: [notice],
    })
  }

  for (const unreviewed of input.quotaNotReviewed ?? []) {
    const notice: UnavailableSourceNotice = {
      source: 'model_quota',
      reason: unreviewed.reason,
      blocked_action: 'headless model review',
    }
    registerSource(notice)
    cards.push({
      card_key: unreviewed.card_key,
      card_title: unreviewed.card_title,
      source_url: unreviewed.source_url,
      read_status: 'incomplete',
      proposed_verb: 'Not Reviewed',
      proposed_next_status: null,
      batch_eligible: false,
      short_reason: `not reviewed: stopped on quota (${unreviewed.reason})`,
      exact_consequence: 'Kept visible in report; re-run when model quota recovers.',
      proof_links: unreviewed.source_url ? [{ label: unreviewed.card_key, url: unreviewed.source_url, kind: 'card' }] : [],
      effort_saved_estimate: '0 min (quota stopped)',
      awaiting_short: false,
      exception_question: null,
      proposed_next_action: null,
      conflicting_comments: [],
      unavailable_sources: [notice],
    })
  }

  cards.sort((a, b) => a.card_key.localeCompare(b.card_key, undefined, { numeric: true }))

  return {
    snapshot_id: input.snapshotId,
    taken_at: input.takenAt,
    total_cards_accounted: cards.length,
    counts: {
      accept_final: cards.filter(c => c.proposed_verb === 'Accept Final').length,
      accept_review: cards.filter(c => c.proposed_verb === 'Accept Review').length,
      batch_eligible: cards.filter(c => c.batch_eligible).length,
      exceptions_awaiting_short: cards.filter(c => c.awaiting_short).length,
      return_to_worker: cards.filter(c => c.proposed_verb === 'Reject Review').length,
      gathering: cards.filter(c => c.proposed_verb === 'Gather Evidence').length,
      needs_owner: cards.filter(c => c.proposed_verb === 'Hold / Needs Owner').length,
      routing_excluded: cards.filter(c => c.proposed_verb === 'Exclude (Routing)').length,
      read_failed_or_unavailable: cards.filter(c => c.proposed_verb === 'Unavailable').length,
      not_reviewed: cards.filter(c => c.proposed_verb === 'Not Reviewed').length,
      cancelled_by_conflicting_comment: cards.filter(c =>
        c.conflicting_comments.some(cc => cc.cancels_recommendation) && /^cancelled\b/i.test(c.short_reason),
      ).length,
      quota_not_reviewed: (input.quotaNotReviewed ?? []).length,
    },
    unavailable_sources: [...sourceIndex.values()],
    cards,
  }
}

/**
 * Render the plain private report (counts first, one short line per card,
 * exceptions, and unavailable sources).
 */
export function formatPrivateReportMarkdown(report: QueueAuditReport): string {
  const { counts } = report
  const lines: string[] = [
    `# Inspector Queue Report (${report.snapshot_id})`,
    `Taken at: ${report.taken_at}`,
    `Mode: dry-run (zero Jira writes, zero messages, zero releases, zero new cards)`,
    '',
    '## Counts',
    `- Distinct cards accounted for: ${report.total_cards_accounted}`,
    `- Accept Final (Done, batch-eligible): ${counts.accept_final}`,
    `- Accept Review (Waiting for Prod Release, batch-eligible): ${counts.accept_review}`,
    `- Total batch-eligible: ${counts.batch_eligible}`,
    `- Exceptions awaiting short: ${counts.exceptions_awaiting_short}`,
    `- Reject Review / Return to worker: ${counts.return_to_worker}`,
    `- Gather Evidence: ${counts.gathering}`,
    `- Hold / Needs Owner: ${counts.needs_owner}`,
    `- Cancelled by later conflicting comment: ${counts.cancelled_by_conflicting_comment}`,
    `- Routing excluded: ${counts.routing_excluded}`,
    `- Not reviewed (model failed / quota stopped): ${counts.not_reviewed}`,
    `- Read failed / unavailable: ${counts.read_failed_or_unavailable}`,
    '',
    '## Cards (one line per card)',
  ]

  for (const card of report.cards) {
    const link = [...new Set([card.source_url, ...card.proof_links.map(proof => proof.url)].filter(Boolean))].join(' | ') || 'no-link'
    const cancellingConflict = card.conflicting_comments.find(c => c.cancels_recommendation)
    const conflictTag = cancellingConflict
      ? (/^cancelled\b/i.test(card.short_reason)
          ? ` [CONFLICT CANCELLED: ${cancellingConflict.comment_id}]`
          : ` [CONFLICT HOLD: ${cancellingConflict.comment_id}]`)
      : ''
    const cost = card.model_calls === undefined ? '' : ` | calls=${card.model_calls} judgments=${card.judging_passes} elapsed=${card.elapsed_seconds}s`
    const shortTag = card.awaiting_short ? ' [awaiting short]' : ''
    const bgTag = card.background_context?.length
      ? ` [read as background, not judged: ${card.background_context.map(b => b.criterion_id).join(', ')}]`
      : ''
    lines.push(
      `- ${card.card_key} | ${card.proposed_verb} -> ${card.proposed_next_status ?? 'none'} | batch=${card.batch_eligible ? 'yes' : 'no'} | saved=${card.effort_saved_estimate}${cost} | ${card.short_reason}${conflictTag}${shortTag}${bgTag} | ${link}`,
    )
    if (card.owner_note && !card.owner_note.reader_failed) {
      const noteText = [
        card.owner_note.asked_for ? `You asked for: ${card.owner_note.asked_for}` : '',
        card.owner_note.got ? `You got: ${card.owner_note.got}` : '',
        card.owner_note.not_perfect ? `Not perfect: ${card.owner_note.not_perfect}` : '',
        card.owner_note.question,
      ].map(part => (part ?? '').replace(/\s+/g, ' ').trim()).filter(Boolean).join(' ')
      if (noteText) lines.push(`  ${noteText}`)
    }
  }

  const cardsWithBackground = report.cards.filter(card => card.background_context?.length)
  if (cardsWithBackground.length > 0) {
    lines.push('', '## Background Context (read as background, not judged)')
    for (const card of cardsWithBackground) {
      for (const item of card.background_context!) {
        lines.push(`- ${card.card_key} (${item.criterion_id}): read as background, not judged — ${item.reason}`)
      }
    }
  }

  const cardsWithLimits = report.cards.filter(card => card.limits_named_by_reviewer?.length)
  if (cardsWithLimits.length > 0) {
    lines.push('', '## Limits named by the reviewer')
    for (const card of cardsWithLimits) {
      for (const item of card.limits_named_by_reviewer!) {
        for (const sentence of item.sentences) {
          lines.push(`- ${card.card_key} (${item.criterion_id}): ${sentence}`)
        }
      }
    }
  }

  const cardsWithDecisions = report.cards.filter(card => card.relied_owner_decisions?.length)
  if (cardsWithDecisions.length > 0) {
    lines.push('', '## Relied Owner Decisions')
    for (const card of cardsWithDecisions) {
      for (const item of card.relied_owner_decisions!) {
        if (item.recorded_by && item.quote) {
          lines.push(`- ${card.card_key} (${item.criterion_id}): relies on the relayed owner record (${item.date}, recorded by ${item.recorded_by}): "${item.quote}"`)
        } else {
          lines.push(`- ${card.card_key} (${item.criterion_id}): relies on the recorded owner decision ${item.number} of ${item.date}`)
        }
      }
    }
  }

  lines.push('', '## Exceptions')
  for (const card of report.cards) {
    if (card.exception_question || card.proposed_next_action) {
      lines.push(`- ${card.card_key} | ${card.exception_question ?? card.short_reason} | Next step: ${card.proposed_next_action ?? card.proposed_verb}`)
    }
  }

  lines.push('', '## Cards Needing Browser Check (not checked today)')
  const browserCards = report.cards.filter(card =>
    card.unavailable_sources.some(src => src.source === 'browser'),
  )
  if (browserCards.length === 0) {
    lines.push('- None')
  } else {
    for (const card of browserCards) {
      lines.push(`- ${card.card_key}: ${card.card_title} (${card.source_url || 'no-link'})`)
    }
  }

  lines.push('', '## Unavailable sources')
  if (report.unavailable_sources.length === 0) {
    lines.push('- None')
  } else {
    for (const src of report.unavailable_sources) {
      lines.push(`- ${src.source}: ${src.reason} (blocked: ${src.blocked_action})`)
    }
  }

  return lines.join('\n') + '\n'
}
