import { createHash } from 'node:crypto'
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import type { ReviewPacket, ReviewerVerdictRef, TinSnipCaption } from '../../../shared/reviewPacket'
import type { TinsnipsMediaDescriptor } from '../../../shared/tinsnipsApi'
import type { PresentationBlock, SequenceStep } from '../../../tinsnips/presentation'
import type { InspectorCardTarget } from '../../inspector/reader'
import {
  clipFrame,
  createMemoryLimitedFfmpegExecutor,
  extractPosterFrame,
  makeNarratedClip,
  probeRecording,
  toPlainCaptionSentence,
  type ClipJobRunOptions,
  type NarratedClipSpec,
  type RecordingProbe,
} from '../../inspector/producer'
import { runAtomicFfmpegOutputJob } from '../../inspector/producer/ffmpegRunner'
import { buildSanitizedReviewerEnv, DEFAULT_REVIEWER_MODEL, runStructuredModelCommand, type TokenUsage } from '../../inspector/reviewer/runner'
import type { CardFacts, CardSource } from '../source'
import { isRecording } from './plan'
import type { ChapterService } from './service'
import type { CardChapter } from './types'
import { isTextFile } from './written'
import { spokenText } from './timeline'
import { commandVoice, type Speak } from './voice'

const MAX_SPOKEN_WORDS = 40
const STILL_HOLD_MIN_S = 3.2
const DIAGRAM_BOX_LIMIT = 4

export const diagramBoxSchema = z.object({
  id: z.string().trim().min(1).max(32),
  label: z.string().trim().min(1).max(48),
})

export const diagramArrowSchema = z.object({
  from: z.string().trim().min(1).max(32),
  to: z.string().trim().min(1).max(32),
  label: z.string().trim().max(32).optional(),
})

export const explanationDiagramSchema = z.object({
  heading: z.string().trim().min(1).max(60),
  boxes: z.array(diagramBoxSchema).min(2).max(DIAGRAM_BOX_LIMIT),
  arrows: z.array(diagramArrowSchema).max(6).default([]),
})

export const modelClipSentenceSchema = z.object({
  text: z.string().trim().min(1).max(280),
  media_id: z.string().trim().min(1).max(256).nullable().optional(),
  start_s: z.number().min(0).nullable().optional(),
  end_s: z.number().min(0).nullable().optional(),
  quote: z.string().trim().min(1).max(400).nullable().optional(),
  diagram: explanationDiagramSchema.nullable().optional(),
})

export const modelClipPlanSchema = z.object({
  kind: z.enum(['before_after', 'walkthrough']),
  title: z.string().trim().min(1).max(80).default('Change walkthrough'),
  sentences: z.array(modelClipSentenceSchema).max(8),
  missing_proof: z.string().trim().max(220).nullable().optional(),
})

export type ModelClipPlan = z.infer<typeof modelClipPlanSchema>
export type ModelClipSentence = z.infer<typeof modelClipSentenceSchema>
export type ExplanationDiagram = z.infer<typeof explanationDiagramSchema>

export const CLIP_PLAN_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['kind', 'title', 'sentences', 'missing_proof'],
  properties: {
    kind: { type: 'string', enum: ['before_after', 'walkthrough'] },
    title: { type: 'string' },
    missing_proof: { type: ['string', 'null'] },
    sentences: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['text', 'media_id', 'start_s', 'end_s', 'quote', 'diagram'],
        properties: {
          text: { type: 'string' },
          media_id: { type: ['string', 'null'] },
          start_s: { type: ['number', 'null'] },
          end_s: { type: ['number', 'null'] },
          quote: { type: ['string', 'null'] },
          diagram: {
            type: ['object', 'null'],
            additionalProperties: false,
            required: ['heading', 'boxes', 'arrows'],
            properties: {
              heading: { type: 'string' },
              boxes: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['id', 'label'],
                  properties: { id: { type: 'string' }, label: { type: 'string' } },
                },
              },
              arrows: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['from', 'to', 'label'],
                  properties: {
                    from: { type: 'string' },
                    to: { type: 'string' },
                    label: { type: ['string', 'null'] },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
} as const

export interface VerifiedSentence {
  text: string
  proofKind: 'recording' | 'picture' | 'quote'
  media: TinsnipsMediaDescriptor | null
  startS: number | null
  endS: number | null
  quote: string | null
  quoteSourceLabel: string | null
  diagram: ExplanationDiagram | null
}

export interface VerifyClipPlanResult {
  kind: 'before_after' | 'walkthrough'
  title: string
  kept: VerifiedSentence[]
  droppedReasons: string[]
  fallbackLine: string | null
}

const wordCount = (text: string) => text.trim().split(/\s+/).filter(Boolean).length
const normalizeSpace = (text: string) => text.replace(/\s+/g, ' ').trim()
const isPicture = (media: TinsnipsMediaDescriptor) =>
  /^image\/(?:png|jpe?g|webp|gif|bmp)$/i.test(media.mime_type) || /\.(?:png|jpe?g|webp|gif|bmp)$/i.test(media.filename)

function cleanSentence(raw: string): string {
  const plain = toPlainCaptionSentence(raw)
  return /[.!?]$/.test(plain) ? plain : `${plain}.`
}

function chooseFallbackLine(kind: 'before_after' | 'walkthrough', media: TinsnipsMediaDescriptor[], droppedReasons: string[], hint?: string | null): string {
  const cleanHint = hint?.replace(/\s+/g, ' ').trim()
  if (cleanHint && cleanHint.length >= 8 && !/\b[A-Z]+-\d+\b|https?:\/\//.test(cleanHint)) {
    return /[.!?]$/.test(cleanHint) ? cleanHint : `${cleanHint}.`
  }
  const hasRecordingOrPic = media.some(m => m.access === 'available' && (isRecording(m) || isPicture(m)))
  if (kind === 'before_after' && !hasRecordingOrPic) {
    return 'There is no recording of this change.'
  }
  if (droppedReasons.some(r => r.includes('quote'))) {
    return 'The attached proof text does not match the proposed quote.'
  }
  if (droppedReasons.some(r => r.includes('time'))) {
    return 'The cited recording time lies outside the available recording.'
  }
  if (!hasRecordingOrPic) {
    return 'There is no recording or picture showing this change.'
  }
  return 'There is not enough verifiable proof to make a clip.'
}

/**
 * Checks every sentence of the model clip plan against actual card proof files,
 * recording durations, and verbatim text quotes. Drops unsupported sentences
 * and enforces the 40-word spoken budget.
 */
export function verifyClipPlan(input: {
  plan: ModelClipPlan
  media: TinsnipsMediaDescriptor[]
  probes: Record<string, RecordingProbe>
  textByMediaId: Record<string, string>
  cardCorpus: string
}): VerifyClipPlanResult {
  const { plan, media, probes, textByMediaId, cardCorpus } = input
  const byId = new Map(media.filter(m => m.access === 'available').map(m => [m.media_id, m]))
  const kept: VerifiedSentence[] = []
  const droppedReasons: string[] = []
  let usedWords = 0

  for (const raw of plan.sentences) {
    const text = cleanSentence(raw.text)
    const count = wordCount(text)
    if (!count || usedWords + count > MAX_SPOKEN_WORDS) {
      droppedReasons.push(`Sentence exceeded the ${MAX_SPOKEN_WORDS}-word spoken limit.`)
      continue
    }

    const item = raw.media_id ? byId.get(raw.media_id) ?? null : null
    if (raw.media_id && !item) {
      droppedReasons.push(`File ${raw.media_id} is not available on this card.`)
      continue
    }

    if (item && isRecording(item)) {
      const probe = probes[item.media_id]
      if (!probe || !(probe.duration_s > 0)) {
        droppedReasons.push(`Recording ${item.filename} could not be probed.`)
        continue
      }
      if (typeof raw.start_s !== 'number' || !Number.isFinite(raw.start_s) || raw.start_s < 0 || raw.start_s >= probe.duration_s) {
        droppedReasons.push(`Cited time for ${item.filename} is outside 0..${probe.duration_s.toFixed(1)}s.`)
        continue
      }
      const endS = typeof raw.end_s === 'number' && Number.isFinite(raw.end_s) ? raw.end_s : probe.duration_s
      if (endS <= raw.start_s || endS > probe.duration_s + 0.05) {
        droppedReasons.push(`Cited end time for ${item.filename} is invalid.`)
        continue
      }
      kept.push({
        text,
        proofKind: 'recording',
        media: item,
        startS: raw.start_s,
        endS: Math.min(endS, probe.duration_s),
        quote: null,
        quoteSourceLabel: item.filename,
        diagram: plan.kind === 'walkthrough' ? raw.diagram ?? null : null,
      })
      usedWords += count
      continue
    }

    if (item && isPicture(item)) {
      kept.push({
        text,
        proofKind: 'picture',
        media: item,
        startS: null,
        endS: null,
        quote: null,
        quoteSourceLabel: item.filename,
        diagram: plan.kind === 'walkthrough' ? raw.diagram ?? null : null,
      })
      usedWords += count
      continue
    }

    if (plan.kind === 'walkthrough' && raw.quote && raw.quote.trim().length >= 4) {
      const needle = normalizeSpace(raw.quote)
      const haystack = item ? textByMediaId[item.media_id] ?? '' : cardCorpus
      if (!normalizeSpace(haystack).includes(needle)) {
        droppedReasons.push(`Cited quote was not found verbatim in ${item?.filename ?? 'card text'}.`)
        continue
      }
      kept.push({
        text,
        proofKind: 'quote',
        media: item,
        startS: null,
        endS: null,
        quote: raw.quote.trim(),
        quoteSourceLabel: item?.filename ?? 'Card details',
        diagram: raw.diagram ?? null,
      })
      usedWords += count
      continue
    }

    droppedReasons.push(plan.kind === 'before_after'
      ? 'before_after sentences require a real recording or picture from this card.'
      : 'Sentence lacked a valid picture, recording timestamp, or verbatim quote.')
  }

  return {
    kind: plan.kind,
    title: plan.title,
    kept,
    droppedReasons,
    fallbackLine: kept.length === 0 ? chooseFallbackLine(plan.kind, media, droppedReasons, plan.missing_proof) : null,
  }
}

function wrapLines(text: string, maxChars: number, maxLines: number): string[] {
  const words = normalizeSpace(text).split(' ').filter(Boolean)
  const lines: string[] = []
  let current = ''
  for (const w of words) {
    if ((current ? `${current} ${w}` : w).length <= maxChars) {
      current = current ? `${current} ${w}` : w
    } else {
      if (current) lines.push(current)
      current = w
      if (lines.length >= maxLines) break
    }
  }
  if (current && lines.length < maxLines) lines.push(current)
  return lines
}

function escAss(text: string): string {
  return text.replace(/[{}\\\r\n]/g, ' ').replace(/\u00a0/g, ' ')
}

/** Builds a dark Explanation diagram PNG with boxes, arrows, and a clear "Explanation" badge (never marked as proof). */
export async function renderWalkthroughDiagramPng(
  diagram: ExplanationDiagram,
  outputPath: string,
  options: ClipJobRunOptions = {},
): Promise<void> {
  const width = 1280
  const height = 720
  const count = Math.min(diagram.boxes.length, DIAGRAM_BOX_LIMIT)
  const boxW = Math.min(250, Math.floor((width - 140 - (count - 1) * 56) / Math.max(1, count)))
  const boxH = 140
  const gap = 56
  const totalW = count * boxW + Math.max(0, count - 1) * gap
  const startX = Math.round((width - totalW) / 2)
  const boxY = 300

  const boxes = diagram.boxes.slice(0, count).map((b, i) => ({
    ...b,
    x: startX + i * (boxW + gap),
    y: boxY,
    w: boxW,
    h: boxH,
  }))

  const drawFilters: string[] = [
    // Small top-left pill background for "Explanation"
    'drawbox=x=44:y=36:w=180:h=44:color=0x23303d@0.95:t=fill',
    'drawbox=x=44:y=36:w=180:h=44:color=0xffd180@0.85:t=2',
  ]
  for (let i = 0; i < boxes.length; i++) {
    const b = boxes[i]!
    drawFilters.push(`drawbox=x=${b.x}:y=${b.y}:w=${b.w}:h=${b.h}:color=0x16222e@1:t=fill`)
    drawFilters.push(`drawbox=x=${b.x}:y=${b.y}:w=${b.w}:h=${b.h}:color=0x87c4ff@0.9:t=3`)
    if (i < boxes.length - 1) {
      const arrowX = b.x + b.w + 4
      const arrowW = gap - 8
      const arrowY = boxY + Math.floor(boxH / 2) - 2
      drawFilters.push(`drawbox=x=${arrowX}:y=${arrowY}:w=${arrowW}:h=4:color=0x61e3db@1:t=fill`)
    }
  }

  const assLines = [
    '[Script Info]', 'ScriptType: v4.00+', `PlayResX: ${width}`, `PlayResY: ${height}`, '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, OutlineColour, BackColour, Bold, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV',
    'Style: Badge,DejaVu Sans,22,&H0080D1FF,&H00000000,&H00000000,1,1,0,0,7,0,0,0',
    'Style: Title,DejaVu Sans,34,&H00FBF7F3,&H00000000,&H00000000,1,1,0,0,8,0,0,0',
    'Style: Box,DejaVu Sans,22,&H00FBF7F3,&H00000000,&H00000000,0,1,0,0,5,0,0,0',
    'Style: Arrow,DejaVu Sans,26,&H00DBE361,&H00000000,&H00000000,1,1,0,0,5,0,0,0',
    '',
    '[Events]', 'Format: Layer, Start, End, Style, Text',
    `Dialogue: 0,0:00:00.00,0:00:05.00,Badge,{\\pos(66,46)}Explanation`,
    `Dialogue: 0,0:00:00.00,0:00:05.00,Title,{\\pos(640,145)}${escAss(diagram.heading.slice(0, 56))}`,
    ...boxes.map(b => {
      const label = wrapLines(b.label, 18, 3).map(escAss).join('\\N')
      return `Dialogue: 0,0:00:00.00,0:00:05.00,Box,{\\pos(${b.x + Math.round(b.w / 2)},${b.y + Math.round(b.h / 2)})}${label}`
    }),
    ...boxes.slice(0, -1).map((b, idx) => {
      const next = boxes[idx + 1]!
      const arrow = diagram.arrows.find(a => a.from === b.id && a.to === next.id)
      const txt = arrow?.label ? `${escAss(arrow.label)}\\N>` : '>'
      return `Dialogue: 0,0:00:00.00,0:00:05.00,Arrow,{\\pos(${b.x + b.w + Math.round(gap / 2)},${boxY + Math.round(boxH / 2) - 18})}${txt}`
    }),
    '',
  ].join('\n')

  const assPath = `${outputPath}.ass`
  const tempRaw = `${outputPath}.raw.png`
  const escapedAss = assPath.replace(/[\\':]/g, '\\$&').replace(/[\\'[\],;]/g, '\\$&')
  try {
    mkdirSync(join(outputPath, '..'), { recursive: true })
    const exec = options.ffmpegExec ?? createMemoryLimitedFfmpegExecutor({
      detectLimiter: options.detectMemoryLimiter,
      detectFlock: options.detectFlock,
      lockFilePath: options.lockFilePath,
      lockMode: options.lockMode,
      lockWaitTimeoutMs: options.lockWaitTimeoutMs,
    })
    await import('node:fs').then(fs => fs.writeFileSync(assPath, assLines, 'utf8'))
    await runAtomicFfmpegOutputJob({
      outputPath: tempRaw,
      failureLabel: 'Diagram slide',
      options: { ...options, ffmpegExec: exec },
      buildArgs: (tmp: string) => [
        '-hide_banner', '-nostats', '-f', 'lavfi', '-i', `color=c=0x101a23:s=${width}x${height}:d=1`,
        '-vf', `${drawFilters.join(',')},subtitles=filename=${escapedAss}`,
        '-frames:v', '1', '-y', tmp,
      ],
    })
    await import('node:fs').then(fs => fs.renameSync(tempRaw, outputPath))
  } finally {
    rmSync(assPath, { force: true })
    rmSync(tempRaw, { force: true })
  }
}

/** Renders a dark card PNG slide showing a verified verbatim proof quote and its source filename. */
export async function renderQuoteSlidePng(
  quote: string,
  sourceLabel: string,
  outputPath: string,
  options: ClipJobRunOptions = {},
): Promise<void> {
  const width = 1280
  const height = 720
  const lines = wrapLines(`“${quote}”`, 48, 6).map(escAss).join('\\N')
  const assLines = [
    '[Script Info]', 'ScriptType: v4.00+', `PlayResX: ${width}`, `PlayResY: ${height}`, '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, OutlineColour, BackColour, Bold, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV',
    'Style: Source,DejaVu Sans Mono,22,&H00DBE361,&H00000000,&H00000000,1,1,0,0,7,0,0,0',
    'Style: Quote,DejaVu Sans,30,&H00FBF7F3,&H00000000,&H00000000,0,1,0,0,5,0,0,0',
    '',
    '[Events]', 'Format: Layer, Start, End, Style, Text',
    `Dialogue: 0,0:00:00.00,0:00:05.00,Source,{\\pos(64,52)}Quoted proof · ${escAss(sourceLabel.slice(0, 60))}`,
    `Dialogue: 0,0:00:00.00,0:00:05.00,Quote,{\\pos(640,360)}${lines}`,
    '',
  ].join('\n')

  const assPath = `${outputPath}.ass`
  const escapedAss = assPath.replace(/[\\':]/g, '\\$&').replace(/[\\'[\],;]/g, '\\$&')
  try {
    mkdirSync(join(outputPath, '..'), { recursive: true })
    await import('node:fs').then(fs => fs.writeFileSync(assPath, assLines, 'utf8'))
    await runAtomicFfmpegOutputJob({
      outputPath,
      failureLabel: 'Quote slide',
      options,
      buildArgs: (tmp: string) => [
        '-hide_banner', '-nostats', '-f', 'lavfi', '-i', `color=c=0x101a23:s=${width}x${height}:d=1`,
        '-vf', `drawbox=x=40:y=32:w=${width - 80}:h=${height - 64}:color=0x293844@0.9:t=2,subtitles=filename=${escapedAss}`,
        '-frames:v', '1', '-y', tmp,
      ],
    })
  } finally {
    rmSync(assPath, { force: true })
  }
}

export type ClipPlannerInvoker = (input: {
  cardKey: string
  prompt: string
  schema: Record<string, unknown>
  model: string
}) => Promise<{ output: unknown; tokens: TokenUsage; model?: string }>

export interface RunClipJobResult {
  ok: boolean
  noProof?: boolean
  kind: 'before_after' | 'walkthrough' | null
  durationS: number | null
  fallbackLine: string | null
  model: string | null
  tokens: TokenUsage
  error: string | null
}

function buildClipPlannerPrompt(input: {
  packet: ReviewPacket
  verdict: ReviewerVerdictRef | null
  cardKind: 'visual' | 'hard' | 'simple' | null
  media: TinsnipsMediaDescriptor[]
  probes: Record<string, RecordingProbe>
  textByMediaId: Record<string, string>
  facts: CardFacts | null
}): string {
  const { packet, verdict, cardKind, media, probes, textByMediaId, facts } = input
  const kindHint = cardKind === 'hard' ? 'walkthrough' : 'before_after'
  const mediaLines = media.map(m => {
    const kind = isRecording(m) ? 'recording' : isPicture(m) ? 'picture' : isTextFile(m) ? 'text' : 'other'
    const probe = probes[m.media_id]
    const dur = probe?.duration_s ? ` duration_s=${probe.duration_s.toFixed(1)}` : ''
    const textPreview = textByMediaId[m.media_id] ? `\nText content:\n${textByMediaId[m.media_id]!.slice(0, 1800)}` : ''
    return `- media_id=${m.media_id} kind=${kind} access=${m.access} filename="${m.filename}"${dur}${textPreview}`
  }).join('\n')

  return [
    `Write a JSON clip plan for TinSnips card ${packet.card_key} (${packet.card_title}).`,
    `Preferred kind: ${kindHint} ("before_after" for visual changes with recordings/pictures; "walkthrough" for hard backend/logic changes with pictures, quoted text, and optional explanation diagrams).`,
    'Rules:',
    '1. Total spoken words across ALL sentences MUST be at most 40 words. Plain everyday English, no ticket IDs or URLs.',
    '2. Every sentence MUST cite real proof on this card:',
    '   - For before_after: ONLY cite recordings (media_id + finite start_s & end_s inside duration) or pictures (media_id). No diagrams.',
    '   - For walkthrough: cite pictures (media_id), verbatim quotes from attached text or card text (quote), and optionally a simple explanation diagram (heading, 2-4 boxes, arrows) that clarifies the mechanism without claiming to be proof.',
    '3. Never invent file names, timestamps, measurements, or quotes.',
    '',
    `Summary intent: ${verdict?.recommendation.intent ?? packet.recommendation.intent}`,
    facts?.description ? `Card description:\n${facts.description.slice(0, 1800)}` : '',
    'Findings:',
    ...(Array.isArray(verdict?.findings) ? verdict.findings as ReviewPacket['findings'] : packet.findings).map(f => `- [${f.state}/${f.basis}] ${f.note ?? ''}`),
    'Attachments:',
    mediaLines || '(none)',
  ].filter(Boolean).join('\n')
}

export async function runClipJobForCard(input: {
  source: CardSource
  target: InspectorCardTarget
  packet: ReviewPacket
  verdict: ReviewerVerdictRef | null
  cardKind: 'visual' | 'hard' | 'simple' | null
  chapters: ChapterService
  dir: string
  resultVersion: string
  model?: string
  modelCommand?: string
  invokePlanner?: ClipPlannerInvoker
  speak?: Speak
  clipJobs?: ClipJobRunOptions
  now?: () => string
}): Promise<RunClipJobResult> {
  const { source, target, packet, verdict, cardKind, chapters, dir } = input
  const nowIso = (input.now ?? (() => new Date().toISOString()))()
  const model = input.model ?? DEFAULT_REVIEWER_MODEL
  const speak = input.speak ?? commandVoice
  let totalTokens: TokenUsage = { input: 0, output: 0, cached: 0, total: 0 }
  const workDir = join(dir, 'clip-work', `${packet.card_key}-${createHash('sha256').update(input.resultVersion).digest('hex').slice(0, 8)}`)
  mkdirSync(workDir, { recursive: true })

  try {
    const facts = source.readFacts ? await source.readFacts(target).catch(() => null) : null
    const media = (source.playbackMedia
      ? await source.playbackMedia(target).catch(() => [])
      : await source.listMedia?.(target, packet).catch(() => []) ?? [])
      .filter(m => m.card_key === packet.card_key)

    const downloaded = new Map<string, string>()
    const probes: Record<string, RecordingProbe> = {}
    const textByMediaId: Record<string, string> = {}

    if (source.openMedia) {
      for (const m of media) {
        if (m.access !== 'available') continue
        if (!isRecording(m) && !isPicture(m) && !isTextFile(m)) continue
        try {
          const opened = await source.openMedia(target, m.media_id)
          if (opened.closedReason || !opened.body || opened.status >= 400) continue
          const ext = m.filename.match(/(\.[a-z0-9]{1,8})$/i)?.[1] ?? ''
          const localPath = join(workDir, `src-${m.media_id.replace(/[^\w.-]/g, '_')}${ext}`)
          const bytes = Buffer.isBuffer(opened.body)
            ? opened.body
            : Buffer.from(await new Response(opened.body as unknown as ReadableStream).arrayBuffer())
          await import('node:fs').then(fs => fs.writeFileSync(localPath, bytes))
          downloaded.set(m.media_id, localPath)
          if (isRecording(m)) {
            probes[m.media_id] = await probeRecording(localPath, input.clipJobs)
          } else if (isTextFile(m)) {
            textByMediaId[m.media_id] = bytes.toString('utf8')
          }
        } catch {
          // Missing/unreadable attachment handled during verification
        }
      }
    }

    const cardCorpus = [
      packet.card_title,
      facts?.description ?? '',
      packet.recommendation.intent,
      ...packet.evidence.map(e => e.observation ?? ''),
      ...packet.findings.map(f => f.note ?? ''),
    ].filter(Boolean).join('\n')

    const prompt = buildClipPlannerPrompt({ packet, verdict, cardKind, media, probes, textByMediaId, facts })
    let rawPlanOutput: unknown
    let plannerModel = model
    if (input.invokePlanner) {
      const planned = await input.invokePlanner({
        cardKey: packet.card_key,
        prompt,
        schema: CLIP_PLAN_JSON_SCHEMA as unknown as Record<string, unknown>,
        model,
      })
      rawPlanOutput = planned.output
      totalTokens = planned.tokens
      if (planned.model) plannerModel = planned.model
    } else if (input.modelCommand) {
      const planned = await runStructuredModelCommand({
        command: input.modelCommand,
        model,
        prompt,
        schema: CLIP_PLAN_JSON_SCHEMA as unknown as Record<string, unknown>,
        env: buildSanitizedReviewerEnv(),
        timeoutMs: 90_000,
        kind: 'snip_plan',
        cardKey: packet.card_key,
      })
      rawPlanOutput = planned.output
      totalTokens = planned.tokens
    } else {
      throw new Error('No clip planner configured')
    }

    const parsedPlan = modelClipPlanSchema.parse(rawPlanOutput)
    const verified = verifyClipPlan({ plan: parsedPlan, media, probes, textByMediaId, cardCorpus })

    if (verified.fallbackLine || verified.kept.length === 0) {
      return {
        ok: false,
        noProof: true,
        kind: verified.kind,
        durationS: null,
        fallbackLine: verified.fallbackLine ?? 'There is no recording or verified proof for a clip on this card.',
        model: plannerModel,
        tokens: totalTokens,
        error: verified.droppedReasons[0] ?? 'no_verified_proof',
      }
    }

    // Build voice tracks, captions, stills or excerpt, and render via makeNarratedClip + extractPosterFrame
    const voiceDir = join(dir, 'voice')
    mkdirSync(voiceDir, { recursive: true })
    const speechItems = verified.kept.map(s => spokenText(s.text))
    const voiceFiles = new Map<string, { path: string; seconds: number }>()
    let allVoiced = true
    for (const spoken of speechItems) {
      const vPath = join(voiceDir, `${createHash('sha256').update(`pass4\n${spoken}`).digest('hex').slice(0, 16)}.wav`)
      const secs = await speak(spoken, vPath)
      if (secs === null) {
        allVoiced = false
        break
      }
      voiceFiles.set(spoken, { path: vPath, seconds: secs })
    }

    const recordings = verified.kept.filter(s => s.proofKind === 'recording' && s.media && downloaded.has(s.media.media_id))
    const useSingleRecording = verified.kind === 'before_after' && recordings.length === 1 && verified.kept.length === 1
    const clipId = `clip-${createHash('sha256').update(input.resultVersion).digest('hex').slice(0, 10)}`
    const clipsDir = join(dir, 'clips')
    mkdirSync(clipsDir, { recursive: true })
    const clipOutPath = join(clipsDir, `${packet.card_key}-${clipId}.mp4`)
    const posterOutPath = join(clipsDir, `${packet.card_key}-${clipId}-poster.png`)

    let spec: NarratedClipSpec
    let durationS = 0
    const captions: TinSnipCaption[] = []
    const steps: SequenceStep[] = []
    let hasExplanation = false

    if (useSingleRecording) {
      const only = recordings[0]!
      const probe = probes[only.media!.media_id]!
      const startS = only.startS!
      const endS = only.endS!
      const span = Math.max(0.5, endS - startS)
      const spoken = spokenText(only.text)
      const lineDur = allVoiced ? voiceFiles.get(spoken)!.seconds : Math.max(2.5, wordCount(only.text) / 2.5)
      const holdBefore = Number((lineDur + 0.6).toFixed(2))
      const frame = probe.width && probe.height ? clipFrame(probe.width, probe.height) : { width: 1280, height: 720 }
      durationS = Number((holdBefore + span + 0.4).toFixed(2))
      captions.push({
        start_s: 0.3,
        end_s: Number((0.3 + lineDur).toFixed(2)),
        text: only.text,
        role: 'takeaway',
      })
      spec = {
        frame,
        hold_before_s: holdBefore,
        hold_after_s: 0.4,
        has_video: probe.width !== null,
        has_audio: probe.has_audio,
        mono_audio: probe.mono,
        voice: allVoiced ? [{ path: voiceFiles.get(spoken)!.path, start_s: 0.3 }] : [],
        labels: [
          { start_s: 0, end_s: holdBefore, text: 'Before' },
          { start_s: holdBefore, end_s: durationS, text: 'After' },
        ],
      }
      await makeNarratedClip({
        spec,
        source: { path: downloaded.get(only.media!.media_id)!, startS, endS },
        stills: [],
        outputPath: clipOutPath,
        ...input.clipJobs,
      })
      await extractPosterFrame({ sourcePath: clipOutPath, timeS: Math.min(durationS * 0.5, holdBefore + 0.2), outputPath: posterOutPath, ...input.clipJobs })
      steps.push({
        step_id: 'step-1',
        timestamp_label: `${startS.toFixed(1)}s`,
        timestamp_s: startS,
        actor: 'Proof recording',
        action: only.quoteSourceLabel ?? only.media!.filename,
        observation: only.text,
        decisive: true,
        source_evidence_id: only.media!.media_id,
        media_url: only.media!.media_url,
        poster_url: null,
        media_caption: only.media!.filename,
      })
    } else {
      const stills: Array<{ path: string; durationS: number }> = []
      const labels: NarratedClipSpec['labels'] = []
      const voice: NarratedClipSpec['voice'] = []
      let at = 0
      let slideIdx = 0

      for (const s of verified.kept) {
        const spoken = spokenText(s.text)
        const lineDur = allVoiced ? voiceFiles.get(spoken)!.seconds : Math.max(STILL_HOLD_MIN_S, wordCount(s.text) / 2.5)
        const segDur = Number(Math.max(STILL_HOLD_MIN_S, lineDur + 0.5).toFixed(2))
        let slidePath: string | null = null
        let stepLabel = s.quoteSourceLabel ?? 'Proof'

        if (s.proofKind === 'picture' && s.media && downloaded.has(s.media.media_id)) {
          slidePath = downloaded.get(s.media.media_id)!
        } else if (s.proofKind === 'quote' && s.quote) {
          slidePath = join(workDir, `quote-${++slideIdx}.png`)
          await renderQuoteSlidePng(s.quote, stepLabel, slidePath, input.clipJobs)
        } else if (s.proofKind === 'recording' && s.media && downloaded.has(s.media.media_id)) {
          slidePath = join(workDir, `frame-${++slideIdx}.png`)
          await extractPosterFrame({ sourcePath: downloaded.get(s.media.media_id)!, timeS: s.startS ?? 0, outputPath: slidePath, ...input.clipJobs })
        }

        if (slidePath) {
          stills.push({ path: slidePath, durationS: segDur })
          const topLabel = verified.kind === 'before_after'
            ? (slideIdx === 0 && stills.length === 1 ? 'Before' : 'After')
            : s.proofKind === 'quote' ? `Quote · ${stepLabel.slice(0, 28)}` : stepLabel.slice(0, 32)
          labels.push({ start_s: at, end_s: Number((at + segDur).toFixed(2)), text: topLabel })
          captions.push({ start_s: Number((at + 0.2).toFixed(2)), end_s: Number((at + lineDur + 0.2).toFixed(2)), text: s.text, role: 'takeaway' })
          if (allVoiced) voice.push({ path: voiceFiles.get(spoken)!.path, start_s: Number((at + 0.2).toFixed(2)) })
          steps.push({
            step_id: `step-${steps.length + 1}`,
            timestamp_label: `${at.toFixed(0)}s`,
            timestamp_s: at,
            actor: 'Proof',
            action: stepLabel,
            observation: s.quote ?? s.text,
            decisive: true,
            source_evidence_id: s.media?.media_id ?? null,
            media_url: s.media?.media_url ?? null,
            poster_url: null,
            media_caption: s.media?.filename ?? stepLabel,
          })
          at = Number((at + segDur).toFixed(2))
        }

        if (verified.kind === 'walkthrough' && s.diagram) {
          hasExplanation = true
          const diagDur = 3.5
          const diagPath = join(workDir, `diag-${++slideIdx}.png`)
          await renderWalkthroughDiagramPng(s.diagram, diagPath, input.clipJobs)
          stills.push({ path: diagPath, durationS: diagDur })
          labels.push({ start_s: at, end_s: Number((at + diagDur).toFixed(2)), text: 'Explanation' })
          captions.push({ start_s: Number((at + 0.2).toFixed(2)), end_s: Number((at + diagDur - 0.2).toFixed(2)), text: `Explanation: ${s.diagram.heading}`, role: 'context' })
          steps.push({
            step_id: `exp-${steps.length + 1}`,
            timestamp_label: `${at.toFixed(0)}s`,
            timestamp_s: at,
            actor: 'Explanation',
            action: 'Explanation',
            observation: `${s.diagram.heading}: ${s.diagram.boxes.map(b => b.label).join(' -> ')}`,
            decisive: false,
            source_evidence_id: null,
            media_url: null,
            poster_url: null,
            media_caption: null,
          })
          at = Number((at + diagDur).toFixed(2))
        }
      }

      durationS = at
      if (stills.length === 0 || durationS <= 0) {
        return {
          ok: false,
          noProof: true,
          kind: verified.kind,
          durationS: null,
          fallbackLine: verified.fallbackLine ?? 'There is no recording or picture showing this change.',
          model: plannerModel,
          tokens: totalTokens,
          error: 'no_renderable_stills',
        }
      }
      spec = {
        frame: { width: 1280, height: 720 },
        hold_before_s: 0,
        hold_after_s: 0,
        has_video: true,
        has_audio: false,
        mono_audio: false,
        voice,
        labels,
      }
      await makeNarratedClip({ spec, source: null, stills, outputPath: clipOutPath, ...input.clipJobs })
      await extractPosterFrame({ sourcePath: clipOutPath, timeS: Math.min(durationS * 0.5, 0.5), outputPath: posterOutPath, ...input.clipJobs })
    }

    const proofMedia = [...new Map(verified.kept.flatMap(s => s.media ? [[s.media.media_id, s.media]] : [])).values()]
    const firstProof = proofMedia[0] ?? null
    const cues = captions.map((c, i) => ({
      cue_id: `cue-${i + 1}`,
      start_s: c.start_s,
      end_s: c.end_s,
      text: c.text,
      role: (c.role ?? 'takeaway') as 'context' | 'takeaway' | 'question' | 'transition',
    }))
    const blocks: PresentationBlock[] = [{
      block_id: `blk-${clipId}`,
      format: 'sequence',
      title: hasExplanation ? 'Explanation & proof' : verified.title,
      summary: verified.kept.map(s => s.text).join(' '),
      source_evidence_ids: proofMedia.map(m => m.media_id),
      criterion_ids: packet.plan.map(p => p.criterion_id),
      original_time_range: useSingleRecording && recordings[0] ? { start_s: recordings[0].startS!, end_s: recordings[0].endS! } : null,
      timed_captions: captions,
      narration_cues: cues,
      silent_stretches: [],
      evidence_categories: ['visual'],
      steps,
    }]

    const proposedAction = (verdict?.recommendation.action ?? packet.recommendation.action) as string | null
    const chapter: CardChapter = {
      chapter_id: clipId,
      card_key: packet.card_key,
      title: verified.title,
      criterion_ids: packet.plan.map(p => p.criterion_id),
      open_question: typeof verdict?.open_question === 'string' ? verdict.open_question : packet.recommendation.remaining_question,
      proposed_action: proposedAction,
      request: packet.card_title,
      decisive_moment: verified.kept.map(s => s.text).join(' '),
      decisive_origin: 'inspector',
      decisive_source: firstProof?.filename ?? null,
      decisive_s: useSingleRecording ? recordings[0]!.startS : null,
      source_media_id: firstProof?.media_id ?? null,
      source_media_ids: proofMedia.map(m => m.media_id),
      source_card_key: firstProof?.card_key ?? packet.card_key,
      source_label: firstProof?.filename ?? null,
      source_build_revision: packet.build.revision,
      build_revision: packet.build.revision,
      review_cycle_id: packet.review_cycle_id,
      packet_version: packet.packet_version,
      related_card_keys: [],
      start_s: 0,
      end_s: durationS,
      duration_s: durationS,
      media_id: clipId,
      media_url: `/api/tinsnips/media/${encodeURIComponent(packet.card_key)}/${encodeURIComponent(clipId)}`,
      poster_url: `/api/tinsnips/media/${encodeURIComponent(packet.card_key)}/${encodeURIComponent(`${clipId}-poster`)}`,
      original_url: firstProof?.media_url ?? null,
      original_start_s: useSingleRecording ? recordings[0]!.startS : null,
      original_end_s: useSingleRecording ? recordings[0]!.endS : null,
      original_offset_s: spec.hold_before_s,
      captions,
      narration_cues: cues.map(({ cue_id, start_s, end_s, text }) => ({ cue_id, start_s, end_s, text })),
      silent_stretches: [],
      voice_available: allVoiced,
      current: true,
      fallback_reason: null,
      fallback_text: null,
      source_evidence_id: null,
      moment_id: null,
      made_at: nowIso,
      blocks,
    }

    chapters.saveMadeClip({
      cardKey: packet.card_key,
      packetVersion: packet.packet_version,
      resultAt: verdict?.logged_at ?? null,
      chapter,
      clipPath: clipOutPath,
      posterPath: posterOutPath,
      notes: verified.droppedReasons,
    })

    return {
      ok: true,
      kind: verified.kind,
      durationS,
      fallbackLine: null,
      model: plannerModel,
      tokens: totalTokens,
      error: null,
    }
  } catch (error) {
    return {
      ok: false,
      kind: cardKind === 'hard' ? 'walkthrough' : 'before_after',
      durationS: null,
      fallbackLine: 'A clip could not be made for this change.',
      model: model,
      tokens: totalTokens,
      error: error instanceof Error ? error.message : String(error),
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
}
