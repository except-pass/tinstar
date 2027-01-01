import { cardDisplayTitle, supplied } from '../../shared/snipText'
import { ownerOnlyCriterion } from '../../shared/ownerReservation'
import type { FindingState, ReviewFinding, ReviewPacket } from '../../shared/reviewPacket'
import type {
  TinsnipsCardAnswer,
  TinsnipsCheck,
  TinsnipsMediaStatus,
  TinsnipsQueueAnswer,
  TinsnipsQueueCard,
  TinsnipsTopicCard,
} from '../../shared/tinsnipsApi'
import type { CheckDetailOverlay, PacketPresentationOverlay } from '../presentation'
import { readOwnerNote } from '../../shared/ownerNote'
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

function recorded(value: string | null | undefined, fallback: string): string {
  return supplied(value) ?? fallback
}

function approvalDestination(value: string | null) {
  return value === 'Done' || value === 'Waiting for Prod Release' ? value : null
}

function mapOwnerNote(value: unknown) {
  const note = readOwnerNote(value)
  return note ? {
    askedFor: note.asked_for,
    got: note.got,
    lookingAt: note.looking_at ?? null,
    notPerfect: note.not_perfect ?? null,
    question: note.question,
    more: note.more,
  } : null
}

function mapQueueCard(card: TinsnipsQueueCard): QueueCard {
  return {
    id: card.card_key,
    cardUrl: card.card_url,
    readReason: card.read_status === 'found' ? null : card.remaining_question,
    area: card.area,
    title: card.card_title,
    preparedTitle: card.prepared_title ?? null,
    ownerNote: card.verdict_currency === 'current' ? mapOwnerNote(card.owner_note) : null,
    fallbackLine: (card as { fallback_line?: string | null }).fallback_line ?? null,
    group: card.bucket,
    evidenceRequested: card.skip_path === 'more_evidence',
    held: Boolean(card.hold),
    skipId: card.skip_id,
    commentMarks: card.comment_marks,
    destination: approvalDestination(card.destination),
    batchEligible: card.eligible && !card.hold && Boolean(approvalDestination(card.destination)),
    poster: card.poster_url ?? null,
    reviewCycleId: card.review_cycle_id,
    packetVersion: card.packet_version,
    textVersion: card.text_version,
    snipVersion: card.snip_version,
    resultVersion: card.result_version,
    verdictAt: card.verdict_at ?? null,
    ownerQuestion: card.owner_question ?? null,
    ownerReserved: card.owner_reserved,
    hasRemarks: card.has_remarks,
    liveActionAllowed: card.live_action_allowed !== false,
    topic: card.topic ?? null,
    topicName: (card as { topic_label?: string | null }).topic_label ?? card.topic ?? null,
    ...(supplied((card as { line?: string | null }).line) ? { line: supplied((card as { line?: string | null }).line)! } : {}),
    hasClip: (card as { snip_state?: string }).snip_state === 'fallback'
      ? false
      : (card as { has_clip?: boolean }).has_clip ?? (card.media_status === 'available' || Boolean(card.prepared_title) || (card as { snip_state?: string }).snip_state === 'ready'),
    snipReadyAt: card.snip_ready_at,
    snipStep: card.snip_step,
    snipState: ((card as { snip_state?: 'preparing' | 'ready' | 'fallback' | null }).snip_state ?? null),
    ...(card.short_reading ? { shortReading: true } : {}),
  }
}

function mapTopicCard(card: TinsnipsTopicCard) {
  return {
    id: card.card_key,
    title: card.title,
    line: cardDisplayTitle({ line: card.line, title: card.title }),
    destination: card.destination,
    cardUrl: card.card_url,
    liveActionAllowed: card.live_action_allowed !== false,
    reviewCycleId: card.review_cycle_id,
    packetVersion: card.packet_version,
    textVersion: card.text_version,
    snipVersion: card.snip_version,
    resultVersion: card.result_version,
    commentMarks: card.comment_marks,
    verdictAt: card.verdict_at ?? null,
    ownerQuestion: card.owner_question ?? null,
  }
}

export function mapQueueAnswer(answer: TinsnipsQueueAnswer): QueueAnswer {
  const cards = answer.cards.map(card => ({
    ...mapQueueCard(card),
    metadata: card.queue_meta || card.source_last_edited
      ? { ...card.queue_meta, touched: card.source_last_edited } : undefined,
  }))
  const topics = (answer.topics ?? []).map(group => ({ name: group.name, cards: group.cards.map(mapTopicCard), reading: group.reading }))
  const topicLines = new Map<string, string>()
  for (const group of topics) {
    for (const card of group.cards) topicLines.set(card.id, card.line)
  }
  for (const card of cards) {
    const line = topicLines.get(card.id)
    if (line) card.line = line
  }
  // Failed reads can lack card metadata. Reuse the queue's Jira browse path only
  // when all recorded links point to one board, so keys never cross sites.
  const paths = new Set<string>()
  for (const card of cards) {
    const suffix = '/browse/' + encodeURIComponent(card.id)
    if (card.cardUrl?.endsWith(suffix)) paths.add(card.cardUrl.slice(0, -suffix.length))
  }
  if (answer.scope === 'live' && paths.size === 1) {
    const [base] = paths
    for (const card of cards) {
      card.cardUrl ??= base + '/browse/' + encodeURIComponent(card.id)
    }
  }
  return {
    reviewerId: answer.reviewer_id,
    manualSnips: answer.manual_snips,
    pendingRemakes: answer.pending_remakes?.map(row => ({
      id: row.card_key, requestId: row.request_id, snipReadyAt: row.snip_ready_at, snipStep: row.snip_step,
    })),
    snapshotId: answer.snapshot_id,
    takenAt: answer.taken_at,
    complete: answer.coverage.complete,
    sample: answer.scope === 'isolated',
    liveActionsEnabled: answer.live_actions_enabled,
    liveActionsNotice: answer.live_actions_notice,
    coverageReason: answer.coverage.complete ? null : answer.coverage.reason,
    ageMs: answer.age_ms,
    refreshing: answer.refreshing,
    topicsReading: answer.topics_reading,
    topicUnread: (answer.topic_unread ?? []).map(card => ({ id: card.card_key, title: card.title })),
    counts: {
      waiting: answer.counts.waiting,
      needs: answer.counts.needs_input,
      recommended: answer.counts.recommended,
      gathering: answer.counts.gathering,
    },
    cards,
    topics,
  }
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']

function plainDay(day: string | null): string | null {
  const [year, month, date] = (day ?? '').split('-').map(Number)
  return year && date && MONTHS[month! - 1] ? `${date} ${MONTHS[month! - 1]} ${year}` : null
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
  if (answer.bucket === 'skipped') return { text: 'Skipped for now', tone: 'gold' }
  if (answer.bucket === 'recommended' && !answer.hold) {
    return { text: 'Recommend approval', tone: 'mint' }
  }
  if (answer.bucket === 'gathering') return { text: 'Still gathering evidence', tone: 'gold' }
  return { text: 'Needs your input', tone: 'gold' }
}

const labels: Record<FindingState, string> = {
  pass: 'Verified', fail: 'Failed', missing: 'Missing proof', not_generated: 'Not generated',
  inaccessible: 'Cannot be opened', stale: 'Stale', blocked: 'Blocked',
  substitute: 'Substitute evidence', waived: 'Waived', unknown: 'Not checked',
}

function criterionFromDetail(
  packet: ReviewPacket,
  answer: TinsnipsCardAnswer,
  criterionId: string,
  expected: string,
  detail: CheckDetailOverlay | undefined,
): CriterionView {
  const worker = (answer.worker_findings ?? packet.findings).find(item => item.criterion_id === criterionId && item.basis === 'reported')
  const inspector = answer.verdict_currency === 'current' ? findingFor(packet, criterionId, 'independent') : undefined
  const evidence = worker?.evidence_ids.map(id => packet.evidence.find(item => item.evidence_id === id)).find(Boolean)
  const citing = answer.chapters.find((item) => item.current && item.criterion_ids.includes(criterionId))
  const state = sourceStateFor(packet, worker ?? inspector)
  return {
    id: criterionId,
    expected,
    workerReport: supplied(worker?.note) ?? supplied(detail?.worker_observation) ?? supplied(evidence?.observation) ?? '',
    independentResult: supplied(inspector?.note) ?? '',
    statusLabel: !inspector && worker?.state === 'pass' ? 'Reported pass' : labels[(inspector ?? worker)?.state ?? 'unknown'],
    gap: !inspector && worker?.state === 'pass' ? 'Not checked independently.' :
      supplied(detail?.gap) ?? ((inspector ?? worker)?.state === 'pass' ? null : supplied((inspector ?? worker)?.note) ?? 'Proof is missing.'),
    sourceLabel: supplied(detail?.source_label) ?? evidence?.source.kind ?? '',
    sourceUrl: detail ? detail.source_url : evidence?.source.url ?? evidence?.media[0]?.url ?? null,
    sourceState: state,
    sourceUnavailableReason:
      supplied(detail?.source_unavailable_reason) ??
      (evidence?.access.status === 'inaccessible' ? evidence.access.reason : state === 'available' ? null : 'This source is not available.'),
    citedTimeS: detail?.cited_time_s ?? citing?.original_start_s ?? null,
    proof: proofOf(answer.checks?.find(item => item.criterion_id === criterionId)),
  }
}

const proofOf = (check: TinsnipsCheck | undefined) =>
  (check?.links ?? []).map(link => ({ label: link.label, url: link.url, unavailableReason: null }))

/** A requirement that is not in the card's own list, so there is no worker report for it. */
function foundCheck(check: TinsnipsCheck, index: number): CriterionView {
  return {
    id: `Found ${index + 1}`,
    expected: supplied(check.expected) ?? 'A requirement that Inspector found in the card.',
    workerReport: '',
    independentResult: supplied(check.note?.replace(/\s*\|\s*proof:\s*/i, ' Proof: ')) ?? '',
    statusLabel: check.state === 'pass' && !check.confirmed ? 'Seen by Inspector, not confirmed'
      : check.state === 'unknown' ? 'Not proven yet' : labels[check.state],
    gap: supplied(check.gap),
    sourceLabel: '',
    sourceUrl: null,
    sourceState: 'available',
    sourceUnavailableReason: null,
    citedTimeS: null,
    proof: proofOf(check),
  }
}

export function mapCardAnswer(answer: TinsnipsCardAnswer): CardAnswer {
  const packet = answer.packet
  const presentation: PacketPresentationOverlay | null = answer.presentation
  const context = presentation?.context
  const media = ['video/', 'image/'].map(prefix =>
    answer.media.find(item => item.current && item.access === 'available' && item.mime_type.startsWith(prefix)),
  ).find(Boolean) ?? answer.media.find(item => /^(video|image)\//.test(item.mime_type))
  // A failed or outdated clip must not hide a current attachment or supply obsolete timings.
  const chapters = media?.current && media.access === 'available'
    ? answer.chapters.filter(item => item.current && !item.fallback_reason)
    : answer.chapters
  const chapter = chapters.find(item => item.current && item.media_url)
    ?? chapters.find(item => item.current && item.original_url)
    ?? chapters[0]
  const rec = recommendationLabel(answer)
  const independent = packet.findings.filter((finding) => finding.basis === 'independent')
  const verdict = answer.verdict_currency === 'current' ? answer.verdict : null
  const reason = supplied(typeof verdict?.short_reason === 'string' ? verdict.short_reason : null)
    ?? supplied(verdict?.recommendation.intent)
  const next = (verdict?.exception_record as { proposed_next_action?: unknown } | undefined)?.proposed_next_action
  // The step is for the worker. It does not apply when the owner decides on a card with a named gap.
  const nextStep = typeof next === 'string' && !answer.open_text ? supplied(next) : null
  const nonBlockingGap = Array.isArray(verdict?.limits_named_by_reviewer)
    ? verdict.limits_named_by_reviewer.flatMap(item => Array.isArray(item?.sentences) ? item.sentences : []).join(' ') : null
  const preparedClip = chapter?.chapter_id === 'prepared'
  const originalMedia = preparedClip ? undefined : answer.media.find(item => item.media_url === chapter?.original_url) ?? media
  const beforeOriginal = chapter?.current && originalMedia && chapter.before_media_ids?.includes(originalMedia.media_id)
  const originalPicture = originalMedia?.mime_type.startsWith('image/')
  const originalVideo = originalMedia?.mime_type.startsWith('video/')
  const sourceState = mediaState(
    chapter?.fallback_reason === 'access_denied' ? 'inaccessible'
      : chapter?.fallback_reason === 'stale_build' || (originalMedia?.current === false && !beforeOriginal) ? 'stale'
      : chapter?.current === false && !chapter.original_url ? 'missing' : 'available',
    originalMedia?.access,
  )

  const criteria: CriterionView[] = packet.plan.filter(item => item.criterion_id !== 'no-criteria' && item.source_kind !== 'inspector_found').map((criterion) =>
    criterionFromDetail(
      packet,
      answer,
      criterion.criterion_id,
      criterion.outcome.expect,
      context?.check_details[criterion.criterion_id],
    ),
  )
  const listed = criteria.length
  criteria.push(...(answer.checks ?? []).filter(item => !item.on_card).map(foundCheck))

  const placedCurrent = answer.verdict_currency === 'current'
    && Boolean((verdict as { placement?: { place?: unknown } } | null)?.placement?.place)
  const independentCurrent = placedCurrent || (Boolean(verdict) && independent.length > 0)
  // A hold or missing evidence comes before the question.
  const decision = answer.hold || !verdict || verdict.recommendation.action === 'gathering' ? null : answer.decision
  const asked = decision?.answerable ? decision : null
  const question = supplied(answer.hold?.text) ?? (asked?.to_fix ? null : supplied(asked?.question))
  // A reported finding can still be the Inspector's assessment of a claim.
  // Only attribute a worker's own comment to the tester.
  const submission = packet.evidence.find(item => item.evidence_id === packet.submission_evidence_id &&
    item.source.kind === 'jira_comment' && item.basis === 'reported' && item.role === 'worker' &&
    !item.reported_by.startsWith('inspector:') && item.access.status === 'available')
  const workerText = supplied(submission?.observation
    ?.replace(/^\s*Submit for Review via [^\r\n]*/im, '')
    .replace(/^[ \t]*(?:Reason|Evidence):[ \t]*/gim, ''))
  const testerSaw = workerText !== reason && workerText !== question ? workerText : null
  const requestNote = answer.evidence_requests
    .filter(item => item.state !== 'answered' && item.review_cycle_id === packet.review_cycle_id)
    .sort((a, b) => b.requested_at.localeCompare(a.requested_at))
    .map(item => item.state === 'blocked' ? `${item.text} · Blocked · ${item.result?.blocker}` : item.text)
    .join(' · ') || null
  const clipSrc = sourceState === 'available' && chapter?.current ? chapter.media_url : null
  const originalSrc = sourceState === 'available'
    ? (clipSrc ? chapter?.original_url ?? (preparedClip ? null : media?.media_url) : media?.media_url ?? chapter?.original_url) ?? null
    : null
  const workItem = context?.work_item
  const parentAssigned = Boolean(workItem && workItem.key !== 'not-recorded' && workItem.label !== 'Not recorded')

  const chapterNotes = [...new Set((answer.chapter_notes ?? []).map(supplied).filter((note): note is string => Boolean(note)))]
  const observationText = independentCurrent ? reason : testerSaw
  const detail: CardDetail = {
    clipSha256: answer.clip_sha256,
    id: packet.card_key,
    topicName: (answer as { topic_label?: string | null }).topic_label ?? null,
    line: supplied((answer as { review_line?: string | null }).review_line ??
      verdict?.line),
    gathering: answer.bucket === 'gathering',
    fromCard: supplied(context?.from_card),
    area: answer.area ?? recorded(context?.area, 'Not recorded'),
    title: packet.card_title,
    preparedTitle: answer.prepared_title ?? null,
    fallbackLine: (answer as { fallback_line?: string | null }).fallback_line ?? null,
    readAt: answer.read_at ?? null,
    destination: approvalDestination(answer.destination),
    hold: answer.hold?.text ?? null,
    batchEligible: answer.eligible,
    workItem: parentAssigned && workItem
      ? { label: workItem.label, url: workItem.url, unavailableReason: workItem.url ? null : 'No parent link is recorded.' }
      : null,
    cardLink: {
      label: packet.card_key,
      url: context?.card_url ?? null,
      unavailableReason: null,
    },
    related: (context?.related_work ?? []).map((item) => ({
      label: item.label,
      url: item.url,
      unavailableReason: item.url ? null : item.relationship,
    })),
    problem: context?.problem === question || context?.problem === packet.recommendation.remaining_question ? 'Not recorded' : recorded(context?.problem, 'Not recorded'),
    askedFor: recorded(context?.original_design_intent, 'Not recorded'),
    ownerNote: answer.verdict_currency === 'current' ? mapOwnerNote(answer.owner_note ?? verdict) : null,
    recordings: answer.media.filter(item => item.current && item.access === 'available' && item.mime_type.startsWith('video/'))
      .map(item => ({ src: item.media_url, label: item.filename })),
    pictures: answer.media.filter(item => item.current && item.access === 'available' && item.mime_type.startsWith('image/'))
      .map(item => ({ src: item.media_url, label: item.filename })),
    media: {
      kind: clipSrc ? 'video' : !originalSrc ? 'none' : originalPicture ? 'image' : originalVideo ? 'video' : 'none',
      originalSrc,
      clipSrc,
      label: !originalSrc && !clipSrc ? 'No media' : chapter?.original_url && !originalPicture ? 'Full recording · Original audio' : preparedClip ? (chapter?.title ?? 'Evidence') : media?.filename ?? chapter?.title ?? 'Evidence',
      caption: supplied(preparedClip ? chapter?.decisive_moment : chapter?.decisive_moment ?? media?.access_reason),
      sourceState,
      sourceNote: supplied(originalMedia?.access_reason),
      chapterUnavailable: !chapter && (!!answer.chapter_unavailable_reason || chapters.length < answer.chapters.length),
    },
    chapterNotes,
    chapters: chapters.map((item) => ({
      id: item.chapter_id,
      originalSrc: item.current ? item.original_url : null,
      stills: (item.source_media_ids ?? [item.source_media_id]).flatMap(id => {
        const picture = answer.media.find(source => source.current && source.access === 'available' && source.mime_type.startsWith('image/')
          && (id ? source.media_id === id : source.media_url === item.original_url))
        return picture ? [{ src: picture.media_url, label: picture.filename }] : []
      }),
      clipSrc: item.current ? item.media_url : null,
      narrated: item.voice_available,
      // Older Inspector renders already have their captions in the pixels.
      cleanMedia: item.clean_media ?? (item.media_id?.startsWith('clip-') ? false : undefined),
      poster: item.poster_url ?? null,
      fallbackText: item.fallback_reason === 'missing_media' ? null : supplied(item.fallback_text)
        ?? (item.fallback_reason === 'render_failed' ? 'Clip generation failed.' : null),
      originalOffsetS: item.original_offset_s ?? item.start_s,
      originalEndS: item.original_end_s ?? null,
      durationS: item.duration_s,
      decisiveMoment: supplied(item.decisive_moment),
      title: supplied(item.title) ?? 'Chapter',
      startS: item.start_s,
      originalStartS: item.original_start_s,
      criterionIds: item.criterion_ids.filter(id => id !== 'no-criteria'),
      captions: item.captions.map((caption) => ({ startS: caption.start_s, endS: caption.end_s, text: caption.text })),
      narrationCues: item.narration_cues.map((cue) => ({ startS: cue.start_s, endS: cue.end_s, text: cue.text })),
      silentStretches: item.silent_stretches.map((stretch) => ({
        startS: stretch.start_s,
        endS: stretch.end_s,
        reason: stretch.reason,
      })),
      blocks: presentation?.chapters.find(block => block.chapter_id === item.chapter_id)?.blocks
        .filter(block => block.format !== 'evidence_summary') ?? [],
    })),
    finding: {
      form: independentCurrent ? 'recommend' : 'unverified',
      recommendation: independentCurrent ? rec.text : 'Unverified',
      tone: independentCurrent ? rec.tone : 'gold',
      observation: observationText ?? '',
      unverifiedNote: independentCurrent ? null : answer.verdict_currency === 'stale'
        ? supplied(answer.verdict_stale_reason) ?? 'Checked before the card changed.'
        : reason ?? 'Not checked yet.',
      remainingQuestion: question,
      reservedQuestion: ownerOnlyCriterion(verdict, packet.plan, asked) ? question : null,
      toFix: supplied(asked?.to_fix),
      questionDetails: asked?.details ?? [],
      whatWasDone: asked?.what_was_done ?? null,
      approved: asked?.approved ? { text: asked.approved.text, day: plainDay(asked.approved.day) } : null,
      openPoints: asked?.open_points ?? [],
      questionIncomplete: decision?.answerable === false,
      nextStep: nextStep !== reason ? nextStep : null,
      testGap: nonBlockingGap === observationText ? null : supplied(nonBlockingGap),
      requestNote,
    },
    reviewRun: {
      state: answer.review_run.state,
      message: supplied(answer.review_run.message),
    },
    voiceNotice: supplied(answer.voice_notice),
    criteriaIntro: !listed && criteria.length ? 'The card has no list of checks. Inspector found these requirements in its text.'
      : independentCurrent
      ? 'Each check lists the reported evidence and the independent result where available.'
      : answer.verdict_currency === 'stale' ? 'Only the worker’s reports are shown until the next check.'
      : 'These are the tester’s results. Inspector hasn’t independently verified them.',
    criteria,
    background: [...new Set([
      supplied(context?.broader_objective),
      context?.background !== context?.from_card ? supplied(context?.background) : null,
      supplied(packet.build.revision) ? `Build ${packet.build.revision}` : null,
    ].filter((line): line is string => Boolean(line)))],
    history: (context?.sources_history ?? []).map(entry => ({
      id: entry.entry_id,
      title: [supplied(entry.title), entry.superseded && 'Superseded', entry.inferred && 'Inferred'].filter(Boolean).join(' · '),
      description: supplied(entry.description) ?? '',
      links: entry.links.map(link => ({ label: link.label, url: link.url, unavailableReason: link.unavailable_reason })),
    })).filter(entry => entry.title || entry.description || entry.links.length),
    sources: (context?.takeaway_primary_links ?? []).map((item) => ({
      label: item.label,
      url: item.url,
      unavailableReason: item.unavailable_reason ?? (item.url ? null : 'No source URL is recorded.'),
    })),
    sourceLine: [context?.date_label, packet.build.revision, answer.record_label].map(supplied).filter(Boolean).join(' · '),
    packetVersion: packet.packet_version,
    stale: answer.verdict_currency === 'stale',
    textVersion: answer.text_version,
    snipVersion: answer.snip_version,
    resultVersion: answer.result_version,
    commentMarks: answer.comment_marks ?? packet.comment_marks,
    liveActionsNotice: answer.live_actions_notice,
    revision: JSON.stringify([packet.review_cycle_id, packet.packet_version, answer.text_version, answer.result_version, answer.verdict?.logged_at, answer.verdict_currency, answer.verdict_stale_reason, chapters.map(item => item.media_revision)]),
    verdictAt: answer.verdict?.logged_at ?? null,
    ownerQuestion: answer.decision?.question ?? null,
    approvalText: answer.approval_text,
    approvalBlocker: answer.approval_blocker,
    reviewCycleId: packet.review_cycle_id,
    snipState: ((answer as { snip_state?: 'preparing' | 'ready' | 'fallback' | null }).snip_state ?? null),
    secondLookRemark: answer.verdict_currency === 'current' ? answer.second_look_remark ?? null : null,
    shortReading: answer.verdict_currency === 'current' && Boolean(answer.short_reading),
  }

  return {
    snapshotId: answer.snapshot_id,
    sample: answer.record_kind === 'isolated',
    liveActionsEnabled: answer.live_actions_enabled,
    card: detail,
  }
}
