import {
  rankReviewQueueCard,
  type ReviewPacket,
  type ReviewerVerdictRef,
} from '../../shared/reviewPacket'
import {
  LIVE_ACTIONS_OFF_MESSAGE,
  TINSNIPS_API_SCHEMA,
  tinsnipsCardAnswerSchema,
  tinsnipsQueueAnswerSchema,
  type TinsnipsCardAnswer,
  type TinsnipsHold,
  type TinsnipsQueueAnswer,
  type TinsnipsQueueCard,
  type TinsnipsReviewRun,
} from '../../shared/tinsnipsApi'
import { approvalDestination } from './hold'
import { TinsnipsNotFoundError } from './errors'
import { buildPresentationOverlay, cardArea, packetMediaFallback } from './overlay'
import type { CardSource } from './source'
import type { TinsnipsStore } from './store'
import { cardVoiceState } from './voice'

export function rankCard(input: Parameters<typeof rankReviewQueueCard>[0]) {
  const rank = rankReviewQueueCard(input)
  const failed = input.packet?.findings.some(finding => finding.state === 'fail')
  const destination = failed || input.hold ? null : approvalDestination(rank.destination)
  if (rank.eligible && (!destination || destination !== input.verdict?.recommendation.destination)) {
    return { ...rank, destination: null, eligible: false, bucket: 'needs_input' as const }
  }
  return { ...rank, destination }
}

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

export async function resolveCardTarget(source: CardSource, cardKey: string) {
  if (source.resolveCard) return source.resolveCard(cardKey)
  const listed = await source.listReviewCards()
  return listed.targets.find(item => item.key === cardKey) ?? null
}

export async function buildQueueAnswer(input: {
  source: CardSource
  store: TinsnipsStore
  liveActions: boolean
  snapshotId?: string
  now?: () => string
  packets?: Map<string, ReviewPacket>
}): Promise<TinsnipsQueueAnswer> {
  const now = input.now ?? (() => new Date().toISOString())
  const listed = await input.source.listReviewCards().catch(() => ({
    targets: [], complete: false, expected: null, reason: 'Queue search failed',
  }))
  const cards: TinsnipsQueueCard[] = []
  for (const target of listed.targets) {
    let packet: ReviewPacket | null = null
    let readStatus: TinsnipsQueueCard['read_status'] = 'found'
    let hold: TinsnipsHold | null = null
    let readReason: string | null = null
    try {
      packet = await input.source.readPacket(target)
      input.packets?.set(target.key, packet)
      hold = input.source.readHold ? await input.source.readHold(target) : null
    } catch {
      readStatus = 'failed'
      readReason = 'This card could not be read.'
    }
    const facts = input.source.readFacts ? await input.source.readFacts(target).catch(() => null) : null
    const verdict = input.store.latestVerdict(target.key)
    const ranked = rankCard({ packet, readStatus, verdict, hold: hold?.text ?? null })
    const skip = input.store.skip(target.key) as { path?: TinsnipsQueueCard['skip_path'] } | null
    const later = skip?.path === 'later'
    cards.push({
      card_key: target.key,
      card_title: packet?.card_title ?? target.title,
      area: cardArea(facts?.area),
      card_url: facts?.card_url ?? null,
      review_cycle_id: packet?.review_cycle_id ?? null,
      packet_version: packet?.packet_version ?? null,
      build_revision: packet?.build.revision ?? null,
      bucket: later ? 'needs_input' : ranked.bucket,
      eligible: later ? false : ranked.eligible,
      destination: approvalDestination(ranked.destination),
      remaining_question: packet?.recommendation.remaining_question ?? readReason,
      hold,
      skip_path: skip?.path ?? null,
      media_status: packet ? mediaStatus(packet) : 'missing',
      record_kind: input.source.kind,
      record_label: input.source.label,
      verdict_currency: ranked.verdict_currency,
      read_status: readStatus,
    })
  }

  const read = cards.filter(card => card.read_status === 'found').length
  const complete = listed.complete && read === cards.length && (listed.expected === null || read === listed.expected)
  const takenAt = now()
  const answer: TinsnipsQueueAnswer = {
    schema: TINSNIPS_API_SCHEMA,
    snapshot_id: input.snapshotId ?? `snap-${input.source.kind}-${takenAt.replace(/[:.]/g, '-')}-${Math.random().toString(36).slice(2, 8)}`,
    taken_at: takenAt,
    scope: input.source.kind,
    coverage: {
      complete,
      expected: listed.expected,
      read,
      reason: complete ? null : (listed.reason ?? 'Queue coverage is incomplete'),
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
  packet?: ReviewPacket | null
}): Promise<TinsnipsCardAnswer> {
  const target = await resolveCardTarget(input.source, input.cardKey)
  if (!target) throw new TinsnipsNotFoundError(`Card ${input.cardKey} is not in the current queue`)
  const packet = input.packet ?? await input.source.readPacket(target)
  const hold = input.source.readHold ? await input.source.readHold(target) : null
  const facts = input.source.readFacts ? await input.source.readFacts(target) : null
  const verdict = input.store.latestVerdict(target.key)
  const ranked = rankCard({
    packet,
    readStatus: 'found',
    verdict,
    hold: hold?.text ?? null,
  })
  const skip = input.store.skip(target.key) as { path?: TinsnipsCardAnswer['skip_path'] } | null
  const later = skip?.path === 'later'
  const storedChapters = input.store.chapters(target.key) as TinsnipsCardAnswer['chapters']
  const media = input.source.listMedia
    ? await input.source.listMedia(target, packet)
    : packetMediaFallback(packet)
  const voice = cardVoiceState(storedChapters)
  return tinsnipsCardAnswerSchema.parse({
    schema: TINSNIPS_API_SCHEMA,
    snapshot_id: input.snapshotId,
    record_kind: input.source.kind,
    record_label: input.source.label,
    packet,
    presentation: buildPresentationOverlay({
      packet,
      chapters: storedChapters,
      media,
      area: facts?.area,
      cardUrl: facts?.card_url,
      parent: facts?.parent ?? null,
    }),
    verdict,
    verdict_currency: ranked.verdict_currency,
    bucket: later ? 'needs_input' : ranked.bucket,
    eligible: later ? false : ranked.eligible,
    destination: approvalDestination(ranked.destination),
    hold,
    coverage: { complete: true, expected: 1, read: 1, reason: null },
    chapters: storedChapters,
    media,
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
    voice_available: voice.voice_available,
    voice_notice: voice.voice_notice,
  })
}

export type { ReviewerVerdictRef }
