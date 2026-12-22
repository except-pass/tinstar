import {
  PRESENTATION_FIXTURE_V1,
  type CardContext,
  type ChapterPresentation,
  type CheckDetailOverlay,
  type PacketPresentationOverlay,
  type PresentationBlock,
} from './presentation'
import type { ReviewPacket } from './types'

const defaultOverlayMap: Record<string, PacketPresentationOverlay> = Object.fromEntries(
  PRESENTATION_FIXTURE_V1.overlays.map((o) => [o.card_key, o]),
)

function buildFallbackContext(packet: ReviewPacket): CardContext {
  const unmet = packet.findings.filter((f) => f.state !== 'pass')
  const checkDetails: Record<string, CheckDetailOverlay> = {}

  for (const crit of packet.plan) {
    const finding = packet.findings.find((f) => f.criterion_id === crit.criterion_id)
    const ev = packet.evidence.find((e) => e.criterion_ids.includes(crit.criterion_id))
    const mediaItem = ev?.media.find((m) => m.url) ?? null
    checkDetails[crit.criterion_id] = {
      worker_observation: ev
        ? `${ev.reported_by} captured ${ev.source.kind} (${ev.evidence_id}) on ${ev.build_revision} in ${ev.environment}.`
        : 'No worker evidence item recorded for this criterion.',
      inspector_result:
        finding?.basis === 'independent'
          ? `Independent check (${finding.state}): ${finding.note}`
          : 'Not checked by the Inspector',
      gap:
        finding && finding.state !== 'pass'
          ? finding.note
          : finding?.basis !== 'independent'
            ? 'Not checked by the Inspector.'
            : packet.recommendation.unmet_criterion_ids.includes(crit.criterion_id)
              ? packet.recommendation.remaining_question ?? 'Verification incomplete.'
              : null,
      source_label: ev ? `${ev.evidence_id} (${ev.source.kind})` : 'No source attached',
      source_url: ev?.source.url ?? mediaItem?.url ?? null,
      source_unavailable_reason:
        ev?.source.url || mediaItem?.url
          ? null
          : ev
            ? ev.access === 'inaccessible'
              ? ev.access_reason ?? 'Evidence access is restricted.'
              : 'Sample record stored inline without an external link.'
            : 'No evidence artifact attached yet.',
      cited_media_url:
        ev?.access === 'inaccessible' ? null : (mediaItem?.url ?? packet.snip?.media_url ?? null),
      cited_time_s: packet.snip?.chapters.find((c) => c.card_key === packet.card_key)?.start_s ?? 0,
    }
  }

  const hasIndependentPass = packet.findings.some(
    (f) => f.state === 'pass' && f.basis === 'independent',
  )
  const basisSummary =
    packet.recommendation.action === 'gathering'
      ? 'Gathering evidence'
      : hasIndependentPass
        ? `Independent check · ${packet.evidence[0]?.environment ?? 'Staging'}`
        : `Worker report · ${packet.evidence[0]?.environment ?? 'Staging'}`

  const envDate = packet.assembled_at ? packet.assembled_at.slice(0, 10) : null

  return {
    card_key: packet.card_key,
    area: packet.group_title ?? 'General',
    work_item: {
      label: packet.group_title ?? 'Standalone card',
      key: packet.group_id ?? packet.card_key,
      url: null,
    },
    card_url: null,
    status_label: packet.recommendation.eligible
      ? `Ready for ${packet.recommendation.destination}`
      : packet.recommendation.action === 'gathering'
        ? 'Gathering evidence'
        : 'Needs owner review',
    basis_summary: basisSummary,
    site_or_env: packet.evidence[0]?.environment ?? null,
    date_label: envDate,
    initiative: {
      state: 'unassigned',
      key: null,
      title: null,
      url: null,
      note: 'No initiative assigned in this snapshot.',
    },
    epic: {
      state: 'unassigned',
      key: null,
      title: null,
      url: null,
      note: 'No epic assigned in this snapshot.',
    },
    broader_objective: packet.recommendation.intent,
    background:
      packet.import_kind === 'inferred'
        ? 'Reconstructed from card activity and build metadata.'
        : 'Captured from the card verification plan and review packet.',
    background_inferred: packet.import_kind === 'inferred',
    background_source: packet.import_kind === 'inferred' ? 'Inferred from packet history' : null,
    problem:
      packet.recommendation.blockers[0] ??
      packet.plan[0]?.outcome.fails_if ??
      'Review requested against target build criteria.',
    original_design_intent: packet.recommendation.intent,
    amendments: [],
    related_work: packet.related_cards.map((r) => ({
      label: r.reason,
      key: r.key,
      url: null,
      relationship: r.reason,
    })),
    related_cards: packet.related_cards,
    takeaway_observed:
      packet.findings.map((f) => f.note).filter(Boolean).join(' ') ||
      'Evidence packet assembled for review.',
    takeaway_primary_links: packet.snip
      ? [
          {
            label: 'Attached review clip',
            url: packet.snip.media_url,
            unavailable_reason: null,
          },
        ]
      : [],
    unresolved_summary:
      packet.recommendation.remaining_question ??
      (unmet.length > 0
        ? unmet.map((f) => `${f.criterion_id} (${f.state}): ${f.note}`).join(' ')
        : 'No unresolved checks remain; eligible for staged acceptance.'),
    sources_history: packet.evidence.map((ev) => ({
      entry_id: `hist-${ev.evidence_id}`,
      title: `${ev.evidence_id} · ${ev.source.kind}`,
      description: `Captured by ${ev.reported_by} on ${ev.build_revision} (${ev.environment}).`,
      superseded: ev.build_revision !== packet.build.revision,
      inferred: false,
      links: ev.source.url
        ? [{ label: 'Open source', url: ev.source.url, unavailable_reason: null }]
        : [
            {
              label: 'Source link',
              url: null,
              unavailable_reason:
                ev.access === 'inaccessible'
                  ? ev.access_reason ?? 'Restricted access.'
                  : 'Inline sample artifact.',
            },
          ],
    })),
    check_details: checkDetails,
    is_real_footage_simulated_review: Boolean(packet.is_real_footage),
  }
}

function buildFallbackChapters(packet: ReviewPacket): ChapterPresentation[] {
  if (!packet.snip) {
    return [
      {
        chapter_id: `ch-${packet.card_key.toLowerCase()}-summary`,
        card_key: packet.card_key,
        criterion_ids: packet.plan.map((p) => p.criterion_id),
        blocks: [
          {
            block_id: `blk-${packet.card_key.toLowerCase()}-sum`,
            format: 'evidence_summary',
            title: `${packet.card_key} evidence summary`,
            summary: packet.recommendation.remaining_question ?? packet.recommendation.intent,
            source_evidence_ids: packet.evidence.map((e) => e.evidence_id),
            criterion_ids: packet.plan.map((p) => p.criterion_id),
            original_time_range: null,
            timed_captions: [],
            narration_cues: [],
            silent_stretches: [],
            evidence_categories: ['functional'],
            fallback_reason: packet.evidence.length === 0 ? 'missing_media' : 'primary',
            supported_claims: packet.findings
              .filter((f) => f.state === 'pass')
              .map((f) => ({
                claim_id: `claim-${f.criterion_id}`,
                text: f.note,
                basis: f.basis,
                evidence_ids: f.evidence_ids,
              })),
            unresolved_checks: packet.findings
              .filter((f) => f.state !== 'pass')
              .map((f) => ({
                criterion_id: f.criterion_id,
                state: f.state,
                gap: f.note,
              })),
            sources: packet.evidence.map((e) => ({
              evidence_id: e.evidence_id,
              label: `${e.evidence_id} (${e.source.kind})`,
              url: e.source.url,
              access_note:
                e.access === 'inaccessible'
                  ? e.access_reason ?? 'Restricted'
                  : 'Available in packet',
            })),
            reconstruction_disclaimer:
              packet.import_kind === 'inferred'
                ? 'Summary compiled from inferred packet metadata; unverified items remain open.'
                : null,
          },
        ],
      },
    ]
  }

  const chaptersForCard = packet.snip.chapters.filter((ch) => ch.card_key === packet.card_key)
  const targetChapters = chaptersForCard.length > 0 ? chaptersForCard : packet.snip.chapters

  return targetChapters.map((ch) => {
    const matchingCaptions = packet.snip!.captions.filter(
      (cap) => cap.end_s > ch.start_s && cap.start_s < ch.end_s,
    )
    const missingOrInaccessible = packet.findings.some(
      (f) => f.state === 'missing' || f.state === 'inaccessible' || f.state === 'blocked',
    )

    const block: PresentationBlock = missingOrInaccessible && packet.evidence.length === 0
      ? {
          block_id: `blk-${ch.chapter_id}-sum`,
          format: 'evidence_summary',
          title: ch.title,
          summary: ch.open_question ?? packet.recommendation.intent,
          source_evidence_ids: [],
          criterion_ids: ch.criterion_ids,
          original_time_range: null,
          timed_captions: matchingCaptions,
          narration_cues: [],
          silent_stretches: [],
          evidence_categories: ['functional'],
          fallback_reason: 'missing_media',
          supported_claims: [],
          unresolved_checks: packet.findings
            .filter((f) => f.state !== 'pass')
            .map((f) => ({
              criterion_id: f.criterion_id,
              state: f.state,
              gap: f.note,
            })),
          sources: [],
          reconstruction_disclaimer:
            'Media not captured yet; missing items cannot be presented as proof.',
        }
      : {
          block_id: `blk-${ch.chapter_id}-demo`,
          format: 'demonstration',
          title: ch.title,
          summary: ch.open_question ?? packet.recommendation.intent,
          source_evidence_ids: packet.evidence.map((e) => e.evidence_id),
          criterion_ids: ch.criterion_ids,
          original_time_range: { start_s: ch.start_s, end_s: ch.end_s },
          timed_captions: matchingCaptions,
          narration_cues: [],
          silent_stretches: [],
          evidence_categories: ['visual'],
          media_url: packet.snip!.media_url,
          poster_url: packet.snip!.poster_url,
          has_original_audio: false,
          focus_area: null,
          jump_to_original_url: packet.snip!.media_url,
          jump_to_original_s: ch.start_s,
        }

    return {
      chapter_id: ch.chapter_id,
      card_key: packet.card_key,
      criterion_ids: ch.criterion_ids,
      blocks: [block],
    }
  })
}

/**
 * Resolves the contextual Details & multi-format presentation overlay for any
 * ReviewPacket, preferring explicit/private overlays and deriving an honest
 * fallback for cards without custom presentation entries.
 */
export function resolvePacketOverlay(
  packet: ReviewPacket,
  overlays?: Record<string, PacketPresentationOverlay>,
): PacketPresentationOverlay {
  const custom = overlays?.[packet.card_key] ?? defaultOverlayMap[packet.card_key]
  if (custom) {
    return custom
  }
  return {
    card_key: packet.card_key,
    packet_version: packet.packet_version,
    context: buildFallbackContext(packet),
    chapters: buildFallbackChapters(packet),
  }
}
