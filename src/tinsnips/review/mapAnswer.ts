import type { ReviewFinding, ReviewPacket } from '../../shared/reviewPacket'
import type {
  TinsnipsCardAnswer,
  TinsnipsMediaStatus,
  TinsnipsQueueAnswer,
  TinsnipsQueueCard,
} from '../../shared/tinsnipsApi'
import type {
  CardAnswer,
  CardDetail,
  CriterionView,
  QueueAnswer,
  QueueCard,
  SourceState,
} from './types'

function mediaState(status: TinsnipsMediaStatus | undefined, access?: 'available' | 'inaccessible'): SourceState {
  if (status === 'missing' || status === 'failed') return 'missing'
  if (status === 'stale') return 'stale'
  if (status === 'inaccessible' || access === 'inaccessible') return 'closed'
  return 'available'
}

function destinationOf(card: TinsnipsQueueCard): string | null {
  return card.destination
}

export function mapQueueCard(card: TinsnipsQueueCard): QueueCard {
  return {
    id: card.card_key,
    area: card.record_label ?? (card.record_kind === 'isolated' ? 'Isolated review record' : 'Review'),
    title: card.card_title,
    group: card.bucket,
    held: Boolean(card.hold) || card.skip_path === 'later',
    destination: destinationOf(card),
    batchEligible: card.eligible,
    hasPlayableMedia: card.media_status === 'available',
    thumbLabel: card.card_key,
    packetVersion: card.packet_version,
    reviewCycleId: card.review_cycle_id,
  }
}

export function mapQueueAnswer(answer: TinsnipsQueueAnswer, sample: boolean): QueueAnswer {
  return {
    snapshotId: answer.snapshot_id,
    sample: sample || answer.scope === 'isolated',
    liveActionsEnabled: answer.live_actions_enabled,
    liveActionsNotice: answer.live_actions_notice,
    counts: {
      needs: answer.counts.needs_input,
      recommended: answer.counts.recommended,
      gathering: answer.counts.gathering,
    },
    cards: answer.cards.map(mapQueueCard),
  }
}

function findingFor(packet: ReviewPacket, criterionId: string, basis: ReviewFinding['basis']): ReviewFinding | undefined {
  return packet.findings.find((finding) => finding.criterion_id === criterionId && finding.basis === basis)
}

function sourceStateFor(packet: ReviewPacket, finding: ReviewFinding | undefined): SourceState {
  if (!finding) return 'missing'
  if (finding.state === 'missing' || finding.state === 'not_generated') return 'missing'
  if (finding.state === 'stale') return 'stale'
  if (finding.state === 'inaccessible') return 'closed'
  const evidence = packet.evidence.find((item) => finding.evidence_ids.includes(item.evidence_id))
  if (evidence?.access.status === 'inaccessible') return 'closed'
  return 'available'
}

function recommendationLabel(answer: TinsnipsCardAnswer): { text: string; tone: 'mint' | 'gold' } {
  const action = answer.verdict?.recommendation.action ?? answer.packet.recommendation.action
  if (action === 'accept' && answer.verdict_currency === 'current' && answer.packet.recommendation.eligible) {
    return { text: 'Recommend approval', tone: 'mint' }
  }
  if (action === 'gathering') return { text: 'Still gathering evidence', tone: 'gold' }
  return { text: 'Needs your input', tone: 'gold' }
}

export function mapCardAnswer(answer: TinsnipsCardAnswer, sample: boolean): CardAnswer {
  const packet = answer.packet
  const design = packet.design_context?.original
  const chapter = answer.chapters[0]
  const media = answer.media[0]
  const rec = recommendationLabel(answer)
  const independent = packet.findings.filter((finding) => finding.basis === 'independent')
  const reported = packet.findings.filter((finding) => finding.basis === 'reported')
  const observation =
    answer.verdict?.recommendation.intent ??
    independent[0]?.note ??
    packet.recommendation.intent
  const nonBlockingGap =
    packet.recommendation.eligible
      ? packet.findings.find((finding) => finding.state !== 'pass')?.note ?? null
      : null
  const sourceState = mediaState(
    media?.access === 'inaccessible' ? 'inaccessible' : chapter?.fallback_reason === 'stale_build' ? 'stale' : chapter?.current === false ? 'missing' : 'available',
    media?.access,
  )

  const criteria: CriterionView[] = packet.plan.map((criterion) => {
    const worker = findingFor(packet, criterion.criterion_id, 'reported')
    const inspector = findingFor(packet, criterion.criterion_id, 'independent')
    const evidence = packet.evidence.find((item) => item.criterion_ids.includes(criterion.criterion_id))
    const state = sourceStateFor(packet, inspector ?? worker)
    return {
      id: criterion.criterion_id,
      expected: criterion.outcome.expect,
      workerReport: worker?.note || evidence?.observation || 'No worker report is recorded.',
      independentResult: inspector?.note || (answer.verdict_currency === 'missing' ? 'Not checked independently' : 'No independent result is recorded.'),
      statusLabel: (inspector ?? worker)?.state ?? 'unknown',
      gap: (inspector ?? worker)?.state === 'pass' ? null : (inspector ?? worker)?.note ?? 'Proof is missing.',
      sourceLabel: evidence?.source.kind ?? 'Source',
      sourceUrl: evidence?.source.url ?? evidence?.media[0]?.url ?? null,
      sourceState: state,
      sourceUnavailableReason:
        evidence?.access.status === 'inaccessible' ? evidence.access.reason : state === 'available' ? null : 'This source is not available.',
      citedTimeS:
        answer.chapters.find((item) => item.criterion_ids.includes(criterion.criterion_id))?.original_start_s ??
        null,
    }
  })

  const independentCurrent = answer.verdict_currency === 'current' && independent.length > 0
  const testerSaw = reported.map((finding) => finding.note).filter(Boolean).join(' ') || packet.recommendation.intent
  const requestNote =
    answer.evidence_requests.find((item) => item.text)?.text ??
    (answer.skip_path === 'more_evidence' || answer.skip_path === 'request_changes' ? packet.recommendation.remaining_question : null)
  const originalSrc = sourceState === 'available' ? chapter?.original_url ?? media?.media_url ?? null : null
  const clipSrc = sourceState === 'available' ? chapter?.media_url ?? null : null

  const detail: CardDetail = {
    id: packet.card_key,
    area: answer.record_label ?? (answer.record_kind === 'isolated' ? 'Isolated review record' : 'Review'),
    title: packet.card_title,
    revision: packet.packet_version,
    destination: packet.recommendation.destination,
    group: packet.recommendation.eligible && answer.verdict_currency === 'current' ? 'recommended' : packet.recommendation.action === 'gathering' ? 'gathering' : 'needs_input',
    batchEligible: packet.recommendation.eligible && answer.verdict_currency === 'current',
    workItem: design?.epic?.title
      ? { label: design.epic.title, url: design.epic.url, unavailableReason: design.epic.url ? null : 'No parent link is recorded.' }
      : null,
    cardLink: { label: packet.card_key, url: null, unavailableReason: 'Open the card from Tin Star if a live link is available.' },
    related: packet.related_cards.map((item) => ({
      label: item.key,
      url: null,
      unavailableReason: item.reason,
    })),
    problem: design?.problem ?? reported[0]?.note ?? packet.recommendation.blockers[0] ?? packet.card_title,
    askedFor: design?.original_design_intent ?? packet.plan[0]?.outcome.expect ?? packet.recommendation.intent,
    media: {
      kind: media?.mime_type.startsWith('image/') ? 'image' : (originalSrc || clipSrc) && sourceState === 'available' ? 'video' : 'none',
      src: originalSrc ?? clipSrc,
      originalSrc,
      clipSrc,
      poster: null,
      label: originalSrc ? 'Full recording · Original audio' : media?.filename ?? chapter?.title ?? 'Evidence',
      caption: chapter?.decisive_moment ?? media?.access_reason ?? null,
      sourceState,
      sourceNote: media?.access_reason ?? chapter?.fallback_reason ?? null,
    },
    chapters: answer.chapters.map((item) => ({
      id: item.chapter_id,
      title: item.title,
      startS: item.start_s,
      originalStartS: item.original_start_s,
      criterionIds: item.criterion_ids,
      captions: item.captions.map((caption) => ({ startS: caption.start_s, endS: caption.end_s, text: caption.text })),
      narrationCues: item.narration_cues.map((cue) => ({ startS: cue.start_s, endS: cue.end_s, text: cue.text })),
      silentStretches: item.silent_stretches.map((stretch) => ({
        startS: stretch.start_s,
        endS: stretch.end_s,
        reason: stretch.reason,
      })),
    })),
    finding: {
      form: independentCurrent ? 'recommend' : 'unverified',
      recommendation: independentCurrent ? rec.text : 'Unverified',
      tone: independentCurrent ? rec.tone : 'gold',
      observation: independentCurrent ? observation : testerSaw,
      testerSaw: independentCurrent ? null : testerSaw,
      unverifiedNote: independentCurrent
        ? null
        : 'Inspector has not independently verified this card.',
      remainingQuestion: packet.recommendation.remaining_question,
      nextStep: chapter?.proposed_action ?? packet.recommendation.intent,
      testGap: nonBlockingGap,
      requestNote,
    },
    reviewRun: {
      state: answer.review_run.state,
      message: answer.review_run.message,
    },
    voiceNotice: answer.voice_notice,
    criteriaIntro:
      answer.verdict_currency === 'current'
        ? 'Worker reports and independent results are listed separately for each check.'
        : 'Independent review is missing or stale. Missing proof is shown as recorded.',
    criteria,
    background: [
      design?.broader_objective,
      design?.background,
      packet.build.revision ? `Build ${packet.build.revision}` : null,
    ].filter((line): line is string => Boolean(line)),
    sources: packet.evidence.map((item) => ({
      label: item.evidence_id,
      url: item.source.url,
      unavailableReason: item.access.status === 'inaccessible' ? item.access.reason : item.source.url ? null : 'No source URL is recorded.',
    })),
    sourceLine: [packet.build.kind, packet.build.revision, answer.record_label].filter(Boolean).join(' · '),
    packetVersion: packet.packet_version,
    reviewCycleId: packet.review_cycle_id,
  }

  return {
    snapshotId: answer.snapshot_id,
    sample: sample || answer.record_kind === 'isolated',
    liveActionsEnabled: answer.live_actions_enabled,
    card: detail,
  }
}
