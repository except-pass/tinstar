import {
  rankReviewQueueCard,
  type ReviewPacket,
  type ReviewerVerdictRef,
  type ReviewRecordKind,
} from '../../shared/reviewPacket'
import {
  LIVE_ACTIONS_OFF_MESSAGE,
  TINSNIPS_API_SCHEMA,
  tinsnipsQueueAnswerSchema,
  type TinsnipsCardAnswer,
  type TinsnipsQueueAnswer,
  type TinsnipsQueueCard,
  type TinsnipsReviewRun,
} from '../../shared/tinsnipsApi'
import type { CardSource } from './source'
import type { TinsnipsStore } from './store'

function mediaStatus(packet: ReviewPacket): TinsnipsQueueCard['media_status'] {
  if (packet.evidence.some(item => item.access.status === 'inaccessible')) return 'inaccessible'
  if (packet.findings.some(item => item.state === 'stale')) return 'stale'
  if (packet.findings.some(item => item.state === 'not_generated')) return 'failed'
  if (packet.evidence.every(item => item.media.length === 0)) return 'missing'
  return 'available'
}

function idleRun(cardKey: string, packetVersion: string | null): TinsnipsReviewRun {
  return {
    card_key: cardKey,
    state: 'idle',
    kind: null,
    message: null,
    started_at: null,
    finished_at: null,
    packet_version: packetVersion,
  }
}

export async function buildQueueAnswer(input: {
  source: CardSource
  store: TinsnipsStore
  liveActions: boolean
  snapshotId?: string
  now?: () => string
}): Promise<TinsnipsQueueAnswer> {
  const now = input.now ?? (() => new Date().toISOString())
  const listed = await input.source.listReviewCards()
  const cards: TinsnipsQueueCard[] = []
  for (const target of listed.targets) {
    let packet: ReviewPacket | null = null
    let readStatus: TinsnipsQueueCard['read_status'] = 'found'
    let hold: string | null = null
    try {
      packet = await input.source.readPacket(target)
      hold = input.source.readHold ? await input.source.readHold(target) : null
    } catch (error) {
      readStatus = 'failed'
      hold = error instanceof Error ? error.message : 'Card read failed'
    }
    const verdict = input.store.latestVerdict(target.key)
    const ranked = rankReviewQueueCard({ packet, readStatus, verdict, hold })
    const skip = input.store.skip(target.key) as { path?: TinsnipsQueueCard['skip_path'] } | null
    cards.push({
      card_key: target.key,
      card_title: packet?.card_title ?? target.title,
      review_cycle_id: packet?.review_cycle_id ?? null,
      packet_version: packet?.packet_version ?? null,
      build_revision: packet?.build.revision ?? null,
      bucket: ranked.bucket,
      eligible: ranked.eligible && skip?.path !== 'later',
      destination: ranked.destination,
      remaining_question: packet?.recommendation.remaining_question ?? hold,
      hold,
      skip_path: skip?.path ?? null,
      media_status: packet ? mediaStatus(packet) : 'missing',
      record_kind: input.source.kind,
      record_label: input.source.label,
      verdict_currency: ranked.verdict_currency,
      read_status: readStatus,
    })
  }

  const answer: TinsnipsQueueAnswer = {
    schema: TINSNIPS_API_SCHEMA,
    snapshot_id: input.snapshotId ?? `snap-${now().replace(/[:.]/g, '-')}`,
    taken_at: now(),
    scope: input.source.kind,
    coverage: {
      complete: listed.complete,
      expected: listed.expected,
      read: cards.length,
      reason: listed.complete ? null : (listed.reason ?? 'Queue coverage is incomplete'),
    },
    counts: {
      needs_input: cards.filter(card => card.bucket === 'needs_input').length,
      recommended: cards.filter(card => card.bucket === 'recommended').length,
      gathering: cards.filter(card => card.bucket === 'gathering').length,
    },
    live_actions_enabled: input.liveActions,
    live_actions_notice: input.liveActions ? null : LIVE_ACTIONS_OFF_MESSAGE,
    cards,
  }
  return tinsnipsQueueAnswerSchema.parse(answer)
}

export async function buildCardAnswer(input: {
  source: CardSource
  store: TinsnipsStore
  liveActions: boolean
  cardKey: string
  snapshotId: string
}): Promise<TinsnipsCardAnswer> {
  const listed = await input.source.listReviewCards()
  const target = listed.targets.find(item => item.key === input.cardKey)
  if (!target) throw new Error(`Card ${input.cardKey} is not in the current queue`)
  const packet = await input.source.readPacket(target)
  const verdict = input.store.latestVerdict(target.key)
  const ranked = rankReviewQueueCard({
    packet,
    readStatus: 'found',
    verdict,
    hold: input.source.readHold ? await input.source.readHold(target) : null,
  })
  const skip = input.store.skip(target.key) as { path?: TinsnipsCardAnswer['skip_path'] } | null
  const storedChapters = input.store.chapters(target.key)
  return {
    schema: TINSNIPS_API_SCHEMA,
    snapshot_id: input.snapshotId,
    record_kind: input.source.kind,
    record_label: input.source.label,
    packet,
    verdict,
    verdict_currency: ranked.verdict_currency,
    chapters: storedChapters as TinsnipsCardAnswer['chapters'],
    media: input.source.listMedia
      ? await input.source.listMedia(target, packet)
      : packet.evidence.flatMap(item => item.media.map((media, index) => ({
        media_id: `${item.evidence_id}-${index + 1}`,
        card_key: packet.card_key,
        filename: media.caption.slice(0, 256) || item.evidence_id,
        mime_type: media.kind === 'video' ? 'video/mp4' : media.kind === 'image' ? 'image/png' : 'application/octet-stream',
        size_bytes: null,
        duration_s: null,
        access: item.access.status,
        access_reason: item.access.reason,
        current: item.build_revision === packet.build.revision,
        media_url: `/api/tinsnips/media/${encodeURIComponent(packet.card_key)}/${encodeURIComponent(`${item.evidence_id}-${index + 1}`)}`,
      }))),
    history: [{
      entry_id: `assembled-${packet.packet_version}`,
      at: packet.assembled_at,
      kind: 'assembled',
      summary: `Packet ${packet.packet_version} assembled for review cycle ${packet.review_cycle_id}.`,
    }],
    review_run: input.store.reviewRun(target.key) ?? idleRun(target.key, packet.packet_version),
    evidence_requests: packet.evidence_requests,
    skip_path: skip?.path ?? null,
    live_actions_enabled: input.liveActions,
    voice_available: true,
    voice_notice: null,
  }
}

export type { ReviewerVerdictRef }
