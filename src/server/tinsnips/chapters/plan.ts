import { commentAddedSince, type EvidenceItem, type ReviewPacket, type ReviewerVerdictRef } from '../../../shared/reviewPacket'
import type { SecondLookResult } from '../secondLook'
import type { TinsnipsMediaDescriptor } from '../../../shared/tinsnipsApi'
import { ownerDecision, QUESTION_INCOMPLETE } from '../../../shared/ownerDecision'
import { NAMED_RECORDING, formatTime, mentionsMedia, scanCitations, type TimeCitation } from './citations'
import { actionSentence, decisionLines, momentSentence, requestSentence } from './narration'
import { buildInName, findComparisons, type Comparison } from './comparisons'
import { checksOnly, findHold, findMeasurements, findUntested } from './written'
import type { CardContext, ChapterFallback, ChapterPlan, ChapterVerdict, PlannedChapter, PlayWindow } from './types'

const LEAD_S = 8
const TAIL_S = 10
const MAX_PLAY_S = 24
const NAMED_MIN_S = 10
/** With at most 20 s of speech the clip stays within 45 s. */
const NAMED_MAX_S = 25
const MAX_PICTURES = 4

const RECORDING_FILE = /\.(?:mp4|webm|mov|m4v|mkv|m4a|mp3|wav|ogg)$/i
const PICTURE_TYPE = /^image\/(?:png|jpe?g|webp|gif|bmp)$/i
const UNKNOWN_BUILD = new Set(['', 'unreported', 'unidentified', 'unknown', 'unspecified'])
/** A still picture cannot show these, so pictures alone would mislead. */
const NEEDS_MOTION_OR_SOUND = /\b(?:voices?|audio|sounds?|speech|spoken|speak\w*|listen\w*|latency|delays?|timing|animat\w+|scroll\w*|flicker\w*|interrupt\w*|playback|recordings?|videos?|durations?|slow\w*|(?:taking|takes|took|lasts?|within)\b.{0,30}\b(?:hours?|minutes?|seconds?))\b/i

export function isRecording(media: TinsnipsMediaDescriptor): boolean {
  return /^(?:video|audio)\//i.test(media.mime_type)
    || (media.mime_type === 'application/octet-stream' && RECORDING_FILE.test(media.filename))
}

export function isUnstatedBuild(value: string | null | undefined): boolean {
  return UNKNOWN_BUILD.has((value ?? '').trim().toLowerCase())
}

function knownBuild(value: string | null | undefined): string | null {
  const text = value?.trim() ?? ''
  return isUnstatedBuild(text) ? null : text
}

/** Short and full commit ids of one commit are the same build. A link and a commit cannot be compared. */
export function buildRelation(a: string | null, b: string | null): 'same' | 'different' | 'unknown' {
  const left = knownBuild(a)?.toLowerCase()
  const right = knownBuild(b)?.toLowerCase()
  if (!left || !right) return 'unknown'
  if (left === right) return 'same'
  const kind = (value: string) => /^https?:/.test(value) ? 'link' : /^[0-9a-f]{7,40}$/.test(value) ? 'commit' : 'label'
  if (kind(left) !== kind(right)) return 'unknown'
  if (kind(left) === 'commit' && (left.startsWith(right) || right.startsWith(left))) return 'same'
  return 'different'
}

export function evidenceFor(packet: ReviewPacket, media: TinsnipsMediaDescriptor): EvidenceItem | null {
  return packet.evidence.find(item => item.source.kind === 'jira_attachment' && item.source.id === media.media_id)
    ?? packet.evidence.find(item => item.source.kind !== 'jira_attachment' && (item.evidence_id === media.media_id
      || media.media_id.replace(/-\d+$/, '') === item.evidence_id)) ?? null
}

export function sourceBuild(packet: ReviewPacket, media: TinsnipsMediaDescriptor, files: TinsnipsMediaDescriptor[]): string | null {
  const own = knownBuild(evidenceFor(packet, media)?.build_revision)
  if (own) return own
  const naming = packet.evidence
    .filter(item => knownBuild(item.build_revision) && item.observation && mentionsMedia(item.observation, media, files))
    .sort((a, b) => b.captured_at.localeCompare(a.captured_at))
  return naming[0]?.build_revision ?? null
}

export interface ProofBuildProvenance {
  buildRevision: string | null
  relation: 'same' | 'different' | 'unknown'
  confirmedCurrent: boolean
}

export function proofBuildProvenance(input: {
  packet: ReviewPacket
  verdict?: ReviewerVerdictRef | null
  secondLook?: SecondLookResult | null
  media: TinsnipsMediaDescriptor[]
  item: TinsnipsMediaDescriptor
}): ProofBuildProvenance {
  const { packet, verdict, secondLook, media, item } = input
  const maybeOpened = (verdict as { opened_evidence?: ReviewPacket['evidence'] } | null)?.opened_evidence
  const openedEvidence = Array.isArray(maybeOpened) ? maybeOpened : []
  const evPacket = openedEvidence.length > 0 ? { ...packet, evidence: [...packet.evidence, ...openedEvidence] } : packet
  const ev = evidenceFor(evPacket, item)
  const rawBuild = sourceBuild(evPacket, item, media)
  const known = rawBuild && !isUnstatedBuild(rawBuild) ? rawBuild.trim() : null
  const relation = buildRelation(rawBuild ?? null, packet.build.revision)
  if (relation === 'same') {
    return { buildRevision: known ?? packet.build.revision, relation: 'same', confirmedCurrent: item.current }
  }
  if (relation === 'different') {
    return { buildRevision: known, relation: 'different', confirmedCurrent: false }
  }
  const secondLookMatches = Boolean(
    secondLook
    && secondLook.review_cycle_id === packet.review_cycle_id
    && secondLook.packet_version === packet.packet_version
    && (!verdict || secondLook.verdict_logged_at === verdict.logged_at),
  )
  const criteriaConfirmed = new Map<string, boolean>()
  if (secondLookMatches && secondLook) {
    for (const c of secondLook.criteria) criteriaConfirmed.set(c.criterion_id, c.confirmed)
  }
  const findings = [
    ...(Array.isArray(verdict?.findings) ? verdict.findings as ReviewPacket['findings'] : []),
    ...packet.findings,
  ]
  let confirmedCurrent = false
  if (ev) {
    const citingFindings = findings.filter(f => f.evidence_ids.includes(ev.evidence_id))
    if (secondLookMatches && criteriaConfirmed.size > 0) {
      confirmedCurrent = citingFindings.length > 0
        ? citingFindings.some(f => criteriaConfirmed.get(f.criterion_id) === true)
        : ev.criterion_ids.length > 0
          ? ev.criterion_ids.some(cid => criteriaConfirmed.get(cid) === true)
          : [...criteriaConfirmed.values()].every(Boolean)
    }
  } else {
    confirmedCurrent = item.current && !isUnstatedBuild(packet.build.revision)
      ? true
      : (secondLookMatches && criteriaConfirmed.size > 0 && [...criteriaConfirmed.values()].every(Boolean))
  }
  return { buildRevision: null, relation: 'unknown', confirmedCurrent }
}

/** A verdict for another review or build says nothing about this one. */
export function usableVerdict(packet: ReviewPacket, input: ChapterVerdict | null | undefined): ChapterVerdict['verdict'] | null {
  if (!input || input.verdict.review_cycle_id !== packet.review_cycle_id) return null
  if (input.packet_version && input.packet_version !== packet.packet_version) return null
  if (input.build_revision && buildRelation(input.build_revision, packet.build.revision) === 'different') return null
  if (commentAddedSince(packet, { packet_version: packet.packet_version, ...input.verdict })) return null
  return input.verdict
}

/** Every recorded wording of the request, the most specific first. */
function requestTexts(packet: ReviewPacket, criterionIds: string[]): string[] {
  const criterion = packet.plan.find(item => criterionIds.includes(item.criterion_id) && item.criterion_id !== 'no-criteria')
    ?? (packet.plan.length === 1 && packet.plan[0]!.criterion_id !== 'no-criteria' ? packet.plan[0] : undefined)
  const history = packet.design_context
  return [
    criterion?.outcome.expect,
    history?.effective_design_intent,
    history?.original.original_design_intent,
    history?.original.problem,
    packet.card_title,
  ].map(item => item?.trim()).filter((item): item is string => Boolean(item))
}

function proposedAction(packet: ReviewPacket, verdict: ChapterVerdict['verdict'] | null): string {
  const named = verdict?.exception_record?.proposed_next_action?.trim()
  if (named) return named
  const recommendation = verdict?.recommendation ?? packet.recommendation
  switch (recommendation.action) {
    case 'accept': return recommendation.destination ? `Approve and move to ${recommendation.destination}.` : 'Approve.'
    case 'return': return 'Return the card for changes.'
    case 'needs_owner': return 'The owner decides.'
    case 'gathering': return 'Gather the missing evidence.'
  }
}

interface RankedCitation extends TimeCitation {
  origin: 'inspector' | 'independent' | 'worker'
  criterion_ids: string[]
}

function textSources(packet: ReviewPacket, verdict: ChapterVerdict['verdict'] | null) {
  type Source = { origin: RankedCitation['origin']; text: string; criterion_ids: string[] }
  const sources: Source[] = []
  if (verdict) {
    const add = (text: string | null | undefined, ids: string[] = []) => {
      if (text) sources.push({ origin: 'inspector', text, criterion_ids: ids })
    }
    for (const item of verdict.findings ?? []) add([item.note, item.remaining_gap].filter(Boolean).join('\n'), [item.criterion_id])
    for (const item of verdict.falsifying_tests ?? []) add(`${item.check_attempted}\n${item.note}`, [item.criterion_id])
    add(verdict.short_reason)
    add(verdict.exception_record?.proposed_next_action)
  }
  const evidence = [...packet.evidence].sort((a, b) => b.captured_at.localeCompare(a.captured_at))
  for (const basis of ['independent', 'reported'] as const) {
    for (const item of evidence) {
      if ((item.basis ?? 'reported') !== basis || item.access.status !== 'available' || !item.observation) continue
      sources.push({ origin: basis === 'independent' ? 'independent' : 'worker', text: item.observation, criterion_ids: item.criterion_ids })
    }
  }
  return sources
}

function windows(times: number[], duration: number | null): Array<{ times: number[]; play: PlayWindow }> {
  const groups: number[][] = []
  for (const time of [...times].sort((a, b) => a - b)) {
    const group = groups.at(-1)
    if (group && time + TAIL_S - Math.max(0, group[0]! - LEAD_S) <= MAX_PLAY_S) group.push(time)
    else groups.push([time])
  }
  return groups.map(group => ({
    times: group,
    play: { start_s: Math.max(0, group[0]! - LEAD_S), end_s: Math.min(duration ?? Infinity, group.at(-1)! + TAIL_S) },
  }))
}

const COMPARED: Record<Comparison['kind'], { title: string; say: string }> = {
  before_after: { title: 'Before and after', say: 'Compare the view before and after.' },
  reference_actual: { title: 'Reference', say: 'Compare the reference with the current version.' },
  versions: { title: 'Older, newer', say: 'Compare the older build with the newer check.' },
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`

/**
 * Plans the chapters of one card from its packet, verdict and attachments,
 * without a model call. Durations by media id may be left out; times are then
 * not yet checked against the end of the recording. Unreadable pictures are
 * counted but not shown.
 */
export function planChapters(
  context: CardContext,
  durations: ReadonlyMap<string, number> = new Map(),
  unreadable: ReadonlySet<string> = new Set(),
): ChapterPlan {
  const { packet } = context
  const verdict = usableVerdict(packet, context.verdict)
  const notes: string[] = []
  if (context.verdict && !verdict) notes.push('The Inspector check is for an earlier review, version or build and was not used.')

  const sources = textSources(packet, verdict)
  const allText = sources.map(item => item.text).join('\n')
  const own = context.media.filter(item => item.card_key === packet.card_key)
  const recordings: TinsnipsMediaDescriptor[] = []
  for (const item of own.filter(isRecording)) {
    const twin = recordings.find(other => other.media_id === item.media_id)
    if (!twin) recordings.push(item)
    else if (twin.access !== 'available' && item.access === 'available') recordings[recordings.indexOf(twin)] = item
  }

  const decision = ownerDecision(verdict ?? packet)
  const proposed_action = proposedAction(packet, verdict)
  const hold = findHold(packet)
  if (hold) notes.push(`This card waits for ${hold.waits_for}. ${hold.text}`)
  const untested = findUntested(packet)
  notes.push(...untested)
  const asked = decisionLines(decision)
  const spokenEnd = { ...asked, action: actionSentence(proposed_action) }
  const open_question = !decision?.answerable ? null
    : asked.question ? [...asked.subject, asked.question].join(' ') : [decision.question, ...decision.details].join(' ')
  if (verdict && decision?.answerable === false) notes.push(QUESTION_INCOMPLETE)
  const base = {
    card_key: packet.card_key,
    open_question,
    proposed_action,
    build_revision: packet.build.revision,
    review_cycle_id: packet.review_cycle_id,
    packet_version: packet.packet_version,
    related_card_keys: [...new Set(packet.related_cards.map(item => item.key))],
  }

  const cited: RankedCitation[] = []
  const seenAmbiguous = new Set<string>()
  for (const source of sources) {
    const scan = scanCitations(source.text.split(/\r?\n/).filter(line => !line.includes('?')).join('\n'), recordings)
    for (const clause of scan.ambiguous) seenAmbiguous.add(clause)
    for (const item of scan.citations) {
      const duration = durations.get(item.media.media_id) ?? item.media.duration_s
      if (duration !== null && item.time_s >= duration) {
        notes.push(`${formatTime(item.time_s)} is after the end of ${item.media.filename} (${formatTime(duration)}) and was not used.`)
        continue
      }
      const inLine = packet.plan.map(plan => plan.criterion_id)
        .filter(id => new RegExp(`(?<![\\w-])${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`).test(item.line))
      const ids = (inLine.length ? inLine : source.criterion_ids).filter(id => id !== 'no-criteria')
      const twin = cited.find(other => other.media.media_id === item.media.media_id && other.time_s === item.time_s)
      if (!twin) cited.push({ ...item, origin: source.origin, criterion_ids: ids })
      else {
        twin.criterion_ids = [...new Set([...twin.criterion_ids, ...ids])]
        if (twin.origin === source.origin && item.clause.length > twin.clause.length) twin.clause = item.clause
      }
    }
  }
  for (const clause of seenAmbiguous) notes.push(`A cited time fits more than one recording and was not used: ${clause}`)

  const fromRecording = (
    media: TinsnipsMediaDescriptor,
    moment: Pick<PlannedChapter, 'decisive_moment' | 'decisive_origin' | 'decisive_source' | 'criterion_ids' | 'cited_times_s'>
      & { label: string | null; say: string | null; reported?: boolean },
    play: PlayWindow | null,
  ): PlannedChapter => {
    const { label, say, reported, ...facts } = moment
    const at = moment.cited_times_s.length ? formatTime(moment.cited_times_s[0]!) : null
    const requests = requestTexts(packet, moment.criterion_ids)
    const build = sourceBuild(packet, media, own)
    const evidence = evidenceFor(packet, media)
    const accessReason = media.access === 'inaccessible' ? media.access_reason ?? 'This recording cannot be opened.'
      : evidence?.access.status === 'inaccessible' ? evidence.access.reason ?? 'This recording cannot be opened.' : null
    const older = buildRelation(build, packet.build.revision) === 'different' || !media.current
    return {
      ...base,
      ...facts,
      chapter_id: `rec-${media.media_id.replace(/[^\w-]+/g, '_')}-${Math.floor(moment.cited_times_s[0] ?? 0)}s`,
      kind: 'recording',
      title: label ?? (at ? `At ${at}` : 'Recording'),
      request: requests[0]!,
      spoken: { request: requestSentence(requests), moment: momentSentence({ text: say, label, at, reported }, [media.filename]), ...spokenEnd },
      recording: media,
      pictures: [],
      picture_labels: [],
      play,
      source_build_revision: build,
      fallback: accessReason ? { kind: 'access_denied', reason: accessReason }
        : older ? { kind: 'stale_build', reason: `This recording shows build ${build ?? 'unknown'}. The card is now at build ${packet.build.revision}.` }
          : null,
    }
  }

  const chapters: PlannedChapter[] = []
  for (const id of Object.keys(context.moments ?? {})) {
    if (!recordings.some(item => item.media_id === id)) notes.push(`The moments file names attachment ${id}, which is not a recording of this card.`)
  }
  for (const media of recordings) {
    const duration = durations.get(media.media_id) ?? media.duration_s
    const own = cited.filter(item => item.media.media_id === media.media_id)
    const given = [...context.moments?.[media.media_id] ?? []].sort((a, b) => a.at_s - b.at_s).filter(item => {
      if (duration === null || item.at_s < duration) return true
      notes.push(`${item.label} at ${formatTime(item.at_s)} is after the end of ${media.filename} (${formatTime(duration)}) and was not used.`)
      return false
    })
    // A named moment is where to start, and it runs on to the next one. Moments close together overlap.
    const givenWindows = given.map((item, index): PlayWindow => {
      const next = given[index + 1]?.at_s ?? Infinity
      const until = next - item.at_s < NAMED_MIN_S ? item.at_s + NAMED_MIN_S : next
      return { start_s: item.at_s, end_s: Math.min(until, item.at_s + NAMED_MAX_S, duration ?? Infinity) }
    })
    given.forEach((moment, index) => {
      const same = own.find(item => Math.abs(item.time_s - moment.at_s) <= 1)
      const say = same?.clause ?? null
      chapters.push(fromRecording(media, {
        label: moment.label,
        say,
        reported: same?.origin === 'worker',
        decisive_moment: say ?? moment.label,
        decisive_origin: 'moments_file',
        decisive_source: moment.source,
        criterion_ids: same?.criterion_ids ?? [],
        cited_times_s: [moment.at_s],
      }, givenWindows[index]!))
    })

    const others = own.filter(item => !givenWindows.some(play => item.time_s >= play.start_s && item.time_s <= play.end_s))
    for (const { times, play } of windows(others.map(item => item.time_s), duration)) {
      const inside = others.filter(item => times.includes(item.time_s))
      // The most trusted source names the moment. `cited` is already in that order.
      const lead = inside[0]!
      const clauses = [...new Set(inside.filter(item => item.origin === lead.origin)
        .sort((a, b) => a.time_s - b.time_s).map(item => item.clause))]
      chapters.push(fromRecording(media, {
        label: null,
        say: clauses[0]!,
        reported: lead.origin === 'worker',
        decisive_moment: clauses.join('. '),
        decisive_origin: lead.origin,
        decisive_source: null,
        criterion_ids: [...new Set(inside.flatMap(item => item.criterion_ids))],
        cited_times_s: times,
      }, play))
    }
  }

  // Jump buttons follow the recording, whoever named the moment.
  const order = recordings.map(item => item.media_id)
  chapters.sort((a, b) => order.indexOf(a.recording!.media_id) - order.indexOf(b.recording!.media_id) || a.play!.start_s - b.play!.start_s)

  // A clip from the start of a recording shows nothing in particular, so none is made without a cited time.
  for (const media of recordings.filter(item => !chapters.some(chapter => chapter.recording?.media_id === item.media_id))) {
    const state = fromRecording(media, {
      label: null, say: null, decisive_moment: 'No time is cited for this recording.', decisive_origin: 'none',
      decisive_source: null, criterion_ids: [], cited_times_s: [],
    }, null)
    if (state.fallback) notes.push(`${media.filename}: ${state.fallback.reason}`)
    else notes.push(`No time is cited for ${media.filename}. No clip was made from it; the full recording is shown.`)
    // With every recording closed or outdated, the card needs the reason in place of the player.
    if (state.fallback && recordings.length === 1) chapters.push({ ...state, decisive_moment: state.fallback.reason })
  }

  const missing = [...new Set(allText.match(NAMED_RECORDING) ?? [])]
    .filter(name => !own.some(item => mentionsMedia(name, item, own) || item.filename.toLowerCase() === name.toLowerCase()))
  if (recordings.length) {
    for (const name of missing) notes.push(`The card names ${name}, but this recording is not attached.`)
    return { card_key: packet.card_key, chapters, notes: [...new Set(notes)] }
  }

  const important = new Set((verdict?.findings ?? packet.findings).flatMap(item => item.evidence_ids))
  const pictures = own
    .filter(item => PICTURE_TYPE.test(item.mime_type) && item.access === 'available' && item.current
      && buildRelation(sourceBuild(packet, item, own), packet.build.revision) !== 'different')
    .sort((a, b) => Number(important.has(evidenceFor(packet, b)?.evidence_id ?? '')) - Number(important.has(evidenceFor(packet, a)?.evidence_id ?? '')))
  // A picture may name its build only in its file name. Then the newest build counts, also when the card still names an older one.
  const builtAs = (item: TinsnipsMediaDescriptor) => buildInName(item.filename) ?? sourceBuild(packet, item, own)
  const uploaded = (item: TinsnipsMediaDescriptor) => evidenceFor(packet, item)?.captured_at ?? ''
  const newestNamed = pictures.filter(item => buildInName(item.filename)).sort((a, b) => uploaded(b).localeCompare(uploaded(a)))[0]
  const newest = newestNamed ? builtAs(newestNamed) : null
  const olderPictures = newest ? pictures.filter(item => buildRelation(builtAs(item), newest) === 'different' && uploaded(item) < uploaded(newestNamed!)) : []
  const cardIsOlder = newest !== null && olderPictures.some(item => buildRelation(builtAs(item), packet.build.revision) === 'same')
  if (cardIsOlder) notes.push(`The card names build ${packet.build.revision}, but newer pictures are from build ${newest}. Older pictures are shown only as such.`)
  const closed = packet.evidence.find(item => item.access.status === 'inaccessible')
  const requests = requestTexts(packet, [])
  const judged = [requests[0], decision?.question, ...packet.plan.map(item => `${item.outcome.expect}\n${item.proof_required}`)].join('\n')
  const still = {
    ...base, criterion_ids: [], request: requests[0]!, decisive_origin: 'none' as const, decisive_source: null,
    recording: null, cited_times_s: [], play: null,
  }
  const explain = (kind: ChapterFallback, reason: string, written: PlannedChapter['written'] = null) => chapters.push({
    ...still,
    chapter_id: 'no-recording',
    kind: 'explanation',
    title: written ? 'Written proof' : 'No recording',
    decisive_moment: reason,
    spoken: { request: null, moment: null, subject: [], question: null, more: null, action: null },
    pictures: [],
    picture_labels: [],
    source_build_revision: null,
    fallback: { kind, reason },
    written,
  })

  const readable = pictures.filter(item => !unreadable.has(item.media_id))
  const candidates = readable.length ? readable : pictures
  const pairs: Comparison[] = findComparisons(candidates, cardIsOlder ? {
    older: candidates.filter(item => olderPictures.includes(item)),
    newer: candidates.filter(item => buildRelation(builtAs(item), newest) === 'same'),
    builds: [packet.build.revision, newest!],
  } : null)
  const singles = candidates.filter(item => !cardIsOlder || !olderPictures.includes(item))
  if (missing.length) explain('missing_media', `The card names ${missing.join(', ')}, but no such recording is attached.`)
  else if (!pictures.length) {
    if (closed?.access.reason) explain('access_denied', closed.access.reason)
    else {
      const files = own.filter(item => !isRecording(item) && !PICTURE_TYPE.test(item.mime_type))
      const findings = [...checksOnly(verdict?.findings ?? []), ...(verdict?.findings ? [] : packet.findings)]
      const reason = `No recording and no picture is attached to this card.${files.length ? ` Its proof is written, in ${plural(files.length, 'file')}.` : ''}`
      explain('missing_media', reason, files.length || findings.length || untested.length || hold ? {
        summary: (asked.question && open_question) || reason, findings, sources: files, hold, untested, measurements: findMeasurements(packet, findings, own),
      } : null)
    }
  } else if (!pairs.length && !spokenEnd.question && !candidates.some(item => /(?:^|[^a-z])reference(?:[^a-z]|$)/i.test(item.filename))) {
    notes.push(`There is no recording and no ${decision?.asks === 'owner' ? 'question that can be spoken' : 'open question for the owner'}. The pictures are shown as they are.`)
  } else if (!pairs.length && NEEDS_MOTION_OR_SOUND.test(judged)) {
    explain('missing_media', `No recording is attached. The question is about sound, motion or time, which the ${plural(pictures.length, 'picture')} cannot show.`)
  } else {
    // With no readable picture the first ones stay planned, so that their problem is named.
    const shown = pairs.length ? pairs.flatMap(item => [item.first, item.second]).slice(0, MAX_PICTURES) : singles.slice(0, MAX_PICTURES)
    const builds = [...new Set((pairs.length ? pairs.map(item => item.second) : shown).map(builtAs).filter((item): item is string => Boolean(item)))]
    chapters.push({
      ...still,
      chapter_id: 'pictures',
      kind: 'pictures',
      title: pairs.length ? COMPARED[pairs[0]!.kind].title : 'Pictures',
      criterion_ids: [...new Set(shown.flatMap(item => evidenceFor(packet, item)?.criterion_ids ?? []))].filter(id => id !== 'no-criteria'),
      decisive_moment: `There is no recording. ${shown.length} of ${plural(pictures.length, 'attached picture')} ${shown.length === 1 ? 'is' : 'are'} shown.`,
      spoken: { request: requestSentence(requests), moment: pairs.length ? COMPARED[pairs[0]!.kind].say : null, ...spokenEnd },
      pictures: shown,
      picture_labels: shown.map((_, index) => pairs.length ? pairs[Math.floor(index / 2)]!.labels[index % 2]! : `Picture ${index + 1} of ${shown.length}`),
      source_build_revision: builds[0] ?? null,
      fallback: null,
      comparisons: pairs,
    })
  }
  return { card_key: packet.card_key, chapters, notes: [...new Set(notes)] }
}
