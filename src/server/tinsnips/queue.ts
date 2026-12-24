import {
  rankReviewQueueCard, reviewFindingSchema, reviewerVerdictCurrency, evidenceItemSchema,
  commentAddedSince, COMMENT_ADDED_MESSAGE,
  type EvidenceRequest,
  type ReviewPacket,
  type ReviewerVerdictRef,
} from '../../shared/reviewPacket'
import {
  LIVE_ACTIONS_OFF_MESSAGE,
  TINSNIPS_API_SCHEMA,
  tinsnipsCardAnswerSchema,
  tinsnipsChapterSchema,
  tinsnipsQueueAnswerSchema,
  type TinsnipsCardAnswer,
  type TinsnipsChapter,
  type TinsnipsHold,
  type TinsnipsQueueAnswer,
  type TinsnipsQueueCard,
  type TinsnipsReviewRun,
} from '../../shared/tinsnipsApi'
import { ownerDecision, QUESTION_INCOMPLETE } from '../../shared/ownerDecision'
import { runWithConcurrency } from '../inspector/reader'
import { findHold } from './chapters/written'
import { approvalDestination } from './hold'
import { inspectorChecks } from './findings'
import { inspectorPlan, inspectorProvedAll } from './inspectorPlan'
import { openDecision, type OpenRelease } from './openPoints'
import { matchSavedInput } from './savedInput'
import { faultLine, TinsnipsNotFoundError } from './errors'
import { buildPresentationOverlay, cardArea, packetMediaFallback } from './overlay'
import type { CardSource, CardFacts } from './source'
import type { TinsnipsStore } from './store'
import type { ChapterService } from './chapters/service'
import { releasedResults } from './config'
import { cardVoiceState } from './voice'
import { getConfigRoot } from '../configRoot'
import { cardReady, releasedNote } from './ready'
import { loadTinsnipsConfigSync, liveActionAllowed } from './config'
import { preparedChapter, preparedClip, preparedPosterUrl } from './prepared'

/** Clips help to read a card. Without them the card stays open. */
function readClips<T>(cardKey: string, read: () => T): T | undefined {
  try {
    return read()
  } catch (error) {
    console.error('Clips could not be read for', cardKey, faultLine(error))
  }
}

export function cardHold(packet: ReviewPacket, own?: TinsnipsHold | null): TinsnipsHold | null {
  if (own) return own
  const comment = findHold(packet)
  return comment ? { kind: 'blocker', text: comment.text } : null
}

function actionWords(text: string) {
  return text.toLowerCase().replace(/^(?:we|i) /, '').replace(/[.!]$/, '')
    .replace(/\b(?:the|a|an)\s+/g, '').replace(/\b(\w{3,}?)(?:ing|ed)\b/g, '$1')
    .replace(/^(.+) (?:was|were|has been|have been) (\w+)$/, '$2 $1')
}

export function rankCard(input: Parameters<typeof rankReviewQueueCard>[0] & { release?: OpenRelease }) {
  const rank = rankReviewQueueCard(input)
  if (input.packet && input.readStatus === 'found' && inspectorProvedAll(input.packet, input.verdict, input.hold))
    Object.assign(rank, { bucket: 'recommended', eligible: true, destination: input.verdict!.recommendation.destination })
  const open = input.packet && input.readStatus === 'found' ? openDecision(input.packet, input.verdict, input.release, input.hold) : null
  // Never recommended and never offered with other cards. Inspector's question to the worker is not one for the owner.
  if (open) return { ...rank, bucket: 'needs_input' as const, eligible: false, destination: open.destination as string | null,
    decision: null, blocker: null, approvalText: open.approvalText, openText: open.text }
  // A new owner question takes priority even when the worker packet still says gathering.
  if (rank.verdict_currency === 'current' && input.verdict?.recommendation.action === 'return') {
    rank.bucket = 'needs_input'
    rank.eligible = false
  }
  const verdict = rank.verdict_currency === 'current' ? input.verdict : null
  const decision = ownerDecision(verdict)
  const failed = input.packet?.findings.some(item => item.state === 'fail') || verdict?.recommendation.action === 'return'
    || (Array.isArray(verdict?.findings) && verdict.findings.some(item => item?.state === 'fail'))
  let destination = verdict ? approvalDestination(rank.destination) : null
  let blocker = input.hold || (failed ? 'A check failed.' : null)
  if (decision && verdict?.recommendation.action !== 'gathering') {
    rank.bucket = 'needs_input'
    rank.eligible = false
    const question = decision.question ?? ''
    const release = (verdict?.model_draft as { needs_release?: unknown } | undefined)?.needs_release
    const choice = input.packet?.owner_choice
    destination = typeof release === 'boolean' ? release ? 'Waiting for Prod Release' : 'Done' : null
    if (choice) destination = choice.kind === 'ship' && (!destination || destination === choice.destination)
      ? approvalDestination(choice.destination) : null
    const done = decision.what_was_done
    const original = (typeof verdict?.open_question === 'string' && verdict.open_question.trim() || verdict?.recommendation.remaining_question || '').split(/\r?\n/)[0]!
    const subject = question.match(/^(?:do|would|can|could) you (?:approve|accept|allow|authori[sz]e) (.+)\?$/i)?.[1]
    const accepts = /^(?:is|are) (?:a|an|the|this|these|that|those|our) .+ (?:acceptable|all right|okay|ok)(?: as is)?\?$/i.test(question)
      || /^should (?:the|this) (?:result|work|card) be accepted(?: as is)?\?$/i.test(question)
      || /^does (?:the|this) .+ (?:feel|look) (?:balanced|acceptable|right)\?$/i.test(question)
    const completed = Boolean(done && /(?:^(?:(?:we|i) )?|\b(?:was|were|have|has|been) )(?:\w{2,}ed|done|built|made|set|put|sent|written|shown|run|cut|kept)\b/i.test(done)
      && !/\b(?:not|never|pending|planned|will|should|would|could|may|must|proposed|awaiting|needs?|yet|before|if|requested|intended|scheduled)\b|n't\b|\?/i.test(done))
    const sameAction = done && completed && subject && (
      /^(?:do|would|can|could) you (?:approve|accept|allow|authori[sz]e) (?:this action|the action shown below)\?$/i.test(original)
      || actionWords(subject) === actionWords(done))
    const existing = accepts && (!done || completed) && !/\b(?:to|if|after|before|once|when|permission|proposed|planned|future|next|pending|upcoming)\b/i.test(question)
    if (/\bor\b|\?.+\?|^(?:which|what)\b/i.test([question, ...decision.details].join(' ')) || decision.open_points.length) blocker = 'A choice is needed.'
    else if (!decision.answerable) blocker = QUESTION_INCOMPLETE
    else if (decision.asks !== 'owner' || (!existing && !sameAction)) blocker ??= 'The requested action is not recorded as done.'
    else if (!destination) blocker ??= 'The approval destination is unknown.'
  }
  if (blocker) destination = null
  if (rank.eligible && (input.verdict?.doubt || !destination || destination !== input.verdict?.recommendation.destination)) {
    rank.eligible = false
    rank.bucket = 'needs_input'
    destination = null
  }
  const action = decision?.what_was_done ?? decision?.question
  const approvalText = destination && action ? `Approve accepts “${action}” and moves this card to ${destination}.` : null
  return { ...rank, destination, decision, blocker, approvalText, openText: null }
}

export function clipResult(packet: ReviewPacket, verdict: ReviewerVerdictRef | null) {
  return verdict && reviewerVerdictCurrency(packet, verdict) === 'current' ? verdict.logged_at : 'stale'
}

export function staleReason(packet: ReviewPacket | null, verdict: ReviewerVerdictRef | null): string | null {
  return packet && verdict && verdict.packet_version === packet.packet_version
    && verdict.review_cycle_id === packet.review_cycle_id && commentAddedSince(packet, verdict) ? COMMENT_ADDED_MESSAGE : null
}

/** A copy is only worth keeping when it is complete and nothing outside the card can change it. */
function reusable(packet: ReviewPacket, hold: TinsnipsHold | null, facts: CardFacts | null, readsFacts: boolean) {
  const notes = packet.coverage_notes as { attachments_status?: string } | undefined
  return hold?.kind !== 'unreadable' && packet.read_failed !== true && notes?.attachments_status !== 'unavailable'
    && !packet.evidence.some(item => item.source.kind === 'jira_attachment' && item.access.status === 'inaccessible')
    && (facts ? !facts.has_blocker : !readsFacts)
}

export function reviewedPacket(card: ReviewPacket, verdict: ReviewerVerdictRef | null, requests: EvidenceRequest[] = []): ReviewPacket {
  const raw = !requests.length ? card : { ...card, evidence_requests: [
    ...card.evidence_requests.filter(item => !requests.some(request => request.request_id === item.request_id)), ...requests,
  ] }
  if (!verdict || reviewerVerdictCurrency(raw, verdict) !== 'current' || !Array.isArray(verdict.findings)) return raw
  const found = inspectorPlan(raw, verdict)
  const findings = found?.findings ?? raw.findings.map(original => {
    const result = reviewFindingSchema.safeParse((verdict.findings as ReviewPacket['findings']).find(item => item.criterion_id === original.criterion_id))
    if (!result.success || original.state === 'fail' || original.state === 'waived') return original
    return result.data
  })
  const evidence = new Map(raw.evidence.map(item => [item.evidence_id, item]))
  for (const item of evidenceItemSchema.array().parse(verdict.opened_evidence ?? [])) {
    if (item.reported_by.startsWith('inspector:') && !evidence.has(item.evidence_id)) evidence.set(item.evidence_id, item)
  }
  return { ...raw, plan: found?.plan ?? raw.plan, findings, evidence: [...evidence.values()], recommendation: verdict.recommendation }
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

export interface QueueCopy {
  lastEdited: string
  packet: ReviewPacket
  facts: CardFacts | null
  hold: TinsnipsHold | null
}

export async function buildQueueAnswer(input: {
  source: CardSource
  store: TinsnipsStore
  released?: Record<string, string>
  /** The releases that name open points. */
  open?: Record<string, OpenRelease>
  liveActions: boolean
  snapshotId?: string
  now?: () => string
  clips?: ChapterService
  onListed?: (count: number) => void
  copies?: Map<string, QueueCopy>
  previous?: Map<string, QueueCopy>
  packets?: Map<string, ReviewPacket>
  root?: string
  liveActionCards?: string[] | null
}): Promise<TinsnipsQueueAnswer> {
  const root = input.root ?? getConfigRoot()
  const released = input.source.kind === 'live' ? input.released ?? releasedResults(root) : undefined
  const now = input.now ?? (() => new Date().toISOString())
  const listed = await input.source.listReviewCards().catch(() => ({
    targets: [], complete: false, expected: null, reason: 'Queue search failed',
  }))
  input.onListed?.(listed.targets.length)
  const cards = await runWithConcurrency(listed.targets, 6, async (target): Promise<TinsnipsQueueCard> => {
    const live = input.source.kind === 'live'
    const saved = input.store.latestVerdict(target.key, target.id, released)
    const ready = cardReady(target.key, saved, released, live)
    const allowed = input.source.kind === 'isolated' || (input.liveActionCards == null
      ? input.liveActions
      : input.liveActions && input.liveActionCards.includes(target.key))
    if (!ready) {
      return {
        card_key: target.key,
        card_title: target.title,
        contract_version: null,
        target_id: target.id,
        verdict_at: saved?.logged_at ?? null,
        area: '',
        poster_url: null,
        card_url: null,
        review_cycle_id: null,
        packet_version: null,
        build_revision: null,
        bucket: 'gathering',
        eligible: false,
        destination: null,
        remaining_question: null,
        owner_question: null,
        question_incomplete: false,
        hold: null,
        skip_path: null,
        media_status: 'missing',
        record_kind: input.source.kind,
        record_label: input.source.label,
        verdict_currency: saved ? 'stale' : 'missing',
        verdict_stale_reason: null,
        read_status: 'found',
        live_action_allowed: allowed,
      }
    }
    let packet: ReviewPacket | null = null
    let readStatus: TinsnipsQueueCard['read_status'] = 'found'
    let hold: TinsnipsHold | null = null
    let readReason: string | null = null
    let facts: CardFacts | null = null
    const previous = input.previous?.get(target.id)
    try {
      if (listed.complete && target.lastEdited && previous?.lastEdited === target.lastEdited && previous.packet.card_key === target.key) {
        packet = previous.packet
        facts = previous.facts
        hold = previous.hold
      } else {
        packet = await input.source.readPacket(target)
        hold = cardHold(packet, await input.source.readHold?.(target))
        facts = await input.source.readFacts?.(target).catch(() => null) ?? null
      }
      if (target.lastEdited && reusable(packet, hold, facts, Boolean(input.source.readFacts)))
        input.copies?.set(target.id, { lastEdited: target.lastEdited, packet, facts, hold })
      input.packets?.set(target.key, packet)
    } catch {
      readStatus = 'failed'
      readReason = 'This card could not be read.'
    }
    const latest = input.store.latestVerdict(target.key, target.id, released)
    const verdict = packet ? await matchSavedInput(input.source, input.store, target, packet, latest) : latest
    const hidden = released && !verdict
    const note = releasedNote(target.key, verdict, released, live)
    const revision = packet?.build.revision
    const picture = packet?.evidence.find(item => item.source.kind === 'jira_attachment'
      && item.access.status === 'available' && item.media.some(media => media.kind === 'image')
      && (item.build_revision === 'unreported' || revision === 'unreported' || item.build_revision === revision))
    const prepared = live ? preparedClip(target.key, verdict?.logged_at, root) : null
    const clipMedia = !picture && !prepared && packet && verdict && input.clips && input.source.listMedia
      ? await input.source.listMedia(target, packet).catch(() => []) : []
    const chapters = !prepared && packet && verdict ? readClips(target.key, () =>
      input.clips?.chapters(target.key, packet!.packet_version, clipMedia, clipResult(packet!, verdict))) : undefined
    const poster = prepared?.posterPath ? preparedPosterUrl(target.key)
      : picture
      ? `/api/tinsnips/media/${encodeURIComponent(target.key)}/${encodeURIComponent(picture.source.id)}?poster=1`
      : chapters?.find(item => item.current && item.poster_url)?.poster_url
    const clipUrl = prepared
      ? `/api/tinsnips/media/${encodeURIComponent(target.key)}/prepared`
      : chapters?.find(item => item.current && item.media_url)?.media_url ?? null
    if (packet) packet = reviewedPacket(packet, verdict, input.store.requests(target.key, packet.review_cycle_id))
    const ranked = rankCard({ packet, readStatus, verdict, hold: hold?.text ?? null, release: input.open?.[target.key] })
    const skip = packet && input.store.skip(target.key, packet.review_cycle_id, packet.packet_version)
    const skipped = Boolean(skip)
    return {
      card_key: target.key,
      card_title: packet?.card_title ?? target.title,
      contract_version: packet?.contract_version ?? null,
      target_id: target.id,
      verdict_at: verdict?.logged_at ?? null,
      area: facts?.area ? cardArea(facts.area) : '',
      poster_url: input.source.kind === 'live' ? poster ?? null : null,
      clip_url: input.source.kind === 'live' ? clipUrl : null,
      prepared_title: prepared?.title ?? null,
      owner_note: note,
      card_url: facts?.card_url ?? null,
      review_cycle_id: packet?.review_cycle_id ?? null,
      packet_version: packet?.packet_version ?? null,
      build_revision: packet?.build.revision ?? null,
      bucket: hidden ? 'gathering' : skipped ? 'needs_input' : ranked.bucket,
      eligible: !hidden && !skipped && ranked.eligible,
      destination: approvalDestination(ranked.destination),
      remaining_question: hidden || ranked.openText ? null : ranked.decision?.answerable === false ? QUESTION_INCOMPLETE
        : ranked.decision?.question ?? packet?.recommendation.remaining_question ?? readReason,
      approval_text: ranked.approvalText,
      open_text: ranked.openText,
      owner_question: ranked.decision?.question ?? null,
      question_incomplete: ranked.decision?.answerable === false,
      hold: hidden ? null : hold,
      skip_path: hidden ? null : skip?.path ?? null,
      media_status: packet ? mediaStatus(packet) : 'missing',
      record_kind: input.source.kind,
      record_label: input.source.label,
      verdict_currency: ranked.verdict_currency,
      verdict_stale_reason: staleReason(packet, verdict),
      read_status: readStatus,
      live_action_allowed: allowed,
    }
  })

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
    live_actions_enabled: input.source.kind === 'isolated' ? input.liveActions
      : input.liveActions && Boolean(input.liveActionCards?.length),
    live_actions_notice: (input.source.kind === 'isolated' ? input.liveActions
      : input.liveActions && Boolean(input.liveActionCards?.length)) ? null : LIVE_ACTIONS_OFF_MESSAGE,
    cards,
  }
  return tinsnipsQueueAnswerSchema.parse(answer)
}

export async function buildCardAnswer(input: {
  source: CardSource
  store: TinsnipsStore
  released?: Record<string, string>
  /** The releases that name open points. */
  open?: Record<string, OpenRelease>
  liveActions: boolean
  cardKey: string
  snapshotId: string
  /** Clips made from the live card. Without it the stored sample chapters are used. */
  clips?: ChapterService
  root?: string
}): Promise<TinsnipsCardAnswer> {
  const released = input.source.kind === 'live' ? input.released ?? releasedResults(input.root ?? getConfigRoot()) : undefined
  const target = await resolveCardTarget(input.source, input.cardKey)
  if (!target) throw new TinsnipsNotFoundError(`Card ${input.cardKey} is not in the current queue`)
  const raw = await input.source.readPacket(target)
  const live = input.source.kind === 'live'
  const saved = await matchSavedInput(input.source, input.store, target, raw, input.store.latestVerdict(target.key, target.id, released))
  const note = releasedNote(target.key, saved, released, live)
  const verdict = live && !note ? null : saved
  const hidden = live && !note
  const packet: ReviewPacket = hidden ? { ...raw, recommendation: { ...raw.recommendation, action: 'gathering',
    eligible: false, destination: null, remaining_question: null, intent: 'Still gathering evidence.', blockers: [] } }
    : reviewedPacket(raw, verdict, input.store.requests(target.key, raw.review_cycle_id))
  const hold = hidden ? null : cardHold(raw, await input.source.readHold?.(target))
  const facts = input.source.readFacts ? await input.source.readFacts(target) : null
  const ranked = rankCard({
    packet,
    readStatus: 'found',
    verdict,
    hold: hold?.text ?? null,
    release: input.open?.[target.key],
  })
  const skip = input.store.skip(target.key, packet.review_cycle_id, packet.packet_version)
  const skipped = Boolean(skip)
  const media = input.source.listMedia
    ? await input.source.listMedia(target, packet)
    : packetMediaFallback(packet)
  const run = input.store.reviewRun(target.key)
  const clips = readClips(target.key, () => {
    if (hidden) return { chapters: [], notes: [], unavailable_reason: undefined }
    const prepared = live ? preparedClip(target.key, verdict?.logged_at, input.root ?? getConfigRoot()) : null
    if (prepared) {
      return { chapters: [preparedChapter(target.key, prepared)], notes: [], unavailable_reason: undefined }
    }
    if (input.clips) {
      const made = input.clips.read(target.key, packet.packet_version, media, clipResult(packet, verdict))
      tinsnipsChapterSchema.array().parse(made.chapters)
      return made
    }
    // Stored sample chapters lack the live service's check of the original.
    const saved = tinsnipsChapterSchema.array().parse(input.store.chapters(target.key, packet.packet_version))
    const chapters = saved.map(chapter => {
      if (!chapter.current || !chapter.original_url) return chapter
      const original = media.find(item => item.media_url === chapter.original_url)
      if (original?.current && original.access === 'available') return chapter
      return { ...chapter, current: false, voice_available: false, blocks: undefined,
        original_url: null, media_url: null, fallback_reason: 'access_denied' as const }
    })
    return { chapters, notes: [], unavailable_reason: undefined }
  }) ?? { chapters: [], notes: [], unavailable_reason: 'The saved clip could not be read.' }
  const storedChapters: TinsnipsChapter[] = clips.chapters
  const voice = cardVoiceState(storedChapters)
  const prepared = live ? preparedClip(target.key, verdict?.logged_at, input.root ?? getConfigRoot()) : null
  return tinsnipsCardAnswerSchema.parse({
    schema: TINSNIPS_API_SCHEMA,
    snapshot_id: input.snapshotId,
    record_kind: input.source.kind,
    record_label: input.source.label,
    packet,
    area: facts?.area ? cardArea(facts.area) : '',
    presentation: buildPresentationOverlay({
      description: facts?.description,
      workerFindings: raw.findings,
      packet,
      verdict: ranked.verdict_currency === 'current' ? verdict : null,
      chapters: storedChapters,
      media,
      area: facts?.area,
      cardUrl: facts?.card_url,
      parent: facts?.parent ?? null,
    }),
    verdict,
    verdict_currency: ranked.verdict_currency,
    verdict_stale_reason: staleReason(packet, verdict),
    bucket: hidden ? 'gathering' : skipped ? 'needs_input' : ranked.bucket,
    eligible: !hidden && !skipped && ranked.eligible,
    destination: approvalDestination(ranked.destination),
    hold,
    decision: ranked.decision,
    owner_note: note,
    prepared_title: prepared?.title ?? null,
    approval_text: ranked.approvalText,
    open_text: ranked.openText,
    approval_blocker: hidden ? null : ranked.blocker,
    worker_findings: raw.findings.filter(item => item.basis === 'reported'),
    checks: verdict && ranked.verdict_currency === 'current' ? inspectorChecks({ ...packet, plan: raw.plan }, verdict, media) : [],
    coverage: Array.isArray(packet.read_gaps) && packet.read_gaps.length
      ? { complete: false, expected: 1, read: 1, reason: packet.read_gaps.join('; ') }
      : { complete: true, expected: 1, read: 1, reason: null },
    chapters: storedChapters,
    chapter_notes: clips.notes,
    chapter_unavailable_reason: clips.unavailable_reason,
    media,
    history: [{
      entry_id: `assembled-${packet.packet_version}`,
      at: packet.assembled_at,
      kind: 'assembled',
      summary: `Card ${packet.packet_version} assembled for this review.`,
    }, ...(run?.finished_at ? [{ entry_id: String(run.revision_id ?? run.finished_at), at: run.finished_at,
      kind: 'reviewed', summary: run.message ?? 'Review finished.' }] : [])],
    review_run: run?.packet_version === packet.packet_version ? run : idleRun(target.key, packet.packet_version),
    evidence_requests: packet.evidence_requests,
    skip_path: hidden ? null : skip?.path ?? null,
    live_actions_enabled: input.liveActions && (input.source.kind === 'isolated'
      || liveActionAllowed(loadTinsnipsConfigSync(input.root ?? getConfigRoot()), target.key)),
    voice_available: voice.voice_available,
    voice_notice: voice.voice_notice,
  })
}

export type { ReviewerVerdictRef }
