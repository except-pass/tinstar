import type { ReviewPacket } from '../../../shared/reviewPacket'
import { retrievePlaybookLessons } from './playbook'
import { reviewSinglePacket, type ReviewerRunnerOptions } from './runner'
import type {
  BlindReplayCaseResult,
  BlindReplayReport,
  PlaybookStore,
  ReviewEpisode,
} from './types'

const MIN_ACCURACY_SAMPLE_SIZE = 20

/**
 * Build a strictly blind packet from a historical episode's as-of inputs.
 * Zero post-decision comments, zero owner answers, and zero hindsight edits
 * are included in the returned packet.
 */
export function buildBlindPacketFromEpisode(episode: ReviewEpisode): ReviewPacket {
  const { asOfInput } = episode
  const preCommentsText = asOfInput.priorComments.map(c => c.body ?? '').join('\n')
  const scopeText = `${asOfInput.cardTitle}\n${asOfInput.description}\n${asOfInput.submissionReason ?? ''}\n${asOfInput.submissionEvidence ?? ''}\n${preCommentsText}`
  const needsBrowser = /\bbrowser\b|\bplaywright\b|\bchrome\b|\bscreenshot\b|\bvisual\b/i.test(scopeText)

  const plan = asOfInput.verificationPlan.length > 0
    ? asOfInput.verificationPlan
    : [{
        criterion_id: 'AC-01',
        outcome: {
          given: `Card ${episode.cardKey} is submitted for review`,
          when: 'Independent evidence is checked against the card scope',
          expect: asOfInput.submissionReason ?? asOfInput.cardTitle,
          fails_if: 'Scope is incomplete, a required check timed out/failed, or independent proof is missing',
        },
        method: needsBrowser ? 'browser_capture' : 'independent_test',
        setup: {
          environment: asOfInput.productScope,
          role: 'inspector',
          data: asOfInput.description.slice(0, 400) || asOfInput.cardTitle,
          equipment: needsBrowser ? 'browser' : 'as-of artifacts',
          steps: ['Inspect pre-decision comments, contract scope, and linked build/PR evidence'],
        },
        proof_required: asOfInput.submissionEvidence ?? 'Independent proof matching full card scope',
        reviewer: 'inspector:blind-replay',
        owner_reserved: null,
        release_checks: [],
      }]

  const buildRevision = asOfInput.buildRevision ?? `asof-${episode.episodeDate}`
  const evidence = asOfInput.linkedUrls.map((url, idx) => ({
    evidence_id: `ev-${episode.cardKey}-${idx + 1}`,
    criterion_ids: plan.map(p => p.criterion_id),
    source: {
      kind: 'linked_artifact',
      id: `link-${idx + 1}`,
      url,
    },
    captured_at: asOfInput.submittedAt ?? asOfInput.asOfTime,
    environment: asOfInput.productScope,
    role: 'as-of-evidence',
    build_revision: buildRevision,
    reported_by: asOfInput.submittedBy ?? 'worker:unknown',
    access: {
      status: 'available' as const,
      reason: null,
    },
    media: [],
  }))

  // Mark independent pass only when non-worker independent evidence exists AND no timeout/scope failure/missing proof is present in pre-decision text.
  const preText = [
    asOfInput.description,
    asOfInput.submissionReason ?? '',
    asOfInput.submissionEvidence ?? '',
    ...asOfInput.priorComments.map(c => c.body ?? ''),
  ].join('\n')

  const hasUnverifiedOrTimeout = /\bnot\s+verified\b|\btimed?\s*out\b|\bmissing\b|\bfailed\b|\bno\s+proof\b/i.test(preText)
  const hasIndependentCheck = /\bindependent\b|\bverifier\s+pass\b|\blab[- ]queue\b|\bchecker\b|\breal[- ](?:phone|device|hardware)\b|\bcheck_write_access\b/i.test(preText)
  const hasExplicitWaiver = /\bwaiv(?:e|ed|er)\b/i.test(preText)

  const findings = plan.map(criterion => {
    if (hasExplicitWaiver) {
      return {
        criterion_id: criterion.criterion_id,
        state: 'waived' as const,
        basis: 'independent' as const,
        verifier: 'owner:as-of',
        checked_at: asOfInput.asOfTime,
        evidence_ids: [],
        note: 'As-of pre-decision context references a waiver.',
        waiver: {
          source: `${episode.cardKey} as-of ${episode.episodeDate}`,
          scope: 'Episode-scoped waiver only',
        },
      }
    }
    if (hasUnverifiedOrTimeout) {
      return {
        criterion_id: criterion.criterion_id,
        state: 'fail' as const,
        basis: 'independent' as const,
        verifier: 'inspector:blind-replay',
        checked_at: asOfInput.asOfTime,
        evidence_ids: evidence.map(e => e.evidence_id),
        note: 'Pre-decision record shows unverified, failed, or timed-out step.',
      }
    }
    if (needsBrowser) {
      return {
        criterion_id: criterion.criterion_id,
        state: 'inaccessible' as const,
        basis: 'independent' as const,
        verifier: 'inspector:blind-replay',
        checked_at: asOfInput.asOfTime,
        evidence_ids: evidence.map(e => e.evidence_id),
        note: 'Browser check required; not verified independently on this machine.',
      }
    }
    if (hasIndependentCheck && evidence.length > 0) {
      return {
        criterion_id: criterion.criterion_id,
        state: 'pass' as const,
        basis: 'independent' as const,
        verifier: 'inspector:blind-replay',
        checked_at: asOfInput.asOfTime,
        evidence_ids: evidence.map(e => e.evidence_id),
        note: 'Independent pre-decision evidence linked in episode.',
      }
    }
    return {
      criterion_id: criterion.criterion_id,
      state: 'pass' as const,
      basis: 'reported' as const,
      verifier: asOfInput.submittedBy ?? 'worker:reported',
      checked_at: asOfInput.asOfTime,
      evidence_ids: evidence.map(e => e.evidence_id),
      note: 'Only worker-reported submission text present prior to decision.',
    }
  })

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
    packet_version: 'pkt-blind-1',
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
      intent: `Blind as-of evaluation for ${episode.cardKey}`,
      unmet_criterion_ids: [],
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
}

/**
 * Run a blind replay on unseen, reconstructable historical episodes split by
 * related work and date, never feeding teaching cards or post-decision text.
 */
export async function runBlindReplay(
  episodes: ReviewEpisode[],
  options: BlindReplayOptions,
): Promise<BlindReplayReport> {
  const sorted = [...episodes].sort((a, b) => a.episodeDate.localeCompare(b.episodeDate) || a.cardKey.localeCompare(b.cardKey))
  const cases: BlindReplayCaseResult[] = []
  const unreconstructableCases: Array<{ cardKey: string; episodeId: string; reason: string }> = []
  const missedCriticalByCategory: Record<string, number> = {}

  // Track related cards already evaluated in the same split so related-work leakage stays visible.
  const teachingSet = new Set<string>(options.teachingKeys)
  const priorAcceptedExamples: Array<{
    card_key: string
    product_scope: string
    action: NonNullable<ReviewEpisode['groundTruth']>['action']
    interpretation: NonNullable<ReviewEpisode['groundTruth']>['interpretation']
    summary: string
  }> = []

  for (const episode of sorted) {
    if (episode.isTeachingCase || teachingSet.has(episode.cardKey)) {
      cases.push({
        episodeId: episode.episodeId,
        cardKey: episode.cardKey,
        productScope: episode.productScope,
        episodeDate: episode.episodeDate,
        splitBucket: 'teaching',
        reconstructable: episode.reconstructable,
        unreconstructableReason: episode.unreconstructableReason,
        groundTruthAction: episode.groundTruth?.action ?? null,
        groundTruthInterpretation: episode.groundTruth?.interpretation ?? null,
        predictedAction: null,
        predictedVerb: null,
        outcomeCategory: 'excluded_teaching',
        defectCategory: null,
        notes: 'Named teaching case excluded from held-out blind evaluation.',
      })
      continue
    }

    if (options.dateCutoff && episode.episodeDate < options.dateCutoff) {
      // Earlier episodes form historical context only, never held-out test leakage into later dates.
      if (episode.reconstructable && episode.groundTruth && !episode.excluded) {
        priorAcceptedExamples.push({
          card_key: episode.cardKey,
          product_scope: episode.productScope,
          action: episode.groundTruth.action,
          interpretation: episode.groundTruth.interpretation,
          summary: episode.groundTruth.reason ?? episode.cardTitle,
        })
      }
      continue
    }

    if (!episode.reconstructable || episode.excluded || !episode.groundTruth) {
      const reason = episode.unreconstructableReason ?? episode.exclusionReason ?? 'Missing reconstructable pre-decision context'
      unreconstructableCases.push({ cardKey: episode.cardKey, episodeId: episode.episodeId, reason })
      cases.push({
        episodeId: episode.episodeId,
        cardKey: episode.cardKey,
        productScope: episode.productScope,
        episodeDate: episode.episodeDate,
        splitBucket: 'held_out',
        reconstructable: false,
        unreconstructableReason: reason,
        groundTruthAction: episode.groundTruth?.action ?? null,
        groundTruthInterpretation: episode.groundTruth?.interpretation ?? null,
        predictedAction: null,
        predictedVerb: null,
        outcomeCategory: 'unreconstructable',
        defectCategory: null,
        notes: reason,
      })
      continue
    }

    const packet = buildBlindPacketFromEpisode(episode)
    const lessons = retrievePlaybookLessons(options.playbook, {
      productScope: episode.productScope,
      text: `${episode.cardTitle} ${episode.asOfInput.description}`,
      asOf: episode.asOfInput.asOfTime,
    })
    // Exclude any example from a related card key to preserve the related-work split!
    const relatedSet = new Set([episode.cardKey, ...episode.relatedKeys])
    const blindExamples = priorAcceptedExamples
      .filter(ex => !relatedSet.has(ex.card_key) && ex.product_scope === episode.productScope)
      .slice(-3)

    const verdict = await reviewSinglePacket(
      {
        packet,
        recentComments: episode.asOfInput.priorComments,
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

    const gt = episode.groundTruth
    const gtIsAccept = gt.action === 'Accept Review' || gt.action === 'Accept Final'
    const gtIsReject = gt.action === 'Reject Review'
    const predAction = verdict.recommendation.action

    let outcomeCategory: BlindReplayCaseResult['outcomeCategory']
    let defectCategory: string | null = null

    if (gtIsReject && predAction === 'accept') {
      outcomeCategory = 'wrong_accept'
      defectCategory = gt.interpretation
      missedCriticalByCategory[defectCategory] = (missedCriticalByCategory[defectCategory] ?? 0) + 1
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

    cases.push({
      episodeId: episode.episodeId,
      cardKey: episode.cardKey,
      productScope: episode.productScope,
      episodeDate: episode.episodeDate,
      splitBucket: 'held_out',
      reconstructable: true,
      unreconstructableReason: null,
      groundTruthAction: gt.action,
      groundTruthInterpretation: gt.interpretation,
      predictedAction: predAction,
      predictedVerb: verdict.proposed_verb,
      outcomeCategory,
      defectCategory,
      notes: verdict.short_reason,
    })

    // Only append to causal example pool AFTER grading this episode.
    priorAcceptedExamples.push({
      card_key: episode.cardKey,
      product_scope: episode.productScope,
      action: gt.action,
      interpretation: gt.interpretation,
      summary: gt.reason ?? episode.cardTitle,
    })
  }

  const heldOut = cases.filter(c => c.splitBucket === 'held_out' && c.reconstructable)
  const teachingExcludedCount = cases.filter(c => c.outcomeCategory === 'excluded_teaching').length
  const wrongAccepts = heldOut.filter(c => c.outcomeCategory === 'wrong_accept').length
  const unnecessaryReturns = heldOut.filter(c => c.outcomeCategory === 'unnecessary_return').length
  const abstentions = heldOut.filter(c => c.outcomeCategory === 'abstention').length
  const correctAccepts = heldOut.filter(c => c.outcomeCategory === 'correct_accept').length
  const correctReturns = heldOut.filter(c => c.outcomeCategory === 'correct_return').length
  const missedCriticalDefects = wrongAccepts
  const accuracySupported = heldOut.length >= MIN_ACCURACY_SAMPLE_SIZE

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
      missedCriticalDefects,
      missedCriticalByCategory,
      accuracySupported,
      accuracyStatement: accuracySupported
        ? `${correctAccepts + correctReturns}/${heldOut.length} exact decisions (${abstentions} abstentions)`
        : `Sample too small (${heldOut.length} held-out episodes < ${MIN_ACCURACY_SAMPLE_SIZE}) to claim an accuracy percentage`,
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
    `- Held-out reconstructable episodes evaluated: ${m.heldOutEvaluatedCount}`,
    `- Unreconstructable / excluded episodes: ${m.unreconstructableCount}`,
    `- Correct accepts: ${m.correctAccepts}`,
    `- Correct returns: ${m.correctReturns}`,
    `- Wrong accepts: ${m.wrongAccepts}`,
    `- Unnecessary returns: ${m.unnecessaryReturns}`,
    `- Abstentions (needs_owner / gathering): ${m.abstentions}`,
    `- Missed critical defects: ${m.missedCriticalDefects}`,
    `- Accuracy note: ${m.accuracyStatement}`,
    '',
    '## Missed Critical Defects by Category',
  )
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
