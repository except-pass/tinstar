import type { EvidenceItem, ReviewPacket } from '../../../../shared/reviewPacket'
import type { TinsnipsMediaDescriptor } from '../../../../shared/tinsnipsApi'
import type { CardContext, ChapterVerdict } from '../types'

/** Invented records only. Nothing here comes from a real card. */
export function demoMedia(id: string, filename: string, extra: Partial<TinsnipsMediaDescriptor> = {}): TinsnipsMediaDescriptor {
  return {
    media_id: id,
    card_key: 'DEMO-1',
    filename,
    mime_type: filename.endsWith('.png') ? 'image/png' : filename.endsWith('.txt') ? 'text/plain' : 'video/mp4',
    size_bytes: 1000 + Number(id.replace(/\D/g, '') || 0),
    duration_s: null,
    access: 'available',
    access_reason: null,
    current: true,
    media_url: `/api/tinsnips/media/DEMO-1/${id}`,
    ...extra,
  }
}

export function demoComment(id: string, observation: string, extra: Partial<EvidenceItem> = {}): EvidenceItem {
  return {
    evidence_id: `comment-${id}`,
    criterion_ids: [],
    source: { kind: 'jira_comment', id, url: null },
    captured_at: '2026-01-05T10:00:00Z',
    environment: 'lab',
    role: 'worker',
    build_revision: 'build-7',
    reported_by: 'worker:demo',
    basis: 'reported',
    observation,
    access: { status: 'available', reason: null },
    media: [],
    ...extra,
  }
}

export function demoPacket(extra: Partial<ReviewPacket> = {}): ReviewPacket {
  return {
    schema: 'tinstar.review-packet.v1',
    card_key: 'DEMO-1',
    card_title: 'Lamp keeps its colour while the menu opens',
    review_cycle_id: 'rc-DEMO-1-1',
    contract_version: null,
    build: { kind: 'deliverable', revision: 'build-7', url: null },
    packet_version: 'pkt-1',
    assembled_at: '2026-01-05T12:00:00Z',
    import_kind: 'live',
    related_cards: [],
    plan: [{
      criterion_id: 'AC-01',
      outcome: { given: 'The lamp is on', when: 'The menu opens', expect: 'The lamp keeps its colour.', fails_if: 'The colour changes' },
      method: 'demo',
      setup: { environment: 'lab', role: 'worker', data: 'none', equipment: 'lamp', steps: ['Open the menu'] },
      proof_required: 'A view of the lamp',
      reviewer: 'owner:demo',
      owner_reserved: null,
      release_checks: [],
    }],
    evidence: [],
    findings: [],
    recommendation: {
      action: 'needs_owner', destination: null, eligible: false, blockers: [],
      remaining_question: 'Is the short dimming acceptable?', intent: 'The owner decides.', unmet_criterion_ids: ['AC-01'],
    },
    owner_choice: null,
    playback_position_s: 0,
    evidence_requests: [],
    ...extra,
  }
}

export function demoVerdict(extra: Partial<ChapterVerdict['verdict']> = {}): ChapterVerdict {
  return {
    build_revision: 'build-7',
    verdict: {
      review_cycle_id: 'rc-DEMO-1-1',
      open_question: 'Does the lamp dim too long?',
      recommendation: demoPacket().recommendation,
      exception_record: { needed: true, key_question: null, relevant_evidence: [], proposed_next_action: 'Accept the dimming and close the card.' },
      ...extra,
    },
  }
}

export function demoContext(extra: Partial<CardContext> = {}): CardContext {
  return {
    packet: demoPacket({ evidence: [demoComment('1', 'AC-01: lamp.mp4 shows the menu opening at 0:12 while the lamp stays blue.')] }),
    verdict: demoVerdict(),
    media: [demoMedia('5001', 'lamp.mp4')],
    ...extra,
  }
}
