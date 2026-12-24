import type { PacketPresentationOverlay, PresentationBlock } from '../../tinsnips/presentation'
import type { ReviewPacket, ReviewerVerdictRef } from '../../shared/reviewPacket'
import type { TinsnipsChapter, TinsnipsMediaDescriptor } from '../../shared/tinsnipsApi'
import { descriptionSummary } from './description'

const NOT_RECORDED = 'Not recorded'

function recordedText(value: string | null | undefined): string {
  const text = value?.trim()
  return text ? text : NOT_RECORDED
}

function label(value: string | null | undefined, limit = 80) {
  const text = recordedText(value).replace(/\s+/g, ' ')
  if (text.length <= limit) return text
  const end = text.lastIndexOf(' ', limit - 1)
  return text.slice(0, end > 0 ? end : limit - 1).replace(/[\uD800-\uDBFF]$/, '') + '…'
}

export function cardArea(area: string | null | undefined): string {
  return label(area, 256)
}

export function buildPresentationOverlay(input: {
  packet: ReviewPacket
  workerFindings?: ReviewPacket['findings']
  verdict?: ReviewerVerdictRef | null
  chapters: TinsnipsChapter[]
  media: TinsnipsMediaDescriptor[]
  description?: string | null
  area?: string | null
  cardUrl?: string | null
  parent?: { label: string; key: string; url: string | null } | null
}): PacketPresentationOverlay {
  const packet = input.packet
  const attachment = (item: ReviewPacket['evidence'][number]) => input.media.find(media =>
    media.card_key === packet.card_key && media.current && media.access === 'available'
    && media.media_id === item.source.id)
  const sourceUrl = (item: ReviewPacket['evidence'][number]) => item.source.kind === 'jira_attachment'
    ? attachment(item)?.media_url ?? null
    : item.source.url ?? item.media[0]?.url ?? null
  const design = packet.design_context?.original
  const checkDetails: PacketPresentationOverlay['context']['check_details'] = {}
  for (const criterion of packet.plan) {
    const finding = packet.findings.find(item => item.criterion_id === criterion.criterion_id)
    const worker = (input.workerFindings ?? packet.findings).find(item => item.criterion_id === criterion.criterion_id && item.basis === 'reported')
    const evidence = worker?.evidence_ids.map(id => packet.evidence.find(item => item.evidence_id === id)).find(Boolean)
    const mediaItem = evidence?.media[0]
    const chapter = input.chapters.find(item => item.current && item.criterion_ids.includes(criterion.criterion_id))
    const source = evidence?.source.kind === 'jira_attachment' ? attachment(evidence)
      : input.media.find(item => item.card_key === packet.card_key && item.current && item.access === 'available'
        && (item.media_id === evidence?.source.id || item.media_url === mediaItem?.url))
    checkDetails[criterion.criterion_id] = {
      worker_observation: recordedText(worker?.note ?? evidence?.observation),
      inspector_result: recordedText(input.verdict && finding?.basis === 'independent' ? finding.note : null),
      gap: finding && finding.state !== 'pass' ? recordedText(finding.note) : null,
      source_label: recordedText(evidence?.source.id ?? mediaItem?.caption),
      source_url: evidence ? sourceUrl(evidence) : null,
      source_unavailable_reason: evidence?.access.status === 'inaccessible'
        ? recordedText(evidence.access.reason)
        : evidence ? null : NOT_RECORDED,
      cited_media_url: chapter?.original_url ?? source?.media_url ?? null,
      cited_time_s: chapter?.original_start_s ?? null,
    }
  }

  const history: PacketPresentationOverlay['context']['sources_history'] = []
  // Design wording has no size limit. Keep complete, ordered parts in history
  // when the context field cannot hold the entire original.
  function contextText(title: string, value?: string | null) {
    const text = recordedText(value)
    if (text.length <= 12000) return text
    for (let start = 0, part = 1; start < text.length; part++) {
      let end = Math.min(start + 12000, text.length)
      if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end--
      const description = text.slice(start, end)
      if (description.trim()) history.push({
        entry_id: 'context-' + history.length, title: title + ' · ' + part, description,
        superseded: false, inferred: design?.inferred ?? false, links: [],
      })
      start = end
    }
    return label(text, 600) + ' Full text in source history under “' + title + '”.'
  }

  const parent = input.parent
  const description = input.description?.trim() || design?.background
  const { request, problem, fromCard } = descriptionSummary(description, input.verdict?.asked_for, input.verdict?.problem)
  const background = design?.background && description && design.background.trim() !== description.trim()
    ? design.background + '\n\n' + description : description
  return {
    card_key: packet.card_key,
    packet_version: packet.packet_version,
    context: {
      card_key: packet.card_key,
      area: cardArea(input.area),
      work_item: parent
        ? { label: label(parent.label, 256), key: label(parent.key, 256), url: parent.url }
        : { label: NOT_RECORDED, key: 'not-recorded', url: null },
      card_url: input.cardUrl ?? null,
      status_label: NOT_RECORDED,
      basis_summary: recordedText(packet.findings[0]?.basis === 'independent' ? 'Independent review' : null),
      site_or_env: packet.evidence[0]?.environment ?? null,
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
      broader_objective: contextText('Broader objective', design?.broader_objective),
      background: contextText('Background', background),
      background_inferred: design?.inferred ?? false,
      background_source: design?.source ?? null,
      from_card: fromCard,
      problem: recordedText(problem),
      original_design_intent: recordedText(request),
      amendments: packet.design_context?.amendments.map(item => ({
        amendment_id: item.amendment_id,
        author: item.author,
        date: item.date,
        reason: item.reason,
        approval_source: item.approval_source,
        criteria_affected: item.criteria_affected,
        summary: item.summary,
      })) ?? [],
      related_work: packet.related_cards.map(item => ({
        label: item.key,
        key: item.key,
        url: null,
        relationship: item.reason,
      })),
      related_cards: packet.related_cards,
      takeaway_observed: contextText('Review summary', typeof input.verdict?.short_reason === 'string' ? input.verdict.short_reason : input.verdict?.recommendation.intent),
      takeaway_primary_links: input.media[0]
        ? [{
          label: label(input.media[0].filename),
          url: input.media[0].access === 'available' ? input.media[0].media_url : null,
          unavailable_reason: input.media[0].access === 'available' ? null : recordedText(input.media[0].access_reason),
        }]
        : [{ label: NOT_RECORDED, url: null, unavailable_reason: NOT_RECORDED }],
      unresolved_summary: recordedText(packet.recommendation.remaining_question),
      sources_history: [...history, ...packet.evidence.flatMap(item => {
        const caption = item.media[0]?.caption.trim()
        const description = recordedText(item.observation)
        const extra = caption && !description.includes(caption) ? caption : null
        const url = item.source.kind === 'jira_attachment' ? sourceUrl(item) : item.media[0]?.url
        const entry = {
          entry_id: item.evidence_id,
          title: recordedText(item.source.id),
          description,
          superseded: item.build_revision !== packet.build.revision,
          inferred: false,
          links: url
            ? [{ label: label(caption ?? item.source.id), url, unavailable_reason: null }]
            : [],
        }
        if (!extra) return [entry]
        const combined = description + '\n\n' + extra
        if (combined.length <= 12000) return [{ ...entry, description: combined }]
        return [entry, { ...entry, entry_id: 'caption-' + item.evidence_id.slice(0, 248), description: extra }]
      })],
      check_details: checkDetails,
      is_real_footage_simulated_review: false,
    },
    chapters: input.chapters.map(chapterValue => ({
      chapter_id: chapterValue.chapter_id,
      card_key: chapterValue.card_key,
      criterion_ids: chapterValue.criterion_ids,
      blocks: chapterValue.current && Array.isArray(chapterValue.blocks) ? chapterValue.blocks as PresentationBlock[] : [chapterValue.current && chapterValue.media_url
        ? {
          block_id: `blk-${chapterValue.chapter_id}`,
          format: 'demonstration' as const,
          title: chapterValue.title,
          summary: chapterValue.decisive_moment,
          source_evidence_ids: packet.evidence.map(item => item.evidence_id),
          criterion_ids: chapterValue.criterion_ids,
          original_time_range: chapterValue.original_start_s === null
            ? null
            : { start_s: chapterValue.original_start_s, end_s: chapterValue.original_end_s ?? chapterValue.original_start_s + chapterValue.duration_s },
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
          source_evidence_ids: packet.evidence.map(item => item.evidence_id),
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
          supported_claims: packet.findings
            .filter(item => item.state === 'pass')
            .map((item, index) => ({
              claim_id: `claim-${index + 1}`,
              text: recordedText(item.note),
              basis: item.basis,
              evidence_ids: item.evidence_ids,
            })),
          unresolved_checks: packet.findings
            .filter(item => item.state !== 'pass')
            .map(item => ({
              criterion_id: item.criterion_id,
              state: item.state,
              gap: recordedText(item.note),
            })),
          sources: packet.evidence.map(item => ({
            evidence_id: item.evidence_id,
            label: recordedText(item.source.id),
            url: sourceUrl(item),
            access_note: item.access.reason,
          })),
          reconstruction_disclaimer: chapterValue.current ? null : recordedText(chapterValue.open_question),
        }],
    })),
  }
}

export function packetMediaFallback(packet: ReviewPacket): TinsnipsMediaDescriptor[] {
  return packet.evidence.flatMap(item => {
    const media = item.media.length ? item.media : [{ kind: 'file', url: null, caption: item.evidence_id }]
    return media.map((entry, index) => ({
      media_id: `${item.evidence_id}-${index + 1}`,
      card_key: packet.card_key,
      filename: entry.caption.slice(0, 256) || item.evidence_id,
      mime_type: 'application/octet-stream',
      size_bytes: null,
      duration_s: null,
      access: item.access.status,
      access_reason: item.access.reason,
      current: item.build_revision === packet.build.revision && item.access.status === 'available',
      media_url: `/api/tinsnips/media/${encodeURIComponent(packet.card_key)}/${encodeURIComponent(`${item.evidence_id}-${index + 1}`)}`,
    }))
  })
}
