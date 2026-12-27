import { createHash } from 'node:crypto'
import { closeSync, createWriteStream, mkdirSync, openSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { ownerDecision } from '../../../shared/ownerDecision'
import type { ReviewPacket, ReviewerVerdictRef, TinSnipCaption } from '../../../shared/reviewPacket'
import type { TinsnipsMediaDescriptor } from '../../../shared/tinsnipsApi'
import type { PresentationBlock, SequenceStep } from '../../../tinsnips/presentation'
import type { InspectorCardTarget } from '../../inspector/reader'
import {
  clipFrame,
  createMemoryLimitedFfmpegExecutor,
  extractPosterFrame,
  makeSegmentedClip,
  probeRecording,
  toPlainCaptionSentence,
  type ClipJobRunOptions,
  type RecordingProbe,
  type SegmentedClipPiece,
} from '../../inspector/producer'
import { runAtomicFfmpegOutputJob } from '../../inspector/producer/ffmpegRunner'
import {
  buildSanitizedReviewerEnv,
  DEFAULT_REVIEWER_MODEL,
  isQuotaRefusalText,
  QuotaRefusalError,
  runStructuredModelCommand,
  type TokenUsage,
} from '../../inspector/reviewer/runner'
import type { OpenedImageAttachment } from '../../inspector/reviewer/types'
import type { CardFacts, CardSource } from '../source'
import type { SecondLookResult } from '../secondLook'
import { buildRelation, evidenceFor, isRecording, isUnstatedBuild, sourceBuild } from './plan'
import type { ChapterService } from './service'
import type { CardChapter } from './types'
import { isTextFile } from './written'
import { spokenText } from './timeline'
import { commandVoice, type Speak } from './voice'

const MAX_SPOKEN_WORDS = 40
const STILL_HOLD_MIN_S = 3.2
const DIAGRAM_BOX_LIMIT = 4
const MAX_PLANNER_IMAGES = 12
export const DEFAULT_MAX_ATTACHMENT_BYTES = 128 * 1024 * 1024
const MAX_TEXT_READ_BYTES = 131_072

export const diagramBoxSchema = z.object({
  id: z.string().trim().min(1).max(32),
  label: z.string().trim().min(1).max(48),
})

export const diagramArrowSchema = z.object({
  from: z.string().trim().min(1).max(32),
  to: z.string().trim().min(1).max(32),
  label: z.string().trim().max(32).nullable().optional(),
})

export const explanationDiagramSchema = z.object({
  heading: z.string().trim().min(1).max(60),
  boxes: z.array(diagramBoxSchema).min(2).max(DIAGRAM_BOX_LIMIT),
  arrows: z.array(diagramArrowSchema).max(6).default([]),
})

export const modelClipSentenceSchema = z.object({
  text: z.string().trim().min(1).max(280),
  side: z.enum(['before', 'after', 'none']).optional().default('none'),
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

export const clipVerifyResultSchema = z.object({
  sentences: z.array(z.object({
    sentence_index: z.number().int().min(0),
    confirmed: z.boolean(),
    side_confirmed: z.boolean().optional(),
    diagram_confirmed: z.boolean().optional(),
    verified_text: z.string().max(240).nullable().optional(),
    note: z.string().max(400).nullable().optional(),
  })),
  private_data_media_ids: z.array(z.string()).optional(),
})
export type ClipVerifyResult = z.infer<typeof clipVerifyResultSchema>

export const CLIP_VERIFY_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['sentences', 'private_data_media_ids'],
  properties: {
    sentences: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['sentence_index', 'confirmed', 'side_confirmed', 'diagram_confirmed', 'verified_text', 'note'],
        properties: {
          sentence_index: { type: 'integer' },
          confirmed: { type: 'boolean' },
          side_confirmed: { type: 'boolean' },
          diagram_confirmed: { type: 'boolean' },
          verified_text: { type: ['string', 'null'] },
          note: { type: ['string', 'null'] },
        },
      },
    },
    private_data_media_ids: {
      type: 'array',
      items: { type: 'string' },
    },
  },
} as const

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
        required: ['text', 'side', 'media_id', 'start_s', 'end_s', 'quote', 'diagram'],
        properties: {
          text: { type: 'string' },
          side: { type: 'string', enum: ['before', 'after', 'none'] },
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
  side: 'before' | 'after' | 'none'
  sideConfirmed: boolean
  proofKind: 'recording' | 'picture' | 'quote'
  media: TinsnipsMediaDescriptor | null
  startS: number | null
  endS: number | null
  quote: string | null
  quoteLines?: string[]
  quoteMintIndices?: ReadonlySet<number>
  quoteSourceKind: 'proof' | 'card' | null
  quoteSourceLabel: string | null
  provenanceBuildRevision: string | null
  diagram: ExplanationDiagram | null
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
    return { buildRevision: known ?? packet.build.revision, relation: 'same', confirmedCurrent: true }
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

export interface VerifyClipPlanResult {
  kind: 'before_after' | 'walkthrough'
  title: string
  kept: VerifiedSentence[]
  droppedReasons: string[]
  totalCandidateWords: number
  overWordLimit: boolean
  fallbackLine: string | null
}

const normalizeSpace = (text: string) => text.replace(/\s+/g, ' ').trim()

/** Snaps a matched quote to whole physical proof lines (never starting mid-line), max 4 rows, and identifies repeated/decisive rows. */
export function extractWholeQuoteLines(corpus: string, quote: string): { lines: string[]; mintIndices: Set<number> } {
  const physical = corpus.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  const needle = normalizeSpace(quote)
  let matched: string[] = []
  if (needle && physical.length > 0) {
    outer: for (let i = 0; i < physical.length; i++) {
      let joined = ''
      for (let j = i; j < physical.length && j - i < 6; j++) {
        joined = joined ? `${joined} ${physical[j]}` : physical[j]!
        if (normalizeSpace(joined).includes(needle)) {
          let start = i
          while (start < j && normalizeSpace(physical.slice(start + 1, j + 1).join(' ')).includes(needle)) {
            start++
          }
          matched = physical.slice(start, j + 1)
          break outer
        }
      }
    }
  }
  if (matched.length === 0) {
    matched = quote.split(/\r?\n/).map(l => l.trim()).filter(Boolean)
    if (matched.length === 0 && quote.trim()) matched = [quote.trim()]
  }
  const rows = matched.slice(0, 4)
  const normCounts = new Map<string, number>()
  for (const row of rows) {
    const norm = normalizeSpace(row).toLowerCase()
    normCounts.set(norm, (normCounts.get(norm) ?? 0) + 1)
  }
  const mintIndices = new Set<number>()
  rows.forEach((row, idx) => {
    if ((normCounts.get(normalizeSpace(row).toLowerCase()) ?? 0) > 1) mintIndices.add(idx)
  })
  if (mintIndices.size === 0 && rows.length > 0) {
    rows.forEach((row, idx) => {
      if (/\b(pass|total|correct|verified|result|counted|skipped)\b/i.test(row)) mintIndices.add(idx)
    })
    if (mintIndices.size === 0) mintIndices.add(rows.length - 1)
  }
  return { lines: rows, mintIndices }
}

/** Returns prototype state labels (`Before`, `What changed`, `Verified result`) used across clips from recordings and written proof. */
export function stateLabelForScene(index: number, total: number, side: 'before' | 'after' | 'none', sideConfirmed: boolean): 'Before' | 'What changed' | 'Verified result' {
  if (side === 'before' && sideConfirmed) return 'Before'
  if ((side === 'after' && sideConfirmed) || index >= total - 1) return 'Verified result'
  return 'What changed'
}
const wordCount = (text: string) => text.trim().split(/\s+/).filter(Boolean).length
const isPicture = (media: TinsnipsMediaDescriptor) =>
  /^image\/(?:png|jpe?g|webp|gif|bmp)$/i.test(media.mime_type) || /\.(?:png|jpe?g|webp|gif|bmp)$/i.test(media.filename)

function cleanSentence(raw: string): string {
  const plain = toPlainCaptionSentence(raw)
  return /[.!?]$/.test(plain) ? plain : `${plain}.`
}

/** Validates diagram boxes/arrows: every arrow must connect two distinct existing boxes (Point 6). */
export function validateDiagramArrows(diagram: ExplanationDiagram): boolean {
  const boxes = diagram.boxes.slice(0, DIAGRAM_BOX_LIMIT)
  const ids = new Set(boxes.map(b => b.id))
  for (const arrow of diagram.arrows) {
    if (!ids.has(arrow.from) || !ids.has(arrow.to) || arrow.from === arrow.to) {
      return false
    }
  }
  return true
}

function chooseFallbackLine(kind: 'before_after' | 'walkthrough', media: TinsnipsMediaDescriptor[], droppedReasons: string[]): string {
  if (droppedReasons.some(r => r.includes('customer data'))) {
    return 'The recording shows customer data.'
  }
  const hasRecordingOrPic = media.some(m => m.access === 'available' && (isRecording(m) || isPicture(m)))
  if (kind === 'before_after' && !hasRecordingOrPic) {
    return 'There is no recording of this change.'
  }
  return 'A clip could not be made for this change.'
}

function trimSentenceWordsFromEnd(text: string, maxWords: number): string {
  if (maxWords <= 0) return ''
  const words = text.trim().split(/\s+/).filter(Boolean)
  if (words.length <= maxWords) return text
  const cut = words.slice(0, maxWords).join(' ').replace(/[,:;—-]+$/, '')
  return /[.!?]$/.test(cut) ? cut : `${cut}.`
}

/**
 * Checks every sentence of the model clip plan against actual card proof files,
 * recording durations, drawable diagram arrows, and verbatim quotes (distinguishing
 * attached/comment proof from card text). Truncates over-limit plans ONLY from the end.
 */
export function verifyClipPlan(input: {
  plan: z.input<typeof modelClipPlanSchema>
  media: TinsnipsMediaDescriptor[]
  probes: Record<string, RecordingProbe>
  textByMediaId: Record<string, string>
  cardCorpus: string
  cardKind?: 'visual' | 'hard' | 'simple' | null
  packet?: ReviewPacket
  verdict?: ReviewerVerdictRef | null
  secondLook?: SecondLookResult | null
}): VerifyClipPlanResult {
  const parsedPlan = modelClipPlanSchema.parse(input.plan)
  const { media, probes, textByMediaId, cardCorpus } = input
  const enforcedKind = input.cardKind === 'visual' ? 'before_after'
    : input.cardKind === 'hard' ? 'walkthrough'
    : parsedPlan.kind
  const plan = enforcedKind === parsedPlan.kind ? parsedPlan : { ...parsedPlan, kind: enforcedKind }
  const byId = new Map(media.filter(m => m.access === 'available').map(m => [m.media_id, m]))
  const candidates: VerifiedSentence[] = []
  const droppedReasons: string[] = []
  const provenanceOf = (item: TinsnipsMediaDescriptor): ProofBuildProvenance =>
    input.packet
      ? proofBuildProvenance({ packet: input.packet, verdict: input.verdict, secondLook: input.secondLook, media, item })
      : { buildRevision: null, relation: item.current ? 'same' : 'unknown', confirmedCurrent: item.current }

  for (const raw of plan.sentences) {
    const text = cleanSentence(raw.text)
    if (!wordCount(text)) continue
    const side = raw.side ?? 'none'

    const validatedDiagram = plan.kind === 'walkthrough' ? raw.diagram ?? null : null
    if (validatedDiagram && !validateDiagramArrows(validatedDiagram)) {
      droppedReasons.push('Diagram arrow refers to a missing or undrawable box.')
      continue
    }

    const item = raw.media_id ? byId.get(raw.media_id) ?? null : null
    if (raw.media_id && !item) {
      droppedReasons.push(`File ${raw.media_id} is not available on this card.`)
      continue
    }

    if (item && isRecording(item)) {
      const prov = provenanceOf(item)
      if (input.packet && prov.relation === 'different' && side !== 'before') {
        droppedReasons.push(`File ${item.filename} is from an older build and may only be used for Before.`)
        continue
      }
      if (input.packet && prov.relation === 'unknown' && side !== 'before' && !prov.confirmedCurrent) {
        droppedReasons.push(`File ${item.filename} lacks current-build confirmation.`)
        continue
      }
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
      candidates.push({
        text,
        side,
        sideConfirmed: false,
        proofKind: 'recording',
        media: item,
        startS: raw.start_s,
        endS: Math.min(endS, probe.duration_s),
        quote: null,
        quoteSourceKind: null,
        quoteSourceLabel: item.filename,
        provenanceBuildRevision: prov.buildRevision,
        diagram: validatedDiagram,
      })
      continue
    }

    if (item && isPicture(item)) {
      const prov = provenanceOf(item)
      if (input.packet && prov.relation === 'different' && side !== 'before') {
        droppedReasons.push(`File ${item.filename} is from an older build and may only be used for Before.`)
        continue
      }
      if (input.packet && prov.relation === 'unknown' && side !== 'before' && !prov.confirmedCurrent) {
        droppedReasons.push(`File ${item.filename} lacks current-build confirmation.`)
        continue
      }
      candidates.push({
        text,
        side,
        sideConfirmed: false,
        proofKind: 'picture',
        media: item,
        startS: null,
        endS: null,
        quote: null,
        quoteSourceKind: null,
        quoteSourceLabel: item.filename,
        provenanceBuildRevision: prov.buildRevision,
        diagram: validatedDiagram,
      })
      continue
    }

    if (plan.kind === 'walkthrough' && raw.quote && raw.quote.trim().length >= 4) {
      const needle = normalizeSpace(raw.quote)
      const isFileProof = Boolean(item && textByMediaId[item.media_id] !== undefined)
      if (isFileProof && item && input.packet) {
        const prov = provenanceOf(item)
        if (prov.relation === 'different' || (prov.relation === 'unknown' && !prov.confirmedCurrent)) {
          droppedReasons.push(`File ${item.filename} is not confirmed for the current build.`)
          continue
        }
      }
      const haystack = isFileProof ? textByMediaId[item!.media_id]! : cardCorpus
      if (!normalizeSpace(haystack).includes(needle)) {
        droppedReasons.push(`Cited quote was not found verbatim in ${item?.filename ?? 'card text'}.`)
        continue
      }
      const snapped = extractWholeQuoteLines(haystack, raw.quote)
      const provenanceRev = isFileProof && item
        ? provenanceOf(item).buildRevision
        : (input.packet?.build.revision && !isUnstatedBuild(input.packet.build.revision) ? input.packet.build.revision : null)
      candidates.push({
        text,
        side,
        sideConfirmed: false,
        proofKind: 'quote',
        media: isFileProof ? item : null,
        startS: null,
        endS: null,
        quote: raw.quote.trim(),
        quoteLines: snapped.lines,
        quoteMintIndices: snapped.mintIndices,
        quoteSourceKind: isFileProof ? 'proof' : 'card',
        quoteSourceLabel: isFileProof ? item!.filename : 'From the card',
        provenanceBuildRevision: provenanceRev,
        diagram: validatedDiagram,
      })
      continue
    }

    droppedReasons.push(plan.kind === 'before_after'
      ? 'before_after sentences require a real recording or picture from this card.'
      : 'Sentence lacked a valid picture, recording timestamp, or verbatim quote.')
  }

  const totalCandidateWords = candidates.reduce((sum, s) => sum + wordCount(s.text), 0)
  const overWordLimit = totalCandidateWords > MAX_SPOKEN_WORDS

  // Point 10: keep sequential order and truncate strictly from the end if over 40 words.
  const kept: VerifiedSentence[] = []
  let usedWords = 0
  for (const s of candidates) {
    const count = wordCount(s.text)
    if (usedWords + count <= MAX_SPOKEN_WORDS) {
      kept.push(s)
      usedWords += count
    } else {
      const remaining = MAX_SPOKEN_WORDS - usedWords
      if (kept.length === 0 && remaining >= 3) {
        const trimmed = trimSentenceWordsFromEnd(s.text, remaining)
        if (wordCount(trimmed) > 0) {
          kept.push({ ...s, text: trimmed })
        }
      }
      droppedReasons.push(`Sentence exceeded the ${MAX_SPOKEN_WORDS}-word spoken limit.`)
      break
    }
  }

  return {
    kind: plan.kind,
    title: plan.title,
    kept,
    droppedReasons,
    totalCandidateWords,
    overWordLimit,
    fallbackLine: kept.length === 0 ? chooseFallbackLine(plan.kind, media, droppedReasons) : null,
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
  const boxIndexById = new Map<string, number>()
  for (let i = 0; i < boxes.length; i++) {
    const b = boxes[i]!
    boxIndexById.set(b.id, i)
    drawFilters.push(`drawbox=x=${b.x}:y=${b.y}:w=${b.w}:h=${b.h}:color=0x16222e@1:t=fill`)
    drawFilters.push(`drawbox=x=${b.x}:y=${b.y}:w=${b.w}:h=${b.h}:color=0x87c4ff@0.9:t=3`)
  }

  // Point 6: draw ONLY the exact stated arrows (both adjacent and non-adjacent jumps).
  let topLane = 0
  let bottomLane = 0
  const arrowEvents: string[] = []
  for (const arrow of diagram.arrows) {
    const fromIdx = boxIndexById.get(arrow.from)
    const toIdx = boxIndexById.get(arrow.to)
    if (fromIdx === undefined || toIdx === undefined || fromIdx === toIdx) continue
    const fromBox = boxes[fromIdx]!
    const toBox = boxes[toIdx]!
    const goRight = toIdx > fromIdx
    if (Math.abs(toIdx - fromIdx) === 1) {
      const leftBox = goRight ? fromBox : toBox
      const lineX = leftBox.x + leftBox.w + 4
      const lineW = gap - 8
      const lineY = boxY + Math.floor(boxH / 2) - 2
      drawFilters.push(`drawbox=x=${lineX}:y=${lineY}:w=${lineW}:h=4:color=0x61e3db@1:t=fill`)
      const glyph = goRight ? '>' : '<'
      const txt = arrow.label ? `${escAss(arrow.label)}\\N${glyph}` : glyph
      arrowEvents.push(`Dialogue: 0,0:00:00.00,0:00:05.00,Arrow,{\\pos(${lineX + Math.round(lineW / 2)},${lineY - 14})}${txt}`)
    } else {
      const useTop = topLane <= bottomLane
      const laneIdx = useTop ? topLane++ : bottomLane++
      const trackY = useTop ? (245 - laneIdx * 32) : (boxY + boxH + 40 + laneIdx * 32)
      const startXCenter = fromBox.x + Math.round(fromBox.w / 2)
      const endXCenter = toBox.x + Math.round(toBox.w / 2)
      const stemStartY = useTop ? trackY : boxY + boxH
      const stemHeight = useTop ? (boxY - trackY) : (trackY - (boxY + boxH) + 4)
      drawFilters.push(`drawbox=x=${startXCenter - 2}:y=${stemStartY}:w=4:h=${stemHeight}:color=0x61e3db@1:t=fill`)
      drawFilters.push(`drawbox=x=${endXCenter - 2}:y=${stemStartY}:w=4:h=${stemHeight}:color=0x61e3db@1:t=fill`)
      const minX = Math.min(startXCenter, endXCenter)
      const spanW = Math.abs(endXCenter - startXCenter) + 4
      drawFilters.push(`drawbox=x=${minX - 2}:y=${trackY}:w=${spanW}:h=4:color=0x61e3db@1:t=fill`)
      const glyph = useTop ? 'v' : '^'
      const midX = Math.round((startXCenter + endXCenter) / 2)
      const labelY = useTop ? trackY - 26 : trackY + 8
      if (arrow.label) {
        arrowEvents.push(`Dialogue: 0,0:00:00.00,0:00:05.00,Arrow,{\\pos(${midX},${labelY})}${escAss(arrow.label)}`)
      }
      arrowEvents.push(`Dialogue: 0,0:00:00.00,0:00:05.00,Arrow,{\\pos(${endXCenter},${useTop ? boxY - 14 : boxY + boxH + 4})}${glyph}`)
    }
  }

  const assLines = [
    '[Script Info]', 'ScriptType: v4.00+', `PlayResX: ${width}`, `PlayResY: ${height}`, '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, OutlineColour, BackColour, Bold, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV',
    'Style: Badge,DejaVu Sans,22,&H0080D1FF,&H00000000,&H00000000,1,1,0,0,7,0,0,0',
    'Style: Title,DejaVu Sans,34,&H00FBF7F3,&H00000000,&H00000000,1,1,0,0,8,0,0,0',
    'Style: Box,DejaVu Sans,22,&H00FBF7F3,&H00000000,&H00000000,0,1,0,0,5,0,0,0',
    'Style: Arrow,DejaVu Sans,24,&H00DBE361,&H00000000,&H00000000,1,1,0,0,5,0,0,0',
    '',
    '[Events]', 'Format: Layer, Start, End, Style, Text',
    `Dialogue: 0,0:00:00.00,0:00:05.00,Badge,{\\pos(66,46)}Explanation`,
    `Dialogue: 0,0:00:00.00,0:00:05.00,Title,{\\pos(640,145)}${escAss(diagram.heading.slice(0, 56))}`,
    ...boxes.map(b => {
      const label = wrapLines(b.label, 18, 3).map(escAss).join('\\N')
      return `Dialogue: 0,0:00:00.00,0:00:05.00,Box,{\\pos(${b.x + Math.round(b.w / 2)},${b.y + Math.round(b.h / 2)})}${label}`
    }),
    ...arrowEvents,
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

/** Renders a dark card PNG slide readable on a 390px phone: >=60px headline, >=52px whole-line proof rows (repeated/decisive in mint), and small filename at bottom. */
export async function renderQuoteSlidePng(
  quote: string,
  sourceLabel: string,
  outputPath: string,
  options: ClipJobRunOptions & {
    sourceKind?: 'proof' | 'card'
    headline?: string
    wholeLines?: string[]
    mintIndices?: ReadonlySet<number>
  } = {},
): Promise<void> {
  const width = 1280
  const height = 720
  const headlineText = (options.headline ?? quote).trim()
  const headlineLines = wrapLines(headlineText, 28, 5)
  const headlineFont = headlineLines.length >= 4 ? 60 : 64
  const headlineStep = headlineFont + 6
  const topY = headlineLines.length >= 4 ? 24 : 32

  const extracted = options.wholeLines?.length
    ? { lines: options.wholeLines.slice(0, 4), mintIndices: options.mintIndices ?? new Set<number>() }
    : extractWholeQuoteLines(quote, quote)
  const rowFont = 52
  const rowStep = 56
  // Keep bottom ~166px clear so Chrome's mobile video control bar never hides proof rows or filename.
  const sourceY = 508
  const proofStartY = topY + headlineLines.length * headlineStep + 16
  const maxVisualRows = Math.max(1, Math.min(4, Math.floor((sourceY - 16 - proofStartY) / rowStep)))
  const wrappedRows: Array<{ text: string; mint: boolean }> = []
  for (let i = 0; i < extracted.lines.length && wrappedRows.length < maxVisualRows; i++) {
    const line = extracted.lines[i]!.trim()
    if (!line) continue
    const isMint = extracted.mintIndices.has(i)
    const parts = wrapLines(line, 35, Math.min(2, maxVisualRows - wrappedRows.length))
    for (const part of parts) {
      if (wrappedRows.length >= maxVisualRows) break
      wrappedRows.push({ text: escAss(part), mint: isMint })
    }
  }

  const bottomSource = options.sourceKind === 'card'
    ? 'From the card'
    : escAss(sourceLabel.slice(0, 56))
  const assEvents = [
    ...headlineLines.map((line, idx) =>
      `Dialogue: 0,0:00:00.00,0:00:05.00,Headline,{\\pos(64,${topY + idx * headlineStep})}${escAss(line)}`),
    ...wrappedRows.map((row, idx) => {
      const style = row.mint ? 'ProofMint' : 'Proof'
      return `Dialogue: 0,0:00:00.00,0:00:05.00,${style},{\\pos(64,${proofStartY + idx * rowStep})}${row.text}`
    }),
    `Dialogue: 0,0:00:00.00,0:00:05.00,Source,{\\pos(64,${sourceY})}${bottomSource}`,
  ]
  const assLines = [
    '[Script Info]', 'ScriptType: v4.00+', `PlayResX: ${width}`, `PlayResY: ${height}`, '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, OutlineColour, BackColour, Bold, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV',
    `Style: Headline,DejaVu Sans,${headlineFont},&H00FBF7F3,&H00000000,&H00000000,1,1,0,0,7,0,0,0`,
    `Style: Proof,DejaVu Sans Mono,${rowFont},&H00E6DDD6,&H00000000,&H00000000,0,1,0,0,7,0,0,0`,
    `Style: ProofMint,DejaVu Sans Mono,${rowFont},&H00A8D936,&H00000000,&H00000000,1,1,0,0,7,0,0,0`,
    'Style: Source,DejaVu Sans Mono,26,&H00B5A59A,&H00000000,&H00000000,0,1,0,0,7,0,0,0',
    '',
    '[Events]', 'Format: Layer, Start, End, Style, Text',
    ...assEvents,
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
        '-vf', `drawbox=x=40:y=20:w=${width - 80}:h=${sourceY + 26}:color=0x293844@0.9:t=2,subtitles=filename=${escapedAss}`,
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
  images?: OpenedImageAttachment[]
}) => Promise<{ output: unknown; tokens: TokenUsage; model?: string }>

export type ClipVerifierInvoker = (input: {
  cardKey: string
  prompt: string
  schema: Record<string, unknown>
  model: string
  images?: OpenedImageAttachment[]
}) => Promise<{ output: unknown; tokens: TokenUsage; model?: string }>

export interface RunClipJobResult {
  ok: boolean
  noProof?: boolean
  quotaRefused?: boolean
  superseded?: boolean
  kind: 'before_after' | 'walkthrough' | null
  durationS: number | null
  fallbackLine: string | null
  model: string | null
  tokens: TokenUsage
  error: string | null
}

/** Streams an attachment or recording body to disk while enforcing a strict byte limit (Point 11). */
export async function streamMediaToFile(
  body: Buffer | ReadableStream<Uint8Array>,
  destPath: string,
  maxBytes = DEFAULT_MAX_ATTACHMENT_BYTES,
): Promise<{ ok: true; bytes: number } | { ok: false; reason: string }> {
  if (Buffer.isBuffer(body)) {
    if (body.length > maxBytes) {
      return { ok: false, reason: `File exceeds ${maxBytes} byte limit.` }
    }
    writeFileSync(destPath, body)
    return { ok: true, bytes: body.length }
  }
  const reader = (body as ReadableStream<Uint8Array>).getReader()
  const fd = openSync(destPath, 'w')
  const out = createWriteStream(destPath, { fd })
  out.on('error', () => {})
  const closeOut = () => new Promise<void>(resolve => {
    if (out.closed || out.destroyed) {
      resolve()
      return
    }
    out.once('close', () => resolve())
    out.destroy()
  })
  let total = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        await closeOut()
        rmSync(destPath, { force: true })
        return { ok: false, reason: `File exceeds ${maxBytes} byte limit.` }
      }
      if (!out.write(value)) {
        await new Promise<void>((resolve, reject) => {
          out.once('drain', resolve)
          out.once('error', reject)
        })
      }
    }
    await new Promise<void>((resolve, reject) => {
      out.end(() => resolve())
      out.once('error', reject)
    })
    return { ok: true, bytes: total }
  } catch (err) {
    await closeOut()
    rmSync(destPath, { force: true })
    return { ok: false, reason: err instanceof Error ? err.message : 'Stream failed' }
  }
}

export function readBoundedTextFile(path: string, maxBytes = MAX_TEXT_READ_BYTES): string {
  const fd = openSync(path, 'r')
  try {
    const buf = Buffer.allocUnsafe(maxBytes)
    const n = readSync(fd, buf, 0, maxBytes, 0)
    return buf.subarray(0, n).toString('utf8')
  } finally {
    closeSync(fd)
  }
}

function shouldScaleImage(srcPath: string): boolean {
  const fd = openSync(srcPath, 'r')
  try {
    const buf = Buffer.allocUnsafe(Math.min(4096, statSync(srcPath).size))
    const n = readSync(fd, buf, 0, buf.length, 0)
    if (n < 24) return false
    // PNG: 8-byte signature + IHDR width at 16..19
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
      return buf.readUInt32BE(16) > 768
    }
    // GIF: GIF87a / GIF89a + width at 6..7
    if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) {
      return buf.readUInt16LE(6) > 768
    }
    // JPEG: SOI (FF D8)
    if (buf[0] === 0xff && buf[1] === 0xd8) {
      let off = 2
      while (off + 8 < n) {
        if (buf[off] !== 0xff) break
        const marker = buf[off + 1]!
        if (marker >= 0xc0 && marker <= 0xc3) {
          return buf.readUInt16BE(off + 7) > 768
        }
        const len = buf.readUInt16BE(off + 2)
        if (len < 2) break
        off += 2 + len
      }
      return statSync(srcPath).size >= 65_536
    }
    return false
  } catch {
    return false
  } finally {
    closeSync(fd)
  }
}

export async function scaleImageForModel(srcPath: string, outPath: string, options: ClipJobRunOptions = {}): Promise<string> {
  if (!shouldScaleImage(srcPath)) return srcPath
  try {
    const exec = options.ffmpegExec ?? createMemoryLimitedFfmpegExecutor({
      detectLimiter: options.detectMemoryLimiter,
      detectFlock: options.detectFlock,
      lockFilePath: options.lockFilePath,
      lockMode: options.lockMode,
      lockWaitTimeoutMs: options.lockWaitTimeoutMs,
    })
    await runAtomicFfmpegOutputJob({
      outputPath: outPath,
      failureLabel: 'Reduced preview frame',
      options: { ...options, ffmpegExec: exec },
      buildArgs: (tmp: string) => [
        '-hide_banner', '-nostats', '-i', srcPath,
        '-vf', "scale='min(768,iw)':-2",
        '-frames:v', '1', '-y', tmp,
      ],
    })
    return outPath
  } catch {
    return srcPath
  }
}

export interface SampledFrameMeta {
  mediaId: string
  filename: string
  timeS: number | null
  image: OpenedImageAttachment
}

/** Samples pictures + reduced recording frames (first, last, evenly spaced; <= 12 total) for planner & verifier (Point 1). */
export async function samplePlannerVisuals(input: {
  media: TinsnipsMediaDescriptor[]
  downloaded: Map<string, string>
  probes: Record<string, RecordingProbe>
  workDir: string
  evidenceIdByMediaId?: Map<string, string>
  clipJobs?: ClipJobRunOptions
}): Promise<SampledFrameMeta[]> {
  const { media, downloaded, probes, workDir, evidenceIdByMediaId, clipJobs } = input
  const pictures = media.filter(m => m.access === 'available' && isPicture(m) && downloaded.has(m.media_id))
  const recordings = media.filter(m => m.access === 'available' && isRecording(m) && downloaded.has(m.media_id) && (probes[m.media_id]?.duration_s ?? 0) > 0)

  const result: SampledFrameMeta[] = []
  let num = 0

  const picBudget = Math.min(pictures.length, Math.max(0, MAX_PLANNER_IMAGES - Math.min(recordings.length * 2, MAX_PLANNER_IMAGES)))
  for (let i = 0; i < picBudget; i++) {
    const pic = pictures[i]!
    const evId = evidenceIdByMediaId?.get(pic.media_id) ?? pic.media_id
    const outPath = join(workDir, `plan-pic-${i + 1}.png`)
    const path = await scaleImageForModel(downloaded.get(pic.media_id)!, outPath, clipJobs)
    num++
    result.push({
      mediaId: pic.media_id,
      filename: pic.filename,
      timeS: null,
      image: {
        attachmentId: pic.media_id,
        number: num,
        filename: pic.filename,
        createdAt: null,
        mimeType: 'image/png',
        bytes: 0,
        path,
        evidenceId: evId,
        timeS: null,
      },
    })
  }

  const remaining = Math.max(0, MAX_PLANNER_IMAGES - result.length)
  if (recordings.length > 0 && remaining > 0) {
    const perRecBase = Math.max(2, Math.floor(remaining / recordings.length))
    for (let rIdx = 0; rIdx < recordings.length && result.length < MAX_PLANNER_IMAGES; rIdx++) {
      const rec = recordings[rIdx]!
      const evId = evidenceIdByMediaId?.get(rec.media_id) ?? rec.media_id
      const dur = probes[rec.media_id]!.duration_s
      const count = Math.min(perRecBase, MAX_PLANNER_IMAGES - result.length)
      const times: number[] = []
      if (count === 1) {
        times.push(0)
      } else {
        const lastT = Math.max(0, Number((dur - 0.1).toFixed(2)))
        for (let k = 0; k < count; k++) {
          const frac = k / (count - 1)
          times.push(Number((frac * lastT).toFixed(2)))
        }
      }
      for (const t of times) {
        const rawFrame = join(workDir, `plan-rec-${rIdx + 1}-${Math.round(t * 100)}.png`)
        const reducedFrame = join(workDir, `plan-rec-${rIdx + 1}-${Math.round(t * 100)}-sm.png`)
        try {
          await extractPosterFrame({ sourcePath: downloaded.get(rec.media_id)!, timeS: t, outputPath: rawFrame, ...clipJobs })
          const path = await scaleImageForModel(rawFrame, reducedFrame, clipJobs)
          num++
          result.push({
            mediaId: rec.media_id,
            filename: rec.filename,
            timeS: t,
            image: {
              attachmentId: rec.media_id,
              number: num,
              filename: `${rec.filename}@${t.toFixed(1)}s`,
              createdAt: null,
              mimeType: 'image/png',
              bytes: 0,
              path,
              evidenceId: evId,
              timeS: t,
            },
          })
        } catch {
          // Skip unextractable frame time
        }
      }
    }
  }
  return result
}

function buildClipPlannerPrompt(input: {
  packet: ReviewPacket
  verdict: ReviewerVerdictRef | null
  cardKind: 'visual' | 'hard' | 'simple' | null
  media: TinsnipsMediaDescriptor[]
  probes: Record<string, RecordingProbe>
  textByMediaId: Record<string, string>
  facts: CardFacts | null
  sampledVisuals: SampledFrameMeta[]
  extraWordNote?: string
}): string {
  const { packet, verdict, cardKind, media, probes, textByMediaId, facts, sampledVisuals, extraWordNote } = input
  const requiredKind = cardKind === 'hard' ? 'walkthrough' : cardKind === 'visual' ? 'before_after' : null
  const mediaLines = media.map(m => {
    const kind = isRecording(m) ? 'recording' : isPicture(m) ? 'picture' : isTextFile(m) ? 'text' : 'other'
    const probe = probes[m.media_id]
    const dur = probe?.duration_s ? ` duration_s=${probe.duration_s.toFixed(1)}` : ''
    const build = sourceBuild(packet, m, media)
    const relation = build ? buildRelation(build, packet.build.revision) : 'unknown'
    const buildNote = relation === 'different' ? ' build=older_before_only' : relation === 'same' ? ' build=current' : ' build=unknown'
    const textPreview = textByMediaId[m.media_id] ? `\nText content:\n${textByMediaId[m.media_id]!.slice(0, 1800)}` : ''
    return `- media_id=${m.media_id} kind=${kind} access=${m.access}${buildNote} filename="${m.filename}"${dur}${textPreview}`
  }).join('\n')
  const frameLines = sampledVisuals.map((f, idx) =>
    `  image #${idx + 1}: media_id=${f.mediaId} time_s=${f.timeS === null ? 'still' : f.timeS.toFixed(2)} filename="${f.filename}"`,
  ).join('\n')

  return [
    `Write a JSON clip plan for TinSnips card ${packet.card_key} (${packet.card_title}).`,
    requiredKind
      ? `Required kind: ${requiredKind} (${requiredKind === 'before_after' ? 'MUST set kind="before_after" for this visual change, cite confirmed After proof, and Before proof if available' : 'MUST set kind="walkthrough" for explanation with pictures, quotes, recordings, and optional explanation diagrams'}).`
      : `Preferred kind: before_after ("before_after" for visual changes with real before AND after proof; "walkthrough" for explanation with pictures, quotes, recordings, and optional explanation diagrams).`,
    'Rules:',
    '1. Total spoken words across ALL sentences MUST be at most 40 words. Plain everyday English, no ticket IDs or URLs.',
    '2. Set side per sentence ("before", "after", or "none") ONLY when the image or card notes genuinely identify that file/time as before vs after. Never guess a before state.',
    '   Every sentence MUST stand alone and name its version/side itself (for example "Before, ..." / "Now, ..." or "The earlier version ..." / "The new version ..."), because any surrounding sentence may be dropped. Never use a pronoun such as "It" alone as the subject referring back to another sentence.',
    '3. Every sentence MUST cite real proof on this card:',
    '   - For before_after: ONLY cite recordings (media_id + finite start_s & end_s inside duration) or pictures (media_id). No diagrams.',
    '   - For walkthrough: cite pictures (media_id), recordings (media_id + start_s/end_s), verbatim whole-line quotes from attached text or card text (quote), and optionally a simple explanation diagram (heading, 2-4 boxes, exact arrows between existing boxes). For a sequence of steps or a flow, prefer an Explanation diagram over a text quote.',
    '4. Never invent file names, timestamps, measurements, private customer details, or quotes.',
    ...(extraWordNote ? ['', extraWordNote] : []),
    '',
    `Summary intent: ${verdict?.recommendation.intent ?? packet.recommendation.intent}`,
    facts?.description ? `Card description:\n${facts.description.slice(0, 1800)}` : '',
    'Findings:',
    ...(Array.isArray(verdict?.findings) ? verdict.findings as ReviewPacket['findings'] : packet.findings).map(f => `- [${f.state}/${f.basis}] ${f.note ?? ''}`),
    'Attachments:',
    mediaLines || '(none)',
    ...(frameLines ? ['Attached pictures and sampled recording frames:', frameLines] : []),
  ].filter(Boolean).join('\n')
}

function buildClipVerifyPrompt(input: {
  packet: ReviewPacket
  sentences: VerifiedSentence[]
  citedVisuals: SampledFrameMeta[]
  facts: CardFacts | null
}): string {
  const { packet, sentences, citedVisuals, facts } = input
  const rows = sentences.map((s, idx) => ({
    sentence_index: idx,
    text: s.text,
    claimed_side: s.side,
    media_id: s.media?.media_id ?? null,
    filename: s.media?.filename ?? null,
    start_s: s.startS,
    end_s: s.endS,
    quote: s.quote,
    quote_source: s.quoteSourceLabel,
    diagram: s.diagram,
  }))
  const visualRows = citedVisuals.map((v, idx) =>
    `- image #${idx + 1}: media_id=${v.mediaId} time_s=${v.timeS === null ? 'still' : v.timeS.toFixed(2)} filename="${v.filename}"`,
  ).join('\n')
  return [
    'You are an independent verifier checking a proposed clip plan against the attached pictures, recording frames, and quotes.',
    'Rules:',
    '1. For each sentence in sentences_to_check (in spoken order): set confirmed=true ONLY if every claim in text is directly visible in the cited picture/frame or stated in the cited quote without exaggeration or contradiction. Otherwise confirmed=false.',
    '   When a sentence adds an unverified detail not stated in its quote/visual, OR when a proven sentence could be mistaken by a listener for the wrong version (such as starting with "It..." without naming the version), if the core claim IS directly proven by that exact quote/visual, set confirmed=true, side_confirmed=true, and return the proven claim with its version/side explicitly named in verified_text (at most 20 words). Otherwise set verified_text=null. Never invent a claim outside the quote/visual.',
    '2. If claimed_side is "before" or "after": set side_confirmed=true ONLY if the cited visual or the card words about that file confirm it actually shows before vs after. Otherwise side_confirmed=false.',
    'For a neutral visual set side_confirmed=true only when its use without a side is accurate.',
    'Set diagram_confirmed=true only if the cited quote supports the heading, all box labels and every arrow, its direction and label.',
    '3. Inspect EVERY cited picture/frame for customer private data (customer names, street/postal addresses, email addresses, phone numbers, or hardware serial numbers). Put any media_id showing such private data in private_data_media_ids.',
    '',
    `Card title: ${packet.card_title}`,
    ...(facts?.description ? [`Card notes:\n${facts.description.slice(0, 1200)}`] : []),
    ...(visualRows ? ['Attached visual proof:', visualRows] : []),
    `sentences_to_check:\n${JSON.stringify(rows, null, 2)}`,
  ].join('\n')
}

function addTokens(a: TokenUsage, b: TokenUsage): TokenUsage {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cached: (a.cached ?? 0) + (b.cached ?? 0),
    total: a.total + b.total,
  }
}

export async function runClipJobForCard(input: {
  source: CardSource
  target: InspectorCardTarget
  packet: ReviewPacket
  verdict: ReviewerVerdictRef | null
  secondLook?: SecondLookResult | null
  cardKind: 'visual' | 'hard' | 'simple' | null
  chapters: ChapterService
  dir: string
  resultVersion: string
  model?: string
  modelCommand?: string
  invokePlanner?: ClipPlannerInvoker
  invokeVerifier?: ClipVerifierInvoker
  speak?: Speak
  clipJobs?: ClipJobRunOptions
  maxAttachmentBytes?: number
  isStillCurrent?: () => Promise<boolean>
  now?: () => string
  onUsage?: (entry: { kind: 'clip_plan' | 'clip_verify'; tokens: TokenUsage }) => void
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
    const rawMediaList = await source.listMedia?.(target, packet).catch(() => []) ?? []
    const seenMediaIds = new Set<string>()
    const media: TinsnipsMediaDescriptor[] = []
    for (const item of rawMediaList) {
      if (item.card_key !== packet.card_key || seenMediaIds.has(item.media_id)) continue
      seenMediaIds.add(item.media_id)
      media.push(item)
    }

    const downloaded = new Map<string, string>()
    const probes: Record<string, RecordingProbe> = {}
    const textByMediaId: Record<string, string> = {}
    const maxBytes = input.maxAttachmentBytes ?? DEFAULT_MAX_ATTACHMENT_BYTES

    if (source.openMedia) {
      for (const m of media) {
        if (m.access !== 'available') continue
        if (!isRecording(m) && !isPicture(m) && !isTextFile(m)) continue
        try {
          const opened = await source.openMedia(target, m.media_id)
          if (opened.closedReason || !opened.body || opened.status >= 400) continue
          const ext = m.filename.match(/(\.[a-z0-9]{1,8})$/i)?.[1] ?? ''
          const localPath = join(workDir, `src-${m.media_id.replace(/[^\w.-]/g, '_')}${ext}`)
          const streamed = await streamMediaToFile(opened.body, localPath, maxBytes)
          if (!streamed.ok) continue
          downloaded.set(m.media_id, localPath)
          if (isRecording(m)) {
            probes[m.media_id] = await probeRecording(localPath, input.clipJobs)
          } else if (isTextFile(m)) {
            textByMediaId[m.media_id] = readBoundedTextFile(localPath)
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
      ...packet.findings.map(f => f.note ?? ''),
    ].filter(Boolean).join('\n')

    const sampledVisuals = await samplePlannerVisuals({
      media,
      downloaded,
      probes,
      workDir,
      clipJobs: input.clipJobs,
    })
    const plannerImages = sampledVisuals.map(v => v.image)

    let plannerModel = model
    const callPlanner = async (extraWordNote?: string) => {
      const prompt = buildClipPlannerPrompt({
        packet, verdict, cardKind, media, probes, textByMediaId, facts, sampledVisuals, extraWordNote,
      })
      if (input.invokePlanner) {
        const planned = await input.invokePlanner({
          cardKey: packet.card_key,
          prompt,
          schema: CLIP_PLAN_JSON_SCHEMA as unknown as Record<string, unknown>,
          model,
          images: plannerImages,
        })
        totalTokens = addTokens(totalTokens, planned.tokens)
        input.onUsage?.({ kind: 'clip_plan', tokens: planned.tokens })
        if (planned.model) plannerModel = planned.model
        return modelClipPlanSchema.parse(planned.output)
      }
      if (input.modelCommand) {
        const planned = await runStructuredModelCommand({
          command: input.modelCommand,
          model,
          prompt,
          schema: CLIP_PLAN_JSON_SCHEMA as unknown as Record<string, unknown>,
          env: buildSanitizedReviewerEnv(),
          timeoutMs: 90_000,
          images: plannerImages,
          kind: 'snip_plan',
          cardKey: packet.card_key,
        })
        totalTokens = addTokens(totalTokens, planned.tokens)
        input.onUsage?.({ kind: 'clip_plan', tokens: planned.tokens })
        return modelClipPlanSchema.parse(planned.output)
      }
      throw new Error('No clip planner configured')
    }

    let parsedPlan = await callPlanner()
    let verified = verifyClipPlan({
      plan: parsedPlan,
      media,
      probes,
      textByMediaId,
      cardCorpus,
      cardKind,
      packet,
      verdict,
      secondLook: input.secondLook,
    })

    // Point 10: if spoken words exceeded 40, ask planner once more with exact count before truncating from end.
    if (verified.overWordLimit) {
      parsedPlan = await callPlanner(
        `Your previous plan had ${verified.totalCandidateWords} spoken words across its sentences. Shorten it to at most ${MAX_SPOKEN_WORDS} spoken words total.`,
      )
      verified = verifyClipPlan({
        plan: parsedPlan,
        media,
        probes,
        textByMediaId,
        cardCorpus,
        cardKind,
        packet,
        verdict,
        secondLook: input.secondLook,
      })
    }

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

    // Points 1, 2, 4: independent look verifies cited visuals/quotes, confirms before/after sides, and checks private customer data.
    const citedVisuals: SampledFrameMeta[] = []
    const seenCitedKeys = new Set<string>()
    const submitted = new Set<VerifiedSentence>()
    for (const s of verified.kept) {
      if (!s.media || !downloaded.has(s.media.media_id)) continue
      if (s.proofKind === 'picture') {
        const key = `${s.media.media_id}:still`
        const existing = sampledVisuals.find(v => v.mediaId === s.media!.media_id && v.timeS === null)
        if (existing) {
          if (!seenCitedKeys.has(key)) citedVisuals.push(existing)
          seenCitedKeys.add(key)
          submitted.add(s)
        }
      } else if (s.proofKind === 'recording') {
        const tStart = s.startS ?? 0
        const tEnd = s.endS ?? tStart
        const tMid = Number(((tStart + tEnd) / 2).toFixed(2))
        const times = [...new Set([tStart, tMid, Math.max(tStart, tEnd - 0.1)])]
        for (const t of times) {
          const key = `${s.media.media_id}:${t}`
          if (seenCitedKeys.has(key) || citedVisuals.length >= MAX_PLANNER_IMAGES) continue
          const existing = sampledVisuals.find(v => v.mediaId === s.media!.media_id && v.timeS !== null && v.timeS >= tStart && v.timeS < tEnd && Math.abs(v.timeS - t) < 0.2)
          if (existing) {
            citedVisuals.push(existing)
            seenCitedKeys.add(key)
            continue
          }
          const rawF = join(workDir, `verify-${citedVisuals.length + 1}.png`)
          const redF = join(workDir, `verify-${citedVisuals.length + 1}-sm.png`)
          try {
            await extractPosterFrame({ sourcePath: downloaded.get(s.media.media_id)!, timeS: t, outputPath: rawF, ...input.clipJobs })
            const path = await scaleImageForModel(rawF, redF, input.clipJobs)
            citedVisuals.push({
              mediaId: s.media.media_id,
              filename: s.media.filename,
              timeS: t,
              image: {
                attachmentId: s.media.media_id,
                number: citedVisuals.length + 1,
                filename: `${s.media.filename}@${t.toFixed(1)}s`,
                createdAt: null,
                mimeType: 'image/png',
                bytes: 0,
                path,
                evidenceId: s.media.media_id,
              },
            })
            seenCitedKeys.add(key)
          } catch { /* skip */ }
        }
        if (times.every(t => seenCitedKeys.has(`${s.media!.media_id}:${t}`))) submitted.add(s)
      }
    }

    let verifierResult: ClipVerifyResult | null = null
    if (input.invokeVerifier || input.modelCommand) {
      const verifyPrompt = buildClipVerifyPrompt({
        packet,
        sentences: verified.kept,
        citedVisuals,
        facts,
      })
      const verifyImages = citedVisuals.map(v => v.image)
      if (input.invokeVerifier) {
        const res = await input.invokeVerifier({
          cardKey: packet.card_key,
          prompt: verifyPrompt,
          schema: CLIP_VERIFY_JSON_SCHEMA as unknown as Record<string, unknown>,
          model,
          images: verifyImages,
        })
        totalTokens = addTokens(totalTokens, res.tokens)
        input.onUsage?.({ kind: 'clip_verify', tokens: res.tokens })
        verifierResult = clipVerifyResultSchema.parse(res.output)
      } else if (input.modelCommand) {
        const res = await runStructuredModelCommand({
          command: input.modelCommand,
          model,
          prompt: verifyPrompt,
          schema: CLIP_VERIFY_JSON_SCHEMA as unknown as Record<string, unknown>,
          env: buildSanitizedReviewerEnv(),
          timeoutMs: 60_000,
          images: verifyImages,
          kind: 'clip_verify',
          cardKey: packet.card_key,
        })
        totalTokens = addTokens(totalTokens, res.tokens)
        input.onUsage?.({ kind: 'clip_verify', tokens: res.tokens })
        verifierResult = clipVerifyResultSchema.parse(res.output)
      }
    }

    const privateMedia = new Set(verifierResult?.private_data_media_ids ?? [])
    const finalKept: VerifiedSentence[] = []
    const dropReasons = [...verified.droppedReasons]
    let keptWords = 0
    for (const [idx, s] of verified.kept.entries()) {
      if (s.media && privateMedia.has(s.media.media_id)) {
        dropReasons.push('The recording shows customer data.')
        continue
      }
      if (!verifierResult && s.proofKind === 'quote' && s.side === 'none') {
        keptWords += wordCount(s.text)
        finalKept.push({ ...s, diagram: null })
      } else if (verifierResult) {
        const checks = verifierResult.sentences.filter(item => item.sentence_index === idx)
        const check = checks.length === 1 ? checks[0] : undefined
        if (!check || !check.confirmed) {
          dropReasons.push(check?.note ?? 'Sentence could not be confirmed by independent look.')
          continue
        }
        if ((s.proofKind !== 'quote' && (!submitted.has(s) || !verifierResult.private_data_media_ids || !check.side_confirmed))
          || (s.side !== 'none' && !check.side_confirmed)) {
          dropReasons.push(check.note ?? 'Sentence side could not be confirmed by independent look.')
          continue
        }
        let nextText = s.text
        if (typeof check.verified_text === 'string' && check.verified_text.trim()) {
          const rewritten = cleanSentence(check.verified_text)
          const wc = wordCount(rewritten)
          if (wc < 3 || wc > 22 || keptWords + wc > MAX_SPOKEN_WORDS) {
            dropReasons.push(check.note ?? 'Verified sentence exceeded length limits.')
            continue
          }
          nextText = rewritten
        }
        if (keptWords + wordCount(nextText) > MAX_SPOKEN_WORDS) break
        keptWords += wordCount(nextText)
        finalKept.push({
          ...s,
          text: nextText,
          diagram: check.diagram_confirmed && s.quote ? s.diagram : null,
          sideConfirmed: s.side !== 'none' && check.side_confirmed === true,
        })
      }
    }

    if (cardKind === 'visual' && !finalKept.some(s => s.side === 'before' && s.sideConfirmed && s.proofKind !== 'quote')
      && finalKept.length > 0) {
      const noBefore = 'There is no picture from before.'
      const first = finalKept[0]!
      if (!first.text.startsWith(noBefore)) {
        const combined = `${noBefore} ${first.text}`.trim()
        const combinedWords = wordCount(combined)
        if (combinedWords <= MAX_SPOKEN_WORDS) {
          finalKept[0] = { ...first, text: combined }
          let total = combinedWords
          let keepCount = 1
          while (keepCount < finalKept.length && total + wordCount(finalKept[keepCount]!.text) <= MAX_SPOKEN_WORDS) {
            total += wordCount(finalKept[keepCount]!.text)
            keepCount++
          }
          finalKept.length = keepCount
        } else {
          const rest = trimSentenceWordsFromEnd(first.text, MAX_SPOKEN_WORDS - wordCount(noBefore))
          finalKept[0] = { ...first, text: rest ? `${noBefore} ${rest}` : noBefore }
          finalKept.length = 1
        }
      }
    }

    const beforeProofs = finalKept.filter(s => s.side === 'before' && s.sideConfirmed && (s.proofKind === 'recording' || s.proofKind === 'picture'))
    const afterProofs = finalKept.filter(s => s.side === 'after' && s.sideConfirmed && (s.proofKind === 'recording' || s.proofKind === 'picture'))
    const proofKey = (s: VerifiedSentence) => s.proofKind === 'picture'
      ? `pic:${s.media?.media_id ?? ''}`
      : `rec:${s.media?.media_id ?? ''}:${s.startS ?? 0}:${s.endS ?? 0}`
    const beforeKeys = new Set(beforeProofs.map(proofKey))
    const hasDistinctBeforeAfter = beforeProofs.length > 0 && afterProofs.some(item => !beforeKeys.has(proofKey(item)))
    const onlyBeforeConfirmed = beforeProofs.length > 0 && afterProofs.length === 0
    const sameSideOnly = verified.kind === 'before_after' && beforeProofs.length > 0 && afterProofs.length > 0 && !hasDistinctBeforeAfter

    const visualMissingAfter = cardKind === 'visual' && afterProofs.length === 0
    if (finalKept.length === 0 || onlyBeforeConfirmed || sameSideOnly || visualMissingAfter) {
      const reason = visualMissingAfter
        ? 'Visual change requires a confirmed After recording or picture.'
        : onlyBeforeConfirmed
          ? 'Before proof was present without a confirmed After recording or picture.'
          : sameSideOnly
            ? 'Before and after require separate confirmed recording moments or pictures.'
            : (dropReasons[0] ?? 'no_verified_proof')
      return {
        ok: false,
        noProof: true,
        kind: verified.kind,
        durationS: null,
        fallbackLine: chooseFallbackLine(verified.kind, media, [...dropReasons, reason]),
        model: plannerModel,
        tokens: totalTokens,
        error: dropReasons[0] ?? 'no_verified_proof',
      }
    }

    const effectiveKind: 'before_after' | 'walkthrough' = verified.kind === 'before_after' && hasDistinctBeforeAfter
      ? 'before_after'
      : 'walkthrough'

    // Point 8: generate ALL voice tracks; missing or failed voice refuses silent clip and falls back via normal retry.
    const voiceDir = join(dir, 'voice')
    mkdirSync(voiceDir, { recursive: true })
    const speechItems = finalKept.map(s => spokenText(s.text))
    const voiceFiles = new Map<string, { path: string; seconds: number }>()
    for (const spoken of speechItems) {
      const vPath = join(voiceDir, `${createHash('sha256').update(`pass4\n${spoken}`).digest('hex').slice(0, 16)}.wav`)
      const secs = await speak(spoken, vPath)
      if (secs === null || !(secs > 0)) {
        return {
          ok: false,
          noProof: false,
          kind: effectiveKind,
          durationS: null,
          fallbackLine: 'A clip could not be made for this change.',
          model: plannerModel,
          tokens: totalTokens,
          error: 'Voice generation failed',
        }
      }
      voiceFiles.set(spoken, { path: vPath, seconds: secs })
    }

    // Compute uniform target frame from first recording if available, else 1280x720.
    const firstRec = finalKept.find(s => s.proofKind === 'recording' && s.media && probes[s.media.media_id])
    const firstProbe = firstRec?.media ? probes[firstRec.media.media_id] : null
    const clipDimensions = firstProbe?.width && firstProbe?.height
      ? clipFrame(firstProbe.width, firstProbe.height)
      : { width: 1280, height: 720 }

    const clipId = `clip-${createHash('sha256').update(input.resultVersion).digest('hex').slice(0, 10)}`
    const clipsDir = join(dir, 'clips')
    mkdirSync(clipsDir, { recursive: true })
    const clipOutPath = join(clipsDir, `${packet.card_key}-${clipId}.mp4`)
    const posterOutPath = join(clipsDir, `${packet.card_key}-${clipId}-poster.png`)

    const segments: SegmentedClipPiece[] = []
    const captions: TinSnipCaption[] = []
    const steps: SequenceStep[] = []
    let at = 0
    let slideIdx = 0
    let hasExplanation = false

    for (const [sceneIdx, s] of finalKept.entries()) {
      const spoken = spokenText(s.text)
      const voiceTrack = voiceFiles.get(spoken)!
      const lineDur = voiceTrack.seconds
      const stepLabel = s.quoteSourceLabel ?? 'File'
      const topLabel = stateLabelForScene(sceneIdx, finalKept.length, s.side, s.sideConfirmed)
      const hasDiag = effectiveKind === 'walkthrough' && Boolean(s.diagram)
      const voiceOnDiagramOnly = hasDiag && s.proofKind === 'quote'

      if (s.proofKind === 'recording' && s.media && downloaded.has(s.media.media_id)) {
        const probe = probes[s.media.media_id]!
        const startS = s.startS!
        const endS = s.endS!
        const rawSpan = Math.max(0.4, endS - startS)
        const segDur = Number(Math.max(rawSpan, lineDur + 0.4).toFixed(2))
        segments.push({
          kind: 'recording',
          path: downloaded.get(s.media.media_id)!,
          startS,
          endS,
          hasVideo: probe.width !== null,
          hasAudio: probe.has_audio,
          monoAudio: probe.mono,
          voicePath: voiceTrack.path,
          voiceDurS: lineDur,
          label: topLabel,
        })
        captions.push({ start_s: Number((at + 0.15).toFixed(2)), end_s: Number((at + 0.15 + lineDur).toFixed(2)), text: s.text, role: 'takeaway' })
        steps.push({
          step_id: `step-${steps.length + 1}`,
          timestamp_label: `${startS.toFixed(1)}s`,
          timestamp_s: startS,
          actor: 'Recording',
          action: s.media.filename,
          observation: s.text,
          decisive: true,
          source_evidence_id: s.media.media_id,
          media_url: s.side === 'before' ? `${s.media.media_url}?before=1` : s.media.media_url,
          poster_url: null,
          media_caption: s.media.filename,
        })
        at = Number((at + segDur).toFixed(2))
      } else {
        let slidePath: string | null = null
        if (s.proofKind === 'picture' && s.media && downloaded.has(s.media.media_id)) {
          slidePath = downloaded.get(s.media.media_id)!
        } else if (s.proofKind === 'quote' && s.quote) {
          slidePath = join(workDir, `quote-${++slideIdx}.png`)
          const extracted = s.quoteLines?.length
            ? {
                lines: s.quoteLines,
                mintIndices: s.quoteMintIndices ?? extractWholeQuoteLines(s.quoteLines.join('\n'), s.quote).mintIndices,
              }
            : extractWholeQuoteLines(s.quote, s.quote)
          await renderQuoteSlidePng(s.quote, stepLabel, slidePath, {
            ...input.clipJobs,
            sourceKind: s.quoteSourceKind ?? 'proof',
            headline: s.text,
            wholeLines: extracted.lines,
            mintIndices: extracted.mintIndices,
          })
        }
        if (slidePath) {
          const segDur = voiceOnDiagramOnly
            ? 2.2
            : Number(Math.max(STILL_HOLD_MIN_S, lineDur + 0.5).toFixed(2))
          segments.push({
            kind: 'still',
            path: slidePath,
            durationS: segDur,
            ...(voiceOnDiagramOnly ? {} : { voicePath: voiceTrack.path, voiceDurS: lineDur }),
            label: topLabel,
          })
          if (!voiceOnDiagramOnly) {
            captions.push({ start_s: Number((at + 0.15).toFixed(2)), end_s: Number((at + 0.15 + lineDur).toFixed(2)), text: s.text, role: 'takeaway' })
          }
          steps.push({
            step_id: `step-${steps.length + 1}`,
            timestamp_label: `${at.toFixed(0)}s`,
            timestamp_s: at,
            actor: s.quoteSourceKind === 'card' ? 'Card' : 'File',
            action: stepLabel,
            observation: s.quote ?? s.text,
            decisive: true,
            source_evidence_id: s.media?.media_id ?? null,
            media_url: s.media && s.side === 'before' ? `${s.media.media_url}?before=1` : s.media?.media_url ?? null,
            poster_url: null,
            media_caption: s.media?.filename ?? stepLabel,
          })
          at = Number((at + segDur).toFixed(2))
        }
      }

      // Point 6: show Explanation diagram while its sentence is spoken (when voiceOnDiagramOnly, or carry explanation caption).
      if (hasDiag && s.diagram) {
        hasExplanation = true
        const diagPath = join(workDir, `diag-${++slideIdx}.png`)
        await renderWalkthroughDiagramPng(s.diagram, diagPath, input.clipJobs)
        const diagDur = voiceOnDiagramOnly
          ? Number(Math.max(3.5, lineDur + 0.5).toFixed(2))
          : 3.5
        segments.push({
          kind: 'still',
          path: diagPath,
          durationS: diagDur,
          ...(voiceOnDiagramOnly ? { voicePath: voiceTrack.path, voiceDurS: lineDur } : {}),
          label: 'Explanation',
        })
        captions.push({
          start_s: Number((at + 0.15).toFixed(2)),
          end_s: Number((at + (voiceOnDiagramOnly ? lineDur + 0.15 : diagDur - 0.15)).toFixed(2)),
          text: voiceOnDiagramOnly ? s.text : `Explanation: ${s.diagram.heading}`,
          role: voiceOnDiagramOnly ? 'takeaway' : 'context',
        })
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

    if (segments.length === 0 || at <= 0) {
      return {
        ok: false,
        noProof: true,
        kind: effectiveKind,
        durationS: null,
        fallbackLine: chooseFallbackLine(effectiveKind, media, dropReasons),
        model: plannerModel,
        tokens: totalTokens,
        error: 'no_renderable_stills',
      }
    }

    const { durationS } = await makeSegmentedClip({
      frame: clipDimensions,
      segments,
      outputPath: clipOutPath,
      ...input.clipJobs,
    })
    await extractPosterFrame({ sourcePath: clipOutPath, timeS: Math.min(durationS * 0.5, 0.3), outputPath: posterOutPath, ...input.clipJobs })

    // Point 12: compare review round, packet version, and result version again right before saving the finished clip.
    if (input.isStillCurrent && !(await input.isStillCurrent())) {
      rmSync(clipOutPath, { force: true })
      rmSync(posterOutPath, { force: true })
      return {
        ok: false,
        superseded: true,
        kind: effectiveKind,
        durationS: null,
        fallbackLine: null,
        model: plannerModel,
        tokens: totalTokens,
        error: 'superseded',
      }
    }

    const recordings = finalKept.filter(s => s.proofKind === 'recording' && s.media)
    const proofMedia = [...new Map(finalKept.flatMap(s => s.media ? [[s.media.media_id, s.media]] : [])).values()]
    const beforeIds = proofMedia.filter(m => finalKept.every(s => s.media !== m || (s.side === 'before' && s.sideConfirmed && s.proofKind !== 'quote'))).map(m => m.media_id)
    const firstProof = proofMedia.find(m => !beforeIds.includes(m.media_id)) ?? null
    const provenanceSentences = finalKept.some(s => s.side !== 'before')
      ? finalKept.filter(s => s.side !== 'before')
      : finalKept
    const provenanceRevs = [...new Set(provenanceSentences.map(s => s.provenanceBuildRevision))]
    const sourceBuildRevision = provenanceRevs.length === 1 ? provenanceRevs[0]! : null
    const singleRec = recordings.length === 1 && finalKept.length === 1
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
      summary: finalKept.map(s => s.text).join(' '),
      source_evidence_ids: proofMedia.map(m => m.media_id),
      criterion_ids: packet.plan.map(p => p.criterion_id),
      original_time_range: singleRec && recordings[0] ? { start_s: recordings[0].startS!, end_s: recordings[0].endS! } : null,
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
      open_question: verdict
        ? (ownerDecision(verdict)?.question ?? (typeof verdict.open_question === 'string' && verdict.open_question.trim() ? verdict.open_question : null))
        : null,
      proposed_action: proposedAction,
      request: packet.card_title,
      decisive_moment: finalKept.map(s => s.text).join(' '),
      decisive_origin: 'inspector',
      decisive_source: firstProof?.filename ?? null,
      decisive_s: singleRec ? recordings[0]!.startS : null,
      source_media_id: firstProof?.media_id ?? null,
      source_media_ids: proofMedia.map(m => m.media_id),
      before_media_ids: beforeIds,
      source_card_key: firstProof?.card_key ?? packet.card_key,
      source_label: firstProof?.filename ?? null,
      source_build_revision: sourceBuildRevision,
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
      original_start_s: singleRec ? recordings[0]!.startS : null,
      original_end_s: singleRec ? recordings[0]!.endS : null,
      original_offset_s: 0,
      captions,
      narration_cues: cues.map(({ cue_id, start_s, end_s, text }) => ({ cue_id, start_s, end_s, text })),
      silent_stretches: [],
      voice_available: true,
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
      notes: [],
    })

    return {
      ok: true,
      kind: effectiveKind,
      durationS,
      fallbackLine: null,
      model: plannerModel,
      tokens: totalTokens,
      error: null,
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const quota = error instanceof QuotaRefusalError || isQuotaRefusalText(message)
    return {
      ok: false,
      quotaRefused: quota,
      kind: cardKind === 'hard' ? 'walkthrough' : 'before_after',
      durationS: null,
      fallbackLine: 'A clip could not be made for this change.',
      model: model,
      tokens: totalTokens,
      error: message,
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
}
