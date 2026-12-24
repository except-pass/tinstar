import type { PacketPresentationOverlay } from '../tinsnips/presentation'
import { ownerDecision } from './ownerDecision'
import {
  REVIEW_PACKET_SCHEMA,
  rankReviewQueueCard,
  type ReviewFinding,
  type ReviewPacket,
  type ReviewRecommendation,
} from './reviewPacket'
import {
  LIVE_ACTIONS_OFF_MESSAGE,
  TINSNIPS_API_SCHEMA,
  VOICE_UNAVAILABLE_MESSAGE,
  tinsnipsApiFixtureSchema,
  type TinsnipsApiFixture,
  type TinsnipsCardAnswer,
  type TinsnipsChapter,
  type TinsnipsQueueCard,
} from './tinsnipsApi'

const ASSEMBLED = '2026-12-22T15:00:00Z'
const CHECKED = '2026-12-22T14:50:00Z'
const ISOLATED_LABEL = 'Isolated review record'
const NOT_RECORDED = 'Not recorded'

function criterion(id: string, ownerReserved: string | null = null) {
  return {
    criterion_id: id,
    outcome: {
      given: 'A sample checkout card is ready for review',
      when: 'The independent reviewer inspects the recorded proof',
      expect: 'The recorded behavior matches the requested change',
      fails_if: 'The recorded behavior differs from the request',
    },
    method: 'independent_test',
    setup: {
      environment: 'demo-lab',
      role: 'reviewer',
      data: 'Invented sample cart',
      equipment: 'Demo recorder',
      steps: ['Open the sample screen', 'Record the observed result'],
    },
    proof_required: 'Independent capture of the requested behavior',
    reviewer: 'inspector:review-bot',
    owner_reserved: ownerReserved,
    release_checks: [] as string[],
  }
}

function evidence(id: string, criterionIds: string[], revision: string, access: 'available' | 'inaccessible' = 'available') {
  return {
    evidence_id: id,
    criterion_ids: criterionIds,
    source: { kind: 'recording', id: `${id}-src`, url: access === 'available' ? `/api/tinsnips/media/DEMO/${id}` : null },
    captured_at: CHECKED,
    environment: 'demo-lab',
    role: 'inspector-runner',
    build_revision: revision,
    reported_by: 'inspector:review-bot',
    basis: 'independent' as const,
    observation: 'Invented observation for the sample card.',
    access: access === 'available'
      ? { status: 'available' as const, reason: null }
      : { status: 'inaccessible' as const, reason: 'The sample source refused this viewer.' },
    media: access === 'available'
      ? [{ kind: 'video', url: `/api/tinsnips/media/DEMO/${id}`, caption: 'Invented sample clip' }]
      : [],
  }
}

function finding(
  criterionId: string,
  state: ReviewFinding['state'],
  evidenceIds: string[],
  note: string,
  extra: Partial<ReviewFinding> = {},
): ReviewFinding {
  return {
    criterion_id: criterionId,
    state,
    basis: extra.basis ?? 'independent',
    verifier: extra.verifier ?? 'inspector:review-bot',
    checked_at: extra.checked_at ?? CHECKED,
    evidence_ids: evidenceIds,
    note,
    waiver: extra.waiver ?? (state === 'waived' ? { source: 'Owner note 3', scope: 'This sample card only' } : null),
  }
}

function recommendation(partial: Partial<ReviewRecommendation> & Pick<ReviewRecommendation, 'action' | 'eligible' | 'intent'>): ReviewRecommendation {
  return {
    destination: partial.destination ?? null,
    blockers: partial.blockers ?? [],
    remaining_question: partial.remaining_question ?? null,
    unmet_criterion_ids: partial.unmet_criterion_ids ?? [],
    ...partial,
  }
}

function packet(input: {
  key: string
  title: string
  revision: string
  rec: ReviewRecommendation
  findings: ReviewFinding[]
  evidence: ReviewPacket['evidence']
  ownerReserved?: string | null
  evidenceRequests?: ReviewPacket['evidence_requests']
}): ReviewPacket {
  return {
    schema: REVIEW_PACKET_SCHEMA,
    card_key: input.key,
    card_title: input.title,
    review_cycle_id: `rc-${input.key.toLowerCase()}`,
    contract_version: 'contract-demo-1',
    build: { kind: 'app', revision: input.revision, url: null },
    packet_version: `pkt-${input.key.toLowerCase()}-1`,
    assembled_at: ASSEMBLED,
    import_kind: 'live',
    related_cards: [],
    plan: [criterion('AC-01', input.ownerReserved ?? null)],
    evidence: input.evidence,
    findings: input.findings,
    recommendation: input.rec,
    tin_snip: null,
    owner_choice: null,
    playback_position_s: 0,
    evidence_requests: input.evidenceRequests ?? [],
  }
}

function chapter(cardKey: string, current: boolean, fallback: TinsnipsChapter['fallback_reason'] = null): TinsnipsChapter {
  return {
    chapter_id: `ch-${cardKey.toLowerCase()}`,
    card_key: cardKey,
    title: 'Request, decisive moment, and proposed action',
    start_s: 0,
    end_s: 24,
    duration_s: 24,
    criterion_ids: ['AC-01'],
    open_question: current ? null : 'The sample clip could not be produced.',
    proposed_action: 'Review the available proof and outstanding checks.',
    request: 'Show the requested checkout change on the sample screen.',
    decisive_moment: 'The updated control appears at 0:08.',
    media_url: current ? `/api/tinsnips/media/${cardKey}/clip` : null,
    original_url: current ? `/api/tinsnips/media/${cardKey}/original` : null,
    original_start_s: current ? 8 : null,
    captions: current ? [{ start_s: 0, end_s: 8, text: 'The sample request is shown first.' }] : [],
    narration_cues: current ? [{ cue_id: `cue-${cardKey.toLowerCase()}`, start_s: 0, end_s: 6, text: 'Watch the requested change on the sample screen.' }] : [],
    silent_stretches: current ? [{ start_s: 8, end_s: 12, reason: 'Original tap sound is judged here.' }] : [],
    voice_available: current,
    current,
    fallback_reason: fallback,
  }
}

function recordedText(value: string | null | undefined): string {
  const text = value?.trim()
  return text ? text : NOT_RECORDED
}

function presentationFor(
  packetValue: ReviewPacket,
  chapters: TinsnipsChapter[],
  media: TinsnipsCardAnswer['media'],
): PacketPresentationOverlay {
  const design = packetValue.design_context?.original
  const checkDetails: PacketPresentationOverlay['context']['check_details'] = {}
  for (const criterion of packetValue.plan) {
    const finding = packetValue.findings.find(item => item.criterion_id === criterion.criterion_id)
    const evidence = packetValue.evidence.find(item => item.criterion_ids.includes(criterion.criterion_id))
    const mediaItem = evidence?.media[0]
    checkDetails[criterion.criterion_id] = {
      worker_observation: recordedText(evidence?.observation),
      inspector_result: recordedText(finding?.note),
      gap: finding && finding.state !== 'pass' ? recordedText(finding.note) : null,
      source_label: recordedText(evidence?.source.id ?? mediaItem?.caption),
      source_url: evidence?.source.url ?? mediaItem?.url ?? null,
      source_unavailable_reason: evidence?.access.status === 'inaccessible'
        ? recordedText(evidence.access.reason)
        : evidence ? null : NOT_RECORDED,
      cited_media_url: mediaItem?.url ?? media[0]?.media_url ?? null,
      cited_time_s: null,
    }
  }
  return {
    card_key: packetValue.card_key,
    packet_version: packetValue.packet_version,
    context: {
      card_key: packetValue.card_key,
      area: NOT_RECORDED,
      work_item: {
        label: NOT_RECORDED,
        key: 'not-recorded',
        url: null,
      },
      card_url: null,
      status_label: NOT_RECORDED,
      basis_summary: recordedText(packetValue.findings[0]?.basis === 'independent' ? 'Independent review' : null),
      site_or_env: packetValue.evidence[0]?.environment ?? null,
      date_label: null,
      initiative: design?.initiative ?? {
        state: 'unknown',
        key: null,
        title: null,
        url: null,
        note: NOT_RECORDED,
      },
      epic: design?.epic ?? {
        state: 'unknown',
        key: null,
        title: null,
        url: null,
        note: NOT_RECORDED,
      },
      broader_objective: recordedText(design?.broader_objective),
      background: recordedText(design?.background),
      background_inferred: design?.inferred ?? false,
      background_source: design?.source ?? null,
      problem: recordedText(design?.problem ?? packetValue.recommendation.remaining_question),
      original_design_intent: recordedText(design?.original_design_intent ?? packetValue.recommendation.intent),
      amendments: packetValue.design_context?.amendments.map(item => ({
        amendment_id: item.amendment_id,
        author: item.author,
        date: item.date,
        reason: item.reason,
        approval_source: item.approval_source,
        criteria_affected: item.criteria_affected,
        summary: item.summary,
      })) ?? [],
      related_work: packetValue.related_cards.map(item => ({
        label: item.key,
        key: item.key,
        url: null,
        relationship: item.reason,
      })),
      related_cards: packetValue.related_cards,
      takeaway_observed: recordedText(packetValue.findings[0]?.note),
      takeaway_primary_links: media[0]
        ? [{
          label: media[0].filename,
          url: media[0].access === 'available' ? media[0].media_url : null,
          unavailable_reason: media[0].access === 'available' ? null : recordedText(media[0].access_reason),
        }]
        : [{ label: NOT_RECORDED, url: null, unavailable_reason: NOT_RECORDED }],
      unresolved_summary: recordedText(packetValue.recommendation.remaining_question),
      sources_history: packetValue.evidence.map(item => ({
        entry_id: item.evidence_id,
        title: recordedText(item.source.id),
        description: recordedText(item.observation),
        superseded: item.build_revision !== packetValue.build.revision,
        inferred: false,
        links: item.media[0]?.url
          ? [{ label: recordedText(item.media[0].caption), url: item.media[0].url, unavailable_reason: null }]
          : [],
      })),
      check_details: checkDetails,
      is_real_footage_simulated_review: false,
    },
    chapters: chapters.map(chapterValue => ({
      chapter_id: chapterValue.chapter_id,
      card_key: chapterValue.card_key,
      criterion_ids: chapterValue.criterion_ids,
      blocks: [chapterValue.current && chapterValue.media_url
        ? {
          block_id: `blk-${chapterValue.chapter_id}`,
          format: 'demonstration' as const,
          title: chapterValue.title,
          summary: chapterValue.decisive_moment,
          source_evidence_ids: packetValue.evidence.map(item => item.evidence_id),
          criterion_ids: chapterValue.criterion_ids,
          original_time_range: chapterValue.original_start_s === null
            ? null
            : { start_s: chapterValue.original_start_s, end_s: chapterValue.original_start_s + chapterValue.duration_s },
          timed_captions: chapterValue.captions,
          narration_cues: chapterValue.narration_cues,
          silent_stretches: chapterValue.silent_stretches.filter(stretch => stretch.end_s > stretch.start_s),
          evidence_categories: ['visual'],
          media_url: chapterValue.media_url,
          poster_url: null,
          has_original_audio: chapterValue.silent_stretches.length > 0,
          focus_area: null,
          jump_to_original_url: chapterValue.original_url,
          jump_to_original_s: chapterValue.original_start_s,
        }
        : {
          block_id: `blk-${chapterValue.chapter_id}`,
          format: 'evidence_summary' as const,
          title: chapterValue.title,
          summary: recordedText(chapterValue.open_question ?? chapterValue.decisive_moment),
          source_evidence_ids: packetValue.evidence.map(item => item.evidence_id),
          criterion_ids: chapterValue.criterion_ids,
          original_time_range: null,
          timed_captions: chapterValue.captions,
          narration_cues: chapterValue.narration_cues,
          silent_stretches: chapterValue.silent_stretches.filter(stretch => stretch.end_s > stretch.start_s),
          evidence_categories: ['functional'],
          fallback_reason: chapterValue.fallback_reason === 'render_failed'
            ? 'render_failed' as const
            : chapterValue.fallback_reason === 'access_denied'
              ? 'blocked_capture' as const
              : 'missing_media' as const,
          supported_claims: packetValue.findings
            .filter(item => item.state === 'pass')
            .map((item, index) => ({
              claim_id: `claim-${index + 1}`,
              text: recordedText(item.note),
              basis: item.basis,
              evidence_ids: item.evidence_ids,
            })),
          unresolved_checks: packetValue.findings
            .filter(item => item.state !== 'pass')
            .map(item => ({
              criterion_id: item.criterion_id,
              state: item.state,
              gap: recordedText(item.note),
            })),
          sources: packetValue.evidence.map(item => ({
            evidence_id: item.evidence_id,
            label: recordedText(item.source.id),
            url: item.source.url,
            access_note: item.access.reason,
          })),
          reconstruction_disclaimer: chapterValue.current ? null : recordedText(chapterValue.open_question),
        }],
    })),
  }
}

function cardAnswer(packetValue: ReviewPacket, extras: Partial<TinsnipsCardAnswer> & {
  verdict: TinsnipsCardAnswer['verdict']
  mediaStatus?: TinsnipsCardAnswer['media'][number]['access']
}): TinsnipsCardAnswer {
  const currency = extras.verdict
    ? (extras.verdict.packet_version === packetValue.packet_version && extras.verdict.review_cycle_id === packetValue.review_cycle_id
      ? 'current'
      : 'stale')
    : 'missing'
  const failedMedia = extras.mediaStatus === 'inaccessible' || extras.chapters?.some(item => item.fallback_reason === 'render_failed')
  const chapters = extras.chapters ?? [chapter(packetValue.card_key, !failedMedia, failedMedia ? 'render_failed' : null)]
  const media = extras.media ?? [{
    media_id: 'original',
    card_key: packetValue.card_key,
    filename: 'sample.mp4',
    mime_type: 'video/mp4',
    size_bytes: 2048,
    duration_s: 42,
    access: extras.mediaStatus ?? 'available',
    access_reason: extras.mediaStatus === 'inaccessible' ? 'The sample source refused this viewer.' : null,
    current: extras.mediaStatus !== 'inaccessible',
    media_url: `/api/tinsnips/media/${packetValue.card_key}/original`,
  }]
  return {
    schema: TINSNIPS_API_SCHEMA,
    snapshot_id: 'snap-demo-1',
    record_kind: 'isolated',
    record_label: ISOLATED_LABEL,
    packet: packetValue,
    presentation: extras.presentation === undefined ? presentationFor(packetValue, chapters, media) : extras.presentation,
    verdict: extras.verdict,
    verdict_currency: extras.verdict_currency ?? currency,
    bucket: extras.bucket ?? rankReviewQueueCard({
      packet: packetValue,
      readStatus: 'found',
      verdict: extras.verdict,
      hold: extras.hold?.text ?? null,
    }).bucket,
    eligible: extras.eligible ?? rankReviewQueueCard({
      packet: packetValue,
      readStatus: 'found',
      verdict: extras.verdict,
      hold: extras.hold?.text ?? null,
    }).eligible,
    destination: extras.destination ?? packetValue.recommendation.destination,
    hold: extras.hold ?? null,
    decision: extras.decision ?? ((extras.verdict_currency ?? currency) === 'current' ? ownerDecision(extras.verdict) : null),
    coverage: extras.coverage ?? { complete: true, expected: 1, read: 1, reason: null },
    chapters,
    media,
    history: extras.history ?? [{
      entry_id: `hist-${packetValue.card_key.toLowerCase()}`,
      at: ASSEMBLED,
      kind: 'assembled',
      summary: 'Sample card assembled from invented records.',
    }],
    review_run: extras.review_run ?? {
      card_key: packetValue.card_key,
      state: 'idle',
      kind: null,
      message: null,
      started_at: null,
      finished_at: null,
      packet_version: packetValue.packet_version,
    },
    evidence_requests: packetValue.evidence_requests,
    skip_path: extras.skip_path ?? null,
    live_actions_enabled: false,
    voice_available: extras.voice_available ?? true,
    voice_notice: extras.voice_notice ?? null,
    owner_note: extras.verdict && typeof extras.verdict === 'object' && 'owner_note' in extras.verdict
      ? extras.verdict.owner_note : undefined,
  }
}

function queueCard(answer: TinsnipsCardAnswer, extras: Partial<TinsnipsQueueCard> = {}): TinsnipsQueueCard {
  const ranked = rankReviewQueueCard({
    packet: answer.packet,
    readStatus: extras.read_status ?? 'found',
    verdict: answer.verdict,
    hold: extras.hold?.text ?? answer.hold?.text ?? null,
  })
  return {
    card_key: answer.packet.card_key,
    card_title: answer.packet.card_title,
    area: answer.presentation?.context.area ?? NOT_RECORDED,
    card_url: answer.presentation?.context.card_url ?? null,
    review_cycle_id: answer.packet.review_cycle_id,
    packet_version: answer.packet.packet_version,
    verdict_at: answer.verdict?.logged_at ?? null,
    owner_question: answer.decision?.question ?? null,
    build_revision: answer.packet.build.revision,
    bucket: extras.bucket ?? ranked.bucket,
    eligible: extras.eligible ?? ranked.eligible,
    destination: extras.destination ?? ranked.destination,
    remaining_question: answer.packet.recommendation.remaining_question,
    hold: extras.hold ?? answer.hold,
    skip_path: answer.skip_path,
    owner_note: answer.owner_note,
    clip_url: answer.chapters.find(item => item.current && item.media_url)?.media_url ?? null,
    poster_url: answer.chapters.find(item => item.current && item.poster_url)?.poster_url ?? null,
    media_status: extras.media_status ?? (answer.media[0]?.access === 'inaccessible' ? 'inaccessible' : answer.chapters[0]?.fallback_reason === 'render_failed' ? 'failed' : 'available'),
    record_kind: 'isolated',
    record_label: ISOLATED_LABEL,
    verdict_currency: extras.verdict_currency ?? ranked.verdict_currency,
    read_status: extras.read_status ?? 'found',
  }
}

const needsInputPacket = packet({
  key: 'DEMO-201',
  title: 'Confirm sample cart footer spacing',
  revision: 'rev-201',
  ownerReserved: 'Only the owner may judge the sample spacing.',
  rec: recommendation({
    action: 'needs_owner',
    destination: 'Done',
    eligible: false,
    remaining_question: 'Does the sample spacing feel balanced?',
    intent: 'Ask the owner to judge the reserved visual check.',
    unmet_criterion_ids: ['AC-01'],
    blockers: ['AC-01 requires owner judgment'],
  }),
  findings: [finding('AC-01', 'unknown', [], 'Owner visual check is still open.', { basis: 'reported' })],
  evidence: [evidence('ev-201', ['AC-01'], 'rev-201')],
})

const recommendedDonePacket = packet({
  key: 'DEMO-202',
  title: 'Keep sample export jobs idempotent',
  revision: 'rev-202',
  rec: recommendation({
    action: 'accept',
    destination: 'Done',
    eligible: true,
    intent: 'Independent proof supports accepting the sample export fix.',
  }),
  findings: [finding('AC-01', 'pass', ['ev-202'], 'Independent check passed.')],
  evidence: [evidence('ev-202', ['AC-01'], 'rev-202')],
})

const recommendedReleasePacket = packet({
  key: 'DEMO-203',
  title: 'Hold sample checkout until production verification',
  revision: 'rev-203',
  rec: recommendation({
    action: 'accept',
    destination: 'Waiting for Prod Release',
    eligible: true,
    intent: 'Independent proof supports accepting the sample checkout change to production verification.',
  }),
  findings: [finding('AC-01', 'pass', ['ev-203'], 'Independent check passed.')],
  evidence: [evidence('ev-203', ['AC-01'], 'rev-203')],
})

const gatheringPacket = packet({
  key: 'DEMO-204',
  title: 'Collect missing sample reconnect proof',
  revision: 'rev-204',
  rec: recommendation({
    action: 'gathering',
    eligible: false,
    intent: 'Gather the missing sample recording.',
    remaining_question: 'Collect the missing reconnect recording.',
    unmet_criterion_ids: ['AC-01'],
    blockers: ['AC-01 (missing): recording not attached'],
  }),
  findings: [finding('AC-01', 'missing', [], 'Required recording is missing.')],
  evidence: [],
})

const stalePacket = packet({
  key: 'DEMO-205',
  title: 'Refresh sample proof after a replaced build',
  revision: 'rev-205-b',
  rec: recommendation({
    action: 'gathering',
    eligible: false,
    intent: 'Replace proof captured on the previous sample build.',
    remaining_question: 'Collect proof on rev-205-b.',
    unmet_criterion_ids: ['AC-01'],
    blockers: ['AC-01 (stale): proof is from rev-205-a'],
  }),
  findings: [finding('AC-01', 'stale', ['ev-205'], 'Proof belongs to the replaced sample build.')],
  evidence: [evidence('ev-205', ['AC-01'], 'rev-205-a')],
})

const inaccessiblePacket = packet({
  key: 'DEMO-206',
  title: 'Open a sample recording the viewer cannot read',
  revision: 'rev-206',
  rec: recommendation({
    action: 'gathering',
    eligible: false,
    intent: 'Restore access to the sample recording.',
    remaining_question: 'The sample recording is inaccessible.',
    unmet_criterion_ids: ['AC-01'],
    blockers: ['AC-01 (inaccessible): source refused'],
  }),
  findings: [finding('AC-01', 'inaccessible', ['ev-206'], 'The sample source refused this viewer.')],
  evidence: [evidence('ev-206', ['AC-01'], 'rev-206', 'inaccessible')],
})

const blockedPacket = packet({
  key: 'DEMO-207',
  title: 'Wait for a blocked sample lab capture',
  revision: 'rev-207',
  rec: recommendation({
    action: 'needs_owner',
    destination: 'Done',
    eligible: false,
    intent: 'A blocked sample capture needs owner input.',
    remaining_question: 'The sample lab device is offline.',
    unmet_criterion_ids: ['AC-01'],
    blockers: ['Evidence request req-207 is blocked'],
  }),
  findings: [finding('AC-01', 'blocked', [], 'Sample lab device is offline.')],
  evidence: [],
  evidenceRequests: [{
    request_id: 'req-207',
    card_key: 'DEMO-207',
    review_cycle_id: 'rc-demo-207',
    text: 'Capture the sample reconnect clip.',
    requested_at: CHECKED,
    state: 'blocked',
    result: { evidence_ids: [], blocker: 'Sample lab device is offline.' },
  }],
})

const waivedPacket = packet({
  key: 'DEMO-208',
  title: 'Review a waived sample accessibility check',
  revision: 'rev-208',
  rec: recommendation({
    action: 'needs_owner',
    destination: 'Done',
    eligible: false,
    intent: 'A waived sample check still needs owner input.',
    remaining_question: 'Does the waiver still apply?',
    unmet_criterion_ids: ['AC-01'],
    blockers: ['AC-01 is waived'],
  }),
  findings: [finding('AC-01', 'waived', [], 'Owner waived this sample check for one build.')],
  evidence: [evidence('ev-208', ['AC-01'], 'rev-208')],
})

const failedMediaPacket = packet({
  key: 'DEMO-209',
  title: 'Show a sample card whose clip failed to render',
  revision: 'rev-209',
  rec: recommendation({
    action: 'gathering',
    eligible: false,
    intent: 'Retry the failed sample clip.',
    remaining_question: 'The sample clip failed to render.',
    unmet_criterion_ids: ['AC-01'],
    blockers: ['Clip generation failed'],
  }),
  findings: [finding('AC-01', 'not_generated', [], 'Sample clip generation failed.')],
  evidence: [evidence('ev-209', ['AC-01'], 'rev-209')],
})

function verdictFor(packetValue: ReviewPacket, packetVersion = packetValue.packet_version) {
  return {
    review_cycle_id: packetValue.review_cycle_id,
    packet_version: packetVersion,
    recommendation: packetValue.recommendation,
    logged_at: CHECKED,
    model_draft: { needs_release: packetValue.recommendation.destination === 'Waiting for Prod Release' },
    owner_note: {
      asked_for: 'Keep the sample checkout easy to finish.',
      got: 'The sample screen shows the requested change.',
      not_perfect: packetValue.card_key === 'DEMO-201' ? 'The footer still sits a little low.' : null,
      question: packetValue.recommendation.remaining_question ?? 'Accept this?',
      more: 'Inspector recorded the sample proof for this card.',
    },
  }
}

const cards: TinsnipsCardAnswer[] = [
  cardAnswer(needsInputPacket, { verdict: verdictFor(needsInputPacket) }),
  cardAnswer(recommendedDonePacket, { verdict: verdictFor(recommendedDonePacket) }),
  cardAnswer(recommendedReleasePacket, { verdict: verdictFor(recommendedReleasePacket) }),
  cardAnswer(gatheringPacket, { verdict: verdictFor(gatheringPacket) }),
  cardAnswer(stalePacket, {
    verdict: verdictFor(stalePacket, 'pkt-demo-205-0'),
    verdict_currency: 'stale',
    chapters: [chapter('DEMO-205', false, 'stale_build')],
  }),
  cardAnswer(inaccessiblePacket, {
    verdict: verdictFor(inaccessiblePacket),
    mediaStatus: 'inaccessible',
    chapters: [chapter('DEMO-206', false, 'access_denied')],
  }),
  cardAnswer(blockedPacket, { verdict: verdictFor(blockedPacket) }),
  cardAnswer(waivedPacket, { verdict: verdictFor(waivedPacket) }),
  cardAnswer(failedMediaPacket, {
    verdict: verdictFor(failedMediaPacket),
    chapters: [chapter('DEMO-209', false, 'render_failed')],
    voice_available: false,
    voice_notice: VOICE_UNAVAILABLE_MESSAGE,
  }),
]

const queueCards = cards.map(card => queueCard(card, card.packet.card_key === 'DEMO-205'
  ? { media_status: 'stale', read_status: 'found' }
  : card.packet.card_key === 'DEMO-209'
    ? { media_status: 'failed' }
    : {}))

const counts = {
  needs_input: queueCards.filter(card => card.bucket === 'needs_input').length,
  recommended: queueCards.filter(card => card.bucket === 'recommended').length,
  gathering: queueCards.filter(card => card.bucket === 'gathering').length,
}

export const TINSNIPS_API_FIXTURE_V1: TinsnipsApiFixture = tinsnipsApiFixtureSchema.parse({
  schema: TINSNIPS_API_SCHEMA,
  queue: {
    schema: TINSNIPS_API_SCHEMA,
    snapshot_id: 'snap-demo-1',
    taken_at: ASSEMBLED,
    scope: 'isolated',
    coverage: { complete: true, expected: queueCards.length, read: queueCards.length, reason: null },
    counts,
    live_actions_enabled: false,
    live_actions_notice: LIVE_ACTIONS_OFF_MESSAGE,
    cards: queueCards,
  },
  cards,
  selection: {
    selection_id: 'sel-demo-1',
    snapshot_id: 'snap-demo-1',
    scope: 'isolated',
    filter: { filter: 'recommended' },
    items: [
      {
        card_key: 'DEMO-202',
        review_cycle_id: 'rc-demo-202',
        contract_version: 'contract-demo-1',
        packet_version: 'pkt-demo-202-1', verdict_at: CHECKED, question: null,
        build_revision: 'rev-202',
        verb: 'Accept Final',
        destination: 'Done',
      },
      {
        card_key: 'DEMO-203',
        review_cycle_id: 'rc-demo-203',
        contract_version: 'contract-demo-1',
        packet_version: 'pkt-demo-203-1', verdict_at: CHECKED, question: null,
        build_revision: 'rev-203',
        verb: 'Accept Review',
        destination: 'Waiting for Prod Release',
      },
    ],
    destinations: [
      { card_key: 'DEMO-202', verb: 'Accept Final', destination: 'Done' },
      { card_key: 'DEMO-203', verb: 'Accept Review', destination: 'Waiting for Prod Release' },
    ],
  },
  operation: {
    operation_id: 'op-demo-approve-1',
    kind: 'approve',
    selection_id: 'sel-demo-1',
    approved_by: 'demo-owner',
    recommended_by: 'inspector:review-bot',
    recorded_at: ASSEMBLED,
    reconciled: true,
    live_write: false,
    approval: {
      operation_id: 'op-demo-approve-1',
      selection_id: 'sel-demo-1',
      approved_by: 'demo-owner',
      recommended_by: 'inspector:review-bot',
      approved_at: ASSEMBLED,
      items: [
        {
          card_key: 'DEMO-202',
          review_cycle_id: 'rc-demo-202',
          verb: 'Accept Final',
          destination: 'Done',
          result: 'accepted',
          reason: null,
          receipt: 'rcpt-demo-202',
          read_back_at: ASSEMBLED,
        },
        {
          card_key: 'DEMO-203',
          review_cycle_id: 'rc-demo-203',
          verb: 'Accept Review',
          destination: 'Waiting for Prod Release',
          result: 'skipped',
          reason: 'Card changed after selection',
          receipt: 'rcpt-demo-203',
          read_back_at: ASSEMBLED,
        },
        {
          card_key: 'DEMO-210',
          review_cycle_id: 'rc-demo-210',
          verb: 'Accept Final',
          destination: 'Done',
          result: 'failed',
          reason: 'Sample transition timed out',
          receipt: 'rcpt-demo-210',
          read_back_at: ASSEMBLED,
        },
        {
          card_key: 'DEMO-211',
          review_cycle_id: 'rc-demo-211',
          verb: 'Accept Review',
          destination: 'Waiting for Prod Release',
          result: 'uncertain',
          reason: 'Sample write answer was lost',
          receipt: null,
          read_back_at: null,
        },
      ],
    },
    skip: null,
    review: null,
    items: [
      { card_key: 'DEMO-202', card_title: 'Keep sample export jobs idempotent', result: 'accepted', reason: null, receipt: 'rcpt-demo-202', destination: 'Done', read_back_at: ASSEMBLED },
      { card_key: 'DEMO-203', card_title: 'Hold sample checkout until production verification', result: 'skipped', reason: 'Card changed after selection', receipt: 'rcpt-demo-203', destination: 'Waiting for Prod Release', read_back_at: ASSEMBLED },
      { card_key: 'DEMO-210', card_title: 'Retry a sample transition that timed out', result: 'failed', reason: 'Sample transition timed out', receipt: 'rcpt-demo-210', destination: 'Done', read_back_at: ASSEMBLED },
      { card_key: 'DEMO-211', card_title: 'Reconcile a sample write whose answer was lost', result: 'uncertain', reason: 'Sample write answer was lost', receipt: null, destination: 'Waiting for Prod Release', read_back_at: null },
    ],
  },
  requests: {
    queue: { scope: 'isolated', filter: 'all' },
    review: { operation_id: 'op-demo-review-1', scope: 'isolated', kind: 'refresh' },
    selection: {
      operation_id: 'op-demo-select-1',
      scope: 'isolated',
      snapshot_id: 'snap-demo-1',
      purpose: 'batch',
      items: [
        { card_key: 'DEMO-202', packet_version: 'pkt-demo-202-1', verdict_at: CHECKED, question: null },
        { card_key: 'DEMO-203', packet_version: 'pkt-demo-203-1', verdict_at: CHECKED, question: null },
      ],
      filter: { filter: 'recommended' },
    },
    approve: { operation_id: 'op-demo-approve-1', selection_id: 'sel-demo-1', confirmed: true },
    skip_later: { operation_id: 'op-demo-skip-later', scope: 'isolated', card_key: 'DEMO-201', review_cycle_id: 'rc-demo-201', packet_version: 'pkt-demo-201-1', path: 'later' },
    skip_more_evidence: { operation_id: 'op-demo-skip-more', scope: 'isolated', card_key: 'DEMO-204', review_cycle_id: 'rc-demo-204', packet_version: 'pkt-demo-204-1', path: 'more_evidence', request_text: 'Capture the missing sample recording.' },
    skip_request_changes: { operation_id: 'op-demo-skip-changes', scope: 'isolated', card_key: 'DEMO-201', review_cycle_id: 'rc-demo-201', packet_version: 'pkt-demo-201-1', path: 'request_changes', reason: 'Spacing still clips the third sample row.' },
    media: { card_key: 'DEMO-202', media_id: 'original', range: 'bytes=0-1023' },
  },
  reel: {
    reel_id: 'reel-demo-1',
    title: 'Private sample daily reel',
    generated_at: ASSEMBLED,
    private_only: true,
    outbound_notifications_enabled: false,
    mutates_cards: false,
    total_duration_s: 24,
    card_keys: ['DEMO-202'],
    chapters: [chapter('DEMO-202', true)],
    voice_available: true,
    voice_notice: null,
  },
})
