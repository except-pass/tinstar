import { snipVersionId } from '../../shared/snipVersion'
import { fileHash } from './corpus'
import { ownerOnlyCriterion } from '../../shared/ownerReservation'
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
  type TinsnipsMediaDescriptor,
  type TinsnipsQueueAnswer,
  type TinsnipsQueueCard,
  type TinsnipsReviewRun,
  type TinsnipsTopic,
  type TinsnipsTopicCard,
} from '../../shared/tinsnipsApi'
import { QUESTION_INCOMPLETE } from '../../shared/ownerDecision'
import { runWithConcurrency, type InspectorCardTarget } from '../inspector/reader'
import { findHold } from './chapters/written'
import { buildRelation, evidenceFor, proofBuildProvenance, sourceBuild } from './chapters/plan'
import { approvalDestination } from './hold'
import { inspectorChecks } from './findings'
import {
  inspectorPlan,
  inspectorProvedAll,
  reviewDecision,
  reportedFailClearedByBothLooks,
  type SecondLookCriterionConfirmation,
} from './inspectorPlan'
import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { readOwnerNote } from '../../shared/ownerNote'
import { matchSavedInput, textChanged, textVersion } from './savedInput'
import { faultLine, TinsnipsNotFoundError, TinsnipsReadError } from './errors'
import { buildPresentationOverlay, cardArea, packetMediaFallback } from './overlay'
import type { CardSource, CardFacts, CardListResult } from './source'
import { hasPlacement, type IntakeVerdictRecord, type TinsnipsStore } from './store'
import type { ChapterService } from './chapters/service'
import { cardVoiceState } from './voice'
import { getConfigRoot } from '../configRoot'
import { loadTinsnipsConfigSync, liveActionAllowed } from './config'
import { preparedChapter, preparedClip } from './prepared'
import { groupTopics, sameComments, type TopicEntry } from './topics'
import { evaluateBulkRule } from './bulkRule'
import { canonicalVerdictForHash } from './verdictMedia'

interface Waiting { key: string; go: () => void }
let sourceReads = 0
const openingWait: Waiting[] = []
const priorityWait: Waiting[] = []
const otherWait: Waiting[] = []

/**
 * At most two cards are read at once for openings, warming and queue rows, and an opening goes first.
 * Decision checks and clips read the source outside this limit. So does the topic reader, which has its own places.
 */
export async function withSourceRead<T>(key: string, read: () => Promise<T>, opening: boolean | 'queue' = false): Promise<T> {
  // Interactive card openings get extra concurrency so background warming or queue reads never stall a tap.
  const limit = opening === true ? 4 : 2
  if (sourceReads >= limit) {
    const queue = opening === true ? openingWait : opening === 'queue' ? priorityWait : otherWait
    await new Promise<void>(go => queue.push({ key, go }))
  } else {
    sourceReads++
  }
  try {
    return await read()
  } finally {
    const next = openingWait.shift() ?? (sourceReads <= 2 ? (priorityWait.shift() ?? otherWait.shift()) : undefined)
    if (next) next.go()
    else sourceReads--
  }
}

/** The owner opens a card whose read is still waiting in the line. */
export function openFirst(key: string) {
  for (const item of otherWait.splice(0)) (item.key === key ? openingWait : otherWait).push(item)
}

function fileBits(path: string): string {
  try {
    const stat = statSync(path)
    return `${stat.size}:${stat.mtimeMs}`
  } catch {
    return 'missing'
  }
}

/** Local things that shape one card. A build may rename packet_version and review_cycle_id, so those stay out. */
export function localInputs(cardKey: string, store: TinsnipsStore, root: string): string {
  const { packet_version: _version, review_cycle_id: _cycle, ...verdict } = store.latestVerdict(cardKey) ?? {}
  const prepared = join(root, 'prepared-clips')
  const meta = join(prepared, `${cardKey}.json`)
  let named: string[] = []
  try {
    const parsed = JSON.parse(readFileSync(meta, 'utf8')) as { video?: string; captions?: string; poster?: string }
    named = [parsed.video, parsed.captions, parsed.poster].filter(Boolean).map(name => `${name}:${fileBits(join(prepared, String(name)))}`)
  } catch { /* No prepared clip. */ }
  const intakeVerdict = store.latestIntakeVerdictForCard(cardKey)
  return JSON.stringify([verdict, intakeVerdict?.second_look?.checked_at ?? null, store.latestSnipRequest(cardKey), fileBits(meta), named,
    fileBits(join(root, 'tinsnips', 'chapters', 'cards', `${encodeURIComponent(cardKey)}.json`))])
}

/** Places recordings cited by the current verdict for the submitted build first while preserving order within tiers. */
function prioritizeCitedCurrentMedia(
  media: TinsnipsMediaDescriptor[],
  packet: ReviewPacket,
  verdict: ReviewerVerdictRef | null,
): TinsnipsMediaDescriptor[] {
  if (media.length <= 1) return media
  const submittedBuild = packet.build.revision
  const findings = (verdict?.findings ?? packet.findings) as Array<{ basis?: string; evidence_ids?: string[]; opened_proof?: string | null; note?: string | null }>
  const independent = findings.filter(f => f.basis === 'independent')
  const checkFindings = independent.length > 0 ? independent : findings
  const citedIds = new Set(checkFindings.flatMap(f => f.evidence_ids ?? []))
  const mentionedTexts = checkFindings.flatMap(f => [f.opened_proof ?? '', f.note ?? '']).filter(Boolean)

  const tierOf = (item: TinsnipsMediaDescriptor): number => {
    const ev = evidenceFor(packet, item)
    const build = sourceBuild(packet, item, media) ?? ev?.build_revision ?? null
    const buildRel = build ? buildRelation(build, submittedBuild) : 'unknown'
    const isCurrentBuild = buildRel === 'same'
      || (buildRel === 'unknown' && Boolean(submittedBuild) && item.filename.includes(submittedBuild))
    const isOldBuild = buildRel === 'different'
    const isCited = Boolean(
      (ev && citedIds.has(ev.evidence_id))
      || mentionedTexts.some(t => t.includes(item.filename) || t.includes(item.media_id)),
    )
    const usable = item.current && item.access === 'available'
    if (usable && isCited && isCurrentBuild) return 4
    if (usable && isCurrentBuild) return 3
    if (usable && isCited && !isOldBuild) return 2
    if (usable && !isOldBuild) return 1
    return 0
  }

  return media
    .map((item, idx) => ({ item, idx, tier: tierOf(item) }))
    .sort((a, b) => b.tier - a.tier || a.idx - b.idx)
    .map(entry => entry.item)
}

export function playbackMedia(packet: ReviewPacket, media: TinsnipsMediaDescriptor[], intake: IntakeVerdictRecord | null) {
  if (!intake || clipResult(packet, intake.verdict) === 'stale') return media
  return media.map(item => ({
    ...item,
    current: proofBuildProvenance({ packet, media, item, verdict: intake.verdict, secondLook: intake.second_look }).confirmedCurrent,
  }))
}

export async function cardHasReadyClip(input: {
  source: CardSource
  target: InspectorCardTarget
  packet: ReviewPacket
  verdict: ReviewerVerdictRef | null
  store: TinsnipsStore
  clips?: ChapterService
  root: string
}): Promise<boolean> {
  const live = input.source.kind === 'live'
  if (live && !input.packet.read_failed && preparedClip(input.target.key, input.verdict?.logged_at, input.root)) return true
  const media = input.clips && input.source.listMedia
    ? playbackMedia(input.packet, await input.source.listMedia(input.target, input.packet).catch(() => []), input.store.intakeVerdictForPacket(input.packet))
    : []
  const chapters = input.clips
    ? readClips(input.target.key, () => input.clips!.chapters(input.target.key, input.packet.packet_version, media, clipResult(input.packet, input.verdict))) ?? []
    : tinsnipsChapterSchema.array().parse(input.store.chapters(input.target.key, input.packet.packet_version))
  return chapters.some(ch => ch.current && Boolean(ch.media_url))
}

export function cardReadComplete(packet: ReviewPacket): boolean {
  if (packet.read_failed === true) return false
  const notes = packet.coverage_notes as { comments_complete?: boolean; comments_reason?: string; attachments_status?: string } | undefined
  if (notes?.attachments_status && notes.attachments_status !== 'available') return false
  if (packet.evidence.some(item => item.source.kind === 'jira_attachment' && item.access.status === 'inaccessible')) return false
  if (notes?.comments_complete === false && !/page cap|truncat/i.test(notes.comments_reason ?? '')) return false
  return true
}

export const isCardReadComplete = (packet: ReviewPacket | null | undefined, hold: TinsnipsHold | null): boolean =>
  Boolean(packet && cardReadComplete(packet) && hold?.kind !== 'unreadable')

/** Jira names no web address and no blocker state when it refused the facts. */
export const readComplete = (packet: ReviewPacket, hold: TinsnipsHold | null, facts: CardFacts | null, source: CardSource) =>
  isCardReadComplete(packet, hold) && (!source.jiraTarget || !source.readFacts
    || Boolean(facts?.card_url) || facts?.has_blocker !== undefined)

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

// Prepared files can arrive after the placement that supplies their result timestamp.
function placedSnipReady(verdict: ReviewerVerdictRef | null, hasClip: boolean) {
  return hasClip && (verdict as { placement?: { snip_requested?: boolean } } | null)?.placement?.snip_requested
}

const clipHashes = new Map<string, { stamp: string; hash: Promise<string> }>()
function clipHash(path: string) {
  const stat = statSync(path, { bigint: true })
  const stamp = [stat.ino, stat.size, stat.ctimeNs].join(':')
  const cached = clipHashes.get(path)
  if (cached?.stamp === stamp) return cached.hash
  const hash = fileHash(path).catch(error => { clipHashes.delete(path); throw error })
  clipHashes.set(path, { stamp, hash })
  return hash
}

async function shownVersion(packet: ReviewPacket, result: string, text: string, prepared: ReturnType<typeof preparedClip>,
  chapters: readonly { current: boolean; media_url?: string | null; media_id?: string | null }[], clips?: ChapterService) {
  try {
    const paths = prepared ? [prepared.videoPath] : chapters.filter(item => item.current && item.media_url)
      .map(item => item.media_id && clips?.clipPath(packet.card_key, item.media_id))
    const hashes = []
    for (const path of paths) {
      if (!path) return 'unknown'
      hashes.push(await clipHash(path))
    }
    return snipVersionId({ card_key: packet.card_key, review_cycle_id: packet.review_cycle_id,
      packet_version: packet.packet_version, result_version: result, text,
      clip_sha256: hashes.length > 1 ? createHash('sha256').update(JSON.stringify(hashes)).digest('hex') : hashes[0] })
  } catch { return 'unknown' }
}

export function resultVersion(verdict: ReviewerVerdictRef | null) {
  return createHash('sha256').update(JSON.stringify(canonicalVerdictForHash(verdict))).digest('hex')
}

export function rankCard(input: Parameters<typeof rankReviewQueueCard>[0] & {
  secondLook?: SecondLookCriterionConfirmation | null
}) {
  if (input.packet && input.verdict && (input.packet.read_failed || textChanged(input.packet, input.verdict)))
    return { bucket: 'gathering' as const, eligible: false, destination: null, verdict_currency: 'stale' as const,
      decision: null, blocker: null, approvalText: null, openText: null }
  const placement = (input.verdict as { placement?: { place?: string; doubt?: string | null } } | null)?.placement
  if (placement && (placement.place === 'individual' || placement.place === 'bulk')) {
    const currency = input.packet && input.readStatus === 'found'
      ? reviewerVerdictCurrency(input.packet, input.verdict)
      : 'missing'
    if (currency !== 'current') {
      return { bucket: 'gathering' as const, eligible: false, destination: null, verdict_currency: currency,
        decision: null, blocker: null, approvalText: null, openText: null }
    }
    const destination = input.hold?.trim() ? null : approvalDestination(input.verdict!.recommendation.destination)
    const openText = placement.place === 'individual'
      ? (placement.doubt ?? readOwnerNote(input.verdict)?.not_perfect ?? null)
      : null
    const bulk = placement.place === 'bulk' && Boolean(destination)
    return {
      bucket: bulk ? 'recommended' as const : 'needs_input' as const,
      eligible: bulk,
      destination,
      verdict_currency: 'current' as const,
      decision: null,
      blocker: input.hold?.trim() || null,
      approvalText: null,
      openText,
    }
  }
  const rank = rankReviewQueueCard(input)
  if (input.packet && input.readStatus === 'found' && inspectorProvedAll(input.packet, input.verdict, input.hold, input.secondLook))
    Object.assign(rank, { bucket: 'recommended', eligible: true, destination: input.verdict!.recommendation.destination })
  // Never recommended and never offered with other cards. Inspector's question to the worker is not one for the owner.
  if (rank.verdict_currency === 'current' && input.verdict?.recommendation.action === 'return') {
    rank.bucket = 'needs_input'
    rank.eligible = false
  }
  const verdict = rank.verdict_currency === 'current' ? input.verdict : null
  const decision = reviewDecision(verdict, input.packet?.plan)
  const blocker = input.hold || (decision?.answerable === false ? QUESTION_INCOMPLETE
    : decision ? 'A choice is needed.' : null)
  const destination = rank.eligible && !blocker && !verdict?.doubt && rank.destination === verdict?.recommendation.destination
    ? approvalDestination(rank.destination) : null
  const openText = destination ? readOwnerNote(verdict)?.not_perfect ?? null : null
  if (rank.eligible && (!destination || openText)) {
    rank.eligible = false
    rank.bucket = 'needs_input'
  }
  const openCount = Math.max(1, verdict?.recommendation.unmet_criterion_ids.length ?? 1)
  const countLabel = openCount === 1 ? 'one point' : `${openCount} points`
  const approvalText = destination && openText ? `Accepts this card with ${countLabel} open: “${openText}” The card moves to ${destination}.` : null
  return { ...rank, destination, decision, blocker, approvalText, openText }
}

export function clipResult(packet: ReviewPacket, verdict: ReviewerVerdictRef | null) {
  return verdict && !packet.read_failed && !textChanged(packet, verdict) && reviewerVerdictCurrency(packet, verdict) === 'current' ? verdict.logged_at : 'stale'
}

export function staleReason(packet: ReviewPacket | null, verdict: ReviewerVerdictRef | null): string | null {
  return packet && verdict && verdict.packet_version === packet.packet_version
    && verdict.review_cycle_id === packet.review_cycle_id && commentAddedSince(packet, verdict) ? COMMENT_ADDED_MESSAGE : null
}

/** A copy is only worth keeping when it is complete and nothing outside the card can change it. */
export function reusable(packet: ReviewPacket, hold: TinsnipsHold | null, facts: CardFacts | null, readsFacts: boolean) {
  const notes = packet.coverage_notes as { attachments_status?: string } | undefined
  return hold?.kind !== 'unreadable' && packet.read_failed !== true && notes?.attachments_status !== 'unavailable'
    && !packet.evidence.some(item => item.source.kind === 'jira_attachment' && item.access.status === 'inaccessible')
    && (facts ? !facts.has_blocker : !readsFacts)
}

export function reviewedPacket(
  card: ReviewPacket,
  verdict: ReviewerVerdictRef | null,
  requests: EvidenceRequest[] = [],
  secondLook?: SecondLookCriterionConfirmation | null,
): ReviewPacket {
  const raw = !requests.length ? card : { ...card, evidence_requests: [
    ...card.evidence_requests.filter(item => !requests.some(request => request.request_id === item.request_id)), ...requests,
  ] }
  if (!verdict || clipResult(raw, verdict) === 'stale' || !Array.isArray(verdict.findings)) return raw
  const found = inspectorPlan(raw, verdict, secondLook)
  const findings = found?.findings ?? raw.findings.map(original => {
    const result = reviewFindingSchema.safeParse((verdict.findings as ReviewPacket['findings']).find(item => item.criterion_id === original.criterion_id))
    const cleared = reportedFailClearedByBothLooks(raw, verdict, secondLook, original.criterion_id)
    if (!result.success || (!cleared && (original.state === 'fail' || original.state === 'waived' || original.state === 'substitute'))) return original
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

async function listedCard(source: CardSource, cardKey: string) {
  const target = await resolveCardTarget(source, cardKey)
  if (target) return target
  const listed = await source.listReviewCards()
  const found = listed.targets.find(item => item.key === cardKey)
  if (found) return found
  if (!listed.complete) throw new TinsnipsReadError()
  throw new TinsnipsNotFoundError(`Card ${cardKey} is not in the current queue`)
}

export interface QueueCopy {
  lastEdited: string
  packet: ReviewPacket
  facts: CardFacts | null
  hold: TinsnipsHold | null
}

export const listCards = (source: CardSource): Promise<CardListResult> => source.listReviewCards().catch(() => ({
  targets: [], complete: false, expected: null, reason: 'Queue search failed',
}))

/** Test cards are left out quietly unless they are named in live_action_cards. */
export const hiddenTestCard = (title: string, key: string, liveActionCards?: string[] | null) =>
  title.startsWith('TEST CARD') && !liveActionCards?.includes(key)

export async function buildQueueAnswer(input: {
  source: CardSource
  store: TinsnipsStore
  liveActions: boolean
  snapshotId?: string
  now?: () => string
  clips?: ChapterService
  onListed?: (count: number) => void
  copies?: Map<string, QueueCopy>
  previous?: Map<string, QueueCopy>
  /** The rows shown until now, and the local inputs they were built from. A row whose read fails is kept. */
  previousAnswer?: TinsnipsQueueAnswer
  previousInputs?: Map<string, string>
  inputs?: Map<string, string>
  packets?: Map<string, ReviewPacket>
  root?: string
  liveActionCards?: string[] | null
  /** The board as it was listed before. Without it the board is listed now. */
  listed?: CardListResult
  /** Cards that an incomplete listing did not return. They stay on the page. */
  carried?: CardListResult['targets']
  /** Rows of an earlier answer for the same listing. */
  keptRows?: Map<string, TinsnipsQueueCard>
  /** Classification state carried alongside reused rows so topic membership and follow-up hiding match one-pass assembly. */
  keptMeta?: Map<string, { topicEntry?: TopicEntry; hidden: boolean }>
  rows?: Map<string, TinsnipsQueueCard>
  /** When true for a target, emits a gathering placeholder without reading the card source yet. */
  deferTarget?: (target: CardListResult['targets'][number]) => boolean
  /** When true, puts the target's source read in the priority lane ahead of queued background reads. */
  priorityTarget?: (target: CardListResult['targets'][number]) => boolean
  /** Invoked as each non-placeholder target settles, before the full queue finishes building. */
  onTargetRow?: (target: CardListResult['targets'][number], row: TinsnipsQueueCard, topicEntry?: TopicEntry, hidden?: boolean) => void
  /** When true, intake mode classifies live cards and hides pending/unreviewed gathering cards and follow-ups from the page. */
  intakeEnabled?: boolean
}): Promise<TinsnipsQueueAnswer> {
  const root = input.root ?? getConfigRoot()
  const live = input.source.kind === 'live'
  const intakeEnabled = input.intakeEnabled ?? (live && loadTinsnipsConfigSync(root).intake)
  const now = input.now ?? (() => new Date().toISOString())
  const placedKeys = live && !intakeEnabled ? input.store.placedCardKeys() : null
  if (placedKeys && placedKeys.length === 0) {
    input.onListed?.(0)
    const takenAt = now()
    const liveAllowed = input.liveActions && Boolean(input.liveActionCards?.length)
    return tinsnipsQueueAnswerSchema.parse({
      schema: TINSNIPS_API_SCHEMA,
      snapshot_id: input.snapshotId ?? `snap-${input.source.kind}-${takenAt.replace(/[:.]/g, '-')}-${Math.random().toString(36).slice(2, 8)}`,
      taken_at: takenAt,
      scope: input.source.kind,
      coverage: { complete: true, expected: 0, read: 0, reason: null },
      counts: { needs_input: 0, recommended: 0, gathering: 0 },
      topics: [],
      live_actions_enabled: liveAllowed,
      live_actions_notice: liveAllowed ? null : LIVE_ACTIONS_OFF_MESSAGE,
      cards: [],
    })
  }
  const intakeTopics = new Map<string, TopicEntry>()
  const hiddenIntakeKeys = new Set<string>()
  let listed = input.listed ?? await listCards(input.source)
  if (placedKeys) {
    const placedSet = new Set(placedKeys)
    const targets = listed.targets.filter(target => placedSet.has(target.key))
    const excluded = listed.targets.length - targets.length
    listed = { ...listed, targets, expected: listed.expected === null ? null : Math.max(0, listed.expected - excluded) }
  }
  input.onListed?.(listed.targets.length)
  const carriedTargets = placedKeys
    ? (input.carried ?? []).filter(target => placedKeys.includes(target.key))
    : (input.carried ?? [])
  const cards = await runWithConcurrency([...listed.targets, ...carriedTargets], 6, async (target): Promise<TinsnipsQueueCard> => {
    const kept = input.keptRows?.get(target.key)
    if (kept) {
      const meta = input.keptMeta?.get(target.key)
      if (meta?.topicEntry) intakeTopics.set(target.key, meta.topicEntry)
      if (meta?.hidden) hiddenIntakeKeys.add(target.key)
      return kept
    }
    const rawSaved = input.store.latestVerdict(target.key, target.id, live)
    const saved = live && !intakeEnabled && !hasPlacement(rawSaved) ? null : rawSaved
    const ready = live ? Boolean(saved) : true
    const allowed = input.source.kind === 'isolated' || (input.liveActionCards == null
      ? input.liveActions
      : input.liveActions && input.liveActionCards.includes(target.key))
    if (!ready || input.deferTarget?.(target)) {
      if (live) {
        hiddenIntakeKeys.add(target.key)
      }
      return {
        card_key: target.key,
        card_title: target.title,
        contract_version: null,
        target_id: target.id,
        verdict_at: saved?.logged_at ?? null,
        result_version: resultVersion(saved),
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
    const inputs = JSON.stringify([target.lastEdited, localInputs(target.key, input.store, root)])
    let failed = false
    try {
      [packet, hold, facts] = await withSourceRead(target.key, async () => {
        const cached = listed.complete && target.lastEdited && previous?.lastEdited === target.lastEdited
          && !previous.hold && previous.packet.card_key === target.key
          && (!live || (saved?.packet_version === previous.packet.packet_version && saved.review_cycle_id === previous.packet.review_cycle_id
            && input.store.intakeVerdictForPacket(previous.packet)))
          ? previous : null
        const read = cached?.packet ?? await input.source.readPacket(target)
        const ownHold = await input.source.readHold?.(target).catch(() => ({ kind: 'unreadable' as const, text: 'Card hold could not be read' }))
        const details = cached ? cached.facts : await input.source.readFacts?.(target).catch(() => null) ?? null
        return [read, cardHold(read, ownHold), details] as const
      }, input.priorityTarget?.(target) ? 'queue' : false)
      failed = !readComplete(packet, hold, facts, input.source)
      if (!failed && target.lastEdited && reusable(packet, hold, facts, Boolean(input.source.readFacts)))
        input.copies?.set(target.id, { lastEdited: target.lastEdited, packet, facts, hold })
    } catch {
      failed = true
      readStatus = 'failed'
      readReason = 'This card could not be read.'
    }
    const restorePreviousTopic = (row: TinsnipsQueueCard): TopicEntry | undefined => {
      if (!row.topic) return undefined
      const prevGroup = input.previousAnswer?.topics?.find(g => g.name === row.topic || g.cards.some(c => c.card_key === target.key))
      const prevCard = prevGroup?.cards.find(c => c.card_key === target.key)
      if (!prevCard) return undefined
      const entry: TopicEntry = {
        topic: prevGroup!.name,
        line: prevCard.line,
        destination: prevCard.destination,
        text_version: prevCard.text_version ?? row.text_version ?? '',
        comment_marks: prevCard.comment_marks ?? row.comment_marks ?? [],
      }
      intakeTopics.set(target.key, entry)
      return entry
    }
    const shownRow = () => {
      if (input.previousInputs?.get(target.key) !== inputs) return
      const row = input.previousAnswer?.cards.find(card => card.card_key === target.key && card.read_status === 'found')
      if (!packet || !row || row.target_id !== target.id || row.result_version !== resultVersion(saved)) return
      if (!cardReadComplete(packet) || row.review_cycle_id !== packet.review_cycle_id || row.packet_version !== packet.packet_version
        || row.contract_version !== packet.contract_version || row.build_revision !== packet.build.revision
        || row.text_version !== textVersion(packet) || !sameComments(row.comment_marks, packet.comment_marks)
        || hold || row.hold || facts?.has_blocker) return
      const cachedIntake = input.store.intakeVerdictForPacket(packet)
      if (live && (!cachedIntake || (!intakeEnabled && !hasPlacement(cachedIntake.verdict)))) return
      return row
    }
    const previousRow = failed ? shownRow() : undefined
    if (!failed || previousRow) input.inputs?.set(target.key, inputs)
    if (previousRow) {
      const restoredTopic = restorePreviousTopic(previousRow)
      input.onTargetRow?.(target, previousRow, restoredTopic, false)
      return previousRow
    }
    const rawLatest = input.store.latestVerdict(target.key, target.id, live)
    const latest = live && !intakeEnabled && !hasPlacement(rawLatest) ? null : rawLatest
    const match = () => matchSavedInput(input.source, input.store, target, packet!, latest)
    // Only a result with another version can need the source here.
    const matchedVerdict = !packet || !latest ? latest : (latest.packet_version === packet.packet_version && latest.review_cycle_id === packet.review_cycle_id)
      ? await match() : await withSourceRead(target.key, match)
    const rawIntake = packet ? input.store.intakeVerdictForPacket(packet) : null
    const intakeRecord = live && !intakeEnabled && !hasPlacement(rawIntake?.verdict) ? null : rawIntake
    const verdict = intakeRecord ? intakeRecord.verdict : matchedVerdict
    const hidden = live && !intakeRecord
    const revision = packet?.build.revision
    const picture = packet?.evidence.find(item => item.source.kind === 'jira_attachment'
      && item.access.status === 'available' && item.media.some(media => media.kind === 'image')
      && (item.build_revision === 'unreported' || revision === 'unreported' || item.build_revision === revision))
    const prepared = live ? preparedClip(target.key, verdict?.logged_at, root) : null
    const clipMedia = !prepared && packet && verdict && input.clips && input.source.listMedia
      ? await withSourceRead(target.key, () => input.source.listMedia!(target, packet!)).catch(() => null) : []
    if (!clipMedia) {
      const row = shownRow()
      if (row) {
        const restoredTopic = restorePreviousTopic(row)
        input.onTargetRow?.(target, row, restoredTopic, false)
        return row
      }
      input.inputs?.delete(target.key)
    }
    if (packet) input.packets?.set(target.key, packet)
    const currentPacket = packet
    const queueChapters = currentPacket && (input.clips ? verdict : true)
      ? readClips(target.key, () => input.clips
        ? input.clips.chapters(target.key, currentPacket.packet_version, playbackMedia(currentPacket, clipMedia ?? [], intakeRecord), clipResult(currentPacket, verdict))
        : tinsnipsChapterSchema.array().parse(input.store.chapters(target.key, currentPacket.packet_version))) ?? []
      : []
    const poster = picture
      ? `/api/tinsnips/media/${encodeURIComponent(target.key)}/${encodeURIComponent(picture.source.id)}?poster=1`
      : queueChapters.find(item => item.current && item.poster_url)?.poster_url
    const cardHasClip = Boolean(prepared) || queueChapters.some(item => item.current && Boolean(item.media_url))
    if (packet) packet = reviewedPacket(packet, verdict, input.store.requests(target.key, packet.review_cycle_id), intakeRecord?.second_look)
    const ranked = rankCard({ packet, readStatus, verdict, hold: hold?.text ?? null, secondLook: intakeRecord?.second_look })
    const skip = packet && input.store.skip(target.key, packet.review_cycle_id, packet.packet_version)
    const skipped = Boolean(skip)
    const rv = resultVersion(verdict)
    const intakeJob = live && !intakeRecord
      ? input.store.latestIntakeJob(target.key)
      : null
    let snipReq = packet && ranked.verdict_currency !== 'stale'
      ? input.store.activeSnipRequest(target.key, packet.review_cycle_id, rv)
      : null
    const preparingInCycle = packet && !snipReq && live
      ? input.store.preparingSnipInCycle(target.key, packet.review_cycle_id)
      : null
    if (packet && preparingInCycle && intakeRecord && ranked.verdict_currency === 'current') {
      const preRule = evaluateBulkRule({
        packet,
        readStatus,
        readComplete: !failed && readComplete(packet, hold, facts, input.source),
        hold,
        verdict,
        secondLook: intakeRecord.second_look,
        skip: skip || null,
        snipState: null,
        priorSnipRequested: input.store.hasSnipInCycle(target.key, packet.review_cycle_id),
      })
      input.store.reconcileRemark(intakeRecord, preRule)
      if (preRule.bucket !== 'follow_up' && preRule.bucket !== 'in_work') {
        const carried = input.store.carryForwardPreparingSnip({
          card_key: target.key,
          review_cycle_id: packet.review_cycle_id,
          new_result_version: rv,
          packet_version: packet.packet_version,
        })
        if (carried && !cardHasClip && !input.store.manualSnips) {
          const existingJob = input.store.clipJob(input.store.clipJobKey(target.key, packet.review_cycle_id, packet.packet_version, rv))
          if (!existingJob || existingJob.state === 'written_fallback') {
            input.store.enqueueClipJob({
              card_key: target.key,
              review_cycle_id: packet.review_cycle_id,
              packet_version: packet.packet_version,
              result_version: rv,
              priority: 1,
            })
          }
        }
        snipReq = input.store.activeSnipRequest(target.key, packet.review_cycle_id, rv)
      }
    }
    const latestIntakeForCard = preparingInCycle && !intakeRecord
      ? input.store.latestIntakeVerdictForCard(target.key)
      : null
    const openFollowUp = latestIntakeForCard
      ? input.store.hasOpenFollowUpForVersion(target.key, latestIntakeForCard.version_key)
      : false
    const notes = packet?.coverage_notes as { attachments_status?: string; comments_complete?: boolean } | undefined
    const showPendingPreparing = Boolean(
      preparingInCycle && !snipReq && !intakeRecord
      && !failed && packet && !packet.read_failed
      && readComplete(packet, hold, facts, input.source)
      && notes?.comments_complete !== false
      && (notes?.attachments_status === undefined || notes.attachments_status === 'available')
      && intakeJob?.state !== 'follow_up' && !openFollowUp,
    )
    if (snipReq && snipReq.state === 'preparing' && cardHasClip) {
      input.store.markSnipReady(target.key, snipReq.review_cycle_id, rv)
    }
    const snipPacket = packet && snipReq ? input.store.snipPacketVersion(target.key, packet.review_cycle_id, rv) : null
    const staleSnip = Boolean(
      packet && snipReq && snipReq.state !== 'preparing'
      && ranked.verdict_currency === 'current'
      && ((snipPacket && snipPacket !== packet.packet_version)
        || (!cardHasClip && queueChapters.some(item => item.fallback_reason === 'stale_build'))),
    )
    const effectiveSnipReq = staleSnip ? null : snipReq
    const snipState = showPendingPreparing ? 'preparing' : effectiveSnipReq
      ? (cardHasClip ? 'ready' : effectiveSnipReq.state)
      : placedSnipReady(verdict, cardHasClip) ? 'ready' : null
    const priorSnip = Boolean(packet && ranked.verdict_currency === 'current' && input.store.hasSnipInCycle(target.key, packet.review_cycle_id))
    const clipJob = packet ? input.store.clipJobForVersion(target.key, packet.review_cycle_id, rv) : null
    const fallbackLine = staleSnip || showPendingPreparing || (input.store.manualSnips && snipState === 'preparing')
      ? null
      : effectiveSnipReq?.state === 'fallback'
        ? (effectiveSnipReq.fallback_line ?? clipJob?.fallback_line ?? null)
        : clipJob?.state === 'written_fallback' && !cardHasClip
          ? clipJob.fallback_line
          : null
    const intakeRule = intakeRecord
      ? evaluateBulkRule({
        packet,
        readStatus,
        readComplete: !failed && Boolean(packet && readComplete(packet, hold, facts, input.source)),
        hold,
        verdict,
        secondLook: intakeRecord.second_look,
        skip: skip || null,
        snipState,
        priorSnipRequested: priorSnip,
      })
      : live
        ? evaluateBulkRule({
          packet,
          readStatus,
          readComplete: !failed && Boolean(packet && readComplete(packet, hold, facts, input.source)),
          hold,
          verdict: null,
          secondLook: null,
          skip: skip || null,
          snipState,
          inWork: intakeJob ? intakeJob.state === 'queued' || intakeJob.state === 'running' || intakeJob.state === 'retry_wait' : true,
          intakeFailedReason: intakeJob?.state === 'follow_up' ? intakeJob.last_error : null,
        })
        : null

    if (intakeRecord && intakeRule) input.store.reconcileRemark(intakeRecord, intakeRule)
    if (intakeRule?.bucket === 'bulk' && packet) {
      intakeTopics.set(target.key, {
        topic: intakeRule.topic,
        line: intakeRule.line,
        destination: intakeRule.destination,
        text_version: textVersion(packet),
        comment_marks: packet.comment_marks ?? [],
      })
    } else if (intakeRule && (intakeRule.bucket === 'follow_up' || intakeRule.bucket === 'in_work')) {
      hiddenIntakeKeys.add(target.key)
    }

    const inTopic = intakeRule?.bucket === 'bulk'
    const effectiveTopicLabel = intakeRecord?.topic ?? verdict?.topic ?? undefined
    const effectiveReviewLine = intakeRecord?.line ?? (verdict as { line?: string | null } | null)?.line ?? undefined
    const builtRow: TinsnipsQueueCard = {
      card_key: target.key,
      card_title: packet?.card_title ?? target.title,
      comment_marks: packet?.comment_marks ?? [],
      skip_id: skip?.path === 'later' ? skip.operation_id : undefined,
      text_version: packet ? textVersion(packet) : undefined,
      topic: inTopic ? intakeTopics.get(target.key)!.topic : null,
      ...(effectiveTopicLabel ? { topic_label: effectiveTopicLabel } : {}),
      ...(effectiveReviewLine ? { line: effectiveReviewLine } : {}),
      ...(verdict?.short_reading ? { short_reading: true } : {}),
      contract_version: packet?.contract_version ?? null,
      target_id: target.id,
      verdict_at: verdict?.logged_at ?? null,
      result_version: rv,
      area: facts?.area ? cardArea(facts.area) : '',
      poster_url: input.source.kind === 'live' ? poster ?? null : null,
      prepared_title: prepared?.title ?? null,
      fallback_line: fallbackLine ?? null,
      card_url: facts?.card_url ?? null,
      review_cycle_id: packet?.review_cycle_id ?? null,
      packet_version: packet?.packet_version ?? null,
      build_revision: packet?.build.revision ?? null,
      // A finished card has no result, but the owner can still skip it and show it again.
      bucket: intakeRule
        ? (intakeRule.bucket === 'skipped' ? 'skipped'
          : intakeRule.bucket === 'preparing' ? 'gathering'
          : intakeRule.bucket === 'bulk' ? 'recommended'
          : intakeRule.bucket === 'individual' ? 'needs_input'
          : 'gathering')
        : hidden ? 'gathering'
        : skip?.path === 'later' ? 'skipped'
        : snipState === 'preparing' ? 'gathering'
        : snipState === 'ready' || snipState === 'fallback' || (priorSnip && ranked.verdict_currency === 'current') || skipped ? 'needs_input'
        : ranked.bucket,
      eligible: intakeRule ? intakeRule.eligible : !hidden && !skipped && !snipState && !priorSnip && ranked.eligible,
      snip_state: snipState,
      has_clip: cardHasClip,
      destination: intakeRule
        ? (intakeRule.bucket === 'bulk' || intakeRule.bucket === 'individual' ? approvalDestination(intakeRule.destination) : null)
        : skip?.path === 'later' ? null : approvalDestination(ranked.destination),
      remaining_question: intakeRule
        ? (intakeRule.bucket === 'individual' ? (intakeRule.ownerQuestion ?? intakeRule.reason ?? null) : null)
        : hidden || ranked.openText ? null : ranked.decision?.answerable === false ? QUESTION_INCOMPLETE
        : ranked.decision?.question ?? packet?.recommendation.remaining_question ?? readReason,
      approval_text: ranked.approvalText,
      open_text: fallbackLine ?? (intakeRule?.bucket === 'individual' ? intakeRule.openText : ranked.openText),
      has_remarks: intakeRule?.bucket === 'individual' && Boolean(intakeRule.secondLookRemark),
      owner_question: intakeRule?.bucket === 'individual' ? intakeRule.ownerQuestion : ranked.decision?.question ?? null,
      ...(packet && ownerOnlyCriterion(verdict, packet.plan, ranked.decision)
        ? { owner_reserved: true } : {}),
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
    if (packet) builtRow.snip_version = await shownVersion(packet, rv,
      intakeTopics.get(target.key)?.line ?? effectiveReviewLine ?? builtRow.open_text ?? builtRow.approval_text ?? builtRow.card_title,
      prepared, queueChapters, input.clips)
    input.onTargetRow?.(target, builtRow, intakeTopics.get(target.key), hiddenIntakeKeys.has(target.key))
    return builtRow
  })

  for (const card of cards) input.rows?.set(card.card_key, card)

  const visible = cards.filter(card => {
    if (input.source.kind === 'live' && hiddenTestCard(card.card_title, card.card_key, input.liveActionCards)) return false
    if (hiddenIntakeKeys.has(card.card_key)) return false
    return true
  })
  const topicsMap = Object.fromEntries(intakeTopics)
  const dropped = cards.length - visible.length
  const expected = listed.expected === null ? null : Math.max(0, listed.expected - dropped)
  const carried = new Set(input.carried?.map(target => target.key))
  // A row kept after a failed read has no packet of this read.
  const read = visible.filter(card => card.read_status === 'found' && !carried.has(card.card_key)
    && (!card.packet_version || !input.packets || input.packets.has(card.card_key))).length
  const complete = listed.complete && !cards.some(card => card.read_status === 'failed') && read === visible.length && (expected === null || read === expected)
  const takenAt = now()
  const answer: TinsnipsQueueAnswer = {
    schema: TINSNIPS_API_SCHEMA,
    snapshot_id: input.snapshotId ?? `snap-${input.source.kind}-${takenAt.replace(/[:.]/g, '-')}-${Math.random().toString(36).slice(2, 8)}`,
    taken_at: takenAt,
    scope: input.source.kind,
    coverage: {
      complete,
      expected,
      read,
      reason: complete ? null : (listed.reason ?? 'Queue coverage is incomplete'),
    },
    counts: {
      needs_input: visible.filter(card => !card.topic && card.bucket === 'needs_input').length,
      recommended: visible.filter(card => !card.topic && card.bucket === 'recommended').length,
      gathering: visible.filter(card => !card.topic && card.bucket === 'gathering').length,
    },
    topics: topicAnswer(topicsMap, visible),
    live_actions_enabled: input.source.kind === 'isolated' ? input.liveActions
      : input.liveActions && Boolean(input.liveActionCards?.length),
    live_actions_notice: (input.source.kind === 'isolated' ? input.liveActions
      : input.liveActions && Boolean(input.liveActionCards?.length)) ? null : LIVE_ACTIONS_OFF_MESSAGE,
    cards: visible.sort((a, b) => Number(a.bucket === 'skipped') - Number(b.bucket === 'skipped')),
  }
  return tinsnipsQueueAnswerSchema.parse(answer)
}

export function topicAnswer(file: Record<string, TopicEntry>, cards: TinsnipsQueueCard[]): TinsnipsTopic[] {
  const found = new Map<string, TinsnipsTopicCard>()
  for (const card of cards) {
    if (!card.topic || !card.packet_version || !card.text_version || !card.review_cycle_id || !card.build_revision) continue
    const entry = file[card.card_key]
    if (!entry) continue
    const contract = card.contract_version
    found.set(card.card_key, {
      card_key: card.card_key, title: card.card_title, line: entry.line, destination: entry.destination,
      live_action_allowed: card.live_action_allowed, card_url: card.card_url, packet_version: card.packet_version,
      text_version: card.text_version, snip_version: card.snip_version, result_version: card.result_version, comment_marks: card.comment_marks,
      verdict_at: card.verdict_at ?? null, owner_question: card.owner_question ?? null, review_cycle_id: card.review_cycle_id,
      contract_version: contract === null || typeof contract === 'string' ? contract : null,
      build_revision: card.build_revision,
      target_id: typeof card.target_id === 'string' && card.target_id ? card.target_id : undefined,
    })
  }
  return groupTopics(file, found)
}

export async function buildCardAnswer(input: {
  source: CardSource
  store: TinsnipsStore
  liveActions: boolean
  cardKey: string
  snapshotId: string
  /** Clips made from the live card. Without it the stored sample chapters are used. */
  clips?: ChapterService
  root?: string
  intakeEnabled?: boolean
}): Promise<{ answer: TinsnipsCardAnswer; complete: boolean }> {
  const root = input.root ?? getConfigRoot()
  const live = input.source.kind === 'live'
  const intakeEnabled = input.intakeEnabled ?? (live && loadTinsnipsConfigSync(root).intake)
  const target = await listedCard(input.source, input.cardKey)
  const latestStored = input.store.latestVerdict(target.key, target.id, live)
  const raw = await input.source.readPacket(target)
  const [sourceHold, facts, saved, listedMedia] = await Promise.all([
    input.source.readHold?.(target) ?? Promise.resolve(null),
    input.source.readFacts ? input.source.readFacts(target) : Promise.resolve(null),
    matchSavedInput(input.source, input.store, target, raw, live && !intakeEnabled && !hasPlacement(latestStored) ? null : latestStored),
    input.source.listMedia ? input.source.listMedia(target, raw).catch(() => null) : Promise.resolve(packetMediaFallback(raw)),
  ])
  const rawIntake = input.store.intakeVerdictForPacket(raw)
  const intakeRecord = (live && !intakeEnabled && !hasPlacement(rawIntake?.verdict)) ? null : rawIntake
  const verdict = live ? (intakeRecord ? intakeRecord.verdict : null) : (intakeRecord ? intakeRecord.verdict : saved)
  const holdNow = live && !intakeRecord ? null : cardHold(raw, sourceHold)
  const rankedNow = rankCard({
    packet: raw, readStatus: 'found', verdict, hold: holdNow?.text ?? null, secondLook: intakeRecord?.second_look,
  })
  const rv = resultVersion(verdict)
  const snipReq = rankedNow.verdict_currency !== 'stale'
    ? input.store.activeSnipRequest(target.key, raw.review_cycle_id, rv)
    : null
  const snipPacket = snipReq ? input.store.snipPacketVersion(target.key, raw.review_cycle_id, rv) : null
  const priorSnip = Boolean(rankedNow.verdict_currency === 'current' && input.store.hasSnipInCycle(target.key, raw.review_cycle_id))
  const hidden = live && !intakeRecord
  const packet: ReviewPacket = hidden ? { ...raw, recommendation: { ...raw.recommendation, action: 'gathering',
    eligible: false, destination: null, remaining_question: null, intent: 'Still gathering evidence.', blockers: [] } }
    : reviewedPacket(raw, verdict, input.store.requests(target.key, raw.review_cycle_id), intakeRecord?.second_look)
  const hold = hidden ? null : holdNow
  const ranked = rankCard({
    packet,
    readStatus: 'found',
    verdict,
    hold: hold?.text ?? null,
    secondLook: intakeRecord?.second_look,
  })
  const skip = input.store.skip(target.key, packet.review_cycle_id, packet.packet_version)
  const skipped = Boolean(skip)
  const media = prioritizeCitedCurrentMedia(playbackMedia(raw, listedMedia ?? [], intakeRecord), packet, ranked.verdict_currency === 'current' ? verdict : null)
  const run = input.store.reviewRun(target.key)
  const clips = readClips(target.key, () => {
    if (hidden) return { chapters: [], notes: [], unavailable_reason: undefined }
    const prepared = live && !raw.read_failed ? preparedClip(target.key, verdict?.logged_at, root) : null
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
  const rawStoredChapters: TinsnipsChapter[] = clips.chapters
  const prepared = live && !raw.read_failed ? preparedClip(target.key, verdict?.logged_at, root) : null
  const cardHasClip = Boolean(prepared) || rawStoredChapters.some(item => item.current && Boolean(item.media_url))
  const staleSnip = Boolean(
    snipReq && snipReq.state !== 'preparing'
    && ranked.verdict_currency === 'current'
    && ((snipPacket && snipPacket !== packet.packet_version)
      || (!cardHasClip && rawStoredChapters.some(item => item.fallback_reason === 'stale_build'))),
  )
  const dropStaleChapters = ranked.verdict_currency === 'current' && !cardHasClip
    && rawStoredChapters.some(item => item.fallback_reason === 'stale_build')
  const storedChapters = dropStaleChapters
    ? rawStoredChapters.filter(item => item.fallback_reason !== 'stale_build')
    : rawStoredChapters
  const voice = cardVoiceState(storedChapters)
  const effectiveSnipReq = staleSnip ? null : snipReq
  if (effectiveSnipReq && effectiveSnipReq.state === 'preparing' && cardHasClip) {
    input.store.markSnipReady(target.key, raw.review_cycle_id, rv)
  }
  const snipState = effectiveSnipReq
    ? (cardHasClip ? 'ready' : effectiveSnipReq.state)
    : placedSnipReady(verdict, cardHasClip) ? 'ready' : null
  const clipJob = input.store.clipJobForVersion(target.key, packet.review_cycle_id, rv)
  const fallbackLine = staleSnip || (input.store.manualSnips && snipState === 'preparing')
    ? null
    : effectiveSnipReq?.state === 'fallback'
      ? (effectiveSnipReq.fallback_line ?? clipJob?.fallback_line ?? null)
      : clipJob?.state === 'written_fallback' && !cardHasClip
        ? clipJob.fallback_line
        : null
  const intakeRule = intakeRecord
    ? evaluateBulkRule({
      packet,
      readStatus: 'found',
      readComplete: readComplete(raw, holdNow, facts, input.source),
      hold,
      verdict,
      secondLook: intakeRecord.second_look,
      skip: skip || null,
      snipState,
      priorSnipRequested: priorSnip,
    })
    : null
  if (intakeRecord && intakeRule) input.store.reconcileRemark(intakeRecord, intakeRule)
  const effectiveTopicLabel = intakeRecord?.topic ?? verdict?.topic
  const effectiveReviewLine = intakeRecord?.line ?? (verdict as { line?: string | null } | null)?.line ?? null
  const answer = tinsnipsCardAnswerSchema.parse({
    schema: TINSNIPS_API_SCHEMA,
    snapshot_id: input.snapshotId,
    record_kind: input.source.kind,
    record_label: input.source.label,
    packet,
    ...(effectiveTopicLabel ? { topic_label: effectiveTopicLabel } : {}),
    ...(effectiveReviewLine ? { review_line: effectiveReviewLine } : {}),
    ...(verdict?.short_reading ? { short_reading: true } : {}),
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
    bucket: intakeRule
      ? (intakeRule.bucket === 'skipped' ? 'skipped'
        : intakeRule.bucket === 'preparing' ? 'gathering'
        : intakeRule.bucket === 'bulk' ? 'recommended'
        : intakeRule.bucket === 'individual' ? 'needs_input'
        : 'gathering')
      : hidden ? 'gathering'
      : skip?.path === 'later' ? 'skipped'
      : snipState === 'preparing' ? 'gathering'
      : snipState === 'ready' || snipState === 'fallback' || (priorSnip && ranked.verdict_currency === 'current') || skipped ? 'needs_input'
      : ranked.bucket,
    eligible: intakeRule ? intakeRule.eligible : !hidden && !skipped && !snipState && !priorSnip && ranked.eligible,
    destination: intakeRule
      ? (intakeRule.bucket === 'bulk' || intakeRule.bucket === 'individual' ? approvalDestination(intakeRule.destination) : null)
      : skip?.path === 'later' ? null : approvalDestination(ranked.destination),
    hold,
    decision: ranked.decision,
    owner_note: !hidden && verdict && ranked.verdict_currency === 'current' ? readOwnerNote(verdict) : null,
    text_version: textVersion(packet),
    comment_marks: packet.comment_marks ?? [],
    result_version: rv,
    snip_version: await shownVersion(packet, rv, effectiveReviewLine ?? fallbackLine ??
      (intakeRule?.bucket === 'individual' ? intakeRule.openText : ranked.openText) ?? ranked.approvalText ?? packet.card_title,
    prepared, storedChapters, input.clips),
    approval_text: ranked.approvalText,
    open_text: fallbackLine ?? (intakeRule?.bucket === 'individual' ? intakeRule.openText : ranked.openText),
    second_look_remark: intakeRule?.bucket === 'individual' ? intakeRule.secondLookRemark : null,
    approval_blocker: hidden ? null : ranked.blocker,
    worker_findings: raw.findings.filter(item => item.basis === 'reported'),
    checks: verdict && ranked.verdict_currency === 'current' ? inspectorChecks({ ...packet, plan: raw.plan }, verdict, media) : [],
    coverage: Array.isArray(packet.read_gaps) && packet.read_gaps.length
      ? { complete: false, expected: 1, read: 1, reason: packet.read_gaps.join('; ') }
      : { complete: true, expected: 1, read: 1, reason: null },
    chapters: storedChapters,
    chapter_notes: dropStaleChapters && !storedChapters.length ? [] : clips.notes,
    chapter_unavailable_reason: dropStaleChapters && !storedChapters.length ? undefined : clips.unavailable_reason,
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
    live_actions_enabled: !raw.read_failed && input.liveActions && (input.source.kind === 'isolated'
      || liveActionAllowed(loadTinsnipsConfigSync(root), target.key)),
    voice_available: voice.voice_available,
    voice_notice: voice.voice_notice,
    prepared_title: prepared?.title ?? null,
    fallback_line: fallbackLine ?? null,
    snip_state: snipState,
    read_at: new Date().toISOString(),
  })
  return { answer, complete: listedMedia !== null && readComplete(raw, holdNow, facts, input.source) }
}

export type { ReviewerVerdictRef }
