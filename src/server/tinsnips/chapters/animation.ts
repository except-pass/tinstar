import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { ownerDecision } from '../../../shared/ownerDecision'
import type { ReviewPacket, ReviewerVerdictRef } from '../../../shared/reviewPacket'
import { cardDisplayTitle } from '../../../shared/snipText'
import { snipVersionId } from '../../../shared/snipVersion'
import type { TinsnipsMediaDescriptor } from '../../../shared/tinsnipsApi'
import { formatWebVtt } from '../../inspector/producer'
import { captureAnimation } from '../capture'
import { fileHash } from '../corpus'
import type { RunClipJobResult } from './clipJob'
import { evidenceFor } from './plan'
import type { ChapterService } from './service'
import { render } from './animationProcess'
import type { CardChapter, ChapterVerdict } from './types'
import { wavSeconds, type Speak } from './voice'

interface AnimationInput {
  packet: ReviewPacket
  verdict: ReviewerVerdictRef | null
  chapters: ChapterService
  resultVersion: string
  nowIso: string
  dir: string
  inputDir: string
  workDir: string
  speak: Speak
  proof: { item: TinsnipsMediaDescriptor; path: string; text: string }[]
  isStillCurrent?: () => Promise<boolean>
}

// One row owns the spoken line, muted action and citation. Never skip a malformed beat.
export function storyboard(markdown: string) {
  const rows = markdown.split(/\r?\n/).filter(line => /^\s*\|\s*\d/.test(line))
  if (!rows.length) throw new Error('Missing storyboard')
  return rows.map((line, index) => {
    const [, id, text, action, citation, end] = line.trim().split('|').map(s => s.trim())
    if (Number(id) !== index + 1 || !text || !action || !citation || end !== '')
      throw new Error('Incomplete storyboard beat')
    return { i: index + 1, text, action, citation }
  })
}

async function narrate(beats: ReturnType<typeof storyboard>, dir: string, speak: Speak) {
  const cues = []
  let start = 0.28
  for (const { i, text } of beats) {
    const wav = join(dir, i + '.wav')
    if (!await speak(text, wav)) throw new Error('Narration unavailable')
    const dur = wavSeconds(wav)
    if (!dur || start + dur + 1.35 > 90) throw new Error('Missing or overlong speech')
    cues.push({ i, text, start, dur, end: start + dur })
    start += dur + 0.18
  }
  return cues
}

export async function makeAnimation(input: AnimationInput): Promise<RunClipJobResult> {
  const { packet, verdict, chapters, proof, resultVersion } = input
  const { card_key, packet_version, review_cycle_id } = packet
  const resultAt = verdict?.logged_at ?? null
  const result: RunClipJobResult = { ok: false, kind: 'walkthrough', durationS: null, fallbackLine: null,
    model: null, tokens: { input: 0, output: 0, cached: 0, total: 0 }, error: null }
  const id = 'clip-' + randomUUID()
  // The voice command caches by filename. A retry after an interrupted render needs fresh files.
  const workDir = join(input.workDir, id)
  const clip = join(input.dir, 'clips', id + '.mp4')
  const local = (name: string) => join(workDir, name)
  const stale = async () => input.isStillCurrent && !await input.isStillCurrent()
  try {
    const first = proof[0]?.item
    if (!first) throw new Error('No readable original evidence')
    await mkdir(workDir, { mode: 0o700 })
    // Only the operator's private folder supplies code. Attachments are data, never scripts.
    for (const name of ['storyboard.md', 'scene.svg', 'timeline.js'])
      await copyFile(join(input.inputDir, name), local(name))
    const beats = storyboard(await readFile(local('storyboard.md'), 'utf8'))
    const cues = await narrate(beats, workDir, input.speak)
    const captions = cues.map(({ text, start, end }) => ({ text, start_s: start, end_s: end }))
    await writeFile(local('captions.vtt'), formatWebVtt(captions))
    await writeFile(local('cues.json'), JSON.stringify(cues))
    await writeFile(local('evidence.txt'), proof.map(p => p.text).join('\n'))
    const metrics = await render(workDir)
    const clip_sha256 = await fileHash(local('film.mp4'))
    const text = cardDisplayTitle({ line: verdict?.line, title: packet.card_title })
    const version = snipVersionId({ card_key, review_cycle_id, packet_version, result_version: resultVersion, text, clip_sha256 })
    const question = typeof verdict?.open_question === 'string' ? verdict.open_question.trim() || null : null
    const chapter: CardChapter = {
      card_key, packet_version, review_cycle_id, chapter_id: id, title: 'Illustration · ' + packet.card_title,
      criterion_ids: packet.plan.map(p => p.criterion_id), request: packet.card_title,
      open_question: verdict ? ownerDecision(verdict)?.question ?? question : null,
      proposed_action: verdict?.recommendation.action ?? packet.recommendation.action,
      decisive_moment: cues.at(-1)!.text, decisive_origin: 'inspector', decisive_source: first.filename, decisive_s: null,
      source_media_id: first.media_id, source_media_ids: proof.map(p => p.item.media_id),
      source_card_key: card_key, source_label: first.filename, source_evidence_id: evidenceFor(packet, first)?.evidence_id ?? null,
      source_build_revision: evidenceFor(packet, first)?.build_revision ?? null, build_revision: packet.build.revision,
      related_card_keys: packet.related_cards.map(card => card.key), start_s: 0, end_s: metrics.seconds, duration_s: metrics.seconds,
      media_id: id, media_url: '/api/tinsnips/media/' + encodeURIComponent(card_key) + '/' + id, poster_url: null,
      original_url: first.media_url, original_start_s: null, original_end_s: null, original_offset_s: 0,
      captions, narration_cues: captions.map((cue, i) => ({ ...cue, cue_id: 'cue-' + (i + 1) })),
      silent_stretches: [], voice_available: true, current: true, fallback_reason: null, fallback_text: null,
      moment_id: null, made_at: input.nowIso,
    }
    await mkdir(dirname(clip), { recursive: true })
    if (await stale()) return { ...result, superseded: true }
    await rename(local('film.mp4'), clip)
    chapters.saveMadeClip({ cardKey: card_key, packetVersion: packet_version, resultAt, chapter, clipPath: clip, posterPath: null })
    const context = { packet, verdict, evidence: proof.map(p => p.item) }
    const final = { chapter, storyboard: beats, transcript: cues, metrics, resultVersion, clip_sha256 }
    captureAnimation(version, context, final, {
      clip, storyboard: local('storyboard.md'), narration: local('voice.wav'), captions: local('captions.vtt'), cues: local('cues.json'),
      scene: local('scene.svg'), timeline: local('timeline.js'), composition: local('scene/index.html'),
      ...Object.fromEntries(proof.map(({ item, path }) => ['proof-' + item.media_id, path])),
    })
    return { ...result, ok: true, durationS: metrics.seconds }
  } catch (error) {
    await rm(clip, { force: true })
    if (await stale()) return { ...result, superseded: true }
    // The regular written chapter also replaces any previously playable version.
    // Only pass text originals here so the fallback cannot produce a movie.
    await chapters.make({
      packet, media: proof.map(p => p.item),
      verdict: verdict && { packet_version, verdict: verdict as ChapterVerdict['verdict'] },
    }, async media => ({ ok: true, path: proof.find(p => p.item.media_id === media.media_id)!.path }))
    // Keep paths, source text and renderer stderr out of the card.
    const message = error instanceof Error ? error.message : ''
    const reason = message.match(/(?:^|Error: )(Quality: [a-z0-9 ]+)/im)?.[1]
      ?? (message.startsWith('Command failed') ? 'Renderer failed' : 'Animation unavailable')
    return { ...result, writtenFallback: true, error: reason,
      fallbackLine: 'The illustration could not be used. Read the written review and its original evidence.' }
  }
}
