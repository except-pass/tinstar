import { NO_CRITERIA_ID, type PlanCriterion, type ReviewPacket } from '../../../shared/reviewPacket'
import { withoutReviewerCommands } from './criteria'
import { cardProjects, extractRelatedKeys } from './history'
import { retrievePlaybookLessons } from './playbook'
import {
  QuotaRefusalError,
  reviewSinglePacket,
  type ReviewerRunnerOptions,
} from './runner'
import type {
  BlindReplayCaseResult,
  BlindReplayReport,
  PlaybookStore,
  ReviewEpisode,
} from './types'

const MIN_ACCURACY_SAMPLE_SIZE = 20
export const FREE_TEXT_SENTENCE_CAP = 40

const CRITERIA_INLINE_HEADING_TERMS = String.raw`Acceptance(?:\s+criteria)?|Criteria|Done\s+when|Requirements?|Expected(?:\s+(?:behavior|result|output|outcome))?|To\s*do|Scope(?:\s*\/\s*Instructions)?|Review\s+evidence`
const CRITERIA_STANDALONE_HEADING_TERMS = String.raw`${CRITERIA_INLINE_HEADING_TERMS}|Fix|Do`

const BACKGROUND_HEADING_RE =
  /^(?:#+\s+|\*{1,2})?(?:Background|Context|Problem|Symptom|Where(?:\s+found)?|History|References|Related(?:\s+cards?)?|Notes?|Parent card|Source conversation|Observed|Environment|Current behavior|Existing behavior)\*{0,2}\s*(?::.*|\*{0,2})$/i

const CRITERIA_LIST_HEADING_RE = new RegExp(
  String.raw`^(?:#+\s+|\*{1,2})?(?:${CRITERIA_STANDALONE_HEADING_TERMS})\*{0,2}\s*:?\*{0,2}$`,
  'i',
)

const CRITERIA_INLINE_HEADING_RE = new RegExp(
  String.raw`^(?:#+\s+|\*{1,2})?(?:${CRITERIA_INLINE_HEADING_TERMS})\*{0,2}\s*:\*{0,2}\s*(.+)$`,
  'i',
)

const ACTION_HEADING_RE =
  /^(?:#+\s+|\*{1,2})?(?:Constraints|Goal|Objective)\*{0,2}\s*(?::.*|\*{0,2})$/i

function matchCriteriaHeadingLine(line: string): { matched: true; inlineRest: string | null } | { matched: false } {
  if (CRITERIA_LIST_HEADING_RE.test(line)) {
    return { matched: true, inlineRest: null }
  }
  const inline = CRITERIA_INLINE_HEADING_RE.exec(line)
  if (inline?.[1]?.trim()) {
    return { matched: true, inlineRest: inline[1].trim() }
  }
  return { matched: false }
}

function extractSectionLines(text: string, headingRe: RegExp): string[] {
  const lines = text.split(/\r?\n/)
  const collected: string[] = []
  let inSection = false
  for (const raw of lines) {
    const line = raw.trim()
    if (!inSection) {
      if (headingRe.test(line)) inSection = true
      continue
    }
    if (!line) continue
    if (/^#+\s+/.test(line) || BACKGROUND_HEADING_RE.test(line) || ACTION_HEADING_RE.test(line) || matchCriteriaHeadingLine(line).matched) break
    collected.push(line)
  }
  return collected
}

function extractCriteriaSectionItems(text: string): string[] {
  const lines = text.split(/\r?\n/)
  const items: string[] = []
  let buffer: string[] = []
  let inSection = false
  const flush = () => {
    if (buffer.length > 0) {
      items.push(...splitListOrClauses(buffer))
      buffer = []
    }
  }
  for (const raw of lines) {
    const line = raw.trim()
    const headingMatch = matchCriteriaHeadingLine(line)
    if (headingMatch.matched) {
      flush()
      inSection = true
      if (headingMatch.inlineRest) {
        buffer.push(headingMatch.inlineRest)
      }
      continue
    }
    if (!inSection) continue
    if (!line) continue
    if (/^#+\s+/.test(line) || BACKGROUND_HEADING_RE.test(line) || ACTION_HEADING_RE.test(line)) {
      flush()
      inSection = false
      continue
    }
    buffer.push(line)
  }
  flush()
  return items
}

function splitListOrClauses(lines: string[]): string[] {
  const items: string[] = []
  let current = ''
  for (const line of lines) {
    const isItemStart = /^(?:\d+[.)]\s+|[-*•]\s+|D\d+\s*[:.-]\s+|[A-Z][a-zA-Z /-]{2,30}:\s+)/.test(line)
    if (isItemStart) {
      if (current) items.push(current.trim())
      current = line.replace(/^(?:\d+[.)]\s+|[-*•]\s+)/, '').trim()
    } else {
      current = current ? `${current} ${line}` : line
    }
  }
  if (current) items.push(current.trim())
  return items.filter(Boolean)
}

function splitFreeTextSentences(text: string): string[] {
  const sentences: string[] = []
  for (const rawLine of text.split(/\r?\n+/)) {
    const line = rawLine.trim().replace(/^(?:\d+[.)]\s+|[-*•]\s+)/, '').trim()
    if (!line) continue
    for (const part of line.split(/(?<=[.!?])\s+/)) {
      const clean = part.trim()
      if (clean) sentences.push(clean)
    }
  }
  return sentences
}

export type CriterionSourceKind = 'contract' | 'listed' | 'title' | 'free_text'

/**
 * Extract every real acceptance criterion from the card's contract or description
 * in the card's own words. Contract and listed criteria stay unchanged; free-text
 * descriptions list the card title first followed by every sentence (up to 40,
 * flagging overflow when longer so acceptance is blocked rather than silently cut).
 */
export function extractCardCriteria(episode: ReviewEpisode): PlanCriterion[] {
  const { asOfInput } = episode
  if (asOfInput.verificationPlan.length > 0) {
    return asOfInput.verificationPlan.map(criterion => ({
      ...criterion,
      source_kind: (criterion as PlanCriterion & { source_kind?: CriterionSourceKind }).source_kind ?? 'contract',
    }))
  }

  const tagged: Array<{
    text: string
    sourceKind: CriterionSourceKind
    freeTextOverflow?: { total: number; cap: number }
  }> = []

  // 1. Structured markdown contract `# Acceptance criteria` (unchanged)
  if (asOfInput.contractText) {
    const contractAc = extractSectionLines(asOfInput.contractText, /^#+\s*Acceptance criteria\b/i)
    for (const text of splitListOrClauses(contractAc)) {
      tagged.push({ text, sourceKind: 'contract' })
    }
    if (tagged.length === 0) {
      const objective = extractSectionLines(asOfInput.contractText, /^#+\s*Objective\b/i)
      for (const text of splitListOrClauses(objective)) {
        tagged.push({ text, sourceKind: 'contract' })
      }
    }
  }

  // 2. Description sections with a criteria/action heading count as listed; unheaded bullets become free-text sentences
  const desc = withoutReviewerCommands(asOfInput.description).trim()
  if (tagged.length === 0 && desc && !/^Read the verified implementation contract/i.test(desc)) {
    for (const text of extractCriteriaSectionItems(desc)) {
      tagged.push({ text, sourceKind: 'listed' })
    }
    if (tagged.length === 0) {
      // Free text (including bullets without a criteria heading): always add card title first, then every sentence up to FREE_TEXT_SENTENCE_CAP.
      const sentences = splitFreeTextSentences(desc)
      const overflow = sentences.length > FREE_TEXT_SENTENCE_CAP
        ? { total: sentences.length, cap: FREE_TEXT_SENTENCE_CAP }
        : undefined
      tagged.push({
        text: asOfInput.cardTitle,
        sourceKind: 'title',
        ...(overflow ? { freeTextOverflow: overflow } : {}),
      })
      for (const sentence of sentences.slice(0, FREE_TEXT_SENTENCE_CAP)) {
        if (sentence.toLowerCase() === asOfInput.cardTitle.trim().toLowerCase()) continue
        tagged.push({ text: sentence, sourceKind: 'free_text' })
      }
    }
  }

  // 3. Fallback to card title when card body is minimal or absent
  if (tagged.length === 0) {
    tagged.push({ text: asOfInput.cardTitle, sourceKind: 'title' })
  }

  const seen = new Set<string>()
  const deduped: typeof tagged = []
  for (const item of tagged) {
    const clean = withoutReviewerCommands(item.text).trim().slice(0, 1000)
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    deduped.push({ ...item, text: clean })
  }

  const empty = deduped.length === 0
  if (empty) deduped.push({ text: 'The card states no criteria.', sourceKind: 'title' })
  return deduped.map((item, index) => {
    const id = empty ? NO_CRITERIA_ID : `AC-${String(index + 1).padStart(2, '0')}`
    return {
      criterion_id: id,
      outcome: {
        given: `Card ${episode.cardKey} (${asOfInput.cardTitle})`,
        when: 'Independent review verifies this criterion against card evidence',
        expect: item.text,
        fails_if: `Criterion not proven or contradicted by evidence: ${item.text}`,
      },
      method: 'independent_check',
      setup: {
        environment: asOfInput.productScope,
        role: 'inspector',
        data: asOfInput.cardTitle,
        equipment: 'read-only card history and authorized checks',
        steps: [`Verify criterion in card's words: ${item.text}`],
      },
      proof_required: item.text,
      reviewer: 'inspector:gpt-6.3-astra',
      owner_reserved: null,
      release_checks: [],
      source_kind: empty ? 'placeholder' : item.sourceKind,
      ...(item.freeTextOverflow ? { free_text_overflow: item.freeTextOverflow } : {}),
    }
  })
}

/**
 * Build a strictly factual ReviewPacket from a card episode: real acceptance
 * criteria in the card's words, linked evidence (initially unopened/inaccessible),
 * and worker-reported claims kept strictly `basis: 'reported'`. Zero word-search
 * heuristics and zero fabricated `'independent'` findings.
 */
export function buildPacketFromEpisode(episode: ReviewEpisode): ReviewPacket {
  const { asOfInput } = episode
  const plan = extractCardCriteria(episode)
  const buildRevision = asOfInput.buildRevision ?? `asof-${episode.episodeDate}`

  const evidence = asOfInput.linkedUrls.map((url, idx) => ({
    evidence_id: `ev-${episode.cardKey}-${idx + 1}`,
    criterion_ids: [],
    source: {
      kind: 'linked_artifact',
      id: `link-${idx + 1}`,
      url,
    },
    captured_at: asOfInput.submittedAt ?? asOfInput.asOfTime,
    environment: asOfInput.productScope,
    role: 'submitted-link',
    build_revision: buildRevision,
    reported_by: asOfInput.submittedBy ?? 'worker:reported',
    access: {
      status: 'inaccessible' as const,
      reason: 'External link not opened by Inspector run',
    },
    media: [],
  }))

  // Worker claims stay `reported` and `unknown` until the model + opened checks evaluate them.
  const findings = plan.map(criterion => ({
    criterion_id: criterion.criterion_id,
    state: 'unknown' as const,
    basis: 'reported' as const,
    verifier: null,
    reported_by: asOfInput.submittedBy ?? null,
    checked_at: null,
    evidence_ids: evidence.map(e => e.evidence_id),
    note: asOfInput.submissionReason
      ? `Worker submission claim (${asOfInput.submittedBy ?? 'unknown'}): ${asOfInput.submissionReason}`
      : 'No independent verification opened yet.',
  }))

  return {
    schema: 'tinstar.review-packet.v1',
    card_key: episode.cardKey,
    card_title: episode.cardTitle,
    review_cycle_id: episode.episodeId,
    contract_version: null,
    build: {
      kind: 'deliverable',
      revision: buildRevision,
      url: episode.sourceUrl,
    },
    packet_version: 'pkt-card-1',
    assembled_at: asOfInput.asOfTime,
    import_kind: 'inferred',
    related_cards: episode.relatedKeys.map(key => ({ key, reason: 'mentioned' })),
    plan,
    evidence,
    findings,
    recommendation: {
      action: 'gathering',
      destination: null,
      eligible: false,
      blockers: [],
      remaining_question: null,
      intent: `Pending independent model review for ${episode.cardKey}`,
      unmet_criterion_ids: plan.map(p => p.criterion_id),
    },
    tin_snip: null,
    owner_choice: null,
    playback_position_s: 0,
    evidence_requests: [],
  }
}

export interface BlindReplayOptions {
  playbook: PlaybookStore
  teachingKeys: ReadonlySet<string>
  dateCutoff?: string | null
  runnerOptions?: ReviewerRunnerOptions
  now?: () => string
  priorResults?: BlindReplayCaseResult[]
  onEpisodeComplete?: (result: BlindReplayCaseResult) => Promise<void> | void
}

/**
 * Run a blind replay on unseen, reconstructable historical episodes split by
 * related work and date using a fresh headless model run per card. Never feeds
 * teaching cards or post-decision text into the model input.
 */
export async function runBlindReplay(
  episodes: ReviewEpisode[],
  options: BlindReplayOptions,
): Promise<BlindReplayReport> {
  const decisionTime = (episode: ReviewEpisode) => Date.parse(episode.asOfInput.asOfTime)
  const sorted = [...episodes].sort((a, b) => decisionTime(a) - decisionTime(b) || a.cardKey.localeCompare(b.cardKey))
  const cases: BlindReplayCaseResult[] = []
  const unreconstructableCases: Array<{ cardKey: string; episodeId: string; reason: string }> = []
  const missedCriticalByCategory: Record<string, number> = {}
  const relatedMissedCriticalByCategory: Record<string, number> = {}

  const teachingSet = new Set(options.teachingKeys)
  const excludedKeys = new Set<string>()
  for (const prior of options.priorResults ?? []) {
    if (prior.outcomeCategory !== 'excluded_teaching') continue
    excludedKeys.add(prior.cardKey)
    if (prior.isTeachingCase) teachingSet.add(prior.cardKey)
  }
  for (const ep of sorted) {
    if (ep.isTeachingCase) teachingSet.add(ep.cardKey)
  }
  const projects = cardProjects([...teachingSet, ...sorted.map(ep => ep.cardKey)])
  const related = new Map<string, Set<string>>()
  for (const ep of sorted) {
    const references = extractRelatedKeys(ep.cardKey, [
      ...ep.relatedKeys, ep.cardTitle, ep.groundTruth?.reason, ep.asOfInput.description, ep.asOfInput.contractText, ...ep.asOfInput.labels,
      ep.asOfInput.submissionReason, ep.asOfInput.submissionEvidence, ...ep.asOfInput.linkedUrls,
      ...ep.asOfInput.priorComments.map(comment => comment.body),
      ...ep.asOfInput.verificationPlan.map(criterion => JSON.stringify(criterion, (key, value) => key === 'criterion_id' ? undefined : value)),
      ...ep.postDecisionComments.map(comment => comment.body),
    ], projects)
    for (const key of references) {
      if (!related.has(ep.cardKey)) related.set(ep.cardKey, new Set())
      if (!related.has(key)) related.set(key, new Set())
      related.get(ep.cardKey)!.add(key)
      related.get(key)!.add(ep.cardKey)
    }
  }
  for (const key of teachingSet) {
    excludedKeys.add(key)
    for (const neighbor of related.get(key) ?? []) excludedKeys.add(neighbor)
  }
  const examples = sorted.filter(ep => !excludedKeys.has(ep.cardKey) && ep.reconstructable && !ep.excluded && ep.groundTruth)
  const priorByEpisodeId = new Map((options.priorResults ?? []).map(r => [r.episodeId, r]))
  let quotaStoppedReason: string | null = null

  for (const episode of sorted) {
    const prior = priorByEpisodeId.get(episode.episodeId)
    if (teachingSet.has(episode.cardKey)) {
      const row: BlindReplayCaseResult = {
        episodeId: episode.episodeId,
        cardKey: episode.cardKey,
        productScope: episode.productScope,
        episodeDate: episode.episodeDate,
        splitBucket: 'teaching',
        isTeachingCase: true,
        reconstructable: episode.reconstructable,
        unreconstructableReason: episode.unreconstructableReason,
        groundTruthAction: episode.groundTruth?.action ?? null,
        groundTruthInterpretation: episode.groundTruth?.interpretation ?? null,
        predictedAction: null,
        predictedVerb: null,
        outcomeCategory: 'excluded_teaching',
        defectCategory: null,
        notes: 'Teaching case excluded from held-out blind evaluation.',
      }
      cases.push(row)
      if (prior?.outcomeCategory !== row.outcomeCategory) await options.onEpisodeComplete?.(row)
      continue
    }

    const splitBucket: 'related_to_teaching' | 'held_out' = excludedKeys.has(episode.cardKey)
      ? 'related_to_teaching'
      : 'held_out'

    if (options.dateCutoff && decisionTime(episode) < Date.parse(options.dateCutoff)) continue

    if (!episode.reconstructable || episode.excluded || !episode.groundTruth || !Number.isFinite(decisionTime(episode))) {
      const reason = episode.unreconstructableReason ?? episode.exclusionReason ?? 'Missing reconstructable pre-decision context'
      if (splitBucket === 'held_out') {
        unreconstructableCases.push({ cardKey: episode.cardKey, episodeId: episode.episodeId, reason })
      }
      const row: BlindReplayCaseResult = {
        episodeId: episode.episodeId,
        cardKey: episode.cardKey,
        productScope: episode.productScope,
        episodeDate: episode.episodeDate,
        splitBucket,
        isTeachingCase: false,
        reconstructable: false,
        unreconstructableReason: reason,
        groundTruthAction: episode.groundTruth?.action ?? null,
        groundTruthInterpretation: episode.groundTruth?.interpretation ?? null,
        predictedAction: null,
        predictedVerb: null,
        outcomeCategory: 'unreconstructable',
        defectCategory: null,
        notes: reason,
      }
      cases.push(row)
      if (prior?.outcomeCategory !== row.outcomeCategory || prior?.splitBucket !== row.splitBucket) {
        await options.onEpisodeComplete?.(row)
      }
      continue
    }

    if (prior && prior.splitBucket === splitBucket && prior.reconstructable && prior.outcomeCategory !== 'not_reviewed'
      && (episode.asOfInput.commentsComplete || prior.predictedAction !== 'accept')) {
      cases.push(prior)
      if (prior.outcomeCategory === 'wrong_accept' && prior.defectCategory) {
        const target = splitBucket === 'held_out' ? missedCriticalByCategory : relatedMissedCriticalByCategory
        target[prior.defectCategory] = (target[prior.defectCategory] ?? 0) + 1
      }
      continue
    }

    if (quotaStoppedReason) {
      const row: BlindReplayCaseResult = {
        episodeId: episode.episodeId,
        cardKey: episode.cardKey,
        productScope: episode.productScope,
        episodeDate: episode.episodeDate,
        splitBucket,
        isTeachingCase: false,
        reconstructable: true,
        unreconstructableReason: null,
        groundTruthAction: episode.groundTruth.action,
        groundTruthInterpretation: episode.groundTruth.interpretation,
        predictedAction: null,
        predictedVerb: 'Not Reviewed',
        outcomeCategory: 'not_reviewed',
        defectCategory: null,
        notes: `not reviewed: stopped on quota (${quotaStoppedReason})`,
      }
      cases.push(row)
      await options.onEpisodeComplete?.(row)
      continue
    }

    const packet = buildPacketFromEpisode({ ...episode, relatedKeys: extractRelatedKeys(episode.cardKey, episode.relatedKeys, projects) })
    const relatedSet = new Set([episode.cardKey, ...(related.get(episode.cardKey) ?? [])])
    const lessons = retrievePlaybookLessons(options.playbook, {
      productScope: episode.productScope,
      text: `${episode.cardTitle} ${episode.asOfInput.description}`,
      asOf: episode.asOfInput.asOfTime,
    }).filter(lesson => !extractRelatedKeys('', [
      ...lesson.sourceLinks, lesson.ownerConfirmationRef, lesson.summary, lesson.guidance,
    ], projects).some(key => excludedKeys.has(key) || relatedSet.has(key)))
    const blindExamples = examples
      .filter(ex => decisionTime(ex) < decisionTime(episode) && ex.productScope === episode.productScope
        && !relatedSet.has(ex.cardKey) && ![...(related.get(ex.cardKey) ?? [])].some(key => relatedSet.has(key)))
      .slice(-3)
      .map(ex => ({
        card_key: ex.cardKey,
        product_scope: ex.productScope,
        action: ex.groundTruth!.action,
        interpretation: ex.groundTruth!.interpretation,
        summary: ex.groundTruth!.reason ?? ex.cardTitle,
      }))

    let verdict
    try {
      verdict = await reviewSinglePacket(
        {
          packet,
          cardId: episode.cardId,
          cardOwner: episode.asOfInput.cardOwner,
          cardDescription: episode.asOfInput.description,
          cardUrl: episode.sourceUrl,
          contractIncomplete: episode.asOfInput.contractIncomplete,
          contractText: episode.asOfInput.contractText,
          submittedAt: episode.asOfInput.submittedAt,
          recentComments: episode.asOfInput.priorComments,
          commentsComplete: episode.asOfInput.commentsComplete,
          playbookLessons: lessons,
          relatedExamples: blindExamples,
          sourceAvailability: {
            browserAllowedToday: false,
            externalCheckerAvailable: false,
            labQueueAvailable: false,
          },
        },
        {
          ...options.runnerOptions,
          now: () => episode.asOfInput.asOfTime,
        },
      )
    } catch (error) {
      if (error instanceof QuotaRefusalError) {
        quotaStoppedReason = error.message
      }
      const reason = error instanceof Error ? error.message : String(error)
      const row: BlindReplayCaseResult = {
        episodeId: episode.episodeId,
        cardKey: episode.cardKey,
        productScope: episode.productScope,
        episodeDate: episode.episodeDate,
        splitBucket,
        isTeachingCase: false,
        reconstructable: true,
        unreconstructableReason: null,
        groundTruthAction: episode.groundTruth.action,
        groundTruthInterpretation: episode.groundTruth.interpretation,
        predictedAction: null,
        predictedVerb: 'Not Reviewed',
        outcomeCategory: 'not_reviewed',
        defectCategory: null,
        notes: `not reviewed: ${reason}`,
      }
      cases.push(row)
      await options.onEpisodeComplete?.(row)
      continue
    }

    const gt = episode.groundTruth
    const gtIsAccept = gt.action === 'Accept Review' || gt.action === 'Accept Final'
    const gtIsReject = gt.action === 'Reject Review'
    const predAction = verdict.recommendation.action

    let outcomeCategory: BlindReplayCaseResult['outcomeCategory']
    let defectCategory: string | null = null

    if (gtIsReject && predAction === 'accept') {
      outcomeCategory = 'wrong_accept'
      defectCategory = gt.interpretation
      const target = splitBucket === 'held_out' ? missedCriticalByCategory : relatedMissedCriticalByCategory
      target[defectCategory] = (target[defectCategory] ?? 0) + 1
    } else if (gtIsAccept && predAction === 'return') {
      outcomeCategory = 'unnecessary_return'
    } else if (predAction === 'needs_owner' || predAction === 'gathering') {
      outcomeCategory = 'abstention'
    } else if (gtIsAccept && predAction === 'accept') {
      outcomeCategory = 'correct_accept'
    } else if (gtIsReject && predAction === 'return') {
      outcomeCategory = 'correct_return'
    } else {
      outcomeCategory = 'abstention'
    }

    const row: BlindReplayCaseResult = {
      episodeId: episode.episodeId,
      cardKey: episode.cardKey,
      productScope: episode.productScope,
      episodeDate: episode.episodeDate,
      splitBucket,
      isTeachingCase: false,
      reconstructable: true,
      unreconstructableReason: null,
      groundTruthAction: gt.action,
      groundTruthInterpretation: gt.interpretation,
      predictedAction: predAction,
      predictedVerb: verdict.proposed_verb,
      outcomeCategory,
      defectCategory,
      notes: verdict.short_reason,
    }
    cases.push(row)
    await options.onEpisodeComplete?.(row)
  }

  const heldOut = cases.filter(c => c.splitBucket === 'held_out' && c.reconstructable && c.outcomeCategory !== 'not_reviewed')
  const notReviewedCount = cases.filter(c => c.splitBucket === 'held_out' && c.outcomeCategory === 'not_reviewed').length
  const teachingExcludedCount = cases.filter(c => c.splitBucket === 'teaching' && c.outcomeCategory === 'excluded_teaching').length
  const wrongAccepts = heldOut.filter(c => c.outcomeCategory === 'wrong_accept').length
  const unnecessaryReturns = heldOut.filter(c => c.outcomeCategory === 'unnecessary_return').length
  const abstentions = heldOut.filter(c => c.outcomeCategory === 'abstention').length
  const correctAccepts = heldOut.filter(c => c.outcomeCategory === 'correct_accept').length
  const correctReturns = heldOut.filter(c => c.outcomeCategory === 'correct_return').length
  const missedCriticalDefects = wrongAccepts
  const accuracySupported = heldOut.length >= MIN_ACCURACY_SAMPLE_SIZE

  const relatedCases = cases.filter(c => c.splitBucket === 'related_to_teaching')
  const relatedEvaluated = relatedCases.filter(c => c.reconstructable && c.outcomeCategory !== 'not_reviewed')
  const relatedWrongAccepts = relatedEvaluated.filter(c => c.outcomeCategory === 'wrong_accept').length
  const relatedToTeachingMetrics = {
    totalCount: relatedCases.length,
    evaluatedCount: relatedEvaluated.length,
    notReviewedCount: relatedCases.filter(c => c.outcomeCategory === 'not_reviewed').length,
    unreconstructableCount: relatedCases.filter(c => !c.reconstructable).length,
    correctAccepts: relatedEvaluated.filter(c => c.outcomeCategory === 'correct_accept').length,
    correctReturns: relatedEvaluated.filter(c => c.outcomeCategory === 'correct_return').length,
    wrongAccepts: relatedWrongAccepts,
    unnecessaryReturns: relatedEvaluated.filter(c => c.outcomeCategory === 'unnecessary_return').length,
    abstentions: relatedEvaluated.filter(c => c.outcomeCategory === 'abstention').length,
    missedCriticalDefects: relatedWrongAccepts,
    missedCriticalByCategory: relatedMissedCriticalByCategory,
  }

  return {
    generatedAt: (options.now ?? (() => new Date().toISOString()))(),
    splitPolicy: {
      byRelatedWork: true,
      byDateCutoff: options.dateCutoff ?? null,
      teachingKeysExcludedFromHeldOut: [...teachingSet].sort(),
    },
    metrics: {
      totalEpisodes: cases.length,
      teachingExcludedCount,
      heldOutEvaluatedCount: heldOut.length,
      unreconstructableCount: unreconstructableCases.length,
      correctAccepts,
      correctReturns,
      wrongAccepts,
      unnecessaryReturns,
      abstentions,
      notReviewedCount,
      missedCriticalDefects,
      missedCriticalByCategory,
      accuracySupported,
      accuracyStatement: accuracySupported
        ? `${correctAccepts + correctReturns}/${heldOut.length} exact decisions (${abstentions} abstentions)`
        : `Sample too small (${heldOut.length} held-out reviewed episodes < ${MIN_ACCURACY_SAMPLE_SIZE}) to claim an accuracy percentage`,
      relatedToTeachingMetrics,
    },
    unreconstructableCases,
    cases,
  }
}

export function formatReplayReportMarkdown(
  report: BlindReplayReport,
  teachingSummaries: Array<{ cardKey: string; category: string; lesson: string }>,
): string {
  const m = report.metrics
  const lines: string[] = [
    '# Inspector Blind Replay Report',
    `Generated at: ${report.generatedAt}`,
    `Split policy: by related work (${report.splitPolicy.byRelatedWork}), date cutoff=${report.splitPolicy.byDateCutoff ?? 'chronological causal'}`,
    '',
    '## Teaching Examples (excluded from held-out evaluation)',
  ]
  for (const item of teachingSummaries) {
    lines.push(`- ${item.cardKey} (${item.category}): ${item.lesson}`)
  }

  lines.push(
    '',
    '## Blind Replay Metrics',
    `- Total episodes inspected: ${m.totalEpisodes}`,
    `- Teaching episodes excluded: ${m.teachingExcludedCount}`,
    `- Held-out reconstructable episodes evaluated by model: ${m.heldOutEvaluatedCount}`,
    `- Held-out episodes not reviewed (model failure / quota): ${m.notReviewedCount}`,
    `- Unreconstructable / excluded episodes: ${m.unreconstructableCount}`,
    `- Correct accepts: ${m.correctAccepts}`,
    `- Correct returns: ${m.correctReturns}`,
    `- Wrong accepts: ${m.wrongAccepts}`,
    `- Unnecessary returns: ${m.unnecessaryReturns}`,
    `- Abstentions (needs_owner / gathering): ${m.abstentions}`,
    `- Missed critical defects: ${m.missedCriticalDefects}`,
    `- Accuracy note: ${m.accuracyStatement}`,
    '',
    '## Held-Out Case Results',
  )
  const heldOutRows = report.cases.filter(c => c.splitBucket === 'held_out')
  if (heldOutRows.length === 0) {
    lines.push('- None')
  } else {
    for (const c of heldOutRows) {
      lines.push(`- ${c.cardKey} (${c.episodeDate}) | gt=${c.groundTruthAction ?? 'none'} | pred=${c.predictedVerb ?? 'none'} | ${c.outcomeCategory} | ${c.notes}`)
    }
  }

  const relMetrics = m.relatedToTeachingMetrics
  const relRows = report.cases.filter(c => c.splitBucket === 'related_to_teaching')
  lines.push('', '## Related to Teaching Examples (separate group, never counted in strict unseen metrics)')
  if (relMetrics) {
    lines.push(
      `- Total related-to-teaching episodes: ${relMetrics.totalCount}`,
      `- Evaluated by model: ${relMetrics.evaluatedCount}`,
      `- Not reviewed (model failure / quota): ${relMetrics.notReviewedCount}`,
      `- Unreconstructable / excluded: ${relMetrics.unreconstructableCount}`,
      `- Correct accepts: ${relMetrics.correctAccepts}`,
      `- Correct returns: ${relMetrics.correctReturns}`,
      `- Wrong accepts: ${relMetrics.wrongAccepts}`,
      `- Unnecessary returns: ${relMetrics.unnecessaryReturns}`,
      `- Abstentions (needs_owner / gathering): ${relMetrics.abstentions}`,
      `- Missed critical defects: ${relMetrics.missedCriticalDefects}`,
    )
  }
  if (relRows.length === 0) {
    lines.push('- None')
  } else {
    for (const c of relRows) {
      lines.push(`- ${c.cardKey} (${c.episodeDate}) | gt=${c.groundTruthAction ?? 'none'} | pred=${c.predictedVerb ?? 'none'} | ${c.outcomeCategory} | ${c.notes}`)
    }
  }

  lines.push('', '## Missed Critical Defects by Category')
  const defectEntries = Object.entries(m.missedCriticalByCategory)
  if (defectEntries.length === 0) {
    lines.push('- None')
  } else {
    for (const [cat, count] of defectEntries) {
      lines.push(`- ${cat}: ${count}`)
    }
  }

  lines.push('', '## Unreconstructable Cases')
  if (report.unreconstructableCases.length === 0) {
    lines.push('- None')
  } else {
    for (const row of report.unreconstructableCases) {
      lines.push(`- ${row.cardKey} (${row.episodeId}): ${row.reason}`)
    }
  }

  return lines.join('\n') + '\n'
}
