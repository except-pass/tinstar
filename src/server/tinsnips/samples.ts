import { mkdir, readFile, rename } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { TINSNIPS_API_FIXTURE_V1 } from '../../shared/tinsnipsApi.fixture'
import type { ReviewPacket } from '../../shared/reviewPacket'
import type { TinsnipsChapter } from '../../shared/tinsnipsApi'
import type { PresentationBlock } from '../../tinsnips/presentation'
import { createMemoryLimitedFfmpegExecutor } from '../inspector/producer/ffmpegRunner'
import { IsolatedSource } from './isolated'
import { textVersion } from './savedInput'
import { intakeVersionKey, type TinsnipsStore } from './store'

async function sampleFiles(root: string) {
  const dir = join(root, 'tinsnips', 'isolated', 'media')
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const run = createMemoryLimitedFfmpegExecutor()
  async function generate(name: string, args: string[]) {
    const path = join(dir, name)
    const existing = await readFile(path).catch(() => null)
    if (existing?.length) return existing
    const tmp = join(dir, randomUUID() + '-' + name)
    const result = await run(['-nostdin', '-loglevel', 'error', '-filter_threads', '1', ...args, '-threads', '2', tmp])
    if (result.exitCode !== 0) throw new Error('Could not generate sample media: ' + result.stderr.slice(0, 300))
    await rename(tmp, path)
    return readFile(path)
  }
  const video = await generate('clock.mp4', ['-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=15:decimals=1',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100', '-t', '24', '-pix_fmt', 'yuv420p',
    '-c:v', 'libx264', '-preset', 'veryfast', '-c:a', 'aac', '-movflags', '+faststart'])
  const picture = (x: number) => generate('control-' + x + '.png', ['-f', 'lavfi', '-i',
    'color=c=0x152332:s=640x360,drawbox=x=40:y=40:w=560:h=280:c=0x304861:t=fill,' +
    'drawbox=x=72:y=76:w=280:h=24:c=white:t=fill,drawbox=x=72:y=128:w=400:h=12:c=0xa7bed3:t=fill,' +
    'drawbox=x=' + x + ':y=230:w=156:h=56:c=0x53e3b7:t=fill', '-frames:v', '1'])
  return [video, await picture(72), await picture(412)]
}

const stories = [
  ['Choose a checkout button position', 'The button was hard to reach beside the order total.', 'Compare left and right placement with the earlier layout.'],
  ['Keep a visible timer during export', 'The progress display stopped during export.', 'Keep elapsed seconds visible while the tone plays.'],
  ['Match the approved footer', 'The checkout control was aligned to the wrong edge.', 'Line up the control with the right edge of the footer.'],
  ['Measure elapsed time', 'Export latency was unclear.', 'Compare the timer with a ten-second target.'],
  ['Check the order of events', 'The final state appeared too early.', 'Verify the start, progress and finish in order.'],
  ['Summarize a completed check', 'A text-only check had no readable summary.', 'Show the result with its source and no recording.'],
  ['Simulate a refused move', 'A transition may be refused.', 'Keep the other selected cards moving.'],
  ['Simulate a changed build', 'A build may change during confirmation.', 'Leave the replacement build for a new review.'],
  ['Simulate a lost response', 'A connection may close after a write.', 'Read the receipt again without repeating the move.'],
  ['Simulate evidence closing', 'A recording may become private.', 'Stop playback after access is revoked.'],
  ['Simulate a late arrival', 'A card can arrive during confirmation.', 'Keep the new arrival out of the earlier selection.'],
] as const

function blocks(packet: ReviewPacket, index: number, urls: string[]): PresentationBlock[] {
  const base = { block_id: 'sample-' + index, title: packet.card_title, summary: stories[index]![2],
    source_evidence_ids: packet.evidence.map(item => item.evidence_id), criterion_ids: ['AC-01'],
    original_time_range: null, timed_captions: [], narration_cues: [], silent_stretches: [], evidence_categories: [] }
  const side = (label: string, i: number) => ({ label, media_kind: 'image' as const, media_url: urls[i]!,
    poster_url: null, captured_at: packet.assembled_at, build_revision: packet.build.revision, revision: 'Layout ' + i, notes: null })
  if (index === 0) return ['Position', 'Before and after'].map((title, i) => ({
    ...base, block_id: 'layout-' + i, title, format: 'before_after', before: side(i ? 'Before' : 'Left', 1),
    after: side(i ? 'After' : 'Right', 2), sync_playback: false, default_mode: i ? 'slider' : 'side_by_side',
  }))
  if (index === 2) return [{ ...base, format: 'reference_actual', reference: side('Reference', 2),
    actual: side('Actual', 2), differences: [] }]
  if (index === 3) return [{ ...base, format: 'measurement', rows: [{
    metric_id: 'timer', label: 'Elapsed time', expected: '10', observed: '10', unit: 's', difference: '0',
    threshold: '10 s', status: 'within_threshold', context: 'Generated clock', source_label: 'Clock at ten seconds', source_url: urls[0]! + '#t=10',
  }] }]
  if (index === 4) return [{ ...base, format: 'sequence', steps: [1, 8, 18].map((t, i) => ({
    step_id: String(i), timestamp_label: t + ' s', timestamp_s: t, actor: 'Timer', action: ['Start', 'Progress', 'Finish'][i]!,
    media_url: null, poster_url: null, media_caption: null,
    observation: 'The timer reads ' + t + ' seconds.', decisive: i === 1, source_evidence_id: packet.evidence[0]!.evidence_id,
  })) }]
  if (index === 5) return [{ ...base, format: 'evidence_summary', fallback_reason: 'primary',
    supported_claims: [{ claim_id: 'summary', text: 'The sample has one recorded outcome.', basis: 'independent', evidence_ids: base.source_evidence_ids }],
    unresolved_checks: [], sources: [{ evidence_id: base.source_evidence_ids[0]!, label: 'Sample inspection log', url: null, access_note: null }],
    reconstruction_disclaimer: null }]
  return [{ ...base, format: 'demonstration', media_url: urls[0]!, poster_url: null, has_original_audio: true,
    focus_area: null, jump_to_original_url: urls[0]!, jump_to_original_s: 8 }]
}

export function createSamples(root: string, store: TinsnipsStore) {
  const indices = new Map<string, number>()
  const bytes: Record<string, Buffer> = {}
  const types: Record<string, string> = {}
  const templates = TINSNIPS_API_FIXTURE_V1.cards
  const packets: ReviewPacket[] = stories.map(([title, problem, intent], index) => {
    const packet = structuredClone(templates[index < 3 ? index : 1]!.packet)
    const key = 'DEMO-' + (201 + index)
    packet.card_key = key
    packet.card_title = title
    packet.review_cycle_id = 'review-' + key
    packet.packet_version = 'version-' + key
    packet.problem = problem
    packet.intent = intent
    packet.plan[0]!.outcome.expect = intent
    const evidence = packet.evidence[0]!
    evidence.observation = index === 5 ? 'One result is recorded.' : 'The sample clock advances with a continuous tone.'
    const urls = [0, 1, 2].map(i => {
      const id = evidence.evidence_id + '-' + (i + 1)
      indices.set(key + ':' + id, i)
      types[key + ':' + id] = i ? 'image/png' : 'video/mp4'
      return '/api/tinsnips/media/' + key + '/' + id + '?scope=isolated'
    })
    evidence.source.url = index === 5 ? null : urls[0]!
    evidence.media = index === 5 ? [] : urls.slice(0, index === 0 || index === 2 ? 3 : 1).map((url, i) => ({
      url, kind: i ? 'image' : 'video', caption: ['Clock and tone', 'Left placement', 'Right placement'][i]!,
    }))
    const text = index === 0 ? 'Which placement works better?' : intent
    packet.recommendation.intent = text
    packet.recommendation.remaining_question = index === 0 ? text : null
    packet.findings[0]!.note = text
    if (!store.latestVerdict(key)) store.saveVerdict(key, { packet_version: packet.packet_version, review_cycle_id: packet.review_cycle_id,
      recommendation: packet.recommendation, logged_at: packet.assembled_at, short_reason: text,
      owner_note: { asked_for: intent, got: evidence.observation, not_perfect: null,
        question: packet.recommendation.remaining_question ?? 'Accept this?', more: text } })
    const chapter: TinsnipsChapter = {
      chapter_id: 'sample-' + key, card_key: key, title, start_s: 0, end_s: 16, duration_s: 16, criterion_ids: ['AC-01'],
      open_question: packet.recommendation.remaining_question, proposed_action: index ? 'Spot-check the sample result.' : text,
      request: intent, decisive_moment: evidence.observation, media_url: null, original_url: index === 5 ? null : urls[0]!,
      original_start_s: index === 5 ? null : index === 3 ? 10 : 8, captions: [], narration_cues: [], silent_stretches: [],
      voice_available: false, current: true, fallback_reason: null, blocks: blocks(packet, index, urls),
    }
    store.saveChapter(key, chapter.chapter_id, packet.packet_version, chapter)
    return packet
  })
  const late = packets.pop()!
  for (const template of templates.slice(3)) {
    const packet = structuredClone(template.packet)
    packet.card_key = 'DEMO-' + (220 + packets.length)
    packet.review_cycle_id = 'review-' + packet.card_key
    for (const request of packet.evidence_requests) { request.card_key = packet.card_key; request.review_cycle_id = packet.review_cycle_id }
    for (const evidence of packet.evidence) {
      evidence.source.url = null
      evidence.media = []
    }
    packet.problem = packet.recommendation.blockers[0]
    packet.intent = packet.recommendation.intent
    if (template.verdict) store.saveVerdict(packet.card_key, { ...template.verdict, review_cycle_id: packet.review_cycle_id })
    packets.push(packet)
  }
  const topicCards = [
    ['DEMO-241', 'Keep the sample receipt total visible', 'Checkout', 'The receipt total stays on screen.', 'Done'],
    ['DEMO-242', 'Keep the sample pay button reachable', 'Checkout', 'The pay button stays reachable.', 'Done'],
    ['DEMO-243', 'Keep the sample export clock running', 'Export', 'The export clock keeps running.', 'Waiting for Prod Release'],
    ['DEMO-244', 'Keep the sample export summary readable', 'Export', 'The export summary stays readable.', 'Waiting for Prod Release'],
  ] as const
  const topicPackets: ReviewPacket[] = []
  for (const [key, title, topic, line, destination] of topicCards) {
    const packet = structuredClone(templates[1]!.packet)
    packet.card_key = key
    packet.card_title = title
    packet.review_cycle_id = 'review-' + key
    packet.packet_version = 'version-' + key
    packet.comment_marks = []
    packet.coverage_notes = { comments_complete: true, attachments_status: 'available' }
    packet.recommendation = { action: 'accept', destination, eligible: true, blockers: [], remaining_question: null, intent: line, unmet_criterion_ids: [] }
    packet.owner_choice = null
    packet.plan = packet.plan.slice(0, 1).map(c => ({ ...c, owner_reserved: null }))
    packet.evidence = packet.evidence.slice(0, 1).map(ev => ({
      ...ev,
      criterion_ids: [packet.plan[0]!.criterion_id],
      reported_by: 'inspector:gpt-6.3-astra',
      build_revision: packet.build.revision,
      access: { status: 'available', reason: null },
      source: { ...ev.source, url: null },
      media: [],
    }))
    packet.findings = [{
      criterion_id: packet.plan[0]!.criterion_id,
      state: 'pass',
      basis: 'independent',
      verifier: 'inspector:gpt-6.3-astra',
      checked_at: '2026-12-26T10:00:00Z',
      evidence_ids: [packet.evidence[0]!.evidence_id],
      note: 'Sample check confirmed.',
    }]
    packets.push(packet)
    topicPackets.push(packet)
    const loggedAt = '2026-12-26T10:05:00Z'
    const versionKey = intakeVersionKey(packet)
    store.enqueueIntakeJob({
      version_key: versionKey,
      card_key: key,
      review_cycle_id: packet.review_cycle_id,
      packet_version: packet.packet_version,
      text_version: textVersion(packet),
      comments_hash: '[]',
      nowIso: loggedAt,
    })
    store.completeIntakeResult({
      versionKey,
      packet,
      verdict: Object.assign({
        schema: 'tinstar.inspector-verdict.v1',
        card_key: key,
        review_cycle_id: packet.review_cycle_id,
        packet_version: packet.packet_version,
        comments_read: [],
        plan: packet.plan,
        findings: packet.findings,
        recommendation: packet.recommendation,
        logged_at: loggedAt,
        model: 'gpt-6.3-astra',
        sandbox: 'read-only',
      }, { topic, line, card_kind: 'simple' as const }),
      secondLook: {
        card_key: key,
        review_cycle_id: packet.review_cycle_id,
        packet_version: packet.packet_version,
        verdict_logged_at: loggedAt,
        checked_at: '2026-12-26T10:06:00Z',
        model: 'gpt-6.3-astra',
        sandbox: 'read-only',
        tokens: { input: 1, output: 1, total: 2 },
        criteria: [{ criterion_id: packet.plan[0]!.criterion_id, confirmed: true, note: 'Confirmed.' }],
        line_supported: true,
        line_concern: null,
        concerns: [],
        summary: 'Confirmed.',
      },
      inspectorTokens: null,
      nowIso: loggedAt,
    })
  }
  const source = new IsolatedSource(root, store, packets, bytes, types)
  let ready: Promise<void> | undefined
  const prepare = () => ready ??= sampleFiles(root).then(media => {
    for (const [key, index] of indices) bytes[key] = media[index]!
  })
  const list = source.listReviewCards.bind(source)
  source.listReviewCards = async () => {
    try { await prepare() } catch {
      return { targets: [], complete: false, expected: 0, reason: 'Sample media could not be generated.' }
    }
    return list()
  }
  const listMedia = source.listMedia.bind(source)
  source.listMedia = async (target, packet) => {
    await prepare()
    return listMedia(target, packet)
  }
  source.failures.add(packets[6]!.card_key)
  source.loseReadback.add(packets[8]!.card_key)
  source.afterSelection = keys => {
    if (!packets.includes(late)) packets.push(late)
    const changed = packets[7]!
    if (keys.includes(changed.card_key)) changed.packet_version += '-new'
    const closed = packets[9]!
    if (keys.includes(closed.card_key)) closed.evidence[0]!.access = { status: 'inaccessible', reason: 'Sample access revoked.' }
  }
  return source
}
